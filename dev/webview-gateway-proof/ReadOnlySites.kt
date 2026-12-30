package com.wz.reader

import java.io.IOException
import java.util.concurrent.TimeUnit
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.Request

// The read-only builder substitutes the public catalog. Fail closed otherwise.
private val siteHosts = emptySet<String>()

// Only the standalone read-only build includes this method. Never take a path,
// request body, headers, login state or a redirect target from a page.
internal fun checkPublicSite(origin: String, userAgent: String): String {
  val url = origin.toHttpUrl()
  require(url.isHttps && url.port == 443 && url.encodedPath == "/" &&
    url.username.isEmpty() && url.password.isEmpty() && url.query == null && url.fragment == null)
  require(url.host in siteHosts)
  val route = requireNotNull(NetworkProxyRuntime.currentEchTransport())
  val client = browserClient(route.dns) { NetworkProxyRuntime.currentEchTransport() === route }
    .newBuilder().callTimeout(20, TimeUnit.SECONDS).build()
  val request = Request.Builder().url(url).header("User-Agent", userAgent)
    .header("Cache-Control", "no-cache").get().build()
  try {
    client.newCall(request).execute().use { response ->
      check(NetworkProxyRuntime.currentEchTransport() === route)
      val body = requireNotNull(response.body).source()
      val nonempty = body.request(1)
      val challenge = response.header("cf-mitigated") == "challenge"
      return listOf("auto", response.protocol, response.code, nonempty, challenge).joinToString(" ")
    }
  } catch (failure: IOException) {
    return "error " + failure.javaClass.simpleName
  }
}
