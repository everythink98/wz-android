package com.wz.reader

import java.io.BufferedReader
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.InetSocketAddress
import java.net.InetAddress
import java.net.ProtocolException
import java.net.Proxy
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketException
import java.net.SocketTimeoutException
import java.nio.file.Files
import java.util.concurrent.CountDownLatch
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference
import com.bumptech.glide.Priority
import com.bumptech.glide.load.Options
import com.bumptech.glide.load.data.DataFetcher
import com.bumptech.glide.load.model.GlideUrl
import com.bumptech.glide.load.model.Headers
import expo.modules.image.okhttp.GlideUrlWrapper
import expo.modules.image.okhttp.GlideUrlWithCustomCacheKey
import expo.modules.video.ReadNetworkVideoClientRegistry
import okhttp3.Cache
import okhttp3.Call
import okhttp3.Callback
import okhttp3.Cookie
import okhttp3.Interceptor
import okhttp3.JavaNetCookieJar
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.MultipartBody
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.Response
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.Buffer
import okio.ByteString.Companion.decodeHex
import okio.BufferedSink
import okio.ForwardingSink
import okio.ForwardingSource
import okio.Timeout
import okio.buffer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class NetworkProxyRuntimeTest {
  @Test
  fun defaultWebViewIdentityRetriesFailuresAndCachesOnlySuccess() {
    val reader = DefaultWebViewUserAgentReader()
    val reads = AtomicInteger()
    val failure = AssertionError("provider unavailable")
    assertSame(failure, assertThrows(IllegalStateException::class.java) {
      reader.read(true, { throw AssertionError("must not dispatch") }) { reads.incrementAndGet(); throw failure }
    }.cause)
    assertThrows(IllegalStateException::class.java) {
      reader.read(true, { throw AssertionError("must not dispatch") }) { reads.incrementAndGet(); "   " }
    }
    assertEquals("provider identity", reader.read(true, { throw AssertionError("must not dispatch") }) {
      reads.incrementAndGet(); "  provider   identity  "
    })
    assertEquals("provider identity", reader.read(false, { throw AssertionError("cached identity must not dispatch") }) {
      throw AssertionError("cached identity must not read")
    })
    assertEquals(3, reads.get())
  }

  @Test
  fun concurrentDefaultWebViewIdentityRequestsShareOneMainThreadRead() {
    val reader = DefaultWebViewUserAgentReader()
    val mainThread = Thread.currentThread()
    val queued = java.util.concurrent.LinkedBlockingQueue<Runnable>()
    val reads = AtomicInteger()
    val executor = Executors.newFixedThreadPool(2)
    try {
      val results = (1..2).map {
        executor.submit<String> {
          reader.read(false, { action -> queued.add(action); true }) {
            assertSame(mainThread, Thread.currentThread())
            reads.incrementAndGet()
            "provider identity"
          }
        }
      }
      val first = queued.poll(2, TimeUnit.SECONDS)!!
      val second = queued.poll(2, TimeUnit.SECONDS)!!
      first.run()
      second.run()
      results.forEach { assertEquals("provider identity", it.get(2, TimeUnit.SECONDS)) }
      assertEquals(1, reads.get())
    } finally {
      executor.shutdownNow()
    }
  }

  @Test
  fun defaultMediaIdentityFailureStopsBeforeCookiesOrTransport() {
    val providerFailure = IllegalStateException("provider unavailable")
    val cookieReads = AtomicInteger()
    val handler = ReadOnlyWebViewCookieHandler { cookieReads.incrementAndGet(); "session=live" }
    val client = OkHttpClient.Builder()
      .cookieJar(JavaNetCookieJar(handler))
      .addInterceptor(ForumMediaRequestInterceptor(defaultUserAgent = { throw providerFailure }))
      .addInterceptor(Interceptor { throw AssertionError("failed provider must not reach transport") })
      .build()
    assertSame(providerFailure, assertThrows(IOException::class.java) {
      client.newCall(Request.Builder().url("https://www.nodeseek.com/media.png")
        .header(FORUM_MEDIA_SOURCE_HEADER, "nodeseek").build()).execute().close()
    }.cause)
    assertEquals(0, cookieReads.get())
  }

  @Test
  fun defaultWebViewUserAgentWaitsForMainThreadRead() {
    val mainThread = Thread.currentThread()
    val entered = CountDownLatch(1)
    val queued = AtomicReference<Runnable?>()
    val executor = Executors.newSingleThreadExecutor()
    try {
      val result = executor.submit<String> {
        readDefaultWebViewUserAgentOnMainThread(
          isMainThread = false,
          postToMainThread = { action -> queued.set(action); entered.countDown(); true },
          readUserAgent = {
            entered.countDown()
            assertSame(mainThread, Thread.currentThread())
            "provider-user-agent"
          }
        )
      }
      assertTrue(entered.await(2, TimeUnit.SECONDS))
      assertNotNull(queued.get())
      assertFalse(result.isDone)
      queued.get()!!.run()
      assertEquals("provider-user-agent", result.get(2, TimeUnit.SECONDS))
    } finally {
      queued.get()?.run()
      executor.shutdownNow()
    }
  }

  @Test
  fun defaultWebViewUserAgentReadsInlineOnMainThread() {
    val mainThread = Thread.currentThread()
    assertEquals("provider-user-agent", readDefaultWebViewUserAgentOnMainThread(
      isMainThread = true,
      postToMainThread = { throw AssertionError("Main thread must not post and wait on itself") },
      readUserAgent = { assertSame(mainThread, Thread.currentThread()); "provider-user-agent" }
    ))
  }

  @Test
  fun defaultWebViewUserAgentPropagatesReadFailure() {
    val failure = IllegalStateException("Provider unavailable")
    assertSame(failure, assertThrows(IllegalStateException::class.java) {
      readDefaultWebViewUserAgentOnMainThread(
        isMainThread = false,
        postToMainThread = { action -> action.run(); true },
        readUserAgent = { throw failure }
      )
    })
  }

  @Test
  fun defaultWebViewUserAgentRejectsFailedMainThreadDispatch() {
    val reads = AtomicInteger()
    assertThrows(IllegalStateException::class.java) {
      readDefaultWebViewUserAgentOnMainThread(
        isMainThread = false,
        postToMainThread = { false },
        readUserAgent = { reads.incrementAndGet(); "must-not-read" }
      )
    }
    assertEquals(0, reads.get())
  }

  @Test
  fun defaultWebViewUserAgentTimeoutCancelsQueuedRead() {
    val queued = AtomicReference<Runnable?>()
    val reads = AtomicInteger()
    assertThrows(TimeoutException::class.java) {
      readDefaultWebViewUserAgentOnMainThread(
        isMainThread = false,
        postToMainThread = { action -> queued.set(action); true },
        timeoutMs = 1,
        readUserAgent = { reads.incrementAndGet(); "must-not-read" }
      )
    }
    assertNotNull(queued.get())
    queued.get()!!.run()
    assertEquals(0, reads.get())
  }

  @Test
  fun defaultWebViewUserAgentInterruptionPreservesFlagAndCancelsQueuedRead() {
    val entered = CountDownLatch(1)
    val finished = CountDownLatch(1)
    val queued = AtomicReference<Runnable?>()
    val failure = AtomicReference<Throwable?>()
    val interrupted = AtomicBoolean()
    val reads = AtomicInteger()
    val caller = Thread {
      try {
        readDefaultWebViewUserAgentOnMainThread(
          isMainThread = false,
          postToMainThread = { action -> queued.set(action); entered.countDown(); true },
          readUserAgent = { entered.countDown(); reads.incrementAndGet(); "must-not-read" }
        )
      } catch (error: Throwable) {
        failure.set(error)
        interrupted.set(Thread.currentThread().isInterrupted)
      } finally {
        finished.countDown()
      }
    }
    try {
      caller.start()
      assertTrue(entered.await(2, TimeUnit.SECONDS))
      assertNotNull(queued.get())
      caller.interrupt()
      assertTrue(finished.await(2, TimeUnit.SECONDS))
      assertTrue(failure.get() is InterruptedException)
      assertTrue(interrupted.get())
      queued.get()!!.run()
      assertEquals(0, reads.get())
    } finally {
      caller.interrupt()
      caller.join(2_000)
    }
  }

  private fun loopbackDns() = object : okhttp3.Dns {
    override fun lookup(hostname: String) = listOf(InetAddress.getByName("127.0.0.1"))
  }

  @Test
  fun publicReadRetriesUseLatestClearanceWithoutAccountCookies() {
    for (source in listOf("linuxdo", "nodeseek")) {
      openLoopbackServer(backlog = 50).use { server ->
        val executor = Executors.newSingleThreadExecutor()
        val requests = executor.submit<List<Map<String, String>>> {
          (0..3).map {
            server.accept().use { socket ->
              val headers = socket.readHttpRequestHeaders()
              val status = if (headers["cookie"] == "cf_clearance=fresh") "200 OK" else "403 Forbidden"
              socket.writeEmptyHttpResponse(status)
              headers
            }
          }
        }
        var stored = "session=account; _t=account"
        val client = OkHttpClient.Builder()
          .cookieJar(okhttp3.CookieJar.NO_COOKIES)
          .addInterceptor(ForumReadRequestInterceptor())
          .addNetworkInterceptor(ForumReadClearanceInterceptor({ source }, { stored }))
          .build()
        val request = Request.Builder().url("http://127.0.0.1:${server.localPort}/t/42.json")
          .header(FORUM_READ_SOURCE_HEADER, source)
          .header(FORUM_READ_CANCEL_CLASS_HEADER, "content")
          .header("X-WZ-Forum-Read-Cookie-Policy", "clearance-only")
          .header("Cookie", "session=caller-must-not-bypass")
          .build()
        try {
          client.newCall(request).execute().use { assertEquals(403, it.code) }
          stored += "; cf_clearance=fresh"
          client.newCall(request).execute().use { assertEquals(200, it.code) }
          stored = "cf_clearance=rejected; session=account"
          client.newCall(request).execute().use { assertEquals(403, it.code) }
          stored = "cf_clearance=; cf_clearance=first; _t=account; cf_clearance=second"
          client.newCall(request).execute().use { assertEquals(403, it.code) }
          val sent = requests.get(5, TimeUnit.SECONDS)
          assertEquals(
            listOf(null, "cf_clearance=fresh", "cf_clearance=rejected", "cf_clearance=first; cf_clearance=second"),
            sent.map { it["cookie"] }
          )
          assertTrue(sent.all { headers -> headers.keys.none { it.startsWith("x-wz-") } })
        } finally {
          server.close()
          executor.shutdownNow()
          client.connectionPool.evictAll()
        }
      }
    }
  }

  @Test
  fun clearanceReadsDropCookiesAcrossRedirectsAndNeverRestoreThemOnReturn() {
    openLoopbackServer(backlog = 50).use { server ->
      val executor = Executors.newSingleThreadExecutor()
      val recorded = executor.submit<List<String?>> {
        (0..2).map { index ->
          server.accept().use { socket ->
            val cookie = socket.readHttpRequestCookie()
            when (index) {
              0 -> socket.writeEmptyHttpResponse("302 Found", "Location: http://external.test:${server.localPort}/away\r\n")
              1 -> socket.writeEmptyHttpResponse("302 Found", "Location: http://same.test:${server.localPort}/return\r\n")
              else -> socket.writeEmptyHttpResponse("200 OK")
            }
            cookie
          }
        }
      }
      val reads = mutableListOf<String>()
      val client = OkHttpClient.Builder()
        .dns(loopbackDns())
        .cookieJar(JavaNetCookieJar(ReadOnlyWebViewCookieHandler(sourceForUri = { "nodeseek" }) {
          "session=account; cf_clearance=stale"
        }))
        .addInterceptor(ForumReadRequestInterceptor())
        .addNetworkInterceptor(ForumReadClearanceInterceptor(
          { if (it.host == "same.test") "nodeseek" else null },
          { url -> reads.add(url); "session=account; cf_clearance=fresh" }
        ))
        .build()
      try {
        client.newCall(Request.Builder().url("http://same.test:${server.localPort}/start")
          .header(FORUM_READ_SOURCE_HEADER, "nodeseek")
          .header(FORUM_READ_CANCEL_CLASS_HEADER, "content")
          .header(FORUM_READ_COOKIE_POLICY_HEADER, "clearance-only").build()).execute().close()
        assertEquals(listOf("cf_clearance=fresh", null, null), recorded.get(5, TimeUnit.SECONDS))
        assertEquals(1, reads.size)
      } finally {
        server.close()
        executor.shutdownNow()
        client.connectionPool.evictAll()
      }
    }
  }

  @Test
  fun managedReadAndMediaAcceptArrayStylePathSegments() {
    val request = Request.Builder().url("https://linux.do/charts/data[1].png").build()
    for (media in listOf(false, true)) {
      val client = OkHttpClient.Builder()
      val builder = request.newBuilder()
      if (media) {
        client.addInterceptor(ForumMediaRequestInterceptor(defaultUserAgent = { "fixture" }))
        builder.header(FORUM_MEDIA_SOURCE_HEADER, "linuxdo")
      } else {
        client.addInterceptor(ForumReadRequestInterceptor())
        client.addInterceptor(ForumReadClearanceInterceptor(cookieReader = { null }))
        builder.header(FORUM_READ_SOURCE_HEADER, "linuxdo").header(FORUM_READ_COOKIE_POLICY_HEADER, "clearance-only")
      }
      client.addInterceptor { chain ->
        assertEquals(request.url, chain.request().url)
        responseFor(chain.request())
      }.build().newCall(builder.build()).execute().use { assertEquals(200, it.code) }
    }
  }

  @Test
  fun clearancePolicyRejectsUnsupportedSourcesOriginsAndMethodsWithoutReadingCookies() {
    val cases = listOf(
      Triple("linuxdo", "https://nodeseek.com/t/1", "GET"),
      Triple("linuxdo", "http://linux.do/t/1", "GET"),
      Triple("linuxdo", "https://evillinux.do/t/1", "GET"),
      Triple("v2ex", "https://www.v2ex.com/t/1", "GET"),
      Triple("yaohuo", "https://yaohuo.me/t/1", "GET"),
      Triple("linuxdo", "https://linux.do/t/1", "POST")
    )
    for ((source, url, method) in cases) {
      var sent: Request? = null
      val client = OkHttpClient.Builder()
        .addInterceptor(ForumReadRequestInterceptor())
        .addInterceptor(ForumReadClearanceInterceptor(cookieReader = { error("Must not read account cookies") }))
        .addInterceptor { chain ->
          sent = chain.request()
          Response.Builder().request(chain.request()).protocol(Protocol.HTTP_1_1).code(200).message("OK")
            .body("".toResponseBody()).build()
        }.build()
      client.newCall(Request.Builder().url(url)
        .method(method, if (method == "POST") "".toRequestBody() else null)
        .header(FORUM_READ_SOURCE_HEADER, source)
        .header(FORUM_READ_COOKIE_POLICY_HEADER, "clearance-only")
        .header("Cookie", "session=caller").build()).execute().close()
      assertNull(sent!!.header("Cookie"))
      assertNull(sent!!.header(FORUM_READ_COOKIE_POLICY_HEADER))
    }
  }

  @Test
  fun deniedClearanceReadsStillResolveSourcesAndPropagateResolverFailures() {
    var resolvedSource: String? = "nodeseek"
    var resolverFailure: IOException? = null
    var resolutions = 0
    var cookieReads = 0
    val sent = mutableListOf<Request>()
    val client = OkHttpClient.Builder()
      .addInterceptor(ForumReadRequestInterceptor())
      .addInterceptor(ForumReadClearanceInterceptor(
        {
          resolutions++
          resolverFailure?.let { throw it }
          resolvedSource
        },
        { cookieReads++; "session=account; cf_clearance=fixture" }
      ))
      .addInterceptor { chain -> sent.add(chain.request()); responseFor(chain.request()) }
      .build()
    client.newCall(Request.Builder().url("https://same.test/t/1")
      .header(FORUM_READ_SOURCE_HEADER, "nodeseek")
      .header(FORUM_READ_COOKIE_POLICY_HEADER, "clearance-only")
      .header("Cookie", "session=caller").build()).execute().close()
    val bound = sent.single()
    assertNull(bound.header(FORUM_READ_SOURCE_HEADER))
    assertNull(bound.header(FORUM_READ_COOKIE_POLICY_HEADER))

    resolvedSource = null
    client.newCall(bound).execute().close()
    resolvedSource = "nodeseek"
    client.newCall(bound).execute().close()
    val failure = IOException("source resolution failed")
    resolverFailure = failure
    assertSame(failure, assertThrows(IOException::class.java) { client.newCall(bound).execute().close() })
    assertEquals(3, sent.size)
    resolverFailure = null
    client.newCall(bound).execute().close()

    assertEquals(listOf("cf_clearance=fixture", null, null, null), sent.map { it.header("Cookie") })
    assertEquals(5, resolutions)
    assertEquals(1, cookieReads)
  }

  @Test
  fun staleHttp2ImagesRecoverOnNewConnectionAfterCancelAndReopen() =
    Http2ImageFaultFixture().use { it.assertRecoveryAfterReopen() }

  @Test
  fun blockedHttp2WriterCannotTrapCancellationOrConnectionRecovery() =
    Http2ImageFaultFixture(blockWrites = true).use { it.assertRecoveryAfterReopen() }

  @Test
  fun blockedTlsHttp2WriterClosesRawSocketBeforeTlsShutdown() =
    Http2ImageFaultFixture(blockWrites = true, tls = true).use { it.assertRecoveryAfterReopen() }

  @Test
  fun explicitHttp2DisconnectRecoversWithoutWaitingForHealthTimer() =
    Http2ImageFaultFixture().use { it.assertExplicitDisconnect() }

  @Test
  fun healthyHttp2SlowHeadersAndContinuousBodyKeepTheirConnection() =
    Http2ImageFaultFixture().use { it.assertHealthySlowResponses() }

  @Test
  fun unavailableHttp2NetworkEndsWithoutUnboundedTransportRetries() =
    Http2ImageFaultFixture().use { it.assertOfflineTerminates() }

  @Test
  fun anUnownedImageMayRecoverWhileAnotherSourceIsRetiring() =
    Http2ImageFaultFixture().use { it.assertImageFinishesAfterRecovery(false) }

  @Test fun explicitlySavingAnImageContinuesThroughSameSiteReadRecovery() =
    Http2ImageFaultFixture().use { it.assertImageFinishesAfterRecovery(true) }

  @Test fun aWaitingProxyChangeDoesNotBlockCookieReadsOrReorderOtherChanges() {
    val workers = NetworkProxyWorkers()
    val release = CountDownLatch(1)
    val started = CountDownLatch(1)
    try {
      val first = workers.proxyChanges.submit { started.countDown(); release.await(5, TimeUnit.SECONDS) }
      assertTrue(started.await(2, TimeUnit.SECONDS))
      val second = workers.proxyChanges.submit { }
      assertEquals("ready", workers.readsAndCookies.submit<String> { "ready" }.get(2, TimeUnit.SECONDS))
      assertFalse(second.isDone)
      release.countDown()
      first.get(2, TimeUnit.SECONDS)
      second.get(2, TimeUnit.SECONDS)
    } finally {
      release.countDown()
      workers.shutdownNow()
    }
  }

  @Test fun aSingleAppliedWebViewCallbackCanPublishOnlyItsOwnGeneration() {
    val registry = OwnedProxyServerRegistry()
    registry.register(1)
    registry.begin(1) {}
    val original = registry.generation()
    registry.markWebViewUnconfirmed()
    assertFalse(registry.commitAppliedWebView(1, null, null, original) { error("stale callback") })
    var writes = 0
    repeat(2) {
      registry.apply(1, null) {
        registry.begin(1) {}
        val generation = registry.generation()
        writes++
        assertTrue(registry.commitAppliedWebView(1, null, null, generation) {})
        null
      }
    }
    assertEquals(1, writes)
  }

  private class ControllableGlideCall(private val request: Request) : Call {
    private var callback: Callback? = null
    private val canceled = AtomicBoolean(false)
    private val executed = AtomicBoolean(false)

    override fun request(): Request = request

    override fun execute(): Response = throw UnsupportedOperationException("Only async execution is supported")

    override fun enqueue(responseCallback: Callback) {
      check(executed.compareAndSet(false, true))
      callback = responseCallback
    }

    override fun cancel() {
      canceled.set(true)
    }

    override fun isExecuted(): Boolean = executed.get()

    override fun isCanceled(): Boolean = canceled.get()

    override fun timeout(): Timeout = Timeout.NONE

    override fun clone(): Call = ControllableGlideCall(request)

    fun respond(code: Int, body: okhttp3.ResponseBody) {
      requireNotNull(callback).onResponse(
        this,
        Response.Builder()
          .request(request)
          .protocol(Protocol.HTTP_1_1)
          .code(code)
          .message(if (code in 200..299) "OK" else "Failure")
          .body(body)
          .build()
      )
    }

    fun fail(error: IOException) {
      requireNotNull(callback).onFailure(this, error)
    }
  }

  private class ControllableGlideCallFactory : Call.Factory {
    lateinit var latest: ControllableGlideCall

    override fun newCall(request: Request): Call = ControllableGlideCall(request).also { latest = it }
  }

  private class CloseCountingResponseBody(private val contents: String) : okhttp3.ResponseBody() {
    val closeCount = AtomicInteger()
    private val trackedSource = object : ForwardingSource(Buffer().writeUtf8(contents)) {
      override fun close() {
        closeCount.incrementAndGet()
        super.close()
      }
    }.buffer()

    override fun contentType() = null

    override fun contentLength(): Long = contents.toByteArray().size.toLong()

    override fun source() = trackedSource
  }

  private class ThrowingAcquisitionResponseBody(
    private val contents: String,
    private val failurePoint: String
  ) : okhttp3.ResponseBody() {
    val closeCount = AtomicInteger()
    private val trackedSource = Buffer().writeUtf8(contents)

    override fun contentType() = null

    override fun contentLength(): Long {
      if (failurePoint == "contentLength") throw IOException("content length failed")
      return contents.toByteArray().size.toLong()
    }

    override fun source() = if (failurePoint == "byteStream") {
      throw IOException("byte stream failed")
    } else {
      trackedSource
    }

    override fun close() {
      closeCount.incrementAndGet()
      trackedSource.close()
    }
  }

  private class RecordingGlideCallback(
    private val failureObserved: (() -> Unit)? = null
  ) : DataFetcher.DataCallback<InputStream> {
    val readyCount = AtomicInteger()
    val failureCount = AtomicInteger()
    var data: InputStream? = null

    override fun onDataReady(data: InputStream?) {
      this.data = data
      readyCount.incrementAndGet()
    }

    override fun onLoadFailed(error: Exception) {
      failureObserved?.invoke()
      failureCount.incrementAndGet()
    }
  }

  private fun testGlideUrl(): GlideUrl = object : GlideUrl(
    "https://images.example.test/a.webp",
    object : Headers { override fun getHeaders() = emptyMap<String, String>() }
  ) {
    override fun toStringUrl() = "https://images.example.test/a.webp"
  }

  private fun closeSafeGlideFetcher(factory: Call.Factory): DataFetcher<InputStream> = requireNotNull(
    CloseSafeGlideUrlLoader(factory).buildLoadData(testGlideUrl(), 100, 100, Options())
  ).fetcher

  private class BlockingWriteSocket(private val writesStarted: CountDownLatch) : Socket() {
    private val closedState = AtomicBoolean(false)
    private val closed = CountDownLatch(1)
    private val emittedInput = AtomicBoolean(false)
    private val input = object : InputStream() {
      override fun read(): Int {
        if (emittedInput.compareAndSet(false, true)) return 1
        closed.await()
        throw SocketException("socket closed")
      }

      override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
        if (length == 0) return 0
        val value = read()
        buffer[offset] = value.toByte()
        return 1
      }
    }
    private val output = object : OutputStream() {
      override fun write(value: Int) {
        writesStarted.countDown()
        closed.await()
        throw SocketException("socket closed")
      }

      override fun write(buffer: ByteArray, offset: Int, length: Int) {
        if (length == 0) return
        write(buffer[offset].toInt())
      }
    }

    override fun getInputStream() = input

    override fun getOutputStream() = output

    override fun setSoTimeout(timeout: Int) = Unit

    override fun shutdownOutput() = Unit

    override fun close() {
      if (closedState.compareAndSet(false, true)) closed.countDown()
    }

    override fun isClosed() = closedState.get()
  }

  private fun responseFor(request: Request): Response = Response.Builder()
    .request(request)
    .protocol(Protocol.HTTP_1_1)
    .code(200)
    .message("OK")
    .body("".toResponseBody())
    .build()

  @Test
  fun regTopic074CancelAfter200ClosesOwnedBodyBeforeCleanup() {
    val factory = ControllableGlideCallFactory()
    val callback = RecordingGlideCallback()
    val body = CloseCountingResponseBody("image")
    val fetcher = closeSafeGlideFetcher(factory)
    fetcher.loadData(Priority.NORMAL, callback)

    factory.latest.respond(200, body)

    assertEquals(1, callback.readyCount.get())
    assertEquals(0, callback.failureCount.get())
    assertEquals("a successful response stays readable until cancel or cleanup", 0, body.closeCount.get())

    fetcher.cancel()
    fetcher.cleanup()

    assertTrue(factory.latest.isCanceled())
    assertEquals("cancel must own and close the accepted response exactly once", 1, body.closeCount.get())
  }

  @Test
  fun regTopic074SuccessfulBodyAcquisitionFailuresCloseExactlyOnce() {
    listOf("byteStream", "contentLength").forEach { failurePoint ->
      val factory = ControllableGlideCallFactory()
      val body = ThrowingAcquisitionResponseBody("image", failurePoint)
      val closeCountAtFailure = AtomicInteger(-1)
      val callback = RecordingGlideCallback { closeCountAtFailure.set(body.closeCount.get()) }
      val fetcher = closeSafeGlideFetcher(factory)
      fetcher.loadData(Priority.NORMAL, callback)

      factory.latest.respond(200, body)

      assertEquals("a failed acquisition never exposes response data", 0, callback.readyCount.get())
      assertEquals("a failed acquisition reports one Glide failure", 1, callback.failureCount.get())
      assertEquals("the body closes before Glide observes acquisition failure", 1, closeCountAtFailure.get())
      fetcher.cancel()
      fetcher.cleanup()
      assertEquals("the failed acquisition body stays closed exactly once", 1, body.closeCount.get())
    }
  }

  @Test
  fun regTopic074Late200AfterCancelClosesWithoutCallback() {
    val factory = ControllableGlideCallFactory()
    val callback = RecordingGlideCallback()
    val body = CloseCountingResponseBody("late-image")
    val fetcher = closeSafeGlideFetcher(factory)
    fetcher.loadData(Priority.NORMAL, callback)

    fetcher.cancel()
    factory.latest.respond(200, body)
    fetcher.cleanup()

    assertTrue(factory.latest.isCanceled())
    assertEquals(0, callback.readyCount.get())
    assertEquals(0, callback.failureCount.get())
    assertEquals("a response arriving after cancel must be closed exactly once", 1, body.closeCount.get())
  }

  @Test
  fun regTopic074Late200AfterCleanupClosesWithoutCallback() {
    val factory = ControllableGlideCallFactory()
    val callback = RecordingGlideCallback()
    val body = CloseCountingResponseBody("cleanup-late-image")
    val fetcher = closeSafeGlideFetcher(factory)
    fetcher.loadData(Priority.NORMAL, callback)

    fetcher.cleanup()
    factory.latest.respond(200, body)
    fetcher.cancel()

    assertEquals(0, callback.readyCount.get())
    assertEquals(0, callback.failureCount.get())
    assertEquals("a response arriving after cleanup must be closed exactly once", 1, body.closeCount.get())
  }

  @Test
  fun regTopic074FailureAfterCancelDoesNotCallback() {
    val factory = ControllableGlideCallFactory()
    val callback = RecordingGlideCallback()
    val fetcher = closeSafeGlideFetcher(factory)
    fetcher.loadData(Priority.NORMAL, callback)

    fetcher.cancel()
    factory.latest.fail(IOException("canceled call failed"))
    fetcher.cleanup()

    assertTrue(factory.latest.isCanceled())
    assertEquals(0, callback.readyCount.get())
    assertEquals(0, callback.failureCount.get())
  }

  @Test
  fun regTopic074CleanupAndCancelAreIdempotentInEitherOrder() {
    val cleanupFirstFactory = ControllableGlideCallFactory()
    val cleanupFirstCallback = RecordingGlideCallback()
    val cleanupFirstBody = CloseCountingResponseBody("cleanup-first")
    val cleanupFirstFetcher = closeSafeGlideFetcher(cleanupFirstFactory)
    cleanupFirstFetcher.loadData(Priority.NORMAL, cleanupFirstCallback)
    cleanupFirstFactory.latest.respond(200, cleanupFirstBody)

    assertEquals(0, cleanupFirstBody.closeCount.get())
    cleanupFirstFetcher.cleanup()
    cleanupFirstFetcher.cleanup()
    cleanupFirstFetcher.cancel()
    assertEquals(1, cleanupFirstBody.closeCount.get())
    assertTrue("cancel after cleanup must still cancel the retained call", cleanupFirstFactory.latest.isCanceled())
    cleanupFirstFetcher.loadData(Priority.NORMAL, RecordingGlideCallback())
    assertTrue("a load after cleanup must cancel its newly created call", cleanupFirstFactory.latest.isCanceled())
    assertFalse("a rejected load must not enqueue", cleanupFirstFactory.latest.isExecuted())

    val cancelFirstFactory = ControllableGlideCallFactory()
    val cancelFirstCallback = RecordingGlideCallback()
    val cancelFirstBody = CloseCountingResponseBody("cancel-first")
    val cancelFirstFetcher = closeSafeGlideFetcher(cancelFirstFactory)
    cancelFirstFetcher.loadData(Priority.NORMAL, cancelFirstCallback)
    cancelFirstFactory.latest.respond(200, cancelFirstBody)

    cancelFirstFetcher.cancel()
    cancelFirstFetcher.cancel()
    cancelFirstFetcher.cleanup()
    assertEquals(1, cancelFirstBody.closeCount.get())
  }

  @Test
  fun glideReadyCallbackAllowsAnotherThreadToCancel() {
    val factory = ControllableGlideCallFactory()
    val fetcher = closeSafeGlideFetcher(factory)
    val executor = Executors.newSingleThreadExecutor()
    try {
      fetcher.loadData(Priority.NORMAL, object : DataFetcher.DataCallback<InputStream> {
        override fun onDataReady(data: InputStream?) {
          executor.submit { fetcher.cancel() }.get(2, TimeUnit.SECONDS)
        }
        override fun onLoadFailed(error: Exception) = throw error
      })
      val body = CloseCountingResponseBody("fixture")
      factory.latest.respond(200, body)
      assertEquals(1, body.closeCount.get())
    } finally {
      executor.shutdownNow()
    }
  }

  @Test
  fun glideCancelDoesNotCloseTheBodyWhileDecodeIsReading() {
    val factory = ControllableGlideCallFactory()
    val fetcher = closeSafeGlideFetcher(factory)
    val callback = RecordingGlideCallback()
    val readStarted = CountDownLatch(1)
    val finishRead = CountDownLatch(1)
    val closes = AtomicInteger()
    val body = object : okhttp3.ResponseBody() {
      private val bytes = object : ForwardingSource(Buffer().writeUtf8("image")) {
        override fun read(sink: Buffer, byteCount: Long): Long {
          readStarted.countDown()
          check(finishRead.await(5, TimeUnit.SECONDS))
          return super.read(sink, byteCount)
        }
        override fun close() { closes.incrementAndGet(); super.close() }
      }.buffer()
      override fun source() = bytes
      override fun contentLength() = 5L
      override fun contentType() = null
    }
    val pool = Executors.newFixedThreadPool(2)
    try {
      fetcher.loadData(Priority.NORMAL, callback)
      factory.latest.respond(200, body)
      val read = pool.submit<Int> { requireNotNull(callback.data).read() }
      assertTrue(readStarted.await(2, TimeUnit.SECONDS))
      pool.submit { fetcher.cancel() }.get(2, TimeUnit.SECONDS)
      assertTrue("cancelling must interrupt the network call while the decoder is reading", factory.latest.isCanceled())
      assertEquals("a decoder still reading the response must retain its Okio buffer", 0, closes.get())
      finishRead.countDown()
      read.get(2, TimeUnit.SECONDS)
      assertEquals("the last active reader returns the cancelled body before Glide cleanup", 1, closes.get())
      fetcher.cleanup()
      fetcher.cancel()
      assertEquals(1, closes.get())
    } finally {
      finishRead.countDown()
      pool.shutdownNow()
    }
  }

  @Test
  fun expoImageDoesNotForwardProgressFromAReadThatCompletesAfterGlideStops() {
    val pool = Executors.newFixedThreadPool(2)
    try {
      for (cancel in listOf(false, true)) {
        val factory = ControllableGlideCallFactory()
        val callback = RecordingGlideCallback()
        val readStarted = CountDownLatch(1)
        val allowRead = CountDownLatch(1)
        val closes = AtomicInteger()
        val progress = AtomicInteger()
        val body = object : okhttp3.ResponseBody() {
          private val stream = object : ForwardingSource(Buffer().writeUtf8("image")) {
            override fun read(sink: Buffer, byteCount: Long): Long {
              readStarted.countDown()
              check(allowRead.await(5, TimeUnit.SECONDS))
              return super.read(sink, byteCount)
            }

            override fun close() {
              closes.incrementAndGet()
              super.close()
            }
          }.buffer()

          override fun contentLength() = 5L
          override fun contentType() = null
          override fun source() = stream
        }
        val fetcher = CloseSafeGlideUrlWrapperLoader(factory) { _, _, _, _ -> progress.incrementAndGet() }
          .buildLoadData(GlideUrlWrapper(testGlideUrl()), 100, 100, Options()).fetcher
        fetcher.loadData(Priority.NORMAL, callback)
        factory.latest.respond(200, body)
        try {
          val read = pool.submit<Int> { requireNotNull(callback.data).read(ByteArray(5)) }
          assertTrue(readStarted.await(2, TimeUnit.SECONDS))
          pool.submit { if (cancel) fetcher.cancel() else fetcher.cleanup() }.get(2, TimeUnit.SECONDS)
          assertEquals(0, closes.get())
          allowRead.countDown()
          assertEquals(5, read.get(2, TimeUnit.SECONDS))
          assertEquals(0, progress.get())
          assertEquals(1, closes.get())
        } finally {
          allowRead.countDown()
          fetcher.cleanup()
        }
      }
    } finally {
      pool.shutdownNow()
    }
  }

  @Test
  fun glideProgressCallbackCanCancelItsOwnRead() {
    val factory = ControllableGlideCallFactory()
    val body = CloseCountingResponseBody("image")
    val closedDuringProgress = AtomicInteger(-1)
    val callback = RecordingGlideCallback()
    lateinit var fetcher: DataFetcher<InputStream>
    fetcher = CloseSafeGlideUrlWrapperLoader(factory) { _, _, _, _ ->
      fetcher.cancel()
      closedDuringProgress.set(body.closeCount.get())
    }.buildLoadData(GlideUrlWrapper(testGlideUrl()), 100, 100, Options()).fetcher
    fetcher.loadData(Priority.NORMAL, callback)
    factory.latest.respond(200, body)

    requireNotNull(callback.data).read(ByteArray(5))

    assertTrue(factory.latest.isCanceled())
    assertEquals("the progress listener runs inside the decoder's read", 0, closedDuringProgress.get())
    assertEquals(1, body.closeCount.get())
    fetcher.cleanup()
    assertEquals(1, body.closeCount.get())
  }

  @Test
  fun responseCallbackCanCleanupAndCancelWithoutRevivingTheFetcher() {
    val factory = ControllableGlideCallFactory()
    val fetcher = closeSafeGlideFetcher(factory)
    val body = CloseCountingResponseBody("reentrant-image")
    val ready = AtomicInteger()
    val failed = AtomicInteger()
    fetcher.loadData(Priority.NORMAL, object : DataFetcher.DataCallback<InputStream> {
      override fun onDataReady(data: InputStream?) {
        ready.incrementAndGet()
        fetcher.cleanup()
        fetcher.cancel()
      }
      override fun onLoadFailed(error: Exception) { failed.incrementAndGet() }
    })
    factory.latest.respond(200, body)
    factory.latest.fail(IOException("late platform failure"))
    fetcher.cleanup()
    fetcher.cancel()
    assertEquals(1, ready.get())
    assertEquals(0, failed.get())
    assertEquals(1, body.closeCount.get())
    assertTrue(factory.latest.isCanceled())
  }

  @Test
  fun regTopic074Non2xxClosesBeforeReportingFailure() {
    val factory = ControllableGlideCallFactory()
    val body = CloseCountingResponseBody("denied")
    val closeCountAtFailure = AtomicInteger(-1)
    val callback = RecordingGlideCallback { closeCountAtFailure.set(body.closeCount.get()) }
    val fetcher = closeSafeGlideFetcher(factory)
    fetcher.loadData(Priority.NORMAL, callback)

    factory.latest.respond(403, body)

    assertEquals(0, callback.readyCount.get())
    assertEquals(1, callback.failureCount.get())
    assertEquals(1, closeCountAtFailure.get())
    assertEquals("a non-success response is closed before Glide observes failure", 1, body.closeCount.get())
    fetcher.cancel()
    fetcher.cleanup()
    assertEquals(1, body.closeCount.get())
  }

  @Test
  fun regTopic074ExpoWrapperUsesCloseSafeFetcherAndPreservesProgress() {
    val factory = ControllableGlideCallFactory()
    val callback = RecordingGlideCallback()
    val progress = mutableListOf<Triple<Long, Long, Boolean>>()
    val model = GlideUrlWrapper(testGlideUrl())
    val loadData = requireNotNull(
      CloseSafeGlideUrlWrapperLoader(factory) { observedModel, bytesRead, contentLength, done ->
        assertSame(model, observedModel)
        progress.add(Triple(bytesRead, contentLength, done))
      }.buildLoadData(model, 100, 100, Options())
    )

    assertSame(model.glideUrl, loadData.sourceKey)
    assertTrue(loadData.fetcher is CloseSafeGlideStreamFetcher)
    loadData.fetcher.loadData(Priority.NORMAL, callback)
    val body = CloseCountingResponseBody("image")
    factory.latest.respond(200, body)

    assertEquals("image", callback.data?.readBytes()?.toString(Charsets.UTF_8))
    assertEquals(
      listOf(Triple(5L, 5L, false), Triple(5L, 5L, true)),
      progress
    )
    loadData.fetcher.cleanup()
    assertEquals(1, body.closeCount.get())
  }

  private fun ExecutorService.executeAndSignal(done: CountDownLatch, task: () -> Unit) {
    execute {
      try {
        task()
      } finally {
        done.countDown()
      }
    }
  }

  private fun ServerSocket.serveMediaRequests(
    count: Int,
    served: CountDownLatch,
    respond: (Socket, Int) -> Unit
  ): ExecutorService {
    val executor = Executors.newSingleThreadExecutor()
    executor.executeAndSignal(served) {
      repeat(count) { index ->
        accept().use { socket -> respond(socket, index) }
      }
    }
    return executor
  }

  private fun readMediaHeaders(reader: BufferedReader): Map<String, String> = readHttpHeaders(reader)

  @Test
  fun regTopic064OnlyCloudflareImageChallengesUseOneFallbackResponse() {
    val server = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
    val served = CountDownLatch(1)
    val executor = server.serveMediaRequests(4, served) { socket, _ ->
      val reader = socket.getInputStream().bufferedReader()
      val requestLine = reader.readLine().orEmpty()
      while (!reader.readLine().isNullOrEmpty()) Unit
      val path = requestLine.split(" ").getOrNull(1).orEmpty()
      val status = if (path == "/rate") "429 Too Many Requests" else "403 Forbidden"
      val challengeHeader = if (path == "/challenge" || path == "/write") {
        "Cf-Mitigated: challenge\r\n"
      } else {
        ""
      }
      socket.getOutputStream().apply {
        write(
          (
            "HTTP/1.1 $status\r\n${challengeHeader}Content-Type: text/html\r\n" +
              "Content-Length: 0\r\nConnection: close\r\n\r\n"
          ).toByteArray(Charsets.US_ASCII)
        )
        flush()
      }
    }
    val fallbackCount = AtomicInteger()
    val client = OkHttpClient.Builder()
      .addNetworkInterceptor(ForumMediaCloudflareFallbackInterceptor { request, _ ->
        fallbackCount.incrementAndGet()
        responseFor(request).newBuilder()
          .header("Content-Type", "image/webp")
          .body("cronet-image".toResponseBody())
          .build()
      })
      .build()

    fun request(path: String, write: Boolean = false): Response {
      val builder = Request.Builder().url("http://127.0.0.1:${server.localPort}$path")
      if (write) builder.post(ByteArray(0).toRequestBody())
      return client.newCall(builder.build()).execute()
    }

    try {
      request("/challenge").use {
        assertEquals(200, it.code)
        assertEquals("cronet-image", it.body?.string())
      }
      request("/ordinary").use { assertEquals(403, it.code) }
      request("/rate").use { assertEquals(429, it.code) }
      request("/write", write = true).use { assertEquals(403, it.code) }

      assertTrue(served.await(5, TimeUnit.SECONDS))
      assertEquals(1, fallbackCount.get())
    } finally {
      server.close()
      executor.shutdownNow()
    }
  }

  @Test
  fun regTopic064FallbackFailureOrSecondChallengeKeepsTheOriginalResponse() {
    val originalRequest = Request.Builder().url("https://images.example.test/a.webp").build()
    val original = Response.Builder()
      .request(originalRequest)
      .protocol(Protocol.HTTP_1_1)
      .code(403)
      .message("Forbidden")
      .header("Cf-Mitigated", "challenge")
      .body("original-challenge".toResponseBody())
      .build()
    val secondChallenge = original.newBuilder()
      .body("cronet-challenge".toResponseBody())
      .build()

    assertSame(
      original,
      recoverCloudflareMediaChallenge(originalRequest, original) { _, _ ->
        throw IOException("cronet unavailable")
      }
    )
    assertSame(
      original,
      recoverCloudflareMediaChallenge(originalRequest, original) { _, _ ->
        throw NoClassDefFoundError("cronet native provider unavailable")
      }
    )
    assertSame(
      original,
      recoverCloudflareMediaChallenge(originalRequest, original) { _, _ -> secondChallenge }
    )
  }

  @Test
  fun mediaIdentityIsPreparedBeforeCookiesAndInternalHeadersNeverReachTheServer() {
    val server = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
    val receivedHeaders = mutableListOf<Map<String, String>>()
    val served = CountDownLatch(1)
    val executor = server.serveMediaRequests(3, served) { socket, _ ->
      val reader = socket.getInputStream().bufferedReader()
      reader.readLine()
      val headers = readMediaHeaders(reader)
      receivedHeaders.add(headers)
      socket.getOutputStream().apply {
        write("HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".toByteArray(Charsets.US_ASCII))
        flush()
      }
    }
    val sourceForUri: (java.net.URI) -> String? = { uri ->
      if (uri.host == "media.test") "nodeseek" else null
    }
    val defaultReads = AtomicInteger()
    val handler = ReadOnlyWebViewCookieHandler(sourceForUri = sourceForUri) {
      assertEquals(1, defaultReads.get())
      "session=live"
    }
    val client = OkHttpClient.Builder()
      .dns(loopbackDns())
      .cookieJar(JavaNetCookieJar(handler))
      .addInterceptor(ForumMediaRequestInterceptor(sourceForUrl = { sourceForUri(java.net.URI("https", it.host, null, null)) }, defaultUserAgent = {
        defaultReads.incrementAndGet()
        "provider-user-agent"
      }))
      .build()

    try {
      client.newCall(Request.Builder()
        .url("http://media.test:${server.localPort}/private.png")
        .header(FORUM_MEDIA_SOURCE_HEADER, "nodeseek")
        .header("X-WZ-Forum-Media-Identity", "nodeseek:41")
        .header(FORUM_MEDIA_KIND_HEADER, "video")
        .header(FORUM_MEDIA_GENERATION_HEADER, "7")
        .header("Cookie", "must-not-be-forwarded")
        .build()).execute().close()
      client.newCall(Request.Builder()
        .url("http://media.test:${server.localPort}/saved.png")
        .header(FORUM_MEDIA_SOURCE_HEADER, "nodeseek")
        .header("User-Agent", "saved-nodeseek-identity")
        .build()).execute().close()
      client.newCall(Request.Builder()
        .url("http://media.test:${server.localPort}/ordinary.png")
        .header("X-WZ-Forum-Media-Identity", "orphaned-identity")
        .build()).execute().close()

      assertTrue(served.await(5, TimeUnit.SECONDS))
      val markedHeaders = receivedHeaders[0]
      assertNull(markedHeaders[FORUM_MEDIA_SOURCE_HEADER.lowercase()])
      assertNull(markedHeaders["x-wz-forum-media-identity"])
      assertNull(markedHeaders[FORUM_MEDIA_KIND_HEADER.lowercase()])
      assertNull(markedHeaders[FORUM_MEDIA_GENERATION_HEADER.lowercase()])
      assertEquals("provider-user-agent", markedHeaders["user-agent"])
      assertEquals("session=live", markedHeaders["cookie"])
      assertEquals("no-store", markedHeaders["cache-control"])
      assertEquals("saved-nodeseek-identity", receivedHeaders[1]["user-agent"])
      assertEquals(1, defaultReads.get())
      val ordinaryHeaders = receivedHeaders[2]
      assertNull(ordinaryHeaders["x-wz-forum-media-identity"])
      assertEquals("session=live", ordinaryHeaders["cookie"])
      assertNull(ordinaryHeaders["cache-control"])
    } finally {
      server.close()
      executor.shutdownNow()
    }
  }

  @Test
  fun regTopic041SessionEpochParticipatesInExpoImageModelEquality() {
    fun model(identity: String): GlideUrlWithCustomCacheKey {
      val headers = object : Headers {
        override fun getHeaders() = mapOf(
          FORUM_MEDIA_SOURCE_HEADER to "nodeseek",
          FORUM_MEDIA_IDENTITY_HEADER to identity
        )
      }
      return GlideUrlWithCustomCacheKey(
        "https://www.nodeseek.com/uploads/private.png",
        headers,
        "${identity}:https://www.nodeseek.com/uploads/private.png"
      )
    }

    assertEquals(model("nodeseek:41"), model("nodeseek:41"))
    assertNotEquals(model("nodeseek:41"), model("nodeseek:42"))
  }

  @Test
  fun mediaReferrerFollowsTheActualImageRedirectsAndVideoSegmentOrigin() {
    val server = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
    val origin = "http://same.test:${server.localPort}"
    val external = "http://external.test:${server.localPort}"
    val document = "$origin/t/42?sort=new"
    val marker = "X-WZ-Forum-Media-Referrer-Policy"
    val requests = mutableListOf<Map<String, String>>()
    val served = CountDownLatch(1)
    val executor = server.serveMediaRequests(8, served) { socket, _ ->
      val reader = socket.getInputStream().bufferedReader()
      val path = reader.readLine().split(" ")[1]
      requests.add(readMediaHeaders(reader))
      val next = when (path) {
        "/start" -> "$external/away"
        "/away" -> "$origin/final"
        else -> null
      }
      val status = if (next != null) "302 Found\r\nLocation: $next" else "200 OK"
      socket.getOutputStream().apply {
        write("HTTP/1.1 $status\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".toByteArray())
        flush()
      }
    }
    val base = OkHttpClient.Builder().dns(loopbackDns()).proxy(Proxy.NO_PROXY).build()
    val runtime = ReadNetworkRuntimeGeneration(78041L, base, base.cookieJar, base.proxySelector)
    fun request(client: OkHttpClient, url: String, policy: String? = null) {
      val request = Request.Builder().url(url)
        .header("User-Agent", "test-agent")
        .header(FORUM_MEDIA_SOURCE_HEADER, "anonymous")
        .header("Referer", document)
        .header("Cookie", "fixture=must-not-leave")
        .apply {
          if (policy != null) header(marker, policy)
          if (client === runtime.mediaClient) header(FORUM_MEDIA_KIND_HEADER, "video")
        }.build()
      client.newCall(request).execute().use { assertEquals(200, it.code) }
    }
    try {
      request(runtime.imageClient, "$origin/start")
      request(runtime.imageClient, "$origin/start", "same-origin")
      // HLS reuses the manifest's request headers even for a segment hosted elsewhere.
      request(runtime.mediaClient, "$external/segment.ts")
      request(runtime.mediaClient, "$external/segment.ts", "same-origin")
      assertTrue(served.await(5, TimeUnit.SECONDS))
      assertEquals(listOf(document, "$origin/", "$origin/", document, null, null, "$origin/", null),
        requests.map { it["referer"] })
      assertTrue(requests.all { "cookie" !in it && it.keys.none { name -> name.startsWith("x-wz-") } })
    } finally {
      server.close()
      executor.shutdownNow()
      runtime.finishRetirement()
    }
  }

  @Test
  fun mediaReferrerHonorsDowngradesPortChangesAndExplicitDisclosureLimits() {
    val origin = "https://same.test/"
    val topic = origin + "topic/42?example=yes"
    val same = (origin + "media").toHttpUrl()
    val anotherPort = "https://same.test:8443/media".toHttpUrl()
    val insecure = "http://cdn.test/segment".toHttpUrl()
    val returning = ForumMediaReferrer(topic, null)
    assertEquals(topic, returning.forTarget(same))
    assertEquals(origin, returning.forTarget(anotherPort))
    assertNull(returning.forTarget(insecure))
    assertNull(returning.forTarget(same))
    assertNull(ForumMediaReferrer(topic, "same-origin").forTarget(anotherPort))
    assertNull(ForumMediaReferrer(topic, "no-referrer").forTarget(same))
    assertNull(ForumMediaReferrer(topic, "strict-origin").forTarget(insecure))
    assertNull(ForumMediaReferrer(topic, "no-referrer-when-downgrade").forTarget(insecure))
    assertEquals(origin, ForumMediaReferrer(topic, "origin").forTarget(same))
    assertEquals(origin, ForumMediaReferrer(topic, "origin-when-cross-origin").forTarget(insecure))
    assertEquals(topic, ForumMediaReferrer(topic, "unsafe-url").forTarget(insecure))
    assertNull(ForumMediaReferrer("invalid", "unsafe-url").forTarget(same))
  }

  @Test
  fun regTopic029MediaCookiesAreMonotonicallyDowngradedAcrossAnActualRedirectChain() {
    val server = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
    val requests = mutableListOf<Triple<String, String?, String?>>()
    val served = CountDownLatch(1)
    val executor = server.serveMediaRequests(3, served) { socket, _ ->
      val reader = socket.getInputStream().bufferedReader()
      val path = reader.readLine().split(" ")[1]
      val headers = readMediaHeaders(reader)
      requests.add(Triple(path, headers[FORUM_MEDIA_SOURCE_HEADER.lowercase()], headers["cookie"]))
      val response = when (path) {
        "/start" -> "HTTP/1.1 302 Found\r\nLocation: http://external.test:${server.localPort}/away\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        "/away" -> "HTTP/1.1 302 Found\r\nLocation: http://same.test:${server.localPort}/final\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        else -> "HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
      }
      socket.getOutputStream().apply {
        write(response.toByteArray(Charsets.US_ASCII))
        flush()
      }
    }
    val sourceForUri: (java.net.URI) -> String? = { uri ->
      if (uri.host == "same.test") "nodeseek" else null
    }
    val cookieReads = mutableListOf<String>()
    val handler = ReadOnlyWebViewCookieHandler(sourceForUri = sourceForUri) { url ->
      cookieReads.add(url)
      "session=live"
    }
    val client = OkHttpClient.Builder()
      .dns(loopbackDns())
      .cookieJar(JavaNetCookieJar(handler))
      .addInterceptor(ForumMediaRequestInterceptor(sourceForUrl = { sourceForUri(java.net.URI("https", it.host, null, null)) }, defaultUserAgent = { "provider-user-agent" }))
      .build()

    try {
      val response = client.newCall(Request.Builder()
        .url("http://same.test:${server.localPort}/start")
        .header(FORUM_MEDIA_SOURCE_HEADER, "nodeseek")
        .header("Cookie", "must-not-be-forwarded")
        .build()).execute()
      response.use { assertEquals(200, it.code) }
      assertTrue(served.await(5, TimeUnit.SECONDS))
      assertEquals(listOf(
        Triple("/start", null, "session=live"),
        Triple("/away", null, null),
        Triple("/final", null, null)
      ), requests)
      assertEquals(1, cookieReads.size)
    } finally {
      server.close()
      executor.shutdownNow()
    }
  }

  @Test
  fun customGlideKeysKeepFetchIdentitySymmetricAndDiskIdentityCompatible() {
    val priorAgent = System.setProperty("http.agent", "test-agent")
    try {
      assertGlideRequestIdentity()
    } finally {
      if (priorAgent == null) System.clearProperty("http.agent") else System.setProperty("http.agent", priorAgent)
    }
  }

  private fun assertGlideRequestIdentity() {
    val url = "https://fixture.example/image?version=1"
    val plain = GlideUrl(url)
    val custom = GlideUrlWithCustomCacheKey(url, Headers.DEFAULT, "scope1:image")
    val otherScope = GlideUrlWithCustomCacheKey(url, Headers.DEFAULT, "scope2:image")
    val updatedUrl = GlideUrlWithCustomCacheKey("https://fixture.example/image?version=2", Headers.DEFAULT, "scope1:image")
    val sameRequest = GlideUrlWithCustomCacheKey(url, Headers.DEFAULT, "scope1:image", diagnosticHeaders = mapOf("trace" to "fixture"))
    assertEquals(plain.equals(custom), custom.equals(plain))
    assertFalse(custom.equals(otherScope))
    assertFalse(custom.equals(updatedUrl))
    assertEquals(custom, sameRequest)
    assertEquals(custom.hashCode(), sameRequest.hashCode())
    fun digest(model: GlideUrl): List<Byte> =
      java.security.MessageDigest.getInstance("SHA-256").let { hash ->
        model.updateDiskCacheKey(hash)
        hash.digest().toList()
      }
    assertEquals(digest(GlideUrl("scope1:image")), digest(custom))
    assertEquals(digest(custom), digest(updatedUrl))
  }

  @Test
  fun authenticatedMediaUsesExistingCookiesWithoutPersistingTheResponse() {
    val writes = mutableListOf<String>()
    val store = ManagedCookieResponses(
      { "_t=fixture" },
      { _, cookies ->
        writes.addAll(cookies)
        CookieResponseBatch(cookies.size).also { batch -> cookies.indices.forEach { batch.complete(true, it) } }
      }
    )
    val handler = ReadOnlyWebViewCookieHandler(store, { "linuxdo" }) { "_t=fixture" }
    okhttp3.mockwebserver.MockWebServer().use { server ->
      server.enqueue(okhttp3.mockwebserver.MockResponse().setHeader("Set-Cookie", "_t=fixture-rotated"))
      val client = OkHttpClient.Builder()
        .cookieJar(JavaNetCookieJar(handler))
        .addInterceptor(ForumMediaRequestInterceptor({ "linuxdo" }, { "fixture-agent" }, store))
        .addInterceptor(CookieResponseContextInterceptor(store))
        .addNetworkInterceptor(CookieResponseInterceptor(store))
        .build()
      val request = Request.Builder()
        .url(server.url("/secure-uploads/fixture"))
        .header(FORUM_MEDIA_SOURCE_HEADER, "linuxdo")
        .build()
      client.newCall(request).execute().use { assertEquals(200, it.code) }
      assertEquals("_t=fixture", server.takeRequest(3, TimeUnit.SECONDS)?.getHeader("Cookie"))
      assertTrue("A media response has no authority to write authentication cookies", writes.isEmpty())

      store.setMediaRecheck("epoch-one", true)
      store.setMediaRecheck("epoch-two", true)
      store.setMediaRecheck("epoch-one", false)
      assertThrows(java.io.InterruptedIOException::class.java) { client.newCall(request).execute().close() }
      assertNull(server.takeRequest(150, TimeUnit.MILLISECONDS))

      store.setMediaRecheck(String("epoch-two".toCharArray()), false)
      server.enqueue(okhttp3.mockwebserver.MockResponse())
      client.newCall(request).execute().use { assertEquals(200, it.code) }
    }
  }

  @Test
  fun nestedMediaCookiePoliciesRestoreTheOuterGrantAfterFailure() {
    for (downgradeOuter in listOf(false, true)) {
      val target = java.net.URI("https://same.test/media.png")
      var sourceReads = 0
      val sourceForUri: (java.net.URI) -> String? = { uri ->
        sourceReads++
        if (uri.host == "same.test") "nodeseek" else null
      }
      var failNextRead = true
      var cookieReads = 0
      val cookieHeaders = mapOf("Cookie" to listOf("session=live"))
      val handler = ReadOnlyWebViewCookieHandler(sourceForUri = sourceForUri) {
        cookieReads++
        if (failNextRead) {
          failNextRead = false
          throw IOException("transient cookie read")
        }
        "session=live"
      }
      val request = Request.Builder().url(target.toString()).header(FORUM_MEDIA_SOURCE_HEADER, "nodeseek").build()
      val innerFailure = IOException("nested media request failed")
      val inner = OkHttpClient.Builder()
        .addInterceptor(ForumMediaRequestInterceptor({ sourceForUri(java.net.URI("https", it.host, null, null)) }, { "provider-user-agent" }))
        .addInterceptor(Interceptor {
          assertEquals(cookieHeaders, handler.get(target, emptyMap()))
          throw innerFailure
        })
        .build()
      val outer = OkHttpClient.Builder()
        .addInterceptor(ForumMediaRequestInterceptor({ sourceForUri(java.net.URI("https", it.host, null, null)) }, { "provider-user-agent" }))
        .addInterceptor(Interceptor { chain ->
          assertTrue(handler.get(target, emptyMap()).isEmpty())
          assertEquals(cookieHeaders, handler.get(target, emptyMap()))
          if (downgradeOuter) {
            assertTrue(handler.get(java.net.URI("https://external.test/media.png"), emptyMap()).isEmpty())
          }
          assertSame(innerFailure, assertThrows(IOException::class.java) { inner.newCall(request).execute().close() })
          val restored = handler.get(target, emptyMap())
          if (downgradeOuter) assertTrue(restored.isEmpty()) else assertEquals(cookieHeaders, restored)
          responseFor(chain.request())
        })
        .build()

      outer.newCall(request).execute().use { assertEquals(200, it.code) }
      assertEquals(if (downgradeOuter) 3 else 4, cookieReads)
      assertEquals(if (downgradeOuter) 7 else 6, sourceReads)
    }
  }

  @Test
  fun regTopic029CrossForumAnonymousAndInvalidMediaStillProceedWithoutCookies() {
    for (source in listOf("linuxdo", "anonymous", "invalid-source")) {
      var proceeded = false
      var readCount = 0
      val handler = ReadOnlyWebViewCookieHandler {
        readCount += 1
        "session=must-not-leak"
      }
      val client = OkHttpClient.Builder()
        .addInterceptor(ForumMediaRequestInterceptor(defaultUserAgent = { "provider-user-agent" }))
        .addInterceptor(Interceptor { chain ->
          proceeded = true
          assertTrue(handler.get(java.net.URI("https://www.nodeseek.com/media.png"), emptyMap()).isEmpty())
          responseFor(chain.request())
        })
        .build()

      client.newCall(Request.Builder()
        .url("https://www.nodeseek.com/media.png")
        .header(FORUM_MEDIA_SOURCE_HEADER, source)
        .build()).execute().close()

      assertTrue(proceeded)
      assertEquals(0, readCount)
    }
  }

  @Test
  fun regTopic029ManagedMediaCookieReadFailuresFailClosed() {
    val handler = ReadOnlyWebViewCookieHandler {
      throw IllegalStateException("cookie reader unavailable")
    }
    val client = OkHttpClient.Builder()
      .addInterceptor(ForumMediaRequestInterceptor(defaultUserAgent = { "provider-user-agent" }))
      .addInterceptor(Interceptor { chain ->
        assertTrue(handler.get(java.net.URI("https://www.nodeseek.com/media.png"), emptyMap()).isEmpty())
        responseFor(chain.request())
      })
      .build()

    client.newCall(Request.Builder()
      .url("https://www.nodeseek.com/media.png")
      .header(FORUM_MEDIA_SOURCE_HEADER, "nodeseek")
      .build()).execute().close()
  }

  @Test
  fun regTopic029UnmarkedRequestsKeepOrdinaryCookieBehavior() {
    var proceeded = false
    var readCount = 0
    val handler = ReadOnlyWebViewCookieHandler {
      readCount += 1
      "session=ordinary"
    }
    val client = OkHttpClient.Builder()
      .addInterceptor(ForumMediaRequestInterceptor(defaultUserAgent = { "provider-user-agent" }))
      .addInterceptor(Interceptor { chain ->
        proceeded = true
        assertEquals(
          mapOf("Cookie" to listOf("session=ordinary")),
          handler.get(java.net.URI(chain.request().url.toString()), emptyMap())
        )
        responseFor(chain.request())
      })
      .build()

    client.newCall(Request.Builder()
      .url("https://www.nodeseek.com/api/account")
      .build()).execute().close()

    assertTrue(proceeded)
    assertEquals(1, readCount)
  }

  @Test
  fun regTopic037MarkedMediaNeverReadsOrWritesSharedHttpCache() {
    val server = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
    val requests = mutableListOf<Pair<String, String?>>()
    val served = CountDownLatch(1)
    val executor = server.serveMediaRequests(4, served) { socket, index ->
      val reader = socket.getInputStream().bufferedReader()
      val path = reader.readLine().split(" ")[1]
      val headers = readMediaHeaders(reader)
      requests.add(path to headers["cookie"])
      val body = "network-${index + 1}"
      socket.getOutputStream().apply {
        write((
          "HTTP/1.1 200 OK\r\n" +
            "Cache-Control: public, max-age=3600\r\n" +
            "Content-Length: ${body.toByteArray().size}\r\n" +
            "Connection: close\r\n\r\n" +
            body
        ).toByteArray(Charsets.US_ASCII))
        flush()
      }
    }
    val sourceForUri: (java.net.URI) -> String? = { uri ->
      if (uri.host == "media.test") "nodeseek" else null
    }
    val cacheDirectory = Files.createTempDirectory("wz-media-cache").toFile()
    val cache = Cache(cacheDirectory, 1024L * 1024L)
    val handler = ReadOnlyWebViewCookieHandler(sourceForUri = sourceForUri) { "session=live" }
    val client = OkHttpClient.Builder()
      .dns(loopbackDns())
      .cache(cache)
      .cookieJar(JavaNetCookieJar(handler))
      .addInterceptor(ForumMediaRequestInterceptor(sourceForUrl = { sourceForUri(java.net.URI("https", it.host, null, null)) }, defaultUserAgent = { "provider-user-agent" }))
      .build()
    fun read(path: String, marker: String?): String {
      val request = Request.Builder().url("http://media.test:${server.localPort}$path")
      if (marker != null) request.header(FORUM_MEDIA_SOURCE_HEADER, marker)
      return client.newCall(request.build()).execute().use { it.body?.string().orEmpty() }
    }

    try {
      assertEquals("network-1", read("/legacy", null))
      assertEquals("network-2", read("/legacy", "linuxdo"))
      assertEquals("network-3", read("/fresh", "nodeseek"))
      assertEquals("network-4", read("/fresh", null))
      assertTrue(served.await(5, TimeUnit.SECONDS))
      assertEquals(listOf(
        "/legacy" to "session=live",
        "/legacy" to null,
        "/fresh" to "session=live",
        "/fresh" to "session=live"
      ), requests)
    } finally {
      cache.close()
      server.close()
      executor.shutdownNow()
      cacheDirectory.deleteRecursively()
    }
  }

  @Test
  fun regPerf010ExpoImageUsesPhaseTimeoutsWithoutACompleteCallDeadline() {
    val base = OkHttpClient.Builder().build()
    val image = expoImageClient(base)

    assertEquals(0, base.callTimeoutMillis)
    assertEquals(0, image.callTimeoutMillis)
    assertEquals(15_000, image.connectTimeoutMillis)
    assertEquals(30_000, image.readTimeoutMillis)
    assertSame(base.cookieJar, image.cookieJar)
    assertSame(base.proxySelector, image.proxySelector)
    assertSame(base.dispatcher, image.dispatcher)
    assertSame(base.connectionPool, image.connectionPool)
    assertEquals(0, base.networkInterceptors.count { it is ForumMediaCloudflareFallbackInterceptor })
    assertEquals(1, image.networkInterceptors.count { it is ForumMediaCloudflareFallbackInterceptor })
  }

  @Test
  fun regAccount033YaohuoAnonymousCookiesDoNotBlockLoginCookieCleanup() {
    assertFalse(hasActiveYaohuoLoginCookie("ASP.NET_SessionId=anonymous; GUID=visitor"))
    assertFalse(hasActiveYaohuoLoginCookie("ASP.NET_SessionId=anonymous; GUID=visitor; sidyaohuo=-2"))
    assertFalse(hasActiveYaohuoLoginCookie("sidwww=-2; GUID=visitor"))
    assertTrue(hasActiveYaohuoLoginCookie("sidwww=logged-in-session; GUID=visitor"))
    assertTrue(hasActiveYaohuoLoginCookie("sidyaohuo=logged-in-session"))
    assertTrue(hasActiveYaohuoLoginCookie("sidyaohuo=-2; sidyaohuo=logged-in-session"))
  }

  @Test
  fun regAccount034YaohuoClearCoversLegacyWwwDomainCookies() {
    val expected = buildSet {
      for (name in listOf("sidyaohuo", "sidwww", "ASP.NET_SessionId", "GUID")) {
        for (domain in listOf(null, "yaohuo.me", "www.yaohuo.me")) {
          add(Triple("https://www.yaohuo.me/", name, domain))
          if (domain != "www.yaohuo.me") add(Triple("https://yaohuo.me/", name, domain))
        }
      }
    }
    val actual = managedLoginCookieClearPlan("yaohuo").expirations.map { (url, header) ->
      val cookie = java.net.HttpCookie.parse(header).single()
      assertEquals("", cookie.value)
      assertEquals("/", cookie.path)
      assertEquals(0L, cookie.maxAge)
      Triple(url, cookie.name, cookie.domain)
    }
    assertEquals(expected, actual.toSet())
  }

  @Test
  fun regLinuxdo009ExplicitClearCoversConnectSessionCookies() {
    val plan = managedLoginCookieClearPlan("linuxdo")
    val expired = "auth.session-token=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=0"

    assertTrue(plan.urls.contains("https://connect.linux.do/"))
    assertTrue("auth.session-token" in plan.namesByUrl.getValue("https://connect.linux.do/"))
    assertTrue(plan.expirations.contains("https://connect.linux.do/" to expired))
    assertTrue(
      plan.expirations.contains(
        "https://connect.linux.do/" to "$expired; Domain=connect.linux.do"
      )
    )
  }

  @Test
  fun regLinuxdoExplicitClearTargetsOnlyTheCreditLoginCookieOnItsHost() {
    val plan = managedLoginCookieClearPlan("linuxdo")
    val credit = "https://credit.linux.do/"
    val creditName = "linux_do_credit_session_id"
    assertTrue(credit in plan.urls)
    val creditEntries = plan.expirations.filter { it.first == credit }.map { java.net.HttpCookie.parse(it.second).single() }
    assertEquals(setOf(creditName), creditEntries.map { it.name }.toSet())
    assertTrue(creditEntries.any { it.domain == null && it.maxAge == 0L && it.path == "/" })
    assertEquals(setOf(null, "credit.linux.do", "linux.do"), creditEntries.map { it.domain }.toSet())
    assertFalse(plan.expirations.any { (url, header) -> url != credit && header.startsWith("$creditName=") })
    assertFalse(plan.expirations.any { (_, header) -> header.startsWith("cf_clearance=") || header.startsWith("theme=") })
  }

  @Test
  fun readOnlyCookieJarLoadsTheExactManagedUrlWithoutPersistingResponses() {
    val reads = mutableListOf<String>()
    val handler = ReadOnlyWebViewCookieHandler { url ->
      reads.add(url)
      "cf_clearance=clearance; _cfuvid=visitor; future_cookie=future"
    }
    val jar = JavaNetCookieJar(handler)
    val url = "https://www.nodeseek.com/post-1-1?mode=latest".toHttpUrl()

    assertEquals(
      listOf("cf_clearance", "_cfuvid", "future_cookie"),
      jar.loadForRequest(url).map { it.name }
    )

    jar.saveFromResponse(
      url,
      listOf(Cookie.Builder()
        .name("response_cookie")
        .value("must-not-persist")
        .hostOnlyDomain("www.nodeseek.com")
        .build())
    )

    assertEquals(
      listOf("cf_clearance", "_cfuvid", "future_cookie"),
      jar.loadForRequest(url).map { it.name }
    )
    assertEquals(listOf(url.toString(), url.toString()), reads)
  }

  @Test
  fun readOnlyCookieJarDoesNotReadCookiesForUnmanagedHosts() {
    var readCount = 0
    val jar = JavaNetCookieJar(ReadOnlyWebViewCookieHandler {
      readCount += 1
      "session=must-not-leak"
    })

    assertTrue(jar.loadForRequest("https://example.com/private".toHttpUrl()).isEmpty())
    assertTrue(jar.loadForRequest("https://evilnodeseek.com/private".toHttpUrl()).isEmpty())
    assertTrue(jar.loadForRequest("http://www.nodeseek.com/private".toHttpUrl()).isEmpty())
    assertTrue(jar.loadForRequest("https://user:pass@www.nodeseek.com/private".toHttpUrl()).isEmpty())
    assertEquals(0, readCount)
  }

  @Test
  fun readOnlyCookieJarPropagatesManagedCookieReadFailures() {
    val jar = JavaNetCookieJar(ReadOnlyWebViewCookieHandler {
      throw IllegalStateException("cookie reader unavailable")
    })

    assertThrows(IllegalStateException::class.java) {
      jar.loadForRequest("https://www.nodeseek.com/private".toHttpUrl())
    }
  }

  @Test
  fun yaohuoHistoryReportsTheOriginalRedirectWithoutFollowingIt() {
    val login = "/waplogin.aspx?siteid=1000"
    okhttp3.mockwebserver.MockWebServer().use { server ->
      server.dispatcher = object : okhttp3.mockwebserver.Dispatcher() {
        override fun dispatch(request: okhttp3.mockwebserver.RecordedRequest) =
          if (request.path == login) okhttp3.mockwebserver.MockResponse().setBody("login")
          else okhttp3.mockwebserver.MockResponse().setResponseCode(302).setHeader("Location", login)
      }
      val local = server.url("/")
      val client = NetworkProxyRuntime.configureManagedClient(OkHttpClient.Builder())
        .proxy(Proxy.NO_PROXY)
        .cookieJar(okhttp3.CookieJar.NO_COOKIES)
        .eventListener(okhttp3.EventListener.NONE)
        .addInterceptor { chain ->
          val request = chain.request()
          val fixtureUrl = request.url.newBuilder().scheme(local.scheme).host(local.host).port(local.port).build()
          chain.proceed(request.newBuilder().url(fixtureUrl).build())
        }
        .build()
      val origin = "https://www.yaohuo.me"
      for ((url, isPost, expectsRedirect) in listOf(
        Triple("$origin/bbs/messagelist_del.aspx?action=csrftoken", false, true),
        Triple("$origin/bbs/messagelist_view.aspx", true, true),
        Triple("$origin/bbs/messagelist_view.aspx?id=41", false, false),
        Triple("https://example.test/bbs/messagelist_view.aspx", true, false)
      )) {
        val before = server.requestCount
        val request = Request.Builder().url(url).header("Accept", "application/json").apply {
          if (isPost) post("action=loadMore".toRequestBody())
        }.build()
        client.newCall(request).execute().use { response ->
          assertEquals(if (expectsRedirect) 302 else 200, response.code)
          assertEquals(if (expectsRedirect) login else null, response.header("Location"))
        }
        assertEquals(if (expectsRedirect) 1 else 2, server.requestCount - before)
      }
    }
  }

  @Test
  fun managedClientsShareCookieProxyDispatcherAndConnectionPoolState() {
    val first = NetworkProxyRuntime.configureManagedClient(okhttp3.OkHttpClient.Builder()).build()
    val second = NetworkProxyRuntime.configureManagedClient(okhttp3.OkHttpClient.Builder()).build()
    val reapplied = NetworkProxyRuntime.configureManagedClient(first.newBuilder()).build()

    assertTrue(first.cookieJar is com.facebook.react.modules.network.CookieJarContainer)
    assertSame(first.cookieJar, second.cookieJar)
    assertSame(first.proxySelector, second.proxySelector)
    assertSame(first.dispatcher, second.dispatcher)
    assertSame(first.connectionPool, second.connectionPool)
    assertEquals(1, reapplied.interceptors.count { it is ForumReadRequestInterceptor })
    assertEquals(1, reapplied.networkInterceptors.count { it is ForumReadClearanceInterceptor })
    assertEquals(1, reapplied.interceptors.count { it is ForumMediaRequestInterceptor })
  }

  private fun markedRead(url: String, source: String, cancelClass: String): Request =
    Request.Builder()
      .url(url)
      .header(FORUM_READ_SOURCE_HEADER, source)
      .header(FORUM_READ_CANCEL_CLASS_HEADER, cancelClass)
      .build()

  @Test
  fun regProxy012CancelsOnlyExplicitlyOwnedReadRequests() {
    val media = Request.Builder().url("https://cdn.example.invalid/first.png")
      .header(FORUM_MEDIA_SOURCE_HEADER, "linuxdo").build()
    assertTrue(isForumReadChannelRequest("linuxdo", media))
    assertFalse(isForumReadChannelRequest("nodeseek", media))
    assertFalse(isForumReadChannelRequest("linuxdo",
      media.newBuilder().tag(ImageRequestPurpose::class.java, ImageRequestPurpose.IMAGE_SAVE).build()))
    listOf(
      "nodeseek" to "https://www.nodeseek.com/read",
      "linuxdo" to "https://api.linux.do/read",
      "yaohuo" to "https://www.yaohuo.me/read",
      "v2ex" to "https://www.v2ex.com/read"
    ).forEach { (source, url) ->
      assertFalse(isForumReadChannelRequest(source, Request.Builder().url(url).head().build()))
      assertTrue(
        isForumReadChannelRequest(
          source,
          Request.Builder()
            .url(url)
            .head()
            .header(FORUM_READ_SOURCE_HEADER, source)
            .header(FORUM_READ_CANCEL_CLASS_HEADER, "content")
            .build()
        )
      )
    }
    assertFalse(isForumReadChannelRequest("nodeseek", Request.Builder().url("https://evilnodeseek.com/read").build()))
    assertFalse(
      isForumReadChannelRequest(
        "nodeseek",
        Request.Builder()
          .url("https://www.nodeseek.com/write")
          .header(FORUM_READ_SOURCE_HEADER, "nodeseek")
          .header(FORUM_READ_CANCEL_CLASS_HEADER, "content")
          .post(ByteArray(0).toRequestBody())
          .build()
      )
    )
    listOf("health", "retained").forEach { cancelClass ->
      assertFalse(
        isForumReadChannelRequest(
          "nodeseek",
          markedRead("https://www.nodeseek.com/api/account/status", "nodeseek", cancelClass)
        )
      )
    }
    assertFalse(
      isForumReadChannelRequest(
        "nodeseek",
        markedRead("https://linux.do/latest.json", "linuxdo", "content")
      )
    )
    assertTrue(
      isForumReadChannelRequest(
        "nodeseek",
        markedRead("https://www.nodeseek.com/post-1-1", "nodeseek", "content")
      )
    )
    assertTrue(
      isForumReadChannelRequest(
        "nodeseek",
        Request.Builder()
          .url("https://cdn.example.com/private-image.png")
          .header(FORUM_MEDIA_SOURCE_HEADER, "nodeseek")
          .build()
      )
    )
    assertFalse(
      isForumReadChannelRequest(
        "nodeseek",
        Request.Builder()
          .url("https://cdn.example.com/upload")
          .header(FORUM_MEDIA_SOURCE_HEADER, "nodeseek")
          .post(ByteArray(0).toRequestBody())
          .build()
      )
    )
    assertThrows(IllegalArgumentException::class.java) {
      forumReadChannelHostSuffix("arbitrary-host")
    }
  }

  @Test
  fun regProxy010ReadIntentHeadersAreStrippedAndHealthRequestsRemainRetained() {
    val captured = mutableListOf<Request>()
    val client = OkHttpClient.Builder()
      .addInterceptor(ForumReadRequestInterceptor())
      .addInterceptor { chain ->
        captured.add(chain.request())
        responseFor(chain.request())
      }
      .build()

    listOf("content", "health").forEach { cancelClass ->
      client.newCall(
        markedRead("https://www.nodeseek.com/" + cancelClass, "nodeseek", cancelClass)
      ).execute().close()
    }

    assertEquals(2, captured.size)
    captured.forEach { request ->
      assertNull(request.header(FORUM_READ_SOURCE_HEADER))
      assertNull(request.header(FORUM_READ_CANCEL_CLASS_HEADER))
      assertEquals("nodeseek", request.tag(ForumReadRequestTag::class.java)?.source)
    }
    assertTrue(isForumReadChannelRequest("nodeseek", captured[0]))
    assertFalse(isForumReadChannelRequest("nodeseek", captured[1]))
  }


  private fun awaitImageRuntimeRetirement(client: OkHttpClient) {
    val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5)
    while (!client.dispatcher.executorService.isShutdown && System.nanoTime() < deadline) Thread.sleep(25)
    assertTrue("response resources must eventually release the runtime", client.dispatcher.executorService.isShutdown)
  }

  private fun withImageServer(
    received: MutableList<String>? = null,
    peerPorts: MutableList<Int>? = null,
    action: (String) -> Unit
  ) {
    val server = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
    val executor = Executors.newCachedThreadPool()
    executor.execute {
      try {
        while (!server.isClosed) {
          val socket = server.accept()
          peerPorts?.add(socket.port)
          executor.execute {
            socket.use {
              try {
                val reader = socket.getInputStream().bufferedReader()
                val path = reader.readLine().orEmpty()
                while (true) {
                  val header = reader.readLine()
                  if (header.isNullOrEmpty()) break
                  received?.add(header)
                }
                if (path.contains("slow")) Thread.sleep(350)
                val length = if (path.contains("broken")) 50 else 5
                socket.getOutputStream().write(("HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nContent-Length: " + length + "\r\nConnection: close\r\n\r\nimage").toByteArray())
              } catch (_: IOException) { } catch (_: InterruptedException) { }
            }
          }
        }
      } catch (_: SocketException) { }
    }
    try { action("http://127.0.0.1:" + server.localPort) }
    finally { server.close(); executor.shutdownNow(); assertTrue(executor.awaitTermination(5, TimeUnit.SECONDS)) }
  }

  @Test
  fun ordinaryRequestsKeepDiagnosticIdentityAndNeverSendMarkersToServer() {
    val received = java.util.Collections.synchronizedList(mutableListOf<String>())
    val peerPorts = java.util.Collections.synchronizedList(mutableListOf<Int>())
    withImageServer(received, peerPorts) { url ->
      val client = NetworkProxyRuntime.configureManagedClient(OkHttpClient.Builder()).build()
      val request = Request.Builder().url(url)
        .header("X-WZ-Diagnostic-Session", "session-test-91830")
        .header("X-WZ-Diagnostic-Trace", "trace-91830")
        .header("X-WZ-Diagnostic-Request", "request-91830").build()
      client.newCall(request).execute().use { response ->
        assertEquals("image", response.body!!.string())
        assertEquals("request-91830", response.request.tag(RequestDiagnosticTag::class.java)?.requestId)
        assertNull(response.request.header("X-WZ-Diagnostic-Trace"))
      }
      client.newCall(request.newBuilder().header("X-WZ-Diagnostic-Request", "request-91831").build())
        .execute().use { it.body!!.string() }
      assertFalse(received.any { it.contains("X-WZ-Diagnostic", ignoreCase = true) })
      val events = NetworkProxyRuntime.readNetworkDiagnosticEvents().filter { it.fields["traceId"] == "trace-91830" }
      assertEquals(setOf("request-91830", "request-91831"), events.map { it.fields["requestId"] }.toSet())
      assertTrue(events.all { it.fields["appSessionId"] == "session-test-91830" })
      assertEquals(2, events.count { it.fields["phase"] == "call-start" })
      assertEquals(2, events.count { it.fields["phase"] == "call-end" })
      val connections = events.filter { it.fields["phase"] == "connection-acquired" }
      assertEquals(peerPorts, connections.map { it.fields["socketLocalPort"] })
      assertEquals(peerPorts, connections.map { DiagnosticJournal.safeNetworkFields(it.fields)["socketLocalPort"] })
      client.newCall(request.newBuilder().header("X-WZ-Diagnostic-Request", "private-token").build())
        .execute().use { assertNull(it.request.tag(RequestDiagnosticTag::class.java)) }
      assertFalse(received.any { it.contains("private-token") || it.contains("X-WZ-Diagnostic", ignoreCase = true) })
    }
  }

  @Test
  fun imageHeadersSurviveFragmentationAndApplyJpegOrientation() {
    val cases = mapOf(
      "47494638396120001000" to (32 to 16), // GIF89a
      "89504e470d0a1a0a0000000d4948445200000a2a00000116" to (2602 to 278),
      "524946462000000057454250565038580a000000000000001f00000f0000" to (32 to 16),
      "ffd8ffe000044142ffc000110801900258" to (600 to 400),
      // EXIF orientation 6, followed by a progressive SOF.
      "ffd8ffe1002245786966000049492a0008000000010012010300010000000600000000000000ffc200110801900258" to
        (400 to 600)
    )
    for ((hex, expected) in cases) {
      val bounds = mutableListOf<Pair<Int, Int>>()
      val probe = ImageHeaderProbe { w, h -> bounds += w to h }
      val sink = Buffer().writeUtf8("previous chunk")
      val bytes = hex.decodeHex()
      for (i in 0 until bytes.size) {
        assertTrue(bounds.isEmpty())
        probe.onRead(sink.writeByte(bytes[i].toInt()), 1)
      }
      assertEquals(hex, listOf(expected), bounds)
      probe.onRead(sink.write(bytes), bytes.size.toLong())
      assertEquals(1, bounds.size)
      assertEquals("previous chunk", sink.readUtf8(14))
      assertEquals(bytes, sink.readByteString(bytes.size.toLong()))
    }
  }

  @Test
  fun invalidOrDistantDimensionsDoNotCreateAFrameOrConsumeTheDecoderInput() {
    val tooFar = Buffer().writeShort(0xffd8)
    repeat(2) { tooFar.writeShort(0xffe2).writeShort(65535).write(ByteArray(65533)) }
    tooFar.write("ffc000110801900258".decodeHex())
    for (data in listOf(
      tooFar,
      Buffer().write("ffd8ffe10000ffc000110801900258".decodeHex()),
      Buffer().write("47494638396100000000".decodeHex()),
      Buffer().writeUtf8("<html>sign-in required</html>")
    )) {
      val probe = ImageHeaderProbe { _, _ -> throw AssertionError("invalid image dimensions") }
      val input = data.snapshot()
      probe.onRead(data, data.size)
      assertEquals(input, data.readByteString())
    }
  }

  @Test
  fun bothImageLoadersReportBoundsBeforeTheServerSendsTheRestOfTheImage() {
    val header = Buffer()
      .writeInt(0x89504e47.toInt()).writeInt(0x0d0a1a0a).writeInt(13).writeUtf8("IHDR")
      .writeInt(32).writeInt(16).readByteArray()
    val tail = ByteArray(3000) { it.toByte() }
    for (factory in listOf(NetworkProxyRuntime.imageCallFactory, NetworkProxyRuntime.frescoCallFactory)) {
      val sent = CountDownLatch(1)
      val events = mutableListOf<String>()
      val previous = NetworkProxyRuntime.imageDimensionListener.getAndSet { session, trace, width, height ->
        events.add("$session/$trace/$width/$height")
        sent.countDown()
      }
      try {
        openLoopbackServer().use { server ->
          val worker = Executors.newSingleThreadExecutor()
          val done = worker.submit {
            server.accept().use { socket ->
              socket.readHttpRequestHeaders(timeoutMs = 3000)
              val out = socket.getOutputStream()
              out.write(("HTTP/1.1 200 OK\r\nContent-Length: " + (header.size + tail.size) +
                "\r\nContent-Type: image/png\r\nConnection: close\r\n\r\n").toByteArray())
              out.write(header)
              out.flush()
              if (sent.await(3, TimeUnit.SECONDS)) out.write(tail)
            }
          }
          try {
            val request = Request.Builder().url("http://127.0.0.1:${server.localPort}/photo")
              .header("X-WZ-Image-Trace", "trace-834").header("X-WZ-Image-Session", "session-test-834").build()
            factory.newCall(request).execute().use { response ->
              val source = response.body!!.source()
              assertArrayEquals(header, source.readByteArray(header.size.toLong()))
              assertEquals(listOf("session-test-834/trace-834/32/16"), events)
              assertArrayEquals(tail, source.readByteArray())
              assertEquals(1, events.size)
            }
            done.get(5, TimeUnit.SECONDS)
          } finally {
            worker.shutdownNow()
          }
        }
      } finally {
        NetworkProxyRuntime.imageDimensionListener.set(previous)
      }
    }
  }

  @Test
  fun imageDiagnosticsCorrelateConsumersAndStripPrivateMarkersBeforeTransport() {
    val received = java.util.Collections.synchronizedList(mutableListOf<String>())
    withImageServer(received) { url ->
      val request = Request.Builder().url(url)
        .header("X-WZ-Image-Trace", "trace-91827")
        .header("X-WZ-Image-Ref", "media-91827")
        .header("X-WZ-Image-Session", "session-test-91827")
        .build()
      NetworkProxyRuntime.frescoCallFactory.newCall(request).execute().use { assertEquals("image", it.body!!.string()) }
      NetworkProxyRuntime.imageCallFactory.newCall(request.newBuilder()
        .tag(ImageRequestPurpose::class.java, ImageRequestPurpose.SVG_PROBE).build())
        .execute().use { assertEquals("image", it.body!!.string()) }
      assertFalse(received.any { it.contains("X-WZ-Image", ignoreCase = true) })
      val events = NetworkProxyRuntime.readNetworkDiagnosticEvents().filter { it.fields["imageTraceId"] == "trace-91827" }
      assertEquals(setOf("fresco", "svg-probe"), events.map { it.fields["imageConsumer"] }.toSet())
      assertEquals(2, events.count { it.fields["phase"] == "image-lease-released" })
      assertEquals(2, events.count { it.fields["phase"] == "response-headers" && it.fields["imageContentType"] == "image" })
      assertTrue(events.any { it.fields["phase"] == "response-body-end" && it.fields["byteCount"] == 5L })
      assertTrue(events.all { it.fields["mediaRef"] == "media-91827" && it.fields["imageSessionId"] == "session-test-91827" })
    }
    val invalid = imageDiagnosticRequest(Request.Builder().url("https://example.com/")
      .header("X-WZ-Image-Trace", "secret-url-cookie").header("X-WZ-Image-Ref", "secret").build(), true)
    assertNull(invalid.tag(ImageDiagnosticTag::class.java)!!.traceId)
    assertNull(invalid.tag(ImageDiagnosticTag::class.java)!!.mediaRef)
  }

  @Test
  fun glideDiagnosticMetadataReachesBothLoadersWithoutBecomingRequestHeaders() {
    for (wrapped in listOf(false, true)) {
      val model = object : expo.modules.image.okhttp.GlideUrlWithDiagnosticHeaders(
        "https://images.example.test/a.png", object : Headers { override fun getHeaders() = emptyMap<String, String>() },
        mapOf("x-wz-image-trace" to "trace-91829", "X-WZ-Image-Ref" to "media-91829", "X-WZ-Image-Session" to "session-test-91829")
      ) { override fun toStringUrl() = "https://images.example.test/a.png" }
      val factory = ControllableGlideCallFactory()
      val fetcher = if (wrapped) CloseSafeGlideUrlWrapperLoader(factory).buildLoadData(GlideUrlWrapper(model), 48, 48, Options()).fetcher
        else CloseSafeGlideUrlLoader(factory).buildLoadData(model, 48, 48, Options()).fetcher
      fetcher.loadData(Priority.NORMAL, RecordingGlideCallback())
      val request = factory.latest.request()
      assertNull(request.header("X-WZ-Image-Trace"))
      assertNull(request.header("X-WZ-Image-Ref"))
      assertNull(request.header("X-WZ-Image-Session"))
      val normalized = imageDiagnosticRequest(request, true)
      assertEquals(ImageDiagnosticTag("trace-91829", "media-91829", "session-test-91829", "glide"), normalized.tag(ImageDiagnosticTag::class.java))
      fetcher.cancel(); fetcher.cleanup()
    }
  }

  @Test
  fun rejectedImageExecutionRecordsOneFailureAndReleasesItsLease() {
    val client = NetworkProxyRuntime.imageClientForTests()
    val generation = NetworkProxyRuntime.currentReadNetworkGeneration()
    client.dispatcher.executorService.shutdown()
    try {
      val done = CountDownLatch(1)
      val call = NetworkProxyRuntime.frescoCallFactory.newCall(Request.Builder().url("https://example.com/image")
        .header("X-WZ-Image-Trace", "trace-91828").build())
      call.enqueue(object : Callback {
        override fun onFailure(call: Call, error: IOException) { done.countDown() }
        override fun onResponse(call: Call, response: Response) { response.close(); done.countDown() }
      })
      assertTrue(done.await(5, TimeUnit.SECONDS))
      val events = NetworkProxyRuntime.readNetworkDiagnosticEvents().filter { it.fields["imageTraceId"] == "trace-91828" }
      val failed = events.single { it.fields["phase"] == "image-call-failed" }
      assertEquals("executor_rejected", failed.fields["imageFailure"])
      assertEquals(generation, failed.fields["generation"])
      assertEquals(1, events.count { it.fields["phase"] == "image-lease-released" })
    } finally { NetworkProxyRuntime.recoverForumReadChannel("linuxdo") }
  }

  @Test
  fun imageExecutionIsClaimedBeforeWaitingForTheRuntimeLock() {
    val field = NetworkProxyRuntime::class.java.getDeclaredField("lock").apply { isAccessible = true }
    val runtimeLock = field.get(NetworkProxyRuntime)
    for (factory in listOf(NetworkProxyRuntime.imageCallFactory, NetworkProxyRuntime.frescoCallFactory)) {
      val call = factory.newCall(Request.Builder().url("https://images.example.test/canceled").build())
      call.cancel()
      val failure = AtomicReference<Throwable>()
      val worker = Thread {
        try { call.execute().close() } catch (error: Throwable) { failure.set(error) }
      }
      try {
        synchronized(runtimeLock) {
          worker.start()
          val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(2)
          while (worker.state != Thread.State.BLOCKED && System.nanoTime() < deadline) Thread.yield()
          assertEquals(Thread.State.BLOCKED, worker.state)
          assertTrue(worker.stackTrace.any {
            it.className == "com.wz.reader.NetworkProxyRuntime\$RuntimeImageCall" && it.methodName == "start"
          })
          assertTrue("execute must claim this Call before waiting for a different runtime operation", call.isExecuted())
        }
      } finally { worker.join(2_000) }
      assertFalse(worker.isAlive)
      assertTrue(failure.get() is IOException)
    }
  }

  @Test
  fun preparedImageCallsExecuteOnCurrentRuntimeAndClonesExecuteIndependently() = withImageServer { url ->
    for (factory in listOf(NetworkProxyRuntime.imageCallFactory, NetworkProxyRuntime.frescoCallFactory)) {
      val before = NetworkProxyRuntime.imageClientForTests()
      val call = factory.newCall(Request.Builder().url(url).build())
      assertFalse(call.isExecuted())
      NetworkProxyRuntime.recoverForumReadChannel("linuxdo")
      awaitImageRuntimeRetirement(before)
      call.execute().use { assertEquals("image", it.body!!.string()) }
      assertTrue(call.isExecuted())
      assertThrows(IllegalStateException::class.java) { call.execute() }
      call.cancel()
      assertTrue("closing the response must not discard later cancellation", call.isCanceled())
      call.clone().execute().use { assertEquals("image", it.body!!.string()) }
    }
  }

  @Test
  fun responseStreamLeaseSurvivesHeadersAndTwoRotationsUntilEofOrClose() = withImageServer { url ->
    for (closeOnly in listOf(false, true)) {
      val before = NetworkProxyRuntime.imageClientForTests()
      val call = NetworkProxyRuntime.imageCallFactory.newCall(Request.Builder().url(url).build())
      val response = AtomicReference<Response>()
      val headers = CountDownLatch(1)
      val callbacks = AtomicInteger()
      call.enqueue(object : Callback {
        override fun onResponse(call: Call, value: Response) { callbacks.incrementAndGet(); response.set(value); headers.countDown() }
        override fun onFailure(call: Call, error: IOException) { callbacks.incrementAndGet(); headers.countDown() }
      })
      assertTrue(headers.await(5, TimeUnit.SECONDS))
      val body = requireNotNull(response.get()).body!!
      try {
        NetworkProxyRuntime.recoverForumReadChannel("linuxdo")
        NetworkProxyRuntime.recoverForumReadChannel("linuxdo")
        Thread.sleep(650)
        assertFalse(before.dispatcher.executorService.isShutdown)
        if (closeOnly) { call.cancel(); assertFalse(before.dispatcher.executorService.isShutdown); body.close() }
        else assertEquals("image", body.string())
        awaitImageRuntimeRetirement(before)
        assertEquals(1, callbacks.get())
      } finally { body.close(); body.close() }
    }
  }

  @Test
  fun imageReadFailureAndPreExecutionCancelReleaseWithoutDuplicateCallbacks() = withImageServer { url ->
    val before = NetworkProxyRuntime.imageClientForTests()
    val broken = NetworkProxyRuntime.imageCallFactory.newCall(Request.Builder().url(url + "/broken").build())
    val response = broken.execute()
    NetworkProxyRuntime.recoverForumReadChannel("linuxdo")
    assertThrows(IOException::class.java) { response.body!!.string() }
    response.close()
    val canceled = NetworkProxyRuntime.frescoCallFactory.newCall(Request.Builder().url(url).build())
    canceled.cancel()
    assertTrue(canceled.isCanceled())
    assertThrows(IOException::class.java) { canceled.execute() }
    canceled.clone().execute().close()
    awaitImageRuntimeRetirement(before)
  }

  @Test
  fun imageCallsPreserveCustomTimeoutAndDeadlineAcrossDeferredExecution() = withImageServer { url ->
    for (deadline in listOf(false, true)) {
      val call = NetworkProxyRuntime.imageCallFactory.newCall(Request.Builder().url(url + "/slow").build())
      if (deadline) call.timeout().deadline(75, TimeUnit.MILLISECONDS)
      else call.timeout().timeout(75, TimeUnit.MILLISECONDS)
      NetworkProxyRuntime.recoverForumReadChannel("linuxdo")
      assertThrows(IOException::class.java) { call.execute().close() }
    }
  }

  @Test
  fun imageOwnershipCancellationIncludesStreamsButKeepsOtherSourcesAlive() = withImageServer { url ->
    val before = NetworkProxyRuntime.imageClientForTests()
    val same = NetworkProxyRuntime.imageCallFactory.newCall(Request.Builder().url(url)
      .header(FORUM_MEDIA_SOURCE_HEADER, "linuxdo").header("User-Agent", "fixture-provider-identity").build())
    val other = NetworkProxyRuntime.frescoCallFactory.newCall(Request.Builder().url(url)
      .header(FORUM_MEDIA_SOURCE_HEADER, "nodeseek").header("User-Agent", "fixture-provider-identity").build())
    val sameResponse = same.execute()
    val otherResponse = other.execute()
    try {
      NetworkProxyRuntime.recoverForumReadChannel("linuxdo")
      assertTrue(same.isCanceled())
      assertFalse(other.isCanceled())
      Thread.sleep(500)
      assertFalse(before.dispatcher.executorService.isShutdown)
      assertEquals("image", otherResponse.body!!.string())
    } finally { sameResponse.close(); otherResponse.close() }
    awaitImageRuntimeRetirement(before)
  }

  @Test
  fun otherSourceImageCanEnterTheNetworkAfterRuntimeRotation() = withImageServer { url ->
    val field = NetworkProxyRuntime::class.java.getDeclaredField("baseClientTemplate").apply { isAccessible = true }
    val original = field.get(NetworkProxyRuntime) as OkHttpClient
    val started = CountDownLatch(1)
    val proceed = CountDownLatch(1)
    val executor = Executors.newSingleThreadExecutor()
    field.set(NetworkProxyRuntime, original.newBuilder().eventListener(object : okhttp3.EventListener() {
      override fun callStart(call: Call) { started.countDown(); check(proceed.await(5, TimeUnit.SECONDS)) }
    }).build())
    NetworkProxyRuntime.recoverForumReadChannel("linuxdo")
    val call = NetworkProxyRuntime.imageCallFactory.newCall(Request.Builder().url(url)
      .header(FORUM_MEDIA_SOURCE_HEADER, "nodeseek").header("User-Agent", "fixture-provider-identity").build())
    try {
      val result = executor.submit<String> { call.execute().use { it.body!!.string() } }
      assertTrue(started.await(5, TimeUnit.SECONDS))
      NetworkProxyRuntime.recoverForumReadChannel("linuxdo")
      assertFalse(call.isCanceled())
      proceed.countDown()
      assertEquals("image", result.get(5, TimeUnit.SECONDS))
    } finally {
      proceed.countDown(); call.cancel(); executor.shutdownNow()
      field.set(NetworkProxyRuntime, original)
      NetworkProxyRuntime.recoverForumReadChannel("linuxdo")
    }
  }

  @Test
  fun switchingCancelsRegisteredImageBeforeDispatcherEnqueueWithoutLosingItsLease() = withImageServer { url ->
    val field = NetworkProxyRuntime::class.java.getDeclaredField("baseClientTemplate").apply { isAccessible = true }
    val original = field.get(NetworkProxyRuntime) as OkHttpClient
    val started = CountDownLatch(1)
    val proceed = CountDownLatch(1)
    val terminal = CountDownLatch(1)
    val callbacks = AtomicInteger()
    val executor = Executors.newSingleThreadExecutor()
    field.set(NetworkProxyRuntime, original.newBuilder().eventListener(object : okhttp3.EventListener() {
      override fun callStart(call: Call) { started.countDown(); check(proceed.await(5, TimeUnit.SECONDS)) }
    }).build())
    NetworkProxyRuntime.recoverForumReadChannel("linuxdo")
    val before = NetworkProxyRuntime.imageClientForTests()
    val call = NetworkProxyRuntime.imageCallFactory.newCall(Request.Builder().url(url)
      .header(FORUM_MEDIA_SOURCE_HEADER, "linuxdo").header("User-Agent", "fixture-provider-identity").build())
    try {
      val enqueued = executor.submit {
        call.enqueue(object : Callback {
          override fun onFailure(call: Call, error: IOException) { callbacks.incrementAndGet(); terminal.countDown() }
          override fun onResponse(call: Call, response: Response) { response.close(); callbacks.addAndGet(100); terminal.countDown() }
        })
      }
      assertTrue(started.await(5, TimeUnit.SECONDS))
      assertEquals(0, before.dispatcher.runningCallsCount())
      NetworkProxyRuntime.recoverForumReadChannel("linuxdo")
      assertTrue(call.isCanceled())
      call.cancel()
      Thread.sleep(500)
      assertFalse("cancel cannot retire a call still entering enqueue", before.dispatcher.executorService.isShutdown)
      proceed.countDown()
      enqueued.get(5, TimeUnit.SECONDS)
      assertTrue(terminal.await(5, TimeUnit.SECONDS))
      assertEquals(1, callbacks.get())
      awaitImageRuntimeRetirement(before)
    } finally {
      proceed.countDown(); call.cancel(); executor.shutdownNow()
      field.set(NetworkProxyRuntime, original)
      NetworkProxyRuntime.recoverForumReadChannel("linuxdo")
    }
  }

  @Test
  fun retainedGlideLoaderLoadsUncachedImageAfterRetirement() = withImageServer { url ->
    val before = NetworkProxyRuntime.imageClientForTests()
    val loader = CloseSafeGlideUrlLoader(NetworkProxyRuntime.imageCallFactory)
    val wrapperLoader = CloseSafeGlideUrlWrapperLoader(NetworkProxyRuntime.imageCallFactory)
    NetworkProxyRuntime.recoverForumReadChannel("linuxdo")
    awaitImageRuntimeRetirement(before)
    val model = object : GlideUrl(url, object : Headers { override fun getHeaders() = emptyMap<String, String>() }) {
      override fun toStringUrl() = url
    }
    val fetchers = listOf(
      loader.buildLoadData(model, 100, 100, Options()).fetcher,
      wrapperLoader.buildLoadData(GlideUrlWrapper(model), 100, 100, Options()).fetcher
    )
    for (fetcher in fetchers) {
      val completed = CountDownLatch(1)
      val result = AtomicReference<String>()
      val failure = AtomicReference<Exception>()
      try {
        fetcher.loadData(Priority.NORMAL, object : DataFetcher.DataCallback<InputStream> {
          override fun onDataReady(data: InputStream?) {
            try { result.set(data?.bufferedReader()?.readText()) } finally { completed.countDown() }
          }
          override fun onLoadFailed(error: Exception) { failure.set(error); completed.countDown() }
        })
        assertTrue(completed.await(5, TimeUnit.SECONDS))
        assertNull("retained production loader failed: " + failure.get(), failure.get())
        assertEquals("image", result.get())
      } finally { fetcher.cleanup() }
    }
  }

  private fun OkHttpClient.Builder.holdResponse(started: CountDownLatch, release: CountDownLatch) =
    addInterceptor { chain ->
      started.countDown()
      release.await(5, TimeUnit.SECONDS)
      responseFor(chain.request())
    }

  private fun completionCallback(completed: CountDownLatch) = object : Callback {
    override fun onFailure(call: Call, error: IOException) {
      completed.countDown()
    }

    override fun onResponse(call: Call, response: Response) {
      response.close()
      completed.countDown()
    }
  }

  @Test
  fun regProxy010PublishesFreshRuntimeBeforeCanceledOldCallReleases() {
    val expectedGeneration = NetworkProxyRuntime.currentReadNetworkGeneration()
    val before = NetworkProxyRuntime.configureManagedClient(OkHttpClient.Builder()).build()
    val mediaBefore = NetworkProxyRuntime.configureMediaClient(OkHttpClient.Builder()).build()
    val imageBefore = NetworkProxyRuntime.imageClientForTests()
    val dispatcher = before.dispatcher
    val previousMaxRequests = dispatcher.maxRequests
    val previousMaxRequestsPerHost = dispatcher.maxRequestsPerHost
    val started = CountDownLatch(3)
    val release = CountDownLatch(1)
    val completed = CountDownLatch(6)
    val forumClient = NetworkProxyRuntime.configureManagedClient(OkHttpClient.Builder())
      .holdResponse(started, release)
      .build()
    val activeMediaClient = NetworkProxyRuntime.configureMediaClient(OkHttpClient.Builder())
      .holdResponse(started, release)
      .build()
    val calls = listOf(
      forumClient.newCall(
        markedRead("https://www.nodeseek.com/running", "nodeseek", "content")
      ),
      forumClient.newCall(
        markedRead("https://www.nodeseek.com/queued", "nodeseek", "content")
      ),
      activeMediaClient.newCall(
        Request.Builder()
          .url("https://cdn.example.com/running-image.png")
          .header(FORUM_MEDIA_SOURCE_HEADER, "nodeseek").header("User-Agent", "fixture-provider-identity")
          .header("Accept", "image/avif,image/webp,image/*,*/*;q=0.8")
          .build()
      ),
      forumClient.newCall(
        Request.Builder()
          .url("https://www.nodeseek.com/write")
          .post(ByteArray(0).toRequestBody())
          .build()
      ),
      forumClient.newCall(Request.Builder().url("https://linux.do/unrelated").build()),
      forumClient.newCall(
        markedRead("https://www.nodeseek.com/api/account/status", "nodeseek", "health")
      )
    )
    val callback = completionCallback(completed)

    try {
      dispatcher.maxRequests = 3
      dispatcher.maxRequestsPerHost = 1
      calls.forEach { call -> call.enqueue(callback) }
      assertTrue(started.await(5, TimeUnit.SECONDS))

      val recovery = NetworkProxyRuntime.recoverForumReadChannel("nodeseek", expectedGeneration)
      val after = NetworkProxyRuntime.configureManagedClient(OkHttpClient.Builder()).build()
      val mediaAfter = NetworkProxyRuntime.configureMediaClient(OkHttpClient.Builder()).build()
      val imageAfter = NetworkProxyRuntime.imageClientForTests()

      assertTrue(recovery.rotated)
      assertEquals(expectedGeneration, recovery.previousGeneration)
      assertEquals(expectedGeneration + 1L, recovery.generation)
      assertEquals(1, recovery.canceledQueued)
      assertEquals(2, recovery.canceledRunning)
      assertTrue(calls[0].isCanceled())
      assertTrue(calls[1].isCanceled())
      assertTrue(calls[2].isCanceled())
      assertFalse(calls[3].isCanceled())
      assertFalse(calls[4].isCanceled())
      assertFalse(calls[5].isCanceled())
      assertSame(before.cookieJar, after.cookieJar)
      assertNotSame(before.proxySelector, after.proxySelector)
      assertNotSame(before.dispatcher, after.dispatcher)
      assertNotSame(before.connectionPool, after.connectionPool)
      assertNotSame(mediaBefore.connectionPool, mediaAfter.connectionPool)
      assertNotSame(imageBefore, imageAfter)

      release.countDown()
      assertTrue(completed.await(5, TimeUnit.SECONDS))
      val drainDeadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5)
      while (!dispatcher.executorService.isShutdown && System.nanoTime() < drainDeadline) {
        Thread.sleep(25)
      }
      assertTrue("retired runtime must drain after its late calls release", dispatcher.executorService.isShutdown)
      val afterLateRelease = NetworkProxyRuntime.configureManagedClient(OkHttpClient.Builder()).build()
      assertSame(after.dispatcher, afterLateRelease.dispatcher)
      assertSame(after.connectionPool, afterLateRelease.connectionPool)
    } finally {
      release.countDown()
      calls.forEach { call -> call.cancel() }
      dispatcher.maxRequests = previousMaxRequests
      dispatcher.maxRequestsPerHost = previousMaxRequestsPerHost
    }
  }

  @Test
  fun aRetiringRuntimeKeepsOnlyOnePendingCheckWhileSeveralLeasesFinish() {
    val executorField = NetworkProxyRuntime::class.java.getDeclaredField("runtimeLifecycleExecutor")
    executorField.isAccessible = true
    val executor = executorField.get(NetworkProxyRuntime) as ScheduledThreadPoolExecutor
    val running = CountDownLatch(1)
    val proceed = CountDownLatch(1)
    executor.execute {
      running.countDown()
      proceed.await(5, TimeUnit.SECONDS)
    }
    val generation = NetworkProxyRuntime.currentReadNetworkGeneration()
    val leasedClient = ReadNetworkVideoClientRegistry.clientForGeneration(generation.toString())
    val shortLeases = 8
    try {
      assertTrue(running.await(5, TimeUnit.SECONDS))
      val pendingBefore = executor.queue.size
      repeat(shortLeases + 1) {
        assertTrue(NetworkProxyRuntime.retainReadNetworkGeneration(generation).retained)
      }
      assertTrue(NetworkProxyRuntime.recoverForumReadChannel("nodeseek", generation).rotated)
      repeat(shortLeases) { assertTrue(NetworkProxyRuntime.releaseReadNetworkGeneration(generation)) }
      assertEquals(1, executor.queue.size - pendingBefore)
      assertSame(leasedClient, ReadNetworkVideoClientRegistry.clientForGeneration(generation.toString()))
    } finally {
      repeat(shortLeases + 1) { NetworkProxyRuntime.releaseReadNetworkGeneration(generation) }
      proceed.countDown()
    }
    val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5)
    while (ReadNetworkVideoClientRegistry.clientForGeneration(generation.toString()) != null &&
      System.nanoTime() < deadline) Thread.sleep(25)
    assertNull(ReadNetworkVideoClientRegistry.clientForGeneration(generation.toString()))
  }

  @Test
  fun regProxy010KeepsHealthyVideoRuntimeAliveUntilItsOwnerReleasesTheLease() {
    val expectedGeneration = NetworkProxyRuntime.currentReadNetworkGeneration()
    val leasedClient = ReadNetworkVideoClientRegistry.clientForGeneration(expectedGeneration.toString())
    assertNotNull(leasedClient)
    val started = CountDownLatch(1)
    val release = CountDownLatch(1)
    val mediaClient = NetworkProxyRuntime.configureMediaClient(OkHttpClient.Builder())
      .holdResponse(started, release)
      .build()
    val oldDispatcher = mediaClient.dispatcher
    val completed = CountDownLatch(1)
    val videoCall = mediaClient.newCall(
      Request.Builder()
        .url("https://cdn.example.com/healthy-video.mp4")
        .header(FORUM_MEDIA_SOURCE_HEADER, "nodeseek").header("User-Agent", "fixture-provider-identity")
        .header(FORUM_MEDIA_KIND_HEADER, "video")
        .header("Accept", "video/mp4,video/*,*/*;q=0.8")
        .build()
    )
    assertTrue(NetworkProxyRuntime.retainReadNetworkGeneration(expectedGeneration).retained)
    try {
      videoCall.enqueue(completionCallback(completed))
      assertTrue(started.await(5, TimeUnit.SECONDS))

      val recovery = NetworkProxyRuntime.recoverForumReadChannel("nodeseek", expectedGeneration)
      assertTrue(recovery.rotated)
      assertSame(
        "the retained player generation must still resolve its exact client after publication",
        leasedClient,
        ReadNetworkVideoClientRegistry.clientForGeneration(expectedGeneration.toString())
      )
      assertNotSame(
        leasedClient,
        ReadNetworkVideoClientRegistry.clientForGeneration(recovery.generation.toString())
      )
      assertFalse(videoCall.isCanceled())
      assertEquals(0, recovery.canceledQueued)
      assertEquals(0, recovery.canceledRunning)
      release.countDown()
      assertTrue(completed.await(5, TimeUnit.SECONDS))
      Thread.sleep(500)
      assertFalse("a retained healthy player still owns the old runtime", oldDispatcher.executorService.isShutdown)

      assertTrue(NetworkProxyRuntime.releaseReadNetworkGeneration(expectedGeneration))
      val drainDeadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5)
      while (!oldDispatcher.executorService.isShutdown && System.nanoTime() < drainDeadline) {
        Thread.sleep(25)
      }
      assertTrue("the old runtime retires after its healthy player is released", oldDispatcher.executorService.isShutdown)
      assertNull(ReadNetworkVideoClientRegistry.clientForGeneration(expectedGeneration.toString()))
    } finally {
      release.countDown()
      videoCall.cancel()
      NetworkProxyRuntime.releaseReadNetworkGeneration(expectedGeneration)
    }
  }

  @Test
  fun regProxy010RejectsAStaleGenerationWhenANewVideoOwnerAcquiresItsLease() {
    val staleGeneration = NetworkProxyRuntime.currentReadNetworkGeneration()
    val recovery = NetworkProxyRuntime.recoverForumReadChannel("nodeseek", staleGeneration)
    assertTrue(recovery.rotated)

    val staleLease = NetworkProxyRuntime.retainReadNetworkGeneration(staleGeneration)
    assertFalse(staleLease.retained)
    assertEquals(recovery.generation, staleLease.generation)

    val currentLease = NetworkProxyRuntime.retainReadNetworkGeneration(staleLease.generation)
    assertTrue(currentLease.retained)
    assertEquals(recovery.generation, currentLease.generation)
    assertTrue(NetworkProxyRuntime.releaseReadNetworkGeneration(currentLease.generation))
  }

  @Test
  fun aWaitingCronetLookupObservesTheRoutePublishedByTheInterveningSwitch() {
    val current = NetworkProxyRuntime::class.java.getDeclaredField("currentGeneration").apply { isAccessible = true }.get(NetworkProxyRuntime)
    val cacheLock = current.javaClass.getDeclaredField("cronetLock").apply { isAccessible = true }.get(current)
    val generation = NetworkProxyRuntime.currentReadNetworkGeneration()
    val thread = AtomicReference<Thread>()
    val worker = Executors.newSingleThreadExecutor { action -> Thread(action).also(thread::set) }
    try {
      for (blocked in listOf(false, true)) {
        NetworkProxyRuntime.setLocalProxyPort(null)
        val route = AtomicReference<Proxy?>()
        val result = synchronized(cacheLock) {
          val pending = worker.submit<CronetMediaTransportHandle> {
            NetworkProxyRuntime.cronetMediaTransport(generation) { revision, proxy ->
              route.set(proxy)
              object : CronetMediaTransportHandle {
                override val generation = revision
                override fun execute(request: Request, outerCall: Call): Response? = null
                override fun activeCallsCount() = 0
                override fun retire(cancelActive: Boolean) = Unit
              }
            }
          }
          val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(3)
          while (thread.get()?.let { it.state == Thread.State.BLOCKED && it.stackTrace.any { frame ->
            frame.methodName == "currentCronetMediaTransport"
          } } != true) {
            check(System.nanoTime() < deadline) { "lookup never reached the held Cronet cache lock" }
            Thread.yield()
          }
          if (blocked) NetworkProxyRuntime.blockNetworkRequests() else NetworkProxyRuntime.setLocalProxyPort(18531)
          pending
        }
        val published = result.get(3, TimeUnit.SECONDS)
        val endpoint = route.get()?.address() as? InetSocketAddress
        assertNotNull("a lookup delayed across the switch must never cache direct access", endpoint)
        assertEquals(if (blocked) 9 else 18531, endpoint!!.port)
        assertEquals(NetworkProxyRuntime.currentMediaTransportGeneration(), published.generation)
        assertSame(published, NetworkProxyRuntime.cronetMediaTransport(generation) { _, _ -> error("expected cached handle") })
      }
    } finally {
      NetworkProxyRuntime.blockNetworkRequests()
      worker.shutdownNow()
    }
  }

  @Test
  fun resettingTheCronetCacheRetiresItsHandleAndAllowsReplacement() {
    NetworkProxyRuntime.setLocalProxyPort(null)
    val expectedGeneration = NetworkProxyRuntime.currentReadNetworkGeneration()
    val retired = mutableListOf<Pair<Long, Boolean>>()
    fun transport(id: Long): CronetMediaTransportHandle = object : CronetMediaTransportHandle {
      override val generation = expectedGeneration * 1_000_000L + id

      override fun execute(request: Request, outerCall: Call): Response? = null

      override fun activeCallsCount(): Int = 0

      override fun retire(cancelActive: Boolean) {
        retired += id to cancelActive
      }
    }
    val first = transport(1)
    val second = transport(2)
    try {
      assertTrue(NetworkProxyRuntime.installCronetMediaTransportForTests(expectedGeneration, first))
      assertFalse(NetworkProxyRuntime.installCronetMediaTransportForTests(expectedGeneration, second))
      assertTrue(retired.isEmpty())
      NetworkProxyRuntime.setLocalProxyPort(null)
      assertEquals(listOf(1L to true), retired)
      assertEquals(expectedGeneration, NetworkProxyRuntime.currentReadNetworkGeneration())
      assertTrue(NetworkProxyRuntime.installCronetMediaTransportForTests(expectedGeneration, second))
    } finally {
      NetworkProxyRuntime.blockNetworkRequests()
    }
  }

  @Test
  fun regProxy010TreatsAnActiveCronetBodyAsOutstandingRuntimeWork() {
    val expectedGeneration = NetworkProxyRuntime.currentReadNetworkGeneration()
    val activeBodies = AtomicInteger(1)
    val retireCalls = AtomicInteger(0)
    val retiredWithCancellation = AtomicBoolean(true)
    val transport = object : CronetMediaTransportHandle {
      override val generation = expectedGeneration * 1_000_000L

      override fun execute(request: Request, outerCall: Call): Response? = null

      override fun activeCallsCount(): Int = activeBodies.get()

      override fun retire(cancelActive: Boolean) {
        retiredWithCancellation.set(cancelActive)
        retireCalls.incrementAndGet()
      }
    }
    assertTrue(NetworkProxyRuntime.installCronetMediaTransportForTests(expectedGeneration, transport))
    val oldDispatcher = NetworkProxyRuntime.configureMediaClient(OkHttpClient.Builder()).build().dispatcher

    val recovery = NetworkProxyRuntime.recoverForumReadChannel("nodeseek", expectedGeneration)
    assertTrue(recovery.rotated)
    Thread.sleep(500)
    assertFalse("an open Cronet body must keep its runtime alive", oldDispatcher.executorService.isShutdown)
    assertEquals(0, retireCalls.get())

    activeBodies.set(0)
    val drainDeadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5)
    while (!oldDispatcher.executorService.isShutdown && System.nanoTime() < drainDeadline) {
      Thread.sleep(25)
    }
    assertTrue("the runtime retires after its Cronet body closes", oldDispatcher.executorService.isShutdown)
    assertEquals(1, retireCalls.get())
    assertFalse("normal generation retirement must not cancel an active Cronet call", retiredWithCancellation.get())
  }

  @Test
  fun regProxy010RejectsInvalidRecoveryTraceAndGenerationValues() {
    assertEquals("trace-42", requireReadNetworkTraceIdentity("trace-42"))
    listOf("", " trace-42 ", "trace-0", "trace-01", "trace-12345678901", "native/raw", "xyz").forEach { value ->
      assertThrows(IllegalArgumentException::class.java) {
        requireReadNetworkTraceIdentity(value)
      }
    }
    val generationBeforeInvalidTrace = NetworkProxyRuntime.currentReadNetworkGeneration()
    assertThrows(IllegalArgumentException::class.java) {
      NetworkProxyRuntime.recoverForumReadChannel("nodeseek", generationBeforeInvalidTrace, " trace-42 ")
    }
    assertEquals(generationBeforeInvalidTrace, NetworkProxyRuntime.currentReadNetworkGeneration())
    assertEquals(42L, requireReadNetworkGeneration(42.0))
    listOf(Double.NaN, Double.POSITIVE_INFINITY, -1.0, 1.5, Double.MAX_VALUE).forEach { value ->
      assertThrows(IllegalArgumentException::class.java) {
        requireReadNetworkGeneration(value)
      }
    }
  }

  @Test
  fun regProxy010RecordsIntentBeforePublishingTheRuntime() {
    val traceIdentity = "abc12345"
    val before = NetworkProxyRuntime.readNetworkDiagnosticEvents().size

    NetworkProxyRuntime.recoverForumReadChannel(
      "nodeseek",
      NetworkProxyRuntime.currentReadNetworkGeneration(),
      traceIdentity
    )

    val phases = NetworkProxyRuntime.readNetworkDiagnosticEvents()
      .drop(before)
      .filter { event -> event.fields["traceIdentity"] == traceIdentity }
      .map { event -> event.fields["phase"] }
    assertEquals(listOf("intent", "publish", "cancel"), phases.take(3))
  }

  @Test
  fun regProxy010RecordsTheTerminalOnlyAfterJsApplyIsAcknowledgedAndTheOldRuntimeDrains() {
    val traceIdentity = "trace-4242"
    val before = NetworkProxyRuntime.readNetworkDiagnosticEvents().size
    val previousGeneration = NetworkProxyRuntime.currentReadNetworkGeneration()
    val recovery = NetworkProxyRuntime.recoverForumReadChannel(
      "nodeseek",
      previousGeneration,
      traceIdentity
    )
    assertTrue(recovery.rotated)

    Thread.sleep(500)
    assertFalse(NetworkProxyRuntime.readNetworkDiagnosticEvents().drop(before).any { event ->
      event.fields["traceIdentity"] == traceIdentity && event.fields["phase"] == "finish"
    })
    assertTrue(
      NetworkProxyRuntime.acknowledgeReadNetworkRuntimeApply(
        traceIdentity,
        recovery.previousGeneration,
        recovery.generation
      )
    )

    val finishDeadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5)
    while (
      NetworkProxyRuntime.readNetworkDiagnosticEvents().drop(before).none { event ->
        event.fields["traceIdentity"] == traceIdentity && event.fields["phase"] == "finish"
      } && System.nanoTime() < finishDeadline
    ) {
      Thread.sleep(25)
    }
    val terminal = NetworkProxyRuntime.readNetworkDiagnosticEvents().drop(before).filter { event ->
      event.fields["traceIdentity"] == traceIdentity && event.fields["phase"] == "finish"
    }
    assertEquals(1, terminal.size)
    assertEquals("retired", terminal.single().fields["outcome"])
    assertFalse(NetworkProxyRuntime.acknowledgeReadNetworkRuntimeApply(
      traceIdentity, recovery.previousGeneration, recovery.generation
    ))
  }

  @Test
  fun regProxy010UnsupportedSourceStillRecordsOneTerminalAfterIntent() {
    val traceIdentity = "deadbeef"
    val before = NetworkProxyRuntime.readNetworkDiagnosticEvents().size

    assertThrows(IllegalArgumentException::class.java) {
      NetworkProxyRuntime.recoverForumReadChannel(
        "private-invalid-source",
        NetworkProxyRuntime.currentReadNetworkGeneration(),
        traceIdentity
      )
    }

    val events = NetworkProxyRuntime.readNetworkDiagnosticEvents()
      .drop(before)
      .filter { event -> event.fields["traceIdentity"] == traceIdentity }
    assertEquals(listOf("intent", "finish"), events.map { event -> event.fields["phase"] })
    assertEquals("failure", events.last().fields["outcome"])
    assertFalse(events.any { event -> event.fields["source"] == "private-invalid-source" })
  }

  @Test
  fun regProxy010UsesGenerationCasAcrossConcurrentSources() {
    val expectedGeneration = NetworkProxyRuntime.currentReadNetworkGeneration()
    val ready = CountDownLatch(2)
    val start = CountDownLatch(1)
    val executor = Executors.newFixedThreadPool(2)
    try {
      val recoveries = listOf("nodeseek", "linuxdo").map { source ->
        executor.submit<ForumReadChannelRecovery> {
          ready.countDown()
          start.await()
          NetworkProxyRuntime.recoverForumReadChannel(source, expectedGeneration)
        }
      }
      assertTrue(ready.await(2, TimeUnit.SECONDS))
      start.countDown()
      val results = recoveries.map { recovery -> recovery.get(5, TimeUnit.SECONDS) }
      val rotated = results.single { result -> result.rotated }
      val stale = results.single { result -> !result.rotated }

      assertEquals(expectedGeneration, stale.previousGeneration)
      assertEquals(rotated.generation, stale.generation)
      assertEquals(expectedGeneration + 1L, rotated.generation)
      assertEquals(rotated.generation, NetworkProxyRuntime.currentReadNetworkGeneration())
    } finally {
      start.countDown()
      executor.shutdownNow()
    }
  }

  @Test
  fun imageLoaderInstallationWaitsForMainThreadCompletion() {
    val postedAction = AtomicReference<(() -> Unit)?>()
    val published = AtomicBoolean(false)
    val executor = Executors.newSingleThreadExecutor()
    try {
      val result = executor.submit {
        awaitImageLoaderInstallation(
          false,
          postToMainThread = { action ->
            postedAction.set(action)
            true
          },
          publish = { published.set(true) }
        )
      }
      val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5)
      while (postedAction.get() == null && System.nanoTime() < deadline) Thread.sleep(10)
      assertNotNull(postedAction.get())
      assertFalse(result.isDone)

      postedAction.get()!!.invoke()

      result.get(5, TimeUnit.SECONDS)
      assertTrue(published.get())
    } finally {
      executor.shutdownNow()
    }
  }

  @Test
  fun readNetworkDiagnosticsContainPhasesWithoutUrlsIpsOrCookies() {
    val secretPath = "private-topic-secret-91827"
    val client = NetworkProxyRuntime.configureManagedClient(OkHttpClient.Builder())
      .addInterceptor { chain -> responseFor(chain.request()) }
      .build()

    client.newCall(
      Request.Builder()
        .url("https://www.nodeseek.com/" + secretPath)
        .header("Cookie", "session=must-not-leak")
        .build()
    ).execute().close()

    val diagnostics = NetworkProxyRuntime.readNetworkDiagnosticEvents()
    assertTrue(diagnostics.any { event -> event.fields["phase"] == "call-start" })
    assertTrue(diagnostics.any { event -> event.fields["phase"] == "call-end" })
    assertTrue(diagnostics.any { event -> event.fields["dispatcherId"] is String })
    val serialized = diagnostics.toString()
    assertFalse(serialized.contains(secretPath))
    assertFalse(serialized.contains("must-not-leak"))
    assertFalse(diagnostics.any { event -> event.fields.keys.any { key -> key.contains("url", true) || key == "ip" } })
  }

  @Test
  fun presenceDiagnosticsUseTheActuallySentHeaders() {
    val client = NetworkProxyRuntime.configureManagedClient(OkHttpClient.Builder()).build()
    val initial = Request.Builder().url("https://linux.do/topics/timings")
      .header("X-Requested-With", "XMLHttpRequest")
      .header("X-WZ-Diagnostic-Session", "session-presence-test")
      .header("X-WZ-Diagnostic-Trace", "trace-981")
      .header("X-WZ-Diagnostic-Request", "request-981").build()
    val call = client.newCall(initial)
    val listener = client.eventListenerFactory.create(call)
    listener.requestHeadersEnd(call, initial.newBuilder().header("Discourse-Present", "true").build())
    listener.requestHeadersEnd(call, initial)
    listener.requestHeadersEnd(call, initial.newBuilder().url("https://connect.linux.do/").build())
    val fields = NetworkProxyRuntime.readNetworkDiagnosticEvents()
      .filter { it.fields["phase"] == "request-headers-end" && it.fields["requestId"] == "request-981" }
      .map { DiagnosticJournal.safeNetworkFields(it.fields) }
    assertEquals(listOf(true, false, null), fields.map { it["hasDiscoursePresent"] })
    assertTrue(fields.all { it["traceId"] == "trace-981" })
  }

  @Test
  fun networkDiagnosticsReadFinalRequestTimeoutsAndBoundSocketFailureDetails() {
    val client = NetworkProxyRuntime.configureManagedClient(OkHttpClient.Builder())
      .connectTimeout(321, TimeUnit.MILLISECONDS)
      .readTimeout(654, TimeUnit.MILLISECONDS)
      .writeTimeout(987, TimeUnit.MILLISECONDS)
      .callTimeout(1234, TimeUnit.MILLISECONDS)
      .addInterceptor { chain -> responseFor(chain.request()) }
      .build()
    val request = Request.Builder().url("https://linux.do/private-host-token")
      .tag(RequestDiagnosticTag::class.java, RequestDiagnosticTag("session-socket-test", "trace-987", "request-987"))
      .build()
    client.newCall(request).execute().close()
    val events = NetworkProxyRuntime.readNetworkDiagnosticEvents().filter { it.fields["requestId"] == "request-987" }
    assertEquals(1234L, events.single { it.fields["phase"] == "call-start" }.fields["callTimeoutMs"])
    val config = events.single { it.fields["phase"] == "request-config" }.fields
    assertEquals(321, config["connectTimeoutMs"])
    assertEquals(654, config["readTimeoutMs"])
    assertEquals(987, config["writeTimeoutMs"])
    assertEquals(1234L, config["callTimeoutMs"])

    val call = client.newCall(request)
    val listener = client.eventListenerFactory.create(call)
    val cases = listOf(
      "Connection reset by peer" to "reset", "Software caused connection abort" to "aborted",
      "Socket closed" to "closed", "Connection refused" to "refused",
      "Network is unreachable" to "unreachable", "No route to host" to "unreachable",
      "Connection timed out" to "timeout", "Broken pipe" to "broken_pipe", "PRIVATE_UNKNOWN" to "other"
    )
    for ((message, expected) in cases) {
      val error = IOException("PRIVATE_WRAPPER").apply { initCause(SocketException(message)) }
      listener.connectFailed(call, InetSocketAddress.createUnresolved("private.example", 443), Proxy.NO_PROXY, null, error)
      listener.callFailed(call, error)
      val emitted = NetworkProxyRuntime.readNetworkDiagnosticEvents().takeLast(2).map { DiagnosticJournal.safeNetworkFields(it.fields) }
      assertEquals(listOf(expected, expected), emitted.map { it["socketFailure"] })
      assertTrue(emitted.all { it["socketErrno"] == null && it["outcome"] != "canceled" })
      assertFalse(emitted.toString().contains("PRIVATE"))
      assertFalse(emitted.toString().contains("private.example"))
    }
    listener.requestFailed(call, SocketTimeoutException("PRIVATE_TIMEOUT"))
    listener.responseFailed(call, SocketTimeoutException("PRIVATE_TIMEOUT"))
    assertEquals(listOf("timeout", "timeout"), NetworkProxyRuntime.readNetworkDiagnosticEvents().takeLast(2)
      .map { DiagnosticJournal.safeNetworkFields(it.fields)["socketFailure"] })
    val cyclic = SocketException("PRIVATE_CYCLE")
    cyclic.initCause(IOException("PRIVATE_CYCLE").apply { initCause(cyclic) })
    listener.callFailed(call, cyclic)
    assertEquals("other", NetworkProxyRuntime.readNetworkDiagnosticEvents().last().fields["socketFailure"])

    call.cancel()
    val closed = SocketException("Socket closed")
    listener.connectFailed(call, InetSocketAddress.createUnresolved("test.example", 443), Proxy.NO_PROXY, null, closed)
    listener.requestFailed(call, closed)
    listener.responseFailed(call, closed)
    listener.callFailed(call, closed)
    val canceled = NetworkProxyRuntime.readNetworkDiagnosticEvents().takeLast(4).map { DiagnosticJournal.safeNetworkFields(it.fields) }
    assertEquals(listOf("connect-failed", "request-failed", "response-failed", "call-failed"), canceled.map { it["phase"] })
    assertTrue(canceled.all { it["outcome"] == "canceled" })
  }

  @Test
  fun reactNativeCannotReplaceOrRemoveTheReadOnlyCookieJar() {
    val url = "https://www.nodeseek.com/private".toHttpUrl()
    val container = ReadOnlyCookieJarContainer(
      JavaNetCookieJar(ReadOnlyWebViewCookieHandler { "session=live" })
    )

    container.setCookieJar(okhttp3.CookieJar.NO_COOKIES)
    container.removeCookieJar()

    assertEquals(listOf("session"), container.loadForRequest(url).map { it.name })
  }

  @Test
  fun startsBlockedUntilPersistedProxyStateIsApplied() {
    val proxy = NetworkProxyRuntime.currentLocalProxy()

    assertNotNull("native startup must fail closed", proxy)
    assertEquals(Proxy.Type.HTTP, proxy?.type())
    assertEquals(9, (proxy?.address() as InetSocketAddress).port)

    val selector = NetworkProxySelector()
    val systemProxy = Proxy(Proxy.Type.HTTP, InetSocketAddress.createUnresolved("system.invalid", 8080))
    selector.setDelegate(object : java.net.ProxySelector() {
      override fun select(uri: java.net.URI?) = mutableListOf(systemProxy)
      override fun connectFailed(uri: java.net.URI?, address: java.net.SocketAddress?, error: IOException?) = Unit
    })
    val remote = java.net.URI("https://example.invalid/probe")
    try {
      NetworkProxyRuntime.setLocalProxyPort(null)
      assertNull(NetworkProxyRuntime.currentLocalProxy())
      assertSame(systemProxy, selector.select(remote).single())
      assertSame(Proxy.NO_PROXY, selector.select(java.net.URI("http://localhost/probe")).single())
      assertSame(Proxy.NO_PROXY, NetworkProxySelector().select(remote).single())
      selector.setDelegate(null)
      assertSame(Proxy.NO_PROXY, selector.select(remote).single())
      NetworkProxyRuntime.setLocalProxyPort(49152)
      val relay = requireNotNull(NetworkProxyRuntime.currentLocalProxy())
      assertEquals(49152, NetworkProxyRuntime.currentLocalProxyPort())
      assertSame(relay, selector.select(remote).single())
      NetworkProxyRuntime.blockNetworkRequests()
      assertSame(proxy, NetworkProxyRuntime.currentLocalProxy())
      assertEquals(9, NetworkProxyRuntime.currentLocalProxyPort())
      assertSame(proxy, selector.select(remote).single())
      assertSame(Proxy.NO_PROXY, selector.select(java.net.URI("http://localhost/probe")).single())
    } finally { NetworkProxyRuntime.blockNetworkRequests() }
  }

  @Test
  fun webViewProxyOperationFailsWhenItsCallbackNeverArrives() {
    val completion = AtomicReference<(() -> Unit)?>()
    val restoreCalls = AtomicInteger()
    val error = assertThrows(IllegalStateException::class.java) {
      awaitWebViewProxyOperation(
        "WebView 代理清除超时",
        10,
        onTimeoutOrLateCompletion = { restoreCalls.incrementAndGet() }
      ) { complete ->
        completion.set(complete)
      }
    }

    assertEquals("WebView 代理清除超时", error.message)
    assertEquals("timeout must immediately restore the fail-closed WebView state", 1, restoreCalls.get())

    completion.get()?.invoke()

    assertEquals("a late platform completion must restore the current WebView state again", 2, restoreCalls.get())
  }

  @Test
  fun interruptedWebViewWaitAlsoRestoresAfterALateCompletion() {
    val completion = AtomicReference<(() -> Unit)?>()
    val operationStarted = CountDownLatch(1)
    val interrupted = AtomicBoolean(false)
    val restoreCalls = AtomicInteger()
    val waiter = Thread {
      try {
        awaitWebViewProxyOperation(
          "WebView 代理设置被中断",
          10_000,
          onTimeoutOrLateCompletion = { restoreCalls.incrementAndGet() }
        ) { complete ->
          completion.set(complete)
          operationStarted.countDown()
        }
      } catch (_: InterruptedException) {
        interrupted.set(true)
      }
    }
    waiter.start()
    assertTrue("the WebView operation must start", operationStarted.await(2, TimeUnit.SECONDS))

    waiter.interrupt()
    waiter.join(2_000)

    assertTrue("interrupting bridge teardown must release the wait", interrupted.get())
    assertEquals("interrupt must immediately restore the current WebView state", 1, restoreCalls.get())

    completion.get()?.invoke()

    assertEquals("a completion after bridge teardown must restore the current state again", 2, restoreCalls.get())
  }

  @Test
  fun serializedWebViewOperationsPreventAnOlderRestoreFromWinning() {
    val operations = SerializedWebViewProxyOperations()
    val runtimePort = AtomicInteger(1)
    val webViewPort = AtomicInteger(0)
    val oldRestoreRead = CountDownLatch(1)
    val releaseOldRestore = CountDownLatch(1)
    val newSyncEntered = CountDownLatch(1)
    val executor = Executors.newFixedThreadPool(2)
    try {
      val oldRestore = executor.submit {
        operations.run {
          val oldPort = runtimePort.get()
          oldRestoreRead.countDown()
          releaseOldRestore.await()
          webViewPort.set(oldPort)
        }
      }
      assertTrue(oldRestoreRead.await(2, TimeUnit.SECONDS))
      runtimePort.set(2)
      val newSync = executor.submit {
        operations.run {
          newSyncEntered.countDown()
          webViewPort.set(runtimePort.get())
        }
      }

      assertFalse("a newer bridge must wait for the older WebView operation", newSyncEntered.await(100, TimeUnit.MILLISECONDS))
      releaseOldRestore.countDown()
      oldRestore.get(2, TimeUnit.SECONDS)
      newSync.get(2, TimeUnit.SECONDS)

      assertEquals("the final WebView state must match the latest runtime", 2, webViewPort.get())
    } finally {
      releaseOldRestore.countDown()
      executor.shutdownNow()
    }
  }

  @Test
  fun staleBridgeCannotWriteWebViewAfterTheNewBridgeHasSynchronized() {
    val operations = SerializedWebViewProxyOperations()
    val registry = OwnedProxyServerRegistry()
    val webViewPort = AtomicInteger(0)
    registry.register(1)
    registry.begin(1) {}
    registry.register(2)
    registry.begin(2) {}
    registry.commit(2, null) {}
    operations.run {
      registry.requireCurrent(2)
      webViewPort.set(2)
    }

    assertThrows(IllegalStateException::class.java) {
      operations.run {
        registry.requireCurrent(1)
        webViewPort.set(1)
      }
    }

    assertEquals("a stale normal operation must not overwrite the newer WebView state", 2, webViewPort.get())
  }

  @Test
  fun lateWebViewRecoveryRetriesOnlyAfterARealProxyStateChange() {
    val registry = OwnedProxyServerRegistry()
    val retryCalls = AtomicInteger()
    val completionWithoutChange = AtomicReference<(() -> Unit)?>()
    val stableGeneration = registry.generation()
    assertThrows(IllegalStateException::class.java) {
      awaitWebViewProxyOperation(
        "WebView 代理恢复超时",
        10,
        onLateCompletion = {
          restoreWebViewProxyIfStateChanged(registry, stableGeneration) { retryCalls.incrementAndGet() }
        }
      ) { complete ->
        completionWithoutChange.set(complete)
      }
    }
    completionWithoutChange.get()?.invoke()
    assertEquals("a late recovery for the same state must not schedule itself again", 0, retryCalls.get())

    val completionAfterChange = AtomicReference<(() -> Unit)?>()
    val oldGeneration = registry.generation()
    assertThrows(IllegalStateException::class.java) {
      awaitWebViewProxyOperation(
        "WebView 代理恢复超时",
        10,
        onLateCompletion = {
          restoreWebViewProxyIfStateChanged(registry, oldGeneration) { retryCalls.incrementAndGet() }
        }
      ) { complete ->
        completionAfterChange.set(complete)
      }
    }
    registry.register(1)
    registry.begin(1) {}
    completionAfterChange.get()?.invoke()

    assertEquals("a late recovery must re-read state after a genuine transition", 1, retryCalls.get())
  }

  @Test
  fun proxyOwnerCallbackFailuresPreserveMutationAndReceiptOrdering() {
    val registry = OwnedProxyServerRegistry()
    val failure = IllegalStateException("callback failure")
    registry.register(1)

    assertSame(failure, assertThrows(IllegalStateException::class.java) { registry.begin(1) { throw failure } })
    registry.requireCurrent(1)
    assertEquals(0L, registry.generation())
    assertSame(failure, assertThrows(IllegalStateException::class.java) { registry.commit(1, null) { throw failure } })
    registry.requireCurrent(1)
    assertEquals(0L, registry.generation())

    assertSame(failure, assertThrows(IllegalStateException::class.java) { registry.release(1) { throw failure } })
    assertThrows(IllegalStateException::class.java) { registry.requireCurrent(1) }
    assertEquals(0L, registry.generation())
    assertNull(registry.release(1) { throw AssertionError("released owner must not run callbacks again") })
  }

  @Test
  fun repeatedDirectProxyApplicationKeepsAnInFlightForegroundRead() {
    assertProxyApplicationDuringInFlightRead(useProxy = false)
  }

  @Test
  fun repeatedProfileProxyApplicationKeepsItsRelayAndInFlightForegroundRead() {
    assertProxyApplicationDuringInFlightRead(useProxy = true)
  }

  @Test
  fun aNewProxyOwnerKeepsTheConfirmedRelayAndReadableForegroundBody() {
    assertProxyApplicationDuringInFlightRead(useProxy = true, adoptOwner = true)
  }

  @Test
  fun changingProxyCredentialsStillCancelsAnInFlightForegroundRead() {
    assertProxyApplicationDuringInFlightRead(useProxy = true, changeProfile = true)
  }

  private fun assertProxyApplicationDuringInFlightRead(
    useProxy: Boolean,
    adoptOwner: Boolean = false,
    changeProfile: Boolean = false
  ) {
    ServerSocket(0, 1, InetAddress.getByName("127.0.0.1")).use { upstream ->
      val requestArrived = CountDownLatch(1)
      val releaseResponse = CountDownLatch(1)
      val executor = Executors.newFixedThreadPool(2)
      val registry = OwnedProxyServerRegistry()
      val operations = SerializedWebViewProxyOperations()
      val relays = mutableListOf<LocalNetworkProxyServer>()
      val webViewWrites = AtomicInteger()
      val profile = if (useProxy) NetworkProxyProfile("http", "127.0.0.1", upstream.localPort, null, null) else null
      registry.register(1)
      fun apply(owner: Long, requested: NetworkProxyProfile?): Int? = operations.run {
        registry.apply(owner, requested) {
          registry.begin(owner) { NetworkProxyRuntime.blockNetworkRequests() }?.stop()
          val relay = requested?.let { LocalNetworkProxyServer(it).also { server -> relays.add(server); server.start() } }
          webViewWrites.incrementAndGet()
          check(registry.commit(owner, relay) { NetworkProxyRuntime.setLocalProxyPort(relay?.port) })
          check(registry.confirmWebView(owner, requested, registry.generation()))
          relay?.port
        }
      }
      var call: Call? = null
      try {
        executor.submit {
          upstream.accept().use { socket ->
            socket.soTimeout = 5000
            val input = socket.getInputStream().bufferedReader()
            check(input.readLine().startsWith("GET "))
            while (!input.readLine().isNullOrEmpty()) { }
            requestArrived.countDown()
            check(releaseResponse.await(5, TimeUnit.SECONDS))
            socket.getOutputStream().write("HTTP/1.1 200 OK\r\nContent-Length: 5\r\nConnection: close\r\n\r\nready".toByteArray())
            socket.getOutputStream().flush()
          }
        }
        val originalPort = apply(1, profile)
        val client = NetworkProxyRuntime.configureManagedClient(OkHttpClient.Builder()).build()
        val url = if (useProxy) "http://feed.fixture.invalid/held" else "http://127.0.0.1:${upstream.localPort}/held"
        val foregroundRead = client.newCall(Request.Builder().url(url).build())
        call = foregroundRead
        val response = executor.submit<String> {
          foregroundRead.execute().use { requireNotNull(it.body).string() }
        }
        assertTrue("the real foreground request must be in flight before background restore", requestArrived.await(5, TimeUnit.SECONDS))

        val repeatOwner = if (adoptOwner) 2L else 1L
        if (adoptOwner) registry.register(repeatOwner)
        val requested = if (changeProfile) requireNotNull(profile).copy(username = "next-user", password = "next-password") else profile?.copy()
        val repeatedPort = apply(repeatOwner, requested)
        if (adoptOwner) {
          assertNull(registry.release(1) { throw AssertionError("the old owner must not invalidate the adopted runtime") })
          assertThrows(IllegalStateException::class.java) { apply(1, profile) }
        }

        if (changeProfile) {
          assertTrue("a genuine credential change must isolate the old foreground read", foregroundRead.isCanceled())
          assertNotEquals(originalPort, repeatedPort)
          assertEquals(2, webViewWrites.get())
          releaseResponse.countDown()
          assertTrue(assertThrows(java.util.concurrent.ExecutionException::class.java) {
            response.get(5, TimeUnit.SECONDS)
          }.cause is IOException)
        } else {
          assertFalse("restoring the same effective proxy must not cancel an in-flight foreground read", foregroundRead.isCanceled())
          assertEquals("the existing local relay must be retained", originalPort, repeatedPort)
          assertEquals("confirmed WebView proxy state must not be written again", 1, webViewWrites.get())
          assertEquals(if (useProxy) 1 else 0, relays.size)
          releaseResponse.countDown()
          assertEquals("ready", response.get(5, TimeUnit.SECONDS))
        }
      } finally {
        releaseResponse.countDown()
        call?.cancel()
        registry.release(2) { NetworkProxyRuntime.blockNetworkRequests() }?.stop()
        registry.release(1) { NetworkProxyRuntime.blockNetworkRequests() }?.stop()
        relays.forEach { it.stop() }
        upstream.close()
        executor.shutdownNow()
        assertTrue(executor.awaitTermination(5, TimeUnit.SECONDS))
      }
    }
  }

  @Test
  fun firstDirectProxyApplicationRequiresWebViewConfirmation() {
    val registry = OwnedProxyServerRegistry()
    registry.register(1)
    val clears = AtomicInteger()
    fun apply() = registry.apply(1, null) {
      registry.begin(1) {}
      check(registry.commit(1, null) {})
      val generation = registry.generation()
      clears.incrementAndGet()
      check(registry.confirmWebView(1, null, generation))
      null
    }
    assertNull(apply())
    assertEquals("even an initially direct runtime must confirm global WebView state", 1, clears.get())
    assertNull(apply())
    assertEquals(1, clears.get())
    registry.release(1) {}
    assertNull(apply())
    assertEquals("released state must not act as a confirmed direct configuration", 2, clears.get())
  }

  @Test
  fun proxyReuseComparesEveryEffectiveProfileField() {
    val original = NetworkProxyProfile("http", "127.0.0.1", 23456, "user", "password")
    val changed = listOf(
      original.copy(protocol = "socks5"), original.copy(host = "localhost"),
      original.copy(port = 23457), original.copy(username = "other"),
      original.copy(password = "other"), original.copy(password = null), original.copy(username = null)
    )
    for (candidate in listOf(original.copy()) + changed) {
      val registry = OwnedProxyServerRegistry()
      val relay = LocalNetworkProxyServer(original)
      try {
        registry.register(1)
        registry.begin(1) {}
        assertTrue(registry.commit(1, relay) {})
        assertTrue(registry.confirmWebView(1, original, registry.generation()))
        val transitions = AtomicInteger()
        registry.apply(1, candidate) { transitions.incrementAndGet(); null }
        assertEquals(if (candidate == original) 0 else 1, transitions.get())
      } finally {
        registry.release(1) {}?.stop()
        relay.stop()
      }
    }
  }

  @Test
  fun lateWebViewCompletionInvalidatesProxyReuseAndOlderConfirmation() {
    val registry = OwnedProxyServerRegistry()
    registry.register(1)
    fun expiredOperation(): () -> Unit {
      val callback = AtomicReference<(() -> Unit)?>()
      assertThrows(IllegalStateException::class.java) {
        awaitWebViewProxyOperation(
          "WebView fixture timeout",
          timeoutMs = 1,
          onTimeoutOrLateCompletion = registry::markWebViewUnconfirmed
        ) { complete -> callback.set(complete) }
      }
      return requireNotNull(callback.get())
    }
    val lateDuringSynchronization = expiredOperation()
    val lateAfterConfirmation = expiredOperation()
    registry.begin(1) {}
    assertTrue(registry.commit(1, null) {})
    val generation = registry.generation()
    awaitWebViewProxyOperation("current WebView synchronization") { complete ->
      lateDuringSynchronization()
      complete()
    }

    assertFalse("a completion from before the late global mutation cannot confirm it", registry.confirmWebView(1, null, generation))
    val writes = AtomicInteger()
    fun apply() = registry.apply(1, null) {
      writes.incrementAndGet(); registry.begin(1) {}
      check(registry.commit(1, null) {})
      val expected = registry.generation()
      awaitWebViewProxyOperation("retry WebView synchronization") { complete -> complete() }
      check(registry.confirmWebView(1, null, expected)); null
    }
    apply()
    assertEquals("uncertain WebView state must be reconciled instead of reused", 1, writes.get())
    lateAfterConfirmation()
    apply()
    assertEquals("a completion after confirmation must also invalidate the reusable state", 2, writes.get())
  }

  @Test
  fun newerBridgeRegistrationInvalidatesAnOlderCommit() {
    val registry = OwnedProxyServerRegistry()
    val oldServer = LocalNetworkProxyServer(NetworkProxyProfile("http", "127.0.0.1", 1, null, null))
    try {
      registry.register(1)
      registry.begin(1) {}
      registry.register(2)

      assertFalse("an older bridge must not publish after a newer bridge exists", registry.commit(1, oldServer) {})
    } finally {
      oldServer.stop()
    }
  }

  @Test
  fun olderBridgeCannotReleaseTheNewerBridgeServer() {
    val registry = OwnedProxyServerRegistry()
    val oldServer = LocalNetworkProxyServer(NetworkProxyProfile("http", "127.0.0.1", 1, null, null))
    val newServer = LocalNetworkProxyServer(NetworkProxyProfile("http", "127.0.0.1", 1, null, null))
    var staleReleaseBlockedNetwork = false
    try {
      registry.register(1)
      registry.begin(1) {}
      assertTrue(registry.commit(1, oldServer) {})

      registry.register(2)
      assertThrows(IllegalStateException::class.java) {
        registry.begin(1) {}
      }
      assertSame(oldServer, registry.begin(2) {})
      assertTrue(registry.commit(2, newServer) {})

      assertNull(registry.release(1) { staleReleaseBlockedNetwork = true })
      assertFalse("a stale bridge must not alter the active runtime", staleReleaseBlockedNetwork)
      assertSame(newServer, registry.release(2) {})
    } finally {
      oldServer.stop()
      newServer.stop()
    }
  }

  @Test
  fun stopInterruptsAnUpstreamConnectionAttempt() {
    val connectStarted = CountDownLatch(1)
    val connecting = AtomicReference<Socket>()
    val releaseConnector = CountDownLatch(1)
    val probe = LocalNetworkProxyServer(
      NetworkProxyProfile("http", "127.0.0.1", 1, null, null),
      socketConnector = { socket, _, _ ->
        connecting.set(socket)
        connectStarted.countDown()
        releaseConnector.await()
        throw SocketException("closed by proxy stop")
      }
    )
    try {
      probe.start()
      Socket("127.0.0.1", probe.port).use { client ->
        client.getOutputStream().write("CONNECT example.org:443 HTTP/1.1\r\nHost: example.org:443\r\n\r\n".toByteArray())
        assertTrue("the relay must start connecting", connectStarted.await(2, TimeUnit.SECONDS))
        probe.stop()
        assertTrue("stop must close the connecting socket", connecting.get().isClosed)
      }
    } finally {
      releaseConnector.countDown()
      probe.stop()
    }
    assertThrows(java.util.concurrent.RejectedExecutionException::class.java) { probe.start() }
  }

  @Test
  fun stopClosesAcceptedClientSockets() {
    val server = LocalNetworkProxyServer(NetworkProxyProfile("http", "127.0.0.1", 1, null, null))
    server.start()
    val client = Socket("127.0.0.1", server.port)
    try {
      client.getOutputStream().write("G".toByteArray())
      Thread.sleep(100)

      server.stop()
      client.soTimeout = 2_000
      val closed = try {
        client.getInputStream().read() == -1
      } catch (_: SocketException) {
        true
      }

      assertTrue("stopping the proxy must close accepted client sockets", closed)
    } finally {
      client.close()
      server.stop()
    }
  }

  @Test
  fun regProxy007StopOverlapsConnectionWorkerCleanupWithoutBackgroundFailure() {
    val connectorStarted = CountDownLatch(1)
    val connectorReleased = CountDownLatch(1)
    val stopFinished = CountDownLatch(1)
    val connectionWorker = AtomicReference<Thread?>()
    val backgroundFailure = AtomicReference<Throwable?>(null)
    val previousUncaughtHandler = Thread.getDefaultUncaughtExceptionHandler()
    val stopExecutor = Executors.newSingleThreadExecutor()
    val server = LocalNetworkProxyServer(
      NetworkProxyProfile("http", "127.0.0.1", 1, null, null),
      socketConnector = { socket, _, _ ->
        connectionWorker.set(Thread.currentThread())
        connectorStarted.countDown()
        while (!socket.isClosed) {
          try {
            Thread.sleep(5)
          } catch (_: InterruptedException) {
            if (!socket.isClosed) throw SocketException("connector interrupted before stop")
            Thread.currentThread().interrupt()
          }
        }
        connectorReleased.countDown()
        throw SocketException("closed by proxy stop")
      }
    )
    Thread.setDefaultUncaughtExceptionHandler { _, error ->
      backgroundFailure.compareAndSet(null, error)
    }
    server.start()
    val client = Socket("127.0.0.1", server.port)
    try {
      client.getOutputStream().apply {
        write("GET http://example.invalid/ HTTP/1.1\r\nHost: example.invalid\r\n\r\n".toByteArray())
        flush()
      }
      assertTrue("the connection worker must begin", connectorStarted.await(2, TimeUnit.SECONDS))

      stopExecutor.execute {
        try {
          server.stop()
        } catch (error: Throwable) {
          backgroundFailure.compareAndSet(null, error)
        } finally {
          stopFinished.countDown()
        }
      }

      assertTrue("stop must release the active connection worker", connectorReleased.await(2, TimeUnit.SECONDS))
      assertTrue("stop must finish while the worker unwinds", stopFinished.await(2, TimeUnit.SECONDS))
      val worker = requireNotNull(connectionWorker.get())
      worker.join(2_000)
      assertFalse("the connection worker must terminate before cleanup is asserted", worker.isAlive)
      client.soTimeout = 2_000
      val clientClosed = try {
        client.getInputStream().read() == -1
      } catch (_: SocketException) {
        true
      }
      assertTrue("stop must close the accepted client", clientClosed)
      assertNull("worker cleanup must not escape a background exception", backgroundFailure.get())
    } finally {
      client.close()
      server.stop()
      stopExecutor.shutdownNow()
      Thread.setDefaultUncaughtExceptionHandler(previousUncaughtHandler)
    }
  }

  private fun Socket.sendConnectRequest() {
    getOutputStream().apply {
      write("CONNECT example.invalid:443 HTTP/1.1\r\nHost: example.invalid:443\r\n\r\n".toByteArray())
      flush()
    }
  }

  private fun openTestTunnel(client: Socket): BufferedReader {
    client.soTimeout = 2_000
    client.sendConnectRequest()
    val reader = client.getInputStream().bufferedReader()
    assertTrue(reader.readLine().contains("200 Connection Established"))
    while (!reader.readLine().isNullOrEmpty()) {
    }
    return reader
  }

  private fun answerConnect(accepted: Socket, status: String): BufferedReader {
    val reader = accepted.getInputStream().bufferedReader()
    while (!reader.readLine().isNullOrEmpty()) {
    }
    accepted.getOutputStream().apply {
      write("HTTP/1.1 $status\r\n\r\n".toByteArray())
      flush()
    }
    return reader
  }

  private fun signalTunnelClose(reader: BufferedReader, upstreamClosed: CountDownLatch) {
    try {
      if (reader.read() == -1) {
        upstreamClosed.countDown()
      }
    } catch (_: SocketException) {
      upstreamClosed.countDown()
    }
  }

  private fun httpRelay(listener: ServerSocket) = LocalNetworkProxyServer(
    NetworkProxyProfile("http", "127.0.0.1", listener.localPort, null, null)
  )

  @Test
  fun stopClosesUpstreamSocketsForEstablishedTunnels() {
    val upstreamListener = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
    val upstreamExecutor = Executors.newSingleThreadExecutor()
    val upstreamSocket = AtomicReference<Socket?>()
    val upstreamClosed = CountDownLatch(1)
    upstreamExecutor.execute {
      val accepted = upstreamListener.accept()
      upstreamSocket.set(accepted)
      try {
        val reader = answerConnect(accepted, "200 Connection Established")
        signalTunnelClose(reader, upstreamClosed)
      } finally {
        accepted.close()
      }
    }
    val server = httpRelay(upstreamListener)
    server.start()
    val client = Socket("127.0.0.1", server.port)
    try {
      openTestTunnel(client)

      server.stop()

      assertTrue("stopping the proxy must close its upstream tunnel socket", upstreamClosed.await(2, TimeUnit.SECONDS))
    } finally {
      client.close()
      server.stop()
      upstreamSocket.get()?.close()
      upstreamListener.close()
      upstreamExecutor.shutdownNow()
    }
  }

  @Test
  fun failedUpstreamHandshakeClosesSocketImmediately() {
    val upstreamListener = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
    val upstreamExecutor = Executors.newSingleThreadExecutor()
    val upstreamClosed = CountDownLatch(1)
    upstreamExecutor.execute {
      val accepted = upstreamListener.accept()
      try {
        val reader = answerConnect(accepted, "407 Proxy Authentication Required")
        accepted.shutdownOutput()
        signalTunnelClose(reader, upstreamClosed)
      } finally {
        accepted.close()
      }
    }
    val probe = httpRelay(upstreamListener)
    try {
      probe.start()
      Socket("127.0.0.1", probe.port).use { client ->
        client.soTimeout = 2_000
        client.getOutputStream().write("CONNECT example.org:443 HTTP/1.1\r\nHost: example.org:443\r\n\r\n".toByteArray())
        assertTrue(readHeaderBlock(client.getInputStream()).startsWith("HTTP/1.1 502"))
      }

      assertTrue(
        "a failed upstream handshake must release its socket without waiting for server shutdown",
        upstreamClosed.await(2, TimeUnit.SECONDS)
      )
    } finally {
      probe.stop()
      upstreamListener.close()
      upstreamExecutor.shutdownNow()
    }
  }

  @Test
  fun regProxy007RejectsUnsafeLocalRelayTargets() {
    fun request(line: String, host: String): String =
      line + "\r\nHost: " + host + "\r\n\r\n"

    assertEquals(
      ProxyTarget("example.invalid", 443),
      parseLocalProxyRequest(request(
        "CONNECT example.invalid:443 HTTP/1.1",
        "example.invalid:443"
      )).target
    )
    assertEquals(
      ProxyTarget("8.8.8.8", 80),
      parseLocalProxyRequest(request(
        "GET http://8.8.8.8/path HTTP/1.1",
        "8.8.8.8"
      )).target
    )

    val unsafe = listOf(
      request("CONNECT example.invalid:444 HTTP/1.1", "example.invalid:444"),
      request("CONNECT example.invalid HTTP/1.1", "example.invalid"),
      request("GET https://example.invalid/ HTTP/1.1", "example.invalid"),
      request("GET http://example.invalid:8080/ HTTP/1.1", "example.invalid:8080"),
      request("GET http://user@example.invalid/ HTTP/1.1", "example.invalid"),
      request("GET http:///missing-host HTTP/1.1", ""),
      request("GET http://example.invalid/ HTTP/2", "example.invalid"),
      request("GET  http://example.invalid/ HTTP/1.1", "example.invalid"),
      request("GET http://example.invalid/ HTTP/1.1", "different.invalid"),
      "POST http://example.invalid/ HTTP/1.1\r\nHost: example.invalid\r\nTransfer-Encoding: chunked\r\n\r\n",
      "POST http://example.invalid/ HTTP/1.1\r\nHost: example.invalid\r\nContent-Length: 4\r\nContent-Length: 4\r\n\r\n",
      "POST http://example.invalid/ HTTP/1.1\r\nHost: example.invalid\r\nContent-Length: 4, 4\r\n\r\n",
      request("GET http://localhost/ HTTP/1.1", "localhost"),
      request("GET http://127.0.0.1/ HTTP/1.1", "127.0.0.1"),
      request("GET http://001.1.1.1/ HTTP/1.1", "001.1.1.1"),
      request("GET http://017.1.1.1/ HTTP/1.1", "017.1.1.1"),
      request("GET http://0177.0.0.1/ HTTP/1.1", "0177.0.0.1"),
      request("GET http://0x7f000001/ HTTP/1.1", "0x7f000001"),
      request("GET http://0x7f.0x0.0x0.0x1/ HTTP/1.1", "0x7f.0x0.0x0.0x1"),
      request("GET http://10.0.0.1/ HTTP/1.1", "10.0.0.1"),
      request("GET http://172.16.0.1/ HTTP/1.1", "172.16.0.1"),
      request("GET http://192.168.0.1/ HTTP/1.1", "192.168.0.1"),
      request("GET http://169.254.1.1/ HTTP/1.1", "169.254.1.1"),
      request("GET http://224.0.0.1/ HTTP/1.1", "224.0.0.1"),
      request("CONNECT [::]:443 HTTP/1.1", "[::]:443"),
      request("CONNECT [::1]:443 HTTP/1.1", "[::1]:443"),
      request("CONNECT [fe80::1]:443 HTTP/1.1", "[fe80::1]:443"),
      request("CONNECT [fc00::1]:443 HTTP/1.1", "[fc00::1]:443"),
      request("CONNECT [ff02::1]:443 HTTP/1.1", "[ff02::1]:443"),
      request(
        "CONNECT bad" + 0.toChar() + ".invalid:443 HTTP/1.1",
        "bad.invalid:443"
      )
    )

    unsafe.forEach { header ->
      assertThrows(IllegalArgumentException::class.java) {
        parseLocalProxyRequest(header)
      }
    }
  }

  @Test
  fun regProxy007RejectsIpv4EmbeddedIpv6Targets() {
    fun request(authority: String): String =
      "CONNECT " + authority + " HTTP/1.1\r\nHost: " + authority + "\r\n\r\n"

    assertEquals(
      ProxyTarget("2001:db8::1", 443),
      parseLocalProxyRequest(request("[2001:db8::1]:443")).target
    )

    listOf(
      "[::127.0.0.1]:443",
      "[::10.0.0.1]:443",
      "[::8.8.8.8]:443",
      "[::ffff:127.0.0.1]:443",
      "[::ffff:10.0.0.1]:443",
      "[::ffff:8.8.8.8]:443",
      "[0:0:0:0:0:ffff:7f00:1]:443"
    ).forEach { authority ->
      assertThrows(IllegalArgumentException::class.java) {
        parseLocalProxyRequest(request(authority))
      }
    }
  }

  @Test
  fun upstreamConnectChecksTheResponseCodeField() {
    for (line in listOf("HTTP/1.1 200", "HTTP/1.1 200 ", "HTTP/1.0 204 No Content")) {
      assertTrue(line, isSuccessfulProxyConnectResponse(line))
    }
    for (line in listOf("HTTP/1.1 407", "HTTP/1.1 503 upstream 200 unavailable", "HTTP/1.1 2000", "invalid 200 OK")) {
      assertFalse(line, isSuccessfulProxyConnectResponse(line))
    }
  }

  @Test
  fun socks5PreservesIpv4OctetsAndRejectsOutOfRangeLiteralsAtAdmission() {
    fun request(host: String) = "CONNECT ${host}:443 HTTP/1.1\r\nHost: ${host}:443\r\n\r\n"
    for (host in listOf("256.51.100.1", "198.256.100.1", "198.51.256.1", "198.51.100.256")) {
      assertThrows(IllegalArgumentException::class.java) { parseLocalProxyRequest(request(host)) }
    }
    ServerSocket(0, 1, InetAddress.getByName("127.0.0.1")).use { upstream ->
      upstream.soTimeout = 2_000
      val executor = Executors.newSingleThreadExecutor()
      val packet = executor.submit<List<Int>> {
        upstream.accept().use { socket ->
          socket.soTimeout = 2_000
          val input = socket.getInputStream()
          val output = socket.getOutputStream()
          assertEquals(listOf(5, 1, 0), List(3) { input.read() })
          output.write(byteArrayOf(5, 0))
          val command = List(10) { input.read() }
          output.write(byteArrayOf(5, 0, 0, 1, 0, 0, 0, 0, 0, 0))
          command
        }
      }
      val server = LocalNetworkProxyServer(NetworkProxyProfile("socks5", "127.0.0.1", upstream.localPort, null, null))
      try {
        server.start()
        Socket("127.0.0.1", server.port).use { client ->
          client.soTimeout = 2_000
          client.getOutputStream().write(request("198.51.0.255").toByteArray())
          assertTrue(readHeaderBlock(client.getInputStream()).startsWith("HTTP/1.1 200 "))
        }
        assertEquals(listOf(5, 1, 0, 1, 198, 51, 0, 255, 1, 187), packet.get(2, TimeUnit.SECONDS))
      } finally {
        server.stop()
        executor.shutdownNow()
      }
    }
  }

  @Test
  fun regProxy007FormatsIpv6AuthorityForHttpUpstreamConnect() {
    val received = AtomicReference("")
    val upstreamListener = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))
    val upstreamExecutor = Executors.newSingleThreadExecutor()
    upstreamExecutor.execute {
      upstreamListener.accept().use { accepted ->
        accepted.soTimeout = 2_000
        received.set(readHeaderBlock(accepted.getInputStream()))
        accepted.getOutputStream().apply {
          write("HTTP/1.1 200 Connection Established\r\n\r\n?".toByteArray())
          flush()
          write(accepted.getInputStream().read())
          flush()
        }
      }
    }
    val server = httpRelay(upstreamListener)
    server.start()
    try {
      Socket("127.0.0.1", server.port).use { client ->
        client.soTimeout = 2_000
        client.getOutputStream().apply {
          write(
            (
              "CONNECT [2001:db8::1]:443 HTTP/1.1\r\n"
                + "Host: [2001:db8::1]:443\r\n\r\n!"
            ).toByteArray()
          )
          flush()
        }
        assertTrue(readHeaderBlock(client.getInputStream()).startsWith("HTTP/1.1 200 "))
        assertEquals('?'.code, client.getInputStream().read())
        assertEquals('!'.code, client.getInputStream().read())
      }
      assertTrue(received.get().startsWith("CONNECT [2001:db8::1]:443 HTTP/1.1\r\n"))
      assertTrue(received.get().contains("Host: [2001:db8::1]:443\r\n"))
    } finally {
      server.stop()
      upstreamListener.close()
      upstreamExecutor.shutdownNow()
    }
  }

  @Test
  fun regProxy007EnforcesThe64KiBHeaderLimit() {
    val prefix = "GET http://example.invalid/ HTTP/1.1\r\nHost: example.invalid\r\nX-Fill: "
    val suffix = "\r\n\r\n"
    val fillSize = 64 * 1024 -
      prefix.toByteArray(Charsets.ISO_8859_1).size -
      suffix.toByteArray(Charsets.ISO_8859_1).size
    val exact = prefix + "a".repeat(fillSize) + suffix
    val oversized = prefix + "a".repeat(fillSize + 1) + suffix

    assertEquals(64 * 1024, exact.toByteArray(Charsets.ISO_8859_1).size)
    assertEquals(exact, readHeaderBlock(ByteArrayInputStream(exact.toByteArray(Charsets.ISO_8859_1))))
    assertThrows(java.io.IOException::class.java) {
      readHeaderBlock(ByteArrayInputStream(oversized.toByteArray(Charsets.ISO_8859_1)))
    }
  }

  @Test
  fun regProxy007DoesNotForwardAPipelinedSecondTarget() {
    val received = AtomicReference("")
    val upstreamListener = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))
    val upstreamExecutor = Executors.newSingleThreadExecutor()
    upstreamExecutor.execute {
      upstreamListener.accept().use { accepted ->
        accepted.soTimeout = 500
        val input = accepted.getInputStream()
        val firstHeader = readHeaderBlock(input)
        val extra = ByteArrayOutputStream()
        try {
          while (true) {
            val value = input.read()
            if (value < 0) break
            extra.write(value)
          }
        } catch (_: SocketTimeoutException) {
        }
        received.set(firstHeader + extra.toString(Charsets.ISO_8859_1.name()))
        accepted.getOutputStream().apply {
          write("HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".toByteArray())
          flush()
        }
      }
    }
    val server = httpRelay(upstreamListener)
    server.start()
    val client = Socket("127.0.0.1", server.port)
    try {
      client.soTimeout = 2_000
      client.getOutputStream().apply {
        write((
          "POST http://example.invalid/ HTTP/1.1\r\n" +
          "Host: example.invalid\r\n" +
          "Connection: keep-alive\r\n" +
          "Proxy-Connection: keep-alive\r\n" +
          "Keep-Alive: timeout=5\r\n" +
          "Content-Length: 4\r\n\r\n" +
          "body" +
          "GET http://127.0.0.1/ HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n"
        ).toByteArray())
        flush()
      }
      client.getInputStream().readBytes()

      assertTrue(received.get().contains("example.invalid"))
      assertTrue(received.get().endsWith("\r\n\r\nbody"))
      assertTrue(received.get().contains("Connection: close\r\n"))
      assertTrue(received.get().contains("Proxy-Connection: close\r\n"))
      assertFalse(received.get().contains("keep-alive", ignoreCase = true))
      assertFalse(received.get().contains("127.0.0.1"))
    } finally {
      client.close()
      server.stop()
      upstreamListener.close()
      upstreamExecutor.shutdownNow()
    }
  }

  @Test
  fun completedHttpRequestsKeepTheConnectionOpenUntilTheBinaryResponseDrains() {
    for (requestBody in listOf("", "body")) {
      val body = ByteArray(65537) { index -> (index % 251).toByte() }
      val upstreamListener = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))
      val upstreamExecutor = Executors.newSingleThreadExecutor()
      val upstreamResponse = upstreamExecutor.submit {
        upstreamListener.accept().use { accepted ->
          accepted.soTimeout = 2_000
          val input = accepted.getInputStream()
          readHeaderBlock(input)
          for (character in requestBody) assertEquals(character.code, input.read())
          val output = accepted.getOutputStream()
          output.write((
            "HTTP/1.1 200 OK\r\nContent-Length: " + body.size + "\r\nConnection: close\r\n\r\n"
          ).toByteArray(Charsets.US_ASCII))
          output.write(body, 0, body.size - 1)
          output.flush()
          // An ordinary HTTP server can abort a pending response when the request socket ends.
          accepted.soTimeout = 100
          try {
            if (input.read() == -1) return@submit
            throw AssertionError("Unexpected bytes after Content-Length")
          } catch (_: SocketTimeoutException) {
            output.write(body.last().toInt())
          }
        }
      }
      val server = httpRelay(upstreamListener)
      server.start()
      try {
        Socket("127.0.0.1", server.port).use { client ->
          client.soTimeout = 2_000
          val method = if (requestBody.isEmpty()) "GET" else "POST"
          client.getOutputStream().write((
            method + " http://example.invalid/apk HTTP/1.1\r\nHost: example.invalid\r\n" +
              "Content-Length: " + requestBody.length + "\r\nConnection: close\r\n\r\n" + requestBody
          ).toByteArray(Charsets.US_ASCII))
          val input = client.getInputStream()
          assertTrue(readHeaderBlock(input).startsWith("HTTP/1.1 200 "))
          assertArrayEquals("The entire response must survive request completion", body, input.readBytes())
        }
        upstreamResponse.get(2, TimeUnit.SECONDS)
      } finally {
        server.stop()
        upstreamListener.close()
        upstreamExecutor.shutdownNow()
      }
    }
  }

  @Test
  fun regProxy007RejectedCopySubmissionClosesTunnel() {
    val leftListener = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))
    val rightListener = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))
    val leftPeer = Socket("127.0.0.1", leftListener.localPort)
    val left = leftListener.accept()
    val rightPeer = Socket("127.0.0.1", rightListener.localPort)
    val right = rightListener.accept()
    val copyExecutor = java.util.concurrent.ThreadPoolExecutor(
      1,
      1,
      0L,
      TimeUnit.MILLISECONDS,
      java.util.concurrent.SynchronousQueue<Runnable>()
    )
    val runner = Executors.newSingleThreadExecutor()
    val finished = CountDownLatch(1)
    runner.executeAndSignal(finished) { pipeBoth(left, right, copyExecutor, 10_000) }
    try {
      assertTrue("a rejected copy direction must release the tunnel", finished.await(2, TimeUnit.SECONDS))
      assertTrue("a rejected copy direction must close the client socket", left.isClosed)
      assertTrue("a rejected copy direction must close the upstream socket", right.isClosed)
    } finally {
      leftPeer.close()
      rightPeer.close()
      left.close()
      right.close()
      leftListener.close()
      rightListener.close()
      copyExecutor.shutdownNow()
      runner.shutdownNow()
    }
  }

  @Test
  fun regProxy008BlockedWritesCannotOutliveTheSharedIdleDeadline() {
    val writesStarted = CountDownLatch(2)
    val left = BlockingWriteSocket(writesStarted)
    val right = BlockingWriteSocket(writesStarted)
    val copyExecutor = Executors.newFixedThreadPool(2)
    val runner = Executors.newSingleThreadExecutor()
    val finished = CountDownLatch(1)
    runner.executeAndSignal(finished) { pipeBoth(left, right, copyExecutor, 100) }
    try {
      assertTrue("both copy directions must enter write", writesStarted.await(2, TimeUnit.SECONDS))
      assertTrue("blocked writes must not outlive the tunnel deadline", finished.await(2, TimeUnit.SECONDS))
      assertTrue("the idle deadline must close the client socket", left.isClosed)
      assertTrue("the idle deadline must close the upstream socket", right.isClosed)
    } finally {
      left.close()
      right.close()
      copyExecutor.shutdownNow()
      runner.shutdownNow()
    }
  }

  @Test
  fun regProxy007OneWayActivityKeepsTunnelAliveUntilBothDirectionsAreIdle() {
    val leftListener = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))
    val rightListener = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))
    val leftPeer = Socket("127.0.0.1", leftListener.localPort)
    val left = leftListener.accept()
    val rightPeer = Socket("127.0.0.1", rightListener.localPort)
    val right = rightListener.accept()
    val copyExecutor = Executors.newFixedThreadPool(2)
    val runner = Executors.newSingleThreadExecutor()
    val finished = CountDownLatch(1)
    runner.executeAndSignal(finished) { pipeBoth(left, right, copyExecutor, 400) }
    try {
      leftPeer.soTimeout = 2_000
      repeat(10) { value ->
        rightPeer.getOutputStream().apply {
          write(value)
          flush()
        }
        assertEquals(value, leftPeer.getInputStream().read())
        Thread.sleep(50)
      }

      assertFalse(
        "one-way activity must keep the tunnel open",
        finished.await(100, TimeUnit.MILLISECONDS)
      )
      assertTrue(
        "the tunnel must close after both directions become idle",
        finished.await(2, TimeUnit.SECONDS)
      )
      assertTrue("shared idle timeout must close the client socket", left.isClosed)
      assertTrue("shared idle timeout must close the upstream socket", right.isClosed)
    } finally {
      leftPeer.close()
      rightPeer.close()
      left.close()
      right.close()
      leftListener.close()
      rightListener.close()
      copyExecutor.shutdownNow()
      runner.shutdownNow()
    }
  }

  @Test
  fun regProxy007IdleTunnelClosesBothSockets() {
    val upstreamListener = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))
    val upstreamExecutor = Executors.newSingleThreadExecutor()
    val upstreamClosed = CountDownLatch(1)
    upstreamExecutor.execute {
      upstreamListener.accept().use { accepted ->
        accepted.soTimeout = 2_000
          val reader = answerConnect(accepted, "200 Connection Established")
          signalTunnelClose(reader, upstreamClosed)
      }
    }
    val server = LocalNetworkProxyServer(
      NetworkProxyProfile("http", "127.0.0.1", upstreamListener.localPort, null, null),
      idleTimeoutMs = 100
    )
    server.start()
    val client = Socket("127.0.0.1", server.port)
    try {
      val reader = openTestTunnel(client)
      val clientClosed = try {
        reader.read() == -1
      } catch (_: SocketException) {
        true
      } catch (_: SocketTimeoutException) {
        false
      }

      assertTrue("idle timeout must close the client tunnel", clientClosed)
      assertTrue("idle timeout must close the upstream tunnel", upstreamClosed.await(2, TimeUnit.SECONDS))
    } finally {
      client.close()
      server.stop()
      upstreamListener.close()
      upstreamExecutor.shutdownNow()
    }
  }

  @Test
  fun regProxy007RejectsThe17thConnection() {
    val connectionStarted = CountDownLatch(16)
    val releaseConnections = CountDownLatch(1)
    val server = LocalNetworkProxyServer(
      NetworkProxyProfile("http", "127.0.0.1", 1, null, null),
      socketConnector = { _, _, _ ->
        connectionStarted.countDown()
        releaseConnections.await()
        throw SocketException("released test connection")
      }
    )
    server.start()
    val held = (1..16).map {
      Socket("127.0.0.1", server.port).also { it.sendConnectRequest() }
    }
    var overflow: Socket? = null
    try {
      assertTrue("all sixteen connection workers must be occupied", connectionStarted.await(10, TimeUnit.SECONDS))

      overflow = Socket("127.0.0.1", server.port)
      overflow.soTimeout = 2_000
      val response = overflow.getInputStream().bufferedReader().readText()

      assertTrue("the seventeenth connection must be rejected locally", response.contains("503 Busy"))
    } finally {
      releaseConnections.countDown()
      held.forEach(Socket::close)
      overflow?.close()
      server.stop()
    }
  }

  @Test
  fun cronetWatchesCancellationOnlyWhileAResponseIsActive() {
    val executor = object : java.util.concurrent.ScheduledThreadPoolExecutor(1) {
      override fun scheduleWithFixedDelay(command: Runnable, initialDelay: Long, delay: Long, unit: TimeUnit) =
        super.scheduleWithFixedDelay(command, 1, 1, TimeUnit.DAYS)
    }.apply { removeOnCancelPolicy = true }
    val client = OkHttpClient.Builder().addInterceptor { chain -> responseFor(chain.request()) }.build()
    val transport = CronetMediaTransport(1, client, executor) {}
    val request = Request.Builder().url("https://example.invalid/image").build()
    try {
      assertTrue("unused transport has no polling task", executor.queue.isEmpty())
      repeat(2) {
        requireNotNull(transport.execute(request, client.newCall(request))).use {
          assertEquals(1, executor.queue.size)
        }
        assertTrue("closing the last response stops polling", executor.queue.isEmpty())
      }
    } finally {
      transport.retire()
      executor.shutdownNow()
    }
  }

  @Test
  fun cronetRetirementWaitsForBodiesAndClaimsShutdownBeforeReentrantSdkClose() {
    val executor = Executors.newSingleThreadScheduledExecutor()
    val closed = AtomicInteger()
    val closeFinished = CountDownLatch(1)
    val failure = IOException("synthetic delegate failure")
    val created = mutableListOf<Call>()
    val client = OkHttpClient.Builder().addInterceptor { chain ->
      if (chain.request().url.encodedPath == "/fail") throw failure
      Response.Builder().request(chain.request()).protocol(Protocol.HTTP_1_1).code(200)
        .message("OK").body("payload".toResponseBody()).build()
    }.build()
    val factory = Call.Factory { request -> client.newCall(request).also { created.add(it) } }
    lateinit var transport: CronetMediaTransport
    transport = CronetMediaTransport(17L, factory, executor) {
      closed.incrementAndGet()
      transport.retire(cancelActive = false)
      closeFinished.countDown()
    }
    val request = Request.Builder().url("https://example.invalid/media").build()
    val outer = client.newCall(request)
    try {
      assertSame(failure, assertThrows(IOException::class.java) {
        transport.execute(request.newBuilder().url("https://example.invalid/fail").build(), outer)
      })
      assertTrue(created.single().isCanceled())
      assertEquals(0, transport.activeCallsCount())
      requireNotNull(transport.execute(request, outer)).use { first ->
        requireNotNull(transport.execute(request, outer)).use { second ->
          val active = created.takeLast(2)
          assertEquals(2, transport.activeCallsCount())
          transport.retire(cancelActive = false)
          assertTrue(active.none { it.isCanceled() })
          assertEquals(0, closed.get())
          assertNull(transport.execute(request, outer))
          assertTrue(created.last().isCanceled())
          assertEquals("payload", first.body!!.string())
          assertEquals(1, transport.activeCallsCount())
          first.close()
          assertEquals(1, transport.activeCallsCount())
          transport.retire(cancelActive = true)
          assertTrue(active[1].isCanceled())
          assertEquals(0, closed.get())
          second.close()
          assertTrue(closeFinished.await(2, TimeUnit.SECONDS))
          assertEquals(0, transport.activeCallsCount())
          assertEquals(1, closed.get())
          transport.retire(cancelActive = true)
          assertEquals(1, closed.get())
        }
      }
    } finally {
      executor.shutdownNow()
    }
  }

  @Test
  fun cronetShutdownSchedulingFailureDoesNotReopenItsConsumedClaim() {
    val executor = Executors.newSingleThreadScheduledExecutor()
    val closed = AtomicInteger()
    val client = OkHttpClient()
    val transport = CronetMediaTransport(18L, client, executor) { closed.incrementAndGet() }
    val request = Request.Builder().url("https://example.invalid/media").build()
    try {
      executor.shutdown()
      assertThrows(java.util.concurrent.RejectedExecutionException::class.java) {
        transport.retire(cancelActive = false)
      }
      transport.retire(cancelActive = true)
      assertEquals(0, closed.get())
      assertEquals(0, transport.activeCallsCount())
      assertNull(transport.execute(request, client.newCall(request)))
    } finally {
      executor.shutdownNow()
    }
  }

  private class RepeatableMultipartUploadBody(
    payload: ByteArray = ByteArray(4096) { index -> ((index * 31) and 0xff).toByte() },
    filename: String = "sample.jpg"
  ) : RequestBody() {
    private val delegate: RequestBody = MultipartBody.Builder()
      .setType(MultipartBody.FORM)
      .addFormDataPart("file", filename, payload.toRequestBody("application/octet-stream".toMediaType()))
      .build()
    val writeCount = AtomicInteger(0)
    val totalBytesWritten = AtomicLong(0)

    override fun contentType() = delegate.contentType()

    override fun contentLength(): Long = delegate.contentLength()

    override fun writeTo(sink: BufferedSink) {
      writeCount.incrementAndGet()
      val countingSink = object : ForwardingSink(sink) {
        override fun write(source: Buffer, byteCount: Long) {
          super.write(source, byteCount)
          totalBytesWritten.addAndGet(byteCount)
        }
      }.buffer()
      delegate.writeTo(countingSink)
      countingSink.flush()
    }
  }

  private class ByteCountingServerSocketFactory : javax.net.ServerSocketFactory() {
    val acceptedConnections = AtomicInteger(0)
    val receivedBytes = AtomicLong(0)

    private class CountingSocket(private val receivedBytes: AtomicLong) : Socket() {
      @Volatile private var wrappedInput: InputStream? = null

      override fun getInputStream(): InputStream {
        wrappedInput?.let { return it }
        val delegate = super.getInputStream()
        return object : java.io.FilterInputStream(delegate) {
          override fun read(): Int = super.read().also { if (it >= 0) receivedBytes.incrementAndGet() }

          override fun read(buffer: ByteArray, offset: Int, length: Int): Int =
            super.read(buffer, offset, length).also { if (it > 0) receivedBytes.addAndGet(it.toLong()) }
        }.also { wrappedInput = it }
      }
    }

    private fun countingServerSocket(): ServerSocket = object : ServerSocket() {
      override fun accept(): Socket {
        val socket = CountingSocket(receivedBytes)
        implAccept(socket)
        acceptedConnections.incrementAndGet()
        return socket
      }
    }

    override fun createServerSocket(): ServerSocket = countingServerSocket()

    override fun createServerSocket(port: Int): ServerSocket = countingServerSocket().apply {
      bind(InetSocketAddress(port))
    }

    override fun createServerSocket(port: Int, backlog: Int): ServerSocket = countingServerSocket().apply {
      bind(InetSocketAddress(port), backlog)
    }

    override fun createServerSocket(port: Int, backlog: Int, ifAddress: InetAddress?): ServerSocket =
      countingServerSocket().apply {
        bind(InetSocketAddress(ifAddress, port), backlog)
      }
  }

  private fun managedUploadClient(
    configure: OkHttpClient.Builder.() -> Unit = {}
  ): OkHttpClient = NetworkProxyRuntime.configureManagedClient(OkHttpClient.Builder())
    .proxy(Proxy.NO_PROXY)
    .cookieJar(okhttp3.CookieJar.NO_COOKIES)
    .eventListener(okhttp3.EventListener.NONE)
    .apply(configure)
    .build()

  @Test
  fun singleShotUploadInterceptorsAreIdempotentAndInstalledBeforeCookiesOnForumLaneOnly() {
    val first = NetworkProxyRuntime.configureManagedClient(OkHttpClient.Builder()).build()
    val reapplied = NetworkProxyRuntime.configureManagedClient(first.newBuilder()).build()

    assertEquals(1, reapplied.interceptors.count { it is SingleShotUploadInterceptor })
    assertEquals(1, reapplied.networkInterceptors.count { it is SingleShotUploadNetworkGuard })
    val guardIndex = reapplied.networkInterceptors.indexOfFirst { it is SingleShotUploadNetworkGuard }
    val cookieIndex = reapplied.networkInterceptors.indexOfFirst { it is CookieResponseInterceptor }
    assertTrue("SingleShotUploadNetworkGuard must run before CookieResponseInterceptor", guardIndex in 0 until cookieIndex)

    val media = NetworkProxyRuntime.configureMediaClient(reapplied.newBuilder()).build()
    assertEquals(0, media.interceptors.count { it is SingleShotUploadInterceptor })
    assertEquals(0, media.networkInterceptors.count { it is SingleShotUploadNetworkGuard })
  }

  @Test
  fun singleShotUploadBlocksAllRedirectCodesWithoutForwardingToSecondServer() {
    for (statusCode in listOf(300, 301, 302, 303, 307, 308)) {
      val serverBBytes = ByteCountingServerSocketFactory()
      okhttp3.mockwebserver.MockWebServer().use { serverA ->
        okhttp3.mockwebserver.MockWebServer().apply { serverSocketFactory = serverBBytes }.use { serverB ->
          serverA.start()
          serverB.start()
          val sinkUrl = serverB.url("/sink-$statusCode").toString()
          serverA.enqueue(
            okhttp3.mockwebserver.MockResponse()
              .setResponseCode(statusCode)
              .setHeader("Location", sinkUrl)
              .setHeader("X-Origin-Marker", "server-a")
              .setBody("redirected")
          )
          serverB.enqueue(okhttp3.mockwebserver.MockResponse().setResponseCode(200).setBody("sink-hit"))

          val client = managedUploadClient()
          val body = RepeatableMultipartUploadBody()
          val uploadUrl = serverA.url("/upload-$statusCode")
          val request = Request.Builder()
            .url(uploadUrl)
            .header(UPLOAD_SINGLE_SHOT_HEADER, "1")
            .header("X-API-Key", "secret-upload-key")
            .post(body)
            .build()

          try {
            client.newCall(request).execute().use { response ->
              assertEquals("status $statusCode must be returned to caller", statusCode, response.code)
              assertEquals("Location must be restored for $statusCode", sinkUrl, response.header("Location"))
              assertEquals("server-a", response.header("X-Origin-Marker"))
              assertEquals("response.request.url must stay on Server A for $statusCode", uploadUrl, response.request.url)
            }
            assertEquals("Server A must receive exactly one POST for $statusCode", 1, serverA.requestCount)
            val recordedA = requireNotNull(serverA.takeRequest(2, TimeUnit.SECONDS))
            assertEquals("POST", recordedA.method)
            assertEquals("secret-upload-key", recordedA.getHeader("X-API-Key"))
            assertEquals(body.contentLength(), recordedA.bodySize)
            assertTrue(
              "internal single-shot header must never reach wire for $statusCode",
              recordedA.headers.names().none { it.equals(UPLOAD_SINGLE_SHOT_HEADER, ignoreCase = true) }
            )
            assertEquals("Server B must receive zero requests for $statusCode", 0, serverB.requestCount)
            assertEquals("Server B must receive zero raw bytes for $statusCode", 0L, serverBBytes.receivedBytes.get())
            assertEquals("Server B must accept zero sockets for $statusCode", 0, serverBBytes.acceptedConnections.get())
            assertEquals("multipart body must be written once for $statusCode", 1, body.writeCount.get())
            assertEquals(body.contentLength(), body.totalBytesWritten.get())
          } finally {
            client.connectionPool.evictAll()
          }
        }
      }
    }
  }

  @Test
  fun singleShotUploadBlocks408And503RetriesAndPreservesOriginalHeaders() {
    fun verifyRetryAfter(status: Int, retryAfter: String?, uploadFailure: () -> okhttp3.mockwebserver.MockResponse) {
      okhttp3.mockwebserver.MockWebServer().use { serverA ->
        serverA.enqueue(uploadFailure())
        serverA.enqueue(okhttp3.mockwebserver.MockResponse().setResponseCode(200).setBody("unexpected-retry"))

        val client = managedUploadClient()
        val body = RepeatableMultipartUploadBody()
        val uploadUrl = serverA.url("/upload-$status")
        val request = Request.Builder()
          .url(uploadUrl)
          .header(UPLOAD_SINGLE_SHOT_HEADER, "1")
          .post(body)
          .build()

        try {
          client.newCall(request).execute().use { response ->
            assertEquals(status, response.code)
            assertEquals(retryAfter, response.header("Retry-After"))
            assertEquals(uploadUrl, response.request.url)
          }
          assertEquals(1, serverA.requestCount)
          val recorded = requireNotNull(serverA.takeRequest(2, TimeUnit.SECONDS))
          assertEquals("POST", recorded.method)
          assertTrue(recorded.headers.names().none { it.equals(UPLOAD_SINGLE_SHOT_HEADER, ignoreCase = true) })
          assertEquals(1, body.writeCount.get())
        } finally {
          client.connectionPool.evictAll()
        }
      }

      // Without a request body, masking Retry-After must still prevent a retry and restore the original header.
      okhttp3.mockwebserver.MockWebServer().use { serverA ->
        val failure = okhttp3.mockwebserver.MockResponse().setResponseCode(status)
        if (retryAfter != null) failure.setHeader("Retry-After", retryAfter)
        serverA.enqueue(failure)
        serverA.enqueue(okhttp3.mockwebserver.MockResponse().setResponseCode(200))

        val client = managedUploadClient()
        // Only the 408 case also checks the response URL.
        val expectedUrl = if (status == 408) serverA.url("/null-body-408") else null
        val request = Request.Builder()
          .url(expectedUrl ?: serverA.url("/null-body-503"))
          .header(UPLOAD_SINGLE_SHOT_HEADER, "1")
          .delete(null)
          .build()
        assertNull(request.body)

        try {
          client.newCall(request).execute().use { response ->
            assertEquals(status, response.code)
            assertEquals(retryAfter, response.header("Retry-After"))
            if (expectedUrl != null) assertEquals(expectedUrl, response.request.url)
          }
          assertEquals(1, serverA.requestCount)
        } finally {
          client.connectionPool.evictAll()
        }
      }
    }

    for (retryAfter in listOf(null, "0")) {
      verifyRetryAfter(408, retryAfter) {
        val failure = okhttp3.mockwebserver.MockResponse().setResponseCode(408).setBody("timeout")
        if (retryAfter != null) failure.setHeader("Retry-After", retryAfter)
        failure
      }
    }
    verifyRetryAfter(503, "0") {
      okhttp3.mockwebserver.MockResponse()
        .setResponseCode(503)
        .setHeader("Retry-After", "0")
        .setBody("unavailable")
    }
  }

  private fun enqueueWarmupAndDrop(serverA: okhttp3.mockwebserver.MockWebServer, retryBody: String) {
    serverA.enqueue(okhttp3.mockwebserver.MockResponse().setResponseCode(200).setBody("warm"))
    serverA.enqueue(
      okhttp3.mockwebserver.MockResponse()
        .setSocketPolicy(okhttp3.mockwebserver.SocketPolicy.DISCONNECT_AFTER_REQUEST)
    )
    serverA.enqueue(okhttp3.mockwebserver.MockResponse().setResponseCode(200).setBody(retryBody))
  }

  @Test
  fun singleShotUploadDoesNotRetryKeepAlivePostReceiveTcpDrop() {
    okhttp3.mockwebserver.MockWebServer().use { serverA ->
      enqueueWarmupAndDrop(serverA, retryBody = "unexpected-retry")

      val client = managedUploadClient {
        retryOnConnectionFailure(true)
      }
      val body = RepeatableMultipartUploadBody()
      try {
        client.newCall(Request.Builder().url(serverA.url("/warmup")).get().build()).execute().use { response ->
          assertEquals(200, response.code)
          assertEquals("warm", response.body?.string())
        }

        val uploadRequest = Request.Builder()
          .url(serverA.url("/upload-drop"))
          .header(UPLOAD_SINGLE_SHOT_HEADER, "1")
          .post(body)
          .build()
        assertThrows(IOException::class.java) {
          client.newCall(uploadRequest).execute().close()
        }

        val warmup = requireNotNull(serverA.takeRequest(2, TimeUnit.SECONDS))
        val upload = requireNotNull(serverA.takeRequest(2, TimeUnit.SECONDS))
        assertEquals("GET", warmup.method)
        assertEquals("POST", upload.method)
        assertEquals(body.contentLength(), upload.bodySize)
        assertTrue(upload.headers.names().none { it.equals(UPLOAD_SINGLE_SHOT_HEADER, ignoreCase = true) })
        assertEquals("Server A must observe warmup GET plus exactly one POST", 2, serverA.requestCount)
        assertEquals("multipart body must be written once", 1, body.writeCount.get())
      } finally {
        client.connectionPool.evictAll()
      }
    }
  }

  @Test
  fun singleShotUploadEnforcesHardNetworkAttemptFuse421AndOneShotRequestBody() {
    val body = RepeatableMultipartUploadBody()
    val oneShot = OneShotRequestBody(body)
    assertTrue(oneShot.isOneShot())
    assertEquals(body.contentType(), oneShot.contentType())
    assertEquals(body.contentLength(), oneShot.contentLength())
    assertEquals(body.isDuplex(), oneShot.isDuplex())
    oneShot.writeTo(Buffer())
    assertEquals(1, body.writeCount.get())
    assertThrows(ProtocolException::class.java) { oneShot.writeTo(Buffer()) }
    assertEquals(1, body.writeCount.get())

    // When RetryAndFollowUpInterceptor bypasses requestIsOneShot() (e.g. null body after pooled
    // keep-alive drop), SingleShotUploadNetworkGuard still hard-fuses attempt 2 with ProtocolException
    // before any second wire exchange reaches Server A.
    okhttp3.mockwebserver.MockWebServer().use { serverA ->
      enqueueWarmupAndDrop(serverA, retryBody = "unexpected-retry")
      val downstreamAttempts = AtomicInteger(0)
      val client = managedUploadClient {
        retryOnConnectionFailure(true)
        addNetworkInterceptor { chain ->
          if (chain.request().url.encodedPath == "/null-body-drop") {
            downstreamAttempts.incrementAndGet()
          }
          chain.proceed(chain.request())
        }
      }
      try {
        client.newCall(Request.Builder().url(serverA.url("/warmup")).get().build()).execute().use {
          assertEquals(200, it.code)
          assertEquals("warm", it.body?.string())
        }
        val dropRequest = Request.Builder()
          .url(serverA.url("/null-body-drop"))
          .header(UPLOAD_SINGLE_SHOT_HEADER, "1")
          .delete(null)
          .build()
        assertNull(dropRequest.body)
        val error = assertThrows(ProtocolException::class.java) {
          client.newCall(dropRequest).execute().close()
        }
        assertEquals("Single-shot upload cannot be retried", error.message)
        assertEquals("second wire attempt must be blocked before reaching transport", 1, downstreamAttempts.get())
        assertEquals("Server A must observe warmup GET plus exactly one DELETE", 2, serverA.requestCount)
      } finally {
        client.connectionPool.evictAll()
      }
    }

    // 421 Misdirected Request stays single-shot and returns 421.
    okhttp3.mockwebserver.MockWebServer().use { serverA ->
      serverA.enqueue(okhttp3.mockwebserver.MockResponse().setResponseCode(421).setBody("misdirected"))
      serverA.enqueue(okhttp3.mockwebserver.MockResponse().setResponseCode(200).setBody("unexpected-retry"))
      val client = managedUploadClient()
      val uploadBody = RepeatableMultipartUploadBody()
      val uploadUrl = serverA.url("/upload-421")
      try {
        client.newCall(
          Request.Builder()
            .url(uploadUrl)
            .header(UPLOAD_SINGLE_SHOT_HEADER, "1")
            .post(uploadBody)
            .build()
        ).execute().use { response ->
          assertEquals(421, response.code)
          assertEquals(uploadUrl, response.request.url)
        }
        assertEquals(1, serverA.requestCount)
        assertEquals(1, uploadBody.writeCount.get())
      } finally {
        client.connectionPool.evictAll()
      }
    }
  }

  @Test
  fun singleShotUploadStripsMalformedHeaderValuesBeforeWire() {
    okhttp3.mockwebserver.MockWebServer().use { serverA ->
      val cases = listOf(
        UPLOAD_SINGLE_SHOT_HEADER to "bogus",
        UPLOAD_SINGLE_SHOT_HEADER.lowercase() to "bogus",
        UPLOAD_SINGLE_SHOT_HEADER to "0",
        UPLOAD_SINGLE_SHOT_HEADER to ""
      )
      repeat(cases.size) { serverA.enqueue(okhttp3.mockwebserver.MockResponse().setResponseCode(200)) }
      val client = managedUploadClient()
      try {
        for ((headerName, headerValue) in cases) {
          val request = Request.Builder()
            .url(serverA.url("/malformed"))
            .header(headerName, headerValue)
            .post(RepeatableMultipartUploadBody())
            .build()
          client.newCall(request).execute().use { assertEquals(200, it.code) }
          val recorded = requireNotNull(serverA.takeRequest(2, TimeUnit.SECONDS))
          assertTrue(
            "malformed header $headerName=$headerValue must be stripped before wire",
            recorded.headers.names().none { it.equals(UPLOAD_SINGLE_SHOT_HEADER, ignoreCase = true) }
          )
        }
      } finally {
        client.connectionPool.evictAll()
      }
    }
  }

  @Test
  fun groupedNegativeControlsWithoutSingleShotHeaderDemonstrateOkHttpRetriesAndRedirects() {
    fun checkRetry(status: Int, retryOnFailure: Boolean, expectedPosts: Int, expectedStatus: Int) {
      okhttp3.mockwebserver.MockWebServer().use { serverA ->
        val failure = okhttp3.mockwebserver.MockResponse().setResponseCode(status)
        if (status == 503) failure.setHeader("Retry-After", "0")
        serverA.enqueue(failure)
        serverA.enqueue(okhttp3.mockwebserver.MockResponse().setResponseCode(200).setBody("retried"))
        val client = managedUploadClient { retryOnConnectionFailure(retryOnFailure) }
        val body = RepeatableMultipartUploadBody()
        try {
          client.newCall(
            Request.Builder()
              .url(serverA.url("/neg-$status"))
              .post(body)
              .build()
          ).execute().use { response ->
            assertEquals(expectedStatus, response.code)
          }
          val message = if (status == 408) {
            "408 with retryOnConnectionFailure=$retryOnFailure must send $expectedPosts POST(s)"
          } else {
            "503 + Retry-After: 0 with retryOnConnectionFailure=$retryOnFailure must still send 2 POSTs"
          }
          assertEquals(message, expectedPosts, serverA.requestCount)
          assertEquals(expectedPosts, body.writeCount.get())
        } finally {
          client.connectionPool.evictAll()
        }
      }
    }

    // Group 1: 408 follows retryOnConnectionFailure.
    checkRetry(408, retryOnFailure = true, expectedPosts = 2, expectedStatus = 200)
    checkRetry(408, retryOnFailure = false, expectedPosts = 1, expectedStatus = 408)

    // Group 2: 503 + Retry-After: 0 retries under both settings.
    checkRetry(503, retryOnFailure = true, expectedPosts = 2, expectedStatus = 200)
    checkRetry(503, retryOnFailure = false, expectedPosts = 2, expectedStatus = 200)

    // Group 3: keep-alive post-receive TCP drop without single-shot header retries and sends 2 POSTs.
    okhttp3.mockwebserver.MockWebServer().use { serverA ->
      enqueueWarmupAndDrop(serverA, retryBody = "retried")
      val client = managedUploadClient { retryOnConnectionFailure(true) }
      val body = RepeatableMultipartUploadBody()
      try {
        client.newCall(Request.Builder().url(serverA.url("/warmup")).get().build()).execute().use { response ->
          assertEquals(200, response.code)
          assertEquals("warm", response.body?.string())
        }
        client.newCall(
          Request.Builder()
            .url(serverA.url("/neg-drop"))
            .post(body)
            .build()
        ).execute().use { response ->
          assertEquals(200, response.code)
          assertEquals("retried", response.body?.string())
        }
        assertEquals("keep-alive drop without single-shot header must send warmup GET plus 2 POSTs", 3, serverA.requestCount)
        assertEquals(2, body.writeCount.get())
      } finally {
        client.connectionPool.evictAll()
      }
    }

    // Group 4: 307/308/301/302/303 under default followRedirects(true) forward to Server B with X-API-Key.
    for (statusCode in listOf(307, 308, 301, 302, 303)) {
      val serverBBytes = ByteCountingServerSocketFactory()
      okhttp3.mockwebserver.MockWebServer().use { serverA ->
        okhttp3.mockwebserver.MockWebServer().apply { serverSocketFactory = serverBBytes }.use { serverB ->
          serverA.start()
          serverB.start()
          serverA.enqueue(
            okhttp3.mockwebserver.MockResponse()
              .setResponseCode(statusCode)
              .setHeader("Location", serverB.url("/forwarded-$statusCode").toString())
          )
          serverB.enqueue(okhttp3.mockwebserver.MockResponse().setResponseCode(200).setBody("forwarded"))

          val client = managedUploadClient { followRedirects(true) }
          val body = RepeatableMultipartUploadBody()
          try {
            client.newCall(
              Request.Builder()
                .url(serverA.url("/neg-redirect-$statusCode"))
                .header("X-API-Key", "leaked-api-key")
                .post(body)
                .build()
            ).execute().use { response ->
              assertEquals(200, response.code)
            }
            assertEquals(1, serverA.requestCount)
            assertTrue("Server B must receive forwarded request for $statusCode", serverB.requestCount >= 1)
            assertTrue("Server B must receive raw bytes for $statusCode", serverBBytes.receivedBytes.get() > 0L)
            val recordedB = requireNotNull(serverB.takeRequest(2, TimeUnit.SECONDS))
            assertEquals("leaked-api-key", recordedB.getHeader("X-API-Key"))
            if (statusCode == 307 || statusCode == 308) {
              assertEquals("POST", recordedB.method)
              assertTrue("Server B must receive multipart bytes for $statusCode", recordedB.bodySize > 0L)
              assertEquals(body.contentLength(), recordedB.bodySize)
            } else {
              assertEquals("GET", recordedB.method)
            }
          } finally {
            client.connectionPool.evictAll()
          }
        }
      }
    }
  }

  @Test
  fun singleShotUploadPreservesCookieIsolationBetweenOmitAndManagedLinuxDoInclude() {
    val cert = okhttp3.tls.HeldCertificate.Builder()
      .addSubjectAlternativeName("linux.do")
      .build()
    val serverCerts = okhttp3.tls.HandshakeCertificates.Builder()
      .heldCertificate(cert)
      .build()
    val clientCerts = okhttp3.tls.HandshakeCertificates.Builder()
      .addTrustedCertificate(cert.certificate)
      .build()
    val localDns = object : okhttp3.Dns {
      override fun lookup(hostname: String) = listOf(InetAddress.getByName("127.0.0.1"))
    }
    val managedJar = ReadOnlyCookieJarContainer(
      JavaNetCookieJar(ReadOnlyWebViewCookieHandler { "_t=live-token; _forum_session=live-session" })
    )

    okhttp3.mockwebserver.MockWebServer().use { server ->
      server.useHttps(serverCerts.sslSocketFactory(), false)
      server.start()
      server.enqueue(okhttp3.mockwebserver.MockResponse().setResponseCode(200).setBody("{\"ok\":true}"))
      server.enqueue(okhttp3.mockwebserver.MockResponse().setResponseCode(200).setBody("{\"ok\":true}"))

      val uploadUrl = "https://linux.do:${server.port}/uploads.json"
      val omitClient = managedUploadClient {
        cookieJar(okhttp3.CookieJar.NO_COOKIES)
        sslSocketFactory(clientCerts.sslSocketFactory(), clientCerts.trustManager)
        dns(localDns)
      }
      val includeClient = managedUploadClient {
        cookieJar(managedJar)
        sslSocketFactory(clientCerts.sslSocketFactory(), clientCerts.trustManager)
        dns(localDns)
      }
      try {
        omitClient.newCall(
          Request.Builder()
            .url(uploadUrl)
            .header(UPLOAD_SINGLE_SHOT_HEADER, "1")
            .post(RepeatableMultipartUploadBody())
            .build()
        ).execute().use { assertEquals(200, it.code) }
        val omitRequest = requireNotNull(server.takeRequest(2, TimeUnit.SECONDS))
        assertNull("credentials: omit must send no Cookie header", omitRequest.getHeader("Cookie"))
        assertTrue(omitRequest.headers.names().none { it.equals(UPLOAD_SINGLE_SHOT_HEADER, ignoreCase = true) })

        includeClient.newCall(
          Request.Builder()
            .url(uploadUrl)
            .header(UPLOAD_SINGLE_SHOT_HEADER, "1")
            .post(RepeatableMultipartUploadBody())
            .build()
        ).execute().use { assertEquals(200, it.code) }
        val includeRequest = requireNotNull(server.takeRequest(2, TimeUnit.SECONDS))
        assertEquals("_t=live-token; _forum_session=live-session", includeRequest.getHeader("Cookie"))
        assertTrue(includeRequest.headers.names().none { it.equals(UPLOAD_SINGLE_SHOT_HEADER, ignoreCase = true) })
      } finally {
        omitClient.connectionPool.evictAll()
        includeClient.connectionPool.evictAll()
      }
    }
  }

  @Test
  fun singleShotUploadFailsClosedThroughBlockedProxyPort9() {
    okhttp3.mockwebserver.MockWebServer().use { trapServer ->
      trapServer.start()
      trapServer.enqueue(okhttp3.mockwebserver.MockResponse().setResponseCode(200).setBody("bypassed"))
      NetworkProxyRuntime.blockNetworkRequests()
      val client = NetworkProxyRuntime.configureManagedClient(OkHttpClient.Builder())
        .cookieJar(okhttp3.CookieJar.NO_COOKIES)
        .eventListener(okhttp3.EventListener.NONE)
        .dns(loopbackDns())
        .connectTimeout(3, TimeUnit.SECONDS)
        .readTimeout(3, TimeUnit.SECONDS)
        .build()
      val body = RepeatableMultipartUploadBody()
      try {
        val selected = client.proxySelector.select(java.net.URI("https://tc.qdqqd.com/uploadmt"))
        assertEquals(1, selected.size)
        assertEquals(Proxy.Type.HTTP, selected.single().type())
        assertEquals(9, (selected.single().address() as InetSocketAddress).port)

        assertThrows(IOException::class.java) {
          client.newCall(
            Request.Builder()
              .url("http://upload.example.invalid:${trapServer.port}/upload")
              .header(UPLOAD_SINGLE_SHOT_HEADER, "1")
              .post(body)
              .build()
          ).execute().close()
        }
        assertEquals("blocked proxy must prevent any request from reaching the direct host", 0, trapServer.requestCount)
        assertEquals("blocked proxy must fail before writing request body", 0, body.writeCount.get())
      } finally {
        client.connectionPool.evictAll()
        NetworkProxyRuntime.blockNetworkRequests()
      }
    }
  }
}
