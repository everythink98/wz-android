package com.wz.reader

import android.content.Context
import android.os.SystemClock
import com.google.net.cronet.okhttptransport.CronetInterceptor
import com.google.net.cronet.okhttptransport.RedirectStrategy
import java.net.InetSocketAddress
import java.net.Proxy
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import android.util.Log
import okhttp3.Call
import okhttp3.Interceptor
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody
import okio.Buffer
import okio.ForwardingSource
import okio.buffer
import org.chromium.net.CronetEngine
import org.chromium.net.Proxy as CronetProxy
import org.chromium.net.ProxyOptions as CronetProxyOptions

private const val CRONET_CANCEL_POLL_MS = 100L

internal fun isCloudflareMediaChallenge(request: Request, response: Response): Boolean =
  (request.method == "GET" || request.method == "HEAD") &&
    response.header("Cf-Mitigated")?.equals("challenge", ignoreCase = true) == true

internal fun recoverCloudflareMediaChallenge(
  request: Request,
  original: Response,
  outerCall: Call? = null,
  recover: (Request, Call?) -> Response?
): Response {
  if (!isCloudflareMediaChallenge(request, original)) return original
  val replacement = try {
    recover(request, outerCall)
  } catch (_: Exception) {
    null
  } catch (_: LinkageError) {
    null
  }
  if (replacement == null || replacement === original) return original
  if (isCloudflareMediaChallenge(request, replacement)) {
    replacement.close()
    return original
  }
  original.close()
  return replacement
}

internal class ForumMediaCloudflareFallbackInterceptor(
  private val generation: Long = 0L,
  private val recover: (Request, Call) -> Response? = { request, call ->
    NetworkProxyRuntime.executeCronetMediaFallback(generation, request, call)
  }
) : Interceptor {
  override fun intercept(chain: Interceptor.Chain): Response {
    val original = chain.proceed(chain.request())
    if (!isCloudflareMediaChallenge(chain.request(), original)) return original
    val startedAt = SystemClock.elapsedRealtime()
    val transportGeneration = NetworkProxyRuntime.currentMediaTransportGeneration(generation)
    val source = chain.request().tag(ForumMediaRequestTag::class.java)?.source ?: "anonymous"
    // Reuse the actual wire request after the per-hop referrer and credential policies.
    val recovered = recoverCloudflareMediaChallenge(original.request, original, chain.call()) { request, call ->
      call?.let { recover(request, it) }
    }
    val outcome = if (recovered === original) "kept-original" else "recovered"
    Log.i(
      NETWORK_PROXY_LOG_TAG,
      "media cronet source=$source reason=challenge generation=$generation transportGeneration=$transportGeneration outcome=$outcome " +
        "status=${recovered.code} elapsedMs=${SystemClock.elapsedRealtime() - startedAt}"
    )
    return recovered
  }
}

internal class ReleasingResponseBody(
  private val delegate: ResponseBody,
  private val observeBytes: ((Buffer, Long) -> Unit)? = null,
  private val release: () -> Unit
) : ResponseBody() {
  private enum class ReleaseClaim { AVAILABLE, CONSUMED }
  private val releaseClaim = AtomicReference(ReleaseClaim.AVAILABLE)
  private fun releaseOnce() {
    if (releaseClaim.compareAndSet(ReleaseClaim.AVAILABLE, ReleaseClaim.CONSUMED)) release()
  }

  private val trackedSource = object : ForwardingSource(delegate.source()) {
    override fun read(sink: Buffer, byteCount: Long): Long = try {
      super.read(sink, byteCount).also { read ->
        if (read == -1L) releaseOnce()
        else if (read > 0) observeBytes?.invoke(sink, read)
      }
    } catch (error: Throwable) {
      releaseOnce()
      throw error
    }

    override fun close() {
      try {
        super.close()
      } finally {
        releaseOnce()
      }
    }
  }.buffer()

  override fun contentType() = delegate.contentType()
  override fun contentLength() = delegate.contentLength()
  override fun source() = trackedSource
}

internal interface CronetMediaTransportHandle {
  val generation: Long
  fun execute(request: Request, outerCall: Call): Response?
  fun activeCallsCount(): Int
  fun retire(cancelActive: Boolean = true)
}

internal class CronetMediaTransport(
  override val generation: Long,
  private val client: Call.Factory,
  private val lifecycleExecutor: ScheduledExecutorService,
  private val closeTransport: () -> Unit
) : CronetMediaTransportHandle {
  private val lock = Any()
  private val activeCalls = mutableMapOf<Call, Call>()
  private enum class Lifetime { ACCEPTING, RETIRING, SHUTDOWN_CLAIMED }
  private var lifetime = Lifetime.ACCEPTING
  private val retired: Boolean get() = lifetime != Lifetime.ACCEPTING
  private val shutdownStarted: Boolean get() = lifetime == Lifetime.SHUTDOWN_CLAIMED
  private var cancellationWatch: ScheduledFuture<*>? = null

  private fun cancelAbandonedCalls() {
    val canceled = synchronized(lock) { activeCalls.filterValues { it.isCanceled() }.keys.toList() }
    canceled.forEach { it.cancel() }
  }

  override fun execute(request: Request, outerCall: Call): Response? {
    if (outerCall.isCanceled()) return null
    val call = client.newCall(request)
    val registered = try {
      synchronized(lock) {
        if (retired) false else {
          if (cancellationWatch == null) {
            cancellationWatch = lifecycleExecutor.scheduleWithFixedDelay(
              ::cancelAbandonedCalls, CRONET_CANCEL_POLL_MS, CRONET_CANCEL_POLL_MS, TimeUnit.MILLISECONDS
            )
          }
          activeCalls[call] = outerCall
          true
        }
      }
    } catch (error: RejectedExecutionException) {
      call.cancel()
      throw error
    }
    if (!registered) {
      call.cancel()
      return null
    }
    return try {
      val response = call.execute()
      val body = response.body
      if (body == null) {
        finish(call)
        response
      } else {
        response.newBuilder()
          .body(ReleasingResponseBody(body) { finish(call) })
          .build()
      }
    } catch (error: Throwable) {
      call.cancel()
      finish(call)
      throw error
    }
  }

  override fun activeCallsCount(): Int = synchronized(lock) { activeCalls.size }

  override fun retire(cancelActive: Boolean) {
    val calls = synchronized(lock) {
      if (!shutdownStarted) lifetime = Lifetime.RETIRING
      if (cancelActive) activeCalls.keys.toList() else emptyList()
    }
    calls.forEach { call -> call.cancel() }
    shutdownIfIdle()
  }

  private fun finish(call: Call) {
    synchronized(lock) {
      activeCalls.remove(call)
      if (activeCalls.isEmpty()) {
        cancellationWatch?.cancel(false)
        cancellationWatch = null
      }
    }
    shutdownIfIdle()
  }

  private fun shutdownIfIdle() {
    val claimed = synchronized(lock) {
      if (shutdownStarted || !retired || activeCalls.isNotEmpty()) false else {
        lifetime = Lifetime.SHUTDOWN_CLAIMED
        true
      }
    }
    if (claimed) lifecycleExecutor.execute(closeTransport)
  }
}

private fun cronetProxyOptions(
  proxy: Proxy,
  callbackExecutor: ScheduledExecutorService
): CronetProxyOptions {
  val address = proxy.address() as? InetSocketAddress
    ?: throw IllegalArgumentException("Cronet 仅支持本地 HTTP relay")
  val connectCallback = object : CronetProxy.HttpConnectCallback() {
    override fun onBeforeRequest(request: CronetProxy.HttpConnectCallback.Request) {
      request.proceed(emptyList())
    }

    override fun onResponseReceived(
      responseHeaders: List<android.util.Pair<String, String>>,
      statusCode: Int
    ): Int = if (statusCode in 200..299) {
      CronetProxy.HttpConnectCallback.RESPONSE_ACTION_PROCEED
    } else {
      CronetProxy.HttpConnectCallback.RESPONSE_ACTION_CLOSE
    }
  }
  val cronetProxy = CronetProxy.createHttpProxy(
    CronetProxy.SCHEME_HTTP,
    address.hostString,
    address.port,
    callbackExecutor,
    connectCallback
  )
  return CronetProxyOptions.fromProxyList(
    listOf(cronetProxy),
    CronetProxyOptions.ALL_PROXIES_FAILED_BEHAVIOR_DISALLOW_DIRECT
  )
}

internal fun createCronetMediaTransport(
  context: Context,
  generation: Long,
  proxy: Proxy?,
  lifecycleExecutor: ScheduledExecutorService
): CronetMediaTransport {
  val engineBuilder = CronetEngine.Builder(context)
    .enableHttpCache(CronetEngine.Builder.HTTP_CACHE_DISABLED, 0)
    .enableBrotli(true)
  if (proxy != null) {
    engineBuilder.setProxyOptions(cronetProxyOptions(proxy, lifecycleExecutor))
  }
  val engine = engineBuilder.build()
  val interceptor = CronetInterceptor.newBuilder(engine)
    .setRedirectStrategy(RedirectStrategy.withoutRedirects())
    .build()
  val client = OkHttpClient.Builder()
    .followRedirects(false)
    .followSslRedirects(false)
    .addInterceptor(interceptor)
    .build()
  return CronetMediaTransport(generation, client, lifecycleExecutor) {
    var failureType: String? = null
    try {
      interceptor.close()
    } catch (error: Exception) {
      failureType = error.javaClass.simpleName
    }
    try {
      engine.shutdown()
    } catch (error: Exception) {
      failureType = failureType ?: error.javaClass.simpleName
    }
    if (failureType == null) {
      Log.i(NETWORK_PROXY_LOG_TAG, "closed media cronet generation=$generation")
    } else {
      Log.w(NETWORK_PROXY_LOG_TAG, "failed to close media cronet generation=$generation type=" + failureType)
    }
  }
}

internal fun expoImageClient(client: OkHttpClient, generation: Long = 0L): OkHttpClient =
  client.newBuilder()
    .callTimeout(0, TimeUnit.MILLISECONDS)
    .connectTimeout(15, TimeUnit.SECONDS)
    .readTimeout(30, TimeUnit.SECONDS)
    .apply { networkInterceptors().add(0, ForumMediaCloudflareFallbackInterceptor(generation)) }
    .build()
