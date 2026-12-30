package com.wz.reader

import java.io.IOException
import java.net.Proxy
import java.util.concurrent.TimeUnit
import okhttp3.Call
import okhttp3.CookieJar
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response

internal val dohMeasurementTarget = "https://crypto.cloudflare.com/cdn-cgi/trace".toHttpUrl()

// A candidate has a private resolution and engine. No second lookup even when
// DNS TTL is zero, no account interceptors and no redirects. Publish the outer
// call before sending so a network change can still cancel the measurement.
internal fun confirmDohPair(
  resolver: DohResolver, onCall: (Call) -> Unit, ensureCurrent: () -> Unit
): Boolean {
  ensureCurrent()
  val target = dohMeasurementTarget
  val published = NetworkProxyRuntime.routeConnections
  val network = NetworkProxyRuntime.activeNetworkHandle()
  val answer = resolver.resolve(target.host, target.port, resolver.newLookup(ensureCurrent))
  if (answer.currentEch() == null) return false
  ensureCurrent()
  val owner = RouteConnections.Probe(resolver, published::isCurrent)
  val plan = GatewayPlan(owner, ProxyTarget(target.host, target.port), answer,
    deadlineNanos = System.nanoTime() + TimeUnit.SECONDS.toNanos(5), network = network, idleTimeoutMs = 5_000)
  var negotiated: String? = null
  val probe = NetworkProxyRuntime.probeTransport(owner) { host, status ->
    if (host == target.host) negotiated = status
  }
  try {
    val client = OkHttpClient.Builder()
      .proxy(Proxy.NO_PROXY).cookieJar(CookieJar.NO_COOKIES)
      .followRedirects(false).followSslRedirects(false).callTimeout(5, TimeUnit.SECONDS)
      .addInterceptor { chain ->
        ensureCurrent()
        val request = chain.request()
        plan.check(request.url)
        probe.execute(request, chain.call()) ?: throw IOException("诊断连接已取消")
      }.build()
    val call = client.newCall(Request.Builder().url(target).tag(GatewayPlan::class.java, plan)
      .header("Cache-Control", "no-store").header("Accept-Encoding", "identity").get().build())
    onCall(call)
    ensureCurrent()
    if (call.isCanceled()) return false
    return call.execute().use { response ->
      val confirmed = confirmsEncryptedTrace(response, negotiated)
      ensureCurrent()
      plan.check(target)
      confirmed && !call.isCanceled()
    }
  } finally {
    probe.retire()
    owner.retire()
  }
}

// The engine exposes accepted ECH only after validating the TLS 1.3 handshake.
// Verify the server's independent observation and never retain its IP or trace.
internal fun confirmsEncryptedTrace(response: Response, negotiated: String?): Boolean {
  if (response.code != 200 || response.request.url != dohMeasurementTarget || response.priorResponse != null ||
    (negotiated != "ACCEPTED" && negotiated != "UPDATED")) return false
  val input = response.body?.source() ?: return false
  if (input.request(4097)) return false
  val lines = input.readUtf8().lineSequence()
  return lines.singleOrNull { it.startsWith("sni=") } == "sni=encrypted" &&
    lines.singleOrNull { it.startsWith("tls=") } == "tls=TLSv1.3"
}
