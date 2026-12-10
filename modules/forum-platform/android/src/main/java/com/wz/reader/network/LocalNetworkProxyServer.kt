package com.wz.reader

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
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.SynchronousQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong
import android.util.Log
import android.util.Base64

data class NetworkProxyProfile(
  val protocol: String,
  val host: String,
  val port: Int,
  val username: String?,
  val password: String?
)

internal data class ProxyTarget(val host: String, val port: Int)
internal data class LocalProxyRequest(
  val method: String,
  val requestTarget: String,
  val version: String,
  val target: ProxyTarget,
  val contentLength: Long
)

private const val MAX_PROXY_CONNECTIONS = 16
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

internal class LocalNetworkProxyServer(
  private val upstream: NetworkProxyProfile,
  maxConnections: Int = MAX_PROXY_CONNECTIONS,
  private val idleTimeoutMs: Int = PROXY_IDLE_TIMEOUT_MS,
  private val socketConnector: (Socket, String, Int) -> Unit = { socket, host, port ->
    socket.connect(InetSocketAddress(host, port), 15_000)
  }
) {
  private val serverSocket = ServerSocket(0, MAX_PROXY_CONNECTIONS, InetAddress.getByName("127.0.0.1"))
  private val acceptExecutor = Executors.newSingleThreadExecutor()
  private val connectionExecutor = ThreadPoolExecutor(
    maxConnections,
    maxConnections,
    0L,
    TimeUnit.MILLISECONDS,
    SynchronousQueue()
  )
  private val copyExecutor = Executors.newFixedThreadPool(maxConnections * 2)
  private sealed interface SocketOwnership {
    class Accepting(val sockets: MutableSet<Socket>) : SocketOwnership
    data object Stopped : SocketOwnership
  }
  @Volatile private var socketOwnership: SocketOwnership =
    SocketOwnership.Accepting(ConcurrentHashMap.newKeySet<Socket>())
  private val socketLock = Any()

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
            connectionExecutor.execute {
              handleClient(client)
            }
          } catch (_: RejectedExecutionException) {
            try {
              writeProxyError(client.getOutputStream(), 503, "Busy")
            } catch (_: IOException) {
            } finally {
              closeOwned(client)
            }
          }
        } catch (_: SocketException) {
          if (socketOwnership is SocketOwnership.Accepting) {
            break
          }
        } catch (_: IOException) {
          if (socketOwnership is SocketOwnership.Accepting) {
            continue
          }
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
    try {
      serverSocket.close()
    } catch (_: IOException) {
    }
    ownedSockets.forEach { socket ->
      try {
        socket.close()
      } catch (_: IOException) {
      }
    }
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
      socket.close()
    } catch (_: IOException) {
    } finally {
      synchronized(socketLock) {
        (socketOwnership as? SocketOwnership.Accepting)?.sockets?.remove(socket)
      }
    }
  }

  private fun connectPlainOwned(host: String, port: Int): Socket {
    val socket = own(Socket())
    try {
      socketConnector(socket, host, port)
      return socket
    } catch (error: Exception) {
      closeOwned(socket)
      throw error
    }
  }

  private fun handleClient(client: Socket) {
    try {
      client.use { local ->
        try {
          local.soTimeout = 30_000
          val header = readHeaderBlock(local.getInputStream())
          val request = parseLocalProxyRequest(header)
          if (request.method == "CONNECT") {
            val remote = connectToTarget(request.target)
            try {
              local.getOutputStream().write("HTTP/1.1 200 Connection Established\r\n\r\n".toByteArray(HEADER_CHARSET))
              pipeBoth(local, remote, copyExecutor, idleTimeoutMs)
            } finally {
              closeOwned(remote)
            }
            return
          }

          val remote = if (upstream.protocol == "http") {
            connectPlainOwned(upstream.host, upstream.port)
          } else {
            connectViaSocks5(request.target)
          }
          try {
            val outboundHeader = if (upstream.protocol == "http") {
              headerWithHttpProxyAuthorization(header)
            } else {
              originHeaderForDirectRequest(header, request)
            }
            remote.getOutputStream().write(outboundHeader.toByteArray(HEADER_CHARSET))
            pipeBoth(local, remote, copyExecutor, idleTimeoutMs, request.contentLength)
          } finally {
            closeOwned(remote)
          }
        } catch (_: IOException) {
          try {
            writeProxyError(local.getOutputStream(), 502, "Proxy Error")
          } catch (_: IOException) {
          }
        } catch (_: IllegalArgumentException) {
          try {
            writeProxyError(local.getOutputStream(), 400, "Bad Request")
          } catch (_: IOException) {
          }
        }
      }
    } finally {
      synchronized(socketLock) {
        (socketOwnership as? SocketOwnership.Accepting)?.sockets?.remove(client)
      }
    }
  }

  private fun connectToTarget(target: ProxyTarget): Socket =
    if (upstream.protocol == "http") connectViaHttpProxy(target) else connectViaSocks5(target)

  private fun connectViaHttpProxy(target: ProxyTarget): Socket {
    val socket = connectPlainOwned(upstream.host, upstream.port)
    try {
      socket.soTimeout = 15_000
      val builder = StringBuilder()
      val authorityHost = if (target.host.contains(":")) "[" + target.host + "]" else target.host
      builder.append("CONNECT ").append(authorityHost).append(":").append(target.port).append(" HTTP/1.1\r\n")
      builder.append("Host: ").append(authorityHost).append(":").append(target.port).append("\r\n")
      httpProxyAuthorizationHeader()?.let { builder.append(it).append("\r\n") }
      builder.append("Proxy-Connection: Keep-Alive\r\n\r\n")
      socket.getOutputStream().write(builder.toString().toByteArray(HEADER_CHARSET))
      val response = readHeaderBlock(socket.getInputStream())
      val statusLine = response.lineSequence().firstOrNull().orEmpty()
      if (!isSuccessfulProxyConnectResponse(statusLine)) {
        throw IOException("HTTP proxy rejected CONNECT")
      }
      socket.soTimeout = 0
      return socket
    } catch (error: Exception) {
      closeOwned(socket)
      throw error
    }
  }

  private fun connectViaSocks5(target: ProxyTarget): Socket {
    val socket = connectPlainOwned(upstream.host, upstream.port)
    try {
      socket.soTimeout = 15_000
      val input = socket.getInputStream()
      val output = socket.getOutputStream()
      val hasAuth = !upstream.username.isNullOrEmpty() || !upstream.password.isNullOrEmpty()
      if (hasAuth) {
        output.write(byteArrayOf(0x05, 0x02, 0x00, 0x02))
      } else {
        output.write(byteArrayOf(0x05, 0x01, 0x00))
      }
      output.flush()
      val version = readByte(input)
      val method = readByte(input)
      if (version != 0x05) {
        throw IOException("Invalid SOCKS5 response")
      }
      if (method == 0x02) {
        sendSocks5Auth(output, input)
      } else if (method != 0x00) {
        throw IOException("SOCKS5 proxy rejected authentication")
      }
      sendSocks5Connect(output, target)
      val replyVersion = readByte(input)
      val replyCode = readByte(input)
      readByte(input)
      val addressType = readByte(input)
      if (replyVersion != 0x05 || replyCode != 0x00) {
        throw IOException("SOCKS5 connect failed")
      }
      consumeSocks5Address(input, addressType)
      readByte(input)
      readByte(input)
      socket.soTimeout = 0
      return socket
    } catch (error: Exception) {
      closeOwned(socket)
      throw error
    }
  }

  private fun sendSocks5Auth(output: OutputStream, input: InputStream) {
    val username = (upstream.username ?: "").toByteArray(Charsets.UTF_8)
    val password = (upstream.password ?: "").toByteArray(Charsets.UTF_8)
    if (username.size > 255 || password.size > 255) {
      throw IOException("SOCKS5 credentials are too long")
    }
    output.write(0x01)
    output.write(username.size)
    output.write(username)
    output.write(password.size)
    output.write(password)
    output.flush()
    val version = readByte(input)
    val status = readByte(input)
    if (version != 0x01 || status != 0x00) {
      throw IOException("SOCKS5 authentication failed")
    }
  }

  private fun sendSocks5Connect(output: OutputStream, target: ProxyTarget) {
    output.write(byteArrayOf(0x05, 0x01, 0x00))
    writeSocks5Address(output, target.host)
    output.write((target.port shr 8) and 0xff)
    output.write(target.port and 0xff)
    output.flush()
  }

  private fun writeSocks5Address(output: OutputStream, host: String) {
    val cleanHost = stripIpv6Brackets(host)
    if (IPV4_PATTERN.matches(cleanHost)) {
      output.write(0x01)
      cleanHost.split(".").forEach { part ->
        val octet = part.toInt()
        if (octet !in 0..255) {
          throw IOException("Invalid SOCKS5 IPv4 host")
        }
        output.write(octet)
      }
      return
    }
    if (cleanHost.contains(":")) {
      val address = InetAddress.getByName(cleanHost).address
      if (address.size == 16) {
        output.write(0x04)
        output.write(address)
        return
      }
    }
    val asciiHost = IDN.toASCII(cleanHost).toByteArray(Charsets.UTF_8)
    if (asciiHost.isEmpty() || asciiHost.size > 255) {
      throw IOException("Invalid SOCKS5 host")
    }
    output.write(0x03)
    output.write(asciiHost.size)
    output.write(asciiHost)
  }

  private fun consumeSocks5Address(input: InputStream, addressType: Int) {
    when (addressType) {
      0x01 -> repeat(4) { readByte(input) }
      0x03 -> repeat(readByte(input)) { readByte(input) }
      0x04 -> repeat(16) { readByte(input) }
      else -> throw IOException("Invalid SOCKS5 address type")
    }
  }

  private fun headerWithHttpProxyAuthorization(header: String): String {
    val lines = header.trimEnd().split("\r\n")
    val builder = StringBuilder()
    lines.forEachIndexed { index, line ->
      if (
        index == 0
        || (
          !line.startsWith("Proxy-Authorization:", ignoreCase = true)
          && !isPersistentConnectionHeader(line)
        )
      ) {
        builder.append(line).append("\r\n")
      }
    }
    httpProxyAuthorizationHeader()?.let { builder.append(it).append("\r\n") }
    builder.append("Connection: close\r\n")
    builder.append("Proxy-Connection: close\r\n")
    builder.append("\r\n")
    return builder.toString()
  }

  private fun originHeaderForDirectRequest(header: String, request: LocalProxyRequest): String {
    val requestPath = originRequestPath(request.requestTarget)
    val lines = header.trimEnd().split("\r\n")
    val builder = StringBuilder()
    builder.append(request.method).append(" ").append(requestPath).append(" ").append(request.version).append("\r\n")
    var hasHost = false
    lines.drop(1).forEach { line ->
      if (line.startsWith("Proxy-", ignoreCase = true) || isPersistentConnectionHeader(line)) {
        return@forEach
      }
      if (line.startsWith("Host:", ignoreCase = true)) {
        hasHost = true
      }
      builder.append(line).append("\r\n")
    }
    if (!hasHost) {
      builder.append("Host: ").append(request.target.host).append("\r\n")
    }
    builder.append("Connection: close\r\n")
    builder.append("\r\n")
    return builder.toString()
  }

  private fun isPersistentConnectionHeader(line: String): Boolean =
    line.startsWith("Connection:", ignoreCase = true)
      || line.startsWith("Keep-Alive:", ignoreCase = true)
      || line.startsWith("Proxy-Connection:", ignoreCase = true)

  private fun httpProxyAuthorizationHeader(): String? {
    val user = upstream.username ?: ""
    val pass = upstream.password ?: ""
    if (user.isEmpty() && pass.isEmpty()) {
      return null
    }
    val token = Base64.encodeToString((user + ":" + pass).toByteArray(Charsets.UTF_8), Base64.NO_WRAP)
    return "Proxy-Authorization: Basic " + token
  }

}

private val HEADER_CHARSET: Charset = Charsets.ISO_8859_1
private val IPV4_PATTERN = Regex("^\\d{1,3}(\\.\\d{1,3}){3}$")
private val HTTP_REQUEST_LINE_PATTERN = Regex("^([A-Za-z]+) ([^\\s]+) (HTTP/1\\.[01])$")
private val HTTP_HEADER_NAME_PATTERN = Regex("^[A-Za-z0-9_-]+$")

private val successfulProxyConnectStatus = Regex("""HTTP/1\.[01] 2[0-9]{2}(?: [^\r\n]*)?""")
internal fun isSuccessfulProxyConnectResponse(statusLine: String): Boolean = successfulProxyConnectStatus.matches(statusLine)

internal fun readHeaderBlock(input: InputStream): String {
  val buffer = ByteArrayOutputStream()
  var matched = 0
  while (buffer.size() < 64 * 1024) {
    val value = input.read()
    if (value < 0) {
      throw EOFException("Connection closed")
    }
    buffer.write(value)
    matched = when {
      matched == 0 && value == '\r'.code -> 1
      matched == 1 && value == '\n'.code -> 2
      matched == 2 && value == '\r'.code -> 3
      matched == 3 && value == '\n'.code -> 4
      value == '\r'.code -> 1
      else -> 0
    }
    if (matched == 4) {
      return buffer.toString(HEADER_CHARSET.name())
    }
  }
  throw IOException("HTTP header too large")
}

private fun readByte(input: InputStream): Int {
  val value = input.read()
  if (value < 0) {
    throw EOFException("Connection closed")
  }
  return value
}

internal fun parseLocalProxyRequest(header: String): LocalProxyRequest {
  if (!header.endsWith("\r\n\r\n")) {
    throw IllegalArgumentException("Incomplete proxy request")
  }
  val lines = header.removeSuffix("\r\n\r\n").split("\r\n")
  val match = HTTP_REQUEST_LINE_PATTERN.matchEntire(lines.firstOrNull().orEmpty())
    ?: throw IllegalArgumentException("Invalid proxy request line")
  val method = match.groupValues[1].uppercase(Locale.US)
  val requestTarget = match.groupValues[2]
  val version = match.groupValues[3]
  val headerLines = lines.drop(1)
  val hostHeader = singleHostHeader(headerLines)
  var contentLength = 0L
  val target = if (method == "CONNECT") {
    val connectTarget = parseStrictAuthority(requestTarget, 443, requireExplicitPort = true)
    if (parseStrictAuthority(hostHeader, 443, requireExplicitPort = false) != connectTarget) {
      throw IllegalArgumentException("CONNECT target and Host differ")
    }
    connectTarget
  } else {
    contentLength = fixedRequestContentLength(headerLines)
    val uri = try {
      URI(requestTarget)
    } catch (error: Exception) {
      throw IllegalArgumentException("Invalid HTTP proxy target", error)
    }
    if (
      !uri.scheme.equals("http", ignoreCase = true)
      || uri.rawAuthority.isNullOrBlank()
      || uri.rawUserInfo != null
      || uri.rawAuthority.contains("@")
      || uri.rawFragment != null
    ) {
      throw IllegalArgumentException("Only absolute HTTP proxy targets are allowed")
    }
    val targetHost = uri.host ?: throw IllegalArgumentException("HTTP target host is missing")
    val httpTarget = ProxyTarget(normalizePublicTargetHost(targetHost), if (uri.port == -1) 80 else uri.port)
    if (httpTarget.port != 80) {
      throw IllegalArgumentException("Plain HTTP proxy target must use port 80")
    }
    if (parseStrictAuthority(hostHeader, 80, requireExplicitPort = false) != httpTarget) {
      throw IllegalArgumentException("HTTP target and Host differ")
    }
    httpTarget
  }
  return LocalProxyRequest(method, requestTarget, version, target, contentLength)
}

private fun fixedRequestContentLength(lines: List<String>): Long {
  var contentLength: String? = null
  for (line in lines) {
    val separator = line.indexOf(':')
    val name = line.substring(0, separator)
    val value = line.substring(separator + 1).trim()
    if (name.equals("Transfer-Encoding", ignoreCase = true)) {
      throw IllegalArgumentException("Transfer-Encoding is not allowed")
    }
    if (name.equals("Content-Length", ignoreCase = true)) {
      if (contentLength != null) {
        throw IllegalArgumentException("Multiple Content-Length headers are not allowed")
      }
      contentLength = value
    }
  }
  val value = contentLength ?: return 0
  if (value.isEmpty() || !value.all(Char::isDigit)) {
    throw IllegalArgumentException("Invalid Content-Length")
  }
  return value.toLongOrNull()
    ?: throw IllegalArgumentException("Invalid Content-Length")
}

private fun singleHostHeader(lines: List<String>): String {
  val hosts = mutableListOf<String>()
  for (line in lines) {
    val separator = line.indexOf(':')
    if (separator <= 0 || !HTTP_HEADER_NAME_PATTERN.matches(line.substring(0, separator))) {
      throw IllegalArgumentException("Invalid proxy header")
    }
    val value = line.substring(separator + 1).trim()
    if (value.any { character ->
        (character.code < 0x20 && character != '\t') || character.code == 0x7f
      }) {
      throw IllegalArgumentException("Invalid proxy header value")
    }
    if (line.substring(0, separator).equals("Host", ignoreCase = true)) {
      hosts.add(value)
    }
  }
  if (hosts.size != 1) {
    throw IllegalArgumentException("Exactly one Host header is required")
  }
  return hosts.single()
}

private fun parseStrictAuthority(
  value: String,
  expectedPort: Int,
  requireExplicitPort: Boolean
): ProxyTarget {
  if (
    value.isBlank()
    || value != value.trim()
    || value.contains("@")
    || value.any { it.code <= 0x20 || it.code == 0x7f }
  ) {
    throw IllegalArgumentException("Invalid proxy authority")
  }
  val (host, portText) = if (value.startsWith("[")) {
    val close = value.indexOf(']')
    if (close <= 1 || value.indexOf(']', close + 1) >= 0) {
      throw IllegalArgumentException("Invalid IPv6 authority")
    }
    val remainder = value.substring(close + 1)
    if (remainder.isNotEmpty() && !remainder.startsWith(":")) {
      throw IllegalArgumentException("Invalid IPv6 authority")
    }
    value.substring(1, close) to remainder.removePrefix(":").ifEmpty { null }
  } else {
    val firstColon = value.indexOf(':')
    val lastColon = value.lastIndexOf(':')
    if (firstColon != lastColon) {
      throw IllegalArgumentException("IPv6 authorities must use brackets")
    }
    if (firstColon < 0) value to null else value.substring(0, firstColon) to value.substring(firstColon + 1)
  }
  if (requireExplicitPort && portText == null) {
    throw IllegalArgumentException("Proxy authority port is required")
  }
  val port = portText?.takeIf { it.isNotEmpty() && it.all(Char::isDigit) }?.toIntOrNull()
    ?: if (portText == null) expectedPort else throw IllegalArgumentException("Invalid proxy authority port")
  if (port != expectedPort) {
    throw IllegalArgumentException("Proxy authority port is not allowed")
  }
  return ProxyTarget(normalizePublicTargetHost(host), port)
}

private fun normalizePublicTargetHost(host: String): String {
  val clean = stripIpv6Brackets(host)
  if (
    clean.isBlank()
    || clean != clean.trim()
    || clean.contains("@")
    || clean.contains("%")
    || clean.any { it.code <= 0x20 || it.code == 0x7f }
  ) {
    throw IllegalArgumentException("Invalid proxy target host")
  }
  val literal = when {
    IPV4_PATTERN.matches(clean) -> {
      val parts = clean.split(".")
      if (parts.any { part -> part.length > 1 && part.startsWith("0") }) {
        throw IllegalArgumentException("Non-canonical IPv4 target")
      }
      val octets = parts.map { part ->
        part.toIntOrNull()?.takeIf { it in 0..255 }
          ?: throw IllegalArgumentException("Invalid IPv4 target")
      }
      InetAddress.getByAddress(octets.map(Int::toByte).toByteArray())
    }
    clean.all { it.isDigit() || it == '.' } ->
      throw IllegalArgumentException("Invalid IPv4 target")
    clean.contains(":") -> try {
      InetAddress.getByName(clean)
    } catch (error: Exception) {
      throw IllegalArgumentException("Invalid IPv6 target", error)
    }
    else -> null
  }
  if (literal != null) {
    val bytes = literal.address
    val hasIpv4CompatiblePrefix =
      bytes.size == 16 && (0 until 12).all { index -> bytes[index] == 0.toByte() }
    val hasIpv4MappedPrefix =
      bytes.size == 16
        && (0 until 10).all { index -> bytes[index] == 0.toByte() }
        && bytes[10] == 0xff.toByte()
        && bytes[11] == 0xff.toByte()
    val isIpv4EmbeddedIpv6 = clean.contains(":") && (
      bytes.size == 4
        || hasIpv4CompatiblePrefix
        || hasIpv4MappedPrefix
      )
    if (isIpv4EmbeddedIpv6) {
      throw IllegalArgumentException("IPv4-embedded IPv6 proxy targets are not allowed")
    }
    val isUniqueLocalIpv6 = bytes.size == 16 && (bytes[0].toInt() and 0xfe) == 0xfc
    if (
      literal.isAnyLocalAddress
      || literal.isLoopbackAddress
      || literal.isSiteLocalAddress
      || literal.isLinkLocalAddress
      || literal.isMulticastAddress
      || isUniqueLocalIpv6
    ) {
      throw IllegalArgumentException("Local or private proxy targets are not allowed")
    }
    return clean.lowercase(Locale.US)
  }
  val ascii = try {
    IDN.toASCII(clean, IDN.USE_STD3_ASCII_RULES).lowercase(Locale.US).removeSuffix(".")
  } catch (error: Exception) {
    throw IllegalArgumentException("Invalid proxy target host", error)
  }
  if (
    ascii.isBlank()
    || ascii.length > 253
    || looksLikeNonCanonicalIpv4(ascii)
    || ascii == "localhost"
    || ascii.endsWith(".localhost")
    || ascii.split(".").any { label ->
      label.isEmpty() || label.length > 63 || label.startsWith("-") || label.endsWith("-")
    }
  ) {
    throw IllegalArgumentException("Invalid proxy target host")
  }
  return ascii
}

private fun looksLikeNonCanonicalIpv4(host: String): Boolean {
  val parts = host.split(".")
  return parts.size in 1..4
    && parts.all { part ->
      part.matches(Regex("^\\d+$"))
        || part.matches(Regex("^0[xX][0-9A-Fa-f]+$"))
    }
}

private fun originRequestPath(requestTarget: String): String {
  return try {
    val uri = URI(requestTarget)
    val rawPath = if (uri.rawPath.isNullOrEmpty()) "/" else uri.rawPath
    if (uri.rawQuery.isNullOrEmpty()) rawPath else rawPath + "?" + uri.rawQuery
  } catch (_: Exception) {
    requestTarget.ifBlank { "/" }
  }
}

private fun writeProxyError(output: OutputStream, status: Int, message: String) {
  val body = message.toByteArray(Charsets.UTF_8)
  val header = "HTTP/1.1 " + status + " " + message + "\r\nConnection: close\r\nContent-Length: " + body.size + "\r\n\r\n"
  output.write(header.toByteArray(HEADER_CHARSET))
  output.write(body)
}

internal fun pipeBoth(
  left: Socket,
  right: Socket,
  executor: ExecutorService,
  idleTimeoutMs: Int,
  leftByteLimit: Long? = null
) {
  right.use { remote ->
    val idleDeadline = TunnelIdleDeadline(idleTimeoutMs)
    val latch = CountDownLatch(2)
    fun closeTunnel() {
      try {
        left.close()
      } catch (_: IOException) {
      }
      try {
        remote.close()
      } catch (_: IOException) {
      }
    }
    fun submitCopy(copy: () -> Unit) {
      try {
        executor.execute {
          try {
            copy()
          } catch (_: SocketTimeoutException) {
            closeTunnel()
          } catch (_: IOException) {
            closeTunnel()
          } finally {
            latch.countDown()
          }
        }
      } catch (_: RejectedExecutionException) {
        closeTunnel()
        latch.countDown()
      }
    }
    submitCopy {
      copySocket(left, remote, idleDeadline, leftByteLimit)
    }
    submitCopy {
      copySocket(remote, left, idleDeadline)
    }
    try {
      while (latch.count > 0) {
        val waitTimeoutMs = idleDeadline.remainingTimeoutMs()
        if (latch.await(waitTimeoutMs.toLong(), TimeUnit.MILLISECONDS)) break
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
      if (now <= previous || lastActivityNanos.compareAndSet(previous, now)) {
        return
      }
    }
  }

  @Throws(SocketTimeoutException::class)
  fun remainingTimeoutMs(): Int {
    val elapsedNanos = System.nanoTime() - lastActivityNanos.get()
    val remainingNanos = timeoutNanos - elapsedNanos
    if (remainingNanos <= 0) {
      throw SocketTimeoutException("Proxy tunnel idle timeout")
    }
    return ((remainingNanos + 999_999L) / 1_000_000L)
      .coerceIn(1L, Int.MAX_VALUE.toLong())
      .toInt()
  }
}

@Throws(IOException::class)
private fun copySocket(
  inputSocket: Socket,
  outputSocket: Socket,
  idleDeadline: TunnelIdleDeadline,
  byteLimit: Long? = null
) {
  val input = inputSocket.getInputStream()
  val output = outputSocket.getOutputStream()
  try {
    val buffer = ByteArray(16 * 1024)
    var remaining = byteLimit
    while (remaining == null || remaining > 0) {
      val read = try {
        inputSocket.soTimeout = idleDeadline.remainingTimeoutMs()
        input.read(
          buffer,
          0,
          remaining?.coerceAtMost(buffer.size.toLong())?.toInt() ?: buffer.size
        )
      } catch (_: SocketTimeoutException) {
        inputSocket.soTimeout = idleDeadline.remainingTimeoutMs()
        continue
      }
      if (read < 0) {
        if (remaining != null) {
          throw EOFException("Request body ended before Content-Length")
        }
        break
      }
      if (read == 0) continue
      idleDeadline.recordActivity()
      output.write(buffer, 0, read)
      output.flush()
      if (remaining != null) {
        remaining -= read
      }
    }
  } finally {
    // Content-Length completes an HTTP request; keep its socket open for the response.
    if (byteLimit == null) {
      try {
        outputSocket.shutdownOutput()
      } catch (_: IOException) {
      }
    }
  }
}

private fun stripIpv6Brackets(host: String): String =
  if (host.startsWith("[") && host.endsWith("]")) host.substring(1, host.length - 1) else host

private fun isLocalDevHost(host: String): Boolean {
  val clean = stripIpv6Brackets(host).lowercase(Locale.US)
  return clean == "localhost"
    || clean.endsWith(".localhost")
    || clean == "::1"
    || clean == "10.0.2.2"
    || (clean.startsWith("127.") && IPV4_PATTERN.matches(clean))
}
