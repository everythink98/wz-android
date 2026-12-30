@file:Suppress("INVISIBLE_REFERENCE", "INVISIBLE_MEMBER")

package com.wz.reader

import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.net.InetAddress
import java.net.Proxy
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.zip.GZIPOutputStream
import okhttp3.Call
import okhttp3.Dns
import okhttp3.EventListener
import okhttp3.Headers
import okhttp3.Interceptor
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.asResponseBody
import okhttp3.ResponseBody.Companion.toResponseBody
import okhttp3.internal.concurrent.TaskRunner
import okhttp3.internal.http2.ErrorCode
import okhttp3.internal.http2.Header
import okhttp3.internal.http2.Http2Connection
import okhttp3.internal.http2.Settings
import okhttp3.internal.http2.StreamResetException
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.SocketPolicy
import okio.Buffer
import okio.buffer
import org.junit.After
import org.junit.Assert.*
import org.junit.Test

class GatewayHttpTest : DohTestFixture() {
  private val policy = GatewayExchangePolicy { true }
  private val executor = Executors.newCachedThreadPool()
  private val cancelled = CountDownLatch(1)
  private val noCalls = Call.Factory { error("Unexpected request") }
  private val noUpgrade = { error("Unexpected raw socket") }

  @After fun close() {
    executor.shutdownNow()
  }

  private class Endpoint(input: String) : Socket() {
    private val incoming = ByteArrayInputStream(input.toByteArray())
    val bytes = ByteArrayOutputStream()
    override fun getInputStream() = incoming
    override fun getOutputStream() = bytes
  }

  // The test origin owns a private ephemeral certificate and a loopback-only
  // listener. Only the factory substitutes its port, after checking the URL.
  private fun withOrigin(
    http2: Boolean = false, gate: Interceptor? = null, test: (MockWebServer, Call.Factory) -> Unit
  ) {
    MockWebServer().use { server ->
      val certs = server.startHttps(host)
      val client = OkHttpClient.Builder()
        .sslSocketFactory(certs.sslSocketFactory(), certs.trustManager)
        .proxy(Proxy.NO_PROXY)
        .dns(object : Dns {
          override fun lookup(hostname: String): List<InetAddress> {
            check(hostname == host)
            return listOf(InetAddress.getLoopbackAddress())
          }
        })
        .apply { if (!http2) protocols(listOf(Protocol.HTTP_1_1)) }
        .eventListener(object : EventListener() {
          override fun canceled(call: Call) { cancelled.countDown() }
        })
        .retryOnConnectionFailure(false).followRedirects(false).followSslRedirects(false)
        .addInterceptor { chain ->
          val request = chain.request()
          check(request.url.isHttps && request.url.host == host && request.url.port == 443)
          check(request.body?.isOneShot() != false)
          val local = request.url.newBuilder().port(server.port).build()
          chain.proceed(request.newBuilder().url(local).build()).also {
            if (http2) check(it.protocol == Protocol.HTTP_2)
          }
        }
        .apply { if (gate != null) addInterceptor(gate) }
        .addInterceptor(SingleShotUploadInterceptor(alwaysOn = true))
        .addNetworkInterceptor(SingleShotUploadNetworkGuard()).build()
      try { test(server, client) } finally { client.connectionPool.evictAll() }
    }
  }

  private fun exchange(
    request: String, calls: Call.Factory = noCalls, current: GatewayExchangePolicy = policy,
    upgrade: () -> Socket = noUpgrade
  ): String {
    val browser = Endpoint(request)
    serveGatewayHttp1(host, browser, calls, executor, 5000, current, openWebSocket = upgrade)
    return browser.bytes.toString("ISO-8859-1")
  }

  @Test fun gatewayNeverForwardsAMarkedOrMisaddressedRequest() {
    for (fields in listOf("Host: evil.example", "Host: $host:444", "Host: $host\r\nHost: $host",
      "Host: $host\r\nX-WZ-Body: unknown", "Host: $host\r\nTransfer-Encoding: chunked",
      "Host: $host\r\nContent-Length: 4", "Host: $host\r\nConnection: Content-Length",
      "Host: $host\r\nExpect: 100-continue", "Host: $host\r\nProxy-Authorization: unsupported")) {
      assertTrue(exchange("POST / HTTP/1.1\r\n$fields\r\nContent-Length: 4\r\n\r\ntest").startsWith("HTTP/1.1 400"))
    }
    assertThrows(IOException::class.java) {
      exchange("GET / HTTP/1.1\r\nHost: $host\r\n\r\n", current = GatewayExchangePolicy { false })
    }
  }

  @Test fun droppedReplyHasOneReceiptAndAnUncacheableFailure() = withOrigin { server, calls ->
    server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST))
    val response = exchange("POST /save HTTP/1.1\r\nHost: $host\r\nContent-Length: 4\r\n\r\ntestPOST /again HTTP/1.1\r\n", calls)
    assertTrue(response.startsWith("HTTP/1.1 502"))
    assertTrue(response.contains("Cache-Control: no-store"))
    val sent = checkNotNull(server.takeRequest(5, TimeUnit.SECONDS))
    assertEquals("POST /save HTTP/1.1", sent.requestLine)
    assertEquals("test", sent.body.readUtf8())
    assertEquals(1, server.requestCount)
  }

  @Test fun rangeAndCookiesSurviveWithConnectionFieldsRemoved() = withOrigin { server, calls ->
    server.enqueue(MockResponse().setResponseCode(206).setBody("2345")
      .setHeader("Content-Range", "bytes 2-5/8").addHeader("Set-Cookie", "one=1").addHeader("Set-Cookie", "two=2")
      .addHeader("Connection", "X-Local").addHeader("X-Local", "private").addHeader("X-WZ-Body", "invalid"))
    val response = exchange("GET /media HTTP/1.1\r\nHost: $host\r\nRange: bytes=2-5\r\nConnection: x-private\r\nX-Private: x\r\n" +
      "X-WZ-Next-Get: hidden\r\nCookie: first=a\r\nCookie: second=b\r\n\r\n", calls)
    val sent = checkNotNull(server.takeRequest(5, TimeUnit.SECONDS))
    assertEquals("bytes=2-5", sent.getHeader("Range"))
    assertEquals("first=a; second=b", sent.getHeader("Cookie"))
    assertNull(sent.getHeader("X-Private"))
    assertNull(sent.getHeader("X-WZ-Next-Get"))
    assertTrue(response.contains("Content-Range: bytes 2-5/8"))
    assertTrue(response.contains("Set-Cookie: one=1\r\nSet-Cookie: two=2"))
    assertFalse(response.contains("X-Local", true))
    assertFalse(response.contains("X-WZ-", true))
    assertTrue(response.endsWith("\r\n\r\n2345"))
  }

  @Test fun decodedBodyIsFramedOnceWithoutStaleGzipOrLength() = withOrigin { server, calls ->
    val bytes = ByteArrayOutputStream()
    GZIPOutputStream(bytes).use { it.write("decoded".toByteArray()) }
    server.enqueue(MockResponse().setBody(Buffer().write(bytes.toByteArray())).setHeader("Content-Encoding", "gzip"))
    val response = exchange("GET /compressed HTTP/1.1\r\nHost: $host\r\nAccept-Encoding: gzip, br\r\n\r\n", calls)
    assertFalse(response.contains("Content-Encoding", true))
    assertFalse(response.contains("Content-Length", true))
    assertTrue(response.contains("Transfer-Encoding: chunked", true))
    assertTrue(response.endsWith("\r\n\r\n7\r\ndecoded\r\n0\r\n\r\n"))
  }

  @Test fun closingTheHttp1WindowCancelsAnOutstandingCall() {
    val started = CountDownLatch(1)
    val gate = Interceptor {
      started.countDown()
      cancelled.reached()
      throw IOException("cancelled by test window")
    }
    withOrigin(gate = gate) { server, calls ->
      ServerSocket(0, 1, InetAddress.getLoopbackAddress()).use { sockets ->
        val browser = Socket(sockets.inetAddress, sockets.localPort)
        val client = sockets.accept()
        val serving = background {
          client.use {
            try { serveGatewayHttp1(host, it, calls, executor, 5000, policy, openWebSocket = noUpgrade) }
            catch (_: IOException) { /* peer has disconnected */ }
          }
        }
        browser.use {
          it.getOutputStream().write("GET /wait HTTP/1.1\r\nHost: $host\r\n\r\n".toByteArray())
          started.reached()
        }
        cancelled.reached()
        serving.get(5, TimeUnit.SECONDS)
        assertEquals(0, server.requestCount)
      }
    }
  }

  @Test fun onlyConfirmedUpgradesSwitchToBidirectionalBytes() {
    ServerSocket(0, 2, InetAddress.getLoopbackAddress()).use { sockets ->
      val browser = Socket(sockets.inetAddress, sockets.localPort).apply { soTimeout = 5000 }
      val local = sockets.accept()
      val upstream = Socket(sockets.inetAddress, sockets.localPort)
      val origin = sockets.accept().apply { soTimeout = 5000 }
      val serving = background {
        local.use { serveGatewayHttp1(host, it, noCalls, executor, 5000, policy) { upstream } }
      }
      origin.use {
        browser.use {
          val upgrade = "Connection: Upgrade\r\nUpgrade: websocket\r\n"
          browser.getOutputStream().write(("GET /ws HTTP/1.1\r\nHost: $host\r\n${upgrade}Sec-WebSocket-Key: sample\r\n\r\nabc").toByteArray())
          assertTrue(readHeaderBlock(origin.getInputStream()).startsWith("GET /ws HTTP/1.1"))
          origin.getOutputStream().write(("HTTP/1.1 101 Switching Protocols\r\n${upgrade}\r\nxyz").toByteArray())
          assertTrue(readHeaderBlock(browser.getInputStream()).startsWith("HTTP/1.1 101"))
          assertEquals("abc", String(origin.getInputStream().readNBytes(3)))
          assertEquals("xyz", String(browser.getInputStream().readNBytes(3)))
        }
      }
      serving.get(5, TimeUnit.SECONDS)
    }
  }

  @Test fun websocketIsTheOnlyExchangeThatUsesARawSocket() {
    val upstream = Endpoint("HTTP/1.1 403 Forbidden\r\nContent-Length: 4\r\nSet-Cookie: a=1\r\n\r\ndeny")
    val request = "GET /ws HTTP/1.1\r\nHost: $host\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n"
    assertTrue(exchange("$request\r\n").startsWith("HTTP/1.1 400"))
    val reply = exchange("${request}Sec-WebSocket-Key: sample\r\nX-WZ-Next-Get: hidden\r\n\r\n") { upstream }
    assertTrue(reply.startsWith("HTTP/1.1 403"))
    assertTrue(reply.endsWith("\r\n\r\ndeny"))
    assertTrue(reply.contains("Set-Cookie: a=1"))
    assertTrue(upstream.bytes.toString().contains("Upgrade: websocket"))
    assertFalse(upstream.bytes.toString().contains("X-WZ-"))
  }

  @Test fun rejectsWrongHttp2AuthorityAndProtectedMarkers() {
    fun fields(authority: String, path: String = "/") = Headers.Builder()
      .addLenient(":scheme", "https").addLenient(":method", "POST")
      .addLenient(":authority", authority).addLenient(":path", path)
    assertTrue(GatewayHttpPolicy.accepts(host, fields(host).build()))
    assertFalse(GatewayHttpPolicy.accepts(host, fields("other.example").build()))
    assertFalse(GatewayHttpPolicy.accepts(host, fields(host).addLenient(":authority", host).build()))
    assertFalse(GatewayHttpPolicy.accepts(host, fields(host).add("x-wz-body", "test").build()))
    assertFalse(GatewayHttpPolicy.accepts(host, fields(host, "/?__wz_form=test").build()))
    assertFalse(GatewayHttpPolicy.accepts(host, fields(host, "/?%5F%5Fwz_form=test").build()))
    assertFalse(GatewayHttpPolicy.accepts(host, fields(host).add("Connection", "close").build()))
  }

  private fun Http2Connection.request(
    path: String, method: String = "GET", more: List<Header> = emptyList(), upload: Boolean = false
  ) = newStream(listOf(
    Header(":method", method), Header(":scheme", "https"), Header(":authority", host), Header(":path", path)
  ) + more, upload).apply { readTimeout().timeout(5, TimeUnit.SECONDS) }

  private fun withGateway(calls: Call.Factory, exchange: (Http2Connection) -> Unit) {
    ServerSocket(0, 1, InetAddress.getLoopbackAddress()).use { sockets ->
      val browser = Http2Connection.Builder(true, TaskRunner.INSTANCE)
        .socket(Socket(sockets.inetAddress, sockets.localPort)).build()
      val client = sockets.accept()
      val serving = background { client.use { GatewayHttp2.serve(host, it, calls, policy, null) } }
      browser.use {
        browser.start()
        exchange(browser)
      }
      serving.get(5, TimeUnit.SECONDS)
    }
  }

  @Test fun aChangedDnsAnswerAppliesToNewRequestsWhileTheOldHttp2ResponseCompletes() {
    val encrypted = AtomicBoolean()
    val dns = resolver(age = "2") { answerFor(it, ech = encrypted.get()) }
    val route = NetworkProxyRuntime.encryptedTransport(dns)
    val owner = RouteConnections.Probe(route.dns) { policy.isRouteActive }
    val sends = ConcurrentLinkedQueue<Triple<String, Boolean, String>>()
    val complete = CountDownLatch(1)
    val sender = GatewaySender { request, plan, _ ->
      val upload = Buffer()
      request.body?.writeTo(upload)
      sends.add(Triple(request.url.encodedPath, plan.encrypted, upload.readUtf8()))
      val body = if (request.url.encodedPath == "/first") {
        object : okio.ForwardingSource(Buffer().writeUtf8("complete")) {
          override fun read(sink: Buffer, byteCount: Long): Long {
            complete.reached()
            return super.read(sink, byteCount)
          }
        }.buffer().asResponseBody()
      } else "current".toResponseBody()
      Response.Builder().request(request).protocol(Protocol.HTTP_2).code(200).message("OK").body(body).build()
    }
    val calls = browserClient(route.dns, sender, owner) { policy.isRouteActive }
    try {
      withGateway(calls) { browser ->
        val first = browser.request("/first")
        assertEquals("200", first.takeHeaders()[":status"])
        encrypted.set(true)
        val read = browser.request("/next")
        assertEquals("200", read.takeHeaders()[":status"])
        assertEquals("current", read.source.buffer().readUtf8())
        val write = browser.request("/post", "POST", listOf(Header("content-length", "4")), upload = true)
        write.sink.buffer().use { it.writeUtf8("once") }
        assertEquals("200", write.takeHeaders()[":status"])
        assertEquals("current", write.source.buffer().readUtf8())
        val result = exchange("POST /save HTTP/1.1\r\nHost: $host\r\nContent-Length: 4\r\n\r\ntest", calls)
        assertTrue(result.startsWith("HTTP/1.1 200"))
        complete.countDown()
        assertEquals("complete", first.source.buffer().readUtf8())
      }
      assertEquals(listOf(
        Triple("/first", false, ""), Triple("/next", true, ""),
        Triple("/post", true, "once"), Triple("/save", true, "test")
      ), sends.toList())
    } finally {
      complete.countDown()
      dns.close()
    }
  }

  @Test fun http2UploadAndRedirectReachTheCorrectWindowOnlyOnce() = withOrigin(http2 = true) { server, calls ->
    server.enqueue(MockResponse().setResponseCode(307).setHeader("Location", "/continue")
      .addHeader("Set-Cookie", "first=1").addHeader("Set-Cookie", "second=2"))
    val bytes = ByteArray(256 * 1024) { (it % 251).toByte() }
    withGateway(calls) { browser ->
      val write = browser.request("/post?q=%2B", "POST", listOf(
        Header("content-type", "application/octet-stream"), Header("content-length", bytes.size.toString()),
        Header("cookie", "a=1"), Header("cookie", "b=2"), Header("x-wz-next-get", "hidden")
      ), upload = true)
      write.sink.buffer().use { it.write(bytes) }
      val headers = write.takeHeaders()
      assertEquals("307", headers[":status"])
      assertEquals("/continue", headers["location"])
      assertEquals(listOf("first=1", "second=2"), headers.values("set-cookie"))
      assertNull(headers["connection"])
      assertNull(headers["transfer-encoding"])
      val sent = checkNotNull(server.takeRequest(5, TimeUnit.SECONDS))
      assertEquals("/post?q=%2B", sent.path)
      assertEquals("a=1; b=2", sent.getHeader("cookie"))
      assertNull(sent.getHeader("x-wz-next-get"))
      assertArrayEquals(bytes, sent.body.readByteArray())
      assertEquals(1, server.requestCount)
    }
  }

  @Test fun anIncompleteBodyResetsOnlyItsStreamAfterHeaders() = withOrigin { server, calls ->
    server.enqueue(MockResponse().setBody("abc".repeat(32768)).setSocketPolicy(SocketPolicy.DISCONNECT_DURING_RESPONSE_BODY))
    server.enqueue(MockResponse().setResponseCode(204))
    withGateway(calls) { browser ->
      val first = browser.request("/cut")
      assertEquals("200", first.takeHeaders()[":status"])
      val failure = assertThrows(StreamResetException::class.java) { first.source.buffer().readByteArray() }
      assertEquals(ErrorCode.CANCEL, failure.errorCode)
      assertEquals("204", browser.request("/later").takeHeaders()[":status"])
      assertEquals(2, server.requestCount)
    }
  }

  @Test fun aRetryAfterZeroDoesNotCauseAnotherWriteOnEitherBrowserProtocol() = withOrigin { server, calls ->
    repeat(2) { server.enqueue(MockResponse().setResponseCode(503).setHeader("Retry-After", "0")) }
    val response = exchange("POST /one HTTP/1.1\r\nHost: $host\r\nContent-Length: 1\r\n\r\n1", calls)
    assertTrue(response.startsWith("HTTP/1.1 503"))
    assertTrue(response.contains("Retry-After: 0"))
    withGateway(calls) { browser ->
      val stream = browser.request("/two", "POST", upload = true)
      stream.sink.buffer().use { it.writeUtf8("2") }
      val result = stream.takeHeaders()
      assertEquals("503", result[":status"])
      assertEquals("0", result["retry-after"])
    }
    assertEquals(2, server.requestCount)
    for (body in listOf("1", "2")) assertEquals(body, server.takeRequest().body.readUtf8())
  }

  // The shared factory owns its route's admission limit. Hold dispatch before
  // the connection is acquired and observe cancellation on the actual Call.
  @Test fun aCancelledWriteNeverLeavesTheFactoryQueue() {
    val waiting = CountDownLatch(1)
    val gate = Interceptor { chain ->
      if (chain.request().url.encodedPath == "/cancel") {
        waiting.countDown()
        cancelled.reached()
      }
      chain.proceed(chain.request())
    }
    withOrigin(http2 = true, gate = gate) { server, calls ->
      server.enqueue(MockResponse().setResponseCode(204))
      withGateway(calls) { browser ->
        val write = browser.request("/cancel", "POST")
        waiting.reached()
        assertEquals(0, server.requestCount)
        write.close(ErrorCode.CANCEL, null)
        cancelled.reached()
        assertEquals("204", browser.request("/next").takeHeaders()[":status"])
        assertEquals("/next", server.takeRequest().path)
        assertEquals(1, server.requestCount)
      }
    }
  }

  @Test fun loweringTheOriginLimitKeepsTheStreamingResponseAndConcurrentWritesIntact() =
    withOrigin(http2 = true) { server, calls ->
      server.enqueue(MockResponse().withSettings(Settings().apply { set(Settings.MAX_CONCURRENT_STREAMS, 1) })
        .setBody("complete").setBodyDelay(500, TimeUnit.MILLISECONDS))
      server.enqueue(MockResponse().setResponseCode(204))
      withGateway(calls) { browser ->
        val first = browser.request("/first")
        assertEquals("200", first.takeHeaders()[":status"])
        val second = browser.request("/second", "POST")
        assertEquals("204", second.takeHeaders()[":status"])
        assertEquals("complete", first.source.buffer().readUtf8())
        assertEquals(2, server.requestCount)
        assertEquals("/first", server.takeRequest().path)
        assertEquals("/second", server.takeRequest().path)
      }
    }

  @Test fun browserCancelAfterHeadersAndOriginResetDoNotReplayOrBlockOtherStreams() =
    withOrigin(http2 = true) { server, calls ->
      server.enqueue(MockResponse().setBody("in flight").setBodyDelay(900, TimeUnit.MILLISECONDS))
      server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST))
      server.enqueue(MockResponse().setResponseCode(204))
      withGateway(calls) { browser ->
        val first = browser.request("/stalled")
        assertEquals("200", first.takeHeaders()[":status"])
        first.close(ErrorCode.CANCEL, null)
        cancelled.reached()
        val failed = browser.request("/write", "POST").takeHeaders()
        assertEquals("502", failed[":status"])
        assertEquals("no-store", failed["cache-control"])
        assertEquals("204", browser.request("/last").takeHeaders()[":status"])
        assertEquals(3, server.requestCount)
        for (path in listOf("/stalled", "/write", "/last")) assertEquals(path, server.takeRequest().path)
      }
    }

  @Test fun goAwayDuringDispatchCannotReplayOrRefuseAWritingStreamForRetry() {
    val waiting = CountDownLatch(2)
    val attempts = ConcurrentLinkedQueue<String>()
    val gate = Interceptor {
      val request = it.request()
      attempts.add("${request.method} ${request.url.encodedPath}")
      waiting.countDown()
      waiting.reached()
      throw okhttp3.internal.http2.ConnectionShutdownException()
    }
    withOrigin(http2 = true, gate = gate) { server, calls ->
      withGateway(calls) { browser ->
        val read = browser.request("/read")
        val write = browser.request("/write", "POST")
        // Neither call proves how far it got. Only a read known to be unsent
        // before execute() can be refused for a fresh browser connection.
        assertEquals("502", read.takeHeaders()[":status"])
        assertEquals("502", write.takeHeaders()[":status"])
        assertEquals(listOf("GET /read", "POST /write"), attempts.sorted())
        assertEquals(0, server.requestCount)
      }
    }
  }
}
