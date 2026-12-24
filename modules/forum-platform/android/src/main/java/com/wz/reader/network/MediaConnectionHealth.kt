package com.wz.reader

import java.io.IOException
import java.net.Socket
import java.util.WeakHashMap
import java.util.concurrent.TimeUnit
import okhttp3.Connection
import okhttp3.Protocol
import okio.AsyncTimeout

/** Owns connection health, independently of image mounts and individual Call cancellation. */
internal class MediaConnectionHealth {
  private val rawSockets = WeakHashMap<Socket, Socket>()

  // Record the original connection before TLS can finish and OkHttp can publish it to the pool.
  fun track(raw: Socket) {
    val owner = NetworkProxyRuntime.routeConnections
    DohCallScope.checkRoute(owner)
    if (!owner.track(raw)) throw IOException("网络线路已切换")
  }

  fun recordTlsSocket(tls: Socket, raw: Socket) {
    synchronized(rawSockets) { rawSockets[tls] = raw }
  }

  fun rawSocket(connection: Connection): Socket {
    val socket = connection.socket()
    return synchronized(rawSockets) { rawSockets[socket] } ?: socket
  }

  fun startHeaders(connection: Connection, onClosed: () -> Unit): AsyncTimeout? {
    val protocol = connection.protocol()
    if (protocol != Protocol.HTTP_2 && protocol != Protocol.H2_PRIOR_KNOWLEDGE) return null
    val raw = rawSocket(connection)
    return object : AsyncTimeout() {
      override fun timedOut() {
        // Do not call Call.cancel(), HTTP/2 GOAWAY or SSLSocket.close(): each can wait for the
        // blocked writer. Closing the original TCP socket wakes that writer and OkHttp's reader.
        val closed = synchronized(raw) {
          if (raw.isClosed) false else {
            raw.closeQuietly()
            true
          }
        }
        if (closed) onClosed()
      }
    }.apply {
      timeout(4, TimeUnit.SECONDS)
      enter()
    }
  }
}
