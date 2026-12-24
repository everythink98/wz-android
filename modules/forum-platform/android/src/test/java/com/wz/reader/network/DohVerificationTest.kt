package com.wz.reader

import android.net.Uri
import android.webkit.WebResourceRequest
import java.io.IOException
import java.net.InetAddress
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import okhttp3.Call
import okhttp3.Connection
import okhttp3.Dns
import okhttp3.EventListener
import okhttp3.Protocol
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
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
  private val script = object : WebResourceRequest {
    override fun getUrl() = Uri.parse("https://$host/second.js")
    override fun getMethod() = "GET"
    override fun getRequestHeaders() = mapOf("Sec-Fetch-Dest" to "script")
    override fun isForMainFrame() = false
    override fun hasGesture() = false
    override fun isRedirect() = false
  }

  private fun withVerification(dns: DohResolver, run: (LinuxDoVerificationRequests) -> Unit) {
    val route = runtime.encryptedTransport(dns)
    try {
      runtime.setLocalProxyPort(49152, route)
      LinuxDoVerificationRequests(route).use(run)
    } finally {
      runtime.blockNetworkRequests()
      dns.close()
    }
  }

  @Test fun loginAndAuthorizationUseBrowserTransportInsideTheVerificationWindow() {
    val dns = resolver { q -> answer(q, service(unknownConfig)) }
    fun page(url: String) = object : WebResourceRequest by script {
      override fun getUrl() = Uri.parse(url)
      override fun isForMainFrame() = true
      override fun getRequestHeaders() = mapOf("Sec-Fetch-Dest" to "document")
    }
    withVerification(dns) { handler ->
      for (path in listOf("/login", "/login?next=latest", "/auth/github", "/auth/github/callback")) {
        assertEquals(null, handler.intercept(page("https://linux.do$path")))
      }
      assertEquals(502, handler.intercept(page("https://cdk.linux.do/login"))!!.statusCode)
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

  @Test fun repeatedHttpsQueryErrorsAreNotReportedAsAddressFailures() {
    for (failure in listOf("first", "address", "second")) {
      val queries = AtomicInteger()
      val dns = resolver(age = "2") { q ->
        val failed = if (q.contentEquals(DohMessage.query(host, 65))) {
          val n = queries.incrementAndGet()
          failure == "first" || failure == "second" && n == 2
        } else failure == "address"
        if (failed) answer(q).apply { this[3] = -126 }
        else if (q.contentEquals(DohMessage.query(host, 65))) answer(q, service(unknownConfig))
        else answer(q)
      }
      withVerification(dns) { view ->
        assertEquals(502, view.intercept(script)!!.statusCode)
        val event = ReadNetworkDiagnostics.snapshot().last().fields
        assertEquals("dns", event["verificationFailure"])
        assertEquals(if (failure == "address") "address" else "https", event["dnsQuery"])
        assertEquals(if (failure == "first") 1 else 2, queries.get())
      }
    }
  }

  @Test fun updatedPreflightReplacesAnIdleVerificationConnection() {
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
      val trust = web.startHttps(host)
      val attempts = mutableListOf<String>()
      val client = verificationClient(route).newBuilder()
        .socketFactory(fixtureSockets(web, attempts))
        .sslSocketFactory(trust.sslSocketFactory(), trust.trustManager)
        .eventListener(object : EventListener() {
          // The local TLS fixture stands in for ECH only on newly established connections.
          override fun connectionAcquired(call: Call, connection: Connection) {
            DohCallScope.recordTlsSocket(connection.socket())
          }
        }).build()
      val view = LinuxDoVerificationRequests(route, client)
      try {
        repeat(2) {
          assertEquals("script", view.intercept(script)!!.data.bufferedReader().use { it.readText() })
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

  @Test fun closingHandlerCancelsPreflightWithoutClosingTheRoute() {
    val entered = CountDownLatch(1)
    val cancelled = CountDownLatch(1)
    val release = CountDownLatch(1)
    val count = AtomicInteger()
    val dns = resolver(cancelled = cancelled) { query ->
      if (count.incrementAndGet() > 1) return@resolver answerFor(query)
      entered.countDown()
      release.reached()
      throw java.net.SocketTimeoutException("test")
    }
    withVerification(dns) { handler ->
      try {
        val result = background { handler.intercept(script)!!.statusCode }
        assertTrue(entered.await(3, TimeUnit.SECONDS))
        handler.close()
        assertTrue(cancelled.await(2, TimeUnit.SECONDS))
        assertEquals(502, result.get(1, TimeUnit.SECONDS))
        assertEquals(1, count.get())
        assertEquals("93.90.80.2", dns.addresses(host).first().hostAddress)
      } finally {
        release.countDown()
      }
    }
  }

  @Test fun closingHandlerRejectsLateScriptsAndStopsStreaming() = closeDuringScript(true)
  @Test fun switchingRoutesAlsoStopsAVerificationHandlerThatHasNotBeenDestroyed() = closeDuringScript(false)

  private fun closeDuringScript(destroy: Boolean) {
    val dns = resolver { q -> answerFor(q, ech = true) }
    val route = runtime.encryptedTransport(dns)
    runtime.setLocalProxyPort(49152, route)
    MockWebServer().use { web ->
      web.enqueue(MockResponse().setBody("first").setBodyDelay(2, TimeUnit.SECONDS))
      web.enqueue(MockResponse().setBody("late"))
      val trust = web.startHttps(host)
      lateinit var view: LinuxDoVerificationRequests
      var protocol: Protocol? = null
      lateinit var firstSocket: java.net.Socket
      val cancelled = CountDownLatch(1)
      val base = verificationClient(route).newBuilder()
        // The handler preflight still selects ECH. Only the test server's transport
        // uses a local certificate and synthetic IP instead of a real ECH endpoint.
        .dns(object : Dns {
          override fun lookup(hostname: String) = listOf(InetAddress.getByAddress(byteArrayOf(93, 90, 80, 2)))
        })
        .socketFactory(fixtureSockets(web, mutableListOf()))
        .sslSocketFactory(trust.sslSocketFactory(), trust.trustManager)
        .eventListener(object : EventListener() {
          override fun connectionAcquired(call: Call, connection: Connection) {
            protocol = connection.protocol()
            firstSocket = connection.socket()
          }
          override fun canceled(call: Call) {
            if (call.request().url.encodedPath == "/first.js") cancelled.countDown()
          }
          override fun callStart(call: Call) {
            if (call.request().url.encodedPath != "/second.js") return
            if (destroy) view.close() else {
              runtime.blockNetworkRequests()
              dns.close()
              runtime.setLocalProxyPort(null)
            }
          }
        }).build()
      view = LinuxDoVerificationRequests(route, base)
      try {
        val first = object : WebResourceRequest by script {
          override fun getUrl() = Uri.parse("https://$host/first.js")
        }
        val resource = requireNotNull(view.intercept(first))
        assertEquals(200, resource.statusCode)
        assertEquals(Protocol.HTTP_2, protocol)
        resource.data.use {
          assertEquals(502, view.intercept(script)!!.statusCode)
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
