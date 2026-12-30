package com.wz.reader

import java.io.IOException
import java.net.InetAddress
import java.net.ProtocolException
import java.net.UnknownHostException
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import okhttp3.Call
import okhttp3.Dns
import okhttp3.EventListener
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okio.ByteString.Companion.decodeBase64
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class DohConnectionTest : DohTestFixture() {
  private val other = "cdn.example"
  private val runtime = NetworkProxyRuntime
  private val request = Request.Builder().url("https://$host/").build()

  private fun OkHttpClient.read(req: Request = request) =
    newCall(req).execute().use { it.body!!.string() }

  private fun withOrigin(
    dns: DohResolver? = null,
    media: Boolean = false,
    listener: EventListener = EventListener.NONE,
    shutdownSecond: Boolean = false,
    beforeRouting: (Call) -> Unit = {},
    run: ReadNetworkRuntimeGeneration.(MockWebServer, OkHttpClient, List<String>) -> Unit
  ) {
    MockWebServer().use { web ->
      val trust = web.startHttps(host, other, "localhost", "ech-sites.example.net")
      val attempts = CopyOnWriteArrayList<String>()
      val base = OkHttpClient.Builder().eventListener(listener)
        .addInterceptor { beforeRouting(it.call()); it.proceed(it.request()) }
        .sslSocketFactory(trust.sslSocketFactory(), trust.trustManager)
        .dns(object : Dns {
          override fun lookup(hostname: String) = listOf(InetAddress.getByAddress(byteArrayOf(93, 90, 80, 1)))
        }).socketFactory(fixtureSockets(web, attempts)).callTimeout(6, TimeUnit.SECONDS).build()
      val generation = ReadNetworkRuntimeGeneration(78142L, base, base.cookieJar, NetworkProxySelector())
      try {
        if (dns != null) runtime.setLocalProxyPort(49152, EchTransport(dns, trust.trustManager))
        val builder = if (media) generation.mediaClient.newBuilder() else generation.configureManagedClient(base.newBuilder())
        if (shutdownSecond) builder.shutdownOnSecondExchange()
        generation.run(web, builder.build(), attempts)
      } finally {
        runtime.blockNetworkRequests()
        generation.finishRetirement()
        dns?.close()
      }
    }
  }

  @Test fun blockedRedirectCannotTunnelThroughNewProxy() {
    for (media in listOf(false, true)) {
      runtime.blockNetworkRequests()
      try {
        MockWebServer().use { local ->
          MockWebServer().use { proxy ->
            val loopback = InetAddress.getByName("127.0.0.1")
            local.start(loopback, 0)
            proxy.start(loopback, 0)
            local.enqueue(MockResponse().setResponseCode(302).setHeader("Location", request.url))
            proxy.enqueue(MockResponse().setResponseCode(502))
            val builder = OkHttpClient.Builder()
            if (media) runtime.configureMediaClient(builder) else runtime.configureManagedClient(builder)
            val client = builder.addNetworkInterceptor { chain ->
              chain.proceed(chain.request()).also { runtime.setLocalProxyPort(proxy.port) }
            }.build()
            val call = client.newCall(Request.Builder().url("http://127.0.0.1:${local.port}/").build())
            assertThrows(IOException::class.java) { call.execute().close() }
            assertEquals(1, local.requestCount)
            assertEquals(0, proxy.requestCount)
            assertTrue(call.isCanceled())
          }
        }
      } finally {
        runtime.blockNetworkRequests()
      }
    }
  }

  private fun holdGenerationLock(finish: CountDownLatch): FutureTask<GatewayTransport> {
    val creating = CountDownLatch(1)
    // A media transport being created holds the generation lock while the new route is published.
    val transport = background {
      runtime.gatewayTransport(runtime.currentReadNetworkGeneration()) { _, _ ->
        creating.countDown()
        finish.reached()
        Retirement {}
      }
    }
    creating.reached()
    return transport
  }

  @Test fun blockedCallCannotChooseAProxyPublishedBeforeCancellation() {
    runtime.blockNetworkRequests()
    MockWebServer().use { proxy ->
      proxy.start(InetAddress.getByName("127.0.0.1"), 0)
      proxy.enqueue(MockResponse().setResponseCode(502))
      val selecting = CountDownLatch(1)
      val proceed = CountDownLatch(1)
      val finish = CountDownLatch(1)
      val client = runtime.configureManagedClient(OkHttpClient.Builder()).addInterceptor {
        selecting.countDown()
        proceed.reached()
        it.proceed(it.request())
      }.build()
      val result = background { runCatching { client.read() } }
      selecting.reached()
      val transport = holdGenerationLock(finish)
      val switched = background { runtime.setLocalProxyPort(proxy.port) }
      try {
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(3)
        while (runtime.currentLocalProxyPort() != proxy.port && System.nanoTime() < deadline) Thread.yield()
        assertEquals(proxy.port, runtime.currentLocalProxyPort())
        proceed.countDown()
        assertTrue(result.get(3, TimeUnit.SECONDS).exceptionOrNull() is IOException)
        assertEquals(0, proxy.requestCount)
      } finally {
        proceed.countDown()
        finish.countDown()
        transport.get(5, TimeUnit.SECONDS)
        switched.get(5, TimeUnit.SECONDS)
        runtime.blockNetworkRequests()
      }
    }
  }

  @Test fun refreshDuringAcquisitionCannotPublishAnOldConnectionToThePool() {
    lateinit var borrower: OkHttpClient
    var now = 0L
    val dns = resolver(now = { now }) { q -> answerFor(q, ech = now > 0) }
    val listener = object : EventListener() {
      override fun connectionAcquired(call: Call, connection: okhttp3.Connection) {
        if (now == 0L) {
          now = TimeUnit.SECONDS.toNanos(3)
          assertTrue(dns.echConfig(host) != null)
          // HTTP/2 is already pooled here, before the first network interceptor.
          assertThrows(IOException::class.java) { borrower.read() }
        }
      }
    }
    withOrigin(dns, listener = listener) { web, client, _ ->
      borrower = client
      repeat(2) { web.enqueue(MockResponse().setBody("stale")) }
      assertThrows(IOException::class.java) { client.read() }
      assertThrows(IOException::class.java) { client.read() }
      assertEquals(0, web.requestCount)
    }
  }

  @Test fun aNewEchRequirementStopsAnEarlierSelectionBeforePlainTls() {
    var now = 0L
    val dns = resolver(now = { now }) { q -> answerFor(q, ech = now > 0) }
    val handshakes = AtomicInteger()
    val listener = object : EventListener() {
      override fun dnsEnd(call: Call, domainName: String, inetAddressList: List<InetAddress>) {
        now = TimeUnit.SECONDS.toNanos(3)
        assertTrue(dns.echConfig(host) != null)
      }
      override fun secureConnectEnd(call: Call, handshake: okhttp3.Handshake?) { handshakes.incrementAndGet() }
    }
    withOrigin(dns, listener = listener) { web, client, _ ->
      web.enqueue(MockResponse().setBody("stale"))
      assertThrows(IOException::class.java) { client.read() }
      assertEquals(0, handshakes.get())
      assertEquals(0, web.requestCount)
    }
  }

  @Test fun aLateAliasCannotReplaceANewerEchRequirement() {
    val questions = AtomicInteger()
    val aliasStarted = CountDownLatch(1)
    val reply = CountDownLatch(1)
    val dns = resolver(age = "2") { q ->
      when {
        q.contentEquals(DohMessage.query(host, 65)) ->
          if (questions.incrementAndGet() == 1) answer(q, alias(other)) else answerFor(q, ech = true)
        q.contentEquals(DohMessage.query(other, 65)) -> {
          aliasStarted.countDown()
          reply.reached()
          answer(q)
        }
        else -> answerFor(q)
      }
    }
    withOrigin(dns) { web, client, _ ->
      web.enqueue(MockResponse().setBody("stale"))
      val old = background { runCatching { client.read() } }
      try {
        aliasStarted.reached()
        assertTrue(dns.echConfig(host) != null)
      } finally {
        reply.countDown()
      }
      val result = old.get(4, TimeUnit.SECONDS)
      assertEquals(0, web.requestCount)
      assertTrue(result.exceptionOrNull() is IOException)
    }
  }

  @Test fun aSingleSlowHttp2StreamDoesNotInvalidateThePeerOrItsAddress() {
    val queries = AtomicInteger()
    val dns = resolver { q ->
      if (q.contentEquals(DohMessage.query(host, DohMessage.A))) queries.incrementAndGet()
      answerFor(q)
    }
    withOrigin(dns) { web, client, attempts ->
      web.enqueue(MockResponse().setBody("ready"))
      web.enqueue(MockResponse().setHeadersDelay(1400, TimeUnit.MILLISECONDS))
      web.enqueue(MockResponse().setBody("concurrent"))
      web.enqueue(MockResponse().setBody("after"))
      client.newCall(request).execute().use {
        assertEquals(Protocol.HTTP_2, it.protocol)
        assertEquals("ready", it.body!!.string())
      }
      assertEquals(0, web.takeRequest(2, TimeUnit.SECONDS)!!.sequenceNumber)
      val impatient = client.newBuilder().readTimeout(600, TimeUnit.MILLISECONDS).build()
      val slow = background { runCatching { impatient.read() }.exceptionOrNull() }
      assertEquals(1, web.takeRequest(2, TimeUnit.SECONDS)!!.sequenceNumber)
      assertEquals("concurrent", client.read())
      assertTrue(slow.get(2, TimeUnit.SECONDS) is java.net.SocketTimeoutException)
      assertEquals("after", client.read())
      assertEquals(4, web.requestCount)
      assertEquals("address queries", 1, queries.get())
      assertEquals("TCP connections", 1, attempts.size)
    }
  }

  @Test fun refreshedEchPreventsReuseOfAPlainForumConnection() {
    for (protocol in listOf(Protocol.HTTP_1_1, Protocol.HTTP_2)) {
      var now = 0L
      val dns = resolver(now = { now }) { q -> answerFor(q, ech = now > 0) }
      withOrigin(dns) { web, client, attempts ->
        val forum = if (protocol == Protocol.HTTP_2) client else client.newBuilder().protocols(listOf(protocol)).build()
        web.enqueue(MockResponse().setBody("first"))
        web.enqueue(MockResponse().setBody("stale"))
        assertEquals("first", forum.read())
        now = TimeUnit.SECONDS.toNanos(3)
        assertThrows(IOException::class.java) { mediaClient.read() }
        assertThrows(IOException::class.java) { forum.read() }
        assertEquals(1, web.requestCount)
        assertEquals(3, attempts.size)
      }
    }
  }

  @Test fun blockedForumRequestCannotRetireAFreshStream() = duringPublication(false)
  @Test fun blockedMediaRequestCannotRetireAFreshStream() = duringPublication(true)

  @Test fun queuedBlockedRequestCannotResolveUsingTheNewSystemRoute() = duringPublication(false, cold = true)

  private fun duringPublication(media: Boolean, cold: Boolean = false) {
    val started = CountDownLatch(1)
    val releaseOld = CountDownLatch(1)
    val resolved = AtomicInteger()
    val listener = object : EventListener() {
      override fun dnsEnd(call: Call, domainName: String, inetAddressList: List<InetAddress>) {
        if (call.request().url.encodedPath == "/old") resolved.incrementAndGet()
      }
    }
    runtime.blockNetworkRequests()
    withOrigin(media = media, listener = listener, beforeRouting = { call ->
      if (call.request().url.encodedPath == "/old") {
        started.countDown()
        releaseOld.reached()
      }
    }) { web, client, _ ->
      web.enqueue(MockResponse().setBody("fresh").setBodyDelay(600, TimeUnit.MILLISECONDS))
      web.enqueue(MockResponse().setBody("old"))
      val oldHost = if (cold) other else host
      val old = client.newCall(request.newBuilder().url("https://$oldHost/old").build())
      val result = background { runCatching { old.execute().use { it.code } } }
      val finish = CountDownLatch(1)
      started.reached()
      val transport = holdGenerationLock(finish)
      val switched = background { runtime.setLocalProxyPort(null) }
      try {
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(3)
        while (runtime.currentLocalProxyPort() != null && System.nanoTime() < deadline) Thread.yield()
        assertEquals(null, runtime.currentLocalProxyPort())
        client.newCall(request).execute().use { fresh ->
          assertEquals(Protocol.HTTP_2, fresh.protocol)
          releaseOld.countDown()
          val oldResult = result.get(4, TimeUnit.SECONDS)
          finish.countDown()
          switched.get(4, TimeUnit.SECONDS)
          assertEquals("fresh", fresh.body!!.string())
          assertTrue(oldResult.exceptionOrNull() is IOException)
          assertEquals(0, resolved.get())
          assertTrue(old.isCanceled())
          assertEquals(1, web.requestCount)
        }
      } finally {
        releaseOld.countDown()
        finish.countDown()
        transport.get(5, TimeUnit.SECONDS)
        switched.get(5, TimeUnit.SECONDS)
      }
    }
  }

  private class Retirement(private val onRetire: () -> Unit) : GatewayTransport {
    override val generation = 0L
    override fun activeCallsCount() = 0
    override fun execute(request: Request, outerCall: Call): Response? = error("no fallback")
    override fun retire(cancelActive: Boolean) = onRetire()
  }

  @Test fun forumPoolIsBlockedBeforeTheFirstRetirementCallback() = duringBlock(false)
  @Test fun mediaPoolIsBlockedBeforeTheFirstRetirementCallback() = duringBlock(true)
  @Test fun idleHttp1ConnectionCannotBypassBlocking() = duringBlock(false, http1 = true)

  private fun duringBlock(media: Boolean, http1: Boolean = false) {
    runtime.setLocalProxyPort(null)
    withOrigin(media = media) { web, original, _ ->
      val client = if (http1) original.newBuilder().protocols(listOf(Protocol.HTTP_1_1)).build() else original
      var retirements = 0
      web.enqueue(MockResponse().setBody("first"))
      web.enqueue(MockResponse().setBody("unexpected"))
      assertEquals("first", client.read())
      runtime.gatewayTransport(runtime.currentReadNetworkGeneration()) { _, _ ->
        Retirement {
          assertEquals(9, runtime.currentLocalProxyPort())
          val call = client.newCall(request)
          assertThrows(ProtocolException::class.java) { call.execute().close() }
          assertFalse("Fresco reschedules cancellation while the image is mounted", call.isCanceled())
          retirements++
        }
      }
      runtime.blockNetworkRequests()
      assertEquals(1, retirements)
      assertEquals(1, web.requestCount)
    }
  }

  @Test fun blockedFrescoRequestTerminatesAsAFailure() {
    runtime.blockNetworkRequests()
    val image = runtime.frescoCallFactory.newCall(request)
    assertThrows(IOException::class.java) { image.execute().close() }
    assertFalse(image.isCanceled())
  }

  @Test fun localRedirectCannotSendOverAPublicConnectionAfterBlocking() {
    runtime.setLocalProxyPort(null)
    withOrigin { web, client, _ ->
      web.enqueue(MockResponse().setBody("first"))
      web.enqueue(MockResponse().setResponseCode(302).setHeader("Location", "https://$host/public"))
      web.enqueue(MockResponse().setBody("unexpected"))
      assertEquals("first", client.read())
      runtime.gatewayTransport(runtime.currentReadNetworkGeneration()) { _, _ ->
        Retirement {
          val local = request.newBuilder().url("https://localhost/start").build()
          assertThrows(ProtocolException::class.java) { client.read(local) }
        }
      }
      runtime.blockNetworkRequests()
      assertEquals(2, web.requestCount)
    }
  }

  @Test fun cancelledDirectCallCannotAskTheNewSystemResolver() = switchDuringDns(false)
  @Test fun cancelledDirectCallCannotAskTheNextDohResolver() = switchDuringDns(true)

  private fun switchDuringDns(nextDoh: Boolean) {
    val received = AtomicInteger()
    val previous = resolver { error("old lookup") }
    val next = resolver { q -> received.incrementAndGet(); answer(q) }
    val base = OkHttpClient.Builder().dns(object : Dns {
      override fun lookup(hostname: String): List<InetAddress> {
        received.incrementAndGet()
        throw UnknownHostException()
      }
    }).eventListener(object : EventListener() {
      override fun dnsStart(call: Call, domainName: String) {
        runtime.blockNetworkRequests()
        previous.close()
        if (nextDoh) runtime.setLocalProxyPort(49153, runtime.encryptedTransport(next))
        else runtime.setLocalProxyPort(null)
        assertTrue(call.isCanceled())
      }
    }).build()
    val generation = ReadNetworkRuntimeGeneration(78143L, base, base.cookieJar, NetworkProxySelector())
    try {
      runtime.setLocalProxyPort(49152, runtime.encryptedTransport(previous))
      val call = generation.configureManagedClient(base.newBuilder()).build().newCall(request)
      assertThrows(IOException::class.java) { call.execute().close() }
      assertTrue(call.isCanceled())
      assertEquals(0, received.get())
    } finally {
      runtime.blockNetworkRequests()
      generation.finishRetirement()
      previous.close()
      next.close()
    }
  }

  @Test fun aSilentTlsPeerCannotConsumeTheWholeCallBeforeTheNextAddress() {
    withOrigin(twoAddressResolver()) { web, client, _ ->
      web.enqueue(MockResponse().setBody("second"))
      val attempts = mutableListOf<String>()
      java.net.ServerSocket(0, 1, InetAddress.getLoopbackAddress()).use { silent ->
        val forum = client.newBuilder()
          .socketFactory(fixtureSockets(web, attempts, firstPort = silent.localPort))
          .readTimeout(0, TimeUnit.MILLISECONDS)
          .build()
        assertEquals("second", forum.read(request.newBuilder().header(UPLOAD_SINGLE_SHOT_HEADER, "1").build()))
        assertEquals(listOf("93.90.80.1", "93.90.80.2"), attempts)
        assertEquals(1, web.requestCount)
      }
    }
  }

  @Test fun aSilentFirstAddressLeavesTimeForADifferentAddress() {
    val dns = twoAddressResolver()
    withOrigin(dns) { web, client, _ ->
      web.enqueue(MockResponse().setBody("second"))
      val attempts = mutableListOf<String>()
      val sockets = fixtureSockets(web, attempts) { timeout ->
        if (attempts.size == 1) {
          assertTrue("no time left for the second address: $timeout", timeout in 1 until 8000)
          throw java.net.SocketTimeoutException("connect")
        }
      }
      val forum = client.newBuilder().socketFactory(sockets).connectTimeout(0, TimeUnit.MILLISECONDS).build()
      assertEquals("second", forum.read())
      assertEquals(2, attempts.size)
      assertEquals(1, web.requestCount)
      // A new socket on the same answer should try the verified peer first.
      forum.connectionPool.evictAll()
      web.enqueue(MockResponse().setBody("fresh"))
      assertEquals("fresh", forum.read())
      assertEquals(listOf("93.90.80.1", "93.90.80.2", "93.90.80.2"), attempts)
      assertEquals(2, web.requestCount)
    }
  }

  @Test fun nonStandardPortUsesItsOwnHttpsRecordAndOrdinaryAddressName() {
    val queries = CopyOnWriteArrayList<ByteArray>()
    val dns = resolver { q -> queries.add(q); answerFor(q) }
    withOrigin(dns) { web, client, _ ->
      web.enqueue(MockResponse().setBody("origin"))
      assertEquals("origin", client.read(request.newBuilder().url("https://$host:8443/").build()))
      assertTrue(queries.any { it.contentEquals(DohMessage.query("_8443._https.$host", 65)) })
      assertFalse(queries.any { it.contentEquals(DohMessage.query(host, 65)) })
      assertTrue(queries.any { it.contentEquals(DohMessage.query(host, 1)) })
    }
  }

  @Test fun sharedCertificateCannotSkipAnotherOriginsEch() {
    val dns = resolver { q -> answerFor(q, ech = q.contentEquals(DohMessage.query(other, 65))) }
    withOrigin(dns) { web, client, attempts ->
      web.enqueue(MockResponse().setBody("first"))
      web.enqueue(MockResponse().setBody("unexpected"))
      assertEquals("first", client.read())
      repeat(2) {
        assertThrows(IOException::class.java) { client.read(request.newBuilder().url("https://$other/").build()) }
      }
      // A legitimate second origin must get to try its own handshake even if the first stays warm.
      assertEquals(List(3) { "93.90.80.2" }, attempts)
      assertEquals(1, web.requestCount)
    }
  }

  @Test fun lookupCannotBorrowAConcurrentConnectionsIncompatibleEch() = competingLookup(true)
  @Test fun pooledShutdownCannotReconnectToAnUnselectedAddress() = competingLookup(false)

  private fun competingLookup(requireEch: Boolean) {
    val addresses = AtomicInteger()
    val services = AtomicInteger()
    val dns = resolver(age = "2") { q ->
      when (q[q.size - 3].toInt()) {
        1 -> answerFor(q, if (requireEch) 2 else 1 + addresses.incrementAndGet())
        65 -> answerFor(q, ech = services.incrementAndGet() == 1 && requireEch)
        else -> answer(q)
      }
    }
    val selected = CountDownLatch(1)
    val resume = CountDownLatch(1)
    val shutdowns = AtomicInteger()
    val listener = object : EventListener() {
      override fun connectionAcquired(call: Call, connection: okhttp3.Connection) {
        if (!requireEch && call.request().url.encodedPath == "/paused" && shutdowns.getAndIncrement() == 0) {
          shutdownHttp2(connection)
        }
      }
      override fun dnsEnd(call: Call, domainName: String, inetAddressList: List<InetAddress>) {
        if (call.request().url.encodedPath == "/paused") {
          assertEquals("93.90.80.2", inetAddressList.single().hostAddress)
          selected.countDown()
          resume.reached()
        }
      }
    }
    withOrigin(dns, listener = listener) { web, client, attempts ->
      web.enqueue(MockResponse().setBody("other"))
      web.enqueue(MockResponse().setBody("paused"))
      val paused = background { runCatching { client.read(request.newBuilder().url("https://$host/paused").build()) } }
      try {
        selected.reached()
        assertEquals("other", client.read())
      } finally {
        resume.countDown()
      }
      val result = paused.get(4, TimeUnit.SECONDS)
      assertEquals(if (requireEch) "93.90.80.2" else "93.90.80.3", attempts.first())
      if (!requireEch) assertTrue(shutdowns.get() > 0)
      if (result.isSuccess) {
        assertFalse(requireEch)
        assertEquals("93.90.80.2", attempts.last())
        assertEquals("paused", result.getOrThrow())
      } else {
        assertTrue(result.exceptionOrNull() is ProtocolException)
        assertEquals(1, attempts.size)
        assertEquals(1, web.requestCount)
      }
    }
  }

  @Test fun reconnectCannotStartTlsWithAnAddressOutsideTheSelection() {
    val selections = AtomicInteger()
    val dns = resolver(age = "2") { q ->
      if (q.contentEquals(DohMessage.query(host, 65))) selections.incrementAndGet()
      answerFor(q)
    }
    withOrigin(dns) { web, client, attempts ->
      // Simulate OkHttp offering a stale socket address ahead of the answer just selected.
      val stale = InetAddress.getByAddress(byteArrayOf(93, 90, 80, 3))
      val retry = client.newBuilder().dns(object : Dns {
        override fun lookup(hostname: String) = listOf(stale) + DohCallScope.lookup(dns, hostname)
      }).build()
      web.enqueue(MockResponse().setBody("selected"))
      assertEquals("selected", retry.read())
      assertEquals(listOf("93.90.80.3", "93.90.80.2"), attempts)
      assertEquals(1, selections.get())
      assertEquals(1, web.requestCount)
    }
  }

  @Test fun pooledReconnectCannotDowngradeAfterUnusableEch() = reconnectFailure(unknownConfig)
  @Test fun pooledReconnectCannotDowngradeAfterEchRejection() = reconnectFailure(requireNotNull(
    // Public example from RFC 9848 section 3.
    "AEj+DQBEAQAgACAdd+scUi0IYFsXnUIU7ko2Nd9+F8M26pAGZVpz/KrWPgAEAAEAAWQVZWNoLXNpdGVzLmV4YW1wbGUubmV0AAA=".decodeBase64()
  ).toByteArray())
  @Test fun pooledReconnectCannotIgnoreAnHttpsQueryError() = reconnectFailure(null)

  private fun reconnectFailure(config: ByteArray?) {
    val selections = AtomicInteger()
    val dns = resolver(age = "2") { q ->
      if (q.contentEquals(DohMessage.query(host, 65)) && selections.incrementAndGet() == 2) {
        if (config == null) answer(q).apply { this[3] = -126 } else answer(q, service(config))
      } else answerFor(q)
    }
    withOrigin(dns, shutdownSecond = true) { web, client, _ ->
      web.enqueue(MockResponse().setBody("first"))
      web.enqueue(MockResponse().setBody("independent"))
      assertEquals("first", client.read())
      val tag = RequestDiagnosticTag("session-dns-${java.util.UUID.randomUUID().toString().take(8)}", "trace-1", "request-1")
      val tagged = request.newBuilder().tag(RequestDiagnosticTag::class.java, tag).build()
      val failure = assertThrows(IOException::class.java) { client.read(tagged) }
      if (config == null) {
        assertEquals("dns_error", imageNetworkFailure(failure))
        val fields = verificationFailureFields("linuxdo", "script", failure, null)
        assertEquals("dns", fields["verificationFailure"])
        assertEquals("https", fields["dnsQuery"])
        val event = ReadNetworkDiagnostics.snapshot().single {
          it.fields["phase"] == "call-failed" && tag.matches(it.fields)
        }
        assertEquals("UnknownHostException", event.fields["errorType"])
      }
      assertEquals(2, selections.get())
      assertEquals(1, web.requestCount)
      assertEquals("independent", client.read())
      assertEquals(3, selections.get())
    }
  }

  @Test fun sameOriginRedirectCannotReconnectWithThePriorExchangesZeroTtlDecision() {
    val selections = AtomicInteger()
    val addresses = AtomicInteger()
    val dns = resolver(age = "2") { q ->
      when (q[q.size - 3].toInt()) {
        1 -> answerFor(q, 1 + addresses.incrementAndGet())
        65 -> { selections.incrementAndGet(); answer(q) }
        else -> answer(q)
      }
    }
    withOrigin(dns, shutdownSecond = true) { web, client, attempts ->
      web.enqueue(MockResponse().setResponseCode(302).setHeader("Location", "/final"))
      web.enqueue(MockResponse().setBody("next"))
      assertEquals("next", client.read())
      assertEquals("93.90.80.3", attempts.last())
      assertEquals(2, selections.get())
      assertEquals(2, web.requestCount)
    }
  }
}
