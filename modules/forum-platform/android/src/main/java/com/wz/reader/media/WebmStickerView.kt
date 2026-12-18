package com.wz.reader

import android.content.ComponentCallbacks2
import android.content.Context
import android.content.res.Configuration
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Rect
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.os.Trace
import android.view.View
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReadableMap
import com.facebook.react.uimanager.SimpleViewManager
import com.facebook.react.uimanager.ThemedReactContext
import com.facebook.react.uimanager.UIManagerHelper
import com.facebook.react.uimanager.annotations.ReactProp
import com.facebook.react.uimanager.events.Event
import okhttp3.Call
import okhttp3.Request
import java.util.concurrent.Executors
import kotlin.math.min

private const val READY = "topStickerReady"
private const val UNSUPPORTED = "topStickerUnsupported"
private val stickerUrl = Regex("""https://(?:www\.)?nodeseek\.com/static/image/sticker/emoji/\d{2}\.webm""")
private class StickerMemory(context: Context) : ComponentCallbacks2 {
  private val main = Handler(Looper.getMainLooper())
  val store = StickerFrameStore(
    NetworkProxyRuntime.imageCallFactory,
    Executors.newFixedThreadPool(2) { task -> Thread(task, "WebmSticker").apply { isDaemon = true } },
    { task -> main.post(task) }, SystemClock::elapsedRealtime, ::loadAnimation
  )

  init { context.applicationContext.registerComponentCallbacks(this) }

  override fun onConfigurationChanged(newConfig: Configuration) = Unit
  override fun onLowMemory() = store.trimIdle()
  override fun onTrimMemory(level: Int) = store.trimIdle()
}

// Managers can be recreated by React. Register only one app-level trim callback, on first use.
private var memory: StickerMemory? = null
private fun sharedStore(context: Context) =
  (memory ?: StickerMemory(context).also { memory = it }).store

private class StickerEvent(surface: Int, viewTag: Int, private val name: String) : Event<StickerEvent>(surface, viewTag) {
  override fun getEventName() = name
  override fun canCoalesce() = false
  override fun getEventData() = Arguments.createMap()
}

private fun loadAnimation(call: Call, reserve: (Int) -> Boolean): DecodedSticker? {
  Trace.beginSection("WZ.Sticker.load")
  try {
    val (bytes, reuseMillis) = call.execute().use { response ->
      require(response.code == 200 && response.request.url == call.request().url)
      val body = checkNotNull(response.body)
      require(body.contentLength() <= MAX_STICKER_BYTES)
      val source = body.source()
      require(!source.request(MAX_STICKER_BYTES + 1L))
      source.readByteArray() to stickerReuseMillis(response)
    }
    if (call.isCanceled()) return null
    val clip = parseWebmSticker(bytes)
    if (!reserve(clip.size * clip.size * clip.packets.size)) return null
    Trace.beginSection("WZ.Sticker.decode")
    return try {
      DecodedSticker(decodeSticker(clip) { !call.isCanceled() }, reuseMillis)
    } finally {
      Trace.endSection()
    }
  } finally {
    Trace.endSection()
  }
}

private fun stickerRequest(source: ReadableMap): Request? {
  val url = source.getString("uri")?.takeIf(stickerUrl::matches) ?: return null
  val headers = source.getMap("headers") ?: return null
  return try {
    Request.Builder().url(url).apply {
      for (name in listOf("Accept", "Accept-Language", "Referer", "User-Agent",
        FORUM_MEDIA_IDENTITY_HEADER, FORUM_MEDIA_SOURCE_HEADER, FORUM_MEDIA_REFERRER_POLICY_HEADER)) {
        if (headers.hasKey(name)) headers.getString(name)?.let { header(name, it) }
      }
    }.build()
  } catch (_: IllegalArgumentException) {
    // A browser user agent or referrer may not be a valid OkHttp header.
    null
  }
}

internal class WebmStickerView(private val reactContext: ThemedReactContext) : View(reactContext) {
  private sealed interface State {
    data object Idle : State
    sealed class Attached(val release: () -> Unit) : State
    class Loading(release: () -> Unit) : Attached(release)
    class Prepared(val animation: StickerAnimation, release: () -> Unit) : Attached(release)
    class Playing(val animation: StickerAnimation, val started: Long, release: () -> Unit) : Attached(release)
    data object Unsupported : State
  }

  private var state: State = State.Idle
  private var playbackEnabled = false
  private var request: Request? = null
  private val target = Rect()
  private val paint = Paint(Paint.FILTER_BITMAP_FLAG)

  fun setSource(source: ReadableMap?) {
    val next = source?.let(::stickerRequest)
    if (next != null && next.url == request?.url && next.headers == request?.headers) return
    stop()
    request = next
    if (source != null && next == null) unsupported() else start()
  }

  private fun start() {
    val source = request ?: return
    if (state != State.Idle || !isAttachedToWindow || target.isEmpty) return
    Trace.beginSection("WZ.Sticker.attach")
    try {
      val release = sharedStore(context).acquire(source, NetworkProxyRuntime.currentReadNetworkGeneration()) { animation ->
        val job = state as? State.Loading ?: return@acquire
        if (animation == null) {
          job.release()
          unsupported()
        } else {
          state = State.Prepared(animation, job.release)
          if (playbackEnabled) invalidate()
          send(READY)
        }
      }
      state = State.Loading(release)
    } finally {
      Trace.endSection()
    }
  }

  fun setPlaying(playing: Boolean) {
    if (playbackEnabled == playing) return
    playbackEnabled = playing
    invalidate()
  }

  private fun unsupported() {
    state = State.Unsupported
    // Props can be set before Fabric has mounted the view and registered its event target.
    post { if (state == State.Unsupported) send(UNSUPPORTED) }
  }

  private fun send(name: String) {
    UIManagerHelper.getEventDispatcher(reactContext)?.dispatchEvent(
      StickerEvent(UIManagerHelper.getSurfaceId(this), id, name)
    )
  }

  fun stop() {
    (state as? State.Attached)?.release?.invoke()
    state = State.Idle
    invalidate()
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    start()
  }

  override fun onDetachedFromWindow() {
    stop()
    super.onDetachedFromWindow()
  }

  override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
    super.onSizeChanged(w, h, oldw, oldh)
    val size = min(w, h)
    target.set((w - size) / 2, (h - size) / 2, (w - size) / 2 + size, (h - size) / 2 + size)
    start()
  }

  override fun onDraw(canvas: Canvas) {
    if (!playbackEnabled) return
    // Start the loop at the first visible draw, regardless of how early decoding finished.
    val playing = when (val current = state) {
      is State.Prepared -> State.Playing(current.animation, SystemClock.uptimeMillis(), current.release).also { state = it }
      is State.Playing -> current
      else -> return
    }
    val (frames, frameMs) = playing.animation
    val elapsed = SystemClock.uptimeMillis() - playing.started
    val index = (elapsed / frameMs % frames.size).toInt()
    Trace.beginSection("WZ.Sticker.draw")
    try {
      canvas.drawBitmap(frames[index], null, target, paint)
    } finally {
      Trace.endSection()
    }
    postInvalidateDelayed(frameMs - elapsed % frameMs)
  }
}

internal class WebmStickerViewManager : SimpleViewManager<WebmStickerView>() {
  override fun getName() = "WzWebmSticker"
  override fun createViewInstance(reactContext: ThemedReactContext) = WebmStickerView(reactContext)

  @ReactProp(name = "source")
  fun setSource(view: WebmStickerView, source: ReadableMap?) = view.setSource(source)

  @ReactProp(name = "playing")
  fun setPlaying(view: WebmStickerView, playing: Boolean) = view.setPlaying(playing)

  override fun onDropViewInstance(view: WebmStickerView) {
    view.setSource(null)
    super.onDropViewInstance(view)
  }

  override fun getExportedCustomDirectEventTypeConstants(): MutableMap<String, Any> =
    (super.getExportedCustomDirectEventTypeConstants() ?: mutableMapOf()).apply {
      put(READY, mapOf("registrationName" to "onStickerReady"))
      put(UNSUPPORTED, mapOf("registrationName" to "onStickerUnsupported"))
    }
}
