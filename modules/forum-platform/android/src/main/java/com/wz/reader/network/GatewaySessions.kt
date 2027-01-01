package com.wz.reader

import com.yuetan.net.ProxyEndpoint
import java.io.IOException
import java.net.InetSocketAddress
import java.net.Proxy
import java.net.ProxySelector
import java.util.concurrent.ScheduledExecutorService
import okhttp3.HttpUrl

/** A published route owns one set of pools. Browser and native requests share
 * the engine, but never pool connections across origins, accounts or routes. */
internal class GatewaySessions private constructor(
  generation: Long,
  lifecycle: ScheduledExecutorService,
  engine: YuetanEngine
) : GatewayTransport by TrackedGatewayTransport(generation, engine::prepare, lifecycle, engine::close) {
  constructor(
    generation: Long, owner: RouteConnections, lifecycle: ScheduledExecutorService,
    onHandshake: (String, String) -> Unit = ::recordEchHandshake
  ) : this(generation, lifecycle, YuetanEngine(owner, YuetanWebView::preferences, onHandshake))
}

// Only the published app route can create an authenticated endpoint. Proxy
// selection and connection-pool keys never contain the authentication fields.
internal class GatewayProxy private constructor(
  private val profile: NetworkProxyProfile,
  private val kind: ProxyEndpoint.Kind
) {
  val server = Proxy(
    if (kind == ProxyEndpoint.Kind.HTTP) Proxy.Type.HTTP else Proxy.Type.SOCKS,
    InetSocketAddress.createUnresolved(profile.host, profile.port)
  )

  fun endpoint(): ProxyEndpoint = profile.withFields { user, password ->
    ProxyEndpoint(kind, profile.port, user, password)
  }

  companion object {
    fun from(profile: NetworkProxyProfile): GatewayProxy? {
      val kind = when (profile.protocol) {
        "http" -> ProxyEndpoint.Kind.HTTP
        "socks5" -> ProxyEndpoint.Kind.SOCKS5
        else -> throw IllegalArgumentException("代理类型不正确")
      }
      if (!profile.withFields { user, password -> ProxyEndpoint.supports(kind, user, password) }) return null
      return GatewayProxy(profile, kind)
    }

    private inline fun <T> NetworkProxyProfile.withFields(block: (ByteArray, ByteArray) -> T): T {
      val user = username.orEmpty().toByteArray()
      val secret = password.orEmpty().toByteArray()
      return try { block(user, secret) } finally {
        user.fill(0)
        secret.fill(0)
      }
    }
  }
}

internal enum class GatewayRoute(val label: String) {
  SYSTEM("system"), APP_PROXY("app-proxy"), APP_RELAY("app-relay"), DOH("doh")
}

internal class GatewayUpstream(val route: GatewayRoute, val proxy: Proxy)

// A DoH route already has validated origin addresses. Its local WebView relay
// must never receive its own upstream request. An application proxy, in contrast,
// owns DNS for the target. Do not silently choose DIRECT after proxy failure.
internal fun GatewayPlan.upstream(url: HttpUrl, system: ProxySelector? = ProxySelector.getDefault()): GatewayUpstream {
  check(url)
  fun systemProxy(): Proxy {
    val selected = if (system == null) Proxy.NO_PROXY else
      system.select(url.toUri())?.firstOrNull() ?: throw IOException("系统代理未就绪")
    if (selected != Proxy.NO_PROXY && selected.address() !is InetSocketAddress)
      throw IOException("系统代理不可用")
    return selected
  }
  return when (owner) {
    is RouteConnections.Blocked -> throw IOException("网络线路已阻断")
    is RouteConnections.Probe, is RouteConnections.NoAppOverride ->
      if (owner.usesSystemRoute) GatewayUpstream(GatewayRoute.SYSTEM, systemProxy())
      else GatewayUpstream(GatewayRoute.DOH, Proxy.NO_PROXY)
    is RouteConnections.LocalRelay -> when {
      answer != null -> GatewayUpstream(GatewayRoute.DOH, Proxy.NO_PROXY)
      // IP SAN validation and browser tunnels stay with their existing clients.
      !browser && !literal && owner.nativeProxy != null -> {
        try { normalizePublicTargetHost(url.host) }
        catch (_: IllegalArgumentException) { throw IOException("无效的代理目标") }
        GatewayUpstream(GatewayRoute.APP_PROXY, owner.nativeProxy.server)
      }
      else -> GatewayUpstream(GatewayRoute.APP_RELAY, owner.proxy ?: throw IOException("应用代理未就绪"))
    }
  }
}

internal fun GatewayPlan.connectionScope(): String {
  val lane = when {
    owner is RouteConnections.Probe -> "probe"
    browser -> "browser"
    else -> "native"
  }
  // A timeout must not import a session created after a negative HTTPS answer.
  val scope = "$lane:$network:$epoch:" + (answer?.echStatus?.name ?: "SYSTEM")
  val selection = answer?.service ?: return scope
  if (selection.echStatus == DohEchStatus.TIMEOUT) return scope
  return "$scope:" + answer.dns.peers.poolBinding(selection)
}

internal fun GatewayPlan.handshake(actual: String): String {
  val offered = actual == "ACCEPTED" || actual == "UPDATED" || actual == "UNSUPPORTED" || actual == "FALLBACK"
  if (encrypted != offered || (!offered && actual != "PLAIN")) throw IOException("TLS 协商状态异常")
  return if (answer?.echStatus == DohEchStatus.TIMEOUT) "CONFIG_TIMEOUT" else actual
}
