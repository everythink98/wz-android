package com.wz.reader

import android.webkit.CookieManager
import java.io.IOException
import okhttp3.Cookie
import okhttp3.HttpUrl
import okhttp3.Response

private const val FORM_SESSION = "ASP.NET_SessionId"
private val topicPath = Regex("/bbs-[1-9][0-9]*[.]html")
private val positiveId = Regex("[1-9][0-9]*")

// Keep general browsing read-only. An action form and a successful password redirect
// can each establish verification state needed by the very next request.
internal class YaohuoVerificationCookies(
  private val reader: (String) -> String? = { CookieManager.getInstance().getCookie(it) },
  private val writer: (String, List<String>) -> CookieResponseBatch = ::writePlatformCookieResponses,
  private val report: (Map<String, Any>) -> Unit = ReadNetworkDiagnostics::record
) {
  private fun trusted(url: HttpUrl): Boolean =
    url.isHttps && url.host == "www.yaohuo.me" && url.port == 443 &&
      url.username.isEmpty() && url.password.isEmpty() && url.fragment == null

  private fun matchesEntry(url: HttpUrl): Boolean {
    val ending = url.encodedPath == "/bbs/book_view_end.aspx"
    if (!ending && url.encodedPath != "/bbs/book_view_mod.aspx" && url.encodedPath != "/bbs/book_view_del.aspx") return false
    return url.querySize == (if (ending) 6 else 5) &&
      url.queryParameter("action") == "go" && url.queryParameter("siteid") == "1000" &&
      (!ending || url.queryParameter("tops") == "2") &&
      listOf("id", "classid", "lpage").all { key -> positiveId.matches(url.queryParameter(key).orEmpty()) }
  }

  private fun isVerificationRead(response: Response): Boolean {
    val request = response.request
    val url = request.url
    if (!request.cacheControl.noStore || response.code != 200) return false
    val contentType = response.header("Content-Type")?.substringBefore(';')?.trim()
    fun hasId(key: String) = positiveId.matches(url.queryParameterValues(key).singleOrNull().orEmpty())
    // React Native may append a cache-busting timestamp to GET requests.
    if ("_" in url.queryParameterNames && !hasId("_")) return false
    val keys = url.queryParameterNames - "_"
    val path = url.encodedPath.lowercase()
    if (request.header("Accept") == "application/json") {
      if (!contentType.equals("application/json", true) ||
        url.queryParameterValues("action") != listOf("csrftoken")) return false
      return when (path) {
        "/bbs/favlist.aspx" -> keys == setOf("action", "siteid") && url.queryParameterValues("siteid") == listOf("1000")
        "/bbs/messagelist_del.aspx" -> keys == setOf("action")
        else -> false
      }
    }
    if (request.header("Sec-Fetch-Dest") != "document" || !contentType.equals("text/html", true)) return false
    return when (path) {
      "/bbs/messagelist_view.aspx" -> hasId("id")
      "/bbs/messagelist_add.aspx" -> hasId("touserid")
      "/bbs/book_re.aspx" -> hasId("id") && hasId("classid") && hasId("tofloor")
      "/bbs/book_view_add.aspx", "/bbs/book_view_addvote.aspx", "/bbs/book_view_sendmoney.aspx",
      "/bbs/book_view_addurl.aspx", "/bbs/book_view_addfile.aspx" -> hasId("classid")
      "/bbs/book_view_mod.aspx" -> matchesEntry(url)
      else -> keys.isEmpty() && topicPath.matches(path)
    }
  }

  private fun validRedirect(url: HttpUrl, response: Response): Boolean {
    if (response.code != 302 && response.code != 303) return false
    val next = url.resolve(response.headers.values("Location").singleOrNull() ?: return false) ?: return false
    if (!trusted(next) || next.queryParameterValues("pwdStatus") != listOf("success")) return false
    val entry = next.newBuilder().removeAllQueryParameters("pwdStatus").build()
    return matchesEntry(entry) && entry.encodedPath == url.encodedPath &&
      url.queryParameterNames.all { name -> entry.queryParameter(name) == url.queryParameter(name) }
  }

  fun receive(response: Response) {
    val request = response.request
    val url = request.url
    if (!trusted(url)) return
    when (request.method) {
      "GET" -> if (!isVerificationRead(response)) return
      "POST" -> if (request.header("Sec-Fetch-Dest") != "document" ||
        !matchesEntry(url) || !validRedirect(url, response)) return
      else -> return
    }
    applyVerification(response)
  }

  @Synchronized
  private fun applyVerification(response: Response) {
    val request = response.request
    val url = request.url
    val form = request.method == "GET"
    val endpoint = if (url.encodedPath.startsWith("/bbs/messagelist_", true)) "notifications" else "topic"
    val values = response.headers.values("Set-Cookie")
    fun record(result: String, outcome: String = "noop", lifetime: String = "unknown") {
      runCatching {
        report(mapOf("source" to "yaohuo", "operation" to "cookie-response", "phase" to "finish",
          "cookieEndpoint" to endpoint, "cookieTransport" to request.cookieTransport(), "status" to response.code,
          "cookieCount" to values.size, "cookieResult" to result, "cookieLifetime" to lifetime, "outcome" to outcome))
      }
    }
    if (values.isEmpty()) return record("absent")
    val sent = request.header("Cookie")
    val current = reader(url.toString())
    if (!hasActiveYaohuoLoginCookie(sent) || YAOHUO_SESSION_COOKIE_NAMES.any {
        cookieHeaderValues(current, it) != cookieHeaderValues(sent, it)
      }) return record("login_superseded")
    if (form && (cookieHeaderValues(sent, FORM_SESSION).isNotEmpty() ||
        cookieHeaderValues(current, FORM_SESSION).isNotEmpty())) return record("source_denied")
    val updates = values.mapNotNull { value ->
      val cookie = Cookie.parse(url, value) ?: return@mapNotNull null
      if (!cookie.matches(url) || cookie.name.lowercase() in YAOHUO_SESSION_COOKIE_NAMES ||
        cookie.expiresAt <= System.currentTimeMillis() || cookie.value.isEmpty()) return@mapNotNull null
      if (form && (cookie.name != FORM_SESSION || cookie.persistent || !cookie.hostOnly ||
          cookie.path != "/" || !cookie.secure || !cookie.httpOnly)) return@mapNotNull null
      value to cookie.persistent
    }
    if (updates.isEmpty() || (form && updates.size != 1)) return record("source_denied")
    val lifetime = if (updates.any { it.second }) "persistent" else "session"
    val batch = writer(url.toString(), updates.map { it.first })
    if (!batch.await(3000) || !batch.successful) {
      batch.abandoned.set(true)
      record(if (batch.done.count > 0) "callback_timeout" else "write_failed", "failure", lifetime)
      throw IOException("Verification session unavailable")
    }
    record("applied", "success", lifetime)
  }
}
