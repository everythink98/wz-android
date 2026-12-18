package com.wz.reader

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.ColorFilter
import android.graphics.Paint
import android.graphics.PixelFormat
import android.graphics.drawable.BitmapDrawable
import android.graphics.drawable.Drawable
import android.view.View
import android.view.ViewTreeObserver
import com.bumptech.glide.Glide
import com.bumptech.glide.RequestManager
import expo.modules.image.Image
import expo.modules.image.records.SourceMap
import java.io.IOException
import java.util.concurrent.ExecutionException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.job
import kotlinx.coroutines.launch
import kotlinx.coroutines.runInterruptible
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull

// Admission and Glide's blocking wait share one deadline and one cancellation handle.
internal class ShareImageLoads(private val timeoutMs: Long = 30_000L) : AutoCloseable {
  private val pending = TemporaryImageOperationRegistry("分享图片预览已关闭。")
  // Comparing an original with Glide may temporarily need two bitmaps per request.
  private val slots = Semaphore(2)

  fun create() = pending.create()
  fun cancel(id: String) = pending.release(id)
  override fun close() = pending.releaseAll()

  suspend fun <T : Any> load(id: String, read: () -> T): T? = try {
    withTimeoutOrNull(timeoutMs) {
      val task = coroutineContext.job
      pending.require(id).start { task.cancel() }
      slots.withPermit { runInterruptible(Dispatchers.IO, read) }
    }
  } finally {
    pending.release(id)
  }
}

// Preserve the same model, identity, headers and requested dimensions as expo-image's loadAsync.
internal fun loadShareImage(context: Context, source: SourceMap, width: Int, height: Int, packOriginal: Boolean): Image {
  val model = requireNotNull(source.createGlideModelProvider(context)).getGlideModel()
  val glide = Glide.with(context)
  val target = glide.asDrawable().load(model).centerInside().disallowHardwareConfig()
    .skipMemoryCache(true).submit(width, height)
  var transferred = false
  try {
    val drawable = target.get()
    // Avoid another decode for icons and leave special drawables (SVG, animation) intact.
    if (packOriginal && drawable.javaClass == BitmapDrawable::class.java && source.cacheKey != null) {
      val bitmap = (drawable as BitmapDrawable).bitmap
      if (bitmap.byteCount >= 1024 * 1024) {
        val bytes = cachedOriginal(glide, model, bitmap.byteCount / 2)
        bytes?.let { ShareRaster.matching(it, drawable) }?.let { return Image(it) }
      }
    }
    return Image(drawable).also { transferred = true }
  } finally {
    // Clearing a successful direct hand-off would recycle pixels that Expo still displays.
    if (!transferred) glide.clear(target)
  }
}

// Never issue a second network request and never depend on the disk cache surviving until export.
private fun cachedOriginal(glide: RequestManager, model: Any, limit: Int): ByteArray? {
  val target = glide.asFile().load(model).onlyRetrieveFromCache(true).submit()
  return try {
    val file = target.get()
    if (file.length() in 1..limit.toLong()) file.readBytes() else null
  } catch (_: ExecutionException) {
    null
  } catch (_: IOException) {
    null
  } finally {
    glide.clear(target)
  }
}

internal class ShareRaster private constructor(private val original: Original) : Drawable() {
  // Expo can bind the same source to a second ImageView before clearing the first
  // on resize. Give Glide a fresh drawable for each binding so their callbacks stay independent.
  private class Original(val bytes: ByteArray, val width: Int, val height: Int, val paint: Paint) : ConstantState() {
    override fun getChangingConfigurations() = 0
    override fun newDrawable() = ShareRaster(this)
  }

  override fun getConstantState(): ConstantState = original
  private val paint = Paint(original.paint)
  private var preview: Preview? = null

  companion object {
    fun matching(bytes: ByteArray, reference: BitmapDrawable): ShareRaster? {
      val info = BitmapFactory.Options().apply { inJustDecodeBounds = true }
      BitmapFactory.decodeByteArray(bytes, 0, bytes.size, info)
      val bitmap = reference.bitmap
      if (info.outWidth != bitmap.width || info.outHeight != bitmap.height) return null
      val decoded = BitmapFactory.decodeByteArray(bytes, 0, bytes.size) ?: return null
      try {
        if (bitmap.colorSpace != decoded.colorSpace || !bitmap.sameAs(decoded)) return null
        return Original(bytes, reference.intrinsicWidth, reference.intrinsicHeight, Paint(reference.paint)).newDrawable()
      } finally {
        decoded.recycle()
      }
    }
  }

  fun decode(): Bitmap? = BitmapFactory.decodeByteArray(original.bytes, 0, original.bytes.size)

  @Suppress("DEPRECATION")
  override fun draw(canvas: Canvas) {
    if (canvas.quickReject(
        bounds.left.toFloat(), bounds.top.toFloat(), bounds.right.toFloat(), bounds.bottom.toFloat(), Canvas.EdgeType.AA
      )) return
    val host = callback as? View
    val bitmap = when {
      canvas is ShareStripCanvas -> canvas.image(this)
      host != null -> {
        if (preview?.host !== host) {
          preview?.close()
          preview = Preview(host)
        }
        preview?.bitmap
      }
      else -> decode()
    } ?: return
    canvas.drawBitmap(bitmap, null, bounds, paint)
  }

  // Android records display lists for offscreen children too. Invalidate the display
  // list when a view enters or leaves the viewport so it cannot pin every bitmap.
  private inner class Preview(val host: View) : ViewTreeObserver.OnPreDrawListener, View.OnAttachStateChangeListener {
    private val location = IntArray(2)
    private var request: Job? = null
    var bitmap: Bitmap? = null
      private set

    init {
      host.addOnAttachStateChangeListener(this)
      host.viewTreeObserver.addOnPreDrawListener(this)
      update()
    }

    override fun onPreDraw(): Boolean {
      if (callback !== host) close() else update()
      return true
    }

    private fun update() {
      host.getLocationInWindow(location)
      val height = host.rootView.height
      val margin = height / 4
      val top = location[1]
      if (top + host.height < -margin || top > height + margin) {
        val previous = bitmap
        release()
        if (previous != null) {
          // Pre-draw runs before the hardware renderer records this frame. Wait
          // until it has replaced the display list before releasing the pixels.
          host.invalidate()
          host.post { previous.recycle() }
        }
      } else if (request == null) {
        request = CoroutineScope(Dispatchers.Main).launch {
          val decoded = withContext(Dispatchers.Default) { decode() }
          if (callback === host) {
            bitmap = decoded
            invalidateSelf()
          }
        }
      }
    }

    private fun release() {
      request?.cancel()
      request = null
      bitmap = null
    }

    fun close() {
      if (host.viewTreeObserver.isAlive) host.viewTreeObserver.removeOnPreDrawListener(this)
      host.removeOnAttachStateChangeListener(this)
      if (preview === this) preview = null
      release()
    }

    override fun onViewAttachedToWindow(view: View) = Unit
    override fun onViewDetachedFromWindow(view: View) = close()
  }

  override fun getIntrinsicWidth() = original.width
  override fun getIntrinsicHeight() = original.height
  override fun setAlpha(alpha: Int) { paint.alpha = alpha }
  override fun setColorFilter(filter: ColorFilter?) { paint.colorFilter = filter }
  @Deprecated("Deprecated in Android")
  override fun getOpacity() = PixelFormat.TRANSLUCENT
}

// The actual canvas clip decides which originals a strip needs, including nested tables
// and transformed images. Retain a decoded image only across consecutive intersecting strips.
internal class ShareStripCanvas(bitmap: Bitmap) : Canvas(bitmap), AutoCloseable {
  private val active = mutableMapOf<ShareRaster, Bitmap>()
  private val required = mutableSetOf<ShareRaster>()

  fun image(source: ShareRaster): Bitmap? {
    required.add(source)
    return active[source]
  }

  suspend fun render(checkActive: () -> Unit, draw: suspend () -> Unit) {
    required.clear()
    draw()
    active.entries.removeAll { (source, image) ->
      if (source in required) return@removeAll false
      image.recycle()
      true
    }
    if (active.size == required.size) return
    for (source in required) {
      if (source in active) continue
      checkActive()
      active[source] = source.decode() ?: throw IOException("分享图片解码失败。")
    }
    required.clear()
    draw()
    check(required == active.keys) { "分享图片正文已变化，请重试。" }
  }

  override fun close() {
    active.values.forEach { it.recycle() }
    active.clear()
    required.clear()
    setBitmap(null)
  }
}
