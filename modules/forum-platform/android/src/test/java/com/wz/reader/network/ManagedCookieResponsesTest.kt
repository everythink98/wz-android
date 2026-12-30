package com.wz.reader

import java.net.InetAddress
import java.net.Proxy
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import okhttp3.Dns
import okhttp3.JavaNetCookieJar
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.Protocol
import org.junit.Assert.*
import org.junit.Test

class ManagedCookieResponsesTest {
  @Test fun readOnlyMediaCompletesWhileAManagedResponseFlushes() {
    val flushing = CountDownLatch(1)
    val release = CountDownLatch(1)
    val reads = AtomicInteger()
    val writes = AtomicInteger()
    val events = CopyOnWriteArrayList<Map<String, Any>>()
    val store = ManagedCookieResponses({ reads.incrementAndGet(); null }, { _, values ->
      writes.incrementAndGet()
      acceptedBatch(values.size)
    }, report = { events.add(it) }, flusher = {
      flushing.countDown()
      assertTrue(release.await(10, TimeUnit.SECONDS))
    })
    val client = managedCookieOkHttpClient(store, cookieReader = { reads.incrementAndGet(); null }) {
      proxy(Proxy.NO_PROXY)
      dns(object : Dns {
        override fun lookup(hostname: String) = listOf(InetAddress.getByName("127.0.0.1"))
      })
      addInterceptor(ForumMediaRequestInterceptor({ "linuxdo" }, { "fixture" }, store))
    }
    val server = openLoopbackServer()
    val workers = Executors.newFixedThreadPool(2)
    try {
      val first = workers.submit { store.withLinuxDoRequest { store.receive(response("sample=next")) } }
      assertTrue(flushing.await(5, TimeUnit.SECONDS))
      val beforeMedia = reads.get()
      val image = Request.Builder().url("http://linux.do:${server.localPort}/uploads/image.png")
        .header(FORUM_MEDIA_SOURCE_HEADER, "linuxdo").build()
      for (extra in listOf("", "Set-Cookie: sample=ignored; Path=/\r\n")) {
        val media = workers.submit { client.newCall(image).execute().use { assertEquals(200, it.code) } }
        server.accept().use { socket ->
          socket.readHttpRequestHeaders(timeoutMs = 2000)
          socket.writeEmptyHttpResponse(extraHeaders = extra)
        }
        media.get(2, TimeUnit.SECONDS)
      }
      assertEquals("one platform read per image", 2, reads.get() - beforeMedia)
      assertEquals(1, writes.get())
      assertEquals(2, events.count { it["operation"] == "cookie-request" })
      assertEquals(listOf(0, 1), events.filter { it["cookieResult"] == "redirect_denied" }.map { it["cookieCount"] })
      release.countDown()
      first.get(2, TimeUnit.SECONDS)
    } finally {
      release.countDown()
      server.close()
      workers.shutdownNow()
      client.shutdownForTest()
    }
  }

  @Test fun platformCallbacksDoNotBlockOtherHttpRequestsFromBeingSent() {
    val batch = CookieResponseBatch(1)
    val writing = java.util.concurrent.CountDownLatch(1)
    val received = java.util.concurrent.CountDownLatch(1)
    val store = ManagedCookieResponses({ "_t=A" }, { _, _ -> writing.countDown(); batch }, timeoutMs = 10000)
    val server = openLoopbackServer()
    val workers = Executors.newFixedThreadPool(3)
    val client = managedCookieOkHttpClient(store, cookieReader = { "_t=A" })
    try {
      val first = workers.submit { store.within {
        store.observed(url, "linuxdo"); store.receive(response("_t=B"))
      } }
      assertTrue(writing.await(5, TimeUnit.SECONDS))
      val served = workers.submit { server.accept().use { socket ->
        socket.readHttpRequestHeaders(timeoutMs = 5000)
        received.countDown()
        socket.writeEmptyHttpResponse()
      } }
      val next = workers.submit { client.newCall(Request.Builder().url("http://127.0.0.1:${server.localPort}/").build())
        .execute().use { assertEquals(200, it.code) } }
      assertTrue("the network must send before the platform callback settles", received.await(5, TimeUnit.SECONDS))
      batch.complete(true, 0)
      first.get(5, TimeUnit.SECONDS); next.get(5, TimeUnit.SECONDS); served.get(5, TimeUnit.SECONDS)
    } finally {
      batch.complete(true, 0); server.close(); workers.shutdownNow()
      client.shutdownForTest()
    }
  }

  @Test fun concurrentSessionAndLoginUpdatesReachTheNextAuthenticatedRequest() {
    for (loginFirst in listOf(false, true)) {
      val current = java.util.concurrent.ConcurrentHashMap<String, String>().apply {
        put("_t", "A"); put("_forum_session", "A")
      }
      fun header() = current.entries.sortedBy { it.key }.joinToString("; ") { "${it.key}=${it.value}" }
      val store = ManagedCookieResponses({ header() }, { _, values ->
        CookieResponseBatch(values.size).also { batch -> values.forEach {
          val pair = it.substringBefore(';').split('=', limit = 2)
          current[pair[0]] = pair[1]; batch.complete(true)
        } }
      })
      val client = managedCookieOkHttpClient(store, cookieReader = { header() })
      val server = openLoopbackServer()
      val workers = Executors.newFixedThreadPool(3)
      val firstDone = java.util.concurrent.CountDownLatch(1)
      val authenticatedHeader = AtomicReference("")
      val names = if (loginFirst) listOf("_t", "_forum_session") else listOf("_forum_session", "_t")
      val served = workers.submit {
        val first = server.accept()
        first.readHttpRequestCookie(timeoutMs = 5000)
        val second = server.accept()
        second.readHttpRequestCookie(timeoutMs = 5000)
        listOf(first, second).forEachIndexed { index, socket -> socket.use {
          it.writeEmptyHttpResponse(extraHeaders = "Set-Cookie: ${names[index]}=B; Path=/; HttpOnly\r\n")
          if (index == 0) assertTrue(firstDone.await(5, TimeUnit.SECONDS))
        } }
        server.accept().use { socket ->
          val cookie = socket.readHttpRequestCookie(timeoutMs = 5000).orEmpty()
          authenticatedHeader.set(cookie)
          // Model a server grace period; actual sent credentials, not immediate expiry, are the oracle.
          val valid = cookie.split("; ").any { it == "_t=A" || it == "_t=B" }
          socket.writeEmptyHttpResponse(if (valid) "200 OK" else "401 Unauthorized")
        }
      }
      val request = Request.Builder().url("http://127.0.0.1:${server.localPort}/session").build()
      try {
        val reads = (0..1).map { workers.submit {
          client.newCall(request).execute().use { assertEquals(200, it.code) }
          firstDone.countDown()
        } }
        reads.forEach { it.get(10, TimeUnit.SECONDS) }
        client.newCall(request).execute().use { assertEquals("both response orders must preserve authentication", 200, it.code) }
        served.get(5, TimeUnit.SECONDS)
        assertEquals("both response orders must retain the next credentials even during server grace",
          setOf("_t=B", "_forum_session=B"), authenticatedHeader.get().split("; ").toSet())
      } finally {
        firstDone.countDown(); server.close(); workers.shutdownNow()
        client.shutdownForTest()
      }
    }
  }

  @Test fun unrelatedPlatformCookieChangeDoesNotDiscardLoginRenewal() {
    var current = "_t=A; cf_clearance=A"
    val store = ManagedCookieResponses({ current }, { _, values ->
      current = values.single().substringBefore(';') + "; cf_clearance=B"
      acceptedBatch()
    })
    store.withLinuxDoRequest {
      current = "_t=A; cf_clearance=B"
      store.receive(response("_t=B; Path=/"))
    }
    assertEquals("_t=B; cf_clearance=B", current)
  }

  @Test fun enabledStartupDoesNotInvalidateAnAlreadyRunningRenewal() {
    var current = "_t=A"
    val store = ManagedCookieResponses({ current }, { _, values ->
      current = values.single(); acceptedBatch()
    })
    store.withLinuxDoRequest {
      store.setBarrier(false, "startup")
      store.receive(response("_t=B"))
    }
    assertEquals("_t=B", current)
  }

  @Test fun startupBarrierAvoidsDiagnosticCookieReadsAndStillRejectsBlockedOrStaleResponses() {
    var reads = 0
    var writes = 0
    var flushes = 0
    val events = mutableListOf<Map<String, Any>>()
    val store = ManagedCookieResponses({ reads++; "_t=fixture; cf_clearance=fixture" }, { _, values ->
      writes++
      acceptedBatch(values.size)
    }, report = { events.add(it) }, flusher = { flushes++ })
    store.withLinuxDoRequest {
      store.setBarrier(true, "startup")
      store.receive(response("_t=blocked"))
      store.setBarrier(false, "startup")
      store.receive(response("_t=stale"))
    }
    assertEquals("startup must not initialize the platform reader for diagnostics", 0, reads)
    assertEquals(0, writes)
    assertEquals(0, flushes)
    assertTrue(events.any { it["cookieResult"] == "barrier_blocked" })
    assertTrue(events.any { it["cookieResult"] == "epoch_changed" })
    val barriers = events.filter { it["cookieBarrierReason"] == "startup" }
    assertEquals(4, barriers.size)
    barriers.forEach { event ->
      assertFalse(event.containsKey("hasLoginCookie"))
      assertFalse(event.containsKey("hasCfClearance"))
    }
    store.withLinuxDoRequest {
      store.receive(response("_t=fresh"))
    }
    assertEquals(1, writes)
    assertEquals(1, flushes)
    assertEquals(2, reads)
    store.setBarrier(true, "identity-change")
    assertEquals("other reasons must retain their diagnostic observations", 4, reads)
  }

  private val url = "https://linux.do/session/current.json"

  private fun <T> ManagedCookieResponses.withLinuxDoRequest(block: () -> T): T =
    within {
      observed(url, "linuxdo")
      block()
    }

  private fun acceptedBatch(count: Int = 1) = CookieResponseBatch(count).also { batch ->
    repeat(count) { batch.complete(true) }
  }

  @Test fun connectionEpochStaysWithTheRequestAcrossAnAccountChange() {
    var reads = 0
    val store = ManagedCookieResponses({ reads++; null }, { _, _ -> error("unexpected write") })
    val before = store.connectionEpoch()
    assertEquals(0, reads)
    val after = store.within {
      store.setBarrier(true, "identity-change")
      store.setBarrier(false, "identity-change")
      val barrierReads = reads
      assertEquals(before, store.connectionEpoch())
      val nested = store.within { store.connectionEpoch() }
      assertNotEquals(before, nested)
      assertEquals(before, store.connectionEpoch())
      assertEquals(barrierReads, reads)
      nested
    }
    assertEquals(after, store.connectionEpoch())
  }

  @Test fun reportsTheSelectedGatewayEvenWithoutAnEchConfiguration() {
    val sent = mutableListOf<Any?>()
    val store = ManagedCookieResponses({ null }, { _, _ -> error("unexpected write") },
      report = { sent.add(it["cookieTransport"]) })
    val request = Request.Builder().url(url).build()
    val plan = GatewayPlan(RouteConnections.NoAppOverride(), ProxyTarget(request.url.host, request.url.port), null, network = 0L)
    store.withLinuxDoRequest {
      store.sending(request, null)
      store.sending(request.newBuilder().tag(GatewayPlan::class.java, plan).build(), null)
    }
    assertEquals(listOf("okhttp", "yuetan"), sent)
  }

  @Test fun observesClearanceHandoffAndActualRequestWithoutExportingCookieValues() {
    val events = mutableListOf<Map<String, Any>>()
    var current = "_t=private-login; cf_clearance=private-stable; cf_clearance=private-before"
    val store = ManagedCookieResponses({ current }, { _, values ->
      acceptedBatch(values.size)
    }, report = { events.add(it) })
    store.setBarrier(true, "surface-open")
    current = "_t=private-login; cf_clearance=private-stable; cf_clearance=private-after"
    store.setBarrier(false, "surface-close")
    store.withLinuxDoRequest {
      store.sending(Request.Builder().url(url).header("Cookie", "_t=private-login; cf_clearance=private-stable; cf_clearance=private-before")
        .header("User-Agent", "fixture-agent").build(), null)
      store.sending(Request.Builder().url(url).header("Cookie", current).build(), null)
      store.sending(Request.Builder().url(url).header("Cookie", "_t=private-login; cf_clearance=private-stable").build(), null)
      store.sending(Request.Builder().url(url).header("Cookie", "_t=private-login; cf_clearance=private-after; cf_clearance=private-stable").build(), null)
      store.sending(Request.Builder().url(url).header("Cookie", "$current; cf_clearance=private-after").build(), null)
      store.sending(Request.Builder().url(url).build(), null)
      store.sending(Request.Builder().url("https://linux.do/site.json")
        .header("Cookie", "_t=private-login; _t=private-duplicate").build(), null)
      current = ""
      store.sending(Request.Builder().url(url).build(), null)
    }
    assertTrue(events.any { it["cookieBarrierReason"] == "surface-close" && it["didCfClearanceChange"] == true })
    val sent = events.filter { it["operation"] == "cookie-request" }
    assertEquals(listOf(false, true, false, false, false, false, false, true), sent.map { it["isCfClearanceCurrent"] })
    assertEquals(listOf(true, true, true, true, true, false, false, false), sent.map { it["hasCfClearance"] })
    assertEquals(listOf(2, 2, 1, 2, 3, 0, 0, 0), sent.map { it["cfClearanceCount"] })
    assertEquals(listOf(2, 2, 1, 2, 2, 0, 0, 0), sent.map { it["cfClearanceDistinctCount"] })
    assertEquals(listOf(2, 2, 2, 2, 2, 2, 2, 0), sent.map { it["storedCfClearanceCount"] })
    assertEquals(listOf(2, 2, 2, 2, 2, 2, 2, 0), sent.map { it["storedCfClearanceDistinctCount"] })
    assertEquals(listOf(1, 1, 1, 1, 1, 0, 2, 0), sent.map { it["loginCookieCount"] })
    assertEquals(listOf(1, 1, 1, 1, 1, 1, 1, 0), sent.map { it["storedLoginCookieCount"] })
    assertEquals(listOf(true, true, true, true, true, false, false, true), sent.map { it["isLoginCookieCurrent"] })
    assertEquals("site-config", sent[6]["cookieEndpoint"])
    assertEquals("%08x".format("fixture-agent".hashCode()), sent[0]["userAgentHash"])
    assertFalse(events.toString().contains("private-"))
    assertEquals("clearance", cookieResponseItem(Request.Builder().url(url).build(), "cf_clearance=x", 0)["cookieKind"])
    assertEquals("bot-management", cookieResponseItem(Request.Builder().url(url).build(), "__cf_bm=x", 0)["cookieKind"])
  }

  @Test fun cookieInfoObservationsRemainSafeAndDoNotBlockSurfaceHandoff() {
    for (result in listOf("success", "unsupported", "failed")) {
      val events = mutableListOf<Map<String, Any>>()
      var reads = 0
      var writes = 0
      val store = ManagedCookieResponses({ "_t=private-login" }, { _, values ->
        writes++
        acceptedBatch(values.size)
      }, report = { events.add(it) }, cookieInfoReader = {
        reads++
        when (result) {
          "unsupported" -> null
          "failed" -> throw IllegalStateException("private-platform-failure")
          else -> listOf(
            "cf_clearance=private-partition; Secure; HttpOnly; Partitioned; Path=/private-path",
            "cf_clearance=private-partition; Secure; partitioned; Domain=private-domain.invalid",
            "cf_clearance=private-ordinary; Secure; Path=/",
            "cf_clearance=private-other; Path=/Partitioned",
            "other=private-ignored; Partitioned",
            "other_cf_clearance=private-ignored; Partitioned"
          )
        }
      })
      store.setBarrier(false, "startup")
      assertEquals(0, reads)
      store.setBarrier(true, "surface-open")
      store.setBarrier(false, "surface-close")
      assertEquals(2, reads)
      val info = events.filter { it["operation"] == "cookie-barrier" && it["cfClearanceInfoResult"] != null }
      assertEquals(4, info.size)
      info.forEach { event ->
        assertEquals(result, event["cfClearanceInfoResult"])
        if (result == "success") {
          assertEquals(2, event["cfClearancePartitionedCount"])
          assertEquals(2, event["cfClearanceUnpartitionedCount"])
        } else {
          assertFalse(event.containsKey("cfClearancePartitionedCount"))
          assertFalse(event.containsKey("cfClearanceUnpartitionedCount"))
        }
      }
      store.within { store.observed(url, "linuxdo"); store.receive(response("_t=private-new")) }
      assertEquals("observation failure must not keep the barrier closed", 1, writes)
      assertFalse(events.toString().contains("private-"))
    }
  }

  @Test fun flushReentryPreservesPendingCallbacksAndOriginalDirtyClearing() {
    for (leavePending in listOf(true, false)) {
      val nested = CookieResponseBatch(1)
      val completions = mutableListOf<() -> Unit>()
      val trace = mutableListOf<String>()
      var writes = 0
      var flushes = 0
      lateinit var store: ManagedCookieResponses
      store = ManagedCookieResponses({ "_t=fixture" }, { _, _ ->
        writes++
        trace.add("write:$writes")
        assertTrue(writes <= 2)
        if (writes == 1) CookieResponseBatch(1).also { it.complete(true, 0) }
        else nested.also { if (!leavePending) it.complete(true, 0) }
      }, report = { event ->
        val result = event["cookieResult"]
        if (result in setOf("settled", "applied", "callback_timeout", "persisted", "flush_failed", "absent")) {
          trace.add("$result:${event["cookieWriteSequence"]}")
        }
      }, timeoutMs = 1, flusher = {
        val attempt = ++flushes
        trace.add("flush:$attempt:enter")
        if (attempt == 1) store.withLinuxDoRequest {
          store.receive(response("_t=nested"))
        }
        if (!leavePending && attempt == 2) {
          trace.add("flush:$attempt:throw")
          throw java.io.IOException("synthetic nested flush failure")
        }
        trace.add("flush:$attempt:return")
      }, background = {
        trace.add("scheduled")
        completions.add(it)
      })
      try {
        store.withLinuxDoRequest {
          store.receive(response("_t=outer"))
        }
        assertEquals(2, writes)
        if (leavePending) {
          assertEquals(1, flushes)
          assertTrue(nested.abandoned.get())
          assertTrue(completions.isEmpty())
          assertEquals(listOf("write:1", "settled:1", "applied:1", "flush:1:enter", "write:2",
            "callback_timeout:2", "flush:1:return", "persisted:1"), trace)
          nested.complete(true, 0)
          assertEquals(1, flushes)
          assertEquals(1, completions.size)
          completions.removeAt(0).invoke()
          assertEquals(2, flushes)
          assertEquals(listOf("write:1", "settled:1", "applied:1", "flush:1:enter", "write:2",
            "callback_timeout:2", "flush:1:return", "persisted:1", "scheduled", "settled:2",
            "flush:2:enter", "flush:2:return", "persisted:2"), trace)
        } else {
          assertFalse(nested.abandoned.get())
          assertTrue(completions.isEmpty())
          assertEquals(2, flushes)
          store.withLinuxDoRequest {
            store.receive(response())
          }
          assertEquals(2, flushes)
          assertEquals(listOf("write:1", "settled:1", "applied:1", "flush:1:enter", "write:2",
            "settled:2", "applied:2", "flush:2:enter", "flush:2:throw", "flush_failed:2",
            "flush:1:return", "persisted:1", "absent:2"), trace)
        }
      } finally {
        nested.complete(false, 0)
        while (completions.isNotEmpty()) completions.removeAt(0).invoke()
      }
    }
  }

  @Test fun surfaceCallbackReentryKeepsLiveBarrierAndBaselineUntilOuterPublication() {
    for (reenterInfo in listOf(false, true)) {
      val events = mutableListOf<Map<String, Any>>()
      var current = "_t=fixture"
      var readerReentered = false
      var receivedAtIntent = false
      var infoArmed = false
      var writes = 0
      lateinit var store: ManagedCookieResponses
      store = ManagedCookieResponses({
        if (!readerReentered) {
          readerReentered = true
          store.setBarrier(false, "startup")
        }
        current
      }, { _, values ->
        writes++
        CookieResponseBatch(values.size).also { batch -> values.indices.forEach { batch.complete(true, it) } }
      }, report = { event ->
        events.add(event)
        if (!receivedAtIntent && event["operation"] == "cookie-barrier" &&
          event["cookieBarrierReason"] == "surface-open" && event["phase"] == "intent") {
          receivedAtIntent = true
          store.withLinuxDoRequest {
            store.receive(response("_t=intent"))
          }
        }
      }, cookieInfoReader = {
        if (infoArmed) {
          infoArmed = false
          store.setBarrier(true, "surface-open")
        }
        emptyList()
      })
      store.setBarrier(true, "surface-open")
      assertTrue(readerReentered)
      assertTrue(receivedAtIntent)
      assertEquals(1, writes)
      store.withLinuxDoRequest {
        store.receive(response("_t=blocked"))
      }
      assertEquals(1, writes)
      assertTrue(events.any { it["cookieResult"] == "barrier_blocked" })
      current = "_t=fixture; cf_clearance=changed"
      infoArmed = reenterInfo
      store.setBarrier(false, "surface-close")
      assertFalse(infoArmed)
      val close = events.filter { it["operation"] == "cookie-barrier" && it["cookieBarrierReason"] == "surface-close" }
      assertEquals(2, close.size)
      assertEquals(listOf(!reenterInfo, !reenterInfo), close.map { it["didCfClearanceChange"] })
      val expected = mutableListOf("startup:intent:true:2", "startup:finish:false:2",
        "surface-open:intent:true:2", "surface-open:finish:true:2")
      if (reenterInfo) expected.addAll(listOf("surface-open:intent:true:4", "surface-open:finish:true:4"))
      expected.addAll(listOf("surface-close:intent:true:3", "surface-close:finish:false:3"))
      assertEquals(expected, events.filter { it["operation"] == "cookie-barrier" }.map {
        "${it["cookieBarrierReason"]}:${it["phase"]}:${it["cookieBarrierBlocked"]}:${it["cookieEpoch"]}"
      })
      store.withLinuxDoRequest {
        store.receive(response("_t=after-close"))
      }
      assertEquals(2, writes)
      val applied = events.last { it["cookieResult"] == "applied" }
      assertEquals(if (reenterInfo) 4L else 3L, applied["requestCookieEpoch"])
      assertEquals(applied["requestCookieEpoch"], applied["cookieEpoch"])
    }
  }

  private fun response(vararg values: String, status: Int = 200, sentCookie: String? = null): Response = Response.Builder()
    .request(Request.Builder().url(url).apply { sentCookie?.let { header("Cookie", it) } }.build())
    .protocol(Protocol.HTTP_1_1).code(status).message("fixture")
    .apply { values.forEach { addHeader("Set-Cookie", it) } }.build()

  @Test fun preservesRawAttributesAndAcceptsServerExpiryOnFailedResponses() {
    val written = mutableListOf<String>()
    val store = ManagedCookieResponses({ "_t=A" }, { exactUrl, values ->
      assertEquals(url, exactUrl)
      written.addAll(values)
      acceptedBatch(values.size)
    })
    val updates = arrayOf("_t=B; Path=/; Secure; HttpOnly; SameSite=None", "old=; Max-Age=0; Path=/", "new=1; Domain=linux.do; Path=/private")
    store.withLinuxDoRequest {
      store.receive(response(*updates, status = 403))
      store.receive(response(status = 401))
    }
    assertEquals(updates.toList(), written)
  }

  @Test fun deniesAnonymousOtherSourceAndRedirectDowngrades() {
    var writes = 0
    val store = ManagedCookieResponses({ "_t=A" }, { _, _ -> writes++; acceptedBatch() })
    store.within { store.receive(response("_t=B")) }
    store.within { store.observed(url, "nodeseek"); store.receive(response("_t=B")) }
    store.withLinuxDoRequest {
      store.observed("https://example.com/", null)
      store.observed(url, "linuxdo")
      store.receive(response("_t=B"))
    }
    assertEquals(0, writes)
  }

  @Test fun wrongTargetCannotWriteAndNestedRedirectStaysDenied() {
    val written = mutableListOf<String>()
    val store = ManagedCookieResponses({ "_t=A" }, { _, values ->
      written += values
      CookieResponseBatch(values.size).also { batch -> values.indices.forEach { batch.complete(true, it) } }
    })
    store.withLinuxDoRequest {
      store.observed("https://linux.do/t/999/1.json", "linuxdo")
      store.receive(response("_t=revoked"))

      store.observed(url, "linuxdo")
      store.receive(response("_t=recovered"))
      store.withLinuxDoRequest {
        store.observed("https://example.com/", null)
        store.observed(url, "linuxdo")
        store.receive(response("_t=redirect-denied"))
      }
      store.receive(response("_t=outer"))
    }
    assertEquals(listOf("_t=recovered", "_t=outer"), written)
  }

  @Test fun accountHandoffRejectsLateResponsesBeforeAndAfterNewLogin() {
    var current = "_t=A"
    var writes = 0
    val store = ManagedCookieResponses({ current }, { _, _ -> writes++; acceptedBatch() })
    store.withLinuxDoRequest {
      store.setBarrier(true)
      store.setBarrier(false)
      store.receive(response("_t=old"))
    }
    store.withLinuxDoRequest {
      store.setBarrier(true)
      current = "_t=new-account"
      store.receive(response("_t=old"))
      store.setBarrier(false)
      store.receive(response("_t=old"))
    }
    assertEquals(0, writes)
  }

  @Test fun lateSuccessCannotDeleteRenewedLoginCookieButCanUpdateOtherCookies() {
    var current = "_t=A"
    val written = mutableListOf<String>()
    val store = ManagedCookieResponses({ current }, { _, values ->
      written.addAll(values)
      values.lastOrNull { it.startsWith("_t=") }?.let { current = it.substringBefore(';') }
      acceptedBatch(values.size)
    })
    store.withLinuxDoRequest {
      store.withLinuxDoRequest {
        store.receive(response("_t=B", sentCookie = "_t=A"))
      }
      store.receive(response("_t=; Max-Age=0; Path=/", "other=next", sentCookie = "_t=A"))
    }
    assertEquals(listOf("_t=B", "other=next"), written)
    assertEquals("_t=B", current)
    store.withLinuxDoRequest {
      store.receive(response("_t=; Max-Age=0; Path=/", sentCookie = "_t=B"))
    }
    assertEquals("_t=", current)
  }

  @Test fun reportsLoginDeletionOnlyAfterEveryApplicableLoginCookieIsGone() {
    var header = "_t=path; _t=site"
    var deletions = 0
    val store = ManagedCookieResponses({ header }, { _, values ->
      header = if (header.startsWith("_t=path")) "_t=; _t=site" else "_t="
      acceptedBatch(values.size)
    }, background = { it() }, onLoginCookieDeleted = { deletions++ })
    store.withLinuxDoRequest {
      store.receive(response("_t=; Max-Age=0; Path=/session", sentCookie = header))
      assertEquals(0, deletions)
      store.receive(response("_t=; Max-Age=0; Path=/", sentCookie = header))
      assertEquals(1, deletions)
    }
  }

  @Test fun platformTimeoutKeepsBarrierClosedUntilCallbacksSettle() {
    val batch = CookieResponseBatch(1)
    val results = mutableListOf<Map<String, Any>>()
    val completions = mutableListOf<() -> Unit>()
    var writes = 0
    var flushes = 0
    val store = ManagedCookieResponses({ "_t=A" }, { _, _ ->
      if (writes++ == 0) batch else acceptedBatch()
    }, { results.add(it) }, 1, { flushes++ }, { completions.add(it) })
    store.withLinuxDoRequest {
      store.receive(response("_t=B"))
    }
    assertTrue(results.any { it["cookieResult"] == "callback_timeout" })
    assertThrows(java.io.IOException::class.java) { store.setBarrier(false) }
    batch.complete(false)
    assertEquals("callbacks only schedule; they never wait on the writer lock", 0, flushes)
    completions.single().invoke()
    assertEquals(1, flushes)
    store.withLinuxDoRequest {
      store.receive(response("_t=still-blocked"))
    }
    assertEquals("a failed handoff must stay blocked until explicitly retried", 1, writes)
    store.setBarrier(false)
    store.withLinuxDoRequest {
      store.receive(response("_t=C"))
    }
    assertEquals("a settled close must not permanently block future responses", 2, writes)
  }

  @Test fun timeoutRecoversWithoutAnAccountBarrierAndFlushFailureRetriesOnAnEmptyResponse() {
    val delayed = CookieResponseBatch(1)
    var writes = 0
    var flushes = 0
    val events = mutableListOf<Map<String, Any>>()
    val store = ManagedCookieResponses({ "_t=B" }, { _, _ ->
      if (writes++ == 0) delayed else acceptedBatch()
    }, { events.add(it) }, 1, {
      if (flushes++ == 0) throw java.io.IOException("synthetic disk failure")
    })
    fun receive(vararg cookies: String) = store.within {
      store.observed(url, "linuxdo"); store.receive(response(*cookies))
    }
    receive("_t=B; Max-Age=3600; Path=/")
    assertTrue(delayed.abandoned.get())
    delayed.complete(true)
    receive()
    assertTrue(events.any { it["cookieResult"] == "flush_failed" })
    assertFalse(events.any { it["cookieResult"] == "persisted" })
    receive()
    assertTrue(events.any { it["cookieResult"] == "persisted" })
    receive("_t=C; Max-Age=3600; Path=/")
    assertEquals(2, writes)
    assertEquals(3, flushes)
  }

  @Test fun platformRejectionAndServerDeletionRemainDistinctAndDoNotPoisonFutureWrites() {
    val events = mutableListOf<Map<String, Any>>()
    var writes = 0
    val store = ManagedCookieResponses({ null }, { _, values ->
      CookieResponseBatch(values.size).also { batch -> values.forEach { batch.complete(++writes != 1) } }
    }, { events.add(it) })
    repeat(2) { store.withLinuxDoRequest {
      store.receive(response("_t=; Max-Age=0; Path=/"))
    } }
    val items = events.filter { it["cookieResult"] == "settled" }
    assertEquals(listOf("rejected", "accepted"), items.map { it["cookieAccepted"] })
    assertTrue(items.all { it["cookieKind"] == "login" && it["cookieAction"] == "delete" })
    assertEquals(listOf("failure", "success"), events.filter { it["cookieResult"] == "applied" }.map { it["outcome"] })
    assertFalse(events.toString().contains("Max-Age"))
  }

  @Test fun diagnosticReadFailureDoesNotLoseRenewalAndWebViewHandoffFlushes() {
    var current = "_t=A"
    var flushes = 0
    val store = ManagedCookieResponses({ throw java.io.IOException("synthetic observation failure") }, { _, values ->
      current = values.single().substringBefore(';')
      acceptedBatch()
    }, flusher = { flushes++ })
    store.withLinuxDoRequest {
      store.receive(response("_t=B; Max-Age=3600; Path=/"))
    }
    assertEquals("_t=B", current)
    assertEquals(1, flushes)
    store.setBarrier(true, "surface-open")
    store.setBarrier(false, "surface-close")
    assertEquals(2, flushes)
  }

  @Test fun failedWebViewFlushKeepsNativeResponsesBlockedUntilHandoffRetries() {
    var failFlush = true
    var writes = 0
    val store = ManagedCookieResponses({ "_t=A" }, { _, _ ->
      writes++; acceptedBatch()
    }, flusher = { if (failFlush) throw java.io.IOException("synthetic disk failure") })
    store.setBarrier(true, "surface-open")
    assertThrows(java.io.IOException::class.java) { store.setBarrier(false, "surface-close") }
    store.within { store.observed(url, "linuxdo"); store.receive(response("_t=B")) }
    assertEquals(0, writes)
    failFlush = false
    store.setBarrier(false, "surface-close")
    store.within { store.observed(url, "linuxdo"); store.receive(response("_t=B")) }
    assertEquals(1, writes)
  }

  @Test fun cancellationBeforeResponseHeadersCannotWriteCookies() {
    var writes = 0
    val store = ManagedCookieResponses({ "_t=A" }, { _, _ ->
      writes++; acceptedBatch()
    })
    val client = managedCookieOkHttpClient(store, cookieReader = { "_t=A" })
    val worker = Executors.newSingleThreadExecutor()
    try {
      openLoopbackServer().use { server ->
        val request = Request.Builder().url("http://127.0.0.1:${server.localPort}/session").build()
        val cancelled = client.newCall(request)
        cancelled.cancel()
        assertTrue(cancelled.isCanceled())
        assertThrows(java.io.IOException::class.java) { cancelled.execute().close() }
        assertEquals(0, writes)

        val pending = client.newCall(request)
        val response = worker.submit {
          assertThrows(java.io.IOException::class.java) { pending.execute().close() }
        }
        server.accept().use { socket ->
          assertEquals("_t=A", socket.readHttpRequestCookie(timeoutMs = 5000))
          pending.cancel()
          assertTrue(pending.isCanceled())
          response.get(5, TimeUnit.SECONDS)
          assertEquals(0, writes)
        }
      }
    } finally {
      worker.shutdownNow()
      client.shutdownForTest()
    }
  }

  @Test fun receivedCookieUpdatesSurviveConsumerCancellation() {
    for (update in listOf("_t=B; Path=/", "_t=; Max-Age=0; Path=/")) {
      val current = AtomicReference("_t=A")
      val seen = mutableListOf<String?>()
      var flushes = 0
      val server = openLoopbackServer()
      val worker = Executors.newSingleThreadExecutor()
      val served = worker.submit {
        repeat(2) { index -> server.accept().use { socket ->
          seen.add(socket.readHttpRequestCookie(timeoutMs = 5000))
          val headers = if (index == 0) "Set-Cookie: $update\r\n" else ""
          socket.writeEmptyHttpResponse(extraHeaders = headers)
        } }
      }
      val store = ManagedCookieResponses({ current.get() }, { _, values ->
        current.set(values.single().substringBefore(';'))
        acceptedBatch()
      }, flusher = { flushes++ })
      val cancel = java.util.concurrent.atomic.AtomicBoolean(true)
      val client = managedCookieOkHttpClient(store, cookieReader = { current.get() }) {
        addNetworkInterceptor { chain ->
          val response = chain.proceed(chain.request())
          if (cancel.getAndSet(false)) chain.call().cancel()
          response
        }
      }
      try {
        val request = Request.Builder().url("http://127.0.0.1:${server.localPort}/session").build()
        runCatching { client.newCall(request).execute().close() }
        client.newCall(request).execute().close()
        served.get(5, TimeUnit.SECONDS)
        assertEquals(listOf("_t=A", update.substringBefore(';')), seen)
        assertEquals(1, flushes)
      } finally {
        server.close(); worker.shutdownNow()
        client.shutdownForTest()
      }
    }
  }

  @Test fun challengeResponseUpdatesThePlatformCookieAndRejectsStaleScope() {
    var current = "_t=A"
    val store = ManagedCookieResponses({ current }, { _, values -> current = values.last(); acceptedBatch() })
    store.withLinuxDoRequest {
      store.receive(response("_t=B", status = 403))
      assertEquals("_t=B", current)
      store.observed(url, "linuxdo")
      store.receive(response("_t=C"))
      assertEquals("_t=C", current)
      store.setBarrier(true)
      store.receive(response("_t=stale"))
      assertEquals("_t=C", current)
    }
  }

  @Test fun serverRotationIsUsedByTheNextActualRequest() {
    val current = AtomicReference("_t=A")
    val server = openLoopbackServer(timeoutMs = 0)
    val worker = Executors.newSingleThreadExecutor()
    val seen = mutableListOf<String?>()
    worker.execute {
      repeat(4) { index ->
        server.accept().use { socket ->
          val cookie = socket.readHttpRequestCookie()
          seen.add(cookie)
          val status = if (cookie == "_t=${'A' + index}" || cookie == "_t=${'A' + maxOf(0, index - 1)}") "200 OK" else "401 Unauthorized"
          val update = if (index < 3) "Set-Cookie: _t=${'B' + index}; Path=/; HttpOnly; SameSite=Lax\r\n" else ""
          socket.writeEmptyHttpResponse(status, update)
        }
      }
    }
    val responses = ManagedCookieResponses(reader = { current.get() }, writer = { _, values ->
      CookieResponseBatch(values.size).also { batch ->
        values.forEach { current.set(it.substringBefore(';')); batch.complete(true) }
      }
    })
    val client = managedCookieOkHttpClient(responses, cookieReader = { current.get() })
    try {
      val request = Request.Builder().url("http://127.0.0.1:${server.localPort}/session").build()
      repeat(4) { client.newCall(request).execute().use { assertEquals("rotated login must survive the next request", 200, it.code) } }
      assertEquals(listOf("_t=A", "_t=B", "_t=C", "_t=D"), seen)
    } finally {
      server.close()
      worker.shutdownNow()
      assertTrue(worker.awaitTermination(5, TimeUnit.SECONDS))
      client.shutdownForTest()
    }
  }

  @Test fun failedMediaCookieReadCannotReuseThePreviousRedirectPermission() {
    val server = openLoopbackServer()
    val exactUrl = "http://127.0.0.1:${server.localPort}/image"
    val worker = Executors.newSingleThreadExecutor()
    val served = worker.submit {
      repeat(2) { index -> server.accept().use { socket ->
        socket.readHttpRequestHeaders()
        val status = if (index == 0) "302 Found" else "403 Forbidden"
        val headers = if (index == 0) "Location: $exactUrl\r\n" else "Set-Cookie: _t=stale; Path=/\r\n"
        socket.writeEmptyHttpResponse(status, headers)
      } }
    }
    var writes = 0
    var reads = 0
    val store = ManagedCookieResponses({ "_t=A" }, { _, _ -> writes++; acceptedBatch() })
    val handler = ReadOnlyWebViewCookieHandler(store, sourceForUri = { "linuxdo" }) {
      if (++reads == 2) throw java.io.IOException("platform fixture failure")
      "_t=A"
    }
    val client = OkHttpClient.Builder().cookieJar(JavaNetCookieJar(handler))
      .addInterceptor(ForumMediaRequestInterceptor(sourceForUrl = { "linuxdo" }, defaultUserAgent = { "provider-user-agent" }))
      .addInterceptor(CookieResponseContextInterceptor(store))
      .addNetworkInterceptor(CookieResponseInterceptor(store)).build()
    try {
      val request = Request.Builder().url(exactUrl).header(FORUM_MEDIA_SOURCE_HEADER, "linuxdo").build()
      client.newCall(request).execute().use { assertEquals(403, it.code) }
      served.get(5, TimeUnit.SECONDS)
      assertEquals(2, reads)
      assertEquals("anonymous response after failed Cookie read must not write", 0, writes)
    } finally {
      server.close(); worker.shutdownNow()
      client.shutdownForTest()
    }
  }

  @Test fun singlePassCookieHeaderExtractionMatchesExactNameSemantics() {
    assertEquals(emptyList<String>(), cookieHeaderValues(null, "cf_clearance"))
    assertEquals(emptyList<String>(), cookieHeaderValues("", "cf_clearance"))
    val header = " cf_clearance =ignored ; cf_clearance= ; cf_clearance=a=b ; _t= ; _t=tok1; other=1; _t=tok2 "
    assertEquals(listOf("", "a=b"), cfClearanceValues(header))
    assertEquals("cf_clearance=a=b", cfClearanceCookieHeader(header))
    assertEquals("tok1", loginCookieValue(header))
  }
}
