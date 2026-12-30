package com.wz.reader

import java.io.IOException
import java.net.InetAddress
import java.net.ProtocolException
import java.net.Socket
import java.net.UnknownHostException
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import javax.net.ssl.HostnameVerifier
import okhttp3.Call
import okhttp3.Interceptor
import okhttp3.Protocol
import okhttp3.Response

// Never interpret certificate, protocol or HTTP failures as an address failure.
internal fun IOException.isTransportDisconnect(): Boolean =
  this is java.net.SocketException || this is java.net.SocketTimeoutException || this is java.io.EOFException ||
    (this is javax.net.ssl.SSLHandshakeException && (cause is java.io.EOFException || cause is java.net.SocketException))

// OkHttp 4 runs DNS, address retries and TLS synchronously inside proceed(). Neither
// Dns nor SSLSocketFactory receives a Call. Bind them to the enclosing application
// interceptor, and keep a selection only until this exchange receives its response.
internal object DohCallScope : Interceptor {
  // OkHttp 4.12 coalesces HTTP/2 origins only for its singleton default verifier.
  // Delegate the same checks, giving each hostname its own TLS and ECH decision.
  fun originVerifier(delegate: HostnameVerifier) = HostnameVerifier { host, session ->
    delegate.verify(host, session)
  }

  private class Scope(val call: Call, val route: RouteConnections) {
    var port = call.request().url.port
    var selected: DohResolver.Resolution? = null
  }

  private val current = ThreadLocal<Scope>()

  override fun intercept(chain: Interceptor.Chain): Response {
    val call = chain.call()
    val owner = RouteConnections.ownerOf(call)
    if (!owner.isCurrent()) {
      call.cancel()
      throw IOException("网络线路已切换")
    }
    val previous = current.get()
    val scope = Scope(call, owner)
    current.set(scope)
    try {
      // RN can leave each TCP attempt unbounded. Keep shorter client timeouts and
      // the outer call deadline, and let OkHttp try the next address on timeout.
      val timeout = chain.connectTimeoutMillis()
      val bounded = if (NetworkProxyRuntime.currentEchTransport() != null &&
        (timeout == 0 || timeout > DOH_CONNECT_TIMEOUT_MS)
      ) chain.withConnectTimeout(DOH_CONNECT_TIMEOUT_MS, TimeUnit.MILLISECONDS) else chain
      return bounded.proceed(chain.request())
    } catch (failure: IOException) {
      if (owner.isCurrent() && !call.isCanceled() && failure.isTransportDisconnect()) {
        scope.selected?.let { it.dns.discardFailedAddresses(it.addresses) }
      }
      throw failure
    } finally {
      if (previous == null) current.remove() else current.set(previous)
    }
  }

  private val lookups = ConcurrentHashMap<Call, DohQueries.Lookup>()

  fun cancel(call: Call) {
    lookups[call]?.cancel()
  }

  private fun Scope.resolve(
    dns: DohResolver, host: String, port: Int, allowConfigTimeout: Boolean = false
  ): DohResolver.Resolution {
    selected?.takeIf { it.matches(host, port) }?.let {
      if (it.dns !== dns) throw UnknownHostException("加密 DNS 线路已切换")
      return it
    }
    val lookup = dns.newLookup()
    lookups[call] = lookup
    try {
      if (call.isCanceled()) throw UnknownHostException("请求已取消")
      return dns.resolve(host, port, lookup, allowConfigTimeout = allowConfigTimeout).also { selected = it }
    } finally {
      lookups.remove(call, lookup)
    }
  }

  // Pin the selection across OkHttp's DNS and TLS callbacks, even for zero-TTL answers.
  fun select(owner: RouteConnections, url: okhttp3.HttpUrl): DohResolver.Resolution? {
    val scope = current.get() ?: throw IOException("请求缺少网络线路")
    checkRoute(owner)
    scope.port = url.port
    scope.selected = null
    val dns = owner.dns ?: return null
    return scope.resolve(dns, url.host, url.port, allowConfigTimeout = owner !is RouteConnections.Probe)
  }

  // The gateway owns this hop through final headers. A short response can
  // finish before the second address family, even on a healthy network.
  fun gatewayHop(
    owner: RouteConnections, url: okhttp3.HttpUrl, deadline: Long,
    send: (DohResolver.Resolution?) -> Response
  ): Response {
    val scope = current.get() ?: throw IOException("请求缺少网络线路")
    checkRoute(owner)
    scope.port = url.port
    scope.selected = null
    val dns = owner.dns ?: return send(null)
    val lookup = dns.gatewayLookup(deadline)
    lookups[scope.call] = lookup
    var answer: DohResolver.Resolution? = null
    var receivedHeaders = false
    try {
      checkRoute(owner)
      answer = dns.resolve(url.host, url.port, lookup, allowConfigTimeout = owner !is RouteConnections.Probe)
      return send(answer).also { receivedHeaders = true }
    } finally {
      lookups.remove(scope.call, lookup)
      val pending = answer?.pending
      if (pending != null && !pending.isDone) {
        if (receivedHeaders && owner !is RouteConnections.Probe && owner.isCurrent() && !scope.call.isCanceled()) {
          lookup.finishForCache()
        } else lookup.cancel()
        pending.complete(DohResolver.Supplement.Unavailable)
      }
    }
  }

  fun lookup(dns: DohResolver, host: String): List<InetAddress> {
    val scope = current.get() ?: return dns.resolve(host).addresses
    return scope.resolve(dns, host, scope.port).addresses
  }

  // OkHttp has no RouteSelector yet. A retryable IOException here restarts selection forever.
  fun checkProxy(host: String?, port: Int) {
    val scope = current.get() ?: return
    scope.route.checkSend(host.orEmpty())
    // A redirect can change just the port before the next Dns.lookup(host).
    scope.port = if (port == -1) 443 else port
  }

  fun checkRoute(route: RouteConnections) {
    val scope = current.get() ?: return
    if (scope.route !== route || scope.call.isCanceled()) throw UnknownHostException("网络线路已切换或请求已取消")
  }

  fun handshakeConfig(dns: DohResolver?, host: String, port: Int, peer: InetAddress?): ByteArray? {
    val scope = current.get() ?: return dns?.echConfig(host, port = port)
    if (dns == null) {
      if (scope.selected?.matches(host, port) == true) throw ProtocolException("加密 DNS 线路已切换")
      return null
    }
    // A pooled HTTP/2 shutdown can reconnect without DNS. A changed address permits
    // retry with the selected peers. A failed lookup must not trigger a second choice.
    val selected = try {
      scope.resolve(dns, host, port)
    } catch (e: UnknownHostException) {
      throw HandshakeDnsFailure(e)
    }
    if (peer !in selected.addresses) throw IOException("站点地址已变更")
    return selected.currentEch()
  }

  fun hasAlternativeForFirstPeer(peer: InetAddress?): Boolean {
    val addresses = current.get()?.selected?.addresses ?: return false
    return addresses.size > 1 && addresses.first() == peer
  }

  fun recordTlsSocket(socket: Socket) {
    val selected = current.get()?.selected ?: return
    selected.dns.peers.recordSocket(socket, selected.service ?: return)
  }

  // After DNS the pool can contain a concurrent connection for the same hostname.
  // Reuse never reaches the TLS factory, so verify this exchange before writing.
  val beforeSend = Interceptor { chain ->
    val scope = current.get()
    scope?.route?.checkSend(chain.request().url.host)
    val selected = scope?.selected
    val url = chain.request().url
    if (scope != null && url.isHttps && !isLocalDevHost(url.host)) {
      val connection = requireNotNull(chain.connection())
      val peer = connection.route().socketAddress.address
      if (selected != null && peer !in selected.addresses) {
        throw ProtocolException("连接地址与加密 DNS 结果不符")
      }
      val dns = selected?.dns ?: NetworkProxyRuntime.currentEchTransport()?.dns
      dns?.peers?.check(connection, selected?.service)
      if (selected != null && peer != selected.addresses.first()) selected.dns.preferVerifiedAddress(peer)
    }
    try {
      chain.proceed(chain.request()).also { scope?.selected = null }
    } catch (failure: IOException) {
      if (failure is java.net.SocketTimeoutException && chain.connection()?.protocol() == Protocol.HTTP_2) {
        // A stream timeout after acquisition need not affect other streams. OkHttp
        // cancels that stream and checks connection health with a degraded ping.
        scope?.selected = null
      } else if (scope != null && !scope.call.isCanceled() && scope.route.isCurrent() && failure.isTransportDisconnect()) {
        val dns = selected?.dns ?: NetworkProxyRuntime.currentEchTransport()?.dns
        chain.connection()?.let { dns?.peers?.drain(it) }
      }
      throw failure
    }
  }
}
