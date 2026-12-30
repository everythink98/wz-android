package com.wz.reader

import android.webkit.ClientCertRequest
import java.io.IOException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Proxy
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketTimeoutException
import java.security.KeyStore
import java.security.Principal
import java.security.PrivateKey
import java.security.cert.X509Certificate
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSocket
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509KeyManager
import javax.net.ssl.X509TrustManager
import okhttp3.Call
import okhttp3.Dns
import okhttp3.EventListener
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okio.Buffer
import okio.ByteString.Companion.decodeBase64
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class DohLifecycleTest : DohTestFixture() {
  private val runtime = NetworkProxyRuntime

  @Test fun browserPreconnectAndClientCertificateApprovalFollowThePublishedGateway() {
    val identity = GatewayCertificateTest.identity()
    val queries = AtomicInteger()
    val dials = AtomicInteger()
    val servers = mutableListOf<LocalNetworkProxyServer>()
    val registry = OwnedProxyServerRegistry().apply { register(1) }
    fun publish(changeOverride: (Int?) -> Unit = {}): LocalNetworkProxyServer {
      val dns = resolver { q ->
        queries.incrementAndGet()
        answer(q)
      }
      val relay = LocalNetworkProxyServer(profile, encryptedDns = dns, gateway = WebViewTlsGateway(identity)) { _, _, _ ->
        dials.incrementAndGet()
        throw IOException("Unexpected upstream connection")
      }
      servers.add(relay)
      registry.begin(1) { runtime.blockNetworkRequests() }
      registry.applyWebViewRoute(1, registry.generation(), profile, relay, changeOverride)
      return relay
    }

    fun connect(browser: Socket, port: Int) {
      browser.connect(InetSocketAddress("127.0.0.1", port), 5000)
      browser.soTimeout = 5000
      browser.getOutputStream().write("CONNECT $host:443 HTTP/1.1\r\nHost: $host:443\r\n\r\n".toByteArray())
    }

    fun requestIdentity(
      name: String, port: Int = 443, issuers: Array<out Principal> = arrayOf(identity.root.subjectX500Principal)
    ): GatewayCertificateIdentity.ClientIdentity? {
      var answer: GatewayCertificateIdentity.ClientIdentity? = null
      val request = object : ClientCertRequest() {
        override fun getHost() = name
        override fun getPort() = port
        override fun getKeyTypes() = arrayOf("EC")
        override fun getPrincipals() = issuers
        override fun proceed(key: PrivateKey, chain: Array<out X509Certificate>) {
          assertTrue(answer == null && identity.ownsClient(chain.first()))
          answer = GatewayCertificateIdentity.ClientIdentity(key, chain)
        }
        override fun ignore() = error("Unrelated requests belong to the caller")
        override fun cancel() = error("Unrelated requests belong to the caller")
      }
      val handled = WebViewCertificateTrust.handleClientCertificate(request)
      assertEquals(answer != null, handled)
      return answer
    }

    // Match WebView's hostname-aware verification and client certificate callbacks.
    fun preconnect(local: Socket) {
      val trust = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm()).apply {
        init(null as KeyStore?)
      }.trustManagers.first() as WebViewCertificateTrust.BrowserTrust
      val browser = object : X509TrustManager by trust {
        override fun checkServerTrusted(chain: Array<out X509Certificate>, auth: String) {
          trust.checkServerTrusted(chain, auth, host)
        }
      }
      val browserKeys = object : X509KeyManager {
        private var client: GatewayCertificateIdentity.ClientIdentity? = null
        override fun chooseClientAlias(types: Array<out String>, issuers: Array<out Principal>?, socket: Socket): String? {
          client = requestIdentity(host, issuers = issuers ?: return null)
          return client?.let { "local" }
        }
        override fun getCertificateChain(alias: String) = client?.chain
        override fun getPrivateKey(alias: String) = client?.privateKey
        override fun getClientAliases(type: String, issuers: Array<out Principal>?) = null
        override fun getServerAliases(type: String, issuers: Array<out Principal>?) = null
        override fun chooseServerAlias(type: String, issuers: Array<out Principal>?, socket: Socket) = null
      }
      val tls = SSLContext.getInstance("TLS").apply { init(arrayOf(browserKeys), arrayOf(browser), null) }
      assertTrue(readHeaderBlock(local.getInputStream()).startsWith("HTTP/1.1 200 "))
      (tls.socketFactory.createSocket(local, host, 443, true) as SSLSocket).use { socket ->
        socket.soTimeout = 5000
        // TLS 1.2 waits for the server to accept the client identity before returning.
        socket.enabledProtocols = arrayOf("TLSv1.2")
        socket.sslParameters = socket.sslParameters.apply {
          endpointIdentificationAlgorithm = "HTTPS"
          applicationProtocols = arrayOf("http/1.1")
        }
        socket.startHandshake()
        assertEquals("http/1.1", socket.applicationProtocol)
      }
    }

    GatewayCertificateTest.install()
    try {
      Socket(Proxy.NO_PROXY).use { browser ->
        assertThrows(IllegalStateException::class.java) {
          publish { port ->
            connect(browser, requireNotNull(port))
            registry.markWebViewUnconfirmed()
          }
        }
        assertTrue(runtime.routeConnections is RouteConnections.Blocked)
        // Closing a listener discards pending sockets by FIN or reset, depending on the OS.
        try { assertEquals(-1, browser.getInputStream().read()) } catch (_: java.net.SocketException) {}
      }
      val first = Socket(Proxy.NO_PROXY).use { browser ->
        val relay = publish { port ->
          connect(browser, requireNotNull(port))
          browser.soTimeout = 200
          assertThrows(SocketTimeoutException::class.java) { browser.getInputStream().read() }
          browser.soTimeout = 5000
        }
        assertNull(requestIdentity(host))
        preconnect(browser)
        relay
      }
      assertNotNull(requestIdentity(host))
      assertNull(requestIdentity("asset.example"))
      assertNull(requestIdentity(host, 8443))
      runtime.blockNetworkRequests()
      assertNull(requestIdentity(host))
      val second = publish()
      assertNull(requestIdentity(host))
      Socket(Proxy.NO_PROXY).use { browser ->
        connect(browser, second.port)
        preconnect(browser)
      }
      first.stop()
      assertNotNull(requestIdentity(host))
      second.stop()
      assertNull(requestIdentity(host))
      assertEquals(0, queries.get())
      assertEquals(0, dials.get())
    } finally {
      runtime.blockNetworkRequests()
      servers.forEach(LocalNetworkProxyServer::stop)
      GatewayCertificateTest.restore()
    }
  }

  @Test fun encryptedDnsCannotPublishAPlainTunnelWhenTheGatewayIsMissing() {
    val dns = resolver { q -> answerFor(q, ech = true) }
    try {
      org.junit.Assert.assertThrows(IllegalArgumentException::class.java) {
        LocalNetworkProxyServer(profile, encryptedDns = dns).stop()
      }
    } finally { dns.close() }
  }

  @Test fun gatewayReceivesOnlyTheSelectedConnectionAndNeverFallsBackAfterAcceptingIt() {
    val queries = AtomicInteger()
    val allQueries = AtomicInteger()
    val dials = AtomicInteger()
    val accepted = CopyOnWriteArrayList<String>()
    val dns = resolver(age = "2") { q ->
      allQueries.incrementAndGet()
      if (q.contentEquals(DohMessage.query(host, DohMessage.HTTPS))) queries.incrementAndGet()
      answerFor(q, ech = true)
    }
    val gateway = object : SocketFixtureGateway() {
      override fun serve(
        target: ProxyTarget, connection: GatewayHandshake, client: Socket,
        pool: java.util.concurrent.ExecutorService, idleTimeoutMs: Int
      ) {
        val resolution = connection.first.resolution
        if (resolution.matches(target.host, target.port) && resolution.currentEch().contentEquals(unknownConfig)) {
          accepted.add(resolution.addresses.single().hostAddress!!)
        }
        throw IOException("handshake refused")
      }
    }
    assertFalse(gateway.handles(ProxyTarget("challenges.cloudflare.com", 443)))
    assertFalse(gateway.handles(ProxyTarget("a.Challenges.Cloudflare.Com.", 443)))
    assertTrue(gateway.handles(ProxyTarget("otherchallenges.cloudflare.com", 443)))
    assertTrue(gateway.handles(ProxyTarget("challenges.cloudflare.com.example", 443)))
    ServerSocket(0, 1, InetAddress.getByName("127.0.0.1")).use { peer ->
      val relay = LocalNetworkProxyServer(profile, encryptedDns = dns, gateway = gateway) { socket, _, timeout ->
        dials.incrementAndGet()
        socket.connect(peer.localSocketAddress, timeout)
      }
      try {
        relay.start()
        Socket("127.0.0.1", relay.port).use { client ->
          client.soTimeout = 3000
          client.getOutputStream().write("CONNECT $host:8443 HTTP/1.1\r\nHost: $host:8443\r\n\r\n".toByteArray())
          val response = client.getInputStream().bufferedReader().readText()
          assertTrue(response, response.startsWith("HTTP/1.1 400"))
        }
        assertEquals(0, allQueries.get())
        assertEquals(0, dials.get())
        Socket("127.0.0.1", relay.port).use { client ->
          client.soTimeout = 3000
          client.getOutputStream().write("CONNECT $host:443 HTTP/1.1\r\nHost: $host:443\r\n\r\n".toByteArray())
          val response = client.getInputStream().bufferedReader().readText()
          assertTrue(response, response.startsWith("HTTP/1.1 200"))
          assertFalse(response, response.contains("502"))
        }
        assertEquals(1, queries.get())
        assertEquals(1, dials.get())
        assertEquals(listOf("93.90.80.2"), accepted)
      } finally { relay.stop() }
    }
  }

  @Test fun diagnosticEventsCannotOpenAPageOrStartALookup() {
    val acquisitions = AtomicInteger()
    val events = mutableListOf<Map<String, Any>>()
    LinuxDoNavigation({ acquisitions.incrementAndGet(); null }, events::add).use { pages ->
      pages.record("a", "credit-page", "page-open")
      pages.record("a", "connect-page", "page-nav")
      assertEquals(0, acquisitions.get())
      assertTrue(events.isEmpty())
    }
  }

  @Test fun authorizationWarmupIsSharedWithTheRealTunnelAndCancelledOnClose() {
    val started = CountDownLatch(3)
    val resume = CountDownLatch(1)
    val questions = AtomicInteger()
    val dns = resolver { q ->
      questions.incrementAndGet()
      started.countDown()
      resume.reached()
      // An empty AAAA response without SOA is deliberately not cacheable.
      if (q[q.size - 3].toInt() == DohMessage.AAAA) answer(q, InetAddress.getByName("2606:4700:4700::1111").address)
      else answerFor(q, ech = true)
    }
    val events = mutableListOf<Map<String, Any>>()
    val pages = LinuxDoNavigation({ dns }, { events.add(it) })
    try {
      pages.open("a", "credit-page")
      assertTrue(started.await(2, TimeUnit.SECONDS))
      pages.record("a", "credit-page", "page-close")
      pages.record("a", "https://connect.linux.do/?private", "page-nav")
      pages.record("a", "connect-page", "page-nav")
      resume.countDown()
      val target = dns.relayCandidates("connect.linux.do", 443, true).first()
      assertTrue(target.currentEch().contentEquals(unknownConfig))
      pages.record("a", "connect-page", "page-end")
      pages.close("a")
      pages.record("a", "credit-page", "page-return")
      assertEquals(3, questions.get())
      assertEquals(listOf("page-open", "page-nav", "page-end", "page-close"), events.map { it["webRoute"] })
      fun callId(event: Map<String, Any>): String = (event.getValue("callId") as String).also { assertTrue(it.isNotBlank()) }
      val first = events.map(::callId).distinct().single()
      pages.open("b", "credit-page")
      pages.close("b")
      val second = events.drop(4)
      assertEquals(listOf("page-open", "page-close"), second.map { it["webRoute"] })
      assertTrue(first != second.map(::callId).distinct().single())
      assertFalse(events.toString().contains("private"))
    } finally {
      resume.countDown()
      pages.close()
      dns.close()
    }
  }

  @Test fun mainSiteVerificationRecordsNavigationWithoutStartingANextHostLookup() {
    val events = mutableListOf<Map<String, Any>>()
    LinuxDoNavigation({ error("No next host") }, { events.add(it) }).use { pages ->
      pages.open("main", "forum-page")
      pages.record("main", "forum-page", "page-start")
      pages.close("main")
    }
    assertEquals(listOf("page-open", "page-start", "page-close"), events.map { it["webRoute"] })
    assertTrue(events.all { it["resource"] == "forum-page" })
  }

  @Test fun closingTheChallengeReleasesUnusedForumLookups() {
    val started = CountDownLatch(3)
    val cancelled = CountDownLatch(3)
    val resume = CountDownLatch(1)
    val dns = resolver(cancelled = cancelled) { q ->
      started.countDown()
      resume.reached()
      answerFor(q)
    }
    val pages = LinuxDoNavigation({ dns }, {})
    try {
      pages.open("a", "cdk-page")
      assertTrue(started.await(2, TimeUnit.SECONDS))
      pages.close("a")
      assertTrue(cancelled.await(2, TimeUnit.SECONDS))
    } finally {
      resume.countDown()
      pages.close()
      dns.close()
    }
  }

  @Test fun aLateConnectionFailureDoesNotEvictANewerAnswerOrAnotherHostWithTheSameIp() {
    var clock = 0L
    val questions = AtomicInteger()
    val dns = resolver(now = { clock }) { q ->
      if (q[q.size - 3].toInt() == DohMessage.A) questions.incrementAndGet()
      answerFor(q)
    }
    try {
      val old = dns.resolve(host)
      clock += TimeUnit.SECONDS.toNanos(3)
      val current = dns.resolve(host)
      dns.resolve("other.example")
      dns.discardFailedAddresses(old.addresses)
      dns.resolve(host)
      assertEquals(3, questions.get())
      dns.discardFailedAddresses(current.addresses)
      dns.resolve("other.example")
      assertEquals(3, questions.get())
      dns.resolve(host)
      assertEquals(4, questions.get())
    } finally { dns.close() }
  }

  @Test fun aVerifiedPeerIsSharedWithWebViewOnlyWithinItsAnswerAndLifetime() {
    var clock = 0L
    var network = 1L
    val dns = resolver(now = { clock }, network = { network }) { q ->
      if (q[q.size - 3].toInt() == DohMessage.A) {
        answer(q, byteArrayOf(93, 90, 80, 1), byteArrayOf(93, 90, 80, 2))
      } else answer(q)
    }
    try {
      val plan = dns.resolve(host)
      val first = plan.addresses
      val other = dns.resolve("other.example").addresses
      clock += TimeUnit.SECONDS.toNanos(1)
      plan.preferVerifiedPeer(first.last().address)
      assertEquals(first.reversed(), dns.addresses(host, 443).toList())
      assertEquals(other, dns.resolve("other.example").addresses)
      network = 2L
      assertEquals(first, dns.resolve(host).addresses)
      network = 1L
      clock += TimeUnit.MILLISECONDS.toNanos(1100)
      assertEquals(first, dns.resolve(host).addresses)
      plan.preferVerifiedPeer(first.last().address)
      assertEquals(first, dns.resolve(host).addresses)
    } finally { dns.close() }
  }

  @Test fun coldWebViewConnectOverlapsServiceAndAddressQueries() {
    val questions = CountDownLatch(2)
    val dns = resolver { q ->
      if (q[q.size - 3].toInt() != DohMessage.AAAA) {
        questions.countDown()
        if (!questions.await(2, TimeUnit.SECONDS)) throw IOException("serial lookup")
      }
      answerFor(q, ech = true)
    }
    try {
      val first = dns.relayCandidates(host, 443, true).first()
      assertTrue(unknownConfig.contentEquals(first.currentEch()))
      assertEquals("93.90.80.2", first.addresses.single().hostAddress)
    } finally { dns.close() }
  }

  private fun requestTunnel(relay: LocalNetworkProxyServer) = Socket("127.0.0.1", relay.port).use { client ->
    client.soTimeout = 5500
    client.getOutputStream().write("CONNECT $host:443 HTTP/1.1\r\nHost: $host:443\r\n\r\n".toByteArray())
    client.getInputStream().bufferedReader().readText()
  }

  @Test fun lateIpv6IsStillTriedWhenTheOnlyIpv4AddressFails() {
    val ipv4 = CountDownLatch(1)
    val attempts = CopyOnWriteArrayList<Int>()
    val dns = resolver { q ->
      if (q[q.size - 3].toInt() == DohMessage.AAAA) {
        ipv4.reached()
        Thread.sleep(450)
        answer(q, InetAddress.getByName("2606:4700:4700::1111").address)
      } else answerFor(q)
    }
    val relay = LocalNetworkProxyServer(profile, encryptedDns = dns, gateway = testGateway) { _, address, _ ->
      attempts.add(address.address.address.size)
      ipv4.countDown()
      throw SocketTimeoutException()
    }
    try {
      relay.start()
      assertTrue(requestTunnel(relay).contains("502"))
      assertEquals(listOf(4, 16), attempts)
    } finally {
      ipv4.countDown()
      relay.stop()
    }
  }

  @Test fun connectedIpv4ReleasesTheTunnelBeforePendingIpv6Answers() {
    val resume = CountDownLatch(1)
    val ipv6 = InetAddress.getByName("2606:4700:4700::1111")
    val questions = AtomicInteger()
    val dns = resolver { q ->
      if (q[q.size - 3].toInt() == DohMessage.AAAA) {
        questions.incrementAndGet()
        resume.reached()
        answer(q, ipv6.address)
      } else answerFor(q)
    }
    val gateway = object : SocketFixtureGateway() {
      override fun serve(
        target: ProxyTarget, connection: GatewayHandshake, client: Socket,
        pool: java.util.concurrent.ExecutorService, idleTimeoutMs: Int
      ) = Unit
    }
    ServerSocket(0, 1, InetAddress.getByName("127.0.0.1")).use { peer ->
      val relay = LocalNetworkProxyServer(profile, encryptedDns = dns, gateway = gateway) { socket, _, timeout ->
        Thread.sleep(380)
        socket.connect(peer.localSocketAddress, timeout)
      }
      try {
        relay.start()
        assertTrue(background { requestTunnel(relay) }.get(2, TimeUnit.SECONDS).contains("200"))
        val late = dns.newLookup().resolve(host, DohMessage.AAAA)
        resume.countDown()
        assertEquals(ipv6, late.get(2, TimeUnit.SECONDS).addresses.single())
        assertEquals(ipv6, dns.newLookup().resolve(host, DohMessage.AAAA).get(2, TimeUnit.SECONDS).addresses.single())
        assertEquals(1, questions.get())
      } finally {
        resume.countDown()
        relay.stop()
      }
    }
  }

  @Test fun stalledFirstAddressDoesNotDelayTheSecondOrReachTlsTwice() {
    val starts = CopyOnWriteArrayList<Long>()
    val handshakes = CopyOnWriteArrayList<String>()
    val released = CountDownLatch(1)
    val gateway = object : SocketFixtureGateway() {
      override fun serve(
        target: ProxyTarget, connection: GatewayHandshake, client: Socket,
        pool: java.util.concurrent.ExecutorService, idleTimeoutMs: Int
      ) {
        handshakes.add(connection.first.resolution.addresses.single().hostAddress!!)
        throw IOException("test ends after CONNECT")
      }
    }
    ServerSocket(0, 1, InetAddress.getByName("127.0.0.1")).use { peer ->
      val relay = LocalNetworkProxyServer(profile, encryptedDns = twoAddressResolver(), gateway = gateway) { socket, address, timeout ->
        starts.add(System.nanoTime())
        if (address.address.hostAddress == "93.90.80.1") {
          val deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timeout.toLong())
          while (!socket.isClosed && System.nanoTime() < deadline) Thread.sleep(10)
          if (socket.isClosed) released.countDown()
          throw SocketTimeoutException()
        }
        socket.connect(peer.localSocketAddress, timeout)
      }
      try {
        relay.start()
        assertTrue(requestTunnel(relay).contains("200"))
        assertTrue(released.await(1, TimeUnit.SECONDS))
        assertEquals(listOf("93.90.80.2"), handshakes)
        assertEquals(2, starts.size)
        val gap = TimeUnit.NANOSECONDS.toMillis(starts.last() - starts.first())
        assertTrue("dial gap $gap ms", gap in 150..1500)
      } finally { relay.stop() }
    }
  }

  @Test fun onlyAHandshakeTimeoutGetsOneFreshConnectionBeforeHttp() {
    fun run(failures: List<IOException>): Pair<List<String>, Int> {
      val dials = CopyOnWriteArrayList<String>()
      val sockets = CopyOnWriteArrayList<Socket>()
      val sent = AtomicInteger()
      val dns = resolver { q ->
        if (q[q.size - 3].toInt() == DohMessage.A) {
          answer(q, byteArrayOf(93, 90, 80, 1), byteArrayOf(93, 90, 80, 2))
        } else answerFor(q, ech = true)
      }
      val gateway = object : SocketFixtureGateway() {
        override fun serve(
          target: ProxyTarget, connection: GatewayHandshake, client: Socket,
          pool: java.util.concurrent.ExecutorService, idleTimeoutMs: Int
        ) {
          val winner = connection.negotiate { peer, timeout ->
            check(timeout in 1..12_000)
            check(peer.resolution.service === connection.first.resolution.service)
            check(peer.resolution.currentEch().contentEquals(unknownConfig))
            check(!peer.socket.isClosed && sockets.dropLast(1).all { it.isClosed })
            failures.getOrNull(dials.lastIndex)?.let { throw it }
            peer.socket
          }
          check(!winner.isClosed)
          sent.incrementAndGet()
          throw SocketTimeoutException("HTTP response stalled")
        }
      }
      ServerSocket(0, 3, InetAddress.getByName("127.0.0.1")).use { peer ->
        val relay = LocalNetworkProxyServer(profile, encryptedDns = dns, gateway = gateway) { socket, address, timeout ->
          dials.add(address.address.hostAddress!!)
          sockets.add(socket)
          socket.connect(peer.localSocketAddress, timeout)
        }
        try {
          relay.start()
          assertTrue(requestTunnel(relay).contains("200"))
          assertTrue(sockets.all { it.isClosed })
          return dials.toList() to sent.get()
        } finally { relay.stop() }
      }
    }
    val both = listOf("93.90.80.1", "93.90.80.2")
    assertEquals(both to 1, run(listOf(SocketTimeoutException())))
    assertEquals(both to 0, run(List(2) { SocketTimeoutException() }))
    assertEquals(both.take(1) to 0, run(listOf(javax.net.ssl.SSLHandshakeException("refused"))))
    assertEquals(both.take(1) to 0, run(listOf(java.net.ProtocolException("changed"))))
    assertEquals(both.take(1) to 1, run(emptyList()))
  }

  @Test fun exhaustedAddressesRefreshOnlyTheFailedAnswerOnTheNextTunnel() {
    val answers = AtomicInteger()
    val service = AtomicInteger()
    val attempts = CopyOnWriteArrayList<String>()
    val dns = resolver { q ->
      when (q[q.size - 3].toInt()) {
        DohMessage.A -> answerFor(q, answers.incrementAndGet())
        DohMessage.HTTPS -> { service.incrementAndGet(); answerFor(q, ech = true) }
        else -> answerFor(q)
      }
    }
    val relay = LocalNetworkProxyServer(profile, encryptedDns = dns, gateway = testGateway) { _, address, _ ->
      attempts.add(address.address.hostAddress!!)
      throw SocketTimeoutException()
    }
    try {
      relay.start()
      assertTrue(requestTunnel(relay).contains("502"))
      assertEquals(listOf("93.90.80.1"), attempts)
      assertTrue(requestTunnel(relay).contains("502"))
      assertEquals(listOf("93.90.80.1", "93.90.80.2"), attempts)
      assertEquals(1, service.get())
    } finally { relay.stop() }
  }

  @Test fun supersededHttpsAnswerCannotEstablishTheOldTunnel() {
    val lookups = AtomicInteger()
    val dns = resolver(age = "2") { q ->
      val first = q.contentEquals(DohMessage.query(host, DohMessage.HTTPS)) && lookups.incrementAndGet() == 1
      answerFor(q, ech = first)
    }
    ServerSocket(0, 1, InetAddress.getByName("127.0.0.1")).use { peer ->
      val relay = LocalNetworkProxyServer(profile, encryptedDns = dns, gateway = testGateway) { socket, _, timeout ->
        socket.connect(peer.localSocketAddress, timeout)
        // A newer connection observed a different HTTPS answer before TCP setup completed.
        dns.echConfig(host)
      }
      try {
        relay.start()
        Socket("127.0.0.1", relay.port).use { client ->
          client.soTimeout = 3000
          client.getOutputStream().write("CONNECT $host:443 HTTP/1.1\r\nHost: $host:443\r\n\r\n".toByteArray())
          val status = client.getInputStream().bufferedReader().readLine()
          assertEquals(2, lookups.get())
          assertTrue(status, status.contains("502"))
        }
      } finally { relay.stop() }
    }
  }

  @Test fun disconnectCancelsAnUnfinishedTcpConnectionWithoutTryingTheNextAddress() {
    val started = CountDownLatch(1)
    val stopped = CountDownLatch(1)
    val attempts = AtomicInteger()
    val dns = twoAddressResolver()
    val relay = LocalNetworkProxyServer(profile, encryptedDns = dns, gateway = testGateway) { socket, _, timeout ->
      attempts.incrementAndGet()
      started.countDown()
      val until = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timeout.toLong())
      while (!socket.isClosed && System.nanoTime() < until) Thread.sleep(10)
      if (socket.isClosed) stopped.countDown()
      throw SocketTimeoutException()
    }
    try {
      relay.start()
      java.net.Socket("127.0.0.1", relay.port).use { client ->
        client.getOutputStream().write("CONNECT $host:443 HTTP/1.1\r\nHost: $host:443\r\n\r\n".toByteArray())
        assertTrue(started.await(2, TimeUnit.SECONDS))
      }
      assertTrue(stopped.await(1, TimeUnit.SECONDS))
      assertEquals(1, attempts.get())
    } finally { relay.stop() }
  }

  @Test fun disconnectWhileDialingReleasesOnlyTheTunnelsPendingIpv6Reader() {
    for (shared in listOf(false, true)) {
      val asked = CountDownLatch(1)
      val dialing = CountDownLatch(1)
      val stopped = CountDownLatch(1)
      val cancelled = CountDownLatch(1)
      val release = CountDownLatch(1)
      val attempts = AtomicInteger()
      val ipv6 = InetAddress.getByName("2606:4700:4700::1111")
      val dns = resolver(cancelled = cancelled) { q ->
        when (q[q.size - 3].toInt()) {
          DohMessage.AAAA -> {
            if (attempts.incrementAndGet() == 1) {
              asked.countDown()
              release.reached()
              throw SocketTimeoutException("late AAAA")
            }
            answer(q, ipv6.address)
          }
          DohMessage.A -> {
            asked.reached()
            // Keep the iterator at an IPv4 yield even if both TCP slots open.
            answer(q, byteArrayOf(93, 90, 80, 1), byteArrayOf(93, 90, 80, 2))
          }
          else -> answerFor(q)
        }
      }
      val relay = LocalNetworkProxyServer(profile, encryptedDns = dns, gateway = testGateway) { socket, _, timeout ->
        dialing.countDown()
        val until = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timeout.toLong())
        while (!socket.isClosed && System.nanoTime() < until) Thread.sleep(10)
        if (socket.isClosed) stopped.countDown()
        throw SocketTimeoutException()
      }
      try {
        relay.start()
        val other = Socket("127.0.0.1", relay.port).use { client ->
          client.getOutputStream().write("CONNECT $host:443 HTTP/1.1\r\nHost: $host:443\r\n\r\n".toByteArray())
          dialing.reached()
          if (shared) dns.newLookup().resolve(host, DohMessage.AAAA) else null
        }
        assertTrue(stopped.await(2, TimeUnit.SECONDS))
        if (other == null) {
          assertTrue(cancelled.await(1, TimeUnit.SECONDS))
          assertEquals(1, attempts.get())
        } else {
          assertEquals(1L, cancelled.count)
          release.countDown()
          assertEquals(ipv6, other.get(2, TimeUnit.SECONDS).addresses.single())
          assertEquals(2, attempts.get())
        }
      } finally {
        release.countDown()
        relay.stop()
      }
    }
  }

  @Test fun abandonedTunnelsReleaseTheirDnsAndConnectionSlots() {
    val started = CountDownLatch(32)
    val cancelled = CountDownLatch(32)
    val attempts = AtomicInteger()
    val resume = CountDownLatch(1)
    val dns = resolver(cancelled = cancelled) { q ->
      // Saturate every CONNECT handler with one blocked HTTPS question per tunnel.
      if (q[q.size - 3].toInt() != DohMessage.HTTPS) return@resolver answerFor(q)
      if (attempts.incrementAndGet() > 32) throw IOException("new connection reached DNS")
      started.countDown()
      check(resume.await(8, TimeUnit.SECONDS))
      throw SocketTimeoutException("detached client")
    }
    val release = CountDownLatch(1)
    val gateway = object : DohWebGateway() {
      override fun serve(
        target: ProxyTarget, client: Socket, pool: java.util.concurrent.ExecutorService, idleTimeoutMs: Int,
        accept: () -> Unit, connect: () -> GatewayHandshake
      ) {
        if (target.host.startsWith("fresh")) {
          accept()
          check(release.await(15, TimeUnit.SECONDS))
        } else testGateway.serve(target, client, pool, idleTimeoutMs, accept, connect)
      }
    }
    val relay = LocalNetworkProxyServer(profile, encryptedDns = dns, gateway = gateway)
    val clients = mutableListOf<Socket>()
    fun connect(index: Int, prefix: String = "site") = Socket("127.0.0.1", relay.port).also {
      clients.add(it)
      it.soTimeout = 3000
      val target = "$prefix$index.example:443"
      it.getOutputStream().write("CONNECT $target HTTP/1.1\r\nHost: $target\r\n\r\n".toByteArray())
    }
    try {
      relay.start()
      repeat(32) { connect(it) }
      assertTrue(started.await(4, TimeUnit.SECONDS))
      clients.forEach { it.setSoLinger(true, 0); it.close() }
      assertTrue(cancelled.await(2, TimeUnit.SECONDS))
      // The cancel callback precedes the handler's finally block. Keep the old DNS
      // workers suspended, and allow the executor to return those slots to its queue.
      val deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(500)
      var status: String
      do {
        status = connect(33).use { it.getInputStream().bufferedReader().readLine() }
        if (!status.contains("503")) break
        Thread.sleep(10)
      } while (System.nanoTime() < deadline)
      assertTrue(status, status.contains("502"))
      resume.countDown()
      assertEquals(33, attempts.get())
      // Hold the new handlers concurrently. The probe above only needs one free slot.
      val recoveredBy = System.nanoTime() + TimeUnit.SECONDS.toNanos(3)
      repeat(32) { index ->
        do {
          val socket = connect(index, "fresh")
          status = socket.getInputStream().bufferedReader().readLine()
          if (!status.contains("503")) break
          socket.close()
          Thread.sleep(10)
        } while (System.nanoTime() < recoveredBy)
        assertTrue("slot $index: $status", status.contains("200"))
      }
      Socket("127.0.0.1", relay.port).use { overflow ->
        overflow.soTimeout = 3000
        assertEquals("HTTP/1.1 503 Busy", overflow.getInputStream().bufferedReader().readLine())
      }
    } finally {
      release.countDown()
      resume.countDown()
      clients.forEach { it.close() }
      relay.stop()
    }
  }

  @Test fun firstQueryCannotStartAfterResolverClose() = closeBeforeRegistration(false)
  @Test fun retryCannotStartAfterResolverClose() = closeBeforeRegistration(true)

  private fun closeBeforeRegistration(retry: Boolean) = withDnsServer { web, builder, endpoint ->
    val attempts = AtomicInteger()
    val finished = CountDownLatch(1)
    lateinit var dns: DohResolver
    val expected = if (retry) 2 else 1
    val client = builder.eventListener(object : EventListener() {
      override fun callStart(call: Call) {
        if (attempts.incrementAndGet() == expected) dns.close()
      }
      override fun callFailed(call: Call, ioe: IOException) {
        if (attempts.get() == expected) finished.countDown()
      }
      override fun callEnd(call: Call) { finished.countDown() }
    }).addInterceptor { chain ->
      if (retry && attempts.get() == 1) throw SocketTimeoutException()
      chain.proceed(chain.request())
    }.build()
    web.enqueue(MockResponse().setResponseCode(500))
    dns = DohResolver(endpoint, client)
    try {
      assertThrows(IOException::class.java) { dns.echConfig(host) }
      assertTrue(finished.await(3, TimeUnit.SECONDS))
      assertEquals(expected, attempts.get())
      assertEquals(0, web.requestCount)
    } finally { dns.close() }
  }

  private fun withDnsServer(run: (MockWebServer, OkHttpClient.Builder, EncryptedDnsProfile) -> Unit) {
    MockWebServer().use { web ->
      val trust = web.startHttps("resolver.example")
      val builder = OkHttpClient.Builder().sslSocketFactory(trust.sslSocketFactory(), trust.trustManager)
        .proxy(Proxy.NO_PROXY).dns(object : Dns {
          override fun lookup(hostname: String) = listOf(InetAddress.getLoopbackAddress())
        })
      run(web, builder, EncryptedDnsProfile(profile.endpoint.newBuilder().port(web.port).build()))
    }
  }

  @Test fun switchingNetworksReleasesIdleResolverConnectionsWithoutClosingTheRoute() =
    withDnsServer { web, builder, endpoint ->
      val client = builder.build()
      val dns = DohResolver(endpoint, client)
      runtime.setLocalProxyPort(49152, runtime.encryptedTransport(dns))
      try {
        web.enqueue(MockResponse().setBody(Buffer().write(answer(DohMessage.query(host, 65))))
          .setHeader("Content-Type", "application/dns-message"))
        dns.echConfig(host)
        assertEquals(1, client.connectionPool.idleConnectionCount())
        runtime.refreshGatewayNetwork { 12345L }
        assertEquals(0, client.connectionPool.connectionCount())
        assertTrue(runtime.currentEchTransport()?.dns === dns)
      } finally {
        runtime.blockNetworkRequests()
        runtime.refreshGatewayNetwork()
        dns.close()
      }
    }

  @Test fun closeCancelsTheResponseBodyAndReleasesBothWaiters() =
    withDnsServer { web, builder, endpoint ->
      web.enqueue(MockResponse().setBody(Buffer().write(answer(DohMessage.query(host, 65))))
        .setBodyDelay(3, TimeUnit.SECONDS).setHeader("Content-Type", "application/dns-message"))
      val body = CountDownLatch(1)
      val cancelled = CountDownLatch(1)
      val client = builder.eventListener(object : EventListener() {
          override fun responseHeadersEnd(call: Call, response: Response) { body.countDown() }
          override fun canceled(call: Call) { cancelled.countDown() }
        }).build()
      val dns = DohResolver(endpoint, client)
      try {
        val waiters = List(2) { background { runCatching { dns.echConfig(host) } } }
        assertTrue(body.await(3, TimeUnit.SECONDS))
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(1)
        while (client.dispatcher.runningCallsCount() > 0 && System.nanoTime() < deadline) Thread.yield()
        dns.close()
        assertTrue(cancelled.await(1, TimeUnit.SECONDS))
        for (waiter in waiters) assertTrue(waiter.get(1, TimeUnit.SECONDS).exceptionOrNull() is IOException)
        assertEquals(1, web.requestCount)
      } finally {
        dns.close()
        client.connectionPool.evictAll()
      }
    }

  @Test fun cancellingTheOnlyReaderStopsAllThreeQueriesBeforeTheirRetries() {
    val calls = CopyOnWriteArrayList<Call>()
    val entered = CountDownLatch(3)
    val release = CountDownLatch(1)
    val completed = CountDownLatch(3)
    val resolverClient = OkHttpClient.Builder().addInterceptor { chain ->
      calls.add(chain.call())
      entered.countDown()
      try {
        release.reached()
        throw SocketTimeoutException("test")
      } finally { completed.countDown() }
    }.build()
    val dns = DohResolver(profile, resolverClient)
    runtime.setLocalProxyPort(49152, runtime.encryptedTransport(dns))
    val client = runtime.configureManagedClient(OkHttpClient.Builder()).build()
    try {
      val outer = client.newCall(Request.Builder().url("https://$host/").build())
      val result = background { runCatching { outer.execute().close() } }
      assertTrue(entered.await(3, TimeUnit.SECONDS))
      outer.cancel()
      // A timeout can arrive as soon as cancel returns. No reader should be eligible to retry.
      assertEquals(3, calls.count { it.isCanceled() })
      release.countDown()
      assertTrue(result.get(2, TimeUnit.SECONDS).exceptionOrNull() is IOException)
      assertTrue(completed.await(2, TimeUnit.SECONDS))
      assertTrue(calls.all { it.isCanceled() })
      assertEquals(3, calls.size)
      assertEquals(0, client.dispatcher.runningCallsCount())
    } finally {
      release.countDown()
      runtime.blockNetworkRequests()
      dns.close()
    }
  }

  @Test fun failedServiceLookupReleasesBothSpeculativeAddressQueries() {
    val addresses = CopyOnWriteArrayList<Call>()
    val entered = CountDownLatch(2)
    val release = CountDownLatch(1)
    val client = OkHttpClient.Builder().addInterceptor { chain ->
      val query = requireNotNull(chain.request().url.queryParameter("dns")?.decodeBase64()).toByteArray()
      if (query.contentEquals(DohMessage.query(host, 65))) {
        check(entered.await(4, TimeUnit.SECONDS))
        throw IOException("HTTPS failed")
      }
      addresses.add(chain.call())
      entered.countDown()
      release.reached()
      throw SocketTimeoutException("test")
    }.build()
    val dns = DohResolver(profile, client)
    try {
      assertThrows(java.net.UnknownHostException::class.java) { dns.resolve(host) }
      assertEquals(2, addresses.size)
      assertTrue(addresses.all { it.isCanceled() })
    } finally {
      release.countDown()
      dns.close()
    }
  }

  @Test fun firstNonEchAliasAddressReleasesUnneededOriginReaders() {
    for (shared in listOf(false, true)) {
      val entered = CountDownLatch(2)
      val release = CountDownLatch(1)
      val cancelled = CountDownLatch(if (shared) 1 else 2)
      val dns = resolver(cancelled = cancelled) { q ->
        when {
          q.contentEquals(DohMessage.query(host, DohMessage.HTTPS)) -> {
            entered.reached()
            answer(q, alias())
          }
          q.contentEquals(DohMessage.query(host, DohMessage.A)) ||
            q.contentEquals(DohMessage.query(host, DohMessage.AAAA)) -> {
            entered.countDown()
            release.reached()
            answerFor(q, ip = 3)
          }
          else -> answerFor(q)
        }
      }
      try {
        val reader = if (shared) dns.newLookup().resolve(host, DohMessage.A) else null
        assertEquals("93.90.80.2", dns.addresses(host, 443).first().hostAddress)
        assertTrue(cancelled.await(1, TimeUnit.SECONDS))
        release.countDown()
        if (reader != null) assertEquals("93.90.80.3", reader.get(3, TimeUnit.SECONDS).addresses.single().hostAddress)
      } finally {
        release.countDown()
        dns.close()
      }
    }
  }

  @Test fun successfulEchAliasReleasesOnlyUnusedOriginLookups() {
    val entered = CountDownLatch(2)
    val release = CountDownLatch(1)
    val cancelled = CountDownLatch(2)
    val attempts = AtomicInteger()
    val dns = resolver(cancelled = cancelled) { q ->
      when {
        q.contentEquals(DohMessage.query(host, 65)) -> {
          check(entered.await(3, TimeUnit.SECONDS))
          answer(q, alias())
        }
        q.contentEquals(DohMessage.query("cdn.example", 65)) -> answer(q, service(unknownConfig))
        q.contentEquals(DohMessage.query("cdn.example", 1)) -> answer(q, byteArrayOf(93, 90, 80, 2))
        q.contentEquals(DohMessage.query("cdn.example", 28)) -> answer(q)
        else -> {
          attempts.incrementAndGet()
          entered.countDown()
          release.reached()
          throw SocketTimeoutException("unused")
        }
      }
    }
    try {
      assertEquals("93.90.80.2", dns.resolve(host).addresses.single().hostAddress)
      assertTrue(cancelled.await(1, TimeUnit.SECONDS))
      release.countDown()
      assertEquals(2, attempts.get())
    } finally {
      release.countDown()
      dns.close()
    }
  }

  @Test fun nonStandardPortCancellationStopsHttpsRetry() {
    val entered = CountDownLatch(1)
    val release = CountDownLatch(1)
    val queries = CopyOnWriteArrayList<Call>()
    val client = OkHttpClient.Builder().addInterceptor { chain ->
      val q = requireNotNull(chain.request().url.queryParameter("dns")?.decodeBase64()).toByteArray()
      if (q[q.size - 3].toInt() != 65) return@addInterceptor Response.Builder()
        .request(chain.request()).protocol(okhttp3.Protocol.HTTP_2).code(200).message("OK")
        .header("Content-Type", "application/dns-message").body(answer(q).toResponseBody()).build()
      queries.add(chain.call())
      entered.countDown()
      release.reached()
      throw SocketTimeoutException("cancel")
    }.build()
    val dns = DohResolver(profile, client) { 0L }
    MockWebServer().use { relay ->
      relay.enqueue(MockResponse().setResponseCode(200))
      relay.start(InetAddress.getByName("127.0.0.1"), 0)
      runtime.setLocalProxyPort(relay.port, runtime.encryptedTransport(dns))
      val managed = runtime.configureManagedClient(OkHttpClient.Builder()).build()
      val outer = managed.newCall(Request.Builder().url("https://$host:8443/").build())
      try {
        val result = background { runCatching { outer.execute().close() } }
        assertTrue(entered.await(3, TimeUnit.SECONDS))
        outer.cancel()
        release.countDown()
        assertTrue(result.get(2, TimeUnit.SECONDS).exceptionOrNull() is IOException)
        assertTrue(queries.first().isCanceled())
        assertEquals(1, queries.size)
      } finally {
        release.countDown()
        runtime.blockNetworkRequests()
        dns.close()
      }
    }
  }

  @Test fun cancellingOneReaderDoesNotCancelASharedHttpsQuery() {
    val started = CountDownLatch(1)
    val release = CountDownLatch(1)
    val questions = AtomicInteger()
    val dns = resolver { q ->
      if (q.contentEquals(DohMessage.query(host, 65))) {
        questions.incrementAndGet()
        started.countDown()
        release.reached()
      }
      answer(q)
    }
    runtime.setLocalProxyPort(49152, runtime.encryptedTransport(dns))
    try {
      val first = background { dns.echConfig(host) }
      assertTrue(started.await(3, TimeUnit.SECONDS))
      val client = runtime.configureManagedClient(OkHttpClient.Builder()).build()
      val call = client.newCall(Request.Builder().url("https://$host/").build())
      val read = FutureTask { runCatching { call.execute().close() } }
      val worker = Thread(read).apply { start() }
      val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(2)
      while (worker.state != Thread.State.WAITING && System.nanoTime() < deadline) Thread.yield()
      assertEquals(Thread.State.WAITING, worker.state)
      call.cancel()
      assertTrue(read.get(1, TimeUnit.SECONDS).exceptionOrNull() is IOException)
      assertFalse(first.isDone)
      release.countDown()
      assertEquals(null, first.get(2, TimeUnit.SECONDS))
      assertEquals(1, questions.get())
    } finally {
      release.countDown()
      runtime.blockNetworkRequests()
      dns.close()
    }
  }

  @Test fun aNewAndroidNetworkCannotJoinAnOldNetworksPendingLookup() {
    val network = AtomicInteger(1)
    val entered = CountDownLatch(1)
    val release = CountDownLatch(1)
    val dns = resolver(network = { network.get().toLong() }) { q ->
      if (network.get() == 1) {
        entered.countDown()
        release.reached()
        answer(q)
      } else answer(q, service(unknownConfig))
    }
    try {
      val old = background { runCatching { dns.echConfig(host) } }
      assertTrue(entered.await(3, TimeUnit.SECONDS))
      network.set(2)
      val fresh = background { dns.echConfig(host) }
      assertTrue(unknownConfig.contentEquals(fresh.get(2, TimeUnit.SECONDS)))
      release.countDown()
      assertTrue(old.get(2, TimeUnit.SECONDS).exceptionOrNull() is IOException)
      assertTrue(unknownConfig.contentEquals(dns.echConfig(host)))
    } finally {
      release.countDown()
      dns.close()
    }
  }

  @Test fun aDelayedAndroidNetworkSnapshotCannotRepublishAnOldCachedService() {
    val entered = CountDownLatch(1)
    val release = CountDownLatch(1)
    val network = AtomicInteger(1)
    val holdSnapshot = java.util.concurrent.atomic.AtomicBoolean()
    val dns = resolver(network = {
      val snapshot = network.get().toLong()
      if (holdSnapshot.getAndSet(false)) {
        entered.countDown()
        release.reached()
      }
      snapshot
    }) { q ->
      when (q[q.size - 3].toInt()) {
        DohMessage.A -> answer(q, byteArrayOf(93, 90, 80, 2))
        DohMessage.HTTPS -> answer(q, if (network.get() == 2) service(unknownConfig) else byteArrayOf(0, 1, 0))
        else -> answer(q)
      }
    }
    try {
      assertEquals(null, dns.echConfig(host))
      holdSnapshot.set(true)
      val old = background { runCatching { dns.resolve(host) } }
      assertTrue(entered.await(3, TimeUnit.SECONDS))
      network.set(2)
      assertTrue(unknownConfig.contentEquals(dns.echConfig(host)))
      release.countDown()
      assertTrue(old.get(2, TimeUnit.SECONDS).exceptionOrNull() is IOException)
    } finally {
      release.countDown()
      dns.close()
    }
  }
}
