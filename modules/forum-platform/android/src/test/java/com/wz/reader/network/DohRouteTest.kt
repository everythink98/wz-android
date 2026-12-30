package com.wz.reader

import expo.modules.video.ReadNetworkVideoClientRegistry
import java.io.IOException
import java.io.InputStream
import java.io.InterruptedIOException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Proxy
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketTimeoutException
import java.net.URI
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLException
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.SocketPolicy
import okio.Buffer
import okio.ByteString.Companion.decodeBase64
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class DohRouteTest : DohTestFixture() {
  private val request = Request.Builder().url("https://$host/").build()

  @Test fun verificationCanStreamAnActiveResourcePastTheOldWholeCallDeadline() {
    val dns = resolver { error("fixture uses loopback") }
    val route = NetworkProxyRuntime.encryptedTransport(dns)
    val client = browserClient(route.dns, owner = RouteConnections.Probe(route.dns) { true }) { true }
    try {
      MockWebServer().use { server ->
        val script = "window.ready = true;"
        server.enqueue(MockResponse().setBody(script).throttleBody(5, 5, TimeUnit.SECONDS))
        server.start()
        client.newCall(logoutRequest(server.url("/app.js"), emptyMap())).execute().use { response ->
          val stream = VerificationResponseStream(requireNotNull(response.body).byteStream()) {
            throw AssertionError("a progressing script must not time out", it)
          }
          assertEquals(script, stream.readBytes().decodeToString())
        }
        assertEquals(1, server.requestCount)
      }
    } finally {
      client.connectionPool.evictAll()
      dns.close()
    }
  }

  @Test fun verificationReportsLateReadFailuresWithoutMaskingThemAsEof() {
    val fault = SocketTimeoutException("private-input")
    val source = object : InputStream() {
      override fun read(): Int = throw fault
    }
    val events = mutableListOf<Map<String, Any>>()
    val stream = VerificationResponseStream(source) { error ->
      events.add(verificationFailureFields("linuxdo", "script", error, null, body = true))
    }
    assertEquals(fault, assertThrows(IOException::class.java) { stream.read(ByteArray(8)) })
    val event = events.single()
    assertEquals("script", event["resource"])
    assertEquals("body", event["verificationFailure"])
    assertEquals("timeout", event["socketFailure"])
    assertFalse(event.toString().contains("private-input"))
  }

  @Test fun transportFailuresKeepTheirPhaseAndRemainDistinctFromAnUpstream502() {
    val constructor = com.yuetan.net.Transport.Failure::class.java.getDeclaredConstructor(
      String::class.java, Boolean::class.javaPrimitiveType, Throwable::class.java
    ).apply { isAccessible = true }
    for (code in listOf("TLS_HANDSHAKE", "TLS_READ", "TLS_WRITE", "untrusted.example")) {
      val failure = constructor.newInstance(code, code != "TLS_HANDSHAKE", null)
      val error = failure.asNetworkException()
      assertEquals(code == "TLS_HANDSHAKE", error is javax.net.ssl.SSLHandshakeException)
      val fields = verificationFailureFields("linuxdo", "cdk-post", error, null)
      assertEquals(code.takeUnless { it == "untrusted.example" }, fields["transportError"])
      assertEquals(code != "TLS_HANDSHAKE", fields["mayHaveSent"])
      assertEquals(true, fields["localGateway502"])
      assertNull(fields["status"])
      assertFalse(fields.toString().contains("private"))
    }
    val upstream = verificationFailureFields("linuxdo", "cdk-post", null, 502)
    assertEquals(502, upstream["status"])
    assertNull(upstream["localGateway502"])
    val truncated = verificationFailureFields("linuxdo", "cdk-post", IOException(), null, body = true)
    assertNull(truncated["localGateway502"])
  }

  @Test fun verificationFailuresKeepOnlyTheStageAndResourceKind() {
    val secret = "private-input"
    val cause = java.net.SocketTimeoutException(secret)
    val dns = java.net.UnknownHostException(secret).apply { initCause(cause) }
    val request = Request.Builder().url("https://www.nodeseek.com/").build()
    fun resource(mainFrame: Boolean, destination: String) =
      webViewResource(request, WebViewPurpose.DOCUMENT, mainFrame, destination)
    val failure = verificationFailureFields("nodeseek", resource(true, secret), dns, null)
    assertEquals("nodeseek", failure["source"])
    assertEquals("document", failure["resource"])
    assertEquals("dns", failure["verificationFailure"])
    assertEquals("address", failure["dnsQuery"])
    val https = verificationFailureFields("nodeseek", resource(true, secret), HttpsLookupFailure(cause), null)
    assertEquals("https", https["dnsQuery"])
    assertEquals("timeout", failure["socketFailure"])
    val deadline = verificationFailureFields("nodeseek", resource(false, "script"), InterruptedIOException("timeout"), null)
    assertEquals("timeout", deadline["socketFailure"])
    assertFalse(failure.toString().contains(secret))
    val other = verificationFailureFields("nodeseek", resource(false, secret), SSLException(secret), null)
    assertEquals("other", other["resource"])
    assertEquals("tls", other["verificationFailure"])
    assertFalse(other.toString().contains(secret))
    val redirect = verificationFailureFields("nodeseek", resource(false, "script"), null, 302)
    assertEquals("redirect", redirect["verificationFailure"])
    assertEquals("script", redirect["resource"])
    assertEquals(302, redirect["status"])
    val http = verificationFailureFields("nodeseek", resource(false, "style"), null, 503)
    assertEquals("http", http["verificationFailure"])
    assertEquals("style", http["resource"])
  }

  @Test fun verificationForwardsOnlyTheBrowserSelectedSessionToTheOriginalOrigin() {
    val target = requireNotNull(logoutUrl("GET", "https://linux.do/session/csrf"))
    val request = logoutRequest(target, mapOf(
      "cOoKiE" to "example=synthetic", "User-Agent" to "Browser", "Origin" to "https://linux.do",
      "Host" to "other.example", "Proxy-Authorization" to "invalid", "Connection" to "upgrade"
    ))
    assertEquals(target, request.url)
    assertEquals("example=synthetic", request.header("Cookie"))
    assertEquals("Browser", request.header("User-Agent"))
    assertEquals("https://linux.do", request.header("Origin"))
    assertNull(request.header("Host"))
    assertNull(request.header("Proxy-Authorization"))
    assertNull(request.header("Connection"))
    assertNull(logoutRequest(target, emptyMap()).header("Cookie"))
  }

  @Test fun webViewCanOpenItsFullProxyPoolWithoutDroppingSubresourceRequests() {
    val relay = LocalNetworkProxyServer(profile, gateway = testGateway)
    val clients = mutableListOf<Socket>()
    try {
      relay.start()
      // WebView can have 32 simultaneous connections to its proxy. Hold the headers so that
      // no worker can be reused, just as when existing CONNECT tunnels are still open.
      repeat(32) { clients.add(Socket("127.0.0.1", relay.port).apply { soTimeout = 3000 }) }
      Socket("127.0.0.1", relay.port).use { overflow ->
        overflow.soTimeout = 3000
        assertEquals("HTTP/1.1 503 Busy", overflow.getInputStream().bufferedReader().readLine())
      }
      for (client in clients) {
        // A local target exercises the request parser without opening an upstream socket.
        client.getOutputStream().write("CONNECT localhost:443 HTTP/1.1\r\nHost: localhost:443\r\n\r\n".toByteArray())
        assertEquals("HTTP/1.1 400 Bad Request", client.getInputStream().bufferedReader().readLine())
      }
    } finally {
      clients.forEach(Socket::close)
      relay.stop()
    }
  }

  @Test fun coldHttpsQueryRecoversFromOneTimeoutOnTheSameResolver() {
    val questions = mutableListOf<List<Byte>>()
    val dns = resolver { query ->
      questions.add(query.toList())
      if (questions.size == 1) throw InterruptedIOException("timeout")
      answer(query, service(unknownConfig))
    }
    repeat(2) { assertArrayEquals(unknownConfig, dns.echConfig(host)) }
    assertEquals(List(2) { DohMessage.query(host, DohMessage.HTTPS).toList() }, questions)
    dns.close()
  }

  @Test fun verificationKeepsPublicIpv4WhenIpv6TimesOut() {
    val ipv4 = InetAddress.getByName("93.90.80.70")
    val dns = resolver { query ->
      when (query[query.size - 3].toInt()) {
        DohMessage.HTTPS -> answer(query, service(unknownConfig))
        DohMessage.A -> answer(query, byteArrayOf(127, 0, 0, 1), ipv4.address)
        DohMessage.AAAA -> throw SocketTimeoutException()
        else -> error("unexpected query")
      }
    }
    try {
      val client = verificationClient(NetworkProxyRuntime.encryptedTransport(dns))
      assertArrayEquals(unknownConfig, dns.echConfig(host))
      assertEquals(listOf(ipv4), client.dns.lookup(host))
    } finally {
      dns.close()
    }
  }

  @Test fun retainedSelectorStopsUsingDohWhenTheRouteChangesToProxyOrSystem() {
    val uri = URI("https://$host/")
    val platform = InetAddress.getByName("93.90.80.70")
    val encrypted = InetAddress.getByName("93.90.80.71")
    val selector = ReadNetworkGenerationProxySelector(NetworkProxySelector(), object : okhttp3.Dns {
      override fun lookup(hostname: String) = listOf(platform)
    })
    val dns = resolver { query ->
      if (query.contentEquals(DohMessage.query(host, DohMessage.A))) answer(query, encrypted.address)
      else answer(query)
    }
    try {
      NetworkProxyRuntime.setLocalProxyPort(48101, NetworkProxyRuntime.encryptedTransport(dns))
      assertEquals(listOf(Proxy.NO_PROXY), selector.select(uri))
      assertEquals(listOf(encrypted), selector.lookup(host))

      NetworkProxyRuntime.setLocalProxyPort(48102)
      assertNull(NetworkProxyRuntime.currentEchTransport())
      assertEquals(48102, (selector.select(uri).single().address() as InetSocketAddress).port)
      assertThrows(java.net.UnknownHostException::class.java) { selector.lookup(host) }
      assertEquals(listOf(platform), selector.lookup("localhost"))

      NetworkProxyRuntime.setLocalProxyPort(null)
      assertNull(NetworkProxyRuntime.currentEchTransport())
      assertEquals(listOf(Proxy.NO_PROXY), selector.select(uri))
      assertEquals(listOf(platform), selector.lookup(host))
    } finally {
      NetworkProxyRuntime.blockNetworkRequests()
      dns.close()
    }
  }

  @Test fun switchingAfterDirectSelectionCannotSendTheTargetToSystemDns() {
    val platform = mutableListOf<String>()
    val dns = resolver { error("expired query") }
    val selector = ReadNetworkGenerationProxySelector(NetworkProxySelector(), object : okhttp3.Dns {
      override fun lookup(hostname: String): List<InetAddress> {
        platform.add(hostname)
        throw java.net.UnknownHostException()
      }
    })
    try {
      for (proxy in listOf(false, true)) {
        NetworkProxyRuntime.setLocalProxyPort(48101, NetworkProxyRuntime.encryptedTransport(dns))
        val client = NetworkProxyRuntime.configureManagedClient(OkHttpClient.Builder())
          .dns(selector).proxySelector(selector)
          .eventListener(object : okhttp3.EventListener() {
            override fun dnsStart(call: okhttp3.Call, domainName: String) {
              assertEquals(host, domainName)
              NetworkProxyRuntime.blockNetworkRequests()
              if (proxy) NetworkProxyRuntime.setLocalProxyPort(48102)
            }
          }).build()
        val call = client.newCall(Request.Builder().url("https://$host/").build())
        assertThrows(IOException::class.java) { call.execute().close() }
        assertTrue(call.isCanceled())
      }
      assertEquals(emptyList<String>(), platform)
    } finally {
      NetworkProxyRuntime.blockNetworkRequests()
      dns.close()
    }
  }

  @Test fun aSlowIpv6AnswerDoesNotHoldUpIpv4OrGetDiscardedFromTheResolver() {
    val ipv4 = InetAddress.getByName("93.90.80.70")
    val ipv6 = InetAddress.getByName("2606:4700:4700::1111")
    val pending = CountDownLatch(1)
    val release = CountDownLatch(1)
    val queries = ConcurrentLinkedQueue<Int>()
    val dns = resolver { query ->
      val type = query[query.size - 3].toInt()
      queries.add(type)
      if (type == DohMessage.HTTPS) answer(query, service(unknownConfig))
      else if (type == DohMessage.A) answer(query, ipv4.address)
      else {
        pending.countDown()
        release.reached()
        answer(query, ipv6.address)
      }
    }
    try {
      val client = verificationClient(NetworkProxyRuntime.encryptedTransport(dns))
      val first = background { client.dns.lookup(host) }
      assertTrue(pending.await(2, TimeUnit.SECONDS))
      assertEquals(listOf(ipv4), first.get(2, TimeUnit.SECONDS))
      release.countDown()
      assertEquals(listOf(ipv4, ipv6), client.dns.lookup(host))
      assertEquals(listOf(DohMessage.A, DohMessage.AAAA, DohMessage.HTTPS), queries.sorted())
    } finally {
      release.countDown()
      dns.close()
    }
  }

  @Test fun onlyAPublicIpv4CanShortenTheWaitForTheOtherFamily() {
    val ipv4 = InetAddress.getByName("93.90.80.70")
    val ipv6 = InetAddress.getByName("2606:4700:4700::1111")
    for (delayed in listOf(DohMessage.A, DohMessage.AAAA)) {
      val ready = CountDownLatch(2)
      val release = CountDownLatch(1)
      val dns = resolver { query ->
        val type = query[query.size - 3].toInt()
        if (type == DohMessage.HTTPS) return@resolver answer(query)
        ready.countDown()
        if (type == delayed) release.reached()
        when {
          type == DohMessage.AAAA -> answer(query, ipv6.address)
          type == delayed -> answer(query, ipv4.address)
          else -> answer(query, byteArrayOf(10, 1, 2, 3), byteArrayOf(100, 64, 0, 1), byteArrayOf(-58, 18, 0, 1))
        }
      }
      try {
        val lookup = background { dns.resolve(host).addresses }
        assertTrue(ready.await(2, TimeUnit.SECONDS))
        assertThrows(java.util.concurrent.TimeoutException::class.java) { lookup.get(500, TimeUnit.MILLISECONDS) }
        release.countDown()
        val expected = if (delayed == DohMessage.A) listOf(ipv4, ipv6) else listOf(ipv6)
        assertEquals(expected, lookup.get(2, TimeUnit.SECONDS))
      } finally {
        release.countDown()
        dns.close()
      }
    }
  }

  @Test fun addressTimeoutCanStillReachAnIpv6OnlySite() {
    val ipv6 = InetAddress.getByName("2606:4700:4700::1111")
    var failHttps = false
    val dns = resolver { query ->
      if (!failHttps && query.contentEquals(DohMessage.query(host, DohMessage.HTTPS))) answer(query)
      else if (query.contentEquals(DohMessage.query(host, DohMessage.AAAA))) answer(query, ipv6.address)
      else throw SocketTimeoutException()
    }
    try {
      assertEquals(listOf(ipv6), dns.resolve(host).addresses)
      assertEquals(ipv6, dns.addresses(host).first())
      failHttps = true
      assertThrows(IOException::class.java) { dns.echConfig(host) }
      assertThrows(IOException::class.java) { dns.resolve(host) }
    } finally {
      dns.close()
    }
  }

  @Test fun timedOutHttp2QueryDoesNotRetryOnTheSameSilentConnection() {
    var released: Socket? = null
    var closedAtRelease = false
    val listener = object : okhttp3.EventListener() {
      override fun connectionReleased(call: okhttp3.Call, connection: okhttp3.Connection) {
        released = connection.socket()
        closedAtRelease = connection.socket().isClosed
      }
    }
    withSilentConnection(listener) { server, _, dns ->
      assertEquals("93.90.80.70", dns.addresses(host).first().hostAddress)
      assertArrayEquals(unknownConfig, dns.echConfig(host))
      assertEquals(3, server.requestCount)
      assertEquals(listOf(0, 1, 0), List(3) { server.takeRequest().sequenceNumber })
      // OkHttp releases at Content-Length, which can precede the HTTP/2 END_STREAM frame.
      assertFalse(closedAtRelease)
      assertTrue(requireNotNull(released).isClosed)
    }
  }

  @Test fun retriesEscapeEvenWhenAnotherStreamStillOwnsTheConnection() = withSilentConnection { server, client, dns ->
    // Keep a response body open. Evicting idle connections cannot retire this socket.
    client.newCall(Request.Builder().url(server.url("/hold")).build()).execute().use {
      val config = background { dns.echConfig(host) }
      assertEquals("93.90.80.70", dns.resolve(host).addresses.first().hostAddress)
      assertArrayEquals(unknownConfig, config.get(6, TimeUnit.SECONDS))
      // The optional IPv6 answer may still be in flight after lookup returns.
      val streams = List(7) { requireNotNull(server.takeRequest(5, TimeUnit.SECONDS)).sequenceNumber }
      assertEquals(listOf(0, 0, 0, 0, 1, 2, 3), streams.sorted())
      assertEquals(7, server.requestCount)
    }
  }

  private fun withSilentConnection(
    listener: okhttp3.EventListener = okhttp3.EventListener.NONE,
    check: (MockWebServer, OkHttpClient, DohResolver) -> Unit
  ) {
    MockWebServer().use { server ->
      server.dispatcher = object : okhttp3.mockwebserver.Dispatcher() {
        override fun dispatch(request: okhttp3.mockwebserver.RecordedRequest): MockResponse {
          if (request.path == "/hold") return MockResponse().setBody("in use")
          // A silent connection can still accept new HTTP/2 streams locally.
          if (request.sequenceNumber > 0) return MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE)
          val query = requireNotNull(request.requestUrl?.queryParameter("dns")?.decodeBase64()).toByteArray()
          val data = when (query[query.size - 3].toInt()) {
            DohMessage.A -> byteArrayOf(93, 90, 80, 70)
            DohMessage.AAAA -> InetAddress.getByName("2606:4700:4700::1111").address
            else -> service(unknownConfig)
          }
          return MockResponse().setHeader("Content-Type", "application/dns-message")
            .setBody(Buffer().write(answer(query, data)))
        }
      }
      val trust = server.startHttps("localhost", "127.0.0.1")
      val client = OkHttpClient.Builder().proxy(Proxy.NO_PROXY).eventListener(listener)
        .sslSocketFactory(trust.sslSocketFactory(), trust.trustManager).callTimeout(2, TimeUnit.SECONDS).build()
      val dns = DohResolver(EncryptedDnsProfile(server.url("/dns-query")), client)
      try {
        check(server, client, dns)
      } finally {
        dns.close()
      }
    }
  }

  @Test fun resolverTimeoutRecoveryIsBoundedAndCannotOutliveItsRoute() {
    val queries = ConcurrentLinkedQueue<Int>()
    val started = CountDownLatch(2)
    val unavailable = resolver { query ->
      if (query.contentEquals(DohMessage.query(host, DohMessage.HTTPS))) return@resolver answer(query)
      queries.add(query[query.size - 3].toInt())
      started.countDown()
      assertTrue("address queries must overlap", started.await(3, TimeUnit.SECONDS))
      throw SocketTimeoutException()
    }
    assertThrows(IOException::class.java) { unavailable.resolve(host) }
    assertEquals(listOf(DohMessage.A, DohMessage.A, DohMessage.AAAA, DohMessage.AAAA), queries.sorted())
    unavailable.close()

    var timeouts = 0
    val failedConfig = resolver { timeouts++; throw SocketTimeoutException() }
    assertThrows(IOException::class.java) { failedConfig.echConfig(host) }
    assertEquals(2, timeouts)
    failedConfig.close()

    var calls = 0
    lateinit var retired: DohResolver
    retired = resolver {
      calls++
      retired.close()
      throw SocketTimeoutException()
    }
    assertThrows(IOException::class.java) { retired.echConfig(host) }
    assertEquals(1, calls)
  }

  @Test fun anAddressDoesNotMaskInvalidAnswersOrRouteRetirement() {
    for (failure in listOf(SSLException("certificate"), InterruptedIOException("interrupted"), null)) {
      val dns = resolver { query ->
        if (query.contentEquals(DohMessage.query(host, DohMessage.HTTPS))) return@resolver answer(query)
        if (query.contentEquals(DohMessage.query(host, DohMessage.A))) {
          answer(query, byteArrayOf(93, 90, 80, 70))
        } else {
          if (failure != null) throw failure
          answer(query).apply { this[3] = -126 }
        }
      }
      try {
        assertThrows(IOException::class.java) { dns.resolve(host) }
      } finally {
        dns.close()
      }
    }

    lateinit var retired: DohResolver
    val ready = CountDownLatch(1)
    retired = resolver { query ->
      if (query.contentEquals(DohMessage.query(host, DohMessage.HTTPS))) return@resolver answer(query)
      if (query.contentEquals(DohMessage.query(host, DohMessage.A))) {
        ready.countDown()
        answer(query, byteArrayOf(93, 90, 80, 70))
      } else {
        assertTrue(ready.await(3, TimeUnit.SECONDS))
        retired.close()
        throw SocketTimeoutException()
      }
    }
    assertThrows(IOException::class.java) { retired.resolve(host) }
  }

  @Test fun resolverDoesNotRetryInvalidAnswersOrTlsFailures() {
    for (failure in listOf(null, SSLException("invalid certificate"), InterruptedIOException("interrupted"))) {
      var calls = 0
      val dns = resolver { query ->
        calls++
        if (failure != null) throw failure
        answer(query).apply { this[3] = -126 }
      }
      assertThrows(IOException::class.java) { dns.echConfig(host) }
      assertEquals(1, calls)
      dns.close()
    }
  }

  @Test fun separatesAddressAndHttpsLookupsHonorsTtlAndRetiresTheResolver() {
    var clock = 0L
    val queries = mutableListOf<Int>()
    val dns = resolver({ clock }) { query ->
      val type = query[query.size - 3].toInt()
      queries.add(type)
      when (type) {
        1 -> answer(query, byteArrayOf(127, 0, 0, 1), byteArrayOf(93, 90, 80, 70))
        65 -> answer(query, service(unknownConfig))
        else -> throw AssertionError("Unexpected query type")
      }
    }
    assertEquals("93.90.80.70", dns.addresses(host).first().hostAddress)
    repeat(2) { assertArrayEquals(unknownConfig, dns.echConfig(host)) }
    assertEquals(listOf(1, 65), queries)
    clock = TimeUnit.SECONDS.toNanos(2)
    assertArrayEquals(unknownConfig, dns.echConfig(host))
    assertEquals(listOf(1, 65, 65), queries)
    dns.close()
    assertThrows(IOException::class.java) { dns.echConfig(host) }
  }

  @Test fun followsCnameAndAcceptsIpv6OnlyWhenThereIsNoPublicIpv4() {
    val dns = resolver { q ->
      if (q.contentEquals(DohMessage.query(host, 1))) {
        val alias = byteArrayOf(3, 99, 100, 110, -64, 18)
        answer(q, alias).apply { this[q.size + 3] = 5 }
      } else if (q.contentEquals(DohMessage.query("cdn.example", 1))) {
        answer(q, byteArrayOf(10, 1, 2, 3))
      } else {
        assertArrayEquals(DohMessage.query(host, 28), q)
        answer(q, InetAddress.getByName("2606:4700:4700::1111").address)
      }
    }
    assertEquals(InetAddress.getByName("2606:4700:4700::1111"), dns.addresses(host).single())
  }

  @Test fun httpsAliasesIgnoreParamsAndServiceModeKeepsTheSelectedTargetWithItsEch() {
    val query = DohMessage.query(host, DohMessage.HTTPS)
    val alias = targetName()
    val aliasMode = byteArrayOf(0, 0) + alias + byteArrayOf(0, 3, 0, 2, 1, -69)
    assertEquals("cdn.example", DohMessage.decode(answer(query, aliasMode), host, DohMessage.HTTPS).alias)
    val primary = service(unknownConfig)
    val other = unknownConfig.copyOf().apply { this[3] = 45 }
    val backup = byteArrayOf(0, 2) + alias + service(other).copyOfRange(3, primary.size)
    for (set in listOf(arrayOf(primary, backup), arrayOf(backup, primary))) {
      val selected = DohMessage.decode(answer(query, *set), host, DohMessage.HTTPS)
      assertEquals(host, selected.owner)
      assertArrayEquals(unknownConfig, selected.ech)
    }
    val selected = DohMessage.decode(answer(query, backup), host, DohMessage.HTTPS)
    assertEquals("cdn.example", selected.owner)
    assertNull(selected.alias)
    assertArrayEquals(other, selected.ech)
  }

  @Test fun serviceModeUsesOnlyTheTargetsPublicAddressesAndKeepsTheOriginalAuthority() {
    val port = 8443
    val target = "cdn.example"
    val expected = InetAddress.getByName("93.90.80.2")
    val params = service(unknownConfig)
    val record = byteArrayOf(0, 1) + targetName(target) + params.copyOfRange(3, params.size)
    for (address in listOf(expected.address, byteArrayOf(10, 0, 0, 1), null)) {
      val dns = resolver { q ->
        when {
          q.contentEquals(DohMessage.query(httpsRecordName(host, port), 65)) -> answer(q, record)
          q.contentEquals(DohMessage.query(target, 65)) -> error("ServiceMode is not an alias")
          q.contentEquals(DohMessage.query(target, 1)) && address != null -> answer(q, address)
          q.contentEquals(DohMessage.query(host, 1)) -> answer(q, byteArrayOf(93, 90, 80, 1))
          else -> answer(q)
        }
      }
      try {
        if (address.contentEquals(expected.address)) {
          val result = dns.resolve(host, port)
          assertEquals(listOf(expected), result.addresses)
          assertArrayEquals(unknownConfig, result.currentEch())
          assertTrue(result.matches(host, port))
          assertFalse(result.matches(target, port))
          assertFalse(result.matches(host, 443))
          assertEquals(expected, dns.relayCandidates(host, port, true).single().addresses.single())
        } else {
          assertThrows(IOException::class.java) { dns.resolve(host, port) }
        }
      } finally { dns.close() }
    }
  }

  @Test fun httpsAliasWinsOverServicesInEitherOrder() {
    val q = DohMessage.query(host, DohMessage.HTTPS)
    val alias = alias()
    val advertised = service(unknownConfig)
    for (records in listOf(arrayOf(alias, advertised), arrayOf(advertised, alias))) {
      val decoded = DohMessage.decode(answer(q, *records), host, DohMessage.HTTPS)
      assertEquals("cdn.example", decoded.alias)
      assertNull(decoded.ech)
    }
  }

  @Test fun httpsAliasSuppliesTheOnlyAddressOnAColdLookup() = checkAliasEndpoint(null, false)
  @Test fun httpsAliasSelectsItsOwnAddressEvenWithoutEch() = checkAliasEndpoint(1, false)
  @Test fun httpsAliasSelectsItsOwnAddressWithEch() = checkAliasEndpoint(1, true)
  @Test fun httpsAliasMayShareAnAddressWithTheOrigin() = checkAliasEndpoint(2, true)

  private fun checkAliasEndpoint(origin: Int?, ech: Boolean) {
    val target = "cdn.example"
    val expected = InetAddress.getByName("93.90.80.2")
    val dns = resolver { q ->
      when {
        q.contentEquals(DohMessage.query(host, DohMessage.HTTPS)) ->
          answer(q, alias())
        q.contentEquals(DohMessage.query(target, DohMessage.HTTPS)) && ech -> answer(q, service(unknownConfig))
        q.contentEquals(DohMessage.query(host, DohMessage.A)) && origin != null ->
          answer(q, byteArrayOf(93, 90, 80, origin.toByte()))
        q.contentEquals(DohMessage.query(target, DohMessage.A)) -> answer(q, expected.address)
        else -> answer(q)
      }
    }
    try {
      val transport = NetworkProxyRuntime.encryptedTransport(dns)
      NetworkProxyRuntime.setLocalProxyPort(49152, transport)
      val client = NetworkProxyRuntime.configureManagedClient(OkHttpClient.Builder()).build()
      if (ech) assertArrayEquals(unknownConfig, dns.echConfig(host))
      assertEquals(listOf(expected), client.dns.lookup(host))
      assertEquals(listOf(expected), verificationClient(transport).dns.lookup(host))
      assertEquals(expected, dns.addresses(host, 443).first())
      assertEquals(origin?.let { "93.90.80.$it" }, dns.addresses(host, 80).firstOrNull()?.hostAddress)
      assertEquals(ech, dns.echConfig(host) != null)
    } finally {
      NetworkProxyRuntime.blockNetworkRequests()
      dns.close()
    }
  }

  @Test fun onlyAnEmptyUnencryptedAliasCanUseTheOriginsDohAddresses() {
    val origin = InetAddress.getByName("93.90.80.1")
    for (mode in listOf("empty", "ech", "timeout", "reset", "servfail", "truncated", "private")) {
      val dns = resolver { q ->
        when {
          q.contentEquals(DohMessage.query(host, 65)) ->
            answer(q, alias())
          q.contentEquals(DohMessage.query(host, 1)) -> answer(q, origin.address)
          q.contentEquals(DohMessage.query("cdn.example", 65)) && mode == "ech" -> answer(q, service(unknownConfig))
          q.contentEquals(DohMessage.query("cdn.example", 1)) -> when (mode) {
            "timeout" -> throw SocketTimeoutException()
            "reset" -> throw java.net.SocketException()
            "servfail" -> answer(q).apply { this[3] = -126 }
            "truncated" -> answer(q).apply { this[11] = 1 }
            "private" -> answer(q, byteArrayOf(10, 0, 0, 1))
            else -> answer(q)
          }
          else -> answer(q)
        }
      }
      try {
        if (mode == "empty") {
          assertEquals(listOf(origin), dns.resolve(host).addresses)
          assertEquals(origin, dns.addresses(host, 443).single())
        } else {
          assertThrows(mode, IOException::class.java) { dns.resolve(host) }
          if (mode == "ech") assertTrue(dns.addresses(host, 443).none())
          else assertThrows(mode, IOException::class.java) { dns.addresses(host, 443).toList() }
        }
      } finally {
        dns.close()
      }
    }
  }

  @Test fun missingAuthorityAndAdditionalRecordsAreNotAnEmptyHttpsAnswer() {
    val q = DohMessage.query(host, 65)
    val missingAuthority = emptyAnswer(q, soa(20)).apply { this[9] = 2 }
    val missingAdditional = answer(q).apply { this[11] = 1 }
    val extendedError = Buffer().write(missingAdditional).writeByte(0).writeShort(41)
      .writeShort(1232).writeInt(1 shl 24).writeShort(0).readByteArray()
    for (packet in listOf(missingAuthority, missingAdditional, extendedError, answer(q) + byteArrayOf(1))) {
      assertThrows(IOException::class.java) { DohMessage.decode(packet, host, 65) }
    }
  }

  @Test fun cnameConflictsCannotDependOnWireOrder() {
    val q = DohMessage.query(host, 65)
    val cname = targetName()
    val https = service(unknownConfig)
    val other = targetName("second.example")
    val both = answer(q, cname, other).apply {
      this[q.size + 3] = 5
      this[q.size + 12 + cname.size + 3] = 5
    }
    val first = answer(q, cname, https).apply { this[q.size + 3] = 5 }
    val last = answer(q, https, cname).apply { this[q.size + 12 + https.size + 3] = 5 }
    for (packet in listOf(first, last, both)) {
      assertThrows(IOException::class.java) { DohMessage.decode(packet, host, 65) }
    }
  }

  @Test fun explicitStandardPortPreservesEchAndInvalidPortLengthsAreRejected() {
    val q = DohMessage.query(host, 65)
    val https = service(unknownConfig)
    val explicit = https.copyOfRange(0, 10) + byteArrayOf(0, 3, 0, 2, 1, -69) + https.copyOfRange(10, https.size)
    assertArrayEquals(unknownConfig, DohMessage.decode(answer(q, explicit), host, 65).ech)
    val required = explicit.copyOfRange(0, 3) + byteArrayOf(0, 0, 0, 2, 0, 3) + explicit.copyOfRange(3, explicit.size)
    assertArrayEquals(unknownConfig, DohMessage.decode(answer(q, required), host, 65).ech)
    for (invalid in listOf(byteArrayOf(0, 1, 0, 0, 3, 0, 1, 80), byteArrayOf(0, 1, 0, 0, 3, 0, 0))) {
      assertThrows(IOException::class.java) { DohMessage.decode(answer(q, invalid), host, 65) }
    }
  }

  @Test fun compressedHttpsTargetIsNotAValidAlias() {
    val q = DohMessage.query(host, 65)
    val malformed = byteArrayOf(0, 0, 3, 99, 100, 110, -64, 18)
    assertThrows(IOException::class.java) { DohMessage.decode(answer(q, malformed), host, 65) }
  }

  @Test fun selectsTheBestCompatibleServiceRegardlessOfRecordOrder() {
    val q = DohMessage.query(host, DohMessage.HTTPS)
    val first = service(unknownConfig)
    val optional = Buffer().writeShort(65400).writeShort(1).writeByte(1).readByteArray()
    fun mandatory(key: Int) = Buffer().writeShort(1).writeByte(0).writeShort(0).writeShort(2)
      .writeShort(key).write(first, 3, first.size - 3).readByteArray()
    val incompatible = mandatory(65400) + optional
    val alternate = unknownConfig.copyOf().apply { this[3] = 45 }
    val compatible = service(alternate).apply { this[1] = 2 }
    fun selected(vararg services: ByteArray) = DohMessage.decode(answer(q, *services), host, DohMessage.HTTPS).ech
    assertArrayEquals(unknownConfig, selected(first + optional, compatible))
    assertArrayEquals(unknownConfig, selected(mandatory(1), compatible))
    assertArrayEquals(unknownConfig, selected(mandatory(5), compatible))
    val differentPort = first.copyOfRange(0, 10) + byteArrayOf(0, 3, 0, 2, 31, -112) + first.copyOfRange(10, first.size)
    assertArrayEquals(alternate, selected(differentPort, compatible))
    assertThrows(IOException::class.java) { selected(differentPort) }
    assertArrayEquals(alternate, selected(incompatible, compatible))
    assertArrayEquals(alternate, selected(compatible, incompatible))
    assertThrows(IOException::class.java) { selected(incompatible) }
    assertThrows(IOException::class.java) { selected(mandatory(0)) }
    assertThrows(IOException::class.java) { selected(byteArrayOf(0, 1, 0, 0, 0, 0, 2, 0, 5)) }
  }

  @Test fun noDefaultAlpnRequiresAnExplicitlySupportedTlsProtocol() {
    val q = DohMessage.query(host, 65)
    fun record(vararg protocols: String): ByteArray {
      val alpn = Buffer()
      protocols.forEach { alpn.writeByte(it.length).writeUtf8(it) }
      return Buffer().writeShort(1).writeByte(0)
        .writeShort(0).writeShort(4).writeShort(1).writeShort(2)
        .writeShort(1).writeShort(alpn.size.toInt()).write(alpn.readByteArray())
        .writeShort(2).writeShort(0)
        .writeShort(5).writeShort(unknownConfig.size).write(unknownConfig).readByteArray()
    }
    fun selected(vararg services: ByteArray) = DohMessage.decode(answer(q, *services), host, 65).ech
    for (supported in listOf("h2", "http/1.1")) {
      assertArrayEquals(unknownConfig, selected(record(supported)))
      assertArrayEquals(unknownConfig, selected(record("h3", supported)))
    }
    val alternate = unknownConfig.copyOf().apply { this[3] = 45 }
    val backup = service(alternate).apply { this[1] = 2 }
    for (unsupported in listOf("h3", "H2", "h2c", "http/1.0")) {
      assertThrows(IOException::class.java) { selected(record(unsupported)) }
      assertArrayEquals(alternate, selected(record(unsupported), backup))
    }
  }

  @Test fun rejectsAnIntermediateAliasLoopAndTreatsHighBitTtlAsZero() {
    val q = DohMessage.query(host, 1)
    val alias = byteArrayOf(3, 99, 100, 110, -64, 18)
    val loop = answer(q, alias, alias).apply {
      this[q.size + 3] = 5
      this[q.size + 19] = (q.size + 12).toByte()
      this[q.size + 21] = 5
    }
    assertThrows(IOException::class.java) { DohMessage.decode(loop, host, 1) }
    val response = answer(q, byteArrayOf(93, 90, 80, 70)).apply { this[q.size + 6] = -128 }
    assertEquals(0L, DohMessage.decode(response, host, 1).ttl)
  }

  private fun emptyAnswer(q: ByteArray, vararg authorities: ByteArray): ByteArray {
    val packet = Buffer().write(answer(q).apply { this[9] = authorities.size.toByte() })
    authorities.forEach { packet.write(it) }
    return packet.readByteArray()
  }

  private fun soa(ttl: Int) = Buffer()
    .writeShort(0xc012).writeShort(6).writeShort(1).writeInt(ttl).writeShort(24)
    .writeShort(0xc00c).writeShort(0xc00c).write(ByteArray(16)).writeInt(2).readByteArray()

  @Test fun specialUseAddressesAreNotPublicTargets() {
    for (literal in listOf("100.64.0.1", "100.127.255.254", "198.18.0.1", "198.19.255.254",
        "0.0.0.2", "240.0.0.10", "100::1", "192.0.2.1", "198.51.100.1", "203.0.113.1", "2001:db8::1")) {
      val ip = InetAddress.getByName(literal)
      val type = if (ip.address.size == 4) DohMessage.A else DohMessage.AAAA
      val dns = resolver { q ->
        if (q.contentEquals(DohMessage.query(host, type))) answer(q, ip.address) else answer(q)
      }
      try {
        assertThrows(literal, java.net.UnknownHostException::class.java) { dns.resolve(host) }
        assertThrows(literal, IOException::class.java) { dns.addresses(host, 443).toList() }
      } finally { dns.close() }
    }
  }

  @Test fun invalidServiceParametersCannotBeCachedAsOrdinaryHttps() {
    val entries = listOf(
      1 to byteArrayOf(), 1 to byteArrayOf(0), 1 to byteArrayOf(2, 104),
      2 to byteArrayOf(), 2 to byteArrayOf(1), 4 to byteArrayOf(1), 6 to byteArrayOf(1, 2, 3, 4)
    )
    for ((key, value) in entries) {
      val calls = java.util.concurrent.atomic.AtomicInteger()
      val dns = resolver { q ->
        if (q.contentEquals(DohMessage.query(host, 65)) && calls.incrementAndGet() == 1) {
          answer(q, Buffer().writeShort(1).writeByte(0).writeShort(key)
            .writeShort(value.size).write(value).readByteArray())
        } else answer(q, service(unknownConfig))
      }
      try {
        assertThrows("key $key", IOException::class.java) { dns.echConfig(host) }
        assertTrue(unknownConfig.contentEquals(dns.echConfig(host)))
        assertEquals(2, calls.get())
      } finally { dns.close() }
    }
  }

  @Test fun soaMailboxCanContainADotWithinItsFirstLabel() {
    val mail = Buffer().writeByte(9).writeUtf8("dns.admin").writeShort(0xc012).readByteArray()
    val record = Buffer().writeShort(0xc012).writeShort(6).writeShort(1).writeInt(60)
      .writeShort(22 + mail.size).writeShort(0xc00c).write(mail).write(ByteArray(16)).writeInt(5).readByteArray()
    val dns = resolver { q -> when (q[q.size - 3].toInt()) {
      65 -> emptyAnswer(q, record)
      1 -> answer(q, byteArrayOf(93, 90, 80, 2))
      else -> answer(q)
    } }
    try {
      assertNull(dns.echConfig(host))
      assertEquals("93.90.80.2", dns.resolve(host).addresses.single().hostAddress)
      assertEquals("93.90.80.2", dns.addresses(host, 443).single().hostAddress)
    } finally { dns.close() }
  }

  @Test fun aReferralIsNotProofThatTheOriginHasNoEch() {
    val ns = Buffer().writeShort(0xc012).writeShort(2).writeShort(1).writeInt(60).writeShort(5)
      .writeByte(2).writeUtf8("ns").writeShort(0xc012).readByteArray()
    val query = DohMessage.query(host, DohMessage.HTTPS)
    for (packet in listOf(emptyAnswer(query, ns, soa(1)), emptyAnswer(query, soa(1), ns))) {
      assertEquals(1L, DohMessage.decode(packet, host, DohMessage.HTTPS).ttl)
    }
    val dns = resolver { q -> emptyAnswer(q, ns) }
    try {
      assertThrows(IOException::class.java) { dns.echConfig(host) }
      val tls = EchSocketFactory(OkHttpClient().sslSocketFactory) { NetworkProxyRuntime.encryptedTransport(dns) }
      assertRejectedBeforeHandshake(tls)
    } finally {
      dns.close()
    }
  }

  @Test fun upstreamAgeReducesPositiveAndNegativeCacheLifetimes() {
    for (positive in listOf(true, false)) {
      for (age in listOf("0", "1", "2", "99999999999999999999")) {
        var clock = 0L
        var queries = 0
        val dns = resolver({ clock }, age) { q ->
          if ((queries++ == 0) == positive) answer(q, service(unknownConfig)) else emptyAnswer(q, soa(2))
        }
        try {
          assertEquals(positive, dns.echConfig(host) != null)
          if (age == "0" || age == "1") clock = TimeUnit.MILLISECONDS.toNanos(1200)
          assertEquals(if (age == "0") positive else !positive, dns.echConfig(host) != null)
          assertEquals(if (age == "0") 1 else 2, queries)
        } finally {
          dns.close()
        }
      }
    }
  }

  @Test fun deductsAgeBeforeApplyingTheLocalCapAndRefreshesAliasesIndependently() {
    var clock = 0L
    val queries = mutableListOf<String>()
    val dns = resolver({ clock }, "1") { q ->
      if (q.contentEquals(DohMessage.query(host, DohMessage.HTTPS))) {
        queries.add(host)
        answer(q, alias())
      } else {
        assertArrayEquals(DohMessage.query("cdn.example", DohMessage.HTTPS), q)
        queries.add("cdn.example")
        answer(q, service(unknownConfig)).apply { this[q.size + 8] = 2 } // TTL 514s
      }
    }
    try {
      assertArrayEquals(unknownConfig, dns.echConfig(host))
      clock = TimeUnit.SECONDS.toNanos(1)
      assertArrayEquals(unknownConfig, dns.echConfig(host))
      clock = TimeUnit.SECONDS.toNanos(299)
      assertArrayEquals(unknownConfig, dns.echConfig(host))
      assertEquals(listOf(host, "cdn.example", host, host), queries)
      clock = TimeUnit.SECONDS.toNanos(300)
      assertArrayEquals(unknownConfig, dns.echConfig(host))
      assertEquals(listOf(host, "cdn.example"), queries.takeLast(2))
    } finally {
      dns.close()
    }
  }

  @Test fun emptyAnswersExpireAtTheShorterSoaLifetimeAndRequireAMatchingZone() {
    var now = 0L
    val queries = ConcurrentLinkedQueue<Int>()
    val dns = resolver({ now }) { q ->
      val type = q[q.size - 3].toInt()
      queries.add(type)
      if (type == DohMessage.A) answer(q, byteArrayOf(93, 90, 80, 70))
      else {
        val ttl = if (type == DohMessage.HTTPS) 4 else 1
        emptyAnswer(q, soa(ttl))
      }
    }
    try {
      repeat(2) {
        assertEquals("93.90.80.70", dns.resolve(host).addresses.single().hostAddress)
        assertNull(dns.echConfig(host))
      }
      assertEquals(listOf(1, 28, 65), queries.sorted())
      now = TimeUnit.SECONDS.toNanos(1)
      dns.resolve(host)
      assertNull(dns.echConfig(host))
      assertEquals(listOf(1, 28, 28, 65), queries.sorted())
      now *= 2
      assertNull(dns.echConfig(host))
      assertEquals(2, queries.count { it == 65 })
    } finally {
      dns.close()
    }
  }

  @Test fun emptyAnswersCannotBorrowAnUnrelatedZonesLifetime() {
    val q = DohMessage.query(host, DohMessage.HTTPS)
    val bare = answer(q)
    assertEquals(0L, DohMessage.decode(bare, host, DohMessage.HTTPS).ttl)
    val unrelated = Buffer().write(bare.apply { this[9] = 1 })
      .writeByte(5).writeUtf8("other").writeByte(0)
      .writeShort(6).writeShort(1).writeInt(60).writeShort(24)
      .writeShort(0xc00c).writeShort(0xc00c).write(ByteArray(16)).writeInt(60).readByteArray()
    assertEquals(0L, DohMessage.decode(unrelated, host, DohMessage.HTTPS).ttl)
  }

  @Test fun androidNetworkChangesSeparateCachedAddressesAndNegativeHttpsAnswers() {
    var network = 1L
    val queries = ConcurrentLinkedQueue<Int>()
    val dns = resolver(network = { network }) { q ->
      val type = q[q.size - 3].toInt()
      queries.add(type)
      when {
        type == DohMessage.A -> answer(q, byteArrayOf(93, 90, 80, network.toByte()))
        type == DohMessage.HTTPS && network == 2L -> answer(q, service(unknownConfig))
        else -> emptyAnswer(q, soa(2))
      }
    }
    try {
      assertEquals("93.90.80.1", dns.resolve(host).addresses.single().hostAddress)
      assertNull(dns.echConfig(host))
      // WebView registers the cancellation handle before starting its HTTPS preflight.
      val preflight = dns.newLookup()
      network = 2L
      assertArrayEquals(unknownConfig, dns.echConfig(host))
      assertArrayEquals(unknownConfig, dns.echConfig(host, preflight))
      assertEquals("93.90.80.2", dns.addresses(host, 443).single().hostAddress)
      assertEquals("93.90.80.2", dns.resolve(host).addresses.single().hostAddress)
      assertEquals(listOf(1, 1, 28, 28, 65, 65), queries.sorted())
    } finally { dns.close() }
  }

  @Test fun literalAddressesRespectRetirementAndReportInvalidInputAsDnsErrors() {
    val dns = resolver { error("literal") }
    assertThrows(java.net.UnknownHostException::class.java) { dns.resolve("999.999.999.999") }
    dns.close()
    assertThrows(java.net.UnknownHostException::class.java) { dns.resolve("93.90.80.70") }
    assertThrows(IOException::class.java) { dns.echConfig("93.90.80.70") }
  }

  @Test fun nxdomainIsANameErrorOnlyAfterValidatingTheResponse() {
    val q = DohMessage.query(host, 65)
    val missing = answer(q).apply { this[3] = 0x83.toByte() }
    val alias = answer(q, targetName()).apply { this[3] = 0x83.toByte(); this[q.size + 3] = 5 }
    for (packet in listOf(missing, alias)) {
      val error = assertThrows(java.net.UnknownHostException::class.java) { DohMessage.decode(packet, host, 65) }
      assertTrue(error.message.orEmpty().contains("NXDOMAIN"))
    }
    val wrongType = answer(DohMessage.query(host, 1)).apply { this[3] = 0x83.toByte() }
    val contradictory = answer(q, service(unknownConfig)).apply { this[3] = 0x83.toByte() }
    for (packet in listOf(wrongType, contradictory, missing + byteArrayOf(0))) {
      val error = assertThrows(IOException::class.java) { DohMessage.decode(packet, host, 65) }
      assertFalse(error is java.net.UnknownHostException)
    }
  }

  @Test fun nxdomainDoesNotRetryOrUseTimeoutFallbackEvenWithPublicOriginAddresses() {
    var queries = 0
    val dns = resolver { q ->
      if (q.contentEquals(DohMessage.query(host, 65))) {
        queries++
        answer(q).apply { this[3] = 0x83.toByte() }
      } else answerFor(q)
    }
    try {
      val error = assertThrows(HttpsLookupFailure::class.java) { dns.resolve(host, allowConfigTimeout = true) }
      assertTrue(error.message.orEmpty().contains("NXDOMAIN"))
      assertEquals(1, queries)
    } finally { dns.close() }
  }

  @Test fun onlyAnAuthenticatedEmptyAnswerAllowsOrdinaryTls() {
    assertNull(resolver { answer(it) }.echConfig(host))
    val malformed = listOf<(ByteArray) -> ByteArray>(
      { answer(it).apply { this[3] = -126 } },
      { answer(it).apply { this[2] = -125 } },
      { answer(DohMessage.query("other.example", 65)) },
      { answer(it, service(unknownConfig)).apply { this[it.size + 1] = 18 } },
      { answer(it, service(unknownConfig)).apply { this[it.size + 5] = 3 } },
      { answer(it, service(byteArrayOf(0, 8, 1))) },
      { answer(it, service(unknownConfig)).dropLast(1).toByteArray() },
      { answer(it, service(unknownConfig)).apply { this[it.size + 1] = it.size.toByte() } }
    )
    for (reply in malformed) {
      assertThrows(IOException::class.java) { resolver(reply = reply).echConfig(host) }
    }
    assertThrows(IOException::class.java) { resolver { throw IOException() }.addresses(host).first() }
  }

  @Test fun advertisedButUnusableEchCannotSendAPlainClientHello() {
    // Clients outlive route changes. Exercise the factory actually used by each lane.
    val clients = listOf(
      NetworkProxyRuntime.configureManagedClient(OkHttpClient.Builder()).build(),
      NetworkProxyRuntime.imageClientForTests(),
      NetworkProxyRuntime.configureMediaClient(OkHttpClient.Builder()).build()
    )
    val dns = resolver { answer(it, service(unknownConfig)) }
    try {
      NetworkProxyRuntime.setLocalProxyPort(49152, NetworkProxyRuntime.encryptedTransport(dns))
      for (client in clients) assertRejectsUnusableEch(client.sslSocketFactory)
    } finally {
      NetworkProxyRuntime.blockNetworkRequests()
      dns.close()
    }
  }

  private fun assertRejectsUnusableEch(tls: javax.net.ssl.SSLSocketFactory) {
    val loopback = InetAddress.getLoopbackAddress()
    ServerSocket(0, 1, loopback).use { server ->
      Socket(loopback, server.localPort).use { tunnel ->
        server.accept().use { peer ->
          peer.soTimeout = 2000
          assertThrows(SSLException::class.java) {
            (tls.createSocket(tunnel, host, 443, true) as javax.net.ssl.SSLSocket).use { socket ->
              socket.soTimeout = 2000
              socket.startHandshake()
            }
          }
          if (!tunnel.isClosed) tunnel.shutdownOutput()
          assertEquals(-1, peer.getInputStream().read())
        }
      }
    }
  }

  @Test fun expiredWebViewEchSelectionCannotOpenAnOrdinaryTlsSocket() {
    val client = OkHttpClient()
    var clock = 0L
    val dns = resolver({ clock }) { q ->
      if (clock == 0L) answer(q, service(unknownConfig)) else answer(q)
    }
    val transport = EchTransport(dns, requireNotNull(client.x509TrustManager))
    val tls = EchSocketFactory(client.sslSocketFactory, requireEch = true) { transport }
    assertArrayEquals(unknownConfig, dns.echConfig(host))
    clock = TimeUnit.SECONDS.toNanos(3)
    assertRejectedBeforeHandshake(tls)
    dns.close()
  }

  private fun assertRejectedBeforeHandshake(tls: javax.net.ssl.SSLSocketFactory) {
    val loopback = InetAddress.getLoopbackAddress()
    ServerSocket(0, 1, loopback).use { server ->
      Socket(loopback, server.localPort).use { socket ->
        server.accept().use { peer ->
          peer.soTimeout = 2000
          assertThrows(IOException::class.java) { tls.createSocket(socket, host, 443, true) }
          socket.shutdownOutput()
          assertEquals(-1, peer.getInputStream().read())
        }
      }
    }
  }

  private enum class NextRoute { BLOCKED, PROXY, EMPTY_DOH, OTHER_DOH, SYSTEM }

  @Test fun lateForumCallCannotCloseTheNewRoutesHttp2Stream() = lateCallDuringSwitch()
  @Test fun lateEnqueuedMediaCannotCloseTheNewRoutesHttp2Stream() = lateCallDuringSwitch(media = true)
  @Test fun overlappingCallsCanStillShareHttp2OnTheSameRoute() = lateCallDuringSwitch(switch = false)

  private fun lateCallDuringSwitch(media: Boolean = false, switch: Boolean = true) {
    MockWebServer().use { web ->
      web.enqueue(MockResponse().setBody("fresh body").setBodyDelay(430, TimeUnit.MILLISECONDS))
      web.enqueue(MockResponse().setBody("old body"))
      val trust = web.startHttps(host)
      val url = "https://$host:${web.port}"
      lateinit var client: OkHttpClient
      var fresh: Response? = null
      val listener = object : okhttp3.EventListener() {
        override fun callStart(call: okhttp3.Call) {
          if (call.request().url.encodedPath != "/old") return
          if (switch) {
            NetworkProxyRuntime.blockNetworkRequests()
            NetworkProxyRuntime.setLocalProxyPort(null)
          }
          fresh = client.newCall(Request.Builder().url("$url/fresh").build()).execute()
        }
      }
      val base = OkHttpClient.Builder().eventListener(listener).build()
      val runtime = ReadNetworkRuntimeGeneration(78042L, base, base.cookieJar, NetworkProxySelector())
      try {
        NetworkProxyRuntime.setLocalProxyPort(if (switch) 49152 else null)
        val builder = if (media) runtime.mediaClient.newBuilder() else runtime.configureManagedClient(base.newBuilder())
        client = builder.dns(object : okhttp3.Dns {
          override fun lookup(hostname: String) = listOf(InetAddress.getLoopbackAddress())
        }).sslSocketFactory(trust.sslSocketFactory(), trust.trustManager).callTimeout(5, TimeUnit.SECONDS).build()
        val old = client.newCall(Request.Builder().url("$url/old").build())
        val result = java.util.concurrent.CompletableFuture<Boolean>()
        if (media) {
          old.enqueue(object : okhttp3.Callback {
            override fun onFailure(call: okhttp3.Call, e: IOException) { result.complete(false) }
            override fun onResponse(call: okhttp3.Call, response: Response) {
              response.close()
              result.complete(true)
            }
          })
        } else {
          result.complete(try { old.execute().use { it.isSuccessful } } catch (_: IOException) { false })
        }
        val succeeded = result.get(5, TimeUnit.SECONDS)
        requireNotNull(fresh).use {
          assertEquals(Protocol.HTTP_2, it.protocol)
          assertEquals("fresh body", it.body!!.string())
        }
        assertEquals(!switch, succeeded)
        assertEquals(switch, old.isCanceled())
        assertEquals(if (switch) 1 else 2, web.requestCount)
        assertEquals("/fresh", web.takeRequest().path)
        if (!switch) assertEquals(1, web.takeRequest().sequenceNumber)
      } finally {
        fresh?.close()
        NetworkProxyRuntime.blockNetworkRequests()
        runtime.finishRetirement()
      }
    }
  }

  @Test fun blockedRouteCannotReuseAnOpenHttp2Response() = switchDuringBody(NextRoute.BLOCKED)
  @Test fun proxyCannotReuseADirectHttp2Connection() = switchDuringBody(NextRoute.PROXY)
  @Test fun switchingResolversRechecksAnOriginWithAnOpenResponse() = switchDuringBody(NextRoute.EMPTY_DOH)
  @Test fun releasingTheOldBodyAfterASwitchCannotReturnItsSocketToThePool() =
    switchDuringBody(NextRoute.EMPTY_DOH, closeAfter = true)
  @Test fun switchingResolversAlsoRechecksAnIdleOrigin() = switchDuringBody(NextRoute.EMPTY_DOH, closeBefore = true)
  @Test fun switchingToSystemReconnectsWithTheSystemAnswer() = switchDuringBody(NextRoute.SYSTEM)
  @Test fun aRetainedImageClientUsesTheNewResolver() =
    switchDuringBody(NextRoute.OTHER_DOH, NetworkProxyRuntime.imageClientForTests().newBuilder())
  @Test fun aRetainedVideoClientUsesTheNewResolver() {
    val generation = NetworkProxyRuntime.currentReadNetworkGeneration()
    val video = requireNotNull(ReadNetworkVideoClientRegistry.clientForGeneration(generation.toString()))
    switchDuringBody(NextRoute.OTHER_DOH, video.newBuilder())
  }

  private fun switchDuringBody(
    next: NextRoute,
    builder: OkHttpClient.Builder = NetworkProxyRuntime.configureManagedClient(OkHttpClient.Builder()),
    closeBefore: Boolean = false,
    closeAfter: Boolean = false
  ) {
    val oldDns = resolver { q ->
      if (q.contentEquals(DohMessage.query(host, 1))) answer(q, byteArrayOf(93, 90, 80, 1)) else answer(q)
    }
    val queries = ConcurrentLinkedQueue<Int>()
    val newDns = resolver { q ->
      val type = q[q.size - 3].toInt()
      queries.add(type)
      if (type == 1 && next == NextRoute.OTHER_DOH) answer(q, byteArrayOf(93, 90, 80, 2)) else answer(q)
    }
    val attempts = mutableListOf<String>()
    MockWebServer().use { web ->
      web.enqueue(MockResponse().setBody("held"))
      web.enqueue(MockResponse().setBody("next"))
      val trusted = web.startHttps(host)
      if (next == NextRoute.SYSTEM) {
        val systemDns = object : okhttp3.Dns {
          override fun lookup(hostname: String) = listOf(InetAddress.getByAddress(byteArrayOf(93, 90, 80, 3)))
        }
        builder.dns(ReadNetworkGenerationProxySelector(NetworkProxySelector(), systemDns))
      }
      val client = builder.socketFactory(fixtureSockets(web, attempts))
        .sslSocketFactory(EchSocketFactory(trusted.sslSocketFactory(), transport = NetworkProxyRuntime::currentEchTransport),
          trusted.trustManager)
        .callTimeout(5, TimeUnit.SECONDS).build()
      try {
        NetworkProxyRuntime.setLocalProxyPort(49152, NetworkProxyRuntime.encryptedTransport(oldDns))
        client.newCall(request).execute().use { first ->
          assertEquals(Protocol.HTTP_2, first.protocol)
          if (closeBefore) first.close()
          NetworkProxyRuntime.blockNetworkRequests()
          oldDns.close()
          when (next) {
            NextRoute.BLOCKED -> Unit
            NextRoute.PROXY -> NetworkProxyRuntime.setLocalProxyPort(49153)
            NextRoute.EMPTY_DOH, NextRoute.OTHER_DOH ->
              NetworkProxyRuntime.setLocalProxyPort(49153, NetworkProxyRuntime.encryptedTransport(newDns))
            NextRoute.SYSTEM -> NetworkProxyRuntime.setLocalProxyPort(null)
          }
          if (closeAfter) first.close()
          if (next == NextRoute.OTHER_DOH || next == NextRoute.SYSTEM) {
            client.newCall(request).execute().use { assertEquals("next", it.body!!.string()) }
            val target = if (next == NextRoute.SYSTEM) "93.90.80.3" else "93.90.80.2"
            assertEquals(listOf("93.90.80.1", target), attempts)
            repeat(2) { assertEquals(0, web.takeRequest(1, TimeUnit.SECONDS)?.sequenceNumber) }
          } else {
            assertThrows(IOException::class.java) { client.newCall(request).execute().close() }
            assertEquals(1, web.requestCount)
          }
          if (next == NextRoute.EMPTY_DOH) assertEquals(listOf(1, 28, 65), queries.sorted())
        }
      } finally {
        NetworkProxyRuntime.blockNetworkRequests()
        oldDns.close()
        newDns.close()
      }
    }
  }

  private fun withManagedOrigin(
    dns: DohResolver,
    shutdownSecond: Boolean = false,
    run: (MockWebServer, OkHttpClient, List<String>) -> Unit
  ) {
    val transport = NetworkProxyRuntime.encryptedTransport(dns)
    val attempts = mutableListOf<String>()
    MockWebServer().use { web ->
      val trusted = web.startHttps(host)
      val builder = NetworkProxyRuntime.configureManagedClient(OkHttpClient.Builder())
        .socketFactory(fixtureSockets(web, attempts))
        .sslSocketFactory(EchSocketFactory(trusted.sslSocketFactory()) { transport }, trusted.trustManager)
        .callTimeout(5, TimeUnit.SECONDS)
      if (shutdownSecond) builder.shutdownOnSecondExchange()
      val client = builder.build()
      try {
        NetworkProxyRuntime.setLocalProxyPort(49152, transport)
        run(web, client, attempts)
      } finally {
        NetworkProxyRuntime.blockNetworkRequests()
        dns.close()
      }
    }
  }

  @Test fun httpsAliasSelectionLastsForExactlyOneConnectionAttemptEvenAtZeroTtl() {
    var selections = 0
    val dns = resolver { q ->
      when {
        q.contentEquals(DohMessage.query(host, 65)) -> {
          selections++
          answer(q, alias()).apply { this[q.size + 9] = 0 }
        }
        q.contentEquals(DohMessage.query("cdn.example", 65)) && selections == 1 ->
          answer(q, service(unknownConfig)).apply { this[q.size + 9] = 0 }
        q.contentEquals(DohMessage.query("cdn.example", 1)) -> answer(q, byteArrayOf(93, 90, 80, 2))
        else -> answer(q)
      }
    }
    withManagedOrigin(dns) { web, client, attempts ->
      web.enqueue(MockResponse().setBody("ok"))
      // The first answer requires ECH. Looking it up again during TLS would silently drop it.
      assertThrows(IOException::class.java) { client.newCall(request).execute().close() }
      assertEquals(1, selections)
      assertEquals(0, web.requestCount)
      client.newCall(request).execute().use {
        assertEquals(Protocol.HTTP_2, it.protocol)
        assertEquals("ok", it.body!!.string())
      }
      assertEquals(2, selections)
      assertEquals(listOf("93.90.80.2", "93.90.80.2"), attempts)
      assertEquals(host, web.takeRequest(1, TimeUnit.SECONDS)?.getHeader(":authority"))
    }
  }

  @Test fun aPooledHttp2ShutdownCannotMixOldAddressesWithANewAliasSelection() {
    var clock = 0L
    val dns = resolver({ clock }) { q ->
      when {
        q.contentEquals(DohMessage.query(host, 65)) -> answer(q, alias())
        q.contentEquals(DohMessage.query("cdn.example", 1)) ->
          answer(q, byteArrayOf(93, 90, 80, if (clock == 0L) 2 else 3))
        else -> answer(q)
      }
    }
    withManagedOrigin(dns, shutdownSecond = true) { web, client, attempts ->
      web.enqueue(MockResponse().setBody("first"))
      web.enqueue(MockResponse().setBody("next"))
      client.newCall(request).execute().use { assertEquals("first", it.body!!.string()) }
      clock = TimeUnit.SECONDS.toNanos(3)
      client.newCall(request).execute().use { assertEquals("next", it.body!!.string()) }
      assertEquals("93.90.80.3", attempts.last())
      assertEquals(2, web.requestCount)
    }
  }

  @Test fun failedNativeConnectionRefreshesAddressesOnlyOnTheNextCall() {
    val answers = java.util.concurrent.atomic.AtomicInteger()
    val dns = resolver { q ->
      if (q[q.size - 3].toInt() == DohMessage.A) answerFor(q, answers.incrementAndGet()) else answerFor(q)
    }
    withManagedOrigin(dns) { web, client, attempts ->
      web.enqueue(MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AT_START))
      web.enqueue(MockResponse().setBody("ok"))
      assertThrows(IOException::class.java) { client.newCall(request).execute().close() }
      assertEquals(1, answers.get())
      val before = web.requestCount // MockWebServer counts the disconnected socket as a request.
      client.newCall(request).execute().use { assertEquals("ok", it.body!!.string()) }
      assertEquals(listOf("93.90.80.1", "93.90.80.2"), attempts)
      assertEquals(before + 1, web.requestCount)
    }
  }

  @Test fun nativeClientCanTryAnotherDohAddressWhenTheFirstDropsTlsBeforeHttp() {
    val dns = twoAddressResolver()
    withManagedOrigin(dns) { web, client, attempts ->
      web.enqueue(MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AT_START))
      web.enqueue(MockResponse().setBody("ok"))
      val url = "https://$host/"
      assertEquals(listOf(Proxy.NO_PROXY), client.proxySelector.select(URI(url)))
      client.newCall(Request.Builder().url(url).build()).execute().use { assertEquals("ok", it.body!!.string()) }
      assertEquals(listOf("93.90.80.1", "93.90.80.2"), attempts)
      NetworkProxyRuntime.setLocalProxyPort(49152)
      assertEquals(NetworkProxyRuntime.currentLocalProxy(), client.proxySelector.select(URI(url)).single())
    }
  }
}
