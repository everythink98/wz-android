package com.wz.reader

import android.net.Uri
import android.webkit.WebResourceRequest
import java.io.ByteArrayInputStream
import java.io.IOException
import java.net.InetAddress
import java.nio.ByteBuffer
import java.util.concurrent.CountDownLatch
import java.util.concurrent.ScheduledThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import okhttp3.Call
import okhttp3.Connection
import okhttp3.Dns
import okhttp3.EventListener
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.SocketPolicy
import okio.Buffer
import okio.ForwardingSource
import okio.buffer
import org.json.JSONArray
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], manifest = Config.NONE)
class DohVerificationTest : DohTestFixture() {
  private val runtime = NetworkProxyRuntime
  private val csrfRequest = object : WebResourceRequest {
    override fun getUrl() = Uri.parse("https://linux.do/session/csrf")
    override fun getMethod() = "GET"
    override fun getRequestHeaders() = mapOf("Sec-Fetch-Dest" to "empty")
    override fun isForMainFrame() = false
    override fun hasGesture() = false
    override fun isRedirect() = false
  }

  private fun withVerification(dns: DohResolver, run: (WebViewTransport) -> Unit) {
    val route = runtime.encryptedTransport(dns)
    try {
      runtime.setLocalProxyPort(49152, route)
      WebViewTransport(route, gateway = logoutGateway()).use(run)
    } finally {
      runtime.blockNetworkRequests()
      dns.close()
    }
  }

  private fun resource(url: String, method: String, headers: Map<String, String>) = object : WebResourceRequest by csrfRequest {
    override fun getUrl() = Uri.parse(url)
    override fun getMethod() = method
    override fun getRequestHeaders() = headers
  }

  private val cdk = "https://cdk.linux.do"
  private val forum = "https://linux.do"
  private fun logoutGateway() = WebViewGateway(setOf(forum), WebViewPurpose.LOGOUT)

  private fun localVerificationClient(
    route: EchTransport, web: MockWebServer, trust: okhttp3.tls.HandshakeCertificates,
    attempts: MutableList<String> = mutableListOf(), expectedProtocol: Protocol? = null
  ) = verificationClient(route).newBuilder()
    .socketFactory(fixtureSockets(web, attempts))
    .sslSocketFactory(trust.sslSocketFactory(), trust.trustManager)
    .eventListener(object : EventListener() {
      override fun connectionAcquired(call: Call, connection: Connection) {
        if (expectedProtocol != null) assertEquals(expectedProtocol, connection.protocol())
        DohCallScope.recordTlsSocket(connection.socket())
      }
    }).build()

  private fun withHttp1Peer(run: (MockWebServer, EchTransport, okhttp3.OkHttpClient) -> Unit) {
    val dns = resolver { q -> answerFor(q, ech = true) }
    val route = runtime.encryptedTransport(dns)
    runtime.setLocalProxyPort(49152, route)
    try {
      MockWebServer().use { web ->
        web.protocols = listOf(Protocol.HTTP_1_1)
        val trust = web.startHttps("linux.do")
        val client = localVerificationClient(route, web, trust, expectedProtocol = Protocol.HTTP_1_1)
        run(web, route, client)
      }
    } finally {
      runtime.blockNetworkRequests()
      dns.close()
    }
  }

  @Test fun http1ChunkedReadsKeepEndToEndHeadersOnly() = withHttp1Peer { web, route, client ->
    web.enqueue(MockResponse().setChunkedBody("分段 body", 2)
      .addHeader("Connection", "keep-alive, X-Local")
      .addHeader("Connection", "X-Private-Hop")
      .addHeader("X-Local", "peer").addHeader("X-Private-Hop", "other")
      .addHeader("Trailer", "X-End").addHeader("X-Document", "ok"))
    WebViewTransport(route, client, WebViewGateway(setOf(forum))).use { view ->
      val request = resource("$forum/asset", "GET", mapOf(
        "Connection" to "Keep-Alive, x-local", "X-Local" to "browser", "X-Document" to "ok"
      ))
      assertEquals(null, view.intercept(request))
      val result = requireNotNull(WebViewTransport.workerRead(request))
      assertEquals(200, result.statusCode)
      assertEquals("分段 body", result.data.bufferedReader().use { it.readText() })
      val sent = web.takeRequest(1, TimeUnit.SECONDS)!!
      assertEquals("ok", sent.getHeader("X-Document"))
      assertEquals(null, sent.getHeader("X-Local"))
      assertEquals("ok", result.responseHeaders.header("X-Document"))
      for (name in listOf("Connection", "X-Local", "X-Private-Hop", "Transfer-Encoding", "Trailer")) {
        assertEquals(name, null, result.responseHeaders.header(name))
      }
    }
  }

  @Test fun http1LostReplyOnAReusedConnectionDoesNotReplayTheWrite() = withHttp1Peer { web, route, client ->
    web.enqueue(MockResponse().setBody("ready"))
    web.enqueue(MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST))
    web.enqueue(MockResponse().setBody("must not be read"))
    val gateway = logoutGateway()
    WebViewTransport(route, client, gateway).use { view ->
      requireNotNull(view.intercept(csrfRequest)).data.use { it.readBytes() }
      val write = stagedDelete(gateway, "$forum/session/example", emptyMap())
      assertEquals(502, view.intercept(write)?.statusCode)
      assertEquals("GET", web.takeRequest(1, TimeUnit.SECONDS)!!.method)
      val received = web.takeRequest(1, TimeUnit.SECONDS)!!
      assertEquals("DELETE", received.method)
      assertEquals(1, received.sequenceNumber)
      assertEquals(2, web.requestCount)
    }
  }

  private fun stagedDelete(gateway: WebViewGateway, url: String, headers: Map<String, String>) : WebResourceRequest {
    val key = "00000000-0000-4000-8000-000000000001"
    val meta = JSONArray(listOf(key, "DELETE", url, "fetch", 0, true)).toString().toByteArray()
    val packet = ByteBuffer.allocate(meta.size + 4).putInt(meta.size).put(meta).array()
    assertEquals(key, gateway.stage(forum, packet))
    return resource(url, "DELETE", headers + ("X-WZ-Body" to key))
  }

  @Test fun onlyTheLogoutShellAcceptsSessionDeleteAndItCannotPostCredentials() {
    for (url in listOf(
      "$forum/session/sample", "$forum/session/%E6%B5%8B%E8%AF%95"
    )) {
      assertEquals(url, logoutUrl("DELETE", url).toString())
    }
    for (url in listOf(
      "$forum/session/", "$forum/session/name/path", "$forum/session/name%2Fpath",
      "$cdk/session/name", "$forum/session/name?other=1", "$forum/auth", "$forum/posts/1"
    )) assertEquals(null, logoutUrl("DELETE", url))
    for (url in listOf("$forum/session", "$cdk/session/csrf", "$forum/session/csrf?x=1")) {
      assertEquals(null, logoutUrl("GET", url))
    }
    for (url in listOf("$forum/session", "$forum/login", "$cdk/auth/oauth", "https://third.example/check")) {
      assertEquals(null, logoutUrl("POST", url))
    }
  }

  @Test fun logoutPreservesSessionWithoutReplayingOrLeakingMarkers() {
    val dns = resolver { q -> answerFor(q, ech = true) }
    val route = runtime.encryptedTransport(dns)
    runtime.setLocalProxyPort(49152, route)
    try {
      MockWebServer().use { web ->
        val trust = web.startHttps("cdk.linux.do", "linux.do")
        val client = localVerificationClient(route, web, trust)
        web.enqueue(MockResponse().setBody("next"))
        val gateway = logoutGateway()
        WebViewTransport(route, client, gateway).use { shell ->
          val ajax = mapOf("X-Requested-With" to "XMLHttpRequest", "Cookie" to "example=initial")
          val csrf = requireNotNull(shell.intercept(resource("$forum/session/csrf", "GET", ajax)))
          assertEquals("next", csrf.data.bufferedReader().use { it.readText() })
          val first = web.takeRequest()
          assertEquals("/session/csrf", first.path)
          assertEquals("XMLHttpRequest", first.getHeader("X-Requested-With"))
          assertEquals("example=initial", first.getHeader("Cookie"))
          val delete = ajax + mapOf(
            "Cookie" to "example=updated", "X-CSRF-Token" to "test", "Discourse-Present" to "true",
            "Discourse-Logged-In" to "true", "Origin" to forum
          )
          web.enqueue(MockResponse().setResponseCode(307).addHeader("Location", "$forum/other"))
          web.enqueue(MockResponse().setBody("never"))
          assertEquals(502, shell.intercept(resource("$forum/session/user", "DELETE", delete))?.statusCode)
          val write = stagedDelete(gateway, "$forum/session/user", delete)
          val result = shell.intercept(write)
          assertEquals(502, result?.statusCode)
          assertEquals(502, shell.intercept(write)?.statusCode)
          val last = web.takeRequest()
          assertEquals("DELETE", last.method)
          assertEquals("/session/user", last.path)
          for ((name, value) in delete) assertEquals(value, last.getHeader(name))
          assertEquals(null, last.getHeader(UPLOAD_SINGLE_SHOT_HEADER))
          assertEquals(2, web.requestCount)
        }
      }
    } finally {
      runtime.blockNetworkRequests()
      dns.close()
    }
  }

  @Test fun webViewProxyOnlyExemptsLocalDevelopmentTargets() {
    val rules = webViewProxyConfig(49152).bypassRules
    assertTrue("a dotted name can start with 127", "127.*" !in rules)
    assertTrue("a simple hostname is not necessarily local", "<local>" !in rules)
    assertTrue("<-loopback>" in rules && "127.0.0.0/8" in rules && "[::1]" in rules)
    assertTrue("10.0.2.2" in rules)
    assertTrue("localhost" in rules && "*.localhost" in rules)
  }

  @Test fun httpsAndAliasFailuresRemainDistinctFromAddressFailures() {
    for (failure in listOf("first", "address", "second")) {
      val queries = AtomicInteger()
      val dns = resolver(age = "2") { q ->
        val failed = if (q[q.size - 3].toInt() == DohMessage.HTTPS) {
          val n = queries.incrementAndGet()
          failure == "first" || failure == "second" && n == 2
        } else failure == "address"
        if (failed) answer(q).apply { this[3] = -126 }
        else if (failure == "second" && q.contentEquals(DohMessage.query("linux.do", 65))) answer(q, alias())
        else if (q.contentEquals(DohMessage.query("linux.do", 65))) answer(q, service(unknownConfig))
        else answer(q)
      }
      withVerification(dns) { view ->
        assertEquals(502, view.intercept(csrfRequest)!!.statusCode)
        val event = ReadNetworkDiagnostics.snapshot().last().fields
        assertEquals("dns", event["verificationFailure"])
        assertEquals(if (failure == "address") "address" else "https", event["dnsQuery"])
        assertEquals(if (failure == "second") 2 else 1, queries.get())
      }
    }
  }

  @Test fun updatedResolutionReplacesAnIdleVerificationConnection() {
    var now = 0L
    val dns = resolver(now = { now }) { q ->
      when (q[q.size - 3].toInt()) {
        65 -> answer(q, service(unknownConfig.clone().apply { if (now > 0) this[3] = 18 }))
        1 -> answer(q, byteArrayOf(93, 90, 80, if (now == 0L) 2 else 3))
        else -> answer(q)
      }
    }
    val route = runtime.encryptedTransport(dns)
    runtime.setLocalProxyPort(49152, route)
    MockWebServer().use { web ->
      repeat(2) { web.enqueue(MockResponse().setBody("script")) }
      val trust = web.startHttps("linux.do")
      val attempts = mutableListOf<String>()
      val client = localVerificationClient(route, web, trust, attempts)
      val view = WebViewTransport(route, client, logoutGateway())
      try {
        repeat(2) {
          assertEquals("script", view.intercept(csrfRequest)!!.data.bufferedReader().use { it.readText() })
          now += TimeUnit.SECONDS.toNanos(3)
        }
        assertEquals(listOf("93.90.80.2", "93.90.80.3"), attempts)
      } finally {
        view.close()
        runtime.blockNetworkRequests()
        dns.close()
      }
    }
  }

  @Test fun closingHandlerCancelsItsHttpsQuestionWithoutClosingTheRoute() {
    val entered = CountDownLatch(1)
    val cancelled = CountDownLatch(1)
    val release = CountDownLatch(1)
    val count = AtomicInteger()
    val dns = resolver(cancelled = cancelled) { query ->
      if (query[query.size - 3].toInt() != DohMessage.HTTPS || count.incrementAndGet() > 1) return@resolver answerFor(query)
      entered.countDown()
      release.reached()
      throw java.net.SocketTimeoutException("test")
    }
    withVerification(dns) { handler ->
      try {
        val result = background { handler.intercept(csrfRequest)!!.statusCode }
        assertTrue(entered.await(3, TimeUnit.SECONDS))
        handler.close()
        assertTrue(cancelled.await(2, TimeUnit.SECONDS))
        assertEquals(502, result.get(1, TimeUnit.SECONDS))
        assertEquals(1, count.get())
        assertEquals("93.90.80.2", dns.addresses("linux.do").first().hostAddress)
      } finally {
        release.countDown()
      }
    }
  }

  @Test fun closingHandlerRejectsLateRequestsAndStopsStreaming() = closeDuringRequest(true)
  @Test fun switchingRoutesAlsoStopsAVerificationHandlerThatHasNotBeenDestroyed() = closeDuringRequest(false)

  private enum class StopAt { PREPARING, UNREAD, READING }

  @Test fun closingWindowDrainsUnreadGatewayBodyWithoutChromiumClose() = stopGatewayRead(StopAt.UNREAD)
  @Test fun switchingRouteDrainsUnreadGatewayBodyWithoutChromiumClose() = stopGatewayRead(StopAt.UNREAD, switchRoute = true)
  @Test fun closingWindowBeforeHandoffRejectsLateGatewayBody() = stopGatewayRead(StopAt.PREPARING)
  @Test fun closingWindowWhileReadingReleasesTheBodyOnce() = stopGatewayRead(StopAt.READING)

  private fun stopGatewayRead(stage: StopAt, switchRoute: Boolean = false) {
    val dns = resolver { q -> answerFor(q) }
    val route = runtime.encryptedTransport(dns)
    runtime.setLocalProxyPort(49152, route)
    val executor = ScheduledThreadPoolExecutor(1).apply { removeOnCancelPolicy = true }
    val drained = CountDownLatch(1)
    val entered = CountDownLatch(1)
    val resume = CountDownLatch(1)
    val closes = AtomicInteger()
    val closingThread = AtomicReference<Thread>()
    val body = object : ResponseBody() {
      private val source = object : ForwardingSource(Buffer().writeUtf8("unread")) {
        override fun read(sink: Buffer, byteCount: Long): Long {
          if (stage == StopAt.READING) {
            entered.countDown()
            resume.reached()
          }
          return super.read(sink, byteCount)
        }

        override fun close() {
          closes.incrementAndGet()
          closingThread.set(Thread.currentThread())
          super.close()
        }
      }.buffer()
      override fun contentType(): okhttp3.MediaType? {
        if (stage == StopAt.PREPARING) {
          entered.countDown()
          resume.reached()
        }
        return null
      }
      override fun contentLength() = 6L
      override fun source() = source
    }
    val transport = TrackedGatewayTransport(1, { request, _ ->
      GatewayOperation({
        Response.Builder().request(request).protocol(Protocol.HTTP_2).code(200).message("OK").body(body).build()
      }, { if (stage == StopAt.READING) resume.countDown() })
    }, executor) { drained.countDown() }
    val client = browserClient(route.dns, GatewaySender { request, _, call ->
      transport.execute(request, call) ?: throw IOException("retired")
    }) { true }
    val view = WebViewTransport(route, client, logoutGateway())
    val pending = background { requireNotNull(view.intercept(csrfRequest)) }
    try {
      val late = stage == StopAt.PREPARING
      if (!late) assertEquals(200, pending.get(3, TimeUnit.SECONDS).statusCode)
      val reader = if (stage == StopAt.READING) background {
        assertThrows(IOException::class.java) { pending.get().data.read() }
      } else null
      if (stage != StopAt.UNREAD) entered.reached()
      assertEquals(1, transport.activeCallsCount())
      transport.retire(cancelActive = false)
      assertEquals(1L, drained.count)
      if (switchRoute) runtime.blockNetworkRequests() else view.close()
      if (late) resume.countDown()
      reader?.get(2, TimeUnit.SECONDS)
      val response = pending.get(3, TimeUnit.SECONDS)
      if (late) assertEquals(502, response.statusCode)
      assertTrue("an abandoned body blocked retirement", drained.await(2, TimeUnit.SECONDS))
      assertEquals(0, transport.activeCallsCount())
      assertEquals(1, closes.get())
      assertTrue(closingThread.get() !== Thread.currentThread())
      if (!late) assertThrows(IOException::class.java) { response.data.read() }
      response.data.close()
      assertEquals(1, closes.get())
    } finally {
      resume.countDown()
      view.close()
      runCatching { pending.get(3, TimeUnit.SECONDS).data.close() }
      transport.retire()
      executor.shutdownNow()
      runtime.blockNetworkRequests()
      dns.close()
    }
  }

  @Test fun staleOrFailedReadsReleaseTheirInputOnceAndKeepTheReadFailure() {
    for (phase in listOf("before", "during", "failure")) {
      var live = phase != "before"
      var closes = 0
      val failure = IOException("read failed")
      val errors = mutableListOf<IOException>()
      val source = object : ByteArrayInputStream(byteArrayOf(1)) {
        override fun read(): Int {
          if (phase == "failure") throw failure
          live = false
          return super.read()
        }
        override fun close() {
          closes++
          throw IOException("close failed")
        }
      }
      val stream = VerificationResponseStream(source, { live }) { errors.add(it) }
      val error = assertThrows(IOException::class.java) { stream.read() }
      if (phase == "failure") assertEquals(failure, error)
      assertEquals(1, closes)
      assertThrows(IOException::class.java) { stream.read() }
      stream.close()
      assertEquals(1, closes)
      assertEquals(if (phase == "failure") listOf(failure) else emptyList(), errors)
    }
  }

  @Test fun completedStreamReleasesAndReportsEofOnlyOnce() {
    var releases = 0
    val events = mutableListOf<Any?>()
    val timing = WebPageTiming("forum-page", { events.add(it["phase"]) })
    val source = object : ByteArrayInputStream(byteArrayOf(1)) {
      override fun close() { releases++ }
      override fun available(): Int {
        check(releases == 0) { "reader queried a released body" }
        return super.available()
      }
    }
    val stream = VerificationResponseStream(source, timing = timing) { throw it }
    assertEquals(1, stream.read())
    assertEquals(-1, stream.read())
    assertEquals(0, stream.read(ByteArray(0)))
    assertEquals(0, stream.available())
    assertEquals(-1, stream.read())
    assertEquals(1, releases)
    stream.close()
    assertEquals(1, releases)
    assertEquals(listOf("response-body-end"), events)
  }

  private fun closeDuringRequest(destroy: Boolean) {
    val dns = resolver { q -> answerFor(q, ech = true) }
    val route = runtime.encryptedTransport(dns)
    runtime.setLocalProxyPort(49152, route)
    MockWebServer().use { web ->
      web.enqueue(MockResponse().setBody("first").setBodyDelay(2, TimeUnit.SECONDS))
      web.enqueue(MockResponse().setBody("late"))
      val trust = web.startHttps("linux.do")
      lateinit var view: WebViewTransport
      var protocol: Protocol? = null
      lateinit var firstSocket: java.net.Socket
      val cancelled = CountDownLatch(1)
      val base = verificationClient(route).newBuilder()
        // The selected ECH service stays pinned. This fixture substitutes its
        // own certificate and socket for the verified TLS connection.
        .dns(object : Dns {
          override fun lookup(hostname: String) = listOf(InetAddress.getByAddress(byteArrayOf(93, 90, 80, 2)))
        })
        .socketFactory(fixtureSockets(web, mutableListOf()))
        .sslSocketFactory(trust.sslSocketFactory(), trust.trustManager)
        .eventListener(object : EventListener() {
          override fun connectionAcquired(call: Call, connection: Connection) {
            protocol = connection.protocol()
            firstSocket = connection.socket()
            DohCallScope.recordTlsSocket(firstSocket)
          }
          override fun canceled(call: Call) {
            if (call.request().url.encodedPath == "/session/first") cancelled.countDown()
          }
          override fun callStart(call: Call) {
            if (call.request().url.encodedPath != "/session/csrf") return
            if (destroy) view.close() else {
              runtime.blockNetworkRequests()
              dns.close()
              runtime.setLocalProxyPort(null)
            }
          }
        }).build()
      val gateway = logoutGateway()
      view = WebViewTransport(route, base, gateway)
      try {
        val first = stagedDelete(gateway, "$forum/session/first", csrfRequest.requestHeaders)
        val resource = requireNotNull(view.intercept(first))
        assertEquals(200, resource.statusCode)
        assertEquals(Protocol.HTTP_2, protocol)
        resource.data.use {
          assertEquals(502, view.intercept(csrfRequest)!!.statusCode)
          assertEquals(1, web.requestCount)
          assertTrue(cancelled.await(2, TimeUnit.SECONDS))
          val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(2)
          while (!firstSocket.isClosed && System.nanoTime() < deadline) Thread.yield()
          assertTrue(firstSocket.isClosed)
          assertThrows(IOException::class.java) { it.readBytes() }
        }
      } finally {
        view.close()
        runtime.blockNetworkRequests()
        dns.close()
        base.connectionPool.evictAll()
      }
    }
  }
}
