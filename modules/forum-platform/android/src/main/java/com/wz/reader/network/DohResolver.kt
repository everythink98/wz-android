package com.wz.reader

import android.os.SystemClock
import java.io.IOException
import java.net.InetAddress
import java.net.ProtocolException
import java.net.Proxy
import java.net.UnknownHostException
import java.util.Locale
import java.util.concurrent.TimeUnit
import java.util.concurrent.CompletableFuture
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient

internal const val DOH_CONNECT_TIMEOUT_MS = 4_000
internal const val DOH_QUERY_TIMEOUT_SECONDS = 6L

// RFC 9460 §9.1. Only the HTTPS question gets the service prefix, never A/AAAA or SNI.
internal fun httpsRecordName(host: String, port: Int) = if (port == 443) host else "_${port}._https.$host"

internal data class EncryptedDnsProfile(
  val endpoint: HttpUrl,
  val echEndpoint: HttpUrl,
  val seeds: List<String> = emptyList(),
  val echSeeds: List<String> = emptyList()
) : NetworkRoute {
  // Only an omitted HTTPS service inherits the address provider's bootstrap list.
  constructor(endpoint: HttpUrl, seeds: List<String> = emptyList()) : this(endpoint, endpoint, seeds, seeds)

  init {
    validate(endpoint, seeds)
    validate(echEndpoint, echSeeds)
  }

  companion object {
    private fun validate(url: HttpUrl, addresses: List<String>) {
      require(url.isHttps && url.username.isEmpty() && url.password.isEmpty() &&
        url.query == null && url.fragment == null) { "DoH 服务地址无效" }
      if (addresses.isEmpty()) return
      require(':' !in url.host && !url.host.all { it in '0'..'9' || it == '.' }) {
        "使用引导 IP 时，DoH 服务地址应填写域名"
      }
      require(addresses.size <= 8) { "最多填写 8 个引导 IP" }
      for (ip in addresses) {
        val numeric = if (':' in ip) ip.all { it == ':' || it in '0'..'9' || it.lowercaseChar() in 'a'..'f' }
          else ip.count { it == '.' } == 3 && ip.all { it == '.' || it in '0'..'9' }
        require(numeric && runCatching { normalizePublicTargetHost(ip) }.isSuccess) {
          "引导 IP 必须为有效的公网 IPv4 或 IPv6 地址"
        }
      }
    }

    fun fromBridge(fields: Map<String, *>): EncryptedDnsProfile {
      fun url(key: String): HttpUrl {
        val raw = fields[key] as? String
        require(raw != null && raw.length <= 512 && raw.startsWith("https://", ignoreCase = true) &&
          !raw.substring(8).startsWith('/') && '@' !in raw.substring(8).substringBefore('/') &&
          raw.none { it.isWhitespace() || it.isISOControl() || it == '\\' }) { "DoH 服务地址无效" }
        return requireNotNull(raw.toHttpUrlOrNull()) { "DoH 服务地址无效" }
      }
      fun addresses(key: String): List<String> {
        if (key !in fields) return emptyList()
        val values = fields[key] as? List<*>
        require(values != null && values.size <= 8) { "引导 IP 列表无效" }
        return values.map { requireNotNull(it as? String) { "引导 IP 无效" } }
      }
      val endpoint = url("endpoint")
      val seeds = addresses("seeds")
      if ("echEndpoint" !in fields) {
        require("echSeeds" !in fields) { "独立的 ECH 引导 IP 需要指定服务地址" }
        return EncryptedDnsProfile(endpoint, seeds = seeds)
      }
      // An explicit endpoint with no seeds uses its own bootstrap DNS, even if
      // its URL happens to match the address provider.
      return EncryptedDnsProfile(endpoint, url("echEndpoint"), seeds, addresses("echSeeds"))
    }
  }
}

// One instance per active route. Only the resolver's own origin uses platform DNS.
internal class DohResolver(
  val profile: EncryptedDnsProfile,
  client: OkHttpClient = OkHttpClient.Builder()
    .proxy(Proxy.NO_PROXY)
    .followRedirects(false)
    .callTimeout(DOH_QUERY_TIMEOUT_SECONDS, TimeUnit.SECONDS)
    .build(),
  network: () -> Long? = { null },
  now: () -> Long = SystemClock::elapsedRealtimeNanos
) {
  private val queries = DohQueries(profile, client, network, now)
  internal val peers = DohConnectionPolicy()

  fun evictConnections() = queries.evictConnections()
  fun close() = queries.close()

  fun preferVerifiedAddress(peer: InetAddress) = queries.preferVerifiedAddress(peer)

  fun discardFailedAddresses(addresses: Collection<InetAddress>) = queries.discardFailedAddresses(addresses)

  // Keep the lazy A/AAAA walk. A successful dial must carry the HTTPS answer
  // that selected its address, even when the DNS record is not cacheable.
  fun relayCandidates(
    host: String, port: Int, https: Boolean, dialLookup: DohQueries.Lookup? = null
  ): Sequence<Resolution> = sequence {
    val name = canonicalName(host)
    val lookup = dialLookup ?: newLookup()
    try {
      val service = if (https) lookup.https(name, port, prefetch = true) else null
      for (address in lookup.addresses(name, service, parallel = https)) {
        yield(Resolution(this@DohResolver, service, listOf(address)))
      }
    } catch (error: IOException) {
      lookup.cancel()
      throw error
    }
  }

  private fun isPublic(address: InetAddress): Boolean {
    val literal = address.hostAddress ?: return false
    return runCatching { normalizePublicTargetHost(literal) }.isSuccess
  }

  // Failure, cancellation and detachment are terminal for this caller. They
  // cannot stand in for a successful DNS answer containing zero addresses.
  sealed interface Supplement {
    class Answer(val addresses: List<InetAddress>) : Supplement
    data object Unavailable : Supplement
  }

  private fun DohQueries.Lookup.addresses(
    name: String,
    service: DohService?,
    parallel: Boolean,
    onPending: ((CompletableFuture<Supplement>) -> Unit)? = null
  ): Sequence<InetAddress> = sequence {
    if (isLiteral(name)) {
      queries.ensureActive()
      val literal = try {
        normalizePublicTargetHost(name)
      } catch (e: IllegalArgumentException) {
        throw IOException("无效的目标地址", e)
      }
      yield(InetAddress.getByName(literal))
      return@sequence
    }
    val target = service?.owner ?: name
    val alias = target != name
    if (alias && service?.ech != null) speculative?.cancel()
    val answers = when {
      !parallel -> null
      alias -> startAddresses(target)
      else -> prefetched ?: startAddresses(name)
    }
    var familyFailure: IOException? = null
    var found = false
    var rejected = false
    val configTimeout = service?.echStatus == DohEchStatus.TIMEOUT
    val order = if (answers != null && !configTimeout && onPending != null) firstFamily(answers)
                else DohMessage.addressTypes
    for (type in order) {
      val answer = try {
        // Do not combine the one-family and HTTPS timeout exceptions. The
        // fallback requires independent, successful address answers.
        if (answers == null) await(resolve(target, type))
        else {
          val future = answers.getValue(type)
          val answer = awaitAnswer(future, optional = found && !configTimeout)
          if (answer == null) {
            onPending?.invoke(future.thenApply<Supplement> { late ->
              checkCurrent()
              service?.let(peers::requireCurrent)
              val usable = late.addresses.distinct().filter(::isPublic)
              if (usable.isEmpty() && late.addresses.isNotEmpty()) Supplement.Unavailable
              else Supplement.Answer(usable)
            }.exceptionally { Supplement.Unavailable })
            break
          }
          answer
        }
      } catch (e: DohQueries.AddressTransportFailure) {
        // A reset can use the sibling question already in flight. On the lazy
        // HTTP path only a timeout can start the other family, as before.
        if (configTimeout || !parallel && !e.failure.isNetworkTimeout()) throw e.failure
        familyFailure = e.failure
        continue
      }
      for (address in answer.addresses.distinct()) {
        if (!isPublic(address)) {
          rejected = true
          continue
        }
        // A relay can stop iterating at the first usable address. Once the
        // alias has one, the origin is no longer a possible fallback.
        if (!found && alias && service?.ech == null) speculative?.cancel()
        found = true
        yield(address)
      }
    }
    if (familyFailure != null) {
      if (!found) throw familyFailure
      // The other address may still be dialled. A failure that beat the
      // collection deadline gives no more information than a late failure.
      onPending?.invoke(CompletableFuture.completedFuture(Supplement.Unavailable))
    }
    if (!found && rejected) throw IOException("加密 DNS 返回了非公网地址")
    // RFC 9460 §3: only a valid empty, non-ECH result may use the origin on this same resolver.
    if (!found && alias && service?.ech == null) yieldAll(addresses(name, null, parallel, onPending))
  }

  private fun DohQueries.Lookup.https(
    host: String, port: Int, prefetch: Boolean = false, allowConfigTimeout: Boolean = false
  ): DohService? {
    if (isLiteral(host)) {
      queries.ensureActive()
      return null
    }
    val name = canonicalName(host)
    val key = httpsRecordName(name, port)
    return peers.resolve(key) query@{
      if (prefetch) prefetchIfCold(name, key, port)
      val record = httpsAnswer(key, port, allowConfigTimeout) ?: return@query DohService.timedOut(key, name)
      if (record.owner != key &&
        (isLiteral(record.owner) || runCatching { normalizePublicTargetHost(record.owner) }.isFailure)) {
        throw IOException("无效的 HTTPS 别名")
      }
      DohService(key, if (record.owner == key) name else record.owner, record.ech)
    }
  }

  fun newLookup(checkClient: (() -> Unit)? = null, connected: CompletableFuture<Unit>? = null) =
    queries.Lookup(checkClient, connected)

  fun gatewayLookup(deadlineNanos: Long) = queries.Lookup(deadlineNanos = deadlineNanos)

  fun echConfig(host: String, lookup: DohQueries.Lookup = newLookup(), port: Int = 443): ByteArray? =
    lookup.https(host, port)?.ech

  // Measure the address service independently of the HTTPS record provider.
  fun measureAddresses(host: String): List<InetAddress> {
    val lookup = newLookup()
    return try {
      lookup.addresses(canonicalName(host), null, parallel = true).toList()
    } finally {
      lookup.cancel()
    }
  }

  // Addresses and HTTPS policy come from one lookup, even when the answer has zero TTL.
  class Resolution(
    val dns: DohResolver, val service: DohService?, val addresses: List<InetAddress>,
    val pending: CompletableFuture<Supplement>? = null,
    private val lookup: DohQueries.Lookup? = null
  ) {
    fun siblingTiming(network: Long) = service?.let {
      dns.queries.siblingTiming(network, it.owner, addresses.first())
    }

    fun awaitSupplement(budgetMs: Long) {
      if (pending != null) lookup?.awaitSupplement(pending, budgetMs)
    }

    // The caller takes one snapshot immediately before creating the transport call.
    // A later completion belongs only to the existing dial.
    fun available(): List<InetAddress> {
      val late = pending?.getNow(null) as? Supplement.Answer ?: return addresses
      return if (late.addresses.isEmpty()) addresses else preferIpv4(addresses + late.addresses)
    }

    // Use the original InetAddress instance, never a new one reconstructed
    // from the peer bytes. Only that exact answer may change its order.
    fun preferVerifiedPeer(peer: ByteArray) {
      available().firstOrNull { it.address.contentEquals(peer) }?.let(dns::preferVerifiedAddress)
    }
    val echStatus: DohEchStatus get() = service?.echStatus ?: DohEchStatus.UNKNOWN

    fun matches(host: String, port: Int): Boolean {
      val name = dns.canonicalName(host)
      if (service != null) return service.origin == httpsRecordName(name, port)
      // A public literal has neither an HTTPS owner nor a DNS question.
      if (!dns.isLiteral(name)) return false
      val literal = runCatching { normalizePublicTargetHost(name) }.getOrNull() ?: return false
      return addresses.singleOrNull() == InetAddress.getByName(literal)
    }

    fun currentEch(): ByteArray? {
      dns.queries.ensureActive()
      if (service != null) dns.peers.requireCurrent(service)
      return service?.ech
    }
  }

  fun resolve(
    host: String, port: Int = 443, lookup: DohQueries.Lookup = newLookup(), allowConfigTimeout: Boolean = false
  ): Resolution {
    val name = canonicalName(host)
    try {
      queries.ensureActive()
      val service = try {
        lookup.https(name, port, prefetch = true, allowConfigTimeout = allowConfigTimeout)
      } catch (error: IOException) {
        throw HttpsLookupFailure(error)
      }
      var pending: CompletableFuture<Supplement>? = null
      val addresses = if (lookup.deadlineNanos == null) {
        lookup.addresses(name, service, parallel = true).toList()
      } else {
        preferIpv4(lookup.addresses(name, service, parallel = true) { pending = it }.toList())
      }
      if (addresses.isEmpty()) throw UnknownHostException("加密 DNS 未返回公网地址")
      if (service?.echStatus == DohEchStatus.TIMEOUT) lookup.checkCurrent()
      return Resolution(this, service, addresses, pending, lookup.takeIf { pending?.isDone == false })
    } catch (error: IOException) {
      // An HTTPS failure may leave speculative address work running. Only successful
      // lookups may keep their optional late AAAA result for the cache.
      lookup.cancel()
      if (error is UnknownHostException) throw error
      throw UnknownHostException("加密 DNS 查询失败").apply { initCause(error) }
    }
  }

  private fun isLiteral(host: String) = ':' in host || host.all { it in '0'..'9' || it == '.' }
  private fun canonicalName(host: String) = host.lowercase(Locale.US).removeSuffix(".")
}

private fun preferIpv4(addresses: List<InetAddress>): List<InetAddress> =
  if (addresses.size < 2 || addresses.first() is java.net.Inet4Address) addresses
  else addresses.sortedBy { if (it is java.net.Inet4Address) 0 else 1 }

internal class HttpsLookupFailure(cause: IOException) : UnknownHostException(
  if (cause is DohMessage.NameNotFound) cause.message else "HTTPS 记录查询失败"
) {
  init { initCause(cause) }
}

// A reconnect must stop OkHttp retries without losing the failed query's type.
internal class HandshakeDnsFailure(val failure: UnknownHostException) : ProtocolException("加密 DNS 查询失败") {
  init { initCause(failure) }
}

internal fun Throwable?.dnsFailure(): UnknownHostException? = when (this) {
  is UnknownHostException -> this
  is HandshakeDnsFailure -> failure
  else -> null
}
