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
internal sealed class RouteConnections(val proxy: Proxy? = null, val ech: EchTransport? = null) {
  class Blocked : RouteConnections(blockedProxy)
  class NoAppOverride : RouteConnections()
  class LocalRelay(port: Int, ech: EchTransport?) : RouteConnections(loopbackProxy(port), ech)

  val port get() = (proxy?.address() as? InetSocketAddress)?.port

  companion object {
    // A call can wait in the dispatcher or a caller-supplied interceptor across a
    // route switch. A redirect may choose a proxy after the first connection has been released.
    private val owners = WeakHashMap<Call, RouteConnections>()

    fun ownerOf(call: Call) = synchronized(owners) {
      owners[call] ?: NetworkProxyRuntime.routeConnections
    }
  }

  private val resources = WeakHashMap<Closeable, Unit>()

  fun isCurrent() = NetworkProxyRuntime.routeConnections === this

  // callStart precedes dispatcher registration for both execute() and enqueue().
  fun register(call: Call) {
    synchronized(owners) { owners[call] = this }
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

  // A warm connection skips both proxy selection and DNS, including after redirects.
  // Fresco retries a cancelled request as long as the image is mounted.
  fun checkSend(host: String) {
    if (!isCurrent()) throw ProtocolException("网络线路已切换")
    if (this is Blocked && !isLocalDevHost(host)) throw ProtocolException("当前线路已阻断网络请求")
  }

  fun retire() {
    val previous = synchronized(resources) { resources.keys.toList().also { resources.clear() } }
    val pending = synchronized(owners) {
      owners.entries.mapNotNull { (call, owner) -> if (owner === this) call else null }
    }
    previous.forEach(Closeable::closeQuietly)
    pending.forEach(Call::cancel)
  }
}
