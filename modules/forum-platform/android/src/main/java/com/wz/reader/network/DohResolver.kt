package com.wz.reader

import android.os.SystemClock
import java.io.IOException
import java.io.InterruptedIOException
import java.net.InetAddress
import java.net.ProtocolException
import java.net.Proxy
import java.net.UnknownHostException
import java.util.Locale
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import okhttp3.HttpUrl
import okhttp3.OkHttpClient

internal const val DOH_CONNECT_TIMEOUT_MS = 4_000

// RFC 9460 §9.1. Only the HTTPS question gets the service prefix, never A/AAAA or SNI.
internal fun httpsRecordName(host: String, port: Int) = if (port == 443) host else "_${port}._https.$host"

internal data class EncryptedDnsProfile(val endpoint: HttpUrl) : NetworkRoute {
  init {
    require(endpoint.isHttps && endpoint.username.isEmpty() && endpoint.password.isEmpty() &&
      endpoint.query == null && endpoint.fragment == null) { "DoH 服务地址无效" }
  }
}

// One instance per active route. Only the resolver's own origin uses platform DNS.
internal class DohResolver(
  profile: EncryptedDnsProfile,
  client: OkHttpClient = OkHttpClient.Builder()
    .proxy(Proxy.NO_PROXY)
    .followRedirects(false)
    .callTimeout(6, TimeUnit.SECONDS)
    .build(),
  network: () -> Long? = { null },
  now: () -> Long = SystemClock::elapsedRealtimeNanos
) {
  private val queries = DohQueries(profile, client, network, now)
  internal val peers = DohConnectionPolicy()

  fun close() = queries.close()

  // Only HTTPS CONNECT follows HTTPS aliases. Plain HTTP still uses the original host.
  fun addresses(
    host: String,
    port: Int = 80,
    https: Boolean = port == 443,
    checkClient: (() -> Unit)? = null
  ): Sequence<InetAddress> = sequence {
    val name = canonicalName(host)
    val lookup = queries.Lookup(checkClient)
    val service = if (https) lookup.https(name, port) else null
    yieldAll(lookup.addresses(name, service, parallel = false))
  }

  private fun DohQueries.Lookup.addresses(
    name: String,
    service: DohService?,
    parallel: Boolean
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
    var timeout: InterruptedIOException? = null
    var found = false
    var rejected = false
    for (type in DohMessage.addressTypes) {
      val answer = try {
        if (answers != null) await(answers.getValue(type), optional = found)
        else await(resolve(target, type))
      } catch (_: TimeoutException) {
        // Only the optional IPv6 wait can expire. Leave shared work running for
        // other callers and subsequent lookups, including any CNAME chain.
        queries.ensureActive()
        break
      } catch (e: InterruptedIOException) {
        // A timeout for one family says nothing about addresses from the other.
        // Never suppress cancellation, a bad response or an HTTPS/ECH query failure.
        if (!e.isNetworkTimeout() || Thread.currentThread().isInterrupted) throw e
        timeout = e
        continue
      }
      for (address in answer.addresses.distinct()) {
        val literal = address.hostAddress ?: continue
        if (runCatching { normalizePublicTargetHost(literal) }.isFailure) {
          rejected = true
          continue
        }
        found = true
        yield(address)
      }
    }
    if (!found && timeout != null) throw timeout
    if (!found && rejected) throw IOException("加密 DNS 返回了非公网地址")
    // RFC 9460 §3: only a valid empty, non-ECH result may use the origin on this same resolver.
    // Keep its prefetch until the alias actually returns addresses.
    if (alias && service?.ech == null) {
      if (found) speculative?.cancel() else yieldAll(addresses(name, null, parallel))
    }
  }

  private fun DohQueries.Lookup.https(host: String, port: Int, prefetch: Boolean = false): DohService? {
    if (isLiteral(host)) {
      queries.ensureActive()
      return null
    }
    val name = canonicalName(host)
    val key = httpsRecordName(name, port)
    return peers.resolve(key) {
      if (prefetch) prefetchIfCold(name, key, port)
      val record = await(resolve(key, DohMessage.HTTPS, port))
      if (record.owner != key &&
        (isLiteral(record.owner) || runCatching { normalizePublicTargetHost(record.owner) }.isFailure)) {
        throw IOException("无效的 HTTPS 别名")
      }
      DohService(key, if (record.owner == key) name else record.owner, record.ech)
    }
  }

  fun newLookup() = queries.Lookup()

  fun echConfig(host: String, lookup: DohQueries.Lookup = newLookup(), port: Int = 443): ByteArray? =
    lookup.https(host, port)?.ech

  // Addresses and HTTPS policy come from one lookup, even when the answer has zero TTL.
  class Resolution(val dns: DohResolver, val service: DohService?, val addresses: List<InetAddress>) {
    fun matches(host: String, port: Int) = service?.origin == httpsRecordName(dns.canonicalName(host), port)

    fun currentEch(): ByteArray? {
      dns.queries.ensureActive()
      if (service != null) dns.peers.requireCurrent(service)
      return service?.ech
    }
  }

  fun resolve(host: String, port: Int = 443, lookup: DohQueries.Lookup = newLookup()): Resolution {
    val name = canonicalName(host)
    try {
      queries.ensureActive()
      val service = try {
        lookup.https(name, port, prefetch = true)
      } catch (error: IOException) {
        throw HttpsLookupFailure(error)
      }
      val addresses = lookup.addresses(name, service, parallel = true).toList()
      if (addresses.isEmpty()) throw UnknownHostException("加密 DNS 未返回公网地址")
      return Resolution(this, service, addresses)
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

internal class HttpsLookupFailure(cause: IOException) : UnknownHostException("HTTPS 记录查询失败") {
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
