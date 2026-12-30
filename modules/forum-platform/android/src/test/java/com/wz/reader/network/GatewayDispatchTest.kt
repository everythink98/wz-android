package com.wz.reader

import java.io.IOException
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import okhttp3.Cookie
import okhttp3.CookieJar
import okhttp3.HttpUrl
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.Assert.*
import org.junit.Test

class GatewayDispatchTest : DohTestFixture() {
  private val runtime = NetworkProxyRuntime
  private val request = Request.Builder().url("https://$host/").build()
  private fun ok(r: Request, code: Int = 200) = Response.Builder().request(r).code(code)
    .message("Reply").protocol(Protocol.HTTP_2).body("received".toResponseBody())

  private fun runWith(
    dns: DohResolver?, sender: GatewaySender,
    test: (OkHttpClient, OkHttpClient?, ReadNetworkRuntimeGeneration) -> Unit
  ) {
    val route = dns?.let(runtime::encryptedTransport)
    runtime.setLocalProxyPort(if (route == null) null else 49152, route)
    val base = OkHttpClient()
    val generation = ReadNetworkRuntimeGeneration(900, base, CookieJar.NO_COOKIES, NetworkProxySelector()) { sender }
    try {
      val native = generation.configureManagedClient(base.newBuilder()).build()
      val browser = route?.let { browserClient(it.dns, sender) { true } }
      test(native, browser, generation)
    } finally {
      runtime.blockNetworkRequests()
      generation.finishRetirement()
      dns?.close()
    }
  }

  @Test fun identicalAddressesDoNotJoinDifferentServiceSelections() {
    var aliasTarget = "one.example"
    val dns = resolver(age = "2") { q ->
      if (q.contentEquals(DohMessage.query(host, DohMessage.HTTPS))) answer(q, alias(aliasTarget))
      else answerFor(q, ech = true)
    }
    val keys = mutableListOf<String>()
    runWith(dns, GatewaySender { r, plan, _ ->
      assertTrue(plan.encrypted)
      keys.add(plan.connectionScope())
      ok(r).build()
    }) { native, _, _ ->
      for (target in listOf("one.example", "one.example", "other.example", "one.example")) {
        aliasTarget = target
        native.newCall(request).execute().use { assertEquals(200, it.code) }
      }
    }
    assertEquals(keys[0], keys[1])
    assertNotEquals(keys[1], keys[2])
    assertNotEquals(keys[0], keys[3])
  }

  @Test fun aReadyIpv6CanStartWhileIpv4IsStillResolving() {
    val release = CountDownLatch(1)
    val available = CountDownLatch(1)
    val ip = ByteArray(16).apply { this[0] = 0x26; this[1] = 6; this[15] = 3 }
    val dns = resolver { q ->
      when (q[q.size - 3].toInt()) {
        DohMessage.A -> { release.reached(); answerFor(q) }
        DohMessage.AAAA -> answer(q, ip)
        else -> answerFor(q, ech = true)
      }
    }
    runWith(dns, GatewaySender { r, plan, _ ->
      assertTrue(plan.encrypted)
      assertArrayEquals(ip, requireNotNull(plan.answer).addresses.single().address)
      available.countDown()
      ok(r).build()
    }) { client, _, _ ->
      val result = background { client.newCall(request).execute().use { it.code } }
      try {
        assertTrue("ready family blocked by IPv4", available.await(2, TimeUnit.SECONDS))
      } finally { release.countDown() }
      assertEquals(200, result.get(3, TimeUnit.SECONDS))
    }
  }

  @Test fun longPollWaitIsLocalToTheSingleRequestAndPreservesTheSingleSendGuard() {
    val limits = mutableListOf<Int>()
    runWith(null, GatewaySender { r, plan, _ ->
      limits.add(plan.idleTimeoutMs)
      assertNull(r.header(UPLOAD_SINGLE_SHOT_HEADER))
      assertTrue(r.body!!.isOneShot())
      ok(r).build()
    }) { native, _, _ ->
      val client = native.newBuilder().readTimeout(0, TimeUnit.MILLISECONDS).build()
      for (marker in listOf("1;read-ms=90000", "1")) {
        val post = request.newBuilder().post("data".toRequestBody()).header(UPLOAD_SINGLE_SHOT_HEADER, marker).build()
        client.newCall(post).execute().close()
      }
    }
    assertEquals(listOf(90_000, 30_000), limits)
  }

  @Test fun shorterCallBudgetBoundsTheWholeGatewayHopWithoutChangingTheReadIdleLimit() {
    runWith(null, GatewaySender { request, plan, _ ->
      assertTrue("remaining dial budget: " + plan.remainingMs(), plan.remainingMs() in 1..5000)
      assertEquals(14_000, plan.idleTimeoutMs)
      ok(request).build()
    }) { native, _, _ ->
      val client = native.newBuilder().readTimeout(14, TimeUnit.SECONDS).callTimeout(5, TimeUnit.SECONDS).build()
      client.newCall(request).execute().use { assertEquals(200, it.code) }
    }
  }

  @Test fun businessClientsShareTheLimitButKeepInteractivePriorityAndTheirOwnIdleTimeouts() {
    val plans = mutableListOf<GatewayPlan>()
    val dns = resolver { q -> answerFor(q) }
    runWith(dns, GatewaySender { r, plan, _ ->
      plans.add(plan)
      ok(r).build()
    }) { native, browser, generation ->
      val page = requireNotNull(browser)
      fun send(client: OkHttpClient, input: Request = request): GatewayPlan {
        client.newCall(input).execute().use { assertEquals(200, it.code) }
        return plans.last()
      }
      val foreground = GatewayAdmission.Priority.FOREGROUND
      val background = GatewayAdmission.Priority.BACKGROUND
      val api = send(native.newBuilder().readTimeout(0, TimeUnit.SECONDS).build())
      assertEquals(foreground, api.priority)
      assertEquals(30_000, api.idleTimeoutMs)
      assertEquals(background, send(generation.mediaClient).priority)
      assertEquals(background, send(generation.imageClient).priority)
      assertEquals(background, send(page).priority)
      val document = send(page, request.newBuilder().header("Sec-Fetch-Dest", "document").build())
      assertEquals(foreground, document.priority)
      assertEquals(14_000, document.idleTimeoutMs)
      assertEquals(foreground, send(page, request.newBuilder().post("body".toRequestBody()).build()).priority)
      assertEquals(foreground, send(page, request.newBuilder().tag(WebViewPurpose::class.java, WebViewPurpose.SUBMIT).build()).priority)
    }
  }

  @Test fun shortGatewayReadsShareOneLateQuestionAndThenUseTheCachedPair() {
    val started = CountDownLatch(1)
    val release = CountDownLatch(1)
    val questions = AtomicInteger()
    val dns = resolver { q ->
      if (q[q.size - 3].toInt() == DohMessage.AAAA) {
        questions.incrementAndGet()
        started.countDown()
        release.reached()
        answer(q, ByteArray(16).apply { this[0] = 0x26; this[1] = 6; this[15] = 3 })
      } else answerFor(q, ech = true)
    }
    val selections = mutableListOf<DohResolver.Resolution>()
    runWith(dns, GatewaySender { r, plan, _ ->
      started.reached()
      assertTrue(plan.encrypted)
      selections.add(requireNotNull(plan.answer))
      ok(r).build()
    }) { native, web, generation ->
      try {
        for (client in listOf(native, web!!)) {
          client.newCall(request).execute().use { assertEquals(200, it.code) }
        }
        assertEquals(listOf(1, 1), selections.map { it.addresses.size })
        assertTrue(selections.all { it.pending?.getNow(null) == DohResolver.Supplement.Unavailable })
      } finally { release.countDown() }
      // Join the pending question before checking a warm read, without relying on a sleep.
      val late = dns.newLookup().run { await(resolve(host, DohMessage.AAAA)) }.addresses.single()
      generation.mediaClient.newCall(request).execute().use { assertEquals(200, it.code) }
      assertEquals(1, questions.get())
      assertEquals(3, selections.size)
      assertEquals(2, selections.last().addresses.size)
      assertSame(late, selections.last().addresses.last())
      assertNull(selections.last().pending)
    }
  }

  @Test fun aFailedCanceledOrProbeHopReleasesItsOnlyLateQuestion() {
    for (outcome in listOf("failure", "cancel", "probe")) {
      val started = CountDownLatch(1)
      val release = CountDownLatch(1)
      val canceled = CountDownLatch(1)
      val dns = resolver(cancelled = canceled) { q ->
        if (q[q.size - 3].toInt() == DohMessage.AAAA) {
          started.countDown()
          release.reached()
        }
        answerFor(q)
      }
      val sender = GatewaySender { r, _, caller ->
        started.reached()
        if (outcome == "failure") throw IOException("no headers")
        if (outcome == "cancel") caller.cancel()
        ok(r).build()
      }
      runWith(dns, sender) { native, _, _ ->
        try {
          if (outcome == "probe") {
            val route = requireNotNull(runtime.currentEchTransport())
            val probe = browserClient(route.dns, sender, RouteConnections.Probe(route.dns) { true }) { true }
            probe.newCall(request).execute().use { assertEquals(200, it.code) }
          } else assertThrows(IOException::class.java) { native.newCall(request).execute().close() }
          assertEquals(outcome, 0L, canceled.count)
        } finally { release.countDown() }
      }
    }
  }

  @Test fun finishingForCacheCannotRetryAFailedQuestionOrFollowAnAliasWithoutAReader() {
    for (timeout in listOf(false, true)) {
      val started = CountDownLatch(1)
      val release = CountDownLatch(1)
      val questions = AtomicInteger()
      val dns = resolver { q ->
        if (q[q.size - 3].toInt() == DohMessage.AAAA && questions.incrementAndGet() == 1) {
          started.countDown()
          release.reached()
          if (timeout) throw java.net.SocketTimeoutException()
          answer(q, targetName()).apply { this[q.size + 3] = 5 } // CNAME
        } else answerFor(q)
      }
      try {
        val lookup = dns.gatewayLookup(System.nanoTime() + TimeUnit.SECONDS.toNanos(4))
        val late = requireNotNull(dns.resolve(host, lookup = lookup).pending)
        started.reached()
        lookup.finishForCache()
        release.countDown()
        assertSame(DohResolver.Supplement.Unavailable, late.get(2, TimeUnit.SECONDS))
        assertEquals(1, questions.get())
      } finally {
        release.countDown()
        dns.close()
      }
    }
  }

  @Test fun aLateCacheFillYieldsTheLastWorkerToANewQuestion() {
    val started = CountDownLatch(1)
    val canceled = CountDownLatch(1)
    val next = CountDownLatch(1)
    val client = OkHttpClient.Builder()
      .dispatcher(okhttp3.Dispatcher().apply { maxRequests = 1 })
      .eventListener(object : okhttp3.EventListener() {
        override fun canceled(call: okhttp3.Call) { canceled.countDown() }
      })
      .addInterceptor {
        if (started.count > 0) {
          started.countDown()
          canceled.reached()
        } else next.countDown()
        throw IOException("fixture")
      }.build()
    val dns = DohResolver(profile, client)
    try {
      val first = dns.gatewayLookup(System.nanoTime() + TimeUnit.SECONDS.toNanos(4))
      first.resolve(host, DohMessage.AAAA)
      started.reached()
      first.finishForCache()
      assertEquals(1L, canceled.count)
      dns.newLookup().resolve("other.example", DohMessage.A)
      assertTrue("cache fill holds the only worker", canceled.await(1, TimeUnit.SECONDS))
      assertTrue(next.await(2, TimeUnit.SECONDS))
    } finally {
      dns.close()
      canceled.countDown()
    }
  }

  @Test fun lateAddressesBelongOnlyToTheirLiveReaderAndRetainCacheIdentity() {
    val release = CountDownLatch(1)
    val requests = AtomicInteger()
    val dns = resolver { q ->
      if (q[q.size - 3].toInt() == DohMessage.AAAA) {
        requests.incrementAndGet()
        release.reached()
        answer(q, ByteArray(16).apply { this[0] = 0x26; this[1] = 6; this[15] = 2 })
      } else answerFor(q)
    }
    fun lookup() = dns.gatewayLookup(System.nanoTime() + TimeUnit.SECONDS.toNanos(4))
    try {
      val first = lookup()
      val canceled = dns.resolve(host, lookup = first)
      val live = dns.resolve(host, lookup = lookup())
      assertEquals(1, live.addresses.size)
      first.cancel()
      release.countDown()
      assertSame(DohResolver.Supplement.Unavailable, requireNotNull(canceled.pending).get(2, TimeUnit.SECONDS))
      val update = requireNotNull(live.pending).get(2, TimeUnit.SECONDS)
      val extra = (update as DohResolver.Supplement.Answer).addresses.single()
      assertSame(extra, live.available().last())
      assertSame(extra, dns.resolve(host, lookup = lookup()).addresses.last())
      assertEquals(1, requests.get())
      dns.discardFailedAddresses(live.available())
      dns.resolve(host, lookup = lookup())
      assertEquals(2, requests.get())
    } finally {
      release.countDown()
      dns.close()
    }
  }

  @Test fun aSlowSiblingCannotChangeNetworkOrSupplyPrivateAddresses() {
    for (changeNetwork in listOf(false, true)) {
      val release = CountDownLatch(1)
      val network = java.util.concurrent.atomic.AtomicLong(10L)
      val dns = resolver(network = network::get) { q ->
        if (q[q.size - 3].toInt() == DohMessage.A) {
          release.reached()
          if (changeNetwork) answerFor(q) else answer(q, byteArrayOf(127, 0, 0, 1))
        } else if (q[q.size - 3].toInt() == DohMessage.AAAA) {
          answer(q, ByteArray(16).apply { this[0] = 0x26; this[1] = 6; this[15] = 3 })
        } else answerFor(q)
      }
      try {
        val selection = dns.resolve(host, lookup = dns.gatewayLookup(System.nanoTime() + TimeUnit.SECONDS.toNanos(4)))
        if (changeNetwork) network.incrementAndGet()
        release.countDown()
        assertSame(DohResolver.Supplement.Unavailable, requireNotNull(selection.pending).get(2, TimeUnit.SECONDS))
      } finally {
        release.countDown()
        dns.close()
      }
    }
  }

  @Test fun dnsCannotSpendTheNextHopsBudgetOrCancelAnotherReader() {
    val release = CountDownLatch(1)
    val started = CountDownLatch(1)
    val queries = AtomicInteger()
    val dns = resolver { q ->
      if (q[q.size - 3].toInt() == DohMessage.HTTPS) {
        queries.incrementAndGet()
        started.countDown()
        release.reached()
      }
      answerFor(q, ech = true)
    }
    try {
      val other = background { dns.resolve(host) }
      started.reached()
      val limited = dns.gatewayLookup(System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(100))
      val failure = assertThrows(IOException::class.java) { dns.resolve(host, lookup = limited) }
      assertTrue(failure.cause is java.net.SocketTimeoutException)
      release.countDown()
      assertNotNull(other.get(2, TimeUnit.SECONDS).currentEch())
      assertEquals(1, queries.get())
    } finally {
      release.countDown()
      dns.close()
    }
  }

  @Test fun fourForumOriginsShareTheSameSelectionWithoutSharingRequestCookies() {
    val origins = listOf("www.nodeseek.com", "linux.do", "www.v2ex.com", "www.yaohuo.me")
    for (strict in listOf(false, true)) {
      val sent = mutableListOf<String>()
      val dns = resolver { q -> answerFor(q, ech = strict) }
      runWith(dns, GatewaySender { r, plan, _ ->
        assertEquals(strict, plan.encrypted)
        assertEquals(ProxyTarget(r.url.host, 443), plan.target)
        assertSame(dns, plan.answer?.dns)
        assertNull(r.header("Authorization"))
        assertEquals(if (sent.size % 3 == 1) "page=fixture" else null, r.header("Cookie"))
        sent.add(r.url.host)
        ok(r).build()
      }) { client, web, generation ->
        for (name in origins) {
          val read = Request.Builder().url("https://$name/").build()
          client.newCall(read).execute().close()
          web!!.newCall(read.newBuilder().header("Cookie", "page=fixture").build()).execute().close()
          generation.mediaClient.newCall(read).execute().close()
        }
        assertEquals(origins.flatMap { listOf(it, it, it) }, sent)
      }
    }
  }

  @Test fun ordinaryRequestCannotUseAnUpgradeHeaderToChangeTransports() {
    runWith(null, GatewaySender { _, _, _ -> error("Unexpected upgrade") }) { native, _, _ ->
      val guarded = native.newBuilder().addInterceptor { throw IOException("Reached a different transport") }.build()
      val upgrade = request.newBuilder().header("Upgrade", "websocket").build()
      assertThrows(java.net.ProtocolException::class.java) { guarded.newCall(upgrade).execute() }
    }
  }

  @Test fun publicIpHasNoServiceRecordAndStillUsesTheSelectedRoute() {
    val dns = resolver { error("No DNS question for a literal") }
    runWith(dns, GatewaySender { r, plan, _ ->
      assertFalse(plan.encrypted)
      assertEquals("93.90.80.2", plan.answer!!.addresses.single().hostAddress)
      ok(r).build()
    }) { client, _, _ ->
      client.newCall(request.newBuilder().url("https://93.90.80.2/").build()).execute().close()
    }
  }

  @Test fun nativeMediaAndBrowserUseOneChoicePerHopIncludingNonDefaultPorts() {
    val choices = CopyOnWriteArrayList<Pair<Int, Boolean>>()
    val questions = AtomicInteger()
    val dns = resolver(age = "2") { q ->
      if (q[q.size - 3].toInt() == 65) questions.incrementAndGet()
      answerFor(q, ech = q.contentEquals(DohMessage.query(host, 65)))
    }
    runWith(dns, GatewaySender { r, selection, _ ->
      choices.add(selection.target.port to selection.encrypted)
      assertNotNull(selection.answer)
      assertEquals(host, selection.target.host)
      ok(r).build()
    }) { client, web, generation ->
      for (c in listOf(client, requireNotNull(web), generation.mediaClient)) {
        c.newCall(request).execute().use { assertEquals("received", it.body!!.string()) }
      }
      client.newCall(request.newBuilder().url("https://$host:8443/").build()).execute().close()
      assertEquals(listOf(443 to true, 443 to true, 443 to true, 8443 to false), choices)
      assertEquals(4, questions.get())
    }
  }

  @Test fun gatewayTimeoutKeepsCachedAddressesForTheNextReadAcrossClients() {
    val questions = CopyOnWriteArrayList<Int>()
    val dns = resolver { q ->
      val type = q[q.size - 3].toInt()
      questions.add(type)
      if (type == DohMessage.AAAA) answer(q, java.net.InetAddress.getByName("2606:4700:4700::1111").address)
      else answerFor(q, ech = true)
    }
    val sends = AtomicInteger()
    runWith(dns, GatewaySender { r, plan, _ ->
      assertTrue(plan.encrypted)
      if (sends.incrementAndGet() <= 3) throw java.net.SocketTimeoutException()
      ok(r).build()
    }) { native, web, generation ->
      for (client in listOf(native, web!!, generation.mediaClient)) {
        assertThrows(java.net.SocketTimeoutException::class.java) { client.newCall(request).execute() }
      }
      native.newCall(request).execute().use { assertEquals(200, it.code) }
      assertEquals(4, sends.get())
      assertEquals(listOf(DohMessage.A, DohMessage.AAAA, DohMessage.HTTPS), questions.sorted())
    }
  }

  @Test fun nativeRedirectReselectsStripsCredentialsAndReevaluatesCookiesWhileBrowserKeepsRedirect() {
    val seen = mutableListOf<Boolean>()
    val dns = resolver { q -> answerFor(q, ech = q.contentEquals(DohMessage.query("cdn.example", 65))) }
    runWith(dns, GatewaySender { r, choice, _ ->
      seen.add(choice.encrypted)
      if (r.url.host == host) {
        assertEquals("session=x", r.header("Cookie"))
        ok(r, 302).header("Location", "https://cdn.example/asset").build()
      } else {
        assertNull(r.header("Authorization"))
        assertNull(r.header("Cookie"))
        ok(r).build()
      }
    }) { client, web, _ ->
      val req = request.newBuilder().header("Authorization", "fixture").header("Cookie", "session=x").build()
      client.newCall(req).execute().use {
        assertEquals(200, it.code)
        assertEquals(302, it.priorResponse?.code)
      }
      web!!.newCall(req).execute().use { assertEquals(302, it.code) }
      assertEquals(listOf(false, true, false), seen)
    }
  }

  @Test fun systemUsesEffectiveCallerCookieJarAndNoRetryOnChallengeOrLostWrite() {
    val sends = AtomicInteger()
    val jar = object : CookieJar {
      override fun loadForRequest(url: HttpUrl) = listOf(Cookie.Builder().name("fixture").value("yes").hostOnlyDomain(host).build())
      override fun saveFromResponse(url: HttpUrl, cookies: List<Cookie>) = Unit
    }
    runWith(null, GatewaySender { r, plan, _ ->
      assertNull(plan.answer)
      assertFalse(plan.encrypted)
      if (sends.incrementAndGet() == 1) assertEquals("fixture=yes", r.header("Cookie")) else assertNull(r.header("Cookie"))
      assertNull(r.header(UPLOAD_SINGLE_SHOT_HEADER))
      if (r.method == "POST") throw IOException("lost response")
      ok(r, 403).header("Cf-Mitigated", "challenge").build()
    }) { client, _, _ ->
      client.newBuilder().cookieJar(jar).build().newCall(request).execute().use { assertEquals(403, it.code) }
      val write = request.newBuilder().post("test".toRequestBody()).header(UPLOAD_SINGLE_SHOT_HEADER, "1").build()
      assertThrows(IOException::class.java) { client.newCall(write).execute() }
      assertEquals(2, sends.get())
    }
  }

  @Test fun failingStrictRequestNeverMakesAnOrdinaryAttemptAndNoDnsErrorUsesSystem() {
    val calls = AtomicInteger()
    val dns = resolver { q -> answerFor(q, ech = true) }
    val sender = GatewaySender { _, plan, _ ->
      assertTrue(plan.encrypted)
      calls.incrementAndGet()
      throw javax.net.ssl.SSLHandshakeException("rejected")
    }
    runWith(dns, sender) { native, web, _ ->
      for (client in listOf(native, web!!)) assertThrows(IOException::class.java) { client.newCall(request).execute() }
    }
    runWith(resolver { q -> answer(q).also { it[3] = -126 } }, sender) { native, web, _ ->
      for (client in listOf(native, web!!)) assertThrows(IOException::class.java) { client.newCall(request).execute() }
    }
    assertEquals(2, calls.get())
  }

  @Test fun obsoleteSelectionAndRouteStopBeforeAnotherSend() {
    var strict = false
    val dns = resolver(age = "2") { q -> answerFor(q, ech = strict) }
    val captured = mutableListOf<GatewayPlan>()
    runWith(dns, GatewaySender { r, choice, _ ->
      captured.add(choice)
      ok(r).build()
    }) { client, web, _ ->
      client.newCall(request).execute().close()
      strict = true
      web!!.newCall(request).execute().close()
      assertThrows(IOException::class.java) { captured.first().check(request.url) }
      runtime.blockNetworkRequests()
      assertThrows(IOException::class.java) { captured.last().check(request.url) }
      assertThrows(IOException::class.java) { web.newCall(request).execute() }
      assertEquals(2, captured.size)
    }
  }
}
