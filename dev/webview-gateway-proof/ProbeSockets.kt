package com.wz.reader

import com.yuetan.net.Transport
import java.io.InputStream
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

  fun connect(socket: Socket, endpoint: InetSocketAddress, timeout: Int) {
    require(endpoint.port == 443 && endpoint.address?.address.contentEquals(answer))
    socket.connect(InetSocketAddress(InetAddress.getByAddress(loopback), PORT), timeout)
  }

  fun request(
    host: String, port: Int, addresses: List<ByteArray>, echConfig: ByteArray?, scope: String,
    capabilities: Int, method: String, path: String, headers: Array<String>, body: InputStream?,
    length: Long, timeoutMs: Int, fresh: Boolean
  ): Transport.Request {
    require(host in origins && port == 443 && addresses.singleOrNull().contentEquals(answer))
    return Transport.Request(
      host, PORT, listOf(loopback), echConfig, scope, capabilities, method, path, headers, body, length, timeoutMs, fresh
    )
  }
}
