package com.wz.reader

import java.util.Locale
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.Request
import okhttp3.RequestBody

// The shell is a single-origin document. Its exit action has a narrower
// capability than the login page, even for another URL at the same site.
internal fun logoutUrl(method: String, raw: String): HttpUrl? {
  val url = raw.toHttpUrlOrNull() ?: return null
  if (!url.isHttps || url.port != 443 || url.username.isNotEmpty() || url.password.isNotEmpty() ||
    url.fragment != null) return null
  val path = url.encodedPath
  val allowed = when (url.host) {
    "linux.do" -> url.query == null && when (method) {
      "GET" -> path == "/session/csrf"
      "DELETE" -> url.pathSegments.size == 2 && url.pathSegments[0] == "session" &&
        url.pathSegments[1].isNotBlank() && '/' !in url.pathSegments[1]
      else -> false
    }
    "www.nodeseek.com" -> method == "POST" && path == "/api/account/signOut" && url.query == null
    "www.yaohuo.me" -> when (method) {
      "GET" -> (path == "/myfile.aspx" && url.query == null) ||
        (path.equals("/waplogin.aspx", true) && url.queryParameterValues("siteid") == listOf("1000"))
      "POST" -> path == "/myfile.aspx" && url.encodedQuery == "siteid=1000"
      else -> false
    }
    else -> false
  }
  return url.takeIf { allowed }
}

private val requestHeaders = setOf(
  "user-agent", "accept", "accept-language", "referer", "origin", "cookie", "sec-fetch-dest",
  "sec-fetch-mode", "sec-fetch-site", "sec-fetch-user", "upgrade-insecure-requests"
)

internal fun logoutRequest(
  url: HttpUrl, headers: Map<String, String>, method: String = "GET", body: RequestBody? = null
): Request {
  val builder = Request.Builder().url(url)
  val extra = when (method) {
    "DELETE" -> setOf("x-requested-with", "x-csrf-token", "discourse-logged-in", "discourse-present")
    "POST" -> if (url.host == "www.nodeseek.com") setOf("content-type", "x-csrf-challenge") else setOf("content-type")
    else -> setOf("x-requested-with")
  }
  for ((name, value) in headers) {
    val key = name.lowercase(Locale.ROOT)
    if (key in requestHeaders || key in extra) builder.header(name, value)
  }
  if (method != "GET") {
    requireNotNull(body)
    if (url.host != "www.yaohuo.me") require(body.contentLength() == 0L)
    builder.method(method, body).header(UPLOAD_SINGLE_SHOT_HEADER, "1")
  }
  return builder.build()
}
