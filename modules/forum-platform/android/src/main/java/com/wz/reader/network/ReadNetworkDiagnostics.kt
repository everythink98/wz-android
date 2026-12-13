package com.wz.reader

import android.os.SystemClock
import android.system.ErrnoException
import android.system.OsConstants
import java.io.IOException
import java.net.InetAddress
import java.net.Inet4Address
import java.net.Inet6Address
import java.net.InetSocketAddress
import java.net.Proxy
import java.net.SocketException
import java.net.SocketTimeoutException
import java.util.Locale
import java.util.ArrayDeque
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.TimeUnit
import android.util.Log
import okhttp3.ConnectionPool
import okhttp3.Call
import okhttp3.Connection
import okhttp3.Dispatcher
import okhttp3.EventListener
import okhttp3.Handshake
import okhttp3.HttpUrl
import okhttp3.Interceptor
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response

internal const val NETWORK_PROXY_LOG_TAG = "WzNetworkProxy"

internal data class ReadNetworkDiagnosticEvent(
  val timeMs: Long,
  val fields: Map<String, Any>
)

internal object ReadNetworkDiagnostics {
  private const val MAX_EVENTS = 512
  private val lock = Any()
  private val events = ArrayDeque<ReadNetworkDiagnosticEvent>()

  fun record(fields: Map<String, Any>) {
    val event = ReadNetworkDiagnosticEvent(System.currentTimeMillis(), fields)
    DiagnosticJournal.recordNetwork(event.timeMs, fields)
    synchronized(lock) {
      events.addLast(event)
      while (events.size > MAX_EVENTS) events.removeFirst()
    }
    Log.i(
      NETWORK_PROXY_LOG_TAG,
      "read-network " + fields.entries.joinToString(" ") { entry -> entry.key + "=" + entry.value }
    )
  }

  fun snapshot(): List<ReadNetworkDiagnosticEvent> = synchronized(lock) { events.toList() }
}

internal fun opaqueNetworkIdentity(value: Any): String =
  Integer.toHexString(System.identityHashCode(value))

internal enum class ImageRequestPurpose { SVG_PROBE, IMAGE_SAVE }

internal data class RequestDiagnosticTag(val appSessionId: String, val traceId: String, val requestId: String) {
  fun fields(): Map<String, Any> = mapOf("appSessionId" to appSessionId, "traceId" to traceId, "requestId" to requestId)
}

private object DiagnosticIds {
  val session = Regex("session-[a-z0-9]{1,16}-[a-z0-9]{1,16}")
  val trace = Regex("trace-[1-9][0-9]{0,9}")
  val request = Regex("request-[1-9][0-9]{0,9}")
  val media = Regex("media-[1-9][0-9]{0,9}")
}

internal fun requestDiagnosticTag(request: Request): RequestDiagnosticTag? {
  request.tag(RequestDiagnosticTag::class.java)?.let { return it }
  val session = request.header("X-WZ-Diagnostic-Session")?.takeIf(DiagnosticIds.session::matches) ?: return null
  val trace = request.header("X-WZ-Diagnostic-Trace")?.takeIf(DiagnosticIds.trace::matches) ?: return null
  val requestId = request.header("X-WZ-Diagnostic-Request")?.takeIf(DiagnosticIds.request::matches) ?: return null
  return RequestDiagnosticTag(session, trace, requestId)
}

internal class RequestDiagnosticInterceptor : Interceptor {
  override fun intercept(chain: Interceptor.Chain): Response {
    val request = chain.request()
    val requestTag = requestDiagnosticTag(request)
    val source = readNetworkDiagnosticSource(request)
    val imageTag = request.tag(ImageDiagnosticTag::class.java)
    if (source != null || requestTag != null || imageTag != null) {
      ReadNetworkDiagnostics.record(linkedMapOf<String, Any>(
        "operation" to "request", "phase" to "request-config",
        "source" to (source ?: "anonymous"), "callId" to opaqueNetworkIdentity(chain.call()),
        "connectTimeoutMs" to chain.connectTimeoutMillis(), "readTimeoutMs" to chain.readTimeoutMillis(),
        "writeTimeoutMs" to chain.writeTimeoutMillis(),
        "callTimeoutMs" to TimeUnit.NANOSECONDS.toMillis(chain.call().timeout().timeoutNanos())
      ).apply { requestTag?.let { putAll(it.fields()) }; imageTag?.let { putAll(it.fields()) } })
    }
    return chain.proceed(request.newBuilder()
      .removeHeader("X-WZ-Diagnostic-Session")
      .removeHeader("X-WZ-Diagnostic-Trace")
      .removeHeader("X-WZ-Diagnostic-Request")
      .tag(RequestDiagnosticTag::class.java, requestTag)
      .build())
  }
}

private fun socketFailureFields(error: IOException): Map<String, Any> {
  val causes = generateSequence<Throwable>(error) { it.cause }.take(8).toList()
  val errno = causes.filterIsInstance<ErrnoException>().firstOrNull()?.let { cause ->
    when (cause.errno) {
      OsConstants.ECONNRESET -> "ECONNRESET"
      OsConstants.ECONNABORTED -> "ECONNABORTED"
      OsConstants.EBADF -> "EBADF"
      OsConstants.ENOTCONN -> "ENOTCONN"
      OsConstants.ECONNREFUSED -> "ECONNREFUSED"
      OsConstants.ENETUNREACH -> "ENETUNREACH"
      OsConstants.EHOSTUNREACH -> "EHOSTUNREACH"
      OsConstants.ETIMEDOUT -> "ETIMEDOUT"
      OsConstants.EPIPE -> "EPIPE"
      else -> "other"
    }
  }
  val failure = when (errno) {
    "ECONNRESET" -> "reset"
    "ECONNABORTED" -> "aborted"
    "EBADF", "ENOTCONN" -> "closed"
    "ECONNREFUSED" -> "refused"
    "ENETUNREACH", "EHOSTUNREACH" -> "unreachable"
    "ETIMEDOUT" -> "timeout"
    "EPIPE" -> "broken_pipe"
    "other" -> "other"
    else -> causes.firstNotNullOfOrNull { cause ->
      if (cause is SocketTimeoutException) "timeout"
      else if (cause is SocketException) {
        // Inspect only fixed system phrases; never retain an exception's free text.
        val message = cause.message.orEmpty().lowercase(Locale.US)
        when {
          message.contains("connection reset") || message.contains("econnreset") -> "reset"
          message.contains("connection abort") || message.contains("econnaborted") -> "aborted"
          message.contains("socket closed") || message.contains("socket is closed") || message.contains("ebadf") || message.contains("enotconn") -> "closed"
          message.contains("connection refused") || message.contains("econnrefused") -> "refused"
          message.contains("network is unreachable") || message.contains("no route to host") || message.contains("enetunreach") || message.contains("ehostunreach") -> "unreachable"
          message.contains("timed out") || message.contains("etimedout") -> "timeout"
          message.contains("broken pipe") || message.contains("epipe") -> "broken_pipe"
          else -> null
        }
      } else null
    } ?: "other"
  }
  return buildMap { put("socketFailure", failure); errno?.let { put("socketErrno", it) } }
}

internal data class ImageDiagnosticTag(
  val traceId: String?, val mediaRef: String?, val sessionId: String?, val consumer: String
) {
  fun fields(): Map<String, Any> = buildMap {
    put("imageConsumer", consumer)
    traceId?.let { put("imageTraceId", it) }
    mediaRef?.let { put("mediaRef", it) }
    sessionId?.let { put("imageSessionId", it) }
  }
}

internal fun imageDiagnosticRequest(request: Request, imageLane: Boolean): Request {
  val metadata = request.tag(ImageDiagnosticTag::class.java)
  val tag = ImageDiagnosticTag(
    (metadata?.traceId ?: request.header("X-WZ-Image-Trace"))?.takeIf(DiagnosticIds.trace::matches),
    (metadata?.mediaRef ?: request.header("X-WZ-Image-Ref"))?.takeIf(DiagnosticIds.media::matches),
    (metadata?.sessionId ?: request.header("X-WZ-Image-Session"))?.takeIf(DiagnosticIds.session::matches),
    when (request.tag(ImageRequestPurpose::class.java)) {
      ImageRequestPurpose.SVG_PROBE -> "svg-probe"
      ImageRequestPurpose.IMAGE_SAVE -> "save-image"
      else -> if (imageLane) "glide" else "fresco"
    }
  )
  return request.newBuilder()
    .removeHeader("X-WZ-Image-Trace").removeHeader("X-WZ-Image-Ref").removeHeader("X-WZ-Image-Session")
    .tag(ImageDiagnosticTag::class.java, tag).build()
}

internal fun imageNetworkFailure(error: Throwable, canceled: Boolean = false): String {
  var cause: Throwable? = error
  repeat(8) {
    if (cause is RejectedExecutionException ||
      (cause is java.io.InterruptedIOException && cause?.message == "executor rejected")) return "executor_rejected"
    cause = cause?.cause
  }
  return when {
    error is java.net.SocketTimeoutException || error is java.io.InterruptedIOException && error.message == "timeout" -> "timeout"
    canceled -> "canceled"
    error is javax.net.ssl.SSLException -> "tls_error"
    error is java.net.UnknownHostException -> "dns_error"
    error is IOException -> "network_error"
    else -> "unknown"
  }
}

private fun readNetworkDiagnosticSource(request: Request): String? {
  val tagged = request.header(FORUM_MEDIA_SOURCE_HEADER)
    ?: request.tag(ForumMediaRequestTag::class.java)?.source
  if (tagged == "nodeseek" || tagged == "linuxdo" || tagged == "yaohuo" || tagged == "v2ex") {
    return tagged
  }
  val host = request.url.host.lowercase(Locale.US)
  return when {
    host == "nodeseek.com" || host.endsWith(".nodeseek.com") -> "nodeseek"
    host == "linux.do" || host.endsWith(".linux.do") -> "linuxdo"
    host == "yaohuo.me" || host.endsWith(".yaohuo.me") -> "yaohuo"
    host == "v2ex.com" || host.endsWith(".v2ex.com") -> "v2ex"
    else -> null
  }
}

private fun readNetworkAddressFamily(address: InetAddress?): String = when (address) {
  is Inet4Address -> "ipv4"
  is Inet6Address -> "ipv6"
  else -> "unknown"
}

private fun readNetworkAddressFamilies(addresses: List<InetAddress>): String =
  addresses.map(::readNetworkAddressFamily).distinct().sorted().joinToString(",").ifEmpty { "unknown" }

private open class ForwardingReadNetworkEventListener(
  private val delegate: EventListener
) : EventListener() {
  override fun callStart(call: Call) = delegate.callStart(call)
  override fun proxySelectStart(call: Call, url: HttpUrl) = delegate.proxySelectStart(call, url)
  override fun proxySelectEnd(call: Call, url: HttpUrl, proxies: List<Proxy>) =
    delegate.proxySelectEnd(call, url, proxies)
  override fun dnsStart(call: Call, domainName: String) = delegate.dnsStart(call, domainName)
  override fun dnsEnd(call: Call, domainName: String, inetAddressList: List<InetAddress>) =
    delegate.dnsEnd(call, domainName, inetAddressList)
  override fun connectStart(call: Call, inetSocketAddress: InetSocketAddress, proxy: Proxy) =
    delegate.connectStart(call, inetSocketAddress, proxy)
  override fun secureConnectStart(call: Call) = delegate.secureConnectStart(call)
  override fun secureConnectEnd(call: Call, handshake: Handshake?) = delegate.secureConnectEnd(call, handshake)
  override fun connectEnd(
    call: Call,
    inetSocketAddress: InetSocketAddress,
    proxy: Proxy,
    protocol: Protocol?
  ) = delegate.connectEnd(call, inetSocketAddress, proxy, protocol)
  override fun connectFailed(
    call: Call,
    inetSocketAddress: InetSocketAddress,
    proxy: Proxy,
    protocol: Protocol?,
    ioe: IOException
  ) = delegate.connectFailed(call, inetSocketAddress, proxy, protocol, ioe)
  override fun connectionAcquired(call: Call, connection: Connection) = delegate.connectionAcquired(call, connection)
  override fun connectionReleased(call: Call, connection: Connection) = delegate.connectionReleased(call, connection)
  override fun requestHeadersStart(call: Call) = delegate.requestHeadersStart(call)
  override fun requestHeadersEnd(call: Call, request: Request) = delegate.requestHeadersEnd(call, request)
  override fun requestBodyStart(call: Call) = delegate.requestBodyStart(call)
  override fun requestBodyEnd(call: Call, byteCount: Long) = delegate.requestBodyEnd(call, byteCount)
  override fun requestFailed(call: Call, ioe: IOException) = delegate.requestFailed(call, ioe)
  override fun responseHeadersStart(call: Call) = delegate.responseHeadersStart(call)
  override fun responseHeadersEnd(call: Call, response: Response) = delegate.responseHeadersEnd(call, response)
  override fun responseBodyStart(call: Call) = delegate.responseBodyStart(call)
  override fun responseBodyEnd(call: Call, byteCount: Long) = delegate.responseBodyEnd(call, byteCount)
  override fun responseFailed(call: Call, ioe: IOException) = delegate.responseFailed(call, ioe)
  override fun callEnd(call: Call) = delegate.callEnd(call)
  override fun callFailed(call: Call, ioe: IOException) = delegate.callFailed(call, ioe)
  override fun canceled(call: Call) = delegate.canceled(call)
  override fun satisfactionFailure(call: Call, response: Response) = delegate.satisfactionFailure(call, response)
  override fun cacheHit(call: Call, response: Response) = delegate.cacheHit(call, response)
  override fun cacheMiss(call: Call) = delegate.cacheMiss(call)
  override fun cacheConditionalHit(call: Call, cachedResponse: Response) =
    delegate.cacheConditionalHit(call, cachedResponse)
}

private class ReadNetworkEventListener(
  delegate: EventListener,
  private val generation: Long,
  private val lane: String,
  private val clientIdentity: Any,
  private val connectionPool: ConnectionPool,
  private val dispatcher: Dispatcher,
  private val call: Call,
  private val mediaHealth: MediaConnectionHealth?
) : ForwardingReadNetworkEventListener(delegate) {
  private val startedAt = SystemClock.elapsedRealtime()
  private val source = readNetworkDiagnosticSource(call.request())
  private val requestTag = requestDiagnosticTag(call.request())
  private var acquiredConnection: Connection? = null
  private var headerWriteTimeout: okio.AsyncTimeout? = null

  private fun record(phase: String, extra: Map<String, Any> = emptyMap()) {
    val imageTag = call.request().tag(ImageDiagnosticTag::class.java)
    val safeSource = source
    if (safeSource == null && imageTag == null && requestTag == null) return
    ReadNetworkDiagnostics.record(
      linkedMapOf<String, Any>(
        "operation" to "request",
        "phase" to phase,
        "generation" to generation,
        "source" to (safeSource ?: "anonymous"),
        "lane" to lane,
        "method" to call.request().method,
        "callId" to opaqueNetworkIdentity(call),
        "clientId" to opaqueNetworkIdentity(clientIdentity),
        "poolId" to opaqueNetworkIdentity(connectionPool),
        "dispatcherId" to opaqueNetworkIdentity(dispatcher),
        "elapsedMs" to (SystemClock.elapsedRealtime() - startedAt),
        "queuedCount" to dispatcher.queuedCallsCount(),
        "runningCount" to dispatcher.runningCallsCount()
      ).apply {
        requestTag?.let { putAll(it.fields()) }
        imageTag?.let { putAll(it.fields()) }
        putAll(extra)
        if (phase.endsWith("-failed") && call.isCanceled()) put("outcome", "canceled")
      }
    )
  }

  override fun callStart(call: Call) {
    super.callStart(call)
    record("call-start", mapOf("callTimeoutMs" to TimeUnit.NANOSECONDS.toMillis(call.timeout().timeoutNanos())))
  }

  override fun dnsStart(call: Call, domainName: String) {
    super.dnsStart(call, domainName)
    record("dns-start")
  }

  override fun dnsEnd(call: Call, domainName: String, inetAddressList: List<InetAddress>) {
    super.dnsEnd(call, domainName, inetAddressList)
    record("dns-end", mapOf("addressFamily" to readNetworkAddressFamilies(inetAddressList)))
  }

  override fun connectStart(call: Call, inetSocketAddress: InetSocketAddress, proxy: Proxy) {
    super.connectStart(call, inetSocketAddress, proxy)
    record(
      "connect-start",
      mapOf(
        "addressFamily" to readNetworkAddressFamily(inetSocketAddress.address),
        "proxyType" to proxy.type().name.lowercase(Locale.US)
      )
    )
  }

  override fun secureConnectStart(call: Call) {
    super.secureConnectStart(call)
    record("tls-start")
  }

  override fun secureConnectEnd(call: Call, handshake: Handshake?) {
    super.secureConnectEnd(call, handshake)
    record("tls-end", mapOf("tlsVersion" to (handshake?.tlsVersion?.javaName ?: "unknown")))
  }

  override fun connectEnd(
    call: Call,
    inetSocketAddress: InetSocketAddress,
    proxy: Proxy,
    protocol: Protocol?
  ) {
    super.connectEnd(call, inetSocketAddress, proxy, protocol)
    record(
      "connect-end",
      mapOf(
        "addressFamily" to readNetworkAddressFamily(inetSocketAddress.address),
        "protocol" to (protocol?.toString() ?: "unknown")
      )
    )
  }

  override fun connectFailed(
    call: Call,
    inetSocketAddress: InetSocketAddress,
    proxy: Proxy,
    protocol: Protocol?,
    ioe: IOException
  ) {
    super.connectFailed(call, inetSocketAddress, proxy, protocol, ioe)
    record(
      "connect-failed",
      mapOf(
        "addressFamily" to readNetworkAddressFamily(inetSocketAddress.address),
        "protocol" to (protocol?.toString() ?: "unknown"),
        "errorType" to ioe.javaClass.simpleName
      ) + socketFailureFields(ioe)
    )
  }

  override fun connectionAcquired(call: Call, connection: Connection) {
    super.connectionAcquired(call, connection)
    acquiredConnection = connection
    record(
      "connection-acquired",
      buildMap {
        put("connectionId", opaqueNetworkIdentity(connection))
        put("addressFamily", readNetworkAddressFamily(connection.route().socketAddress.address))
        put("protocol", connection.protocol().toString())
        connection.socket().localPort.takeIf { it in 1..65535 }?.let { put("socketLocalPort", it) }
      }
    )
  }

  override fun connectionReleased(call: Call, connection: Connection) {
    super.connectionReleased(call, connection)
    headerWriteTimeout?.exit()
    headerWriteTimeout = null
    acquiredConnection = null
    record("connection-released", mapOf("connectionId" to opaqueNetworkIdentity(connection)))
  }

  override fun responseHeadersStart(call: Call) {
    super.responseHeadersStart(call)
    record("response-start")
  }

  override fun requestHeadersStart(call: Call) {
    super.requestHeadersStart(call)
    record("request-headers-start")
    acquiredConnection?.let { connection ->
      headerWriteTimeout = mediaHealth?.startHeaders(connection) {
        record("connection-write-stalled", mapOf("connectionId" to opaqueNetworkIdentity(connection)))
      }
    }
  }

  override fun requestHeadersEnd(call: Call, request: Request) {
    headerWriteTimeout?.exit()
    headerWriteTimeout = null
    super.requestHeadersEnd(call, request)
    record("request-headers-end", if (request.url.scheme == "https" && request.url.host == "linux.do" &&
      request.url.port == 443 && request.header("X-Requested-With") == "XMLHttpRequest")
      mapOf("hasDiscoursePresent" to (request.header("Discourse-Present") == "true")) else emptyMap())
  }

  override fun requestFailed(call: Call, ioe: IOException) {
    headerWriteTimeout?.exit()
    headerWriteTimeout = null
    super.requestFailed(call, ioe)
    record("request-failed", mapOf("errorType" to ioe.javaClass.simpleName) + socketFailureFields(ioe))
  }

  override fun responseHeadersEnd(call: Call, response: Response) {
    super.responseHeadersEnd(call, response)
    val mime = response.header("Content-Type")?.substringBefore(';')?.lowercase(Locale.US)
    val contentType = when {
      mime == "image/svg+xml" -> "svg"
      mime?.startsWith("image/") == true -> "image"
      mime == "text/html" -> "html"
      mime == null -> "unknown"
      else -> "other"
    }
    record("response-headers", mapOf("protocol" to response.protocol.toString(), "status" to response.code, "imageContentType" to contentType))
  }

  override fun responseBodyEnd(call: Call, byteCount: Long) {
    super.responseBodyEnd(call, byteCount)
    if (call.request().tag(ImageDiagnosticTag::class.java) != null) record("response-body-end", mapOf("byteCount" to byteCount))
  }

  override fun responseFailed(call: Call, ioe: IOException) {
    super.responseFailed(call, ioe)
    record("response-failed", mapOf("outcome" to "failure", "imageFailure" to "read_error") + socketFailureFields(ioe))
  }

  override fun callEnd(call: Call) {
    super.callEnd(call)
    record("call-end", mapOf("outcome" to "success"))
  }

  override fun callFailed(call: Call, ioe: IOException) {
    super.callFailed(call, ioe)
    record(
      "call-failed",
      mapOf(
        "outcome" to if (call.isCanceled()) "canceled" else "failure",
        "imageFailure" to imageNetworkFailure(ioe, call.isCanceled()),
        "errorType" to ioe.javaClass.simpleName
      ) + socketFailureFields(ioe)
    )
  }

  override fun canceled(call: Call) {
    super.canceled(call)
    record("call-canceled", mapOf("outcome" to "canceled"))
  }
}

internal class ReadNetworkEventListenerFactory(
  private val delegate: EventListener.Factory,
  private val generation: Long,
  private val lane: String,
  private val clientIdentity: Any,
  private val connectionPool: ConnectionPool,
  private val dispatcher: Dispatcher,
  private val mediaHealth: MediaConnectionHealth?
) : EventListener.Factory {
  override fun create(call: Call): EventListener = ReadNetworkEventListener(
    delegate.create(call),
    generation,
    lane,
    clientIdentity,
    connectionPool,
    dispatcher,
    call,
    mediaHealth
  )
}
