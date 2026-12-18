package com.wz.reader

import android.webkit.CookieManager
import java.io.IOException
import okhttp3.Cookie
import okhttp3.HttpUrl
import okhttp3.Response

// The forum cookie jar is read-only. Only the verified topic-password redirect
// may update the current account's verification state before the next GET.
internal class YaohuoVerificationCookies(
  private val reader: (String) -> String? = { CookieManager.getInstance().getCookie(it) },
  private val writer: (String, List<String>) -> CookieResponseBatch = ::writePlatformCookieResponses,
  private val report: (Map<String, Any>) -> Unit = ReadNetworkDiagnostics::record
) {
  private fun matchesEntry(url: HttpUrl): Boolean {
    if (!url.isHttps || url.host != "www.yaohuo.me" || url.port != 443 ||
      url.username.isNotEmpty() || url.password.isNotEmpty() || url.fragment != null) return false
    val ending = url.encodedPath == "/bbs/book_view_end.aspx"
    if (!ending && url.encodedPath != "/bbs/book_view_mod.aspx" && url.encodedPath != "/bbs/book_view_del.aspx") return false
    return url.querySize == (if (ending) 6 else 5) &&
      url.queryParameter("action") == "go" && url.queryParameter("siteid") == "1000" &&
      (!ending || url.queryParameter("tops") == "2") &&
      listOf("id", "classid", "lpage").all { key ->
        val value = url.queryParameter(key)
        !value.isNullOrEmpty() && value.first() != '0' && value.all { it in '0'..'9' }
      }
  }

  private fun validRedirect(url: HttpUrl, response: Response): Boolean {
    if (response.code != 302 && response.code != 303) return false
    val next = url.resolve(response.headers.values("Location").singleOrNull() ?: return false) ?: return false
    if (next.queryParameterValues("pwdStatus") != listOf("success")) return false
    val entry = next.newBuilder().removeAllQueryParameters("pwdStatus").build()
    return matchesEntry(entry) && entry.encodedPath == url.encodedPath &&
      url.queryParameterNames.all { name -> entry.queryParameter(name) == url.queryParameter(name) }
  }

  fun receive(response: Response) {
    val request = response.request
    val url = request.url
    if (request.method != "POST" || request.header("Sec-Fetch-Dest") != "document" ||
      !matchesEntry(url) || !validRedirect(url, response)) return

    val values = response.headers.values("Set-Cookie")
    fun record(result: String, outcome: String = "noop", lifetime: String = "unknown") {
      runCatching {
        report(mapOf("source" to "yaohuo", "operation" to "cookie-response", "phase" to "finish",
          "cookieEndpoint" to "topic", "cookieTransport" to "okhttp", "status" to response.code,
          "cookieCount" to values.size, "cookieResult" to result, "cookieLifetime" to lifetime, "outcome" to outcome))
      }
    }
    if (values.isEmpty()) return record("absent")
    val sent = request.header("Cookie")
    val current = reader(url.toString())
    if (!hasActiveYaohuoLoginCookie(sent) || YAOHUO_SESSION_COOKIE_NAMES.any {
        cookieHeaderValues(current, it) != cookieHeaderValues(sent, it)
      }) return record("login_superseded")
    val updates = values.mapNotNull { value ->
      val cookie = Cookie.parse(url, value) ?: return@mapNotNull null
      if (!cookie.matches(url) || cookie.name.lowercase() in YAOHUO_SESSION_COOKIE_NAMES ||
        cookie.expiresAt <= System.currentTimeMillis() || cookie.value.isEmpty()) return@mapNotNull null
      value to cookie.persistent
    }
    if (updates.isEmpty()) return record("source_denied")
    val lifetime = if (updates.any { it.second }) "persistent" else "session"
    val batch = writer(url.toString(), updates.map { it.first })
    if (!batch.await(3000) || !batch.successful) {
      record(if (batch.done.count > 0) "callback_timeout" else "write_failed", "failure", lifetime)
      throw IOException("Verification session unavailable")
    }
    record("applied", "success", lifetime)
  }
}
