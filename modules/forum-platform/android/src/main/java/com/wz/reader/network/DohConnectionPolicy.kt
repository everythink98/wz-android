package com.wz.reader

import java.net.ProtocolException
import java.net.Socket
import java.util.WeakHashMap
import okhttp3.Connection
import okhttp3.internal.connection.RealConnection

internal class DohService(val origin: String, val owner: String, val ech: ByteArray?) {
  fun matches(other: DohService) = origin == other.origin && owner == other.owner && ech.contentEquals(other.ech)
}

// A route has one resolver but separate OkHttp pools. DNS can refresh between selection,
// TLS, acquisition and the first network interceptor. Keep a decision live only as long
// as its lookup or a connection needs it. TTL expiry alone does not force a handshake.
internal class DohConnectionPolicy {
  private class Resolution(val origin: String) {
    var newer: DohService? = null
  }

  private val resolving = mutableListOf<Resolution>()
  private val active = WeakHashMap<DohService, Unit>()
  private val connections = WeakHashMap<Connection, DohService>()
  private val sockets = WeakHashMap<Socket, DohService>()

  fun resolve(origin: String, query: () -> DohService): DohService {
    val current = Resolution(origin)
    synchronized(this) { resolving.add(current) }
    try {
      val service = query()
      val retired = synchronized(this) {
        // An older alias chain may finish after a newer answer for the original name.
        // Hold that answer only for the duration of the overlapping lookups.
        current.newer?.let {
          requireCurrent(it, service)
          return it
        }
        for (earlier in resolving) {
          if (earlier === current) break
          if (earlier.origin == origin) earlier.newer = service
        }
        active.keys.removeAll { it.origin == origin && !it.matches(service) }
        active[service] = Unit
        connections.entries.mapNotNull { (connection, choice) ->
          connection.takeIf { choice.origin == origin && choice !in active }
        }
      }
      retired.forEach(::drain)
      return service
    } finally {
      synchronized(this) { resolving.remove(current) }
    }
  }

  @Synchronized
  fun requireCurrent(service: DohService, other: DohService? = null) {
    if (service !in active || other?.matches(service) == false) {
      throw ProtocolException("本次解析要求的 ECH 配置已更新")
    }
  }

  @Synchronized
  fun recordSocket(socket: Socket, service: DohService) {
    sockets[socket] = service
  }

  fun check(connection: Connection, selected: DohService?) {
    val usable = synchronized(this) {
      // OkHttp publishes a multiplexed socket before connectionAcquired and before
      // either borrower reaches this interceptor. Use the choice made at TLS creation.
      val established = sockets[connection.socket()] ?: connections[connection]
      val choice = established ?: selected ?: return
      if (choice !in active || established == null && choice.ech != null) false else {
        // A stale borrower must not retire a fresh connection.
        if (selected != null) requireCurrent(selected, established)
        connections[connection] = choice
        true
      }
    }
    if (!usable) {
      drain(connection)
      throw ProtocolException("连接未使用本次解析要求的 ECH 配置")
    }
  }

  // OkHttp 4.12 exposes no per-connection drain on Connection. Use its own monotonic
  // flag and monitor. Closing the socket here would abort unrelated HTTP/2 streams.
  private fun drain(connection: Connection) {
    if (connection is RealConnection) synchronized(connection) { connection.noNewExchanges = true }
  }
}
