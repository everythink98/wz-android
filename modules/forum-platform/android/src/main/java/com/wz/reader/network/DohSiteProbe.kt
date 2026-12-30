package com.wz.reader

import java.io.Closeable
import java.io.IOException
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import okhttp3.Request

// Only the final shortlist gets the reading resolver's budget. All checks
// still belong to the one cancellable 90-second measurement.
internal enum class DohProbePhase(val querySeconds: Long, val siteSeconds: Long) {
  CONTROL(2, 5), CONFIRMATION(DOH_QUERY_TIMEOUT_SECONDS, BROWSER_READ_TIMEOUT_SECONDS)
}

// One private gateway per candidate. The measurement owns the resolver and the
// executor. Closing this probe cancels only its own lookups and exchanges.
internal class DohSiteProbe(
  resolver: DohResolver?,
  private val ensureCurrent: () -> Unit,
  phase: DohProbePhase = DohProbePhase.CONTROL,
  sessions: (RouteConnections) -> GatewayTransport
) : Closeable {
  companion object {
    val sources = forumSites.sources.toList()
  }

  private val closed = AtomicBoolean()
  private val published = NetworkProxyRuntime.routeConnections
  private val owner = RouteConnections.Probe(resolver) { !closed.get() && published.isCurrent() }
  private val transport = sessions(owner)
  private val client = browserClient(resolver, GatewaySender { request, _, caller ->
    ensureCurrent()
    transport.execute(request, caller) ?: throw IOException("站点探测已取消")
  }, owner, owner::isCurrent).newBuilder().callTimeout(phase.siteSeconds, TimeUnit.SECONDS).build()

  fun check(source: String): DohSiteResult? {
    val request = Request.Builder().url(forumSites.readOrigin(source))
      .header("Accept", "text/html").header("Cache-Control", "no-cache, no-store").get().build()
    ensureCurrent()
    val call = client.newCall(request)
    val start = System.nanoTime()
    return call.execute().use { response ->
      val ms = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - start).toInt()
      ensureCurrent()
      // Receiving HTTP headers proves transport, including a challenge or an
      // HTTP error. Never read the page, accept a cookie or follow a redirect.
      if (call.isCanceled() || !owner.isCurrent() || response.code !in 100..599) null
      else DohSiteResult(response.code, ms)
    }
  }

  override fun close() {
    if (!closed.compareAndSet(false, true)) return
    owner.retire()
    transport.retire()
  }
}
