package com.wz.reader

import android.content.Context
import android.os.Handler
import android.os.Looper
import com.bumptech.glide.Glide
import com.bumptech.glide.Priority
import com.bumptech.glide.load.DataSource
import com.bumptech.glide.load.HttpException
import com.bumptech.glide.load.Options
import com.bumptech.glide.load.data.DataFetcher
import com.bumptech.glide.load.model.GlideUrl
import com.bumptech.glide.load.model.ModelLoader
import com.bumptech.glide.load.model.ModelLoaderFactory
import com.bumptech.glide.load.model.MultiModelLoaderFactory
import com.bumptech.glide.util.ContentLengthInputStream
import com.facebook.react.modules.fresco.FrescoModule
import com.facebook.react.modules.network.ProgressListener
import com.facebook.react.modules.network.ProgressResponseBody
import expo.modules.image.okhttp.GlideUrlWrapper
import expo.modules.image.okhttp.GlideUrlWithDiagnosticHeaders
import java.io.IOException
import java.io.InputStream
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import okhttp3.Call
import okhttp3.Callback
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody

private val imageCancellationExecutor by lazy {
  Executors.newSingleThreadExecutor { runnable ->
    Thread(runnable, "WzImageCancellation").apply { isDaemon = true }
  }
}

private class GlideResponseStream(private val body: ResponseBody) : InputStream() {
  private val stream = ContentLengthInputStream.obtain(body.byteStream(), body.contentLength())
  private val lock = Any()
  private var activeReads = 0
  private var closeRequested = false

  // Okio recycles buffered segments on close. Glide can cancel even from a read's progress callback.
  private inline fun <T> consume(block: () -> T): T {
    synchronized(lock) {
      if (closeRequested) throw IOException("Image response stream is closed")
      activeReads++
    }
    try {
      return block()
    } finally {
      val shouldClose = synchronized(lock) {
        activeReads--
        activeReads == 0 && closeRequested
      }
      if (shouldClose) body.close()
    }
  }

  override fun read(): Int = consume { stream.read() }
  override fun read(bytes: ByteArray, offset: Int, length: Int): Int = consume { stream.read(bytes, offset, length) }
  override fun skip(count: Long): Long = consume { stream.skip(count) }
  override fun available(): Int = consume { stream.available() }
  override fun markSupported(): Boolean = stream.markSupported()
  override fun mark(readLimit: Int) { if (markSupported()) consume { stream.mark(readLimit) } }
  override fun reset() = consume { stream.reset() }

  override fun close() {
    val shouldClose = synchronized(lock) {
      if (closeRequested) return
      closeRequested = true
      activeReads == 0
    }
    if (shouldClose) body.close()
  }
}

internal class CloseSafeGlideStreamFetcher(
  private val callFactory: Call.Factory,
  private val glideUrl: GlideUrl,
  private val progressListener: ProgressListener? = null
) : DataFetcher<InputStream>, Callback {
  private val lock = Any()
  private sealed interface State {
    sealed interface Active : State {
      val call: Call?
      val callback: DataFetcher.DataCallback<in InputStream>?
    }
    data class Open(override val call: Call?, override val callback: DataFetcher.DataCallback<in InputStream>?) : Active
    data class Streaming(
      override val call: Call?,
      override val callback: DataFetcher.DataCallback<in InputStream>?,
      val stream: GlideResponseStream
    ) : Active
    data class Cleaned(val call: Call?) : State
    data object Cancelled : State
  }
  @Volatile private var state: State = State.Open(null, null)

  override fun loadData(priority: Priority, callback: DataFetcher.DataCallback<in InputStream>) {
    val requestBuilder = Request.Builder().url(glideUrl.toStringUrl())
    glideUrl.headers.forEach { (name, value) -> requestBuilder.addHeader(name, value) }
    val diagnostics = (glideUrl as? GlideUrlWithDiagnosticHeaders)?.diagnosticHeaders.orEmpty()
    if (diagnostics.isNotEmpty()) {
      fun marker(name: String) = diagnostics.entries.firstOrNull { it.key.equals(name, true) }?.value
      requestBuilder.tag(ImageDiagnosticTag::class.java, ImageDiagnosticTag(
        marker("X-WZ-Image-Trace"), marker("X-WZ-Image-Ref"), marker("X-WZ-Image-Session"), "glide"))
    }
    val nextCall = callFactory.newCall(requestBuilder.build())
    val shouldEnqueue = synchronized(lock) {
      when (val current = state) {
        is State.Open -> { state = State.Open(nextCall, callback); true }
        is State.Streaming -> { state = State.Streaming(nextCall, callback, current.stream); true }
        is State.Cleaned, State.Cancelled -> false
      }
    }
    if (shouldEnqueue) {
      nextCall.enqueue(this)
    } else {
      nextCall.cancel()
    }
  }

  private fun fail(error: Exception) {
    val callback = synchronized(lock) { (state as? State.Active)?.callback }
    callback?.onLoadFailed(error)
  }

  override fun onFailure(call: Call, e: IOException) = fail(e)

  override fun onResponse(call: Call, response: Response) {
    if (!response.isSuccessful) {
      response.close()
      fail(HttpException(response.message, response.code))
      return
    }
    val originalBody = response.body
    if (originalBody == null) {
      response.close()
      fail(IOException("Successful image response has no body"))
      return
    }
    var transformedBody = originalBody
    val nextStream = try {
      transformedBody = progressListener?.let { listener ->
        ProgressResponseBody(originalBody) { bytesRead, length, done ->
          if (state is State.Streaming) listener.onProgress(bytesRead, length, done)
        }
      } ?: originalBody
      GlideResponseStream(transformedBody)
    } catch (error: Exception) {
      transformedBody.close()
      fail(error)
      return
    }
    val callback = synchronized(lock) {
      val current = state as? State.Active ?: return@synchronized null
      val listener = current.callback ?: return@synchronized null
      state = State.Streaming(current.call, listener, nextStream)
      listener
    }
    if (callback == null) nextStream.close() else callback.onDataReady(nextStream)
  }

  override fun cleanup() {
    val stream = synchronized(lock) {
      val current = state as? State.Active ?: return
      state = State.Cleaned(current.call)
      when (current) {
        is State.Open -> null
        is State.Streaming -> current.stream
      }
    }
    stream?.close()
  }

  override fun cancel() {
    val owned = synchronized(lock) {
      when (val current = state) {
        is State.Open -> { state = State.Cancelled; current.call to null }
        is State.Streaming -> { state = State.Cancelled; current.call to current.stream }
        is State.Cleaned -> { state = State.Cancelled; current.call to null }
        State.Cancelled -> return
      }
    }
    val close = Runnable {
      try { owned.first?.cancel() } finally { owned.second?.close() }
    }
    if (Looper.getMainLooper()?.isCurrentThread == true) imageCancellationExecutor.execute(close) else close.run()
  }

  override fun getDataClass(): Class<InputStream> = InputStream::class.java

  override fun getDataSource(): DataSource = DataSource.REMOTE
}

internal class CloseSafeGlideUrlLoader(private val callFactory: Call.Factory) : ModelLoader<GlideUrl, InputStream> {
  override fun buildLoadData(
    model: GlideUrl,
    width: Int,
    height: Int,
    options: Options
  ): ModelLoader.LoadData<InputStream> =
    ModelLoader.LoadData(model, CloseSafeGlideStreamFetcher(callFactory, model))

  override fun handles(model: GlideUrl): Boolean = true

  class Factory(private val callFactory: Call.Factory) : ModelLoaderFactory<GlideUrl, InputStream> {
    override fun build(multiFactory: MultiModelLoaderFactory): ModelLoader<GlideUrl, InputStream> =
      CloseSafeGlideUrlLoader(callFactory)

    override fun teardown() = Unit
  }
}

internal class CloseSafeGlideUrlWrapperLoader(
  private val callFactory: Call.Factory,
  private val notifyProgress: (GlideUrlWrapper, Long, Long, Boolean) -> Unit =
    { model, bytesRead, contentLength, done ->
      model.progressListener?.onProgress(bytesRead, contentLength, done)
    }
) : ModelLoader<GlideUrlWrapper, InputStream> {
  override fun buildLoadData(
    model: GlideUrlWrapper,
    width: Int,
    height: Int,
    options: Options
  ): ModelLoader.LoadData<InputStream> = ModelLoader.LoadData(
    model.glideUrl,
    CloseSafeGlideStreamFetcher(callFactory, model.glideUrl) { bytesRead, contentLength, done ->
      notifyProgress(model, bytesRead, contentLength, done)
    }
  )

  override fun handles(model: GlideUrlWrapper): Boolean = true

  class Factory(private val callFactory: Call.Factory) : ModelLoaderFactory<GlideUrlWrapper, InputStream> {
    override fun build(multiFactory: MultiModelLoaderFactory): ModelLoader<GlideUrlWrapper, InputStream> =
      CloseSafeGlideUrlWrapperLoader(callFactory)

    override fun teardown() = Unit
  }
}

private fun installExpoImageClient(context: Context, callFactory: Call.Factory) {
  DiagnosticJournal.recordStartupPhase("glide-start")
  val registry = Glide.get(context).registry
  DiagnosticJournal.recordStartupPhase("glide-ready")
  registry.replace(
    GlideUrl::class.java,
    InputStream::class.java,
    CloseSafeGlideUrlLoader.Factory(callFactory)
  )
  registry.replace(
    GlideUrlWrapper::class.java,
    InputStream::class.java,
    CloseSafeGlideUrlWrapperLoader.Factory(callFactory)
  )
  DiagnosticJournal.recordStartupPhase("image-loader-ready")
}

internal fun awaitImageLoaderInstallation(
  isMainThread: Boolean,
  timeoutMs: Long = 5_000L,
  postToMainThread: ((() -> Unit) -> Boolean),
  publish: () -> Unit
) {
  if (isMainThread) {
    publish()
    return
  }
  val completed = CountDownLatch(1)
  val failure = AtomicReference<Throwable?>(null)
  val posted = postToMainThread {
    try {
      publish()
    } catch (error: Throwable) {
      failure.set(error)
    } finally {
      completed.countDown()
    }
  }
  if (!posted || !completed.await(timeoutMs, TimeUnit.MILLISECONDS)) {
    throw IllegalStateException("等待图片加载器初始化超时")
  }
  failure.get()?.let { error ->
    throw IllegalStateException("图片加载器初始化失败", error)
  }
}

internal fun installNetworkImageLoaders(context: Context, frescoCallFactory: Call.Factory, imageCallFactory: Call.Factory) {
  FrescoModule.setNetworkFetcherFactory(frescoCallFactory, imageCancellationExecutor)
  awaitImageLoaderInstallation(
    Looper.myLooper() == Looper.getMainLooper(),
    postToMainThread = { action -> Handler(Looper.getMainLooper()).post(action) },
    publish = { installExpoImageClient(context, imageCallFactory) }
  )
}
