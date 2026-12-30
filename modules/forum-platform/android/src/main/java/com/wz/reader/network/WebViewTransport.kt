package com.wz.reader

import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import androidx.webkit.ServiceWorkerClientCompat
import androidx.webkit.ServiceWorkerControllerCompat
import androidx.webkit.WebResourceResponseCompat
import androidx.webkit.WebSettingsCompat
import androidx.webkit.WebViewFeature
import com.reactnativecommunity.webview.RNCWebView
import java.io.ByteArrayInputStream
import java.io.Closeable
import java.io.FilterInputStream
import java.io.IOException
import java.io.InputStream
import java.net.Proxy
import java.net.Socket
import java.util.Locale
import java.util.WeakHashMap
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.asExecutor
import okhttp3.Call
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response

// Chromium owns cookie selection and storage. An independent HTTP client must never
// supply the forum cookie jar or follow a navigation under the first URL's origin.
internal class WebViewTransport(
  private val route: EchTransport,
  base: OkHttpClient = browserClient(route.dns) { NetworkProxyRuntime.currentEchTransport() === route },
  private val gateway: WebViewGateway
) : RNCWebView.ResourceHandler, Closeable {
  companion object {
    // On a cold start a controlling service worker can fetch before there is a
    // WebContents to answer the gateway's client certificate challenge. Once the
    // browser has authenticated this origin, let it schedule its own GETs via the
    // same gateway. Synchronous interception can queue behind its own unread bodies.
    fun workerRead(request: WebResourceRequest): WebResourceResponse? {
      val owner = NetworkProxyRuntime.routeConnections
      if (request.method != "GET" || owner.ech == null) return null
      if (request.url.host?.let(owner::browserConnectedTo) == true) return null
      val url = request.url.toString()
      val window = owner.webViews().singleOrNull {
        it.active() && it.gateway.acceptsWorkerRead(url)
      } ?: return null
      val outbound = try {
        window.gateway.request(request, worker = true) ?: return null
      } catch (_: IllegalArgumentException) {
        return window.failedResponse()
      }
      val destination = request.requestHeaders.header("Sec-Fetch-Dest")
      return window.forward(outbound, request.isForMainFrame || destination == "document", destination, worker = true)
    }

    // The controller belongs to the WebView profile and outlives individual windows.
    private val installWorkerClient = lazy {
      val controller = ServiceWorkerControllerCompat.getInstance()
      controller.serviceWorkerWebSettings.setIncludeCookiesOnShouldInterceptRequestEnabled(true)
      controller.setServiceWorkerClient(object : ServiceWorkerClientCompat() {
        override fun shouldInterceptRequest(request: WebResourceRequest) = workerRead(request)
      })
    }

    fun create(view: RNCWebView): WebViewTransport? {
      val route = NetworkProxyRuntime.currentEchTransport() ?: return null
      if (!WebViewFeature.isFeatureSupported(WebViewFeature.COOKIE_INTERCEPT)) return null
      val gateway = WebViewGateway.attach(view) ?: return null
      WebSettingsCompat.setCookiesIncludedInShouldInterceptRequest(view.settings, true)
      if (!gateway.purpose.locked && WebViewFeature.isFeatureSupported(WebViewFeature.SERVICE_WORKER_BASIC_USAGE) &&
        WebViewFeature.isFeatureSupported(WebViewFeature.SERVICE_WORKER_SHOULD_INTERCEPT_REQUEST)) {
        installWorkerClient.value
      }
      return WebViewTransport(route, gateway = gateway)
    }
  }

  private val owner = NetworkProxyRuntime.routeConnections
  private val calls = mutableSetOf<Call>()
  // Guarded by calls. A gateway Call may already have returned its headers to
  // OkHttp while Chromium still owns the only reader of its response body.
  private val streams = mutableSetOf<VerificationResponseStream>()
  private val sockets = WeakHashMap<Socket, Unit>()
  @Volatile private var closed = false
  private val client = base.newBuilder().addNetworkInterceptor { chain ->
    synchronized(calls) {
      checkActive()
      chain.connection()?.let { sockets[it.socket()] = Unit }
    }
    gateway.checkUpload(chain.call().request())
    chain.proceed(chain.request())
  }.build()

  init {
    if (!owner.track(this)) close()
  }

  // RNCWebView detaches on the UI thread. Route retirement can call close() on
  // a worker, where only the transport and outstanding body transfers may be touched.
  override fun detach() {
    close()
    gateway.detach()
  }

  override fun close() {
    val pending: List<Call>
    val readers: List<VerificationResponseStream>
    val connected: List<Socket>
    synchronized(calls) {
      if (closed) return
      closed = true
      gateway.close()
      pending = calls.toList()
      readers = streams.toList()
      connected = sockets.keys.toList()
      calls.clear()
      streams.clear()
      sockets.clear()
    }
    // HTTP/2 cancellation releases one stream. Close the handler's own connections
    // as well, away from the UI thread, even if Chromium has not released the body.
    Dispatchers.IO.asExecutor().execute {
      pending.forEach(::cancelCall)
      connected.forEach(Socket::closeQuietly)
      readers.forEach(Closeable::closeQuietly)
      client.connectionPool.evictAll()
    }
  }

  private fun cancelCall(call: Call) {
    call.cancel()
    DohCallScope.cancel(call)
  }

  private fun active() = !closed && owner.isCurrent() && NetworkProxyRuntime.currentEchTransport() === route

  private fun checkActive() {
    if (!active()) throw IOException("验证窗口已关闭")
  }

  private fun execute(request: Request): Response {
    // Keep the window purpose local. A locked submission can need a read before its write.
    val input = if (gateway.purpose.locked) {
      request.newBuilder().tag(WebViewPurpose::class.java, gateway.purpose).build()
    } else request
    val call = client.newCall(input)
    fun release() {
      synchronized(calls) { calls.remove(call) }
      gateway.finish(request)
    }
    try {
      synchronized(calls) {
        checkActive()
        calls.add(call)
      }
      gateway.checkUpload(request) { cancelCall(call) }
      val response = call.execute()
      // Chromium reads the body long after execute() leaves OkHttp's dispatcher.
      val body = ReleasingResponseBody(requireNotNull(response.body), release = ::release)
      val builder = response.newBuilder().body(body)
      val excluded = webViewHopFields(response.headers("Connection"))
      for (name in response.headers.names()) {
        if (name.lowercase(Locale.ROOT) in excluded) builder.removeHeader(name)
      }
      return builder.build()
    } catch (error: Throwable) {
      release()
      throw error
    }
  }

  override fun intercept(request: WebResourceRequest): WebResourceResponse? {
    if (!active()) return failedResponse()
    val headers = request.requestHeaders
    val mainFrame = request.isForMainFrame
    fun route(path: String) {
      val host = request.url.host ?: return
      val source = forumSites.identify(host) ?: return
      ReadNetworkDiagnostics.record(mapOf(
        "operation" to "request", "phase" to "webview-route", "source" to source,
        "webRoute" to path, "outcome" to when (path) {
          "browser", "delegated" -> "noop"
          "blocked" -> "failure"
          else -> "success"
        }
      ))
    }
    val outbound = try {
      gateway.request(request) ?: run {
        if (request.method in setOf("POST", "PUT", "PATCH", "DELETE")) route("browser")
        else if (mainFrame) route("delegated")
        return null
      }
    } catch (_: IllegalArgumentException) {
      route("blocked")
      return failedResponse()
    }
    outbound.tag(WebViewPath::class.java)?.let { route(it.value) }
    return forward(outbound, mainFrame, headers.header("Sec-Fetch-Dest"))
  }

  private fun forward(
    outbound: Request, mainFrame: Boolean, destination: String?, worker: Boolean = false
  ): WebResourceResponse {
    val url = outbound.url
    val resource = webViewResource(outbound, gateway.purpose, mainFrame, destination, worker)
    val source = managedCookieSourceForHost(url.host) ?: "other"
    val started = if (resource == "cdk-post") System.nanoTime() else null
    fun record(error: Exception? = null, status: Int? = null, body: Boolean = false) {
      if (!active()) return
      val fields = verificationFailureFields(source, resource, error, status, body)
      ReadNetworkDiagnostics.record(if (started == null) fields else fields + mapOf(
        "callId" to opaqueNetworkIdentity(outbound),
        "elapsedMs" to TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started)
      ))
    }
    val timing = if (resource == "cdk-page" || resource == "forum-page") WebPageTiming(resource) else null
    return try {
      val response = if (!gateway.purpose.locked) {
        gateway.verificationResponse(outbound, mainFrame) { execute(it) }
      } else execute(outbound)
      try {
        if (active() && response.isRedirect) {
          gateway.nextRead(outbound, response)?.let { target ->
            return response.use {
              val next = WebResourceResponseCompat(
                "text/plain", "UTF-8", 409, "Read required",
                mapOf("Cache-Control" to "no-store", NEXT_GET to target.toString()), ByteArrayInputStream(byteArrayOf())
              )
              val cookies = it.headers("Set-Cookie")
              if (cookies.isNotEmpty()) next.setCookies(cookies)
              next.toWebResourceResponse()
            }
          }
        }
        // WebResourceResponse cannot express any remaining 3xx. Never retry outside ECH.
        if (!active() || response.code !in 200..599 || response.code in 300..399) {
          response.close()
          record(status = response.code)
          return failedResponse()
        }
        // EchSocketFactory reports the handshake once per TLS connection.
        // Responses on a pooled socket are still separate HTTP events.
        if (response.code >= 400) record(status = response.code)
        else if (timing != null) timing.headers(response.code)
        else ReadNetworkDiagnostics.record(mapOf(
          "operation" to "request", "phase" to "response-headers", "source" to source,
          "resource" to resource, "outcome" to "success", "status" to response.code
        ))
        webResponse(response, timing) { record(it, body = true) }
      } catch (e: Exception) {
        response.close()
        throw e
      }
    } catch (e: IOException) {
      record(e)
      failedResponse()
    } catch (e: IllegalArgumentException) {
      record(e)
      failedResponse()
    }
  }

  private fun webResponse(response: Response, timing: WebPageTiming?, onReadFailure: (IOException) -> Unit): WebResourceResponse {
    val body = requireNotNull(response.body)
    val type = body.contentType()
    val headers = response.headers.names()
      .filterNot { it.lowercase(Locale.ROOT) in ignoredResponseHeaders || it.equals(NEXT_GET, true) }
      .associateWith { response.headers(it).joinToString(", ") }
    val stream = VerificationResponseStream(
      body.byteStream(), ::active, timing,
      released = { synchronized(calls) { streams.remove(it) } },
      onFailure = onReadFailure
    )
    val result = WebResourceResponseCompat(
      type?.let { "${it.type}/${it.subtype}" } ?: "application/octet-stream", type?.charset()?.name(), response.code,
      response.message.takeIf { it.isNotBlank() && it.all { c -> c.code in 32..126 } } ?: "HTTP ${response.code}",
      headers, stream
    )
    val cookies = response.headers("Set-Cookie")
    if (cookies.isNotEmpty()) result.setCookies(cookies)
    val responseForBrowser = result.toWebResourceResponse()
    // Closing the window and handing the stream to Chromium are mutually exclusive.
    // If close won, forward() still owns the response and closes it on this worker.
    synchronized(calls) {
      checkActive()
      streams.add(stream)
    }
    return responseForBrowser
  }

  private fun failedResponse() = WebResourceResponse(
    "text/plain", "UTF-8", 502, "Bad Gateway", mapOf("Cache-Control" to "no-store"), ByteArrayInputStream(byteArrayOf())
  )
}

internal const val BROWSER_READ_TIMEOUT_SECONDS = 14L

// Browser calls have no native cookie jar or automatic redirects. They join
// the same route and connections as native calls only after window admission.
internal fun browserClient(
  resolver: DohResolver?,
  sender: GatewaySender = GatewaySender { request, plan, caller ->
    NetworkProxyRuntime.gatewaySender(NetworkProxyRuntime.currentReadNetworkGeneration()).send(request, plan, caller)
  },
  owner: RouteConnections = NetworkProxyRuntime.routeConnections,
  current: () -> Boolean
): OkHttpClient {
  require(resolver != null || owner is RouteConnections.Probe)
  return OkHttpClient.Builder()
    .cookieJar(okhttp3.CookieJar.NO_COOKIES)
    .followRedirects(false).followSslRedirects(false)
    .proxy(Proxy.NO_PROXY)
    .readTimeout(BROWSER_READ_TIMEOUT_SECONDS, TimeUnit.SECONDS)
    .addInterceptor(DohCallScope)
    .addInterceptor(SingleShotUploadInterceptor())
    .addNetworkInterceptor(SingleShotUploadNetworkGuard())
    .eventListener(object : okhttp3.EventListener() {
      override fun callStart(call: Call) { owner.register(call) }
      override fun canceled(call: Call) { DohCallScope.cancel(call) }
      override fun callEnd(call: Call) { owner.unregister(call) }
      override fun callFailed(call: Call, ioe: IOException) { owner.unregister(call) }
    })
    .addInterceptor { chain ->
      if (!current() || owner.dns !== resolver || !owner.isCurrent()) throw IOException("网页线路已失效")
      chain.proceed(chain.request())
    }
    .addInterceptor(GatewayDispatch(GatewaySender { request, plan, caller ->
      if (owner !== plan.owner || !current()) throw IOException("网页线路已失效")
      sender.send(request, plan, caller)
    }, GatewayDispatch.Lane.BROWSER))
    .build()
}

internal class VerificationResponseStream(
  input: InputStream,
  private val active: () -> Boolean = { true },
  private val timing: WebPageTiming? = null,
  private val released: (VerificationResponseStream) -> Unit = {},
  private val onFailure: (IOException) -> Unit
) : FilterInputStream(input) {
  private enum class State { OPEN, EOF, CLOSED }
  private var state = State.OPEN

  // The window cancels calls and sockets before closing readers on an IO worker.
  // Do not close an Okio buffer concurrently with a read from Chromium.
  @Synchronized override fun read(): Int = observe { super.read() }
  @Synchronized override fun read(bytes: ByteArray, offset: Int, length: Int): Int {
    if (offset < 0 || length < 0 || offset > bytes.size - length) throw IndexOutOfBoundsException()
    if (length == 0) return 0
    return observe { super.read(bytes, offset, length) }
  }

  @Synchronized override fun available(): Int = if (state == State.OPEN) super.available() else 0

  @Synchronized override fun close() {
    if (state == State.OPEN) finish(State.CLOSED)
  }

  private fun finish(terminal: State) {
    state = terminal
    try {
      super.close()
    } finally {
      released(this)
    }
  }

  private inline fun observe(read: () -> Int): Int {
    when (state) {
      State.EOF -> return -1
      State.CLOSED -> throw IOException("响应正文已关闭")
      State.OPEN -> Unit
    }
    try {
      if (!active()) throw IOException("验证窗口已关闭")
      val count = read()
      if (!active()) throw IOException("验证窗口已关闭")
      if (count < 0) {
        finish(State.EOF)
        timing?.end()
      }
      return count
    } catch (error: IOException) {
      closeQuietly()
      if (active()) {
        timing?.failed()
        onFailure(error)
      }
      throw error
    }
  }
}

internal fun webViewResource(
  request: Request, purpose: WebViewPurpose, mainFrame: Boolean, destination: String?, worker: Boolean = false
): String = when {
  worker -> "worker-read"
  purpose == WebViewPurpose.LOGOUT -> if (request.method == "GET") "logout-csrf" else "logout"
  purpose == WebViewPurpose.SUBMIT -> if (request.method == "GET") "login-prepare" else "login-submit"
  mainFrame -> when (request.url.host) {
    "cdk.linux.do" -> "cdk-page"
    "linux.do" -> "forum-page"
    else -> "document"
  }
  request.method == "POST" && request.url.host == "cdk.linux.do" -> "cdk-post"
  request.method == "POST" && request.url.host == "linux.do" -> "forum-post"
  destination == "script" -> "script"
  destination == "style" -> "style"
  else -> "other"
}

// A synthetic WebView 502 otherwise hides whether DNS, TLS, or an upstream response failed.
internal fun verificationFailureFields(
  source: String, resource: String, error: Exception?, status: Int?, body: Boolean = false
): Map<String, Any> = buildMap {
  put("operation", "request")
  put("phase", "verification-failed")
  put("source", source)
  put("outcome", "failure")
  put("resource", resource)
  val dnsError = error.dnsFailure()
  put("verificationFailure", when {
    body -> "body"
    dnsError != null -> "dns"
    error is SSLException -> "tls"
    error is IOException -> "transport"
    status != null && status in 300..399 -> "redirect"
    status != null && status in 400..599 -> "http"
    else -> "response"
  })
  if (status != null && status in 100..599) put("status", status)
  if (!body && (error != null || status != null && status !in 200..599 || status in 300..399)) {
    put("localGateway502", true)
  }
  if (dnsError != null) put("dnsQuery", if (dnsError is HttpsLookupFailure) "https" else "address")
  if (error is IOException) putSocketFailureFields(error, this)
}

private const val NEXT_GET = "X-WZ-Next-Get"
private val ignoredResponseHeaders = setOf("set-cookie", "set-cookie2")

