package com.wz.reader

import android.os.SystemClock
import java.io.IOException
import java.util.concurrent.TimeUnit
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.Request

// Only fixed public reads, never a callback, an account, a form or a payment.
internal fun compareResolver(role: String, ua: String): String {
  val target = when (role) {
    "forum" -> "https://linux.do/"
    "connect" -> "https://connect.linux.do/"
    "credit" -> "https://credit.linux.do/"
    "shop" -> "https://api2.ldcstore.com/api/shop/system-status"
    else -> error("Unsupported benchmark target")
  }.toHttpUrl()
  val route = requireNotNull(NetworkProxyRuntime.currentEchTransport())
  val start = SystemClock.elapsedRealtime()
  fun elapsed() = SystemClock.elapsedRealtime() - start
  var dns = -1L
  var ech = -1
  var firstByte = -1L
  // The outer OkHttp call does not observe the gateway's TCP/TLS events.
  // Keep their columns and report them as unavailable.
  fun result(code: Int) = listOf(dns, ech, -1, -1, -1, firstByte, elapsed(), code).joinToString(" ")
  try {
    val client = browserClient(route.dns) { NetworkProxyRuntime.currentEchTransport() === route }
      .newBuilder().callTimeout(12, TimeUnit.SECONDS)
      .addNetworkInterceptor { chain ->
        val plan = requireNotNull(chain.request().tag(GatewayPlan::class.java))
        check(plan.owner.ech === route)
        ech = if (plan.encrypted) 1 else 0
        dns = elapsed()
        chain.proceed(chain.request())
      }.build()
    val request = Request.Builder().url(target).header("User-Agent", ua)
      .header("Cache-Control", "no-store")
      .apply { if (role == "shop") header("Origin", "https://ldcstore.com").header("Accept", "application/json") }
      .get().build()
    return client.newCall(request).execute().use { response ->
      check(NetworkProxyRuntime.currentEchTransport() === route)
      firstByte = elapsed()
      if (response.header("cf-mitigated") == "challenge") result(-2)
      else {
        response.body?.source()?.request(1)
        result(response.code)
      }
    }
  } catch (_: IOException) {
    return result(0)
  }
}
