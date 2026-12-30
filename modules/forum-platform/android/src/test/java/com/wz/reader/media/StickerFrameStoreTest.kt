package com.wz.reader

import java.util.concurrent.Executor
import okhttp3.Call
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class StickerFrameStoreTest {
  private val workers = ArrayDeque<Runnable>()
  private val ui = ArrayDeque<Runnable>()
  private var now = 0L
  private val calls = mutableListOf<Call>()
  private var generation = 1L
  private val client = OkHttpClient()
  private val store = StickerFrameStore(
    Call.Factory { client.newCall(it).also(calls::add) },
    Executor { workers.add(it) }, Executor { ui.add(it) }, { now }
  ) { _, reserve ->
    check(reserve(600_000))
    DecodedSticker(StickerAnimation(emptyList(), 42), 60_000)
  }

  private fun request(id: Int, identity: String = "a", referrer: String = "one") =
    Request.Builder().url("https://www.nodeseek.com/static/image/sticker/emoji/$id.webm")
      .header(FORUM_MEDIA_IDENTITY_HEADER, identity)
      .header("Referer", referrer)
      .build()

  private fun flush() {
    while (workers.isNotEmpty()) workers.removeFirst().run()
    while (ui.isNotEmpty()) ui.removeFirst().run()
  }

  private fun read(id: Int, identity: String = "a", referrer: String = "one"): () -> Unit {
    var ready = false
    val release = store.acquire(request(id, identity, referrer), generation) { ready = it != null }
    flush()
    assertTrue(ready)
    return release
  }

  @Test fun threeRowsAndARevisitShareOneNetworkResponseAndOneDecodedAnimation() {
    MockWebServer().use { server ->
      repeat(4) { server.enqueue(MockResponse().setHeader("Cache-Control", "public, max-age=120").setBody("clip")) }
      val source = request(18).newBuilder().url(server.url("/emoji/18.webm")).build()
      var decodes = 0
      val pool = StickerFrameStore(client, Executor { workers.add(it) }, Executor { ui.add(it) }, { now }) { call, reserve ->
        call.execute().use { response ->
          check(response.body!!.string() == "clip" && reserve(570_000))
          decodes++
          DecodedSticker(StickerAnimation(emptyList(), 42), stickerReuseMillis(response))
        }
      }
      val results = mutableListOf<StickerAnimation?>()
      val first = pool.acquire(source, generation) { results.add(it) }
      val second = pool.acquire(source, generation) { results.add(it) }
      flush()
      val third = pool.acquire(source, generation) { results.add(it) }
      flush()
      first(); second(); third()
      val revisit = pool.acquire(source, generation) { results.add(it) }
      flush()
      assertEquals(4, results.size)
      assertNotNull(results[0])
      assertTrue(results.all { it === results[0] })
      assertEquals(1, server.requestCount)
      assertEquals(1, decodes)
      revisit()
    }
  }

  @Test fun onlyFreshPublicAssetsCanBeRetained() {
    fun lifetime(policy: String, age: String = "0", vary: String = "Accept-Encoding"): Long =
      stickerReuseMillis(Response.Builder().request(request(18)).code(200).protocol(Protocol.HTTP_1_1)
        .message("OK").header("Cache-Control", policy).header("Age", age).header("Vary", vary).build())
    assertEquals(300_000L, lifetime("public, max-age=3600"))
    assertEquals(2_000L, lifetime("public, max-age=60", age = "58"))
    assertEquals(0L, lifetime("public, max-age=60", age = "60"))
    assertEquals(0L, lifetime("public, max-age=60", vary = "Accept-Encoding, Cookie"))
    assertEquals(0L, lifetime("public, max-age=60", vary = "*"))
    for (policy in listOf("max-age=60", "public", "public, max-age=0", "public, max-age=60, no-store",
      "public, max-age=60, no-cache", "private, max-age=60")) assertEquals(0L, lifetime(policy))
  }

  @Test fun onlyLastSubscriberCancelsAndLateWorkCannotReplaceNewResult() {
    val a = store.acquire(request(18), generation) { fail("obsolete") }
    val b = store.acquire(request(18), generation) { fail("obsolete") }
    a()
    assertFalse(calls.single().isCanceled())
    workers.removeFirst().run()
    b()
    assertTrue(calls.single().isCanceled())
    read(18)()
    read(18)()
    assertEquals(2, calls.size)
    val late = store.acquire(request(18), generation) { fail("detached hit") }
    late()
    flush()
  }

  @Test fun detachingOneRowKeepsItsSiblingAndOnlyIdleFramesCanBeEvicted() {
    val first = store.acquire(request(18), generation) { fail("detached reader") }
    var displayed = false
    val sibling = store.acquire(request(18), generation) { displayed = it != null }
    first()
    flush()
    assertTrue(displayed)
    for (id in 20..25) read(id)()
    read(18)()
    assertEquals(7, calls.size)
    store.trimIdle()
    read(18)()
    assertEquals(7, calls.size)
    sibling()
    store.trimIdle()
    read(18)()
    assertEquals(8, calls.size)
  }

  @Test fun isolatesMediaIdentityReferrerAndNetworkGenerationAndExpiresOldFrames() {
    read(18)()
    read(18, "b")()
    read(18, "b", "two")()
    generation++
    read(18, "b", "two")()
    now += 60_001
    read(18, "b", "two")()
    assertEquals(5, calls.size)
  }

  @Test fun boundsIdleFramesAndSharesPixelLimitWithLiveViews() {
    read(11)(); read(12)(); read(11)(); read(13)()
    read(11)()
    assertEquals(3, calls.size)
    read(12)()
    assertEquals(4, calls.size)
    val live = (21..25).map { read(it) }
    var declined = false
    store.acquire(request(26), generation) { declined = it == null }
    flush()
    assertTrue(declined)
    live.first()()
    read(26)()
    live.drop(1).forEach { it() }
  }

  @Test fun failuresAndNonReusableResultsDoNotStick() {
    var tries = 0
    val pool = StickerFrameStore(client, Executor { workers.add(it) }, Executor { ui.add(it) }, { now }) { _, reserve ->
      check(reserve(800_000))
      if (++tries <= 4) throw java.io.IOException()
      DecodedSticker(StickerAnimation(emptyList(), 42), 0)
    }
    val results = mutableListOf<Boolean>()
    repeat(6) {
      val release = pool.acquire(request(18), generation) { results.add(it != null) }
      flush()
      release()
    }
    assertEquals(listOf(false, false, false, false, true, true), results)
    assertEquals(6, tries)
  }
}
