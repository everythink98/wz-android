package com.wz.reader

import android.content.Context
import com.facebook.react.modules.network.NetworkingModule
import com.facebook.react.modules.network.OkHttpClientProvider
import expo.modules.video.mediaSourceProvider
import java.io.IOException
import java.net.Proxy
import java.net.ProxySelector
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ScheduledThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import android.util.Log
import okhttp3.Call
import okhttp3.Callback
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okio.ForwardingTimeout
import okio.Timeout

internal data class ForumReadChannelRecovery(
  val rotated: Boolean,
  val previousGeneration: Long,
  val generation: Long,
  val canceledQueued: Int,
  val canceledRunning: Int
)

internal data class ReadNetworkGenerationLease(
  val retained: Boolean,
  val generation: Long
)

private class PendingReadRuntimeFinish(
  val traceIdentity: String,
  val source: String,
  val retiredGeneration: Long,
  val publishedGeneration: Long,
  applied: Boolean
) {
  private enum class Completion { WAITING_BOTH, WAITING_APPLY, WAITING_DRAIN, COMPLETED }
  private var completion = if (applied) Completion.WAITING_DRAIN else Completion.WAITING_BOTH

  fun applied(): Boolean {
    completion = when (completion) {
      Completion.WAITING_BOTH -> Completion.WAITING_DRAIN
      Completion.WAITING_APPLY -> Completion.COMPLETED
      Completion.WAITING_DRAIN, Completion.COMPLETED -> completion
    }
    return completion == Completion.COMPLETED
  }

  fun drained(): Boolean {
    completion = when (completion) {
      Completion.WAITING_BOTH -> Completion.WAITING_APPLY
      Completion.WAITING_DRAIN -> Completion.COMPLETED
      Completion.WAITING_APPLY, Completion.COMPLETED -> completion
    }
    return completion == Completion.COMPLETED
  }
}

internal val READ_NETWORK_TRACE_ID_PATTERN = Regex("^(?:trace-[1-9][0-9]{0,9}|[0-9a-f]{1,16})$")

internal fun requireReadNetworkTraceIdentity(value: String): String {
  val normalized = value.trim()
  require(value == normalized && READ_NETWORK_TRACE_ID_PATTERN.matches(normalized)) {
    "读取网络 traceId 不正确"
  }
  return normalized
}

internal fun requireReadNetworkGeneration(value: Double): Long {
  require(value.isFinite() && value >= 0 && value == value.toLong().toDouble()) {
    "读取通道 generation 不正确"
  }
  return value.toLong()
}

object NetworkProxyRuntime {
  private val lock = Any()
  private val rotationLock = Any()
  private val selector = NetworkProxySelector()
  @Volatile internal var routeConnections: RouteConnections = RouteConnections.Blocked()
    private set
  private val gatewayLifecycleExecutor = ScheduledThreadPoolExecutor(1) { runnable ->
    Thread(runnable, "WzGatewayLifecycle").apply { isDaemon = true }
  }.apply { removeOnCancelPolicy = true }
  private val runtimeLifecycleExecutor = ScheduledThreadPoolExecutor(1) { runnable ->
    Thread(runnable, "WzReadRuntimeLifecycle").apply { isDaemon = true }
  }.apply { removeOnCancelPolicy = true }
  private val retiredGenerations = ConcurrentHashMap<Long, ReadNetworkRuntimeGeneration>()
  private val scheduledRetirementChecks = mutableSetOf<Long>()
  private val pendingRotationFinishes = mutableMapOf<String, PendingReadRuntimeFinish>()
  private var baseClientTemplate = OkHttpClient()
  private var nextGenerationNumber = 1L
  @Volatile private var currentGeneration = ReadNetworkRuntimeGeneration(
    0L,
    baseClientTemplate,
    ManagedForumCookies.jar,
    selector
  )
  @Volatile private var applicationContext: Context? = null
  private val imageCalls = mutableMapOf<Call, ReadNetworkRuntimeGeneration>()
  internal val frescoCallFactory = Call.Factory { request -> RuntimeImageCall(request, false) }
  internal val imageCallFactory = Call.Factory { request -> RuntimeImageCall(request, true) }
  internal val imageDimensionListener = AtomicReference<((String, String, Int, Int) -> Unit)?>()

  // Consumers keep this factory for their entire lifetime; only execution takes a generation lease.
  private class RuntimeImageCall(
    private val originalRequest: Request,
    private val imageLane: Boolean
  ) : Call {
    private sealed interface Execution {
      data object Created : Execution
      data object Claimed : Execution
      data class Starting(val generation: Long) : Execution
      data class Started(val generation: Long, val call: Call) : Execution
      data class Released(val generation: Long, val call: Call) : Execution
    }
    private val execution = AtomicReference<Execution>(Execution.Created)
    private val canceled = AtomicBoolean(false)
    private val failureRecorded = AtomicBoolean(false)
    private val delegate: Call? get() = when (val current = execution.get()) {
      Execution.Created, Execution.Claimed, is Execution.Starting -> null
      is Execution.Started -> current.call
      is Execution.Released -> current.call
    }
    private val callTimeout = ForwardingTimeout(Timeout().timeout(
      (if (imageLane) currentGeneration.imageClient else currentGeneration.mediaClient).callTimeoutMillis.toLong(),
      TimeUnit.MILLISECONDS
    ))

    override fun request(): Request = originalRequest
    override fun isExecuted(): Boolean = execution.get() != Execution.Created
    override fun isCanceled(): Boolean = canceled.get() || delegate?.isCanceled() == true
    override fun timeout(): Timeout = callTimeout
    override fun clone(): Call = RuntimeImageCall(originalRequest, imageLane)
    override fun cancel() {
      canceled.set(true)
      delegate?.cancel()
    }

    private fun start(): Call {
      check(execution.compareAndSet(Execution.Created, Execution.Claimed)) { "Already Executed" }
      val call = synchronized(lock) {
        val runtime = currentGeneration
        execution.set(Execution.Starting(runtime.generation))
        val client = if (imageLane) runtime.imageClient else runtime.mediaClient
        client.newCall(imageDiagnosticRequest(originalRequest, imageLane)).also { call ->
          val timeout = call.timeout()
          timeout.timeout(callTimeout.timeoutNanos(), TimeUnit.NANOSECONDS)
          if (callTimeout.hasDeadline()) timeout.deadlineNanoTime(callTimeout.deadlineNanoTime())
          callTimeout.setDelegate(timeout)
          runtime.retainExternalLease()
          imageCalls[call] = runtime
          execution.set(Execution.Started(runtime.generation, call))
        }
      }
      return call
    }

    private fun release() {
      val released = synchronized(lock) {
        val current = execution.get() as? Execution.Started ?: return
        execution.set(Execution.Released(current.generation, current.call))
        imageCalls.remove(current.call)?.also { it.releaseExternalLease() }?.let { it to current.call }
      } ?: return
      val (runtime, call) = released
      ReadNetworkDiagnostics.record(LinkedHashMap<String, Any>(10).apply {
        put("operation", "request"); put("phase", "image-lease-released")
        put("generation", runtime.generation); put("callId", opaqueNetworkIdentity(call))
        put("dispatcherId", opaqueNetworkIdentity(runtime.dispatcher))
        call.request().tag(ImageDiagnosticTag::class.java)?.putFields(this)
      })
      if (retiredGenerations[runtime.generation] === runtime) scheduleDrain(runtime)
    }

    private fun failed(error: Throwable) {
      if (!failureRecorded.compareAndSet(false, true)) return
      ReadNetworkDiagnostics.record(LinkedHashMap<String, Any>(10).apply {
        put("operation", "request"); put("phase", "image-call-failed"); put("outcome", "failure")
        put("imageFailure", imageNetworkFailure(error, isCanceled()))
        when (val current = execution.get()) {
          Execution.Created, Execution.Claimed -> Unit
          is Execution.Starting -> put("generation", current.generation)
          is Execution.Started -> put("generation", current.generation)
          is Execution.Released -> put("generation", current.generation)
        }
        put("callId", opaqueNetworkIdentity(delegate ?: this@RuntimeImageCall))
        delegate?.request()?.tag(ImageDiagnosticTag::class.java)?.putFields(this)
      })
      release()
    }

    private fun track(response: Response): Response {
      val body = response.body
      if (body == null) { release(); return response }
      val tag = delegate?.request()?.tag(ImageDiagnosticTag::class.java)
      val probe = if (response.code == 200 && tag?.sessionId != null && tag.traceId != null &&
        (tag.consumer == "glide" || tag.consumer == "fresco") && imageDimensionListener.get() != null) {
        ImageHeaderProbe { width, height ->
          if (!isCanceled()) imageDimensionListener.get()?.invoke(tag.sessionId, tag.traceId, width, height)
        }
      } else null
      return response.newBuilder().body(ReleasingResponseBody(body, probe?.let { it::onRead }, ::release)).build()
    }

    override fun execute(): Response {
      val call = start()
      try {
        if (canceled.get()) call.cancel()
        return track(call.execute())
      } catch (error: Throwable) { failed(error); throw error }
    }

    override fun enqueue(responseCallback: Callback) {
      val call = start()
      try {
        if (canceled.get()) call.cancel()
        call.enqueue(object : Callback {
          override fun onFailure(call: Call, error: IOException) {
            failed(error)
            responseCallback.onFailure(this@RuntimeImageCall, error)
          }
          override fun onResponse(call: Call, response: Response) {
            val tracked = track(response)
            try { responseCallback.onResponse(this@RuntimeImageCall, tracked) }
            catch (error: Throwable) { tracked.close(); throw error }
          }
        })
      } catch (error: Throwable) { failed(error); throw error }
    }
  }
  private enum class InstallAdmission { OPEN, CLOSED }
  private var installAdmission = InstallAdmission.OPEN

  fun install(context: Context) {
    DiagnosticJournal.recordStartupPhase("network-start")
    val previous: ReadNetworkRuntimeGeneration
    val installedGeneration: ReadNetworkRuntimeGeneration
    val appContext = context.applicationContext
    synchronized(lock) {
      if (installAdmission == InstallAdmission.CLOSED) return
      selector.setDelegate(ProxySelector.getDefault())
      ProxySelector.setDefault(selector)
      baseClientTemplate = OkHttpClientProvider.createClientBuilder(appContext).build()
      DiagnosticJournal.recordStartupPhase("network-client")
      previous = currentGeneration
      installedGeneration = ReadNetworkRuntimeGeneration(
        previous.generation,
        baseClientTemplate,
        ManagedForumCookies.jar,
        selector, ::gatewaySender
      )
      currentGeneration = installedGeneration
      nextGenerationNumber = maxOf(nextGenerationNumber, installedGeneration.generation + 1L)
      applicationContext = appContext
      OkHttpClientProvider.setOkHttpClientFactory { currentGeneration.mediaClient }
      mediaSourceProvider = ForumVideoSources(::mediaClientForGeneration)::createMediaSource
      NetworkingModule.setCustomClientBuilder { builder ->
        configureManagedClient(builder)
      }
      installAdmission = InstallAdmission.CLOSED
    }
    (appContext as? android.app.Application)?.let(YuetanWebView::install)
    com.reactnativecommunity.webview.RNCWebView.setResourceHandlerFactory(WebViewTransport::create)
    com.reactnativecommunity.webview.RNCWebViewClient.setClientCertHandler(WebViewCertificateTrust::handleClientCertificate)
    try {
      WebViewCertificateTrust.install()
    } catch (_: Exception) {
      // Platform networking remains available. DoH activation checks this again and fails closed.
      Log.w(NETWORK_PROXY_LOG_TAG, "WebView gateway certificate verifier unavailable")
    }
    installNetworkImageLoaders(appContext, frescoCallFactory, imageCallFactory)
    DiagnosticJournal.recordStartupPhase("network-ready")
    previous.finishRetirement()
    Log.i(NETWORK_PROXY_LOG_TAG, "installed read runtime " + runtimeIdentityFields(installedGeneration))
    ReadNetworkDiagnostics.record(
      linkedMapOf<String, Any>("operation" to "install", "phase" to "publish").apply {
        putAll(runtimeIdentityDiagnosticFields(installedGeneration))
      }
    )
  }

  internal fun setLocalProxyPort(
    port: Int?, ech: EchTransport? = null, upstream: NetworkProxyProfile? = null
  ) = synchronized(rotationLock) {
    require(port != null || upstream == null && ech == null)
    val next = port?.let { RouteConnections.LocalRelay(it, ech, upstream) } ?: RouteConnections.NoAppOverride()
    val previous = routeConnections
    val retired = synchronized(lock) {
      routeConnections = next
      allGenerationsLocked().mapNotNull { generation -> generation.resetGatewayTransport() }
    }
    previous.retire()
    retired.forEach { transport -> transport.retire() }
    Log.i(NETWORK_PROXY_LOG_TAG, if (port == null) "disabled app proxy" else "enabled app proxy")
  }

  fun blockNetworkRequests() = synchronized(rotationLock) {
    val generations: List<ReadNetworkRuntimeGeneration>
    val retired: List<GatewayTransport>
    val previous = routeConnections
    synchronized(lock) {
      routeConnections = RouteConnections.Blocked()
      generations = allGenerationsLocked()
      retired = generations.mapNotNull { generation -> generation.resetGatewayTransport() }
    }
    retired.forEach { transport -> transport.retire() }
    val calls = synchronized(lock) { imageCalls.keys.toList() }
    calls.forEach(Call::cancel)
    generations.forEach { it.dispatcher.cancelAll() }
    previous.retire()
    generations.forEach { generation ->
      generation.forumConnectionPool.evictAll()
      generation.mediaConnectionPool.evictAll()
    }
    Log.i(NETWORK_PROXY_LOG_TAG, "blocked app requests while proxy switches")
  }

  private fun imageCallsFor(generation: ReadNetworkRuntimeGeneration): List<Call> = synchronized(lock) {
    buildList {
      for ((call, owner) in imageCalls) if (owner === generation) add(call)
    }
  }

  internal fun configureManagedClient(builder: OkHttpClient.Builder): OkHttpClient.Builder =
    currentGeneration.configureManagedClient(builder)

  internal fun configureMediaClient(builder: OkHttpClient.Builder): OkHttpClient.Builder =
    currentGeneration.configureMediaClient(builder)

  internal fun currentReadNetworkGeneration(): Long = currentGeneration.generation

  internal fun mediaClientForGeneration(id: Long): OkHttpClient? = generation(id)?.mediaClient

  internal fun activeNetworkHandle(): Long {
    val context = applicationContext ?: return 0L
    return context.getSystemService(android.net.ConnectivityManager::class.java)?.activeNetwork?.networkHandle ?: 0L
  }

  // All published generations use the same default network. Read its handle
  // under the publication lock so a delayed onLost cannot retire a replacement.
  @Volatile private var gatewayNetwork = 0L
  internal fun refreshGatewayNetwork(current: () -> Long = ::activeNetworkHandle) {
    val (retired, resolver) = synchronized(lock) {
      val next = current()
      if (next == gatewayNetwork) return
      gatewayNetwork = next
      allGenerationsLocked().mapNotNull { it.resetGatewayTransport() } to routeConnections.dns
    }
    resolver?.evictConnections()
    retired.forEach { it.retire() }
  }

  internal fun readDefaultMediaUserAgent(): String = readProcessDefaultWebViewUserAgent(
    applicationContext ?: throw IllegalStateException("网络运行时尚未安装")
  )

  internal fun currentMediaTransportGeneration(
    runtimeGeneration: Long = currentGeneration.generation
  ): Long = generation(runtimeGeneration)?.currentMediaTransportGeneration() ?: runtimeGeneration

  internal fun probeTransport(owner: RouteConnections, handshake: (String, String) -> Unit) =
    GatewaySessions(0L, owner, gatewayLifecycleExecutor, handshake)

  internal fun siteProbe(resolver: DohResolver?, check: () -> Unit, phase: DohProbePhase) =
    DohSiteProbe(resolver, check, phase) { owner -> probeTransport(owner) { _, _ -> } }

  internal fun gatewaySender(runtimeGeneration: Long) = GatewaySender { request, plan, outer ->
    if (applicationContext == null) throw IOException("网络运行时尚未安装")
    // Callback registration can fail or notification can lag the first request.
    if (plan.network != gatewayNetwork) refreshGatewayNetwork()
    val transport = gatewayTransport(runtimeGeneration) { revision, _ ->
      // Capture the published owner inside the generation's transport lock.
      GatewaySessions(revision, routeConnections, gatewayLifecycleExecutor)
    }
    // The operation rechecks the live network before selecting a proxy. A
    // duplicate Binder query here would run before it has even been admitted.
    if (plan.network != gatewayNetwork) throw IOException("默认网络已切换")
    transport.execute(request, outer)
      ?: throw IOException("网络线路已停止")
  }

  internal fun gatewayTransport(
    runtimeGeneration: Long,
    create: (Long, Proxy?) -> GatewayTransport
  ): GatewayTransport {
    val generation = generation(runtimeGeneration) ?: throw IllegalStateException("媒体网络 generation 已退休")
    return generation.currentGatewayTransport { revision -> create(revision, routeConnections.proxy) }
  }

  internal fun imageClientForTests(): OkHttpClient = currentGeneration.imageClient

  internal fun recoverForumReadChannel(
    source: String,
    expectedGeneration: Long = currentGeneration.generation,
    traceIdentity: String = java.lang.Integer.toHexString(System.identityHashCode(Any()))
  ): ForumReadChannelRecovery = synchronized(rotationLock) {
    requireReadNetworkTraceIdentity(traceIdentity)
    val supportedSource = source in forumSites.sources
    val diagnosticSource = source.takeIf { supportedSource }
    var terminalRecorded = false
    fun recordTerminal(outcome: String, generation: Long, error: Throwable? = null) {
      if (terminalRecorded) return
      terminalRecorded = true
      val errorSuffix = error?.let { " type=${it.javaClass.simpleName}" }.orEmpty()
      Log.i(
        NETWORK_PROXY_LOG_TAG,
        "rotate-read-runtime phase=finish source=${diagnosticSource ?: "unsupported"} generation=$generation outcome=$outcome$errorSuffix"
      )
      ReadNetworkDiagnostics.record(linkedMapOf<String, Any>(
        "operation" to "rotate-read-runtime", "phase" to "finish",
        "traceIdentity" to traceIdentity, "generation" to generation, "outcome" to outcome
      ).apply {
        diagnosticSource?.let { put("source", it) }
        error?.let { put("errorType", it.javaClass.simpleName) }
      })
    }

    ReadNetworkDiagnostics.record(linkedMapOf<String, Any>(
      "operation" to "rotate-read-runtime", "phase" to "intent",
      "traceIdentity" to traceIdentity, "previousGeneration" to expectedGeneration,
      "generation" to currentGeneration.generation
    ).apply { diagnosticSource?.let { put("source", it) } })
    if (!supportedSource) {
      val error = IllegalArgumentException("不支持的论坛读取通道")
      recordTerminal("failure", currentGeneration.generation, error)
      throw error
    }
    try {
      val rotation = synchronized(lock) {
        val previous = currentGeneration
        if (expectedGeneration != previous.generation) null else {
          val next = ReadNetworkRuntimeGeneration(nextGenerationNumber++, baseClientTemplate, ManagedForumCookies.jar, selector, previous.gateway)
          previous.markRetiring(traceIdentity, source)
          retiredGenerations[previous.generation] = previous
          pendingRotationFinishes[traceIdentity] = PendingReadRuntimeFinish(
            traceIdentity, source, previous.generation, next.generation, applied = !traceIdentity.startsWith("trace-")
          )
          currentGeneration = next
          previous to next
        }
      }
      if (rotation == null) {
        val current = currentGeneration.generation
        if (!traceIdentity.startsWith("trace-")) recordTerminal("noop", current)
        return@synchronized ForumReadChannelRecovery(false, expectedGeneration, current, 0, 0)
      }
      val (previous, next) = rotation
      Log.i(
        NETWORK_PROXY_LOG_TAG,
        "rotate-read-runtime phase=publish source=$source previousGeneration=${previous.generation} ${runtimeIdentityFields(next)}"
      )
      ReadNetworkDiagnostics.record(linkedMapOf<String, Any>(
        "operation" to "rotate-read-runtime", "phase" to "publish",
        "traceIdentity" to traceIdentity, "source" to source, "previousGeneration" to previous.generation
      ).apply { putAll(runtimeIdentityDiagnosticFields(next)) })
      val queued = previous.dispatcher.queuedCalls()
        .filter { previous.cancelsOnRetirement(it.request()) }
      val registered = imageCallsFor(previous)
      val running = (previous.dispatcher.runningCalls() + registered).distinct().filterNot { it in queued }
        .filter { previous.cancelsOnRetirement(it.request()) }
      queued.forEach(Call::cancel)
      running.forEach(Call::cancel)
      Log.i(
        NETWORK_PROXY_LOG_TAG,
        "rotate-read-runtime phase=cancel source=$source previousGeneration=${previous.generation} " +
          "generation=${next.generation} queued=${queued.size} running=${running.size}"
      )
      ReadNetworkDiagnostics.record(mapOf(
        "operation" to "rotate-read-runtime", "phase" to "cancel",
        "traceIdentity" to traceIdentity, "source" to source,
        "previousGeneration" to previous.generation, "generation" to next.generation,
        "queuedCount" to queued.size, "runningCount" to running.size
      ))
      scheduleDrain(previous)
      ForumReadChannelRecovery(true, previous.generation, next.generation, queued.size, running.size)
    } catch (error: Throwable) {
      if (!terminalRecorded) {
        synchronized(lock) { pendingRotationFinishes.remove(traceIdentity) }
        recordTerminal("failure", currentGeneration.generation, error)
      }
      throw error
    }
  }

  internal fun retainReadNetworkGeneration(expectedGeneration: Long): ReadNetworkGenerationLease = synchronized(lock) {
    val runtime = currentGeneration
    if (runtime.generation != expectedGeneration) {
      return@synchronized ReadNetworkGenerationLease(false, runtime.generation)
    }
    runtime.retainExternalLease()
    ReadNetworkGenerationLease(true, runtime.generation)
  }

  internal fun releaseReadNetworkGeneration(generation: Long): Boolean {
    val runtime = synchronized(lock) {
      generationLocked(generation)?.also { current -> current.releaseExternalLease() }
    } ?: return false
    if (retiredGenerations[generation] === runtime) scheduleDrain(runtime)
    return true
  }

  internal fun acknowledgeReadNetworkRuntimeApply(
    traceIdentity: String,
    previousGeneration: Long,
    generation: Long
  ): Boolean {
    requireReadNetworkTraceIdentity(traceIdentity)
    val finish = synchronized(lock) {
      val pending = pendingRotationFinishes[traceIdentity] ?: return false
      if (
        pending.retiredGeneration != previousGeneration ||
        pending.publishedGeneration != generation
      ) return false
      if (!pending.applied()) null else {
        pendingRotationFinishes.remove(traceIdentity)
        pending
      }
    }
    finish?.let(::recordReadNetworkRuntimeFinish)
    return true
  }

  internal fun installGatewayTransportForTests(
    generation: Long,
    transport: GatewayTransport
  ): Boolean = synchronized(lock) {
    generationLocked(generation)?.installGatewayTransportForTests(transport) ?: false
  }

  private fun generation(generation: Long): ReadNetworkRuntimeGeneration? = synchronized(lock) {
    generationLocked(generation)
  }

  private fun generationLocked(generation: Long): ReadNetworkRuntimeGeneration? =
    currentGeneration.takeIf { current -> current.generation == generation }
      ?: retiredGenerations[generation]

  private fun allGenerationsLocked(): List<ReadNetworkRuntimeGeneration> =
    listOf(currentGeneration) + retiredGenerations.values.filter { generation -> generation !== currentGeneration }

  private fun scheduleDrain(generation: ReadNetworkRuntimeGeneration) {
    synchronized(lock) {
      if (retiredGenerations[generation.generation] !== generation ||
        !scheduledRetirementChecks.add(generation.generation)) return
      runtimeLifecycleExecutor.schedule({
        val stillRetiring = synchronized(lock) {
          scheduledRetirementChecks.remove(generation.generation)
          retiredGenerations[generation.generation] === generation
        }
        if (stillRetiring) drainRetiredGeneration(generation)
      }, 100L, TimeUnit.MILLISECONDS)
    }
  }

  private fun drainRetiredGeneration(generation: ReadNetworkRuntimeGeneration) {
    val queued = generation.dispatcher.queuedCallsCount()
    val running = generation.dispatcher.runningCallsCount()
    val leases = generation.externalLeases()
    val transportActive = generation.activeTransportCalls()
    val traceIdentity = generation.retirementTraceIdentity
      ?: java.lang.Long.toHexString(generation.generation)
    val source = generation.retirementSource
    if (generation.shouldRecordDrainState(queued, running, leases, transportActive)) {
      Log.i(
        NETWORK_PROXY_LOG_TAG,
        "rotate-read-runtime phase=drain generation=${generation.generation} queued=$queued running=$running leases=$leases transportActive=$transportActive"
      )
      ReadNetworkDiagnostics.record(linkedMapOf<String, Any>(
        "operation" to "rotate-read-runtime", "phase" to "drain", "traceIdentity" to traceIdentity,
        "generation" to generation.generation, "queuedCount" to queued, "runningCount" to running,
        "leaseCount" to leases, "transportActiveCount" to transportActive
      ).apply { source?.let { put("source", it) } })
    }
    val shouldFinish = synchronized(lock) {
      if (retiredGenerations[generation.generation] !== generation) return
      if (!generation.isReadyToDrain(TimeUnit.NANOSECONDS.toMillis(System.nanoTime()))) {
        false
      } else {
        generation.sealRetirement()
        retiredGenerations.remove(generation.generation, generation)
        true
      }
    }
    if (!shouldFinish) {
      scheduleDrain(generation)
      return
    }
    generation.finishRetirement()
    markReadNetworkRuntimeDrained(traceIdentity, generation.generation, source)
  }

  private fun markReadNetworkRuntimeDrained(traceIdentity: String, generation: Long, source: String?) {
    val finish = synchronized(lock) {
      val pending = pendingRotationFinishes[traceIdentity] ?: return
      if (pending.retiredGeneration != generation || pending.source != source) return
      if (!pending.drained()) null else {
        pendingRotationFinishes.remove(traceIdentity)
        pending
      }
    }
    finish?.let(::recordReadNetworkRuntimeFinish)
  }

  private fun recordReadNetworkRuntimeFinish(pending: PendingReadRuntimeFinish) {
    Log.i(NETWORK_PROXY_LOG_TAG, "rotate-read-runtime phase=finish generation=${pending.retiredGeneration} outcome=retired")
    ReadNetworkDiagnostics.record(mapOf(
      "operation" to "rotate-read-runtime", "phase" to "finish",
      "traceIdentity" to pending.traceIdentity, "source" to pending.source,
      "generation" to pending.retiredGeneration, "outcome" to "retired"
    ))
  }

  private fun runtimeIdentityFields(generation: ReadNetworkRuntimeGeneration): String =
    runtimeIdentityDiagnosticFields(generation).entries.joinToString(" ") { (k, v) -> "$k=$v" }

  private fun runtimeIdentityDiagnosticFields(generation: ReadNetworkRuntimeGeneration): Map<String, Any> =
    linkedMapOf(
      "generation" to generation.generation,
      "dispatcherId" to opaqueNetworkIdentity(generation.dispatcher),
      "forumPoolId" to opaqueNetworkIdentity(generation.forumConnectionPool),
      "mediaPoolId" to opaqueNetworkIdentity(generation.mediaConnectionPool),
      "imageClientId" to opaqueNetworkIdentity(generation.imageClient)
    )

  internal fun readNetworkDiagnosticEvents(): List<ReadNetworkDiagnosticEvent> =
    ReadNetworkDiagnostics.snapshot()

  fun currentLocalProxy(): Proxy? = routeConnections.proxy

  internal fun encryptedTransport(dns: DohResolver): EchTransport = try {
    EchTransport(dns, requireNotNull(baseClientTemplate.x509TrustManager))
  } catch (error: LinkageError) {
    throw IOException("当前设备无法加载 ECH 组件", error)
  }

  internal fun currentEchTransport(): EchTransport? = routeConnections.ech

  fun currentLocalProxyPort(): Int? = routeConnections.port
}
