package com.wz.reader

import java.io.IOException
import java.net.InetSocketAddress
import java.net.Proxy
import java.net.ProxySelector
import java.net.SocketAddress
import java.net.SocketTimeoutException
import java.net.URI
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import okhttp3.Dns
import okhttp3.OkHttpClient
import okhttp3.Request
import org.junit.Assert.*
import org.junit.Test

class YuetanExchangeTest : DohTestFixture() {
  private val url = Request.Builder().url("https://$host/one").build().url
  private val runtime = NetworkProxyRuntime
  private val proxy = Proxy(Proxy.Type.HTTP, InetSocketAddress("127.0.0.1", 49152))
  private fun selector(block: () -> List<Proxy>) = object : ProxySelector() {
    override fun select(uri: URI): List<Proxy> = block()
    override fun connectFailed(uri: URI?, sa: SocketAddress?, ioe: IOException?) = Unit
  }

  @Test fun selectedAppProxyOwnsNativeDnsWhileTheBrowserKeepsItsPrivateRelay() {
    val noSystem = selector { error("unexpected system route") }
    try {
      for (protocol in listOf("http", "socks5")) {
        val profile = NetworkProxyProfile(protocol, "upstream.invalid", 8181, "mock", "test")
        runtime.setLocalProxyPort(49152, upstream = profile)
        val route = runtime.routeConnections
        val selected = GatewayPlan(route, ProxyTarget(host, 443), null)
        val upstream = selected.upstream(url, noSystem)
        assertEquals(GatewayRoute.APP_PROXY, upstream.route)
        val direct = upstream.proxy
        assertEquals(if (protocol == "http") Proxy.Type.HTTP else Proxy.Type.SOCKS, direct.type())
        val address = direct.address() as InetSocketAddress
        assertTrue(address.isUnresolved)
        assertEquals(profile.host, address.hostString)
        assertEquals(profile.port, address.port)
        assertEquals(proxy, route.proxy)
        val custom = url.newBuilder().port(8443).build()
        assertSame(direct, GatewayPlan(route, ProxyTarget(host, 8443), null).upstream(custom, noSystem).proxy)
        val literal = url.newBuilder().host("8.8.8.8").build()
        assertEquals(proxy, GatewayPlan(route, ProxyTarget(literal.host, 443), null).upstream(literal, noSystem).proxy)
        val browser = GatewayPlan(route, ProxyTarget(host, 443), null, browser = true)
        assertEquals(proxy, browser.upstream(url, noSystem).proxy)
        runtime.blockNetworkRequests()
        assertThrows(IOException::class.java) { selected.upstream(url, noSystem) }
      }
    } finally { runtime.blockNetworkRequests() }
  }

  @Test fun unusualProxyFieldsSelectTheExistingRelayBeforeAnyConnection() {
    try {
      for (profile in listOf(
        NetworkProxyProfile("socks5", "proxy.invalid", 1080, "only-user", null),
        NetworkProxyProfile("http", "proxy.invalid", 8080, "has:colon", null)
      )) {
        runtime.setLocalProxyPort(49152, upstream = profile)
        val plan = GatewayPlan(runtime.routeConnections, ProxyTarget(host, 443), null)
        val upstream = plan.upstream(url, selector { error("unexpected system route") })
        assertEquals(GatewayRoute.APP_RELAY, upstream.route)
        assertEquals(proxy, upstream.proxy)
      }
    } finally { runtime.blockNetworkRequests() }
  }

  @Test fun appProxyLookupFailureStopsBeforeResolvingTheForumOrOpeningAnyOtherRoute() {
    val names = mutableListOf<String>()
    val dns = object : Dns {
      override fun lookup(hostname: String): List<java.net.InetAddress> {
        names.add(hostname)
        throw java.net.UnknownHostException("test proxy unavailable")
      }
    }
    try {
      for (protocol in listOf("http", "socks5")) {
        val profile = NetworkProxyProfile(protocol, "upstream.invalid", 8181, null, null)
        runtime.setLocalProxyPort(49152, upstream = profile)
        val route = runtime.routeConnections
        val plan = GatewayPlan(route, ProxyTarget(host, 443), null)
        val request = Request.Builder().url(url).tag(GatewayPlan::class.java, plan).build()
        YuetanEngine(route, { error("no TLS") }, { _, _ -> error("no handshake") }, dns).use { engine ->
          val operation = engine.prepare(request, OkHttpClient().newCall(request))
          assertThrows(java.net.UnknownHostException::class.java) { operation.execute() }
        }
        assertEquals(listOf(profile.host), names)
        names.clear()
      }
    } finally { runtime.blockNetworkRequests() }
  }

  @Test fun systemProxyDecisionCannotBeReplacedByDirectOrByAnOldRoute() {
    runtime.setLocalProxyPort(null)
    try {
      val selected = GatewayPlan(runtime.routeConnections, ProxyTarget(host, 443), null)
      val system = selected.upstream(url, selector { listOf(proxy, Proxy.NO_PROXY) })
      assertEquals(GatewayRoute.SYSTEM, system.route)
      assertSame(proxy, system.proxy)
      assertThrows(IOException::class.java) { selected.upstream(url, selector { emptyList() }) }
      assertSame(Proxy.NO_PROXY, selected.upstream(url, selector { listOf(Proxy.NO_PROXY) }).proxy)
      runtime.setLocalProxyPort(49152)
      assertThrows(IOException::class.java) { selected.upstream(url, selector { error("stale") }) }
      val current = GatewayPlan(runtime.routeConnections, ProxyTarget(host, 443), null)
      assertEquals(proxy, current.upstream(url, selector { error("relay resolved at origin") }).proxy)
      runtime.blockNetworkRequests()
      assertThrows(IOException::class.java) { current.upstream(url, selector { error("blocked") }) }
    } finally {
      runtime.blockNetworkRequests()
    }
  }

  @Test fun literalUsesPlatformTlsAndAnEncryptedLiteralNeverDials() {
    val loopback = java.net.InetAddress.getByName("127.0.0.1")
    val old = ProxySelector.getDefault()
    val dns = resolver { error("A literal needs no DNS") }
    try {
      ProxySelector.setDefault(selector { listOf(Proxy.NO_PROXY) })
      java.net.ServerSocket(0, 2, loopback).use { server ->
        server.soTimeout = 3000
        val target = ProxyTarget("127.0.0.1", server.localPort)
        val url = url.newBuilder().host(target.host).port(target.port).build()
        fun exchange(answer: DohResolver.Resolution?): IOException {
          val owner = RouteConnections.Probe(answer?.dns) { true }
          val plan = GatewayPlan(owner, target, answer, idleTimeoutMs = 2000)
          val request = Request.Builder().url(url).tag(GatewayPlan::class.java, plan).build()
          val noNative = { error("A literal must not open the native transport") }
          return YuetanEngine(owner, noNative, { _, _ -> error("unexpected handshake") }).use { engine ->
            val operation = engine.prepare(request, OkHttpClient().newCall(request))
            assertThrows(IOException::class.java) { operation.execute().close() }
          }
        }
        val peer = background { server.accept().use { it.soTimeout = 2000; it.getInputStream().read() } }
        exchange(null)
        assertEquals(22, peer.get(4, TimeUnit.SECONDS))
        // Normal address resolution never supplies ECH for a literal.
        // Force the contradictory selection to check the last guard before I/O.
        val origin = httpsRecordName(target.host, target.port)
        val service = dns.peers.resolve(origin) { DohService(origin, target.host, byteArrayOf(1)) }
        val error = exchange(DohResolver.Resolution(dns, service, listOf(loopback)))
        assertEquals("不支持的加密目标", error.message)
        server.soTimeout = 100
        assertThrows(SocketTimeoutException::class.java) { server.accept().close() }
      }
    } finally {
      ProxySelector.setDefault(old)
      dns.close()
    }
  }

  @Test fun selectedAddressesCannotLoopIntoTheBrowserRelayOrLoseActualEncryptionState() {
    for (encrypted in listOf(false, true)) {
      val dns = resolver { answerFor(it, ech = encrypted) }
      runtime.setLocalProxyPort(49152, runtime.encryptedTransport(dns))
      try {
        val answer = dns.resolve(host)
        val native = GatewayPlan(runtime.routeConnections, ProxyTarget(host,443), answer)
        val page = GatewayPlan(runtime.routeConnections, ProxyTarget(host,443), answer, browser = true)
        assertNotEquals(native.connectionScope(), page.connectionScope())
        for (plan in listOf(native, page)) {
          val upstream = plan.upstream(url, selector { error("DoH called system selector") })
          assertEquals(GatewayRoute.DOH, upstream.route)
          assertSame(Proxy.NO_PROXY, upstream.proxy)
          if (encrypted) {
            for (status in listOf("ACCEPTED","UPDATED","UNSUPPORTED","FALLBACK"))
              assertEquals(status, plan.handshake(status))
            assertThrows(IOException::class.java) { plan.handshake("PLAIN") }
          } else {
            assertEquals("PLAIN", plan.handshake("PLAIN"))
            assertThrows(IOException::class.java) { plan.handshake("ACCEPTED") }
          }
          assertThrows(IOException::class.java) { plan.handshake("UNKNOWN") }
          assertThrows(IOException::class.java) { plan.upstream(url.newBuilder().host("other.example").build()) }
        }
      } finally {
        runtime.blockNetworkRequests()
        dns.close()
      }
    }
  }

  @Test fun currentSystemProbeResolvesTheForumWhenTheSystemChoosesDirect() {
    val old = ProxySelector.getDefault()
    val published = runtime.routeConnections
    val route = RouteConnections.Probe(null) { published.isCurrent() }
    val plan = GatewayPlan(route, ProxyTarget(host, 443), null, browser = true)
    val request = Request.Builder().url(url).tag(GatewayPlan::class.java, plan).build()
    val names = mutableListOf<String>()
    val dns = object : Dns {
      override fun lookup(hostname: String): List<java.net.InetAddress> {
        names.add(hostname)
        throw java.net.UnknownHostException("fixture ends at DNS")
      }
    }
    try {
      ProxySelector.setDefault(selector { listOf(Proxy.NO_PROXY) })
      YuetanEngine(route, { error("no TLS") }, { _, _ -> error("no handshake") }, dns).use { engine ->
        val operation = engine.prepare(request, OkHttpClient().newCall(request))
        assertThrows(java.net.UnknownHostException::class.java) { operation.execute() }
      }
      assertEquals(listOf(host), names)
      assertSame(published, runtime.routeConnections)
    } finally {
      ProxySelector.setDefault(old)
      route.retire()
    }
  }

  @Test fun cancellationDuringSystemLookupReleasesWorkerAndNeverStartsAnUpload() {
    runtime.setLocalProxyPort(null)
    val entered = CountDownLatch(1)
    val exited = CountDownLatch(1)
    val worker = Executors.newSingleThreadExecutor()
    val old = ProxySelector.getDefault()
    val lookups = AtomicInteger()
    try {
      ProxySelector.setDefault(selector { listOf(Proxy.NO_PROXY) })
      val route = runtime.routeConnections
      val dns = object : Dns {
        override fun lookup(hostname: String): List<java.net.InetAddress> {
          lookups.incrementAndGet()
          entered.countDown()
          try {
            Thread.sleep(10000)
            error("did not cancel lookup")
          } finally { exited.countDown() }
        }
      }
      YuetanEngine(route, { error("no TLS") }, { _, _ -> error("no handshake") }, dns).use { engine ->
        val plan = GatewayPlan(route, ProxyTarget(host, 443), null)
        val diagnostic = RequestDiagnosticTag("session-test-dns", "trace-13", "request-2")
        val request = Request.Builder().url(url).tag(GatewayPlan::class.java, plan)
          .tag(RequestDiagnosticTag::class.java, diagnostic).build()
        val call = OkHttpClient().newCall(request)
        val operation = engine.prepare(request, call)
        val outcome = worker.submit<Throwable?> { runCatching { operation.execute() }.exceptionOrNull() }
        assertTrue(entered.await(3, TimeUnit.SECONDS))
        operation.cancel()
        assertTrue(outcome.get(2, TimeUnit.SECONDS) is java.io.InterruptedIOException)
        assertTrue(exited.await(2, TimeUnit.SECONDS))
        assertEquals(1, lookups.get())
        val event = ReadNetworkDiagnostics.snapshot().map { it.fields }.single {
          it["callId"] == opaqueNetworkIdentity(call) && it["phase"] == "gateway-exchange"
        }
        assertEquals("request-2", event["requestId"])
        assertEquals("system", event["routeMode"])
        assertEquals("direct", event["proxyType"])
        assertFalse(event.containsKey("proxyLoopback"))
        assertEquals("canceled", event["outcome"])
        assertEquals("retired", event["cancelReason"])
        assertTrue(event.keys.containsAll(listOf("systemDnsQueueMs", "systemDnsMs", "gatewayPrepareMs")))
        assertFalse(event.containsKey("gatewayAdmissionMs"))
        assertFalse(event.containsKey("gatewayExecuteMs"))
        assertFalse(event.containsKey("gatewayBudgetMs"))
        assertFalse(event.containsKey("addressCount"))
        assertFalse(event.containsKey("addressFamily"))
        assertFalse(event.containsKey("connectionReused"))
        assertFalse(event.toString().contains(host))
      }
    } finally {
      worker.shutdownNow()
      ProxySelector.setDefault(old)
      runtime.blockNetworkRequests()
    }
  }

  @Test fun timingKeepsSystemDnsWaitSeparateFromAdmissionAndStopsAtHeaders() {
    val call = OkHttpClient().newCall(Request.Builder().url(url).build())
    val tag = RequestDiagnosticTag("session-test-duration", "trace-14", "request-3")
    var time = 0L
    val timing = GatewayTiming { TimeUnit.MILLISECONDS.toNanos(time) }
    timing.upstream = GatewayUpstream(GatewayRoute.SYSTEM, proxy)
    time = 3; timing.enter(GatewayStage.DNS_QUEUE)
    time = 9; timing.enter(GatewayStage.DNS)
    time = 509; timing.enter(GatewayStage.PREPARE)
    val v4 = java.net.InetAddress.getByName("192.0.2.31")
    val v6 = java.net.InetAddress.getByName("2001:db8::58")
    timing.resolved(listOf(v4, v6))
    time = 512; timing.enter(GatewayStage.ADMISSION)
    time = 562; timing.enter(GatewayStage.PREPARE)
    time = 563; timing.executing(4_437)
    time = 800; timing.headers(true)
    time = 2_000; timing.record(tag, call, null)
    val event = ReadNetworkDiagnostics.snapshot().last().fields
    assertEquals("http", event["proxyType"])
    assertEquals(false, event["proxyLoopback"])
    assertEquals("ipv4,ipv6", event["addressFamily"])
    assertEquals(2, event["addressCount"])
    assertEquals(4_437, event["gatewayBudgetMs"])
    assertEquals(6L, event["systemDnsQueueMs"])
    assertEquals(500L, event["systemDnsMs"])
    assertEquals(50L, event["gatewayAdmissionMs"])
    assertEquals(7L, event["gatewayPrepareMs"])
    assertEquals(237L, event["gatewayExecuteMs"])
    assertEquals(true, event["connectionReused"])
    assertEquals("success", event["outcome"])
    assertFalse(event.containsKey("cancelReason"))
    assertFalse(event.toString().contains(host))
    assertFalse(event.toString().contains(v4.hostAddress!!))
    assertFalse(event.toString().contains(v6.hostAddress!!))
  }

  @Test fun expiredBudgetsAndWrongNetworksCannotStartARequest() {
    runtime.setLocalProxyPort(null)
    try {
      val owner = runtime.routeConnections
      val target = ProxyTarget(host, 443)
      val expired = GatewayPlan(owner, target, null, deadlineNanos = System.nanoTime() - 1)
      assertThrows(SocketTimeoutException::class.java) { expired.remainingMs() }
      val stale = GatewayPlan(owner, target, null, network = Long.MIN_VALUE)
      assertThrows(IOException::class.java) { stale.upstream(url, selector { error("stale network") }) }
    } finally { runtime.blockNetworkRequests() }
  }

  @Test fun networkChangesRetireOldStreamsWithoutDroppingTheRouteOrResettingOnDuplicateCallbacks() {
    runtime.setLocalProxyPort(null)
    val owner = runtime.routeConnections
    val generation = runtime.currentReadNetworkGeneration()
    val retired = mutableListOf<Long>()
    try {
      for (network in 1L..12L) {
        runtime.refreshGatewayNetwork { network }
        assertEquals((1L until network).toList(), retired)
        val active = runtime.gatewayTransport(generation) { revision, _ ->
          object : GatewayTransport {
            override val generation = revision
            override fun activeCallsCount() = 1
            override fun execute(request: Request, outerCall: okhttp3.Call): okhttp3.Response? = null
            override fun retire(cancelActive: Boolean) {
              assertTrue(cancelActive)
              retired.add(network)
            }
          }
        }
        runtime.refreshGatewayNetwork { network }
        assertSame(active, runtime.gatewayTransport(generation) { _, _ -> error("unexpected reset") })
        assertSame(owner, runtime.routeConnections)
      }
    } finally {
      runtime.blockNetworkRequests()
      runtime.refreshGatewayNetwork()
    }
  }
}
