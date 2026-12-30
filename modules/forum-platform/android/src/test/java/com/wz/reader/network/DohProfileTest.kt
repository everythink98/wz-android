package com.wz.reader

import java.io.EOFException
import java.io.IOException
import java.net.InetAddress
import java.net.Proxy
import java.net.SocketException
import java.net.SocketTimeoutException
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import javax.net.ssl.SSLHandshakeException
import okhttp3.Dns
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.ResponseBody.Companion.asResponseBody
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okhttp3.mockwebserver.SocketPolicy
import okio.Buffer
import okio.ByteString.Companion.decodeBase64
import okio.ForwardingSource
import okio.buffer
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Test

class DohProfileTest : DohTestFixture() {
  private val main = profile.endpoint.toString()
  private val extra = "https://ech.example/dns-query"
  private val mainIp = "93.90.80.2"
  private val otherIp = "93.90.80.3"

  @Test fun legacyFollowsTheAddressProfileWhileExplicitEndpointsOwnTheirSeeds() {
    fun read(vararg pairs: Pair<String, Any>) =
      EncryptedDnsProfile.fromBridge(mapOf("protocol" to "doh", "endpoint" to main, *pairs))
    assertEquals(profile, read())
    val seeds = "seeds" to listOf(mainIp)
    assertEquals(listOf(mainIp), read(seeds).echSeeds)
    assertEquals(emptyList<String>(), EncryptedDnsProfile(profile.endpoint, profile.endpoint, listOf(mainIp)).echSeeds)
    for (url in listOf(main, extra)) {
      val selected = "echEndpoint" to url
      assertEquals(emptyList<String>(), read(seeds, selected).echSeeds)
      assertEquals(emptyList<String>(), read(seeds, selected, "echSeeds" to emptyList<String>()).echSeeds)
      assertEquals(listOf(otherIp), read(seeds, selected, "echSeeds" to listOf(otherIp)).echSeeds)
    }
    // Private HTTPS resolvers already saved by older versions remain readable.
    assertEquals("192.168.1.1", read("endpoint" to "https://192.168.1.1/dns-query").endpoint.host)
  }

  @Test fun invalidOverridesAreRejectedBeforeAnyLookup() {
    val baseline = mapOf("endpoint" to main, "echEndpoint" to extra)
    val invalid = listOf(
      "endpoint" to "http://resolver.example/",
      "echEndpoint" to "https://@resolver.example/path",
      "echEndpoint" to "https://resolver.example/path?query",
      "echEndpoint" to null,
      "seeds" to "93.90.80.2",
      "seeds" to listOf("host.example"),
      "seeds" to listOf("127.0.0.1"),
      "echSeeds" to listOf("::1"),
      "echSeeds" to listOf("::ffff:127.0.0.1"),
      "echSeeds" to listOf(null),
      "echSeeds" to List(9) { "93.90.80.${it + 1}" }
    )
    for (field in invalid) {
      assertThrows(IllegalArgumentException::class.java) { EncryptedDnsProfile.fromBridge(baseline + field) }
    }
    assertThrows(IllegalArgumentException::class.java) {
      EncryptedDnsProfile.fromBridge(mapOf("endpoint" to main, "echSeeds" to listOf(otherIp)))
    }
    assertThrows(IllegalArgumentException::class.java) {
      EncryptedDnsProfile.fromBridge(mapOf("endpoint" to "https://$mainIp/", "seeds" to listOf(otherIp)))
    }
  }

  @Test fun onlyHttpsQuestionsUseTheSelectedServiceIncludingItsOwnBootstrap() {
    MockWebServer().use { web ->
      val trust = web.startHttps("resolver.example", "ech.example")
      val attempts = CopyOnWriteArrayList<String>()
      val routes = CopyOnWriteArrayList<Pair<String, String>>()
      fun RecordedRequest.query() = requireNotNull(requestUrl?.queryParameter("dns")?.decodeBase64()).toByteArray()
      web.dispatcher = object : Dispatcher() {
        override fun dispatch(request: RecordedRequest): MockResponse {
          return MockResponse().setHeader("Content-Type", "application/dns-message")
            .setBody(Buffer().write(answerFor(request.query(), ech = true)))
        }
      }
      val client = OkHttpClient.Builder().proxy(Proxy.NO_PROXY).callTimeout(4, TimeUnit.SECONDS)
        .dns(object : Dns {
          override fun lookup(hostname: String): List<InetAddress> = error("unexpected system DNS")
        })
        .socketFactory(fixtureSockets(web, attempts))
        .addNetworkInterceptor { chain ->
          val peer = requireNotNull(chain.connection()).route().socketAddress.address
          routes.add(chain.request().url.host to requireNotNull(peer.hostAddress))
          chain.proceed(chain.request())
        }
        .sslSocketFactory(trust.sslSocketFactory(), trust.trustManager).build()
      val split = EncryptedDnsProfile.fromBridge(mapOf(
        "endpoint" to main, "seeds" to listOf(mainIp),
        "echEndpoint" to extra, "echSeeds" to listOf(otherIp)
      ))
      val dns = DohResolver(split, client)
      try {
        val resolved = dns.resolve(host)
        assertArrayEquals(unknownConfig, resolved.currentEch())
        assertEquals(mainIp, resolved.addresses.single().hostAddress)
        val receipts = List(3) {
          val request = requireNotNull(web.takeRequest(3, TimeUnit.SECONDS))
          val authority = request.getHeader(":authority") ?: request.getHeader("Host")
          val query = request.query()
          val type = query[query.size - 3].toInt()
          "$authority/$type"
        }
        assertEquals(listOf("ech.example/65", "resolver.example/1", "resolver.example/28"), receipts.sorted())
        assertEquals(setOf(mainIp, otherIp), attempts.toSet())
        assertEquals(setOf("resolver.example" to mainIp, "ech.example" to otherIp), routes.toSet())
      } finally {
        dns.close()
      }
    }
  }

  @Test fun sharedReadOnlyLookupRetriesJustOnceBeforeHeaders() {
    for (cause in listOf(SocketException(), EOFException(), IOException(EOFException()))) {
      val count = AtomicInteger()
      val dns = resolver { query ->
        if (count.incrementAndGet() == 1) throw cause
        answer(query, service(unknownConfig))
      }
      try {
        assertArrayEquals(unknownConfig, dns.echConfig(host))
        assertEquals(2, count.get())
      } finally { dns.close() }
    }
  }

  @Test fun ipv6SurvivesTwoAddressResetsWithTheSameEch() =
    checkFamilyDisconnect(DohMessage.A, "2606:4700:4700::1111")

  @Test fun ipv4SurvivesTwoAddressResetsWithTheSameEch() =
    checkFamilyDisconnect(DohMessage.AAAA, mainIp)

  private fun checkFamilyDisconnect(failingType: Int, expectedIp: String) {
    val expected = InetAddress.getByName(expectedIp)
    for (failure in listOf(SocketException(), EOFException(), IOException(EOFException()))) {
      val queries = CopyOnWriteArrayList<Int>()
      val attempts = CountDownLatch(2)
      val dns = resolver { query ->
        val type = query[query.size - 3].toInt()
        queries.add(type)
        when (type) {
          DohMessage.HTTPS -> answer(query, service(unknownConfig))
          failingType -> {
            attempts.countDown()
            throw failure
          }
          else -> {
            // Force the retry to finish before the optional AAAA wait can expire.
            attempts.reached()
            answer(query, expected.address)
          }
        }
      }
      try {
        val result = dns.resolve(host)
        assertEquals(listOf(expected), result.addresses)
        assertArrayEquals(unknownConfig, result.currentEch())
        assertEquals(listOf(DohMessage.A, failingType, DohMessage.AAAA, DohMessage.HTTPS), queries.sorted())
      } finally { dns.close() }
    }
  }

  @Test fun twoDisconnectedFamiliesDoNotSupplyAnAddress() {
    val queries = CopyOnWriteArrayList<Int>()
    val dns = resolver { query ->
      val type = query[query.size - 3].toInt()
      queries.add(type)
      if (type != DohMessage.HTTPS) throw EOFException()
      answer(query, service(unknownConfig))
    }
    try {
      assertThrows(IOException::class.java) { dns.resolve(host) }
      assertEquals(listOf(1, 1, 28, 28, 65), queries.sorted())
    } finally { dns.close() }
  }

  @Test fun aResetDoesNotStartAnExtraQueryOnASequentialHttpRelay() {
    val queries = CopyOnWriteArrayList<Int>()
    val dns = resolver { query ->
      val type = query[query.size - 3].toInt()
      queries.add(type)
      if (type == DohMessage.A) throw SocketException()
      answer(query, InetAddress.getByName("2606:4700:4700::1111").address)
    }
    try {
      assertThrows(IOException::class.java) { dns.addresses(host).first() }
      assertEquals(listOf(DohMessage.A, DohMessage.A), queries)
    } finally { dns.close() }
  }

  @Test fun aPublicAddressCannotMaskANetworkChangeDuringADisconnect() {
    val network = AtomicInteger(1)
    val dns = resolver(network = { network.get().toLong() }) { query ->
      if (query[query.size - 3].toInt() == DohMessage.AAAA) {
        network.incrementAndGet()
        throw SocketException()
      }
      answerFor(query, ech = true)
    }
    try {
      assertEquals(mainIp, dns.addresses(host).first().hostAddress)
      assertArrayEquals(unknownConfig, dns.echConfig(host))
      assertThrows(IOException::class.java) { dns.resolve(host) }
    } finally { dns.close() }
  }

  @Test fun anInterruptedResponseBodyCannotBeIgnoredWhenTheOtherFamilySucceeds() {
    val ipv6 = InetAddress.getByName("2606:4700:4700::1111")
    for (failure in listOf(SocketException(), EOFException(), SocketTimeoutException())) {
      val count = AtomicInteger()
      val client = OkHttpClient.Builder().addInterceptor { chain ->
        val query = requireNotNull(chain.request().url.queryParameter("dns")?.decodeBase64()).toByteArray()
        val source = when (query[query.size - 3].toInt()) {
          DohMessage.A -> {
            count.incrementAndGet()
            object : ForwardingSource(Buffer()) {
              override fun read(sink: Buffer, byteCount: Long): Long = throw failure
            }.buffer()
          }
          DohMessage.AAAA -> Buffer().write(answer(query, ipv6.address))
          else -> Buffer().write(answer(query, service(unknownConfig)))
        }
        Response.Builder().request(chain.request()).protocol(Protocol.HTTP_2).code(200).message("OK")
          .header("Content-Type", "application/dns-message").body(source.asResponseBody()).build()
      }.build()
      val dns = DohResolver(profile, client)
      try {
        assertThrows(IOException::class.java) { dns.resolve(host) }
        assertEquals(1, count.get())
      } finally { dns.close() }
    }
  }

  @Test fun explicitUnseededHttpsDoesNotBorrowAPooledSeedEvenAtTheSameUrl() {
    MockWebServer().use { web ->
      val trust = web.startHttps("resolver.example")
      val attempts = CopyOnWriteArrayList<String>()
      val client = OkHttpClient.Builder().proxy(Proxy.NO_PROXY).dns(object : Dns {
        override fun lookup(hostname: String): List<InetAddress> {
          require(hostname == "resolver.example")
          return listOf(InetAddress.getByName(otherIp))
        }
      }).socketFactory(fixtureSockets(web, attempts))
        .sslSocketFactory(trust.sslSocketFactory(), trust.trustManager).build()
      for (type in listOf(DohMessage.A, DohMessage.HTTPS)) {
        web.enqueue(MockResponse().setHeader("Content-Type", "application/dns-message")
          .setBody(Buffer().write(answerFor(DohMessage.query(host, type), ech = true))))
      }
      val dns = DohResolver(EncryptedDnsProfile(profile.endpoint, profile.endpoint, listOf(mainIp)), client)
      try {
        assertEquals(mainIp, dns.addresses(host).first().hostAddress)
        assertArrayEquals(unknownConfig, dns.echConfig(host))
        assertEquals(listOf(mainIp, otherIp), attempts)
      } finally { dns.close() }
    }
  }

  @Test fun freshConnectionCanUseAnotherSeedOfTheSameProvider() {
    MockWebServer().use { web ->
      val trust = web.startHttps("resolver.example")
      val attempts = CopyOnWriteArrayList<String>()
      val client = OkHttpClient.Builder().proxy(Proxy.NO_PROXY)
        .socketFactory(fixtureSockets(web, attempts) {
          if (attempts.size == 1) throw SocketException("unreachable")
        })
        .sslSocketFactory(trust.sslSocketFactory(), trust.trustManager).build()
      val query = DohMessage.query(host, DohMessage.HTTPS)
      web.enqueue(MockResponse().setHeader("Content-Type", "application/dns-message")
        .setBody(Buffer().write(answerFor(query, ech = true))))
      val dns = DohResolver(EncryptedDnsProfile(profile.endpoint, seeds = listOf(mainIp, otherIp)), client)
      try {
        assertArrayEquals(unknownConfig, dns.echConfig(host))
        assertEquals(listOf(mainIp, otherIp), attempts)
        assertEquals(1, web.requestCount)
      } finally { dns.close() }
    }
  }

  @Test fun timeoutDuringTheResponseBodyDoesNotRepeatTheQuery() {
    val count = AtomicInteger()
    val client = OkHttpClient.Builder().addInterceptor { chain ->
      count.incrementAndGet()
      val source = object : ForwardingSource(Buffer()) {
        override fun read(sink: Buffer, byteCount: Long): Long = throw SocketTimeoutException()
      }
      Response.Builder().request(chain.request()).protocol(Protocol.HTTP_2).code(200).message("OK")
        .header("Content-Type", "application/dns-message").body(source.buffer().asResponseBody()).build()
    }.build()
    val dns = DohResolver(profile, client)
    try {
      assertThrows(SocketTimeoutException::class.java) { dns.echConfig(host) }
      assertEquals(1, count.get())
      assertThrows(HttpsLookupFailure::class.java) { dns.resolve(host, allowConfigTimeout = true) }
    } finally { dns.close() }
  }

  @Test fun configTimeoutIsOptInAndDoesNotBecomeAnEmptyHttpsAnswer() {
    val requests = AtomicInteger()
    val dns = resolver { q ->
      if (q.contentEquals(DohMessage.query(host, DohMessage.HTTPS))) {
        when (requests.incrementAndGet()) {
          in 1..6 -> throw SocketTimeoutException()
          7 -> answer(q)
          else -> answer(q, service(unknownConfig))
        }
      } else answerFor(q)
    }
    try {
      assertEquals(DohEchStatus.UNKNOWN, dns.resolve(mainIp).echStatus)
      assertThrows(HttpsLookupFailure::class.java) { dns.resolve(host) }
      assertEquals(2, requests.get())
      val fallback = dns.resolve(host, allowConfigTimeout = true)
      assertEquals(DohEchStatus.TIMEOUT, fallback.echStatus)
      assertNull(fallback.currentEch())
      assertEquals(listOf(mainIp), fallback.addresses.map { it.hostAddress })
      assertEquals(4, requests.get())
      assertThrows(SocketTimeoutException::class.java) { dns.echConfig(host) }
      val empty = dns.resolve(host, allowConfigTimeout = true)
      assertEquals(DohEchStatus.ABSENT, empty.echStatus)
      assertEquals(false, empty.service!!.matches(fallback.service!!))
      assertThrows(IOException::class.java) { fallback.currentEch() }
      val configured = dns.resolve(host, allowConfigTimeout = true)
      assertEquals(DohEchStatus.CONFIGURED, configured.echStatus)
      assertArrayEquals(unknownConfig, configured.currentEch())
      assertEquals(8, requests.get())
    } finally { dns.close() }
  }

  @Test fun strictAndBusinessReadersCanShareTheSameTimedOutQuery() {
    val strictWaiting = CountDownLatch(1)
    val businessWaiting = CountDownLatch(1)
    val count = AtomicInteger()
    val dns = resolver { q ->
      if (q.contentEquals(DohMessage.query(host, DohMessage.HTTPS))) {
        count.incrementAndGet()
        strictWaiting.reached()
        businessWaiting.reached()
        throw SocketTimeoutException()
      }
      answerFor(q)
    }
    try {
      val strict = background {
        val lookup = dns.newLookup(checkClient = { strictWaiting.countDown() })
        assertThrows(HttpsLookupFailure::class.java) { dns.resolve(host, lookup = lookup) }
      }
      val business = background {
        val lookup = dns.newLookup(checkClient = { businessWaiting.countDown() })
        dns.resolve(host, lookup = lookup, allowConfigTimeout = true)
      }
      strict.get(3, TimeUnit.SECONDS)
      assertEquals(DohEchStatus.TIMEOUT, business.get(3, TimeUnit.SECONDS).echStatus)
      assertEquals(2, count.get())
    } finally { dns.close() }
  }

  @Test fun configTimeoutCannotSupersedeAnActiveBindingOrIgnoreAnAlias() {
    for (ech in listOf(true, false)) {
      val count = AtomicInteger()
      val dns = resolver(age = "3") { q ->
        when {
          q.contentEquals(DohMessage.query(host, DohMessage.HTTPS)) -> {
            if (count.incrementAndGet() > 1) throw SocketTimeoutException()
            if (ech) answer(q, service(unknownConfig)) else answer(q, alias())
          }
          else -> answerFor(q)
        }
      }
      try {
        val active = dns.resolve(host)
        assertThrows(HttpsLookupFailure::class.java) { dns.resolve(host, allowConfigTimeout = true) }
        if (ech) assertArrayEquals(unknownConfig, active.currentEch()) else assertNull(active.currentEch())
      } finally { dns.close() }
    }
    val dns = resolver { q ->
      when {
        q.contentEquals(DohMessage.query(host, DohMessage.HTTPS)) -> answer(q, alias())
        q.contentEquals(DohMessage.query("cdn.example", DohMessage.HTTPS)) -> throw SocketTimeoutException()
        else -> answerFor(q)
      }
    }
    try {
      assertThrows(HttpsLookupFailure::class.java) { dns.resolve(host, allowConfigTimeout = true) }
    } finally { dns.close() }
  }

  @Test fun configTimeoutCannotMaskBadAnswersCertificateFailuresResetsOrNetworkChanges() {
    for (mode in listOf("invalid", "certificate", "reset", "first-reset", "network", "interrupted")) {
      val count = AtomicInteger()
      val network = AtomicInteger(1)
      val dns = resolver(network = { network.get().toLong() }) { q ->
        if (!q.contentEquals(DohMessage.query(host, DohMessage.HTTPS))) return@resolver answerFor(q)
        if (count.incrementAndGet() == 1) {
          if (mode == "first-reset") throw SocketException("reset")
          throw SocketTimeoutException()
        }
        when (mode) {
          "invalid" -> byteArrayOf(0, 0, 0)
          "certificate" -> throw SSLHandshakeException("certificate")
          "reset" -> throw SocketException("reset")
          "interrupted" -> throw java.io.InterruptedIOException("cancelled")
          else -> {
            if (mode == "network") network.incrementAndGet()
            throw SocketTimeoutException()
          }
        }
      }
      try {
        assertThrows(mode, HttpsLookupFailure::class.java) { dns.resolve(host, allowConfigTimeout = true) }
        assertEquals(2, count.get())
      } finally { dns.close() }
    }
  }

  @Test fun configTimeoutRequiresAnIndependentlySuccessfulAddressLookup() {
    for (type in listOf(DohMessage.A, DohMessage.AAAA)) {
      val dns = resolver { q ->
        when (q[q.size - 3].toInt()) {
          DohMessage.HTTPS, type -> throw SocketTimeoutException()
          DohMessage.AAAA -> answer(q, InetAddress.getByName("2606:4700:4700::1111").address)
          else -> answerFor(q)
        }
      }
      try {
        assertThrows(java.net.UnknownHostException::class.java) { dns.resolve(host, allowConfigTimeout = true) }
      } finally { dns.close() }
    }
  }

  @Test fun onlyTheSilentConfigProviderIsRetriedAndTheNextLookupCanUseEch() {
    MockWebServer().use { web ->
      val trust = web.startHttps("resolver.example", "ech.example")
      val count = AtomicInteger()
      val configHosts = CopyOnWriteArrayList<String>()
      web.dispatcher = object : Dispatcher() {
        override fun dispatch(request: RecordedRequest): MockResponse {
          val q = requireNotNull(request.requestUrl?.queryParameter("dns")?.decodeBase64()).toByteArray()
          if (q[q.size - 3].toInt() == DohMessage.HTTPS) {
            configHosts.add(requireNotNull(request.getHeader(":authority") ?: request.getHeader("Host")))
            if (count.incrementAndGet() <= 2) return MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE)
          }
          return MockResponse().setHeader("Content-Type", "application/dns-message")
            .setBody(Buffer().write(answerFor(q, ech = true)))
        }
      }
      val client = OkHttpClient.Builder().proxy(Proxy.NO_PROXY).callTimeout(1, TimeUnit.SECONDS)
        .socketFactory(fixtureSockets(web, CopyOnWriteArrayList()))
        .sslSocketFactory(trust.sslSocketFactory(), trust.trustManager).build()
      val split = EncryptedDnsProfile.fromBridge(mapOf(
        "endpoint" to main, "seeds" to listOf(mainIp),
        "echEndpoint" to extra, "echSeeds" to listOf(otherIp)
      ))
      val dns = DohResolver(split, client)
      try {
        val fallback = dns.resolve(host, allowConfigTimeout = true)
        assertEquals(DohEchStatus.TIMEOUT, fallback.echStatus)
        assertEquals(mainIp, fallback.addresses.single().hostAddress)
        assertEquals(listOf("ech.example", "ech.example"), configHosts)
        val next = dns.resolve(host, allowConfigTimeout = true)
        assertArrayEquals(unknownConfig, next.currentEch())
        assertEquals(3, configHosts.size)
        assertThrows(IOException::class.java) { fallback.currentEch() }
      } finally { dns.close() }
    }
  }

  @Test fun resetCannotCrossANetworkChangeOrExhaustedBudget() {
    for (switchNetwork in listOf(true, false)) {
      var network = 1L
      var elapsed = 0L
      val count = AtomicInteger()
      val dns = resolver(now = { elapsed }, network = { network }) {
        count.incrementAndGet()
        if (switchNetwork) network++ else elapsed = TimeUnit.SECONDS.toNanos(9)
        throw SocketTimeoutException()
      }
      try {
        assertThrows(IOException::class.java) { dns.echConfig(host) }
        assertEquals(1, count.get())
      } finally { dns.close() }
    }
  }

  @Test fun serviceFailureNeverFallsBackToAnAddressProvider() {
    val hosts = mutableListOf<String>()
    val client = OkHttpClient.Builder().addInterceptor { chain ->
      hosts.add(chain.request().url.host)
      throw SocketException("reset")
    }.build()
    val dns = DohResolver(EncryptedDnsProfile.fromBridge(mapOf("endpoint" to main, "echEndpoint" to extra)), client)
    try {
      assertThrows(IOException::class.java) { dns.echConfig(host) }
      assertEquals(listOf("ech.example", "ech.example"), hosts)
    } finally { dns.close() }
  }

  @Test fun unconditionalGuardKeepsOriginalHeadersAndForbidsFollowUps() {
    MockWebServer().use { web ->
      val base = OkHttpClient.Builder().addInterceptor(SingleShotUploadInterceptor())
        .addNetworkInterceptor(SingleShotUploadNetworkGuard())
      val client = OkHttpSingleExchange.install(base).followRedirects(false).build()
      try {
        for (status in listOf(408, 503)) {
          web.enqueue(MockResponse().setResponseCode(status).setHeader("Retry-After", "0").setBody("later"))
          val request = Request.Builder().url(web.url("/once"))
            .header(UPLOAD_SINGLE_SHOT_HEADER, "0")
            .header("Accept", "text/plain")
            .apply { if (status == 408) post("data".toRequestBody()) }.build()
          client.newCall(request).execute().use {
            assertEquals(status, it.code)
            assertEquals("0", it.header("Retry-After"))
            assertEquals("later", it.body!!.string())
          }
          val sent = requireNotNull(web.takeRequest(3, TimeUnit.SECONDS))
          assertNull(sent.getHeader(UPLOAD_SINGLE_SHOT_HEADER))
          assertEquals("text/plain", sent.getHeader("Accept"))
        }
        assertEquals(2, web.requestCount)
      } finally { client.connectionPool.evictAll() }
    }
  }
}
