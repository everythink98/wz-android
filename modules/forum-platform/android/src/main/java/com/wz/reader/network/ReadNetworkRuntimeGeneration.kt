package com.wz.reader

import expo.modules.video.ReadNetworkVideoClientRegistry
import java.io.IOException
import java.net.ProtocolException
import java.net.Proxy
import java.net.ProxySelector
import java.net.URI
import java.util.concurrent.atomic.AtomicInteger
import android.util.Log
import okhttp3.ConnectionPool
import okhttp3.CookieJar
import okhttp3.Dispatcher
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
  cronetActive: Int
): Boolean = queued > 0 || running > 0 || leases > 0 || cronetActive > 0

internal class ReadNetworkGenerationProxySelector(
  private val delegate: ProxySelector
) : ProxySelector() {
  override fun select(uri: URI?): MutableList<Proxy> = delegate.select(uri)

  override fun connectFailed(uri: URI?, sa: java.net.SocketAddress?, ioe: IOException?) {
    delegate.connectFailed(uri, sa, ioe)
  }
}

internal class ReadNetworkRuntimeGeneration(
  val generation: Long,
  baseClient: OkHttpClient,
  private val cookieJar: CookieJar,
  proxySelectorDelegate: ProxySelector
) {
  private val baseEventListenerFactory = baseClient.eventListenerFactory
  private val mediaHealth = MediaConnectionHealth(baseClient)
  val dispatcher = Dispatcher()
  val forumConnectionPool = ConnectionPool()
  val mediaConnectionPool = ConnectionPool()
  val proxySelector: ProxySelector = ReadNetworkGenerationProxySelector(proxySelectorDelegate)
  private val cronetLock = Any()
  private var mediaTransportRevision = 0L
  private sealed class TransportCache(val handle: CronetMediaTransportHandle?) {
    data object Empty : TransportCache(null)
    class Ready(handle: CronetMediaTransportHandle) : TransportCache(handle)
    class Sealed(retained: CronetMediaTransportHandle?) : TransportCache(retained)
  }
  private var transportCache: TransportCache = TransportCache.Empty
  @Volatile private var idleSince = 0L
  private val externalLeaseCount = AtomicInteger(0)
  private var lastDrainQueued = -1
  private var lastDrainRunning = -1
  private var lastDrainLeases = -1
  private var lastDrainCronetActive = -1
  @Volatile var retirementTraceIdentity: String? = null
    private set
  @Volatile var retirementSource: String? = null
    private set
  @Volatile var retirementDiagnosticsEnabled = true
    private set
  val mediaClient: OkHttpClient = configureMediaClient(baseClient.newBuilder()).build()
  val imageClient: OkHttpClient = expoImageClient(mediaClient, generation)

  init {
    ReadNetworkVideoClientRegistry.register(generation, mediaClient)
  }

  fun configureManagedClient(builder: OkHttpClient.Builder): OkHttpClient.Builder =
    configureClient(builder, forumConnectionPool, "forum")

  fun configureMediaClient(builder: OkHttpClient.Builder): OkHttpClient.Builder =
    mediaHealth.configure(configureClient(builder, mediaConnectionPool, "media"))

  fun currentMediaTransportGeneration(): Long = synchronized(cronetLock) {
    generation * 1_000_000L + mediaTransportRevision
  }

  fun currentCronetMediaTransport(
    create: (Long) -> CronetMediaTransportHandle
  ): CronetMediaTransportHandle = synchronized(cronetLock) {
    check(transportCache !is TransportCache.Sealed) { "媒体网络 generation 已退休" }
    transportCache.handle?.let { return@synchronized it }
    create(currentMediaTransportGeneration()).also { created ->
      transportCache = TransportCache.Ready(created)
      Log.i(
        NETWORK_PROXY_LOG_TAG,
        "media-cronet phase=publish generation=" + generation +
          " transportGeneration=" + created.generation
      )
    }
  }

  fun resetCronetMediaTransport(): CronetMediaTransportHandle? = synchronized(cronetLock) {
    mediaTransportRevision += 1
    val previous = transportCache
    transportCache = if (previous is TransportCache.Sealed) TransportCache.Sealed(null) else TransportCache.Empty
    previous.handle
  }

  fun retireCronetMediaTransport(): CronetMediaTransportHandle? = synchronized(cronetLock) {
    val previous = transportCache
    transportCache = if (previous is TransportCache.Sealed) TransportCache.Sealed(null) else TransportCache.Empty
    previous.handle
  }

  fun installCronetMediaTransportForTests(transport: CronetMediaTransportHandle): Boolean =
    synchronized(cronetLock) {
      if (transportCache !is TransportCache.Empty) false else {
        transportCache = TransportCache.Ready(transport)
        true
      }
    }

  fun activeCronetCalls(): Int = synchronized(cronetLock) {
    transportCache.handle?.activeCallsCount() ?: 0
  }

  fun markRetiring(traceIdentity: String, source: String, diagnosticsEnabled: Boolean = true) {
    retirementTraceIdentity = traceIdentity
    retirementSource = source
    retirementDiagnosticsEnabled = diagnosticsEnabled
  }

  fun cancelsOnRetirement(request: Request): Boolean = retirementSource?.let { source ->
    isForumReadChannelRequest(source, request) && !isRetainedVideoReadRequest(request)
  } == true

  fun sealRetirement() = synchronized(cronetLock) {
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

  fun shouldRecordDrainState(queued: Int, running: Int, leases: Int, cronetActive: Int): Boolean {
    if (
      queued == lastDrainQueued &&
      running == lastDrainRunning &&
      leases == lastDrainLeases &&
      cronetActive == lastDrainCronetActive
    ) return false
    lastDrainQueued = queued
    lastDrainRunning = running
    lastDrainLeases = leases
    lastDrainCronetActive = cronetActive
    return true
  }

  fun isReadyToDrain(now: Long): Boolean {
    if (
      hasOutstandingReadRuntimeWork(
        dispatcher.queuedCallsCount(),
        dispatcher.runningCallsCount(),
        externalLeaseCount.get(),
        activeCronetCalls()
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
    retireCronetMediaTransport()?.retire(cancelActive = false)
    dispatcher.executorService.shutdown()
  }

  private fun configureClient(
    builder: OkHttpClient.Builder,
    connectionPool: ConnectionPool,
    lane: String
  ): OkHttpClient.Builder {
    val clientIdentity = Any()
    builder.cookieJar(cookieJar)
    builder.proxySelector(proxySelector)
    builder.connectionPool(connectionPool)
    builder.dispatcher(dispatcher)
    builder.eventListenerFactory(
      ReadNetworkEventListenerFactory(
        baseEventListenerFactory,
        generation,
        lane,
        clientIdentity,
        connectionPool,
        dispatcher,
        if (lane == "media") mediaHealth else null
      )
    )
    builder.interceptors().removeAll { interceptor -> interceptor is ForumReadRequestInterceptor }
    builder.interceptors().removeAll { interceptor -> interceptor is ForumMediaRequestInterceptor }
    builder.interceptors().removeAll { interceptor -> interceptor is RequestDiagnosticInterceptor }
    builder.interceptors().removeAll { interceptor -> interceptor is SingleShotUploadInterceptor }
    builder.addInterceptor(RequestDiagnosticInterceptor())
    builder.addInterceptor(ForumReadRequestInterceptor())
    builder.addInterceptor(ForumMediaRequestInterceptor())
    builder.interceptors().removeAll { it is CookieResponseContextInterceptor }
    builder.networkInterceptors().removeAll { it is CookieResponseInterceptor }
    builder.networkInterceptors().removeAll { it is ForumReadClearanceInterceptor }
    builder.networkInterceptors().removeAll { it === HoldYaohuoHistoryRedirect }
    builder.networkInterceptors().removeAll { it is SingleShotUploadNetworkGuard }
    builder.addInterceptor(CookieResponseContextInterceptor(LinuxDoCookieResponses.store))
    if (lane == "forum") builder.addInterceptor(SingleShotUploadInterceptor())
    builder.addNetworkInterceptor(ForumReadClearanceInterceptor())
    if (lane == "forum") {
      builder.addNetworkInterceptor(HoldYaohuoHistoryRedirect)
      builder.addNetworkInterceptor(SingleShotUploadNetworkGuard())
    }
    builder.addNetworkInterceptor(CookieResponseInterceptor(LinuxDoCookieResponses.store))
    builder.networkInterceptors().removeAll { it is ImageRuntimeGuardInterceptor }
    if (lane == "media") builder.addNetworkInterceptor(ImageRuntimeGuardInterceptor(this))
    return builder
  }
}
