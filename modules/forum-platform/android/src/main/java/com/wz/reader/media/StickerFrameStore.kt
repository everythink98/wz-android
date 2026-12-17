package com.wz.reader

import java.util.concurrent.Executor
import okhttp3.Call
import okhttp3.Headers
import okhttp3.HttpUrl
import okhttp3.Request
import okhttp3.Response

internal data class DecodedSticker(val animation: StickerAnimation, val reuseMillis: Long)

// Keep only public, fresh static assets. The HTTP client itself still uses no-store.
internal fun stickerReuseMillis(response: Response): Long {
  val policy = response.cacheControl
  if (!policy.isPublic || policy.isPrivate || policy.noCache || policy.noStore || policy.maxAgeSeconds <= 0) return 0
  if (response.headers("Vary").any { vary ->
      vary.split(',').any { it.trim().lowercase() in setOf("*", "cookie", "authorization") }
    }) return 0
  val age = response.header("Age")?.let { it.toLongOrNull() ?: return 0 } ?: 0L
  if (age < 0 || age >= policy.maxAgeSeconds) return 0
  return minOf(300L, policy.maxAgeSeconds - age) * 1000L
}

private const val MAX_PIXELS = 3_000_000
private const val MAX_IDLE_PIXELS = 1_200_000
private const val MAX_IDLE_CLIPS = 8

// Each view owns a subscription and a separate playback clock. Only immutable pixels are shared.
// Attach, detach and delivery run on the UI thread. Workers reserve pixels under the same short
// lock as eviction. No network I/O, decoding, view updates or cancellation runs under that lock.
internal class StickerFrameStore(
  private val factory: Call.Factory,
  private val workers: Executor,
  private val main: Executor,
  private val now: () -> Long,
  private val load: (Call, (Int) -> Boolean) -> DecodedSticker?
) {
  private data class Key(val url: HttpUrl, val headers: Headers, val generation: Long)
  private sealed interface Phase {
    class Loading(val call: Call, val started: Long) : Phase
    class Ready(val animation: StickerAnimation, val expires: Long) : Phase
  }
  private class Reader(var notify: ((StickerAnimation?) -> Unit)?)
  private class Entry(val key: Key, var phase: Phase) {
    val readers = mutableSetOf<Reader>()
    var pixels = 0
  }

  private val entries = LinkedHashMap<Key, Entry>(8, 0.75f, true)
  private var used = 0

  fun acquire(request: Request, generation: Long, notify: (StickerAnimation?) -> Unit): () -> Unit {
    val key = Key(request.url, request.headers, generation)
    val reader = Reader(notify)
    var start: Call? = null
    val entry = synchronized(this) {
      val existing = entries[key]
      val ready = existing?.phase as? Phase.Ready
      if (ready != null && now() >= ready.expires) discard(existing)
      val current = entries[key] ?: run {
        val call = factory.newCall(request)
        start = call
        Entry(key, Phase.Loading(call, now())).also { entries[key] = it }
      }
      current.readers.add(reader)
      current
    }
    val call = start
    if (call != null) {
      workers.execute {
        val result = try {
          if (call.isCanceled()) null else load(call) { reserve(entry, it) }
        } catch (_: Exception) {
          null
        }
        main.execute { complete(entry, result) }
      }
    } else if (entry.phase is Phase.Ready) {
      main.execute { deliver(reader, (entry.phase as Phase.Ready).animation) }
    }
    return { detach(entry, reader) }
  }

  private fun deliver(reader: Reader, animation: StickerAnimation?) {
    val notify = reader.notify ?: return
    reader.notify = null
    notify(animation)
  }

  private fun complete(entry: Entry, result: DecodedSticker?) {
    val readers = synchronized(this) {
      if (entries[entry.key] !== entry || result == null) {
        entries.remove(entry.key, entry)
        releasePixels(entry)
      } else {
        val expires = (entry.phase as Phase.Loading).started + result.reuseMillis
        entry.phase = Phase.Ready(result.animation, expires)
        if (expires <= now()) entries.remove(entry.key)
      }
      entry.readers.toList()
    }
    readers.forEach { deliver(it, result?.animation) }
  }

  private fun detach(entry: Entry, reader: Reader) {
    val cancel = synchronized(this) {
      if (!entry.readers.remove(reader)) return
      reader.notify = null
      if (entry.readers.isNotEmpty()) return
      when (val phase = entry.phase) {
        is Phase.Loading -> {
          // A canceled decoder retains its reservation until the worker actually finishes.
          if (entries.remove(entry.key, entry)) phase.call else null
        }
        is Phase.Ready -> {
          if (entries[entry.key] !== entry || now() >= phase.expires) discard(entry)
          else evictIdle(MAX_IDLE_PIXELS)
          null
        }
      }
    }
    cancel?.cancel()
  }

  @Synchronized private fun reserve(entry: Entry, pixels: Int): Boolean {
    if (entries[entry.key] !== entry || pixels !in 1..MAX_PIXELS) return false
    if (used + pixels > MAX_PIXELS) evictIdle(MAX_IDLE_PIXELS, pixels)
    if (used + pixels > MAX_PIXELS) return false
    entry.pixels = pixels
    used += pixels
    return true
  }

  @Synchronized fun trimIdle() = evictIdle(0)

  private fun evictIdle(limit: Int, incoming: Int = 0) {
    val idle = entries.values.filter { it.readers.isEmpty() }
    var remaining = idle.sumOf { it.pixels }
    for ((index, entry) in idle.withIndex()) {
      if (used + incoming <= MAX_PIXELS && remaining <= limit && idle.size - index <= MAX_IDLE_CLIPS) break
      remaining -= entry.pixels
      discard(entry)
    }
  }

  private fun discard(entry: Entry) {
    entries.remove(entry.key, entry)
    if (entry.readers.isEmpty()) releasePixels(entry)
  }

  private fun releasePixels(entry: Entry) {
    used -= entry.pixels
    entry.pixels = 0
  }
}
