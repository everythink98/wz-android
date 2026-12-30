package com.wz.reader

import android.content.Context
import java.io.IOException
import java.net.Socket
import java.util.concurrent.ExecutorService
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSocket
import org.conscrypt.Conscrypt

// Each request resolves its own gateway plan. The lease guards the entire browser connection.
internal class GatewayExchangePolicy(private val routeActive: () -> Boolean) {
  val isRouteActive get() = routeActive()
}

/** Authenticate the local browser first. Only a real request may open a site connection. */
internal class WebViewTlsGateway(
  private val identity: GatewayCertificateIdentity,
  challengeHost: String = "challenges.cloudflare.com"
) : DohWebGateway(challengeHost) {
  companion object {
    fun forRoute(context: Context, profile: NetworkRoute): DohWebGateway? {
      if (profile !is EncryptedDnsProfile) return null
      return WebViewTlsGateway(GatewayCertificateIdentity.load(context))
    }
  }

  private val platform by lazy {
    SSLContext.getInstance("TLS").apply {
      init(null, arrayOf(WebViewCertificateTrust.platformTrustManager()), null)
    }.socketFactory
  }
  @Volatile private var certificates: WebViewCertificateTrust.Lease? = null

  override fun activate(route: EchTransport) {
    certificates = WebViewCertificateTrust.open(identity) { NetworkProxyRuntime.currentEchTransport() === route }
  }

  override fun close() { certificates?.close() }

  override fun serve(
    target: ProxyTarget, client: Socket, pool: ExecutorService, idleTimeoutMs: Int,
    accept: () -> Unit, connect: () -> GatewayHandshake
  ) {
    val name = target.host
    if (target.port != 443) throw IOException("Gateway target mismatch")
    val lease = certificates ?: throw IOException("Gateway is not active")
    val owner = NetworkProxyRuntime.routeConnections
    val route = owner.ech?.takeIf { lease.isCurrent && owner.isCurrent() }
      ?: throw IOException("Obsolete gateway route")
    val timing = WebPageTiming.connection(name, client)
    val policy = GatewayExchangePolicy(lease::isCurrent)
    val calls = browserClient(route.dns, current = lease::isCurrent)
    accept()
    lease.accept(client, name, 20_000) { local ->
      local.sslParameters = local.sslParameters.apply { applicationProtocols = arrayOf("h2", "http/1.1") }
    }.use { browser ->
      if (!policy.isRouteActive || !owner.isCurrent()) throw IOException("Gateway retired")
      // Only a completed local mutual TLS handshake establishes browser readiness.
      owner.browserConnected(name)
      val h2 = browser.applicationProtocol == "h2"
      forumSites.identify(name)?.let { source ->
        ReadNetworkDiagnostics.record(mapOf(
          "operation" to "request", "phase" to "webview-route", "source" to source,
          "webRoute" to if (h2) "gateway-h2" else "gateway-h1", "outcome" to "success"
        ))
      }
      browser.soTimeout = idleTimeoutMs
      if (h2) {
        GatewayHttp2.serve(name, browser, calls, policy, timing)
      } else {
        serveGatewayHttp1(name, browser, calls, pool, idleTimeoutMs, policy, timing) {
          openWebSocket(target, route, connect(), policy, idleTimeoutMs)
        }
      }
    }
  }

  // A verified HTTP/1.1 Upgrade hands the duplex stream to the browser. It
  // cannot be represented by a single HTTP exchange.
  private fun openWebSocket(
    target: ProxyTarget, route: EchTransport, connection: GatewayHandshake,
    policy: GatewayExchangePolicy, idleTimeoutMs: Int
  ): Socket {
    val name = target.host
    val first = connection.first.resolution
    if (!first.matches(name, target.port) || first.dns !== route.dns) throw IOException("Gateway target mismatch")
    val ech = first.currentEch()
    return connection.negotiate { peer, timeout ->
      if (!policy.isRouteActive || peer.resolution.service !== first.service) throw IOException("Gateway retired")
      first.currentEch()
      val socket = if (ech == null) platform.createSocket(peer.socket, name, target.port, true) as SSLSocket
        else route.open(peer.socket, name, target.port, true, ech)
      try {
        socket.soTimeout = timeout
        socket.sslParameters = socket.sslParameters.apply {
          endpointIdentificationAlgorithm = "HTTPS"
          if (ech == null) applicationProtocols = arrayOf("http/1.1")
        }
        if (ech != null) Conscrypt.setApplicationProtocols(socket, arrayOf("http/1.1"))
        socket.startHandshake()
        val selected = if (ech == null) socket.applicationProtocol else Conscrypt.getApplicationProtocol(socket)
        if (!policy.isRouteActive || !selected.isNullOrEmpty() && selected != "http/1.1") throw IOException("Invalid upgrade")
        first.currentEch()
        first.dns.preferVerifiedAddress(peer.resolution.addresses.single())
        recordEchHandshake(name, ech != null)
        socket.soTimeout = idleTimeoutMs
        socket
      } catch (failure: Throwable) {
        socket.closeQuietly()
        throw failure
      }
    }
  }
}
