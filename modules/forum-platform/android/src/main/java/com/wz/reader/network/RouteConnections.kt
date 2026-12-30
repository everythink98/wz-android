package com.wz.reader

import java.io.Closeable
import java.net.InetSocketAddress
import java.net.ProtocolException
import java.net.Proxy
import java.util.WeakHashMap
import okhttp3.Call

private fun loopbackProxy(port: Int) = Proxy(Proxy.Type.HTTP, InetSocketAddress("127.0.0.1", port))
private val blockedProxy = loopbackProxy(9)

// One owner per published route, even when the settings are identical. A Call can
// leave its dispatcher while a stream or an independent WebView client is still live.
internal sealed class RouteConnections(
  val proxy: Proxy? = null,
  val ech: EchTransport? = null,
  val dns: DohResolver? = ech?.dns
) {
  class Blocked : RouteConnections(blockedProxy)
  class NoAppOverride : RouteConnections()
  class LocalRelay(port: Int, ech: EchTransport?, upstream: NetworkProxyProfile? = null) :
    RouteConnections(loopbackProxy(port), ech) {
    init { require(upstream == null || ech == null) }
    val nativeProxy = upstream?.let(GatewayProxy::from)
  }
  // A candidate has its own resolver and pool. It is never published as the active route.
  class Probe(dns: DohResolver?, val active: () -> Boolean) : RouteConnections(dns = dns)

  // A fresh system comparison owns its pool, but must use the same proxy and DNS policy.
  val usesSystemRoute get() = this is NoAppOverride || (this is Probe && dns == null)

  val port get() = (proxy?.address() as? InetSocketAddress)?.port

  companion object {
    // A call can wait in the dispatcher or a caller-supplied interceptor across a
    // route switch. A redirect may choose a proxy after the first connection has been released.
    private class Registration(val route: RouteConnections, val started: Long)
    private val owners = WeakHashMap<Call, Registration>()

    fun ownerOf(call: Call) = synchronized(owners) {
      owners[call]?.route ?: NetworkProxyRuntime.routeConnections
    }

    // Preparation and dispatcher waits already spent part of the call budget.
    // Redirects share the same absolute deadline, unlike the read idle timeout.
    fun deadline(call: Call, idleMillis: Int): Long {
      val now = System.nanoTime()
      val timeout = call.timeout()
      var remaining = java.util.concurrent.TimeUnit.MILLISECONDS.toNanos(idleMillis.toLong())
      if (timeout.timeoutNanos() > 0) {
        val start = synchronized(owners) { owners[call]?.started } ?: now
        remaining = minOf(remaining, timeout.timeoutNanos() - (now - start))
      }
      if (timeout.hasDeadline()) remaining = minOf(remaining, timeout.deadlineNanoTime() - now)
      return now + remaining
    }
  }

  private val resources = WeakHashMap<Closeable, Unit>()

  // Browser client-certificate decisions are per origin. Remember only declared
  // sites and only for the lifetime of this route, not across proxy changes.
  private val browserOrigins = mutableSetOf<String>()

  fun browserConnected(host: String) {
    val origin = "https://$host"
    if (forumSites.allowsDocument(setOf(origin))) synchronized(browserOrigins) { browserOrigins.add(origin) }
  }

  fun browserConnectedTo(host: String) = synchronized(browserOrigins) { "https://$host" in browserOrigins }

  fun isCurrent() = if (this is Probe) active() else NetworkProxyRuntime.routeConnections === this

  // callStart precedes dispatcher registration for both execute() and enqueue().
  fun register(call: Call) {
    synchronized(owners) { owners[call] = Registration(this, System.nanoTime()) }
    if (!isCurrent()) call.cancel()
  }

  fun unregister(call: Call) {
    synchronized(owners) { owners.remove(call) }
  }

  // Publication invalidates the old owner before it can register a borrowed socket.
  fun track(resource: Closeable): Boolean = synchronized(resources) {
    if (!isCurrent()) return false
    resources[resource] = Unit
    true
  }

  fun webViews() = synchronized(resources) { resources.keys.filterIsInstance<WebViewTransport>() }

  // A warm connection skips both proxy selection and DNS, including after redirects.
  // Fresco retries a cancelled request as long as the image is mounted.
  fun checkSend(host: String) {
    if (!isCurrent()) throw ProtocolException("网络线路已切换")
    if (this is Blocked && !isLocalDevHost(host)) throw ProtocolException("当前线路已阻断网络请求")
  }

  fun retire() {
    val previous = synchronized(resources) { resources.keys.toList().also { resources.clear() } }
    val pending = synchronized(owners) {
      owners.entries.mapNotNull { (call, owner) -> if (owner.route === this) call else null }
    }
    previous.forEach(Closeable::closeQuietly)
    pending.forEach(Call::cancel)
  }
}
