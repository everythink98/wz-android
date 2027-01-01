package com.wz.reader

import android.os.SystemClock
import android.system.ErrnoException
import android.system.OsConstants
import com.yuetan.net.Transport
import java.io.IOException
import java.io.InterruptedIOException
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
import okhttp3.ResponseBody.Companion.asResponseBody
import okio.Buffer
import okio.ForwardingSource
import okio.buffer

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
      buildString(128) {
        append("read-network")
        for ((key, value) in fields) append(' ').append(key).append('=').append(value)
      }
    )
  }

  fun snapshot(): List<ReadNetworkDiagnosticEvent> = synchronized(lock) { events.toList() }
}

internal fun opaqueNetworkIdentity(value: Any): String =
  Integer.toHexString(System.identityHashCode(value))

internal enum class ImageRequestPurpose { SVG_PROBE, IMAGE_SAVE }

internal data class RequestDiagnosticTag(val appSessionId: String, val traceId: String, val requestId: String) {
  fun putFields(target: MutableMap<String, Any>) {
    target["appSessionId"] = appSessionId
    target["traceId"] = traceId
    target["requestId"] = requestId
  }
}

// System DNS runs on a worker. A canceled lookup may enter that worker after the
// caller stopped waiting. Freeze all intervals together and ignore late marks.
internal enum class GatewayStage(val field: String) {
  PREPARE("gatewayPrepareMs"), DNS_QUEUE("systemDnsQueueMs"), DNS("systemDnsMs"),
  ADMISSION("gatewayAdmissionMs"), EXECUTE("gatewayExecuteMs")
}

internal enum class GatewayCancelReason { NETWORK, ROUTE, CALLER, RETIRED, TRANSPORT, INTERRUPTED }

internal class GatewayTiming(private val nanoTime: () -> Long = System::nanoTime) {
  private var stage: GatewayStage? = GatewayStage.PREPARE
  private var started = nanoTime()
  private val spent = LongArray(GatewayStage.entries.size) { -1L }
  private var reused: Boolean? = null
  private var addressFamily: String? = null
  private var addressCount = 0
  private var proxyLoopback: Boolean? = null
  private var gatewayBudgetMs: Int? = null
  var upstream: GatewayUpstream? = null
  var transport: Transport.Timing? = null

  @Synchronized fun enter(next: GatewayStage?) {
    val index = stage?.ordinal ?: return
    val now = nanoTime()
    spent[index] = spent[index].coerceAtLeast(0L) + (now - started)
    started = now
    stage = next
  }

  // Candidates for the next hop (the proxy on a proxied route), not dial attempts.
  fun resolved(addresses: List<InetAddress>) {
    addressFamily = readNetworkAddressFamilies(addresses)
    addressCount = addresses.size
    if (upstream?.proxy?.let { it != Proxy.NO_PROXY } == true) {
      proxyLoopback = addresses.firstOrNull()?.isLoopbackAddress?.takeIf { local ->
        addresses.all { it.isLoopbackAddress == local }
      }
    }
  }

  fun executing(budgetMs: Int) {
    gatewayBudgetMs = budgetMs
    enter(GatewayStage.EXECUTE)
  }

  fun headers(connectionReused: Boolean) {
    enter(null)
    reused = connectionReused
  }

  fun record(tag: RequestDiagnosticTag?, call: Call, canceled: GatewayCancelReason?, failure: Transport.Failure? = null) {
    enter(null)
    val fields = linkedMapOf<String, Any>(
      "operation" to "request", "phase" to "gateway-exchange",
      "source" to (readNetworkDiagnosticSource(call.request()) ?: "anonymous"),
      "callId" to opaqueNetworkIdentity(call)
    )
    tag?.putFields(fields)
    call.request().tag(ImageDiagnosticTag::class.java)?.putFields(fields)
    upstream?.let {
      fields["proxyType"] = it.proxy.type().name.lowercase(Locale.ROOT)
      fields["routeMode"] = it.route.label
    }
    proxyLoopback?.let { fields["proxyLoopback"] = it }
    addressFamily?.let {
      fields["addressFamily"] = it
      fields["addressCount"] = addressCount
    }
    gatewayBudgetMs?.let { fields["gatewayBudgetMs"] = it }
    transport?.putTimingFields(fields)
    for (step in GatewayStage.entries) {
      val nanos = spent[step.ordinal]
      if (nanos >= 0) fields[step.field] = TimeUnit.NANOSECONDS.toMillis(nanos)
    }
    // Transport.execute returns at final headers. Its interval includes any TCP,
    // TLS and server waits. It does not measure a successful handshake alone.
    val connectionReused = reused
    if (connectionReused == null) failure?.putTransportFields(fields)
    when {
      connectionReused != null -> {
        fields["outcome"] = "success"
        fields["connectionReused"] = connectionReused
      }
      canceled != null -> {
        fields["outcome"] = "canceled"
        fields["cancelReason"] = canceled.name.lowercase(Locale.ROOT)
      }
      else -> fields["outcome"] = "failure"
    }
    ReadNetworkDiagnostics.record(fields)
  }
}

// Missing stages (e.g. TLS on a reused connection) differ from sub-ms stages.
private fun Transport.Timing.putTimingFields(fields: MutableMap<String, Any>) {
  fun observed(key: String, value: Long) {
    if (value >= 0) fields[key] = value
  }
  fields["transportPhase"] = phase.name.lowercase(Locale.ROOT)
  observed("transportQueueMs", queueMs)
  observed("tcpConnectMs", connectMs)
  observed("proxyHandshakeMs", proxyMs)
  observed("tlsHandshakeMs", tlsMs)
  observed("transportSendMs", sendMs)
  observed("responseWaitMs", headersMs)
  observed("dialRounds", dialRounds)
  observed("transportConnectionId", connectionId)
  observed("connectionRequestIndex", requestIndex)
  observed("streamsAtSubmit", siblings)
  observed("tcpRttStartUs", initialRttUs)
  observed("tcpRttEndUs", finalRttUs)
  observed("tcpRetransmits", retransmits)
  observed("tcpUnacked", unacked)
}

internal object DiagnosticIds {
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
      val fields = LinkedHashMap<String, Any>(16).apply {
        put("operation", "request"); put("phase", "request-config")
        put("source", source ?: "anonymous"); put("callId", opaqueNetworkIdentity(chain.call()))
        put("connectTimeoutMs", chain.connectTimeoutMillis()); put("readTimeoutMs", chain.readTimeoutMillis())
        put("writeTimeoutMs", chain.writeTimeoutMillis())
        put("callTimeoutMs", TimeUnit.NANOSECONDS.toMillis(chain.call().timeout().timeoutNanos()))
        requestTag?.putFields(this)
        imageTag?.putFields(this)
      }
      ReadNetworkDiagnostics.record(fields)
    }
    if (
      requestTag == null &&
      request.header("X-WZ-Diagnostic-Session") == null &&
      request.header("X-WZ-Diagnostic-Trace") == null &&
      request.header("X-WZ-Diagnostic-Request") == null
    ) return proceed(chain, request)
    return proceed(chain, request.newBuilder()
      .removeHeader("X-WZ-Diagnostic-Session")
      .removeHeader("X-WZ-Diagnostic-Trace")
      .removeHeader("X-WZ-Diagnostic-Request")
      .tag(RequestDiagnosticTag::class.java, requestTag)
      .build())
  }

  private fun proceed(chain: Interceptor.Chain, request: Request): Response {
    val response = chain.proceed(request)
    if (response.request.tag(GatewayPlan::class.java) == null) return response
    val listener = GatewayChain.listener(chain) as? ReadNetworkEventListener ?: return response
    return listener.gatewayResponse(response)
  }
}

// OkHttp 4.x reports its whole-call deadline as InterruptedIOException("timeout").
// Other interruptions (e.g. a canceled worker) are not a transport timeout.
internal fun Throwable.isNetworkTimeout(): Boolean =
  this is SocketTimeoutException || this is InterruptedIOException && message == "timeout"

// Gateway body reads report native failures directly. Keep diagnostic classification
// separate from the timeouts that authorize a retry in the resolver.
private fun Throwable.isDiagnosticTimeout(): Boolean =
  isNetworkTimeout() || this is Transport.Failure && code == "TIMEOUT"

// Never retain arbitrary native error text, even when wrapped by OkHttp.
internal val transportErrorCodes = setOf(
  "PROXY_IO", "PROXY_PROTOCOL", "PROXY_REJECTED", "TLS_ALPN", "TLS_ECH_UNSUPPORTED",
  "CONNECT_FAILED", "TLS_READ", "TLS_WRITE", "TLS_HANDSHAKE", "TLS_CERTIFICATE", "TLS_HOSTNAME",
  "TLS_ECH_CONFIG", "ECH_REJECTED", "ECH_REPEAT_REJECTION", "TIMEOUT", "BUSY"
)

private fun Transport.Failure.putTransportFields(target: MutableMap<String, Any>) {
  if (code in transportErrorCodes) target["transportError"] = code
  // Set conservatively before emitting HTTP headers. This is not proof of delivery.
  target["mayHaveSent"] = mayHaveSent
}

internal fun putSocketFailureFields(error: IOException, target: MutableMap<String, Any>) {
  var errno: String? = null
  var fallbackFailure: String? = null
  var cause: Throwable? = error
  var depth = 0
  while (cause != null && depth < 8) {
    if (cause is Transport.Failure) cause.putTransportFields(target)
    if (errno == null && cause is ErrnoException) {
      errno = when (cause.errno) {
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
      break
    }
    if (fallbackFailure == null) {
      fallbackFailure = when {
        cause.isDiagnosticTimeout() -> "timeout"
        cause is SocketException -> {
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
        }
        else -> null
      }
    }
    cause = cause.cause
    depth += 1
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
    else -> fallbackFailure ?: "other"
  }
  target["socketFailure"] = failure
  if (errno != null) target["socketErrno"] = errno
}

internal data class ImageDiagnosticTag(
  val traceId: String?, val mediaRef: String?, val sessionId: String?, val consumer: String
) {
  fun putFields(target: MutableMap<String, Any>) {
    target["imageConsumer"] = consumer
    traceId?.let { target["imageTraceId"] = it }
    mediaRef?.let { target["mediaRef"] = it }
    sessionId?.let { target["imageSessionId"] = it }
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

private fun IOException.diagnosticType() =
  if (dnsFailure() != null) "UnknownHostException" else javaClass.simpleName

internal fun imageNetworkFailure(error: Throwable, canceled: Boolean = false): String {
  var cause: Throwable? = error
  repeat(8) {
    if (cause is RejectedExecutionException ||
      (cause is java.io.InterruptedIOException && cause?.message == "executor rejected")) return "executor_rejected"
    cause = cause?.cause
  }
  return when {
    error.isDiagnosticTimeout() -> "timeout"
    canceled -> "canceled"
    error is javax.net.ssl.SSLException -> "tls_error"
    error.dnsFailure() != null -> "dns_error"
    error is IOException -> "network_error"
    else -> "unknown"
  }
}

private fun readNetworkDiagnosticSource(request: Request): String? {
  val tagged = forumMediaRequestSource(request)
  if (tagged in forumSites.sources) return tagged
  return forumSites.identify(request.url.host)
}

internal fun Request.cookieTransport(): String =
  if (tag(GatewayPlan::class.java) != null) "yuetan" else "okhttp"

internal val echHandshakeOutcomes = mapOf(
  "plain" to "noop", "accepted" to "success", "updated" to "success",
  "fallback" to "noop", "unsupported" to "noop", "config_timeout" to "noop"
)

internal fun recordEchHandshake(host: String, encrypted: Boolean) =
  recordEchHandshake(host, if (encrypted) "accepted" else "plain")

internal fun recordEchHandshake(host: String, status: String) {
  val source = forumSites.identify(host) ?: return
  val normalized = status.lowercase(Locale.ROOT)
  val outcome = echHandshakeOutcomes[normalized] ?: return
  ReadNetworkDiagnostics.record(mapOf(
    "operation" to "request", "phase" to "ech-end", "source" to source,
    "echStatus" to normalized, "outcome" to outcome
  ))
}

private fun readNetworkAddressFamily(address: InetAddress?): String = when (address) {
  is Inet4Address -> "ipv4"
  is Inet6Address -> "ipv6"
  else -> "unknown"
}

private fun readNetworkAddressFamilies(addresses: List<InetAddress>): String {
  var mask = 0
  for (address in addresses) {
    mask = mask or when (address) {
      is Inet4Address -> 1
      is Inet6Address -> 2
      else -> 4
    }
  }
  return when (mask) {
    1 -> "ipv4"
    2 -> "ipv6"
    3 -> "ipv4,ipv6"
    5 -> "ipv4,unknown"
    6 -> "ipv6,unknown"
    7 -> "ipv4,ipv6,unknown"
    else -> "unknown"
  }
}

private class ReadNetworkEventListener(
  private val delegate: EventListener,
  private val generation: Long,
  private val lane: String,
  private val clientId: String,
  private val poolId: String,
  private val dispatcherId: String,
  private val dispatcher: Dispatcher,
  private val call: Call,
  private val mediaHealth: MediaConnectionHealth
) : EventListener() {
  private val startedAt = SystemClock.elapsedRealtime()
  private val callId = opaqueNetworkIdentity(call)
  private val method = call.request().method
  // These external services are not forum cookie or authorization origins.
  private val storeResource = when (call.request().url.host) {
    "api1.ldcstore.com" -> "store-auth"
    "api2.ldcstore.com" -> "store-api"
    else -> null
  }
  private val source = if (storeResource != null) "linuxdo" else readNetworkDiagnosticSource(call.request())
  private val requestTag = requestDiagnosticTag(call.request())
  private var routeConnections: RouteConnections? = null
  private var acquiredConnection: Connection? = null
  private var headerWriteTimeout: okio.AsyncTimeout? = null
  private enum class Completion { OKHTTP, GATEWAY_BODY, FINISHED }
  private var completion = Completion.OKHTTP

  private inline fun record(phase: String, populate: MutableMap<String, Any>.() -> Unit = {}) {
    val imageTag = call.request().tag(ImageDiagnosticTag::class.java)
    val safeSource = source
    if (safeSource == null && imageTag == null && requestTag == null) return
    val fields = LinkedHashMap<String, Any>(20).apply {
      put("operation", "request"); put("phase", phase); put("generation", generation)
      put("source", safeSource ?: "anonymous"); put("lane", lane); put("method", method)
      storeResource?.let { put("resource", it) }
      put("callId", callId); put("clientId", clientId); put("poolId", poolId); put("dispatcherId", dispatcherId)
      put("elapsedMs", SystemClock.elapsedRealtime() - startedAt)
      put("queuedCount", dispatcher.queuedCallsCount()); put("runningCount", dispatcher.runningCallsCount())
      requestTag?.putFields(this)
      imageTag?.putFields(this)
      populate()
      if (phase.endsWith("-failed") && call.isCanceled()) put("outcome", "canceled")
    }
    ReadNetworkDiagnostics.record(fields)
  }

  override fun proxySelectStart(call: Call, url: HttpUrl) = delegate.proxySelectStart(call, url)
  override fun proxySelectEnd(call: Call, url: HttpUrl, proxies: List<Proxy>) = delegate.proxySelectEnd(call, url, proxies)
  override fun requestBodyStart(call: Call) = delegate.requestBodyStart(call)
  override fun requestBodyEnd(call: Call, byteCount: Long) = delegate.requestBodyEnd(call, byteCount)
  override fun responseBodyStart(call: Call) = delegate.responseBodyStart(call)
  override fun satisfactionFailure(call: Call, response: Response) = delegate.satisfactionFailure(call, response)
  override fun cacheHit(call: Call, response: Response) = delegate.cacheHit(call, response)
  override fun cacheMiss(call: Call) = delegate.cacheMiss(call)
  override fun cacheConditionalHit(call: Call, cachedResponse: Response) = delegate.cacheConditionalHit(call, cachedResponse)

  override fun callStart(call: Call) {
    routeConnections = NetworkProxyRuntime.routeConnections.also { it.register(call) }
    delegate.callStart(call)
    record("call-start") { put("callTimeoutMs", TimeUnit.NANOSECONDS.toMillis(call.timeout().timeoutNanos())) }
  }

  override fun dnsStart(call: Call, domainName: String) {
    delegate.dnsStart(call, domainName)
    record("dns-start")
  }

  override fun dnsEnd(call: Call, domainName: String, inetAddressList: List<InetAddress>) {
    delegate.dnsEnd(call, domainName, inetAddressList)
    record("dns-end") { put("addressFamily", readNetworkAddressFamilies(inetAddressList)) }
  }

  override fun connectStart(call: Call, inetSocketAddress: InetSocketAddress, proxy: Proxy) {
    delegate.connectStart(call, inetSocketAddress, proxy)
    record("connect-start") {
      put("addressFamily", readNetworkAddressFamily(inetSocketAddress.address))
      put("proxyType", proxy.type().name.lowercase(Locale.US))
    }
  }

  override fun secureConnectStart(call: Call) {
    delegate.secureConnectStart(call)
    record("tls-start")
  }

  override fun secureConnectEnd(call: Call, handshake: Handshake?) {
    delegate.secureConnectEnd(call, handshake)
    record("tls-end") { put("tlsVersion", handshake?.tlsVersion?.javaName ?: "unknown") }
  }

  override fun connectEnd(call: Call, inetSocketAddress: InetSocketAddress, proxy: Proxy, protocol: Protocol?) {
    delegate.connectEnd(call, inetSocketAddress, proxy, protocol)
    record("connect-end") {
      put("addressFamily", readNetworkAddressFamily(inetSocketAddress.address))
      put("protocol", protocol?.toString() ?: "unknown")
    }
  }

  override fun connectFailed(call: Call, inetSocketAddress: InetSocketAddress, proxy: Proxy, protocol: Protocol?, ioe: IOException) {
    delegate.connectFailed(call, inetSocketAddress, proxy, protocol, ioe)
    record("connect-failed") {
      put("addressFamily", readNetworkAddressFamily(inetSocketAddress.address))
      put("protocol", protocol?.toString() ?: "unknown")
      put("errorType", ioe.diagnosticType())
      putSocketFailureFields(ioe, this)
    }
  }

  override fun connectionAcquired(call: Call, connection: Connection) {
    // A late acquire can borrow the new route's multiplexed socket. Cancel only this call.
    routeConnections?.let { route ->
      if (!route.track(mediaHealth.rawSocket(connection))) call.cancel()
    }
    delegate.connectionAcquired(call, connection)
    acquiredConnection = connection
    record("connection-acquired") {
      put("connectionId", opaqueNetworkIdentity(connection))
      put("addressFamily", readNetworkAddressFamily(connection.route().socketAddress.address))
      put("protocol", connection.protocol().toString())
      connection.socket().localPort.takeIf { it in 1..65535 }?.let { put("socketLocalPort", it) }
    }
  }

  override fun connectionReleased(call: Call, connection: Connection) {
    delegate.connectionReleased(call, connection)
    headerWriteTimeout?.exit()
    headerWriteTimeout = null
    acquiredConnection = null
    record("connection-released") { put("connectionId", opaqueNetworkIdentity(connection)) }
  }

  override fun responseHeadersStart(call: Call) {
    delegate.responseHeadersStart(call)
    record("response-start")
  }

  override fun requestHeadersStart(call: Call) {
    delegate.requestHeadersStart(call)
    record("request-headers-start")
    if (lane == "media") acquiredConnection?.let { connection ->
      headerWriteTimeout = mediaHealth.startHeaders(connection) {
        record("connection-write-stalled") { put("connectionId", opaqueNetworkIdentity(connection)) }
      }
    }
  }

  override fun requestHeadersEnd(call: Call, request: Request) {
    headerWriteTimeout?.exit()
    headerWriteTimeout = null
    delegate.requestHeadersEnd(call, request)
    record("request-headers-end") {
      if (
        request.url.scheme == "https" && request.url.host == "linux.do" &&
        request.url.port == 443 && request.header("X-Requested-With") == "XMLHttpRequest"
      ) put("hasDiscoursePresent", request.header("Discourse-Present") == "true")
    }
  }

  override fun requestFailed(call: Call, ioe: IOException) {
    headerWriteTimeout?.exit()
    headerWriteTimeout = null
    delegate.requestFailed(call, ioe)
    record("request-failed") {
      put("errorType", ioe.diagnosticType())
      putSocketFailureFields(ioe, this)
    }
  }

  override fun responseHeadersEnd(call: Call, response: Response) {
    delegate.responseHeadersEnd(call, response)
    recordHeaders(response)
  }

  private fun recordHeaders(response: Response) {
    record("response-headers") {
      val mime = response.header("Content-Type")?.substringBefore(';')?.lowercase(Locale.US)
      val contentType = when {
        mime == "image/svg+xml" -> "svg"
        mime?.startsWith("image/") == true -> "image"
        mime == "text/html" -> "html"
        mime == null -> "unknown"
        else -> "other"
      }
      put("protocol", response.protocol.toString())
      put("status", response.code)
      put("imageContentType", contentType)
    }
  }

  override fun responseBodyEnd(call: Call, byteCount: Long) {
    delegate.responseBodyEnd(call, byteCount)
    recordBodyEnd(byteCount)
  }

  private fun recordBodyEnd(byteCount: Long) {
    if (requestTag != null || call.request().tag(ImageDiagnosticTag::class.java) != null) {
      record("response-body-end") { put("byteCount", byteCount) }
    }
  }

  override fun responseFailed(call: Call, ioe: IOException) {
    delegate.responseFailed(call, ioe)
    record("response-failed") {
      put("outcome", "failure")
      put("imageFailure", "read_error")
      putSocketFailureFields(ioe, this)
    }
  }

  override fun callEnd(call: Call) {
    routeConnections?.unregister(call)
    delegate.callEnd(call)
    if (claimCompletion(Completion.OKHTTP)) {
      if (call.isCanceled()) recordCanceled() else recordSuccess()
    }
  }

  override fun callFailed(call: Call, ioe: IOException) {
    routeConnections?.unregister(call)
    delegate.callFailed(call, ioe)
    if (claimCompletion()) recordFailure(ioe)
  }

  private fun recordSuccess() = record("call-end") { put("outcome", "success") }

  private fun recordFailure(ioe: IOException) {
    // A retired transport can cancel its stream before or after headers, independently of OkHttp.
    if (ioe is GatewayCanceled || ioe is Transport.Failure && ioe.code == "CANCELED") return recordCanceled()
    record("call-failed") {
      put("outcome", if (call.isCanceled()) "canceled" else "failure")
      put("imageFailure", imageNetworkFailure(ioe, call.isCanceled()))
      put("errorType", ioe.diagnosticType())
      putSocketFailureFields(ioe, this)
    }
  }

  override fun canceled(call: Call) {
    DohCallScope.cancel(call)
    delegate.canceled(call)
    if (claimCompletion()) recordCanceled()
  }

  private fun recordCanceled() = record("call-canceled") { put("outcome", "canceled") }

  // A call failure or cancellation can arrive on either side of the response handoff.
  @Synchronized private fun claimCompletion(owner: Completion? = null): Boolean {
    if (completion == Completion.FINISHED || (owner != null && completion != owner)) return false
    completion = Completion.FINISHED
    return true
  }

  // A gateway response has no OkHttp Exchange. OkHttp ends its call at headers, while
  // the stream can still fail. Only take over our diagnostics, never delegate callbacks.
  fun gatewayResponse(response: Response): Response {
    if (source == null && requestTag == null && call.request().tag(ImageDiagnosticTag::class.java) == null) {
      return response
    }
    recordHeaders(response)
    synchronized(this) {
      if (completion != Completion.OKHTTP) return response
      completion = Completion.GATEWAY_BODY
    }
    val body = response.body
    // YuetanMessage has already consumed the terminal read for bodyless responses.
    if (body == null || !BrowserExchange.hasBody(response.request.method, response.code)) {
      finishGateway { recordSuccess() }
      return response
    }
    val source = object : ForwardingSource(body.source()) {
      private var received = 0L

      override fun read(sink: Buffer, byteCount: Long): Long {
        val count = try {
          super.read(sink, byteCount)
        } catch (failure: IOException) {
          gatewayFailure(failure)
          throw failure
        }
        if (count == -1L) finishGateway {
          recordBodyEnd(received)
          recordSuccess()
        } else received += count
        return count
      }

      override fun close() {
        try {
          super.close()
        } catch (failure: IOException) {
          gatewayFailure(failure)
          throw failure
        } finally {
          finishGateway { recordCanceled() }
        }
      }
    }
    return response.newBuilder()
      .body(source.buffer().asResponseBody(body.contentType(), body.contentLength()))
      .build()
  }

  private fun gatewayFailure(failure: IOException) = finishGateway { recordFailure(failure) }

  private inline fun finishGateway(recordResult: () -> Unit) {
    if (!claimCompletion(Completion.GATEWAY_BODY)) return
    if (call.isCanceled()) recordCanceled() else recordResult()
  }
}

internal class ReadNetworkEventListenerFactory(
  private val delegate: EventListener.Factory,
  private val generation: Long,
  private val lane: String,
  clientIdentity: Any,
  connectionPool: ConnectionPool,
  private val dispatcher: Dispatcher,
  private val mediaHealth: MediaConnectionHealth
) : EventListener.Factory {
  private val clientId = opaqueNetworkIdentity(clientIdentity)
  private val poolId = opaqueNetworkIdentity(connectionPool)
  private val dispatcherId = opaqueNetworkIdentity(dispatcher)

  override fun create(call: Call): EventListener = ReadNetworkEventListener(
    delegate.create(call), generation, lane, clientId, poolId, dispatcherId, dispatcher, call, mediaHealth
  )
}
