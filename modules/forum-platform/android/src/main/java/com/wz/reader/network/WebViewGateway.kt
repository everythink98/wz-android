package com.wz.reader

import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.text.TextUtils
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import com.reactnativecommunity.webview.RNCWebView
import java.io.Closeable
import java.io.IOException
import java.nio.ByteBuffer
import java.util.Locale
import java.util.UUID
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.asExecutor
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.json.JSONArray
import org.json.JSONException

private const val BRIDGE = "WzRequestBody"
private const val MARKER = "X-WZ-Body"
private const val MAX_PART = 64 * 1024
private const val MAX_METADATA = 16 * 1024
private const val NODESEEK = "https://www.nodeseek.com"
private val writes = setOf("POST", "PUT", "PATCH", "DELETE")
private val identifier = Regex("[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")
private val formMarker = Regex("[?&]__wz_form=(" + identifier.pattern + ")$")
internal class WebViewPath(val value: String, val redirectedForm: Boolean = false)
internal enum class WebViewPurpose {
  DOCUMENT, LOGIN, READ, SUBMIT, LOGOUT;

  val locked get() = this == SUBMIT || this == LOGOUT
}
private val connectionFields = setOf(
  "connection", "keep-alive", "proxy-connection", "proxy-authenticate", "proxy-authorization",
  "transfer-encoding", "upgrade", "te", "trailer"
)
private val managedRequestFields = setOf("host", "accept-encoding", "content-length", "if-modified-since", "if-none-match")

// RFC 9110 §7.6.1. A Connection field can name additional hop-specific
// fields, including across multiple lines. OkHttp owns the new hop's framing.
internal fun webViewHopFields(connection: List<String>): Set<String> {
  if (connection.isEmpty()) return connectionFields
  return buildSet {
    addAll(connectionFields)
    for (line in connection) for (token in line.split(',')) {
      if (token.isNotBlank()) add(token.trim().lowercase(Locale.ROOT))
    }
  }
}

private fun HttpUrl.secureOrigin(): String? =
  if (isHttps && port == 443 && username.isEmpty() && password.isEmpty()) "https://$host" else null

internal fun Map<String, String>.header(name: String) = entries.firstOrNull { it.key.equals(name, true) }?.value

// One instance per managed WebView. Nothing here is exposed to React Native,
// other WebViews or the local proxy. A message alone can never start a request.
internal class WebViewGateway(
  private val origins: Set<String>,
  val purpose: WebViewPurpose = WebViewPurpose.DOCUMENT,
  private val now: () -> Long = SystemClock::elapsedRealtime
) : Closeable {
  companion object {
    // Login windows may navigate off-site. Only the declared forum receives a
    // handler. The navigation callback still controls which documents can open.
    internal fun forWindow(mode: String?, locked: Boolean, navigation: Set<String>, forum: String?): WebViewGateway? {
      if (forum != null) {
        if (locked || navigation.isNotEmpty() || forumSites.login(forum) == null) return null
        return when (mode) {
          "document" -> WebViewGateway(setOf(forum), WebViewPurpose.LOGIN)
          "read" -> WebViewGateway(setOf(forum), WebViewPurpose.READ)
          else -> null
        }
      }
      val origins = navigation
      if (!forumSites.allowsDocument(origins)) return null
      if (locked && origins.singleOrNull()?.let(forumSites::login) == null) return null
      val purpose = when (mode) {
        "document" -> WebViewPurpose.DOCUMENT.takeUnless { locked }
        "submit" -> WebViewPurpose.SUBMIT.takeIf { locked && origins.size == 1 }
        "logout" -> WebViewPurpose.LOGOUT.takeIf { locked && origins.size == 1 }
        else -> null
      } ?: return null
      return WebViewGateway(origins, purpose)
    }

    fun attach(view: RNCWebView): WebViewGateway? {
      val gateway = forWindow(
        view.appRequestMode, view.blocksAllAndroidMainFrameNavigations(), view.appRequestOrigins, view.appRequestOrigin
      ) ?: return null
      if (gateway.purpose == WebViewPurpose.READ) {
        gateway.configureRead(view.settings)
        return gateway
      }
      val origins = gateway.origins
      if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER) ||
        !WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_ARRAY_BUFFER) ||
        !WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) return gateway
      val source = view.context.assets.open("webview-request-body.js").bufferedReader().use { it.readText() }
      val handler = Handler(Looper.getMainLooper())
      WebViewCompat.addWebMessageListener(view, BRIDGE, origins) { _, message, origin, main, reply ->
        if (!main) return@addWebMessageListener
        when (message.type) {
          WebMessageCompat.TYPE_STRING -> gateway.cancel(origin.toString(), message.data.orEmpty())
          WebMessageCompat.TYPE_ARRAY_BUFFER -> {
            val result = gateway.stage(origin.toString(), message.arrayBuffer) { ack ->
              handler.post { reply.postMessage(ack) }
            }
            if (result != null) reply.postMessage(result)
          }
        }
      }
      val scoped = "{ const allowedOrigins = ${JSONArray(origins)}; " +
        "const allowWorkerUploads = ${!gateway.purpose.locked};\n$source\n}"
      val script = WebViewCompat.addDocumentStartJavaScript(view, scoped, origins)
      gateway.cleanup = {
        script.remove()
        WebViewCompat.removeWebMessageListener(view, BRIDGE)
      }
      return gateway
    }
  }

  private class Upload(
    val origin: String, val method: String, val url: HttpUrl, val kind: String, val body: RequestBody,
    val expires: Long, val redirectedForm: Boolean = false, var claimed: Boolean = false
  ) {
    var onCancel: (() -> Unit)? = null
    fun close() = (body as? WebViewUpload)?.close()
  }
  private val uploads = mutableMapOf<String, Upload>()
  private var closed = false
  private var cleanup: (() -> Unit)? = null

  fun acceptsWorkerRead(url: String) = !purpose.locked && url.toHttpUrlOrNull()?.secureOrigin() in origins

  // Guest controls and the current user come from the DOM. Avatars and topic
  // previews must not occupy the worker while the invisible page is loading.
  fun configureRead(settings: WebSettings) {
    if (purpose != WebViewPurpose.READ || origins.singleOrNull() != NODESEEK || settings.blockNetworkImage) return
    settings.blockNetworkImage = true
    cleanup = { settings.blockNetworkImage = false }
  }

  @Synchronized override fun close() {
    closed = true
    uploads.values.forEach { it.close() }
    uploads.clear()
  }

  fun detach() {
    close()
    cleanup?.invoke()
    cleanup = null
  }

  fun cancel(origin: String, id: String) {
    val upload = synchronized(this) {
      if (uploads[id]?.origin != origin) return
      uploads.remove(id)!!
    }
    upload.close()
    // The bridge runs on the UI thread. Retire the marker immediately, but
    // never close network sockets here or under the gateway lock.
    upload.onCancel?.let { Dispatchers.IO.asExecutor().execute(it) }
  }

  // A cancellation between DNS and the call must also prevent the next step.
  // Match by body identity so late cleanup cannot affect a reused marker.
  @Synchronized fun checkUpload(request: Request, onCancel: (() -> Unit)? = null) {
    if (request.body == null || request.tag(WebViewPath::class.java)?.value == "form") return
    val upload = uploads.values.firstOrNull { it.claimed && it.body === request.body }
      ?: throw IOException("请求已取消")
    if (onCancel != null) upload.onCancel = onCancel
  }

  fun finish(request: Request) = finish(request.body)

  @Synchronized private fun finish(body: RequestBody?) {
    if (body == null) return
    uploads.values.removeAll { it.claimed && it.body === body }
    (body as? WebViewUpload)?.close()
  }

  private fun expire(time: Long) {
    uploads.values.removeAll {
      val expired = !it.claimed && it.expires <= time
      if (expired) it.close()
      expired
    }
  }

  // A 307 authorizes one new destination, never another attempt at the old one.
  // Keep the bytes in this window. Chromium selects cookies for the next POST.
  @Synchronized internal fun moveForm(request: Request, target: HttpUrl): HttpUrl? {
    val path = request.tag(WebViewPath::class.java) ?: return null
    val body = request.body ?: return null
    val origin = request.url.secureOrigin() ?: return null
    if (closed || path.value != "form" || path.redirectedForm || request.method != "POST" ||
      origin !in origins || target.secureOrigin() != origin || target == request.url ||
      target.fragment != null || "__wz_form" in target.queryParameterNames) return null
    val time = now()
    expire(time)
    if (uploads.size >= 16) return null
    val id = UUID.randomUUID().toString()
    uploads[id] = Upload(origin, "POST", target, "form", body, time + 10_000, redirectedForm = true)
    return target.newBuilder().addQueryParameter("__wz_form", id).build()
  }

  // A four-byte metadata length, UTF-8 tuple and raw bytes (including any
  // multipart delimiters). Only the writer acknowledges continuation packets.
  @Synchronized fun stage(origin: String, packet: ByteArray, ack: ((String) -> Unit)? = null): String? {
    if (closed || purpose == WebViewPurpose.READ || origin !in origins || packet.size < 4) return null
    val size = ByteBuffer.wrap(packet).int
    if (size !in 1..MAX_METADATA || size > packet.size - 4) return null
    val meta = try {
      JSONArray(String(packet, 4, size, Charsets.UTF_8))
    } catch (_: JSONException) {
      return null
    }
    val id = meta.optString(0)
    if (!identifier.matches(id)) return null
    val method = meta.optString(1)
    val url = meta.optString(2).toHttpUrlOrNull()
    val kind = meta.optString(3)
    val offset = meta.optLong(4, -1)
    val last = meta.opt(5) as? Boolean ?: return "!$id"
    val time = now()
    expire(time)
    if (meta.length() != 6 || method !in writes || url == null || url.secureOrigin() !in origins ||
      url.fragment != null || offset < 0 || packet.size - 4 - size > MAX_PART ||
      kind !in setOf("form", "fetch", "xhr")) return "!$id"
    if (kind == "form" && (method != "POST" || url.secureOrigin() != origin || !last || offset != 0L)) return "!$id"
    if (purpose == WebViewPurpose.LOGOUT &&
      (kind != "fetch" || !last || offset != 0L || logoutUrl(method, url.toString()) == null)) return "!$id"
    val bytes = packet.copyOfRange(4 + size, packet.size)
    if (offset == 0L) {
      if (id in uploads || uploads.size >= 16 || (!last && bytes.isEmpty())) return "!$id"
      val body = if (last) bytes.toRequestBody() else WebViewUpload(bytes)
      uploads[id] = Upload(origin, method, url, kind, body, time + 10_000)
      return id
    }
    val entry = uploads[id] ?: return "!$id"
    val body = entry.body as? WebViewUpload ?: return "!$id"
    if (ack == null || entry.origin != origin || entry.method != method || entry.url != url || entry.kind != kind ||
      !body.offer(offset, bytes, last) { ok -> ack(if (ok) id else "!$id") }) return "!$id"
    return null
  }

  @Synchronized private fun claim(
    id: String, method: String, url: HttpUrl, form: Boolean, resource: WebResourceRequest
  ): Upload {
    val upload = requireNotNull(uploads[id])
    require(!upload.claimed)
    val headers = resource.requestHeaders
    val source = headers.header("Origin")
    val crossOrigin = upload.origin != url.secureOrigin()
    val valid = upload.method == method && upload.url == url && upload.expires > now() &&
      resource.isForMainFrame == form && form == (upload.kind == "form") &&
      if (crossOrigin) {
        source == upload.origin && headers.header("Sec-Fetch-Mode")?.let { it != "cors" } != true
      } else {
        (source == null || source == upload.origin) &&
          headers.header("Sec-Fetch-Site")?.let { it != "same-origin" } != true
      }
    if (!valid || form) uploads.remove(id)
    if (!valid) upload.close()
    require(valid)
    upload.claimed = true
    return upload
  }

  // Only the isolated shell can consume a same-origin read instruction.
  // The site must explicitly opt into the read. Never synthesize a second write.
  fun nextRead(request: Request, response: Response): HttpUrl? {
    if (!purpose.locked || response.code !in 301..303 ||
      request.method !in setOf("GET", "POST")) return null
    val target = request.url.resolve(response.headers("Location").singleOrNull() ?: return null) ?: return null
    if (target.secureOrigin() != origins.single() || target == request.url || target.fragment != null) return null
    if (purpose == WebViewPurpose.LOGOUT && logoutUrl("GET", target.toString()) == null) return null
    return target
  }

  // A marked write must match exactly once. A mismatched/expired marker
  // cannot fall through to Chromium or become a second submission.
  fun request(resource: WebResourceRequest, worker: Boolean = false): Request? {
    val headers = resource.requestHeaders
    val raw = resource.url.toString()
    val form = formMarker.find(raw)
    val marker = headers.header(MARKER) ?: form?.groupValues?.get(1)
    val method = resource.method
    // Ordinary GETs, including redirects, always belong to Chromium via the proxy.
    // A worker has no window to answer a first client-certificate challenge.
    if (worker && (method != "GET" || marker != null || purpose.locked)) return null
    if (method == "GET" && marker == null && !worker && !purpose.locked) return null
    val url = (if (form == null) raw else raw.substring(0, form.range.first)).toHttpUrlOrNull()
    if (purpose.locked) {
      require(!resource.isForMainFrame && form == null && origins.size == 1)
      require(url?.secureOrigin() == origins.single() && headers.header("Origin")?.let { it != origins.single() } != true)
      if (purpose == WebViewPurpose.LOGOUT) require(logoutUrl(method, raw) != null)
      else require(method == "GET" || method == "POST")
      // An unstaged write must never be retried by Chromium on a reused connection.
      require(method == "GET" || marker != null)
    }
    if (url == null || url.secureOrigin() !in origins) {
      require(marker == null)
      return null
    }
    val excluded = webViewHopFields(headers.filterKeys { it.equals("Connection", true) }.values.toList())
    val forwarded = headers.filterKeys { it.lowercase(Locale.ROOT) !in excluded }
    val upload = if (marker != null) {
      require(form == null || headers.header(MARKER) == null)
      claim(marker, method, url, form != null, resource)
    } else null
    return try {
      buildRequest(url, method, forwarded, upload)
    } catch (error: IllegalArgumentException) {
      finish(upload?.body)
      throw error
    }
  }

  private fun buildRequest(url: HttpUrl, method: String, forwarded: Map<String, String>, upload: Upload?): Request? {
    val builder = Request.Builder().url(url)
    if (upload != null) {
      if (purpose == WebViewPurpose.LOGOUT) {
        require(upload.kind == "fetch" && upload.body !is WebViewUpload)
        return logoutRequest(url, forwarded, method, upload.body)
      }
      val path = when {
        upload.origin != url.secureOrigin() -> "cors"
        upload.body is WebViewUpload -> "chunks"
        else -> upload.kind
      }
      builder.method(method, upload.body).header(UPLOAD_SINGLE_SHOT_HEADER, "1")
        .tag(WebViewPath::class.java, WebViewPath(path, upload.redirectedForm))
    } else if (method != "GET") return null
    else if (purpose == WebViewPurpose.LOGOUT) return logoutRequest(url, forwarded)
    for ((name, value) in forwarded) {
      val normalized = name.lowercase(Locale.ROOT)
      if (normalized !in managedRequestFields && !normalized.startsWith("x-wz-") && !normalized.startsWith("proxy-")) {
        builder.header(name, value)
      }
    }
    if (upload?.kind == "form") builder.header("Content-Type", "application/x-www-form-urlencoded")
    return builder.build()
  }
}

// 3xx is not representable by WebResourceResponse. Navigate a document in
// Chromium so it selects cookies for the new URL and checks navigation policy.
internal fun WebViewGateway.verificationResponse(
  request: Request, mainFrame: Boolean, execute: (Request) -> Response
): Response {
  val response = execute(request)
  val formResult = mainFrame && request.method == "POST" && response.code in setOf(302, 303, 307) &&
    request.tag(WebViewPath::class.java)?.value == "form"
  if (!response.isRedirect || (request.method != "GET" && !formResult)) return response
  val location = response.headers("Location").singleOrNull() ?: return response
  val target = request.url.resolve(location) ?: return response
  // Chromium selects cookies for the provider and navigates through the gateway. Only
  // hand off a navigation, never forward a request body or the forum's headers.
  val github = purpose == WebViewPurpose.LOGIN && mainFrame &&
    request.url.secureOrigin() == "https://linux.do" && request.url.encodedPath == "/auth/github" &&
    target.secureOrigin() == "https://github.com" && target.encodedPath == "/login/oauth/authorize" &&
    response.code in setOf(302, 303)
  if (target.secureOrigin() == null || (!github && target.secureOrigin() != request.url.secureOrigin()) ||
    (!formResult && target.newBuilder().fragment(null).build() == request.url)) return response
  if (mainFrame) {
    val post = formResult && response.code == 307
    val action = if (post) moveForm(request, target) ?: return response else target
    return response.use {
      val safeUrl = TextUtils.htmlEncode(action.toString())
      val nonce = if (post) UUID.randomUUID().toString() else null
      val policy = "default-src 'none'; base-uri 'none'; " +
        if (post) "form-action 'self'; script-src 'nonce-$nonce'" else "form-action 'none'"
      val html = if (post) {
        """<!doctype html><form method="post" action="$safeUrl"></form><script nonce="$nonce">document.forms[0].submit()</script>"""
      } else """<!doctype html><meta http-equiv="refresh" content="0;url=$safeUrl">"""
      Response.Builder().request(request).protocol(it.protocol).code(200).message("OK")
        .header("Cache-Control", "no-store")
        .header("Content-Security-Policy", policy)
        .header("Referrer-Policy", if (github) "no-referrer" else "strict-origin")
        .apply { for (cookie in it.headers("Set-Cookie")) addHeader("Set-Cookie", cookie) }
        .body(html.toResponseBody("text/html; charset=utf-8".toMediaType()))
        .build()
    }
  }

  // Only a single public, same-origin script redirect. Never forward credentials,
  // conditional headers or path-specific cookies to another URL.
  if (response.header("Set-Cookie") != null || request.header("Authorization") != null ||
    (request.header("Sec-Fetch-Dest") != "script" && !request.url.encodedPath.endsWith(".js"))) return response
  response.close()
  val script = execute(Request.Builder().url(target).apply {
    for (key in listOf("User-Agent", "Accept", "Accept-Language")) request.header(key)?.let { header(key, it) }
  }.build())
  val mime = script.body?.contentType()
  if (script.header("Set-Cookie") != null || (script.isSuccessful &&
      (mime?.type !in setOf("text", "application") || mime?.subtype !in setOf("javascript", "x-javascript", "ecmascript")))) {
    script.close()
    throw IOException("Invalid script redirect")
  }
  return script
}
