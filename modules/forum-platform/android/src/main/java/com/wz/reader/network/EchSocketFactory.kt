package com.wz.reader

import androidx.annotation.Keep
import java.io.IOException
import java.net.InetAddress
import java.net.Socket
import java.security.cert.X509Certificate
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLEngine
import javax.net.ssl.SSLException
import javax.net.ssl.SSLSocket
import javax.net.ssl.SSLSocketFactory
import javax.net.ssl.X509ExtendedTrustManager
import javax.net.ssl.X509TrustManager
import org.conscrypt.Conscrypt
import org.conscrypt.ConscryptNetworkSecurityPolicy
import org.conscrypt.DomainEncryptionMode
import org.conscrypt.NetworkSecurityPolicy

// Conscrypt discovers this policy by name. Preserve every platform certificate check, including
// the socket/engine context used for hostname-specific Android network security configuration.
internal class EchTrustManager(private val platform: X509ExtendedTrustManager) : X509ExtendedTrustManager() {
  private val policy = object : ConscryptNetworkSecurityPolicy() {
    override fun getDomainEncryptionMode(hostname: String?) = DomainEncryptionMode.REQUIRED
  }

  @Keep
  fun getNetworkSecurityPolicy(): NetworkSecurityPolicy = policy

  override fun getAcceptedIssuers(): Array<X509Certificate> = platform.acceptedIssuers
  override fun checkServerTrusted(chain: Array<X509Certificate>, auth: String) = platform.checkServerTrusted(chain, auth)
  override fun checkClientTrusted(chain: Array<X509Certificate>, auth: String) = platform.checkClientTrusted(chain, auth)
  override fun checkServerTrusted(chain: Array<X509Certificate>, auth: String, socket: Socket) =
    platform.checkServerTrusted(chain, auth, socket)
  override fun checkClientTrusted(chain: Array<X509Certificate>, auth: String, socket: Socket) =
    platform.checkClientTrusted(chain, auth, socket)
  override fun checkServerTrusted(chain: Array<X509Certificate>, auth: String, engine: SSLEngine) =
    platform.checkServerTrusted(chain, auth, engine)
  override fun checkClientTrusted(chain: Array<X509Certificate>, auth: String, engine: SSLEngine) =
    platform.checkClientTrusted(chain, auth, engine)
}

internal class EchTransport(val dns: DohResolver, trust: X509TrustManager) {
  private val factory: SSLSocketFactory

  init {
    val manager = trust as? X509ExtendedTrustManager ?: throw IOException("当前系统无法校验证书")
    val context = SSLContext.getInstance("TLS", Conscrypt.newProvider())
    context.init(null, arrayOf(EchTrustManager(manager)), null)
    // Check the provider's policy wiring without opening a connection. In particular, a stripped
    // policy method must fail activation rather than send ordinary SNI for a configured domain.
    val probe = context.createSSLEngine("ech.invalid", 443)
    probe.useClientMode = true
    try {
      probe.beginHandshake()
      throw IOException("当前 TLS 实现未强制启用 ECH")
    } catch (_: SSLException) {
      // REQUIRED rejects a handshake with no ECHConfigList before writing a ClientHello.
    } finally {
      probe.closeOutbound()
    }
    factory = context.socketFactory
  }

  fun open(socket: Socket, host: String, port: Int, close: Boolean, config: ByteArray): SSLSocket {
    val tls = factory.createSocket(socket, host, port, close) as SSLSocket
    try {
      Conscrypt.setEchConfigList(tls, config)
      return tls
    } catch (error: RuntimeException) {
      tls.close()
      throw IOException("无法应用 ECH 配置", error)
    }
  }
}

// OkHttp creates the layered TLS socket after choosing a route. Media clients can outlive a
// settings change, so use the current transport instead of capturing one at client creation.
internal class EchSocketFactory(
  private val platform: SSLSocketFactory,
  private val onHandshake: (String, Boolean) -> Unit = { _, _ -> },
  private val requireEch: Boolean = false,
  private val mediaHealth: MediaConnectionHealth? = null,
  private val transport: () -> EchTransport?
) : SSLSocketFactory() {
  override fun createSocket(socket: Socket, host: String, port: Int, autoClose: Boolean): Socket {
    mediaHealth?.track(socket)
    val route = if (isLocalDevHost(host)) null else transport()
    val config = DohCallScope.handshakeConfig(route?.dns, host, port, socket.inetAddress)
    val encrypted = config?.let { requireNotNull(route).open(socket, host, port, autoClose, it) }
    if (encrypted == null && requireEch) throw IOException("站点 ECH 配置已失效")
    val tls = encrypted ?: platform.createSocket(socket, host, port, autoClose) as SSLSocket
    if (route != null) {
      // OkHttp applies the request read timeout to the socket before TLS, then
      // resets it for HTTP/1 or switches to per-stream timeouts for HTTP/2.
      // Leave the final peer and any stricter caller deadline untouched.
      if (DohCallScope.hasAlternativeForFirstPeer(socket.inetAddress) &&
        (tls.soTimeout == 0 || tls.soTimeout > DOH_CONNECT_TIMEOUT_MS)
      ) tls.soTimeout = DOH_CONNECT_TIMEOUT_MS
      DohCallScope.recordTlsSocket(tls)
      val required = encrypted != null
      tls.addHandshakeCompletedListener { onHandshake(host, required) }
    }
    mediaHealth?.recordTlsSocket(tls, socket)
    return tls
  }

  override fun getDefaultCipherSuites(): Array<String> = platform.defaultCipherSuites
  override fun getSupportedCipherSuites(): Array<String> = platform.supportedCipherSuites
  override fun createSocket(): Socket = platform.createSocket()
  override fun createSocket(host: String, port: Int): Socket = platform.createSocket(host, port)
  override fun createSocket(ip: InetAddress, port: Int): Socket = platform.createSocket(ip, port)
  override fun createSocket(host: String, port: Int, local: InetAddress, localPort: Int): Socket =
    platform.createSocket(host, port, local, localPort)
  override fun createSocket(ip: InetAddress, port: Int, local: InetAddress, localPort: Int): Socket =
    platform.createSocket(ip, port, local, localPort)
}
