package com.wz.reader

import java.io.IOException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLHandshakeException
import okhttp3.Call
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.Assert.*
import org.junit.Test

class DohSiteProbeTest : DohTestFixture() {
  private fun probe(
    dns: DohResolver?, current: () -> Unit = {}, retired: () -> Unit = {},
    send: (Request, GatewayPlan, Call) -> Response
  ) = DohSiteProbe(dns, current) { owner ->
    object : GatewayTransport {
      override val generation = 0L
      override fun activeCallsCount() = 0
      override fun retire(cancelActive: Boolean) {
        assertTrue(cancelActive)
        retired()
      }
      override fun execute(request: Request, outerCall: Call): Response {
        val plan = requireNotNull(request.tag(GatewayPlan::class.java))
        assertSame(owner, plan.owner)
        assertTrue(outerCall.timeout().timeoutNanos() in 1..TimeUnit.SECONDS.toNanos(5))
        return send(request, plan, outerCall)
      }
    }
  }

  private fun reply(request: Request, code: Int) = Response.Builder().request(request)
    .protocol(Protocol.HTTP_2).code(code).message("Reply").body("".toResponseBody())

  @Test fun currentSystemProbeUsesSystemProxyWithoutBorrowingUserCookiesOrChangingTheRoute() {
    val published = NetworkProxyRuntime.routeConnections
    val proxy = java.net.Proxy(java.net.Proxy.Type.HTTP, java.net.InetSocketAddress("127.0.0.1", 8123))
    val selector = object : java.net.ProxySelector() {
      override fun select(uri: java.net.URI) = listOf(proxy)
      override fun connectFailed(uri: java.net.URI, address: java.net.SocketAddress, failure: IOException) = Unit
    }
    probe(null) { request, plan, _ ->
      assertSame(proxy, plan.upstream(request.url, selector).proxy)
      assertNull(plan.answer)
      assertNull(request.header("Cookie"))
      assertNotSame(published, plan.owner)
      reply(request, 403).build()
    }.use { assertEquals(403, it.check("nodeseek")?.code) }
    assertSame(published, NetworkProxyRuntime.routeConnections)
  }

  @Test fun candidateUsesPrivateDnsBeforeTheUserAppliesIt() {
    val runtime = NetworkProxyRuntime
    val live = resolver { error("test borrowed the published resolver") }
    val candidate = resolver { q -> answerFor(q, ech = true) }
    runtime.setLocalProxyPort(49152, runtime.encryptedTransport(live))
    val published = runtime.routeConnections
    try {
      probe(candidate) { request, plan, _ ->
        assertSame(published, runtime.routeConnections)
        assertNotSame(published, plan.owner)
        assertSame(candidate, plan.answer?.dns)
        assertTrue(plan.encrypted)
        reply(request, 403).build()
      }.use {
        assertEquals(403, it.check("v2ex")?.code)
      }
      assertSame(published, runtime.routeConnections)
    } finally {
      runtime.blockNetworkRequests()
      candidate.close()
      live.close()
    }
  }

  @Test fun onlyTheFourAnonymousHomepagesAreSentAndHttpErrorsStillProveTransport() {
    val dns = resolver { q -> answerFor(q) }
    val sites = mapOf("v2ex" to "www.v2ex.com", "nodeseek" to "www.nodeseek.com",
      "linuxdo" to "linux.do", "yaohuo" to "www.yaohuo.me")
    val sent = mutableListOf<String>()
    val codes = listOf(200, 302, 403, 503)
    try {
      probe(dns) { request, plan, _ ->
        assertFalse(plan.encrypted)
        assertEquals("GET", request.method)
        assertEquals("text/html", request.header("Accept"))
        assertEquals("no-cache, no-store", request.header("Cache-Control"))
        for (name in listOf("Cookie", "Authorization", "Proxy-Authorization")) assertNull(request.header(name))
        sent.add(request.url.toString())
        reply(request, codes[sent.lastIndex]).header("Set-Cookie", "trial=1; Path=/")
          .header("Location", "https://other.invalid/").header("Retry-After", "0").build()
      }.use { check ->
        assertEquals(sites.keys, DohSiteProbe.sources.toSet())
        assertThrows(IllegalArgumentException::class.java) { check.check("https://other.invalid") }
        for ((index, source) in DohSiteProbe.sources.withIndex()) {
          val result = requireNotNull(check.check(source))
          assertEquals(codes[index], result.code)
          assertTrue(result.ms >= 0)
        }
        assertEquals(DohSiteProbe.sources.map { "https://${sites.getValue(it)}/" }, sent)
      }
    } finally {
      dns.close()
    }
  }

  @Test fun rejectedEchDoesNotTriggerAnOrdinaryRequestAndDnsFailureNeverSends() {
    val ech = resolver { q -> answerFor(q, ech = true) }
    val invalid = resolver { q -> answer(q).also { it[3] = -126 } }
    var sends = 0
    try {
      for (dns in listOf(ech, invalid)) {
        probe(dns) { _, plan, _ ->
          assertTrue(plan.encrypted)
          sends++
          throw SSLHandshakeException("rejected")
        }.use {
          assertThrows(IOException::class.java) { it.check("linuxdo") }
        }
      }
      assertEquals(1, sends)
    } finally {
      ech.close()
      invalid.close()
    }
  }

  @Test fun aNewDefaultNetworkInvalidatesLateHeadersAndStopsTheNextSite() {
    val dns = resolver { q -> answerFor(q) }
    var current = true
    var sent = 0
    try {
      probe(dns, current = { if (!current) throw DohNetworkChanged() }) { request, _, _ ->
        sent++
        current = false
        reply(request, 200).build()
      }.use {
        assertThrows(DohNetworkChanged::class.java) { it.check("v2ex") }
        assertThrows(DohNetworkChanged::class.java) { it.check("linuxdo") }
        assertEquals(1, sent)
      }
    } finally {
      dns.close()
    }
  }

  @Test fun closingAPendingProbeCancelsTheCallAndDropsLateHeaders() {
    val dns = resolver { q -> answerFor(q) }
    val started = CountDownLatch(1)
    val release = CountDownLatch(1)
    val probe = probe(dns, retired = { release.countDown() }) { request, _, caller ->
      started.countDown()
      release.reached()
      assertTrue(caller.isCanceled())
      reply(request, 200).build()
    }
    try {
      val pending = background {
        try { probe.check("v2ex") } catch (_: IOException) { null }
      }
      started.reached()
      probe.close()
      assertNull(pending.get(5, TimeUnit.SECONDS))
      assertThrows(IOException::class.java) { probe.check("v2ex") }
    } finally {
      probe.close()
      dns.close()
    }
  }
}
