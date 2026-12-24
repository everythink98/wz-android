package com.wz.reader

import java.io.IOException
import java.io.InterruptedIOException
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ExecutionException
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.asExecutor
import okhttp3.Call
import okhttp3.ConnectionPool
import okhttp3.OkHttpClient
import okhttp3.Request
import okio.ByteString.Companion.toByteString

// A route owns the cache and the work. Each lookup owns only its interest in that work.
internal class DohQueries(
  private val profile: EncryptedDnsProfile,
  private val client: OkHttpClient,
  private val activeNetwork: () -> Long?,
  private val now: () -> Long
) {
  private data class Key(val network: Long?, val host: String, val type: Int, val port: Int)
  private data class Entry(val answer: DohMessage.Answer, val expiresAt: Long)

  private class Flight(val key: Key) {
    val readers = mutableSetOf<Lookup>()
    val result = CompletableFuture<DohMessage.Answer>()
    var call: Call? = null

    fun cancel() {
      call?.cancel()
      result.completeExceptionally(IOException("加密 DNS 查询已取消"))
    }
  }

  // Do not queue DNS behind the same IO workers that may be waiting in OkHttp's synchronous Dns API.
  private val workers = Dispatchers.IO.limitedParallelism(client.dispatcher.maxRequests).asExecutor()
  private val cache = LinkedHashMap<Key, Entry>(64, 0.75f, true)
  private val pending = mutableMapOf<Key, Flight>()
  private var closed = false

  fun close() {
    val active = synchronized(cache) {
      if (closed) return
      closed = true
      cache.clear()
      pending.values.toList().also { pending.clear() }
    }
    active.forEach(Flight::cancel)
    client.connectionPool.evictAll()
  }

  fun ensureActive() = synchronized(cache) {
    if (closed) throw IOException("加密 DNS 已停用")
  }

  private fun cached(key: Key): DohMessage.Answer? {
    ensureActive()
    return cache[key]?.takeIf { now() - it.expiresAt < 0 }?.answer
  }

  // WebView can reserve a cancellation handle before starting a query. Snapshot
  // the default network at the first question, outside all locks (RFC 9460 §12).
  inner class Lookup(
    private val checkClient: (() -> Unit)? = null,
    private val network: Lazy<Long?> = lazy(LazyThreadSafetyMode.NONE, activeNetwork)
  ) {
    private val cancelled = CompletableFuture<DohMessage.Answer>()

    var speculative: Lookup? = null
      private set
    var prefetched: Map<Int, CompletableFuture<DohMessage.Answer>>? = null
      private set

    fun startAddresses(name: String) = DohMessage.addressTypes.associateWith { type -> resolve(name, type) }

    // A successful alias can abandon just its origin prefetch. Cancellation of
    // the whole call must detach both readers before any timeout can retry.
    fun prefetchIfCold(name: String, service: String, port: Int) {
      val key = Key(network.value, service, DohMessage.HTTPS, port)
      val reader = synchronized(cache) {
        if (cancelled.isDone) throw IOException("域名查询已取消")
        if (cached(key) != null) return
        check(speculative == null)
        Lookup(network = network).also { speculative = it }
      }
      prefetched = reader.startAddresses(name)
    }

    fun cancel() {
      val abandoned = synchronized(cache) {
        val readers = listOfNotNull(this, speculative)
        readers.forEach { it.cancelled.completeExceptionally(IOException("域名查询已取消")) }
        val orphaned = pending.values.filter { it.readers.removeAll(readers) && it.readers.isEmpty() }
        orphaned.forEach { pending.remove(it.key) }
        orphaned
      }
      abandoned.forEach(Flight::cancel)
    }

    fun resolve(host: String, type: Int, port: Int = 443): CompletableFuture<DohMessage.Answer> =
      resolve(Key(network.value, host, type, port), mutableSetOf())

    private fun resolve(key: Key, seen: MutableSet<String>): CompletableFuture<DohMessage.Answer> {
      if (seen.size >= 6 || !seen.add(key.host)) throw IOException("DoH 别名异常")
      return fetch(key).thenCompose { answer ->
        val target = answer.alias
        if (target == null) CompletableFuture.completedFuture(answer)
        else resolve(key.copy(host = target), seen)
      }
    }

    private fun fetch(key: Key): CompletableFuture<DohMessage.Answer> {
      val flight = synchronized(cache) {
        if (cancelled.isDone) throw IOException("域名查询已取消")
        cached(key)?.let { return CompletableFuture.completedFuture(it) }
        pending[key]?.let {
          it.readers.add(this)
          return it.result
        }
        Flight(key).also {
          it.readers.add(this)
          pending[key] = it
        }
      }
      workers.execute { complete(flight) }
      return flight.result
    }

    fun await(answer: CompletableFuture<DohMessage.Answer>, optional: Boolean = false): DohMessage.Answer {
      // Cancel this reader immediately even if another reader keeps the shared query alive.
      val ready = CompletableFuture.anyOf(answer, cancelled)
      try {
        val result = when {
          optional -> ready.get(250, TimeUnit.MILLISECONDS)
          checkClient != null -> ready.awaitRelayClient(checkClient)
          else -> ready.get()
        }
        ensureActive()
        if (cancelled.isDone) throw IOException("域名查询已取消")
        return result as DohMessage.Answer
      } catch (error: IOException) {
        cancel()
        throw error
      } catch (error: ExecutionException) {
        val cause = error.cause
        if (cause is IOException || cause is Error) throw cause
        throw IOException("加密 DNS 查询失败", cause)
      } catch (_: InterruptedException) {
        cancel()
        Thread.currentThread().interrupt()
        throw IOException("加密 DNS 查询中断")
      }
    }
  }

  private fun complete(flight: Flight) {
    val outcome = runCatching { query(flight) }
    val key = flight.key
    val published = synchronized(cache) {
      if (!pending.remove(key, flight)) false else {
        val answer = outcome.getOrNull()
        if (answer != null && answer.ttl > 0) {
          cache[key] = Entry(answer, now() + TimeUnit.SECONDS.toNanos(answer.ttl))
          if (cache.size > 256) cache.remove(cache.keys.first())
        }
        true
      }
    }
    if (published) outcome.fold(flight.result::complete, flight.result::completeExceptionally)
    else if (synchronized(cache) { closed }) client.connectionPool.evictAll()
  }

  private fun query(flight: Flight): DohMessage.Answer {
    val key = flight.key
    val encoded = DohMessage.query(key.host, key.type).toByteString().base64Url().trimEnd('=')
    val url = profile.endpoint.newBuilder().addQueryParameter("dns", encoded).build()
    val request = Request.Builder().url(url).header("Accept", "application/dns-message").build()
    // Retry only the shared, read-only DNS query. A cold resolver may miss its first
    // deadline. Never retry a DNS answer, change providers or replay the website request.
    return try {
      exchange(flight, request, client)
    } catch (e: InterruptedIOException) {
      if (!e.isNetworkTimeout() || Thread.currentThread().isInterrupted) throw e
      // Eviction only reaches idle sockets. Another stream can keep the failed
      // connection in use, so the retry needs its own socket even after eviction.
      client.connectionPool.evictAll()
      val retry = client.newBuilder().connectionPool(ConnectionPool()).apply {
        if (client.callTimeoutMillis !in 1..3000) callTimeout(3, TimeUnit.SECONDS)
      }.build()
      try {
        exchange(flight, request, retry)
      } finally {
        // OkHttp can release a connection at Content-Length before HTTP/2 END_STREAM.
        // Close this isolated pool only after the reader has finished or failed.
        retry.connectionPool.evictAll()
      }
    }
  }

  private fun exchange(flight: Flight, request: Request, transport: OkHttpClient): DohMessage.Answer {
    val key = flight.key
    val call = transport.newCall(request)
    synchronized(cache) {
      // Register before callStart and retain ownership through the entire response body.
      if (pending[key] !== flight) throw IOException("加密 DNS 查询已取消")
      flight.call = call
    }
    return call.execute().use { response ->
      val body = response.body ?: throw IOException("DoH 响应为空")
      val mime = response.header("Content-Type")?.substringBefore(';')?.trim()
      if (response.code != 200 || !mime.equals("application/dns-message", ignoreCase = true) ||
        body.source().request(65536L)) throw IOException("DoH 响应无效")
      val answer = DohMessage.decode(body.bytes(), key.host, key.type, key.port)
      // RFC 8484 §5.1: deduct upstream age before applying our local cache cap.
      val age = response.header("Age")?.let {
        it.toLongOrNull()?.takeIf { seconds -> seconds >= 0 } ?: Long.MAX_VALUE
      } ?: 0L
      answer.copy(ttl = (answer.ttl - age).coerceIn(0L, 300L))
    }
  }
}
