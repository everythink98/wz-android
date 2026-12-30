package com.wz.reader

import java.io.BufferedInputStream
import java.io.Closeable
import java.io.EOFException
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.IDN
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Proxy
import java.net.ProxySelector
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketException
import java.net.SocketTimeoutException
import java.net.URI
import java.nio.charset.Charset
import java.util.Locale
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CountDownLatch
import java.util.concurrent.ExecutionException
import java.util.concurrent.ExecutorCompletionService
import java.util.concurrent.ExecutorService
import java.util.concurrent.Future
import java.util.concurrent.Executors
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.SynchronousQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import java.util.concurrent.atomic.AtomicLong
import android.net.ConnectivityManager
import android.util.Log
import android.util.Base64

internal sealed interface NetworkRoute

internal data class NetworkProxyProfile(
  val protocol: String,
  val host: String,
  val port: Int,
  val username: String?,
  val password: String?
) : NetworkRoute

internal data class ProxyTarget(val host: String, val port: Int)
internal data class LocalProxyRequest(
  val method: String,
  val requestTarget: String,
  val version: String,
  val target: ProxyTarget,
  val contentLength: Long
)

private const val MAX_PROXY_CONNECTIONS = 16
// Chromium's kDefaultMaxSocketsPerProxyChain. A busy CONNECT can drop a required script
// even when the main document loaded successfully.
private const val WEBVIEW_DOH_CONNECTIONS = 32
private const val PROXY_IDLE_TIMEOUT_MS = 120_000

class NetworkProxySelector : ProxySelector() {
  @Volatile private var currentDelegate: ProxySelector? = null

  fun setDelegate(next: ProxySelector?) {
    currentDelegate = next
  }

  override fun select(uri: URI?): MutableList<Proxy> {
    val targetHost = uri?.host?.lowercase(Locale.US) ?: return mutableListOf(Proxy.NO_PROXY)
    val proxy = NetworkProxyRuntime.currentLocalProxy()
    if (isLocalDevHost(targetHost)) {
      return mutableListOf(Proxy.NO_PROXY)
    }
    if (proxy == null) {
      return currentDelegate?.select(uri)?.toMutableList() ?: mutableListOf(Proxy.NO_PROXY)
    }
    return mutableListOf(proxy)
  }

  override fun connectFailed(uri: URI?, sa: java.net.SocketAddress?, ioe: IOException?) {
    currentDelegate?.connectFailed(uri, sa, ioe)
  }
}

// The normal fast path returns immediately. Slow DNS and TCP setup must also
// notice a vanished downstream before the next query or address attempt.
internal fun <T> Future<T>.awaitRelayClient(checkClient: () -> Unit): T {
  while (true) {
    try {
      return get(100, TimeUnit.MILLISECONDS)
    } catch (_: TimeoutException) {
      checkClient()
    }
  }
}

internal class GatewayPeer(val socket: Socket, val resolution: DohResolver.Resolution)

// Only the origin handshake is allowed here. The browser has not sent HTTP yet.
internal class GatewayHandshake(
  val first: GatewayPeer,
  private val redial: (Int) -> GatewayPeer
) {
  var current = first
    private set

  fun <T> negotiate(handshake: (GatewayPeer, Int) -> T): T {
    val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(12)
    fun remaining(): Int {
      val ms = TimeUnit.NANOSECONDS.toMillis(deadline - System.nanoTime())
      if (ms <= 0) throw SocketTimeoutException("Gateway handshake timed out")
      return ms.toInt()
    }
    return try {
      handshake(first, DOH_CONNECT_TIMEOUT_MS)
    } catch (timeout: SocketTimeoutException) {
      if (Thread.currentThread().isInterrupted) throw timeout
      first.resolution.currentEch()
      current = redial(minOf(DOH_CONNECT_TIMEOUT_MS, remaining()))
      current.resolution.currentEch()
      handshake(current, remaining())
    }
  }
}

// A route can supply this handler only when it owns an app-trusted TLS identity.
// A TLS rejection or an HTTP failure always ends the connection.
internal abstract class DohWebGateway(private val challengeHost: String = "challenges.cloudflare.com") : Closeable {
  open fun activate(route: EchTransport) {}
  override fun close() {}

  fun handles(target: ProxyTarget): Boolean {
    val host = target.host.lowercase(Locale.US).removeSuffix(".")
    return host != challengeHost && !host.endsWith(".$challengeHost")
  }

  abstract fun serve(
    target: ProxyTarget, client: Socket, pool: ExecutorService, idleTimeoutMs: Int,
    accept: () -> Unit, connect: () -> GatewayHandshake
  )
}

internal class LocalNetworkProxyServer(
  route: NetworkRoute,
  maxConnections: Int = if (route is EncryptedDnsProfile) WEBVIEW_DOH_CONNECTIONS else MAX_PROXY_CONNECTIONS,
  private val idleTimeoutMs: Int = PROXY_IDLE_TIMEOUT_MS,
  connectivity: ConnectivityManager? = null,
  val encryptedDns: DohResolver? = (route as? EncryptedDnsProfile)?.let {
    DohResolver(it, network = { connectivity?.activeNetwork?.networkHandle })
  },
  private val gateway: DohWebGateway? = null,
  private val socketConnector: (Socket, InetSocketAddress, Int) -> Unit = Socket::connect
) {
  init {
    // A missing TLS endpoint must never turn an encrypted-DNS route into a generic tunnel.
    val doh = route is EncryptedDnsProfile
    require((gateway != null) == doh && (encryptedDns != null) == doh) { "DoH requires a TLS gateway and resolver" }
  }

  private val upstream = route as? NetworkProxyProfile
  private val serverSocket = ServerSocket(0, maxConnections, InetAddress.getByName("127.0.0.1"))
  private val acceptExecutor = Executors.newSingleThreadExecutor()
  // Release idle workers after a page's connection burst without closing active tunnels.
  private val connectionExecutor = ThreadPoolExecutor(
    0, maxConnections, 30L, TimeUnit.SECONDS, SynchronousQueue()
  )
  private val copyExecutor = ThreadPoolExecutor(
    maxConnections * 2, maxConnections * 2, 30L, TimeUnit.SECONDS, LinkedBlockingQueue()
  ).apply { allowCoreThreadTimeOut(true) }
  private sealed interface SocketOwnership {
    class Accepting(val sockets: MutableSet<Socket>) : SocketOwnership
    data object Stopped : SocketOwnership
  }
  @Volatile private var socketOwnership: SocketOwnership = SocketOwnership.Accepting(mutableSetOf())
  private val socketLock = Any()
  private val hasUpstreamAuth = !upstream?.username.isNullOrEmpty() || !upstream?.password.isNullOrEmpty()
  private val httpProxyAuthHeader: String? = if (upstream == null || !hasUpstreamAuth) null else {
    val credentials = (upstream.username ?: "") + ":" + (upstream.password ?: "")
    "Proxy-Authorization: Basic " + Base64.encodeToString(credentials.toByteArray(Charsets.UTF_8), Base64.NO_WRAP)
  }

  init {
    require(maxConnections > 0)
    require(idleTimeoutMs > 0)
  }

  val port: Int
    get() = serverSocket.localPort

  fun activateGateway(route: EchTransport) = requireNotNull(gateway).activate(route)

  fun start() {
    Log.i(NETWORK_PROXY_LOG_TAG, "local proxy started")
    acceptExecutor.execute {
      while (socketOwnership is SocketOwnership.Accepting) {
        try {
          val client = own(serverSocket.accept())
          try {
            connectionExecutor.execute { handleClient(client) }
          } catch (_: RejectedExecutionException) {
            try { writeProxyError(client.getOutputStream(), 503, "Busy") } catch (_: IOException) {}
            finally { closeOwned(client) }
          }
        } catch (_: SocketException) {
          break
        } catch (_: IOException) {
          // A transient accept failure can be retried while the server is still running.
        }
      }
    }
  }

  fun stop() {
    val ownedSockets = synchronized(socketLock) {
      val previous = socketOwnership
      socketOwnership = SocketOwnership.Stopped
      if (previous is SocketOwnership.Accepting) previous.sockets else emptySet()
    }
    Log.i(NETWORK_PROXY_LOG_TAG, "local proxy stopped")
    gateway?.closeQuietly()
    serverSocket.closeQuietly()
    encryptedDns?.close()
    ownedSockets.forEach(Socket::closeQuietly)
    acceptExecutor.shutdownNow()
    connectionExecutor.shutdownNow()
    copyExecutor.shutdownNow()
  }

  private fun <T : Socket> own(socket: T): T {
    synchronized(socketLock) {
      val current = socketOwnership
      if (current !is SocketOwnership.Accepting) {
        socket.close()
        throw SocketException("Proxy server stopped")
      }
      current.sockets.add(socket)
    }
    return socket
  }

  private fun closeOwned(socket: Socket) {
    try {
      socket.closeQuietly()
    } finally {
      synchronized(socketLock) {
        (socketOwnership as? SocketOwnership.Accepting)?.sockets?.remove(socket)
      }
    }
  }

  private fun handleClient(local: Socket) {
    try {
      local.soTimeout = 30_000
      // Keep the streams used for headers: they may already contain the first payload bytes.
      val clientInput = local.getInputStream().buffered()
      val header = readHeaderBlock(clientInput)
      val request = parseLocalProxyRequest(header)
      fun checkClient() = checkWaitingClient(local, clientInput)
      val tunnel = request.method == "CONNECT"
      if (tunnel && gateway != null && gateway.handles(request.target)) {
        var accepted = false
        var opened: GatewayHandshake? = null
        try {
          gateway.serve(request.target, local, copyExecutor, idleTimeoutMs, {
            check(!accepted)
            accepted = true
            local.getOutputStream().write(CONNECT_ESTABLISHED_BYTES)
          }, {
            check(opened == null)
            connectDirect(request.target, true, local, if (accepted) ({}) else ::checkClient).also { opened = it }
          })
        } catch (failure: Exception) {
          // After CONNECT the stream contains TLS. Never write a proxy error into it.
          if (!accepted) throw failure
        } finally {
          opened?.current?.socket?.let(::closeOwned)
        }
        return
      }
      val direct = if (upstream == null) connectDirect(request.target, tunnel, local, ::checkClient) else null
      val remote = direct?.first?.socket ?: own(Socket())
      try {
        val remoteInput = upstream?.connect(remote, request.target, tunnel)
        if (tunnel) {
          direct?.first?.resolution?.currentEch()
          local.getOutputStream().write(CONNECT_ESTABLISHED_BYTES)
          // Beyond this point an HTTP proxy error would corrupt the inner protocol.
          try {
            pipeBoth(local, remote, copyExecutor, idleTimeoutMs, leftInput = clientInput, rightInput = remoteInput)
          } catch (_: Exception) {
            // Closure is the only safe signal after the tunnel was acknowledged.
          }
        } else {
          val outboundHeader = if (upstream?.protocol == "http") {
            headerWithHttpProxyAuthorization(header)
          } else {
            originHeaderForDirectRequest(header, request)
          }
          remote.getOutputStream().write(outboundHeader.toByteArray(HEADER_CHARSET))
          pipeBoth(
            local, remote, copyExecutor, idleTimeoutMs, leftByteLimit = request.contentLength,
            leftInput = clientInput, rightInput = remoteInput
          )
        }
      } finally {
        closeOwned(direct?.current?.socket ?: remote)
      }
    } catch (_: IOException) {
      try { writeProxyError(local.getOutputStream(), 502, "Proxy Error") } catch (_: IOException) {}
    } catch (_: IllegalArgumentException) {
      try { writeProxyError(local.getOutputStream(), 400, "Bad Request") } catch (_: IOException) {}
    } finally {
      closeOwned(local)
    }
  }

  private fun connectDirect(target: ProxyTarget, https: Boolean, client: Socket, checkClient: () -> Unit): GatewayHandshake {
    val timing = WebPageTiming.connection(target.host, client)
    val dns = requireNotNull(encryptedDns)
    val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(15)
    val connected = CompletableFuture<Unit>()
    // The iterator can be suspended at yield while we poll TCP. The dialer must
    // still be able to release its DNS readers if the client goes away then.
    val lookup = dns.newLookup(checkClient, connected)
    val candidates = dns.relayCandidates(target.host, target.port, https, lookup).iterator()
    return dialGateway(target, dns, connected, candidates, timing, copyExecutor, deadline, ::own,
      ::closeOwned, socketConnector, checkClient, lookup::cancel)
  }

  private fun NetworkProxyProfile.connect(socket: Socket, target: ProxyTarget, tunnel: Boolean): InputStream? {
    socketConnector(socket, InetSocketAddress(host, port), 15_000)
    if (protocol == "http" && !tunnel) return null
    socket.soTimeout = 15_000
    val input = if (protocol == "http") connectViaHttpProxy(socket, target) else connectViaSocks5(socket, target)
    socket.soTimeout = 0
    return input
  }

  private fun connectViaHttpProxy(socket: Socket, target: ProxyTarget): InputStream {
    val authorityHost = if (target.host.contains(':')) "[${target.host}]" else target.host
    val connectRequest = buildString(128) {
      append("CONNECT ").append(authorityHost).append(':').append(target.port).append(" HTTP/1.1\r\n")
      append("Host: ").append(authorityHost).append(':').append(target.port).append("\r\n")
      httpProxyAuthHeader?.let { append(it).append("\r\n") }
      append("Proxy-Connection: Keep-Alive\r\n\r\n")
    }
    socket.getOutputStream().write(connectRequest.toByteArray(HEADER_CHARSET))
    val input = socket.getInputStream().buffered()
    val response = readHeaderBlock(input)
    val statusLine = response.substringBefore("\r\n")
    if (!isSuccessfulProxyConnectResponse(statusLine)) throw IOException("HTTP proxy rejected CONNECT")
    return input
  }

  private fun connectViaSocks5(socket: Socket, target: ProxyTarget): InputStream {
    val input = socket.getInputStream()
    val output = socket.getOutputStream()
    val method = if (hasUpstreamAuth) 0x02 else 0x00
    output.write(byteArrayOf(0x05, 0x01, method.toByte()))
    output.flush()
    if (readByte(input) != 0x05) throw IOException("Invalid SOCKS5 response")
    if (readByte(input) != method) throw IOException("SOCKS5 proxy rejected authentication")
    if (hasUpstreamAuth) sendSocks5Auth(output, input)
    sendSocks5Connect(output, target)
    val replyVersion = readByte(input)
    val replyCode = readByte(input)
    readByte(input)
    val addressType = readByte(input)
    if (replyVersion != 0x05 || replyCode != 0x00) throw IOException("SOCKS5 connect failed")
    consumeSocks5Address(input, addressType)
    readByte(input)
    readByte(input)
    return input
  }

  private fun sendSocks5Auth(output: OutputStream, input: InputStream) {
    val upstream = requireNotNull(upstream)
    val username = (upstream.username ?: "").toByteArray(Charsets.UTF_8)
    val password = (upstream.password ?: "").toByteArray(Charsets.UTF_8)
    if (username.size > 255 || password.size > 255) throw IOException("SOCKS5 credentials are too long")
    val packet = ByteArray(3 + username.size + password.size)
    packet[0] = 0x01
    packet[1] = username.size.toByte()
    System.arraycopy(username, 0, packet, 2, username.size)
    packet[2 + username.size] = password.size.toByte()
    System.arraycopy(password, 0, packet, 3 + username.size, password.size)
    output.write(packet)
    output.flush()
    val version = readByte(input)
    val status = readByte(input)
    if (version != 0x01 || status != 0x00) throw IOException("SOCKS5 authentication failed")
  }

  private fun sendSocks5Connect(output: OutputStream, target: ProxyTarget) {
    val packet = ByteArrayOutputStream(32)
    packet.write(SOCKS5_CONNECT_PREFIX)
    writeSocks5Address(packet, target.host)
    packet.write((target.port shr 8) and 0xff)
    packet.write(target.port and 0xff)
    output.write(packet.toByteArray())
    output.flush()
  }

  private fun writeSocks5Address(output: OutputStream, host: String) {
    val cleanHost = stripIpv6Brackets(host)
    if (IPV4_PATTERN.matches(cleanHost)) {
      output.write(0x01)
      cleanHost.split('.').forEach { part ->
        val octet = part.toInt()
        if (octet !in 0..255) throw IOException("Invalid SOCKS5 IPv4 host")
        output.write(octet)
      }
      return
    }
    if (cleanHost.contains(':')) {
      val address = InetAddress.getByName(cleanHost).address
      if (address.size == 16) {
        output.write(0x04)
        output.write(address)
        return
      }
    }
    val asciiHost = IDN.toASCII(cleanHost).toByteArray(Charsets.UTF_8)
    if (asciiHost.isEmpty() || asciiHost.size > 255) throw IOException("Invalid SOCKS5 host")
    output.write(0x03)
    output.write(asciiHost.size)
    output.write(asciiHost)
  }

  private fun consumeSocks5Address(input: InputStream, addressType: Int) {
    val count = when (addressType) {
      0x01 -> 4
      0x03 -> readByte(input)
      0x04 -> 16
      else -> throw IOException("Invalid SOCKS5 address type")
    }
    repeat(count) { readByte(input) }
  }

  private fun headerWithHttpProxyAuthorization(header: String): String = buildString(header.length + 64) {
    header.trimEnd().split("\r\n").forEachIndexed { index, line ->
      if (
        index == 0 ||
        (!line.startsWith("Proxy-Authorization:", ignoreCase = true) && !isPersistentConnectionHeader(line))
      ) append(line).append("\r\n")
    }
    httpProxyAuthHeader?.let { append(it).append("\r\n") }
    append("Connection: close\r\nProxy-Connection: close\r\n\r\n")
  }

  private fun originHeaderForDirectRequest(header: String, request: LocalProxyRequest): String = buildString(header.length) {
    append(request.method).append(' ').append(request.requestTarget).append(' ').append(request.version).append("\r\n")
    val lines = header.trimEnd().split("\r\n")
    for (index in 1 until lines.size) {
      val line = lines[index]
      if (line.startsWith("Proxy-", ignoreCase = true) || isPersistentConnectionHeader(line)) continue
      append(line).append("\r\n")
    }
    append("Connection: close\r\n\r\n")
  }

  private fun isPersistentConnectionHeader(line: String): Boolean =
    line.startsWith("Connection:", ignoreCase = true) ||
      line.startsWith("Keep-Alive:", ignoreCase = true) ||
      line.startsWith("Proxy-Connection:", ignoreCase = true)
}

private val HEADER_CHARSET: Charset = Charsets.ISO_8859_1
internal val CONNECT_ESTABLISHED_BYTES = "HTTP/1.1 200 Connection Established\r\n\r\n".toByteArray(HEADER_CHARSET)
private val SOCKS5_CONNECT_PREFIX = byteArrayOf(0x05, 0x01, 0x00)
private val IPV4_PATTERN = Regex("^\\d{1,3}(\\.\\d{1,3}){3}$")
private val HTTP_REQUEST_LINE_PATTERN = Regex("^([A-Za-z]+) ([^\\s]+) (HTTP/1\\.[01])$")
private val HTTP_HEADER_NAME_PATTERN = Regex("^[A-Za-z0-9_-]+$")
private val successfulProxyConnectStatus = Regex("""HTTP/1\.[01] 2[0-9]{2}(?: [^\r\n]*)?""")

// Only probe during a slow setup. Retain pipelined bytes for pipeBoth.
internal fun checkWaitingClient(local: Socket, input: BufferedInputStream) {
  if (input.available() > 0) return
  val previous = local.soTimeout
  local.soTimeout = 1
  try {
    input.mark(1)
    if (input.read() < 0) throw EOFException("Proxy client disconnected")
    input.reset()
  } catch (_: SocketTimeoutException) {
    // An idle client is waiting for the relay.
  } finally {
    local.soTimeout = previous
  }
}

// Browser tunnels use a bounded TCP race. The caller owns
// all sockets and supplies only addresses from its current resolution.
internal fun dialGateway(
  target: ProxyTarget,
  dns: DohResolver,
  connected: CompletableFuture<Unit>,
  candidates: Iterator<DohResolver.Resolution>,
  timing: WebPageTiming?,
  copyExecutor: java.util.concurrent.ExecutorService,
  deadline: Long,
  own: (Socket) -> Socket,
  closeOwned: (Socket) -> Unit,
  socketConnector: (Socket, InetSocketAddress, Int) -> Unit,
  checkClient: () -> Unit,
  abandon: () -> Unit
): GatewayHandshake {
  val completed = ExecutorCompletionService<GatewayPeer>(copyExecutor)
  // Each CONNECT can borrow its two idle copy workers until the tunnel starts.
  class Attempt(val socket: Socket, val number: Int)
  val pending = mutableMapOf<Future<GatewayPeer>, Attempt>()
  val attempted = mutableListOf<InetAddress>()
  var nextDial = System.nanoTime()
  var exhausted = false
  try {
    while (true) {
      val now = System.nanoTime()
      if (now >= deadline) break
      val canDial = !exhausted && !connected.isDone && pending.size < 2
      if (canDial && (pending.isEmpty() || now >= nextDial)) {
        if (!candidates.hasNext() || connected.isDone) {
          exhausted = true
          continue
        }
        val candidate = candidates.next()
        val address = candidate.addresses.single()
        val remaining = TimeUnit.NANOSECONDS.toMillis(deadline - System.nanoTime())
        if (remaining <= 0) break
        if (attempted.isEmpty()) timing?.mark("dns-end")
        attempted.add(address)
        timing?.mark("connect-start", attempt = attempted.size)
        val socket = own(Socket(Proxy.NO_PROXY))
        val timeout = minOf(remaining, DOH_CONNECT_TIMEOUT_MS.toLong()).toInt()
        try {
          val future = completed.submit {
            socketConnector(socket, InetSocketAddress(address, target.port), timeout)
            connected.complete(Unit)
            GatewayPeer(socket, candidate)
          }
          pending[future] = Attempt(socket, attempted.size)
        } catch (error: RejectedExecutionException) {
          closeOwned(socket)
          throw IOException("中继已停止", error)
        }
        nextDial = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(250)
        continue
      }
      if (pending.isEmpty()) break
      val until = if (canDial) minOf(deadline, nextDial) else deadline
      val ready = completed.poll(minOf(until - now, TimeUnit.MILLISECONDS.toNanos(100)), TimeUnit.NANOSECONDS)
      if (ready == null) {
        checkClient()
        continue
      }
      try {
        val direct = ready.get()
        val winner = requireNotNull(pending.remove(ready))
        timing?.mark("connect-end", attempt = winner.number)
        // Prefer a different address from this lookup. With a single address a
        // fresh TCP connection still recovers from a lost handshake. No new DNS.
        val other = pending.values.firstOrNull()?.let { attempted[it.number - 1] }
        return GatewayHandshake(direct) { timeout ->
          closeOwned(direct.socket)
          val retry = when {
            candidates.hasNext() -> candidates.next()
            other != null -> DohResolver.Resolution(dns, direct.resolution.service, listOf(other))
            else -> direct.resolution
          }
          retry.currentEch()
          val fresh = own(Socket(Proxy.NO_PROXY))
          try {
            socketConnector(fresh, InetSocketAddress(retry.addresses.single(), target.port), timeout)
            GatewayPeer(fresh, retry)
          } catch (failure: Throwable) {
            closeOwned(fresh)
            throw failure
          }
        }
      } catch (error: ExecutionException) {
        val lost = requireNotNull(pending.remove(ready))
        closeOwned(lost.socket)
        timing?.mark("connect-failed", attempt = lost.number)
        if (error.cause !is IOException) throw IOException("中继连接失败", error.cause)
        checkClient()
        nextDial = System.nanoTime()
      }
    }
    checkClient()
    dns.discardFailedAddresses(attempted)
    throw IOException("DoH 未找到可连接的公网地址")
  } catch (error: Throwable) {
    // Success hands the same candidates to the handshake and lets late AAAA
    // populate the cache. Abandoned attempts have no such consumer.
    abandon()
    if (error !is InterruptedException) throw error
    Thread.currentThread().interrupt()
    throw IOException("中继已取消", error)
  } finally {
    // Closing the socket also interrupts a connect already blocking in the OS.
    pending.forEach { (task, attempt) ->
      closeOwned(attempt.socket)
      task.cancel(false)
    }
  }
}

internal fun Closeable.closeQuietly() {
  try { close() } catch (_: IOException) {}
}

internal fun isSuccessfulProxyConnectResponse(statusLine: String): Boolean = successfulProxyConnectStatus.matches(statusLine)

internal fun readHeaderBlock(input: InputStream): String {
  val buffer = ByteArrayOutputStream(512)
  var matched = 0
  while (buffer.size() < 64 * 1024) {
    val value = input.read()
    if (value < 0) throw EOFException("Connection closed")
    buffer.write(value)
    matched = when {
      matched == 1 && value == '\n'.code -> 2
      matched == 2 && value == '\r'.code -> 3
      matched == 3 && value == '\n'.code -> 4
      value == '\r'.code -> 1
      else -> 0
    }
    if (matched == 4) return buffer.toString(HEADER_CHARSET.name())
  }
  throw IOException("HTTP header too large")
}

private fun readByte(input: InputStream): Int {
  val value = input.read()
  if (value < 0) throw EOFException("Connection closed")
  return value
}

internal fun parseLocalProxyRequest(header: String, connectPort: Int = 443): LocalProxyRequest {
  if (!header.endsWith("\r\n\r\n")) throw IllegalArgumentException("Incomplete proxy request")
  val lines = header.removeSuffix("\r\n\r\n").split("\r\n")
  val match = HTTP_REQUEST_LINE_PATTERN.matchEntire(lines.firstOrNull().orEmpty())
    ?: throw IllegalArgumentException("Invalid proxy request line")
  val method = match.groupValues[1].uppercase(Locale.US)
  val requestTarget = match.groupValues[2]
  val version = match.groupValues[3]
  val (hostHeader, contentLength) = parseProxyHeaders(lines, requireFixedContentLength = method != "CONNECT")
  return if (method == "CONNECT") {
    val connectTarget = parseStrictAuthority(requestTarget, connectPort, requireExplicitPort = true)
    if (parseStrictAuthority(hostHeader, connectPort, requireExplicitPort = false) != connectTarget) {
      throw IllegalArgumentException("CONNECT target and Host differ")
    }
    LocalProxyRequest(method, requestTarget, version, connectTarget, contentLength)
  } else {
    val uri = try {
      URI(requestTarget)
    } catch (error: Exception) {
      throw IllegalArgumentException("Invalid HTTP proxy target", error)
    }
    if (
      !uri.scheme.equals("http", ignoreCase = true) ||
      uri.rawAuthority.isNullOrBlank() ||
      uri.rawUserInfo != null ||
      uri.rawAuthority.contains('@') ||
      uri.rawFragment != null
    ) throw IllegalArgumentException("Only absolute HTTP proxy targets are allowed")
    val targetHost = uri.host ?: throw IllegalArgumentException("HTTP target host is missing")
    val httpTarget = ProxyTarget(normalizePublicTargetHost(targetHost), if (uri.port == -1) 80 else uri.port)
    if (httpTarget.port != 80) throw IllegalArgumentException("Plain HTTP proxy target must use port 80")
    if (parseStrictAuthority(hostHeader, 80, requireExplicitPort = false) != httpTarget) {
      throw IllegalArgumentException("HTTP target and Host differ")
    }
    val path = if (uri.rawPath.isNullOrEmpty()) "/" else uri.rawPath
    val origin = if (uri.rawQuery.isNullOrEmpty()) path else "$path?${uri.rawQuery}"
    LocalProxyRequest(method, origin, version, httpTarget, contentLength)
  }
}

private fun parseProxyHeaders(lines: List<String>, requireFixedContentLength: Boolean): Pair<String, Long> {
  var hostHeader: String? = null
  var hostCount = 0
  var contentLengthText: String? = null
  var contentLengthError: String? = null
  for (index in 1 until lines.size) {
    val line = lines[index]
    val separator = line.indexOf(':')
    if (separator <= 0) throw IllegalArgumentException("Invalid proxy header")
    val name = line.substring(0, separator)
    if (!HTTP_HEADER_NAME_PATTERN.matches(name)) throw IllegalArgumentException("Invalid proxy header")
    val value = line.substring(separator + 1).trim()
    if (value.any { ch -> (ch.code < 0x20 && ch != '\t') || ch.code == 0x7f }) {
      throw IllegalArgumentException("Invalid proxy header value")
    }
    when {
      name.equals("Host", ignoreCase = true) -> {
        hostCount += 1
        hostHeader = value
      }
      requireFixedContentLength && name.equals("Transfer-Encoding", ignoreCase = true) -> {
        if (contentLengthError == null) contentLengthError = "Transfer-Encoding is not allowed"
      }
      requireFixedContentLength && name.equals("Content-Length", ignoreCase = true) -> {
        if (contentLengthText != null) {
          if (contentLengthError == null) contentLengthError = "Multiple Content-Length headers are not allowed"
        } else {
          contentLengthText = value
        }
      }
    }
  }
  if (hostCount != 1 || hostHeader == null) throw IllegalArgumentException("Exactly one Host header is required")
  if (!requireFixedContentLength) return hostHeader to 0L
  contentLengthError?.let { throw IllegalArgumentException(it) }
  val rawLength = contentLengthText ?: return hostHeader to 0L
  if (rawLength.isEmpty() || !rawLength.all(Char::isDigit)) throw IllegalArgumentException("Invalid Content-Length")
  val length = rawLength.toLongOrNull() ?: throw IllegalArgumentException("Invalid Content-Length")
  return hostHeader to length
}

private fun parseStrictAuthority(value: String, expectedPort: Int, requireExplicitPort: Boolean): ProxyTarget {
  if (value.isBlank() || value != value.trim() || value.contains('@') || value.any { it.code <= 0x20 || it.code == 0x7f }) {
    throw IllegalArgumentException("Invalid proxy authority")
  }
  val (host, portText) = if (value.startsWith('[')) {
    val close = value.indexOf(']')
    if (close <= 1 || value.indexOf(']', close + 1) >= 0) throw IllegalArgumentException("Invalid IPv6 authority")
    val remainder = value.substring(close + 1)
    if (remainder.isNotEmpty() && !remainder.startsWith(':')) throw IllegalArgumentException("Invalid IPv6 authority")
    value.substring(1, close) to remainder.removePrefix(":").ifEmpty { null }
  } else {
    val firstColon = value.indexOf(':')
    val lastColon = value.lastIndexOf(':')
    if (firstColon != lastColon) throw IllegalArgumentException("IPv6 authorities must use brackets")
    if (firstColon < 0) value to null else value.substring(0, firstColon) to value.substring(firstColon + 1)
  }
  if (requireExplicitPort && portText == null) throw IllegalArgumentException("Proxy authority port is required")
  val port = portText?.takeIf { it.isNotEmpty() && it.all(Char::isDigit) }?.toIntOrNull()
    ?: if (portText == null) expectedPort else throw IllegalArgumentException("Invalid proxy authority port")
  if (port != expectedPort) throw IllegalArgumentException("Proxy authority port is not allowed")
  return ProxyTarget(normalizePublicTargetHost(host), port)
}

// InetAddress.isSiteLocalAddress excludes shared, benchmark and reserved address space.
private fun isSpecialUse(bytes: ByteArray): Boolean {
  val first = bytes[0].toInt() and 255
  val second = bytes[1].toInt() and 255
  val third = bytes[2].toInt() and 255
  if (bytes.size == 4) return when (first) {
    0, in 240..255 -> true
    100 -> second in 64..127
    192 -> second == 0 && (third == 2 || (third == 0 && bytes[3].toInt() !in 9..10))
    198 -> second in 18..19 || (second == 51 && third == 100)
    203 -> second == 0 && third == 113
    else -> false
  }
  return (first and 0xfe) == 0xfc ||
    (first == 1 && (1..7).all { bytes[it].toInt() == 0 }) ||
    (first == 0x20 && second == 1 && third == 0x0d && bytes[3] == 0xb8.toByte())
}

internal fun normalizePublicTargetHost(host: String): String {
  val clean = stripIpv6Brackets(host)
  if (
    clean.isBlank() || clean != clean.trim() || clean.contains('@') || clean.contains('%') ||
    clean.any { it.code <= 0x20 || it.code == 0x7f }
  ) throw IllegalArgumentException("Invalid proxy target host")
  val literal = when {
    IPV4_PATTERN.matches(clean) -> {
      val parts = clean.split('.')
      if (parts.any { it.length > 1 && it.startsWith('0') }) throw IllegalArgumentException("Non-canonical IPv4 target")
      val octets = ByteArray(4) { idx ->
        (parts[idx].toIntOrNull()?.takeIf { it in 0..255 }
          ?: throw IllegalArgumentException("Invalid IPv4 target")).toByte()
      }
      InetAddress.getByAddress(octets)
    }
    clean.all { it.isDigit() || it == '.' } -> throw IllegalArgumentException("Invalid IPv4 target")
    clean.contains(':') -> try {
      InetAddress.getByName(clean)
    } catch (error: Exception) {
      throw IllegalArgumentException("Invalid IPv6 target", error)
    }
    else -> null
  }
  if (literal != null) {
    val bytes = literal.address
    val isIpv4EmbeddedIpv6 = clean.contains(':') && (
      bytes.size == 4 || (bytes.size == 16 && (0 until 10).all { bytes[it] == 0.toByte() } && (
        (bytes[10] == 0.toByte() && bytes[11] == 0.toByte()) ||
          (bytes[10] == 0xff.toByte() && bytes[11] == 0xff.toByte())
      ))
    )
    if (isIpv4EmbeddedIpv6) throw IllegalArgumentException("IPv4-embedded IPv6 proxy targets are not allowed")
    if (
      literal.isAnyLocalAddress || literal.isLoopbackAddress || literal.isSiteLocalAddress ||
      literal.isLinkLocalAddress || literal.isMulticastAddress || isSpecialUse(bytes)
    ) throw IllegalArgumentException("Local or private proxy targets are not allowed")
    return clean.lowercase(Locale.US)
  }
  val ascii = try {
    IDN.toASCII(clean, IDN.USE_STD3_ASCII_RULES).lowercase(Locale.US).removeSuffix(".")
  } catch (error: Exception) {
    throw IllegalArgumentException("Invalid proxy target host", error)
  }
  if (
    ascii.isBlank() || ascii.length > 253 || looksLikeNonCanonicalIpv4(ascii) ||
    ascii == "localhost" || ascii.endsWith(".localhost") ||
    ascii.split('.').any { it.isEmpty() || it.length > 63 || it.startsWith('-') || it.endsWith('-') }
  ) throw IllegalArgumentException("Invalid proxy target host")
  return ascii
}

private fun looksLikeNonCanonicalIpv4(host: String): Boolean {
  var start = 0
  var parts = 0
  while (true) {
    val dot = host.indexOf('.', start)
    val end = if (dot < 0) host.length else dot
    parts += 1
    if (parts > 4 || !isDecimalOrHexLabel(host, start, end)) return false
    if (dot < 0) return true
    start = dot + 1
  }
}

private fun isDecimalOrHexLabel(host: String, start: Int, end: Int): Boolean {
  val length = end - start
  if (length <= 0) return false
  if (length > 2 && host[start] == '0' && (host[start + 1] == 'x' || host[start + 1] == 'X')) {
    for (i in start + 2 until end) {
      val ch = host[i]
      if (ch !in '0'..'9' && ch !in 'a'..'f' && ch !in 'A'..'F') return false
    }
    return true
  }
  for (i in start until end) if (host[i] !in '0'..'9') return false
  return true
}

private fun writeProxyError(output: OutputStream, status: Int, message: String) {
  val body = message.toByteArray(Charsets.UTF_8)
  val header = "HTTP/1.1 $status $message\r\nConnection: close\r\nContent-Length: ${body.size}\r\n\r\n"
  output.write(header.toByteArray(HEADER_CHARSET))
  output.write(body)
}

internal fun pipeBoth(
  left: Socket,
  right: Socket,
  executor: ExecutorService,
  idleTimeoutMs: Int,
  leftByteLimit: Long? = null,
  leftInput: InputStream? = null,
  rightInput: InputStream? = null
) {
  right.use { remote ->
    val idleDeadline = TunnelIdleDeadline(idleTimeoutMs)
    val latch = CountDownLatch(2)
    fun closeTunnel() {
      left.closeQuietly()
      remote.closeQuietly()
    }
    fun submitCopy(copy: () -> Unit) {
      try {
        executor.execute {
          try { copy() } catch (_: IOException) { closeTunnel() }
          finally { latch.countDown() }
        }
      } catch (_: RejectedExecutionException) {
        closeTunnel()
        latch.countDown()
      }
    }
    submitCopy { copySocket(left, remote, idleDeadline, leftByteLimit, leftInput) }
    submitCopy { copySocket(remote, left, idleDeadline, bufferedInput = rightInput) }
    try {
      while (latch.count > 0) {
        if (latch.await(idleDeadline.remainingTimeoutMs().toLong(), TimeUnit.MILLISECONDS)) break
      }
    } catch (_: SocketTimeoutException) {
      closeTunnel()
    } catch (_: InterruptedException) {
      Thread.currentThread().interrupt()
      closeTunnel()
    }
  }
}

private class TunnelIdleDeadline(idleTimeoutMs: Int) {
  private val timeoutNanos = TimeUnit.MILLISECONDS.toNanos(idleTimeoutMs.toLong())
  private val lastActivityNanos = AtomicLong(System.nanoTime())

  fun recordActivity() {
    val now = System.nanoTime()
    while (true) {
      val previous = lastActivityNanos.get()
      if (now <= previous || lastActivityNanos.compareAndSet(previous, now)) return
    }
  }

  @Throws(SocketTimeoutException::class)
  fun remainingTimeoutMs(): Int {
    val remainingNanos = timeoutNanos - (System.nanoTime() - lastActivityNanos.get())
    if (remainingNanos <= 0) throw SocketTimeoutException("Proxy tunnel idle timeout")
    return ((remainingNanos + 999_999L) / 1_000_000L).coerceIn(1L, Int.MAX_VALUE.toLong()).toInt()
  }
}

@Throws(IOException::class)
private fun copySocket(
  inputSocket: Socket,
  outputSocket: Socket,
  idleDeadline: TunnelIdleDeadline,
  byteLimit: Long? = null,
  bufferedInput: InputStream? = null
) {
  val input = bufferedInput ?: inputSocket.getInputStream()
  val output = outputSocket.getOutputStream()
  var appliedTimeout = -1
  fun ensureSoTimeout() {
    val timeout = idleDeadline.remainingTimeoutMs()
    if (timeout != appliedTimeout) {
      inputSocket.soTimeout = timeout
      appliedTimeout = timeout
    }
  }
  try {
    val buffer = ByteArray(16 * 1024)
    var remaining = byteLimit
    while (remaining == null || remaining > 0) {
      val read = try {
        ensureSoTimeout()
        input.read(buffer, 0, remaining?.coerceAtMost(buffer.size.toLong())?.toInt() ?: buffer.size)
      } catch (_: SocketTimeoutException) {
        ensureSoTimeout()
        continue
      }
      if (read < 0) {
        if (remaining != null) throw EOFException("Request body ended before Content-Length")
        break
      }
      if (read == 0) continue
      idleDeadline.recordActivity()
      output.write(buffer, 0, read)
      output.flush()
      if (remaining != null) remaining -= read
    }
  } finally {
    // Content-Length completes an HTTP request; keep its socket open for the response.
    if (byteLimit == null) try { outputSocket.shutdownOutput() } catch (_: IOException) {}
  }
}

private fun stripIpv6Brackets(host: String): String =
  if (host.startsWith("[") && host.endsWith("]")) host.substring(1, host.length - 1) else host

internal fun isLocalDevHost(host: String): Boolean {
  val clean = stripIpv6Brackets(host).lowercase(Locale.US)
  return clean == "localhost"
    || clean.endsWith(".localhost")
    || clean == "::1"
    || clean == "10.0.2.2"
    || (clean.startsWith("127.") && IPV4_PATTERN.matches(clean))
}
