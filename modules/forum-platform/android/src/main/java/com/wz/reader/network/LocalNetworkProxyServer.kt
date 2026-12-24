package com.wz.reader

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
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.ExecutionException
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
  private sealed class DelegateRoute(val value: ProxySelector?) {
    data object NoDelegate : DelegateRoute(null)
    class ForwardTo(value: ProxySelector) : DelegateRoute(value)
  }
  @Volatile private var delegateRoute: DelegateRoute = DelegateRoute.NoDelegate
  private val delegate: ProxySelector? get() = delegateRoute.value

  fun setDelegate(next: ProxySelector?) {
    delegateRoute = next?.let { DelegateRoute.ForwardTo(it) } ?: DelegateRoute.NoDelegate
  }

  override fun select(uri: URI?): MutableList<Proxy> {
    val targetHost = uri?.host?.lowercase(Locale.US) ?: return mutableListOf(Proxy.NO_PROXY)
    val proxy = NetworkProxyRuntime.currentLocalProxy()
    if (isLocalDevHost(targetHost)) {
      return mutableListOf(Proxy.NO_PROXY)
    }
    if (proxy == null) {
      return delegate?.select(uri)?.toMutableList() ?: mutableListOf(Proxy.NO_PROXY)
    }
    return mutableListOf(proxy)
  }

  override fun connectFailed(uri: URI?, sa: java.net.SocketAddress?, ioe: IOException?) {
    delegate?.connectFailed(uri, sa, ioe)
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

internal class LocalNetworkProxyServer(
  route: NetworkRoute,
  maxConnections: Int = if (route is EncryptedDnsProfile) WEBVIEW_DOH_CONNECTIONS else MAX_PROXY_CONNECTIONS,
  private val idleTimeoutMs: Int = PROXY_IDLE_TIMEOUT_MS,
  connectivity: ConnectivityManager? = null,
  val encryptedDns: DohResolver? = (route as? EncryptedDnsProfile)?.let {
    DohResolver(it, network = { connectivity?.activeNetwork?.networkHandle })
  },
  private val socketConnector: (Socket, InetSocketAddress, Int) -> Unit = Socket::connect
) {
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
  @Volatile private var socketOwnership: SocketOwnership =
    SocketOwnership.Accepting(ConcurrentHashMap.newKeySet<Socket>())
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
          if (socketOwnership is SocketOwnership.Accepting) break
        } catch (_: IOException) {
          if (socketOwnership is SocketOwnership.Accepting) continue
        }
      }
    }
  }

  fun stop() {
    val ownedSockets = synchronized(socketLock) {
      val previous = socketOwnership
      socketOwnership = SocketOwnership.Stopped
      if (previous is SocketOwnership.Accepting) {
        previous.sockets.toList().also { previous.sockets.clear() }
      } else emptyList()
    }
    Log.i(NETWORK_PROXY_LOG_TAG, "local proxy stopped")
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
      fun checkClient() {
        // Probe only during a slow setup. Keep any pipelined bytes for pipeBoth.
        if (clientInput.available() > 0) return
        local.soTimeout = 1
        try {
          clientInput.mark(1)
          if (clientInput.read() < 0) throw EOFException("Proxy client disconnected")
          clientInput.reset()
        } catch (_: SocketTimeoutException) {
          // An idle client is waiting for the relay.
        } finally {
          local.soTimeout = 30_000
        }
      }
      val tunnel = request.method == "CONNECT"
      val remote = if (upstream == null) connectDirect(request.target, tunnel, ::checkClient) else own(Socket())
      try {
        val remoteInput = upstream?.connect(remote, request.target, tunnel)
        if (tunnel) {
          local.getOutputStream().write(CONNECT_ESTABLISHED_BYTES)
        } else {
          val outboundHeader = if (upstream?.protocol == "http") {
            headerWithHttpProxyAuthorization(header)
          } else {
            originHeaderForDirectRequest(header, request)
          }
          remote.getOutputStream().write(outboundHeader.toByteArray(HEADER_CHARSET))
        }
        pipeBoth(
          local, remote, copyExecutor, idleTimeoutMs,
          leftByteLimit = if (tunnel) null else request.contentLength,
          leftInput = clientInput, rightInput = remoteInput
        )
      } finally {
        closeOwned(remote)
      }
    } catch (_: IOException) {
      try { writeProxyError(local.getOutputStream(), 502, "Proxy Error") } catch (_: IOException) {}
    } catch (_: IllegalArgumentException) {
      try { writeProxyError(local.getOutputStream(), 400, "Bad Request") } catch (_: IOException) {}
    } finally {
      closeOwned(local)
    }
  }

  private fun connectDirect(target: ProxyTarget, https: Boolean, checkClient: () -> Unit): Socket {
    val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(15)
    for (address in requireNotNull(encryptedDns).addresses(target.host, target.port, https, checkClient)) {
      val remaining = TimeUnit.NANOSECONDS.toMillis(deadline - System.nanoTime())
      if (remaining <= 0) break
      val socket = own(Socket(Proxy.NO_PROXY))
      val timeout = minOf(remaining, DOH_CONNECT_TIMEOUT_MS.toLong()).toInt()
      try {
        // The connection's copy workers are still idle until setup succeeds.
        copyExecutor.submit {
          socketConnector(socket, InetSocketAddress(address, target.port), timeout)
        }.awaitRelayClient(checkClient)
        return socket
      } catch (error: ExecutionException) {
        closeOwned(socket)
        if (error.cause !is IOException) throw IOException("中继连接失败", error.cause)
        checkClient()
      } catch (error: Exception) {
        closeOwned(socket)
        if (error is InterruptedException) Thread.currentThread().interrupt()
        throw IOException("中继已取消", error)
      }
    }
    throw IOException("DoH 未找到可连接的公网地址")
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
    output.write(if (hasUpstreamAuth) SOCKS5_GREETING_AUTH else SOCKS5_GREETING_NO_AUTH)
    output.flush()
    val version = readByte(input)
    val method = readByte(input)
    if (version != 0x05) throw IOException("Invalid SOCKS5 response")
    when (method) {
      0x02 -> sendSocks5Auth(output, input)
      0x00 -> Unit
      else -> throw IOException("SOCKS5 proxy rejected authentication")
    }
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
    val requestPath = originRequestPath(request.requestTarget)
    append(request.method).append(' ').append(requestPath).append(' ').append(request.version).append("\r\n")
    var hasHost = false
    val lines = header.trimEnd().split("\r\n")
    for (index in 1 until lines.size) {
      val line = lines[index]
      if (line.startsWith("Proxy-", ignoreCase = true) || isPersistentConnectionHeader(line)) continue
      if (line.startsWith("Host:", ignoreCase = true)) hasHost = true
      append(line).append("\r\n")
    }
    if (!hasHost) append("Host: ").append(request.target.host).append("\r\n")
    append("Connection: close\r\n\r\n")
  }

  private fun isPersistentConnectionHeader(line: String): Boolean =
    line.startsWith("Connection:", ignoreCase = true) ||
      line.startsWith("Keep-Alive:", ignoreCase = true) ||
      line.startsWith("Proxy-Connection:", ignoreCase = true)
}

private val HEADER_CHARSET: Charset = Charsets.ISO_8859_1
private val CONNECT_ESTABLISHED_BYTES = "HTTP/1.1 200 Connection Established\r\n\r\n".toByteArray(HEADER_CHARSET)
private val SOCKS5_GREETING_AUTH = byteArrayOf(0x05, 0x02, 0x00, 0x02)
private val SOCKS5_GREETING_NO_AUTH = byteArrayOf(0x05, 0x01, 0x00)
private val SOCKS5_CONNECT_PREFIX = byteArrayOf(0x05, 0x01, 0x00)
private val IPV4_PATTERN = Regex("^\\d{1,3}(\\.\\d{1,3}){3}$")
private val HTTP_REQUEST_LINE_PATTERN = Regex("^([A-Za-z]+) ([^\\s]+) (HTTP/1\\.[01])$")
private val HTTP_HEADER_NAME_PATTERN = Regex("^[A-Za-z0-9_-]+$")
private val successfulProxyConnectStatus = Regex("""HTTP/1\.[01] 2[0-9]{2}(?: [^\r\n]*)?""")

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
      matched == 0 && value == '\r'.code -> 1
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

internal fun parseLocalProxyRequest(header: String): LocalProxyRequest {
  if (!header.endsWith("\r\n\r\n")) throw IllegalArgumentException("Incomplete proxy request")
  val lines = header.removeSuffix("\r\n\r\n").split("\r\n")
  val match = HTTP_REQUEST_LINE_PATTERN.matchEntire(lines.firstOrNull().orEmpty())
    ?: throw IllegalArgumentException("Invalid proxy request line")
  val method = match.groupValues[1].uppercase(Locale.US)
  val requestTarget = match.groupValues[2]
  val version = match.groupValues[3]
  val (hostHeader, contentLength) = parseProxyHeaders(lines, requireFixedContentLength = method != "CONNECT")
  val target = if (method == "CONNECT") {
    val connectTarget = parseStrictAuthority(requestTarget, 443, requireExplicitPort = true)
    if (parseStrictAuthority(hostHeader, 443, requireExplicitPort = false) != connectTarget) {
      throw IllegalArgumentException("CONNECT target and Host differ")
    }
    connectTarget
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
    httpTarget
  }
  return LocalProxyRequest(method, requestTarget, version, target, contentLength)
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

private fun originRequestPath(requestTarget: String): String = try {
  val uri = URI(requestTarget)
  val rawPath = if (uri.rawPath.isNullOrEmpty()) "/" else uri.rawPath
  if (uri.rawQuery.isNullOrEmpty()) rawPath else "$rawPath?${uri.rawQuery}"
} catch (_: Exception) {
  requestTarget.ifBlank { "/" }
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
