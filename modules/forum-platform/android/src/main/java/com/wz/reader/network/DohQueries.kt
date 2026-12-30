package com.wz.reader

import java.io.EOFException
import java.io.IOException
import java.io.InterruptedIOException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ProtocolException
import java.net.Proxy
import java.net.SocketException
import java.net.SocketTimeoutException
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ExecutionException
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.asExecutor
import okhttp3.Call
import okhttp3.ConnectionPool
import okhttp3.Dns
import okhttp3.EventListener
import okhttp3.HttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import okio.ByteString.Companion.toByteString

internal const val DOH_ADDRESS_WAIT_MS = 50L

// Only the selected DoH origin uses these IPs. The HTTPS URL and certificate
// identity are unchanged. Callers validate literals before resolving them.
private class BootstrapAddresses(private val host: String, private val addresses: List<InetAddress>) : Dns {
  override fun lookup(hostname: String): List<InetAddress> {
    require(hostname == host)
    return addresses
  }
}

// A question keeps its own bootstrap candidates for one possible fresh connection.
private class DohBootstrap(private val host: String) : EventListener() {
  private var addresses = emptyList<InetAddress>()
  private var attempted: InetAddress? = null

  override fun dnsEnd(call: Call, domainName: String, inetAddressList: List<InetAddress>) {
    if (domainName == host) addresses = inetAddressList
  }

  override fun connectStart(call: Call, inetSocketAddress: InetSocketAddress, proxy: Proxy) {
    attempted = inetSocketAddress.address
  }

  fun selectAlternate(builder: OkHttpClient.Builder) {
    val first = attempted ?: return
    val alternate = addresses.firstOrNull { it != first } ?: return
    builder.dns(BootstrapAddresses(host, listOf(alternate)))
  }
}

// A route owns the cache and the work. Each lookup owns only its interest in that work.
internal class DohQueries(
  profile: EncryptedDnsProfile,
  client: OkHttpClient,
  private val activeNetwork: () -> Long?,
  private val now: () -> Long
) {
  private data class Transport(val endpoint: HttpUrl, val client: OkHttpClient)

  private fun transport(
    base: OkHttpClient, endpoint: HttpUrl, seeds: List<String>, separatePool: Boolean
  ): Transport {
    val builder = OkHttpSingleExchange.install(base.newBuilder()).followRedirects(false)
    // The route's dedicated client has no listener. Keep any explicitly injected
    // observer in charge of its call lifecycle instead of overwriting it.
    builder.eventListenerFactory { call ->
      val listener = base.eventListenerFactory.create(call)
      if (listener === EventListener.NONE) checkNotNull(call.request().tag(DohBootstrap::class.java))
      else listener
    }
    if (separatePool) builder.connectionPool(ConnectionPool())
    if (seeds.isNotEmpty()) {
      builder.dns(BootstrapAddresses(endpoint.host, seeds.map { InetAddress.getByName(it) }.distinct()))
    }
    return Transport(endpoint, builder.build())
  }

  private val addressTransport = transport(client, profile.endpoint, profile.seeds, separatePool = false)
  private val httpsTransport = if (profile.endpoint == profile.echEndpoint && profile.seeds == profile.echSeeds) {
    addressTransport
  } else transport(client, profile.echEndpoint, profile.echSeeds, separatePool = true)

  fun evictConnections() {
    addressTransport.client.connectionPool.evictAll()
    if (httpsTransport !== addressTransport) httpsTransport.client.connectionPool.evictAll()
  }

  private data class Key(val network: Long?, val host: String, val type: Int, val port: Int)
  private class Entry(var answer: DohMessage.Answer, val expiresAt: Long) {
    // A performance sample belongs to one positive answer, never to the domain alone.
    var otherFamily: AddressTiming = AddressTiming.Unobserved
  }

  internal sealed interface AddressTiming {
    // An empty answer can arrive before the positive entry even exists.
    data object Unobserved : AddressTiming
    data class Measured(val durationMs: Long, val gapMs: Long) : AddressTiming
  }

  fun siblingTiming(network: Long, host: String, address: InetAddress): AddressTiming? {
    val type = if (address is java.net.Inet4Address) DohMessage.A else DohMessage.AAAA
    return synchronized(cache) {
      val entry = cache[Key(network, host, type, 443)] ?: return null
      if (entry.expiresAt <= now() || entry.answer.addresses.none { it === address }) null
      else entry.otherFamily
    }
  }

  // Only a failure before headers can leave one address family unavailable.
  class AddressTransportFailure(val failure: IOException) : IOException(failure)

  // Never cache a transport failure as a DNS answer. Readers of the shared
  // question decide independently whether a timeout is acceptable for their hop.
  private class ConfigTimeout(val owner: String, val failure: IOException) : IOException(failure)

  private class Flight(val key: Key) {
    val readers = mutableSetOf<Lookup>()
    val result = CompletableFuture<DohMessage.Answer>()
    var call: Call? = null
    var receivedHeaders = false

    fun runningAddress(): Boolean {
      val active = call ?: return false
      return key.type in DohMessage.addressTypes && active.isExecuted() && !active.isCanceled()
    }

    fun cancel() {
      call?.cancel()
      result.completeExceptionally(IOException("加密 DNS 查询已取消"))
    }
  }

  private fun Flight.retryable(error: IOException): Boolean {
    if (receivedHeaders || Thread.currentThread().isInterrupted) return false
    val disconnected = error is SocketException || error is EOFException ||
      (error.javaClass == IOException::class.java && error.cause is EOFException)
    return (error.isNetworkTimeout() || disconnected && call?.isCanceled() != true) &&
      activeNetwork() == key.network
  }

  private fun Flight.configTimeout(error: IOException): Boolean {
    if (key.type != DohMessage.HTTPS || !error.isNetworkTimeout() || receivedHeaders) return false
    // OkHttp's own call deadline cancels the socket (HTTP/1) or stream (HTTP/2)
    // and wraps that cancellation. A remote reset alone is not a timeout.
    val cause = error.cause ?: return true
    if (cause.cause != null) return false
    if (cause.isNetworkTimeout()) return true
    return error.javaClass == InterruptedIOException::class.java && call?.isCanceled() == true &&
      cause is IOException && cause !is SSLException && cause !is ProtocolException
  }

  // Do not queue DNS behind the same IO workers that may be waiting in OkHttp's synchronous Dns API.
  private val workerLimit = client.dispatcher.maxRequests
  private val workers = Dispatchers.IO.limitedParallelism(workerLimit).asExecutor()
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
    evictConnections()
  }

  // Each decoded address belongs to exactly one answer. Compare by identity so a
  // late failure cannot evict a newer answer (or another site's identical IP).
  fun discardFailedAddresses(failed: Collection<java.net.InetAddress>) {
    if (failed.isEmpty()) return
    synchronized(cache) {
      cache.values.removeAll { entry ->
        entry.answer.addresses.any { cached -> failed.any { it === cached } }
      }
    }
  }

  // Reorder only this exact DNS answer. A late handshake cannot promote a
  // previous network's address or extend its TTL. Existing readers keep their list.
  fun preferVerifiedAddress(peer: java.net.InetAddress) {
    synchronized(cache) {
      for (entry in cache.values) {
        val addresses = entry.answer.addresses
        val index = addresses.indexOfFirst { it === peer }
        if (index < 0) continue
        if (index > 0) {
          val ordered = addresses.toMutableList()
          ordered.add(0, ordered.removeAt(index))
          entry.answer = entry.answer.copy(addresses = ordered)
        }
        return
      }
    }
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
    private val connected: CompletableFuture<Unit>? = null,
    val deadlineNanos: Long? = null,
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

    fun cancel() = detach(keepStartedAddress = false)

    // The completed hop no longer owns an address callback or any alias
    // follow-up. Only an already running question may finish on its own timeout.
    fun finishForCache() = detach(keepStartedAddress = true)

    private fun detach(keepStartedAddress: Boolean) {
      val abandoned = synchronized(cache) {
        if (cancelled.isDone) return
        val readers = listOfNotNull(this, speculative)
        readers.forEach { it.cancelled.completeExceptionally(IOException("域名查询已取消")) }
        val spareCapacity = keepStartedAddress && pending.size <= workerLimit
        val orphaned = pending.values.filter { flight ->
          flight.readers.removeAll(readers) && flight.readers.isEmpty() &&
            !(spareCapacity && flight.runningAddress())
        }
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
      var displaced: Flight? = null
      val flight = synchronized(cache) {
        if (cancelled.isDone) throw IOException("域名查询已取消")
        cached(key)?.let { return CompletableFuture.completedFuture(it) }
        pending[key]?.let {
          it.readers.add(this)
          return it.result
        }
        // A cache fill has no readers. Yield its worker before queueing new demand.
        if (pending.size >= workerLimit) {
          displaced = pending.values.firstOrNull { it.readers.isEmpty() }?.also { pending.remove(it.key) }
        }
        Flight(key).also {
          it.readers.add(this)
          pending[key] = it
        }
      }
      displaced?.cancel()
      workers.execute { complete(flight) }
      return flight.result
    }

    fun await(answer: CompletableFuture<DohMessage.Answer>): DohMessage.Answer =
      requireNotNull(awaitAnswer(answer, optional = false))

    fun httpsAnswer(name: String, port: Int, allowConfigTimeout: Boolean): DohMessage.Answer? = try {
      await(resolve(name, DohMessage.HTTPS, port))
    } catch (error: ConfigTimeout) {
      // A partial alias chain is already an instruction to use a different endpoint.
      if (!allowConfigTimeout || error.owner != name) throw error.failure
      checkCurrent()
      null
    }

    fun checkCurrent() {
      ensureActive()
      if (cancelled.isDone || Thread.currentThread().isInterrupted || activeNetwork() != network.value) {
        throw IOException("加密 DNS 查询已失效")
      }
      checkClient?.invoke()
    }

    // A failed question wakes the waiter too. The normal per-question path
    // below still decides whether that error allows using the other family.
    fun firstFamily(answers: Map<Int, CompletableFuture<DohMessage.Answer>>): List<Int> {
      val v4 = answers.getValue(DohMessage.A)
      val v6 = answers.getValue(DohMessage.AAAA)
      if (!v4.isDone && !v6.isDone) {
        awaitResult(CompletableFuture.anyOf(v4, v6).handle { _, _ -> Unit }, false)
      }
      return if (v4.isDone) DohMessage.addressTypes else listOf(DohMessage.AAAA, DohMessage.A)
    }

    fun awaitAnswer(answer: CompletableFuture<DohMessage.Answer>, optional: Boolean): DohMessage.Answer? =
      awaitResult(answer, optional) as? DohMessage.Answer

    fun awaitSupplement(answer: CompletableFuture<*>, budgetMs: Long) {
      checkCurrent()
      awaitResult(answer, optional = true, optionalMs = budgetMs)
      checkCurrent()
    }

    private fun awaitResult(answer: CompletableFuture<*>, optional: Boolean, optionalMs: Long = DOH_ADDRESS_WAIT_MS): Any? {
      val winner = if (optional) connected else null
      val ready = if (winner == null) CompletableFuture.anyOf(answer, cancelled)
                  else CompletableFuture.anyOf(answer, cancelled, winner)
      try {
        val result = when {
          deadlineNanos != null -> {
            val left = deadlineNanos - System.nanoTime()
            if (left <= 0) throw SocketTimeoutException("域名查询超时")
            // Coalesce near-simultaneous answers so ordinary calls still
            // share a pooled connection. Late answers can join this dial.
            val limit = if (optional) minOf(left, TimeUnit.MILLISECONDS.toNanos(optionalMs)) else left
            ready.get(limit, TimeUnit.NANOSECONDS)
          }
          optional && winner == null -> ready.get(250, TimeUnit.MILLISECONDS)
          checkClient != null -> ready.awaitRelayClient(checkClient)
          else -> ready.get()
        }
        ensureActive()
        if (cancelled.isDone) throw IOException("域名查询已取消")
        return result
      } catch (_: java.util.concurrent.TimeoutException) {
        if (!optional || (deadlineNanos != null && System.nanoTime() >= deadlineNanos)) {
          cancel()
          throw SocketTimeoutException("域名查询超时")
        }
        ensureActive()
        return null
      } catch (error: IOException) {
        cancel()
        throw error
      } catch (error: ExecutionException) {
        val cause = error.cause
        if (cause is AddressTransportFailure) {
          ensureActive()
          if (cancelled.isDone || Thread.currentThread().isInterrupted || activeNetwork() != network.value) {
            throw cause.failure
          }
        }
        if (cause is IOException || cause is Error) throw cause
        throw IOException("加密 DNS 查询失败", cause)
      } catch (_: InterruptedException) {
        cancel()
        Thread.currentThread().interrupt()
        throw IOException("加密 DNS 查询中断")
      }
    }
  }

  // A cold DoH connection can delay both families. If the first answer came
  // from cache, the caller instead sees the whole duration of the second query.
  private fun recordAddressTiming(key: Key, started: Long, finished: Long) {
    val sibling = when (key.type) {
      DohMessage.A -> DohMessage.AAAA
      DohMessage.AAAA -> DohMessage.A
      else -> return
    }
    val first = cache[key.copy(type = sibling)] ?: return
    if (first.expiresAt <= finished || first.answer.addresses.isEmpty()) return
    val published = first.expiresAt - TimeUnit.SECONDS.toNanos(first.answer.ttl)
    first.otherFamily = AddressTiming.Measured(
      TimeUnit.NANOSECONDS.toMillis(finished - started),
      TimeUnit.NANOSECONDS.toMillis(finished - maxOf(started, published))
    )
  }

  private fun complete(flight: Flight) {
    val started = now()
    val outcome = runCatching {
      val answer = try {
        query(flight)
      } catch (e: IOException) {
        if (flight.key.type in DohMessage.addressTypes && flight.retryable(e)) throw AddressTransportFailure(e)
        throw e
      }
      if (activeNetwork() != flight.key.network) throw IOException("网络已切换")
      answer
    }
    val key = flight.key
    val published = synchronized(cache) {
      if (!pending.remove(key, flight)) false else {
        val answer = outcome.getOrNull()
        if (answer != null) {
          val finished = now()
          recordAddressTiming(key, started, finished)
          if (answer.ttl > 0) {
            cache[key] = Entry(answer, finished + TimeUnit.SECONDS.toNanos(answer.ttl))
            if (cache.size > 256) cache.remove(cache.keys.first())
          }
        }
        true
      }
    }
    if (published) outcome.fold(flight.result::complete, flight.result::completeExceptionally)
    else if (synchronized(cache) { closed }) evictConnections()
  }

  private fun query(flight: Flight): DohMessage.Answer {
    val key = flight.key
    val encoded = DohMessage.query(key.host, key.type).toByteString().base64Url().trimEnd('=')
    val (service, client) = if (key.type == DohMessage.HTTPS) httpsTransport else addressTransport
    val url = service.newBuilder().addQueryParameter("dns", encoded).build()
    val history = DohBootstrap(service.host)
    val request = Request.Builder().url(url).header("Accept", "application/dns-message")
      .tag(DohBootstrap::class.java, history).build()
    // Retry only the shared, read-only DNS query. A cold resolver may miss its first
    // deadline. Never retry a DNS answer, change providers or replay the website request.
    val start = now()
    return try {
      exchange(flight, request, client)
    } catch (e: IOException) {
      if (!flight.retryable(e)) throw e
      val initialConfigTimeout = flight.configTimeout(e)
      synchronized(cache) {
        if (pending[key] !== flight || flight.readers.isEmpty()) throw e
        // A failed attempt cannot fill the cache during the retry delay.
        flight.call = null
      }
      if (!e.isNetworkTimeout()) {
        // Stagger a simultaneous reset. Cancellation of the last reader wakes the wait.
        val delay = when (key.type) {
          DohMessage.HTTPS -> 90L
          DohMessage.A -> 140L
          else -> 190L
        }
        try {
          flight.result.get(delay, TimeUnit.MILLISECONDS)
          throw e
        } catch (_: java.util.concurrent.TimeoutException) {
          // The backoff expired.
        } catch (_: ExecutionException) {
          throw e
        } catch (_: InterruptedException) {
          Thread.currentThread().interrupt()
          throw e
        }
      }
      val remaining = 9000L - TimeUnit.NANOSECONDS.toMillis(now() - start)
      if (remaining <= 0 || activeNetwork() != key.network) throw e
      synchronized(cache) { if (pending[key] !== flight) throw e }
      val limit = minOf(remaining, 3000L, client.callTimeoutMillis.takeIf { it > 0 }?.toLong() ?: 3000L)
      // A new pool avoids a silent HTTP/2 connection without evicting unrelated streams.
      val retry = client.newBuilder().connectionPool(ConnectionPool()).also(history::selectAlternate)
        .callTimeout(limit, TimeUnit.MILLISECONDS).build()
      try {
        exchange(flight, request, retry)
      } catch (second: IOException) {
        if (initialConfigTimeout && flight.configTimeout(second) && flight.retryable(second)) {
          throw ConfigTimeout(key.host, second)
        }
        throw second
      } finally {
        // OkHttp can release a connection at Content-Length before HTTP/2 END_STREAM.
        // Close this isolated pool only after the reader has finished or failed.
        retry.connectionPool.evictAll()
      }
    }
  }

  private fun exchange(flight: Flight, request: Request, transport: OkHttpClient): DohMessage.Answer {
    val key = flight.key
    if (activeNetwork() != key.network) throw IOException("网络已切换")
    val call = transport.newCall(request)
    synchronized(cache) {
      // Register before callStart and retain ownership through the entire response body.
      if (pending[key] !== flight || flight.readers.isEmpty()) throw IOException("加密 DNS 查询已取消")
      flight.call = call
    }
    return call.execute().use { response ->
      flight.receivedHeaders = true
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
