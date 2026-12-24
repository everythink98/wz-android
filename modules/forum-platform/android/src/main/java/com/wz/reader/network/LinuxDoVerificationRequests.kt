package com.wz.reader

import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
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
import java.net.UnknownHostException
import java.util.Locale
import java.util.WeakHashMap
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.asExecutor
import okhttp3.Call
import okhttp3.Dns
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody

// Chromium owns cookie selection and storage. An independent HTTP client must never
// supply the forum cookie jar or follow a navigation under the first URL's origin.
internal class LinuxDoVerificationRequests(
  private val route: EchTransport,
  base: OkHttpClient = verificationClient(route)
) : RNCWebView.ResourceHandler, Closeable {
  companion object {
    fun create(settings: WebSettings): LinuxDoVerificationRequests? {
      val route = NetworkProxyRuntime.currentEchTransport() ?: return null
      if (!WebViewFeature.isFeatureSupported(WebViewFeature.COOKIE_INTERCEPT)) return null
      WebSettingsCompat.setCookiesIncludedInShouldInterceptRequest(settings, true)
      return LinuxDoVerificationRequests(route)
    }
  }

  private val owner = NetworkProxyRuntime.routeConnections
  private val calls = mutableSetOf<Call>()
  private val preflights = mutableSetOf<DohQueries.Lookup>()
  private val sockets = WeakHashMap<Socket, Unit>()
  @Volatile private var closed = false
  private val client = base.newBuilder().addInterceptor { chain ->
    // callStart may have retired the handler before dispatcher registration.
    checkActive()
    chain.proceed(chain.request())
  }.addNetworkInterceptor { chain ->
    synchronized(calls) {
      checkActive()
      sockets[requireNotNull(chain.connection()).socket()] = Unit
    }
    chain.proceed(chain.request())
  }.build()

  init {
    if (!owner.track(this)) close()
  }

  override fun close() {
    val pending: List<Call>
    val resolving: List<DohQueries.Lookup>
    val connected: List<Socket>
    synchronized(calls) {
      if (closed) return
      closed = true
      pending = calls.toList()
      resolving = preflights.toList()
      connected = sockets.keys.toList()
      calls.clear()
      preflights.clear()
      sockets.clear()
    }
    // HTTP/2 cancellation releases one stream. Close the handler's own connections
    // as well, away from the UI thread, even if Chromium has not released the body.
    Dispatchers.IO.asExecutor().execute {
      resolving.forEach(DohQueries.Lookup::cancel)
      pending.forEach { call ->
        call.cancel()
        DohCallScope.cancel(call)
      }
      connected.forEach(Socket::closeQuietly)
      client.connectionPool.evictAll()
    }
  }

  private fun active() = !closed && owner.isCurrent() && NetworkProxyRuntime.currentEchTransport() === route

  private fun checkActive() {
    if (!active()) throw IOException("验证窗口已关闭")
  }

  private fun preflight(host: String): ByteArray? {
    val lookup = route.dns.newLookup()
    synchronized(calls) {
      checkActive()
      preflights.add(lookup)
    }
    try {
      return route.dns.echConfig(host, lookup)
    } finally {
      synchronized(calls) { preflights.remove(lookup) }
    }
  }

  private fun execute(request: Request): Response {
    val call = client.newCall(request)
    synchronized(calls) {
      checkActive()
      calls.add(call)
    }
    fun release() {
      synchronized(calls) { calls.remove(call) }
    }
    try {
      val response = call.execute()
      // Chromium reads the body long after execute() leaves OkHttp's dispatcher.
      val body = ReleasingResponseBody(requireNotNull(response.body), release = ::release)
      return response.newBuilder().body(body).build()
    } catch (error: Throwable) {
      release()
      throw error
    }
  }

  override fun intercept(request: WebResourceRequest): WebResourceResponse? {
    val url = verificationUrl(request.method, request.url.toString()) ?: return null
    if (!active()) return failedResponse()
    // Login and OAuth need browser navigation and cookies even inside this window.
    // CDK's own /login is part of the verification flow.
    if (url.host == "linux.do" && url.pathSegments.firstOrNull() in loginPaths) return null
    val mainFrame = request.isForMainFrame
    val destination = request.requestHeaders.entries.firstOrNull { it.key.equals("Sec-Fetch-Dest", true) }?.value
    fun record(error: Exception? = null, status: Int? = null, body: Boolean = false, configQuery: Boolean = false) {
      if (!active()) return
      ReadNetworkDiagnostics.record(verificationFailureFields(mainFrame, destination, error, status, body, configQuery))
    }
    // WebView keeps its own HTTP stack for origins without ECH, including browser redirects.
    val config = try {
      preflight(url.host)
    } catch (e: IOException) {
      record(UnknownHostException().apply { initCause(e) }, configQuery = true)
      return failedResponse()
    } catch (e: IllegalArgumentException) {
      record(e)
      return failedResponse()
    }
    if (!active()) return failedResponse()
    if (config == null) return null
    return try {
      val response = verificationResponse(verificationGet(url, request.requestHeaders), mainFrame, ::active, ::execute)
      try {
        // WebResourceResponse cannot express any remaining 3xx. Never retry outside ECH.
        if (!active() || response.code !in 200..599 || response.code in 300..399) {
          response.close()
          record(status = response.code)
          return failedResponse()
        }
        if (response.code >= 400) record(status = response.code)
        webResponse(response) { record(it, body = true) }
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

  private fun webResponse(response: Response, onReadFailure: (IOException) -> Unit): WebResourceResponse {
    val body = requireNotNull(response.body)
    val type = body.contentType()
    val headers = response.headers.names()
      .filterNot { it.lowercase(Locale.ROOT) in ignoredResponseHeaders }
      .associateWith { response.headers(it).joinToString(", ") }
    val result = WebResourceResponseCompat(
      type?.let { "${it.type}/${it.subtype}" } ?: "application/octet-stream", type?.charset()?.name(), response.code,
      response.message.takeIf { it.isNotBlank() && it.all { c -> c.code in 32..126 } } ?: "HTTP ${response.code}",
      headers, VerificationResponseStream(body.byteStream(), ::active, onReadFailure)
    )
    val cookies = response.headers("Set-Cookie")
    if (cookies.isNotEmpty()) result.setCookies(cookies)
    return result.toWebResourceResponse()
  }

  private fun failedResponse() = WebResourceResponse(
    "text/plain", "UTF-8", 502, "Bad Gateway", mapOf("Cache-Control" to "no-store"), ByteArrayInputStream(byteArrayOf())
  )
}

private const val CDK_ROOT = "https://cdk.linux.do/"
private const val SCRIPT_ROOT = "/cdn-cgi/challenge-platform/"
private val precursor = Regex("${SCRIPT_ROOT}h/[a-z]+/scripts/precursor/[a-zA-Z0-9_-]+/main[.]js")
private val turnstile = Regex("/turnstile/v0/[a-z]+/[a-zA-Z0-9_-]+/api[.]js")

private fun isPublicScriptRedirect(source: HttpUrl, target: HttpUrl): Boolean {
  if (!source.isHttps || source.port != 443 || !target.isHttps || target.host != source.host ||
    target.port != source.port || target.username.isNotEmpty() || target.password.isNotEmpty() ||
    target.fragment != null) return false
  return when (source.host) {
    "linux.do", "cdk.linux.do" ->
      source.encodedPath == SCRIPT_ROOT + "scripts/precursor/main.js" && precursor.matches(target.encodedPath)
    "challenges.cloudflare.com" -> source.encodedPath == "/turnstile/v0/api.js" && turnstile.matches(target.encodedPath)
    else -> false
  }
}

internal fun verificationResponse(
  request: Request, mainFrame: Boolean, active: () -> Boolean, execute: (Request) -> Response
): Response {
  val response = execute(request)
  if (!response.isRedirect || request.method != "GET" || !active()) return response
  val location = response.headers("Location").singleOrNull() ?: return response
  val target = request.url.resolve(location) ?: return response
  if (mainFrame) {
    // Only the browser may load the final document, choose its cookies and report
    // its URL to the verification controller. Never interpolate a Location into HTML.
    if (request.url.toString() != CDK_ROOT || target.toString() != CDK_ROOT + "login") return response
    return response.use {
      Response.Builder().request(request).protocol(it.protocol).code(200).message("OK")
        .header("Cache-Control", "no-store")
        .apply { for (cookie in it.headers("Set-Cookie")) addHeader("Set-Cookie", cookie) }
        .body("""<!doctype html><meta http-equiv="refresh" content="0;url=/login">"""
          .toResponseBody("text/html; charset=utf-8".toMediaType()))
        .build()
    }
  }

  // These public scripts are versioned by a single same-origin redirect. Chromium
  // selected cookies for the original path only. Don't replay them on the new path.
  if (!isPublicScriptRedirect(request.url, target) || response.header("Set-Cookie") != null) return response
  response.close()
  val script = execute(request.newBuilder().url(target).removeHeader("Cookie").build())
  val mime = script.body?.contentType()
  if (script.header("Set-Cookie") != null || (script.isSuccessful &&
      (mime?.type !in setOf("text", "application") || mime?.subtype !in setOf("javascript", "x-javascript", "ecmascript")))) {
    script.close()
    throw InvalidVerificationScript()
  }
  return script
}

internal fun verificationClient(route: EchTransport): OkHttpClient {
  val base = OkHttpClient()
  val tls = EchSocketFactory(base.sslSocketFactory, ::recordEchHandshake, requireEch = true) { route }
  return base.newBuilder()
    .addInterceptor(DohCallScope)
    .addNetworkInterceptor(DohCallScope.beforeSend)
    .sslSocketFactory(tls, requireNotNull(base.x509TrustManager))
    .hostnameVerifier(DohCallScope.originVerifier(base.hostnameVerifier))
    .proxy(Proxy.NO_PROXY)
    .dns(object : Dns {
      override fun lookup(hostname: String) = DohCallScope.lookup(route.dns, hostname)
    })
    .followRedirects(false)
    .followSslRedirects(false)
    // Chromium reads the stream after intercept() returns. A whole-call deadline
    // cuts off even a progressing script, including time spent queued in WebView.
    .readTimeout(14, TimeUnit.SECONDS)
    .build()
}

internal class VerificationResponseStream(
  input: InputStream,
  private val active: () -> Boolean = { true },
  private val onFailure: (IOException) -> Unit
) : FilterInputStream(input) {
  override fun read(): Int = observe { super.read() }
  override fun read(bytes: ByteArray, offset: Int, length: Int): Int = observe { super.read(bytes, offset, length) }

  private inline fun observe(read: () -> Int): Int = try {
    if (!active()) throw IOException("验证窗口已关闭")
    read().also { if (!active()) throw IOException("验证窗口已关闭") }
  } catch (e: IOException) {
    onFailure(e)
    throw e
  }
}

// A synthetic WebView 502 otherwise hides whether DNS, TLS, or an upstream response failed.
private class InvalidVerificationScript : IOException("验证脚本响应无效")
private val loginPaths = setOf("login", "auth")

internal fun verificationFailureFields(
  mainFrame: Boolean, destination: String?, error: Exception?, status: Int?, body: Boolean = false,
  configQuery: Boolean = false
): Map<String, Any> = buildMap {
  put("operation", "request")
  put("phase", "verification-failed")
  put("source", "linuxdo")
  put("outcome", "failure")
  put("resource", when {
    mainFrame -> "document"
    destination == "script" -> "script"
    destination == "style" -> "style"
    else -> "other"
  })
  val dnsError = error.dnsFailure()
  put("verificationFailure", when {
    body -> "body"
    dnsError != null -> "dns"
    error is SSLException -> "tls"
    error is InvalidVerificationScript -> "response"
    error is IOException -> "transport"
    status != null && status in 300..399 -> "redirect"
    status != null && status in 400..599 -> "http"
    else -> "response"
  })
  if (status != null && status in 100..599) put("status", status)
  if (dnsError != null) put("dnsQuery", if (configQuery || dnsError is HttpsLookupFailure) "https" else "address")
  if (error is IOException && error !is InvalidVerificationScript) putSocketFailureFields(error, this)
}

private val ignoredResponseHeaders = setOf(
  "set-cookie", "set-cookie2", "connection", "keep-alive", "transfer-encoding", "proxy-authenticate", "upgrade"
)

internal fun verificationUrl(method: String, raw: String): HttpUrl? {
  if (method != "GET") return null
  val url = raw.toHttpUrlOrNull() ?: return null
  if (!url.isHttps || url.port != 443 || url.username.isNotEmpty() || url.password.isNotEmpty()) return null
  if (isLocalDevHost(url.host) || runCatching { normalizePublicTargetHost(url.host) }.isFailure) return null
  return url
}

private val requestHeaders = setOf(
  "user-agent", "accept", "accept-language", "referer", "origin", "cookie", "sec-fetch-dest",
  "sec-fetch-mode", "sec-fetch-site", "sec-fetch-user", "upgrade-insecure-requests"
)

internal fun verificationGet(url: HttpUrl, headers: Map<String, String>): Request {
  val builder = Request.Builder().url(url)
  for ((name, value) in headers) {
    if (name.lowercase(Locale.ROOT) in requestHeaders) builder.header(name, value)
  }
  return builder.build()
}
