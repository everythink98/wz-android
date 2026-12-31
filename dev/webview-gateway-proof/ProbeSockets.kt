package com.wz.reader

import android.content.Context
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket

// Only the controlled build maps the peer's synthetic DNS answer to loopback.
internal object ProbeSockets {
  private const val PORT = 19443
  private val answer = byteArrayOf(93, 90, 80, 2)
  private val loopback = byteArrayOf(127, 0, 0, 1)
  private val origins = setOf(
    "portal.probe.test", "files.peer.test", "sub.files.peer.test", "otherfiles.peer.test", "files.peer.test.extra.test"
  )

  // The baseline uses the same page but sends the portal through the challenge tunnel.
  fun gateway(context: Context, route: NetworkRoute): DohWebGateway? {
    if (route !is EncryptedDnsProfile) return null
    val challenge = if (route.endpoint.encodedPath == "/dns/baseline") "portal.probe.test" else "files.peer.test"
    return WebViewTlsGateway(GatewayCertificateIdentity.load(context), challenge)
  }

  fun connect(socket: Socket, endpoint: InetSocketAddress, timeout: Int) {
    require(endpoint.port == 443 && endpoint.address?.address.contentEquals(answer))
    socket.connect(InetSocketAddress(InetAddress.getByAddress(loopback), PORT), timeout)
  }

  fun port(host: String, port: Int): Int {
    require(host in origins && port == 443)
    return PORT
  }

  fun addresses(resolved: List<ByteArray>): List<ByteArray> {
    require(resolved.singleOrNull().contentEquals(answer))
    return listOf(loopback)
  }
}
