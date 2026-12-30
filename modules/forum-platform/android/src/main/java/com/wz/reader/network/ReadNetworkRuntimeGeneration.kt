package com.wz.reader

import expo.modules.video.ReadNetworkVideoClientRegistry
import java.io.IOException
import java.net.InetAddress
import java.net.ProtocolException
import java.net.Proxy
import java.net.ProxySelector
import java.net.URI
import java.net.UnknownHostException
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import android.util.Log
import okhttp3.ConnectionPool
import okhttp3.CookieJar
import okhttp3.Dispatcher
import okhttp3.Dns
import okhttp3.Interceptor
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response

private class ImageRuntimeGuardInterceptor(private val runtime: ReadNetworkRuntimeGeneration) : Interceptor {
  override fun intercept(chain: Interceptor.Chain): Response {
    val request = chain.request()
    if (request.tag(ImageDiagnosticTag::class.java) != null && runtime.cancelsOnRetirement(request)) {
      // A non-recoverable failure must reach the consumer. Call.cancel() would make Fresco
      // treat this as an unmounted image and suppress its failure callback.
      throw ProtocolException("Image runtime retired")
    }
    return chain.proceed(request)
  }
}

internal fun hasOutstandingReadRuntimeWork(
  queued: Int,
  running: Int,
  leases: Int,
  transportActive: Int
): Boolean = queued > 0 || running > 0 || leases > 0 || transportActive > 0

internal class ReadNetworkGenerationProxySelector(
  private val delegate: ProxySelector,
  private val systemDns: Dns
) : ProxySelector(), Dns {
  // OkHttp needs the full address list to recover from a failed TLS connection. WebView and
  // other clients without a Dns hook continue through the relay using the same resolver.
  override fun select(uri: URI?): MutableList<Proxy> {
    val host = uri?.host
    // A literal proxy IP skips Dns.lookup. CONNECT also precedes the network interceptors.
    DohCallScope.checkProxy(host, uri?.port ?: -1)
    val direct = host != null && uri.scheme == "https" &&
      NetworkProxyRuntime.currentEchTransport() != null && !isLocalDevHost(host) &&
      runCatching { normalizePublicTargetHost(host) }.isSuccess
    val proxies = if (direct) mutableListOf(Proxy.NO_PROXY) else delegate.select(uri)
    DohCallScope.checkProxy(host, uri?.port ?: -1)
    return proxies
  }

  // Route selection and DNS are separate OkHttp callbacks. A cancelled direct
  // call can still reach DNS after the route has switched to a relay or a block.
  override fun lookup(hostname: String): List<InetAddress> {
    val route = NetworkProxyRuntime.routeConnections
    DohCallScope.checkRoute(route)
    if (route is RouteConnections.NoAppOverride || isLocalDevHost(hostname)) return systemDns.lookup(hostname)
    val dns = route.ech?.dns ?: throw UnknownHostException("当前线路禁止直接解析目标域名")
    return DohCallScope.lookup(dns, hostname)
  }

  override fun connectFailed(uri: URI?, sa: java.net.SocketAddress?, ioe: IOException?) {
    delegate.connectFailed(uri, sa, ioe)
  }
}

internal class ReadNetworkRuntimeGeneration(
  val generation: Long,
  baseClient: OkHttpClient,
  private val cookieJar: CookieJar,
  proxySelectorDelegate: ProxySelector,
  internal val gateway: ((Long) -> GatewaySender)? = null
) {
  private val baseEventListenerFactory = baseClient.eventListenerFactory
  private val originVerifier = DohCallScope.originVerifier(baseClient.hostnameVerifier)
  private val trustManager = requireNotNull(baseClient.x509TrustManager)
  // Both pools need the TCP socket so a route change cannot wait on a TLS writer.
  private val mediaHealth = MediaConnectionHealth()
  private val tls = EchSocketFactory(
    baseClient.sslSocketFactory, ::recordEchHandshake, mediaHealth = mediaHealth,
    transport = NetworkProxyRuntime::currentEchTransport
  )
  val dispatcher = Dispatcher()
  val forumConnectionPool = ConnectionPool()
  val mediaConnectionPool = ConnectionPool()
  val proxySelector = ReadNetworkGenerationProxySelector(proxySelectorDelegate, baseClient.dns)
  private val transportLock = Any()
  private var mediaTransportRevision = 0L
  private sealed class TransportCache(val handle: GatewayTransport?) {
    data object Empty : TransportCache(null)
    class Ready(handle: GatewayTransport) : TransportCache(handle)
    class Sealed(retained: GatewayTransport?) : TransportCache(retained)
  }
  private var transportCache: TransportCache = TransportCache.Empty
  @Volatile private var idleSince = 0L
  private val externalLeaseCount = AtomicInteger(0)
  private var lastDrainQueued = -1
  private var lastDrainRunning = -1
  private var lastDrainLeases = -1
  private var lastDrainTransportActive = -1
  @Volatile var retirementTraceIdentity: String? = null
    private set
  @Volatile var retirementSource: String? = null
    private set
  val mediaClient: OkHttpClient = configureMediaClient(baseClient.newBuilder()).build()
  val imageClient: OkHttpClient = expoImageClient(mediaClient)

  init {
    ReadNetworkVideoClientRegistry.register(generation, mediaClient)
  }

  fun configureManagedClient(builder: OkHttpClient.Builder): OkHttpClient.Builder =
    configureClient(builder, forumConnectionPool, "forum")

  fun configureMediaClient(builder: OkHttpClient.Builder): OkHttpClient.Builder =
    configureClient(builder, mediaConnectionPool, "media")
      // A lost pong is detected in <= 8s, leaving scheduling slack inside the 10s controlled budget.
      .pingInterval(4, TimeUnit.SECONDS)

  fun currentMediaTransportGeneration(): Long = synchronized(transportLock) {
    generation * 1_000_000L + mediaTransportRevision
  }

  fun currentGatewayTransport(
    create: (Long) -> GatewayTransport
  ): GatewayTransport = synchronized(transportLock) {
    check(transportCache !is TransportCache.Sealed) { "媒体网络 generation 已退休" }
    transportCache.handle?.let { return@synchronized it }
    create(currentMediaTransportGeneration()).also { created ->
      transportCache = TransportCache.Ready(created)
      Log.i(
        NETWORK_PROXY_LOG_TAG,
        "media-transport phase=publish generation=" + generation +
          " transportGeneration=" + created.generation
      )
    }
  }

  fun resetGatewayTransport(): GatewayTransport? = synchronized(transportLock) {
    mediaTransportRevision += 1
    clearTransportCacheLocked()
  }

  fun retireGatewayTransport(): GatewayTransport? = synchronized(transportLock) {
    clearTransportCacheLocked()
  }

  private fun clearTransportCacheLocked(): GatewayTransport? {
    val previous = transportCache
    transportCache = if (previous is TransportCache.Sealed) TransportCache.Sealed(null) else TransportCache.Empty
    return previous.handle
  }

  fun installGatewayTransportForTests(transport: GatewayTransport): Boolean =
    synchronized(transportLock) {
      if (transportCache !is TransportCache.Empty) false else {
        transportCache = TransportCache.Ready(transport)
        true
      }
    }

  fun activeTransportCalls(): Int = synchronized(transportLock) {
    transportCache.handle?.activeCallsCount() ?: 0
  }

  fun markRetiring(traceIdentity: String, source: String) {
    retirementTraceIdentity = traceIdentity
    retirementSource = source
  }

  fun cancelsOnRetirement(request: Request): Boolean = retirementSource?.let { source ->
    isForumReadChannelRequest(source, request) && !isRetainedVideoReadRequest(request)
  } == true

  fun sealRetirement() = synchronized(transportLock) {
    transportCache = TransportCache.Sealed(transportCache.handle)
  }

  fun retainExternalLease() {
    externalLeaseCount.incrementAndGet()
    idleSince = 0L
  }

  fun releaseExternalLease(): Int {
    while (true) {
      val current = externalLeaseCount.get()
      if (current <= 0) return 0
      if (externalLeaseCount.compareAndSet(current, current - 1)) return current - 1
    }
  }

  fun externalLeases(): Int = externalLeaseCount.get()

  fun shouldRecordDrainState(queued: Int, running: Int, leases: Int, transportActive: Int): Boolean {
    if (
      queued == lastDrainQueued &&
      running == lastDrainRunning &&
      leases == lastDrainLeases &&
      transportActive == lastDrainTransportActive
    ) return false
    lastDrainQueued = queued
    lastDrainRunning = running
    lastDrainLeases = leases
    lastDrainTransportActive = transportActive
    return true
  }

  fun isReadyToDrain(now: Long): Boolean {
    if (
      hasOutstandingReadRuntimeWork(
        dispatcher.queuedCallsCount(),
        dispatcher.runningCallsCount(),
        externalLeaseCount.get(),
        activeTransportCalls()
      )
    ) {
      idleSince = 0L
      return false
    }
    if (idleSince == 0L) {
      idleSince = now
      return false
    }
    return now - idleSince >= 250L
  }

  fun finishRetirement() {
    ReadNetworkVideoClientRegistry.unregister(generation, mediaClient)
    forumConnectionPool.evictAll()
    mediaConnectionPool.evictAll()
    retireGatewayTransport()?.retire(cancelActive = false)
    dispatcher.executorService.shutdown()
  }

  private fun configureClient(
    builder: OkHttpClient.Builder,
    connectionPool: ConnectionPool,
    lane: String
  ): OkHttpClient.Builder {
    builder.cookieJar(cookieJar)
      .sslSocketFactory(tls, trustManager)
      .hostnameVerifier(originVerifier)
      .dns(proxySelector)
      .proxySelector(proxySelector)
      .connectionPool(connectionPool)
      .dispatcher(dispatcher)
      .eventListenerFactory(ReadNetworkEventListenerFactory(
        baseEventListenerFactory, generation, lane, Any(), connectionPool, dispatcher,
        mediaHealth
      ))
    builder.interceptors().removeAll {
      it is ForumReadRequestInterceptor || it is ForumMediaRequestInterceptor ||
        it is RequestDiagnosticInterceptor || it is SingleShotUploadInterceptor ||
        it is CookieResponseContextInterceptor || it === DohCallScope || it is GatewayDispatch
    }
    builder.networkInterceptors().removeAll {
      it is CookieResponseInterceptor || it is ForumReadClearanceInterceptor || it === ForumMediaReferrerInterceptor ||
        it === HoldYaohuoHistoryRedirect || it is SingleShotUploadNetworkGuard ||
        it is ImageRuntimeGuardInterceptor || it === DohCallScope.beforeSend
    }
    builder.addInterceptor(RequestDiagnosticInterceptor())
      .addInterceptor(DohCallScope)
      .addInterceptor(ForumReadRequestInterceptor())
      .addInterceptor(ForumMediaRequestInterceptor())
      .addInterceptor(CookieResponseContextInterceptor(LinuxDoCookieResponses.store))
    if (lane == "forum") builder.addInterceptor(SingleShotUploadInterceptor())
    gateway?.let {
      val source = if (lane == "media") GatewayDispatch.Lane.MEDIA else GatewayDispatch.Lane.FORUM
      builder.addInterceptor(GatewayDispatch(it(generation), source))
    }
    builder.addNetworkInterceptor(DohCallScope.beforeSend)
      .addNetworkInterceptor(ForumMediaReferrerInterceptor)
      .addNetworkInterceptor(ForumReadClearanceInterceptor())
    if (lane == "forum") {
      builder.addNetworkInterceptor(HoldYaohuoHistoryRedirect)
        .addNetworkInterceptor(SingleShotUploadNetworkGuard())
    }
    builder.addNetworkInterceptor(CookieResponseInterceptor(LinuxDoCookieResponses.store))
    if (lane == "media") builder.addNetworkInterceptor(ImageRuntimeGuardInterceptor(this))
    return builder
  }
}
