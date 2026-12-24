package com.wz.reader

import java.io.IOException
import java.net.InetAddress
import java.net.Proxy
import java.net.SocketTimeoutException
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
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
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class DohLifecycleTest : DohTestFixture() {
  private val runtime = NetworkProxyRuntime

  @Test fun disconnectCancelsAnUnfinishedTcpConnectionWithoutTryingTheNextAddress() {
    val started = CountDownLatch(1)
    val stopped = CountDownLatch(1)
    val attempts = AtomicInteger()
    val dns = twoAddressResolver()
    val relay = LocalNetworkProxyServer(profile, encryptedDns = dns) { socket, _, timeout ->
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

  @Test fun abandonedTunnelsReleaseTheirDnsAndConnectionSlots() {
    val started = CountDownLatch(32)
    val cancelled = CountDownLatch(32)
    val attempts = AtomicInteger()
    val resume = CountDownLatch(1)
    val dns = resolver(cancelled = cancelled) {
      if (attempts.incrementAndGet() > 32) throw IOException("new connection reached DNS")
      started.countDown()
      check(resume.await(8, TimeUnit.SECONDS))
      throw SocketTimeoutException("detached client")
    }
    val relay = LocalNetworkProxyServer(profile, encryptedDns = dns)
    val clients = mutableListOf<java.net.Socket>()
    fun connect(index: Int) = java.net.Socket("127.0.0.1", relay.port).also {
      clients.add(it)
      it.soTimeout = 3000
      val target = "site$index.example:443"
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
    } finally {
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
