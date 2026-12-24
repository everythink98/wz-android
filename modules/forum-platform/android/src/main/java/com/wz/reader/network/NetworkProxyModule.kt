package com.wz.reader

import android.os.Handler
import android.os.Looper
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.content.Context
import android.webkit.WebSettings
import androidx.webkit.ProxyConfig
import androidx.webkit.ProxyController
import androidx.webkit.WebViewFeature
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewStartUpConfig
import androidx.webkit.WebViewStartUpResult
import androidx.webkit.WebViewStartupException
import androidx.webkit.WebViewOutcomeReceiver
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ExecutionException
import java.util.concurrent.ForkJoinPool
import java.util.concurrent.FutureTask
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableMap
import java.net.IDN
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import java.security.MessageDigest
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.Executor
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference
import java.util.concurrent.locks.ReentrantLock

// MainActivity starts the provider while React boots. WebKit shares process startup
// across calls, so the proxy worker can independently await readiness, even headless.
fun startForumWebView(context: Context): CompletableFuture<Unit> {
  val ready = CompletableFuture<Unit>()
  try {
    WebViewCompat.startUpWebView(
      context.applicationContext,
      WebViewStartUpConfig.Builder(ForkJoinPool.commonPool()).build(),
      object : WebViewOutcomeReceiver<WebViewStartUpResult, WebViewStartupException> {
        override fun onResult(result: WebViewStartUpResult) { ready.complete(Unit) }
        override fun onError(error: WebViewStartupException) { ready.completeExceptionally(error) }
      }
    )
  } catch (error: Exception) {
    ready.completeExceptionally(error)
  }
  return ready
}

internal fun readDefaultWebViewUserAgentOnMainThread(
  isMainThread: Boolean,
  postToMainThread: (Runnable) -> Boolean,
  timeoutMs: Long = 10_000L,
  readUserAgent: () -> String
): String {
  if (isMainThread) return readUserAgent()
  // A background UA lookup can start Chromium asynchronously before the first
  // UI-thread WebView initializes it. Keep this shared startup read on main.
  val task = FutureTask<String> { readUserAgent() }
  check(postToMainThread(task)) { "无法调度 WebView User-Agent 读取" }
  return try {
    task.get(timeoutMs, TimeUnit.MILLISECONDS)
  } catch (error: InterruptedException) {
    Thread.currentThread().interrupt()
    throw error
  } catch (error: ExecutionException) {
    throw (error.cause ?: error)
  } finally {
    task.cancel(false)
  }
}

private val WHITESPACE_RUN = Regex("\\s+")
private val DIRECT_EXECUTOR = Executor(Runnable::run)
internal val mainLooperHandler: Handler by lazy { Handler(Looper.getMainLooper()) }

internal class DefaultWebViewUserAgentReader {
  private sealed interface CacheState {
    data object Unread : CacheState
    data class Ready(val value: String) : CacheState
  }
  @Volatile private var state: CacheState = CacheState.Unread

  fun read(
    isMainThread: Boolean,
    postToMainThread: (Runnable) -> Boolean,
    readUserAgent: () -> String
  ): String {
    (state as? CacheState.Ready)?.let { return it.value }
    return readDefaultWebViewUserAgentOnMainThread(isMainThread, postToMainThread, readUserAgent = {
      (state as? CacheState.Ready)?.value ?: run {
        val userAgent = try {
          readUserAgent()
        } catch (error: AssertionError) {
          throw IllegalStateException("默认浏览器身份读取失败", error)
        }
        userAgent.trim().replace(WHITESPACE_RUN, " ").also {
          check(it.isNotEmpty()) { "默认浏览器身份读取失败" }
          state = CacheState.Ready(it)
        }
      }
    })
  }
}

private val processDefaultUserAgentReader = DefaultWebViewUserAgentReader()

internal fun readProcessDefaultWebViewUserAgent(context: Context): String =
  processDefaultUserAgentReader.read(
    isMainThread = Looper.myLooper() == Looper.getMainLooper(),
    postToMainThread = mainLooperHandler::post,
    readUserAgent = { WebSettings.getDefaultUserAgent(context) }
  )

private enum class WebViewProxyCompletion { WAITING, COMPLETED, EXPIRED }

internal fun awaitWebViewProxyOperation(
  timeoutMessage: String,
  timeoutMs: Long = 10_000,
  onTimeoutOrLateCompletion: () -> Unit = {},
  onLateCompletion: () -> Unit = onTimeoutOrLateCompletion,
  start: ((() -> Unit) -> Unit)
) {
  val latch = CountDownLatch(1)
  val completion = AtomicReference(WebViewProxyCompletion.WAITING)
  start {
    if (!completion.compareAndSet(WebViewProxyCompletion.WAITING, WebViewProxyCompletion.COMPLETED) &&
      completion.get() == WebViewProxyCompletion.EXPIRED) {
      onLateCompletion()
    }
    latch.countDown()
  }
  val completed = try {
    latch.await(timeoutMs, TimeUnit.MILLISECONDS)
  } catch (error: InterruptedException) {
    completion.set(WebViewProxyCompletion.EXPIRED)
    onTimeoutOrLateCompletion()
    Thread.currentThread().interrupt()
    throw error
  }
  if (!completed) {
    completion.set(WebViewProxyCompletion.EXPIRED)
    onTimeoutOrLateCompletion()
    throw IllegalStateException(timeoutMessage)
  }
}

internal class SerializedWebViewProxyOperations {
  private val lock = ReentrantLock(true)

  fun <T> run(operation: () -> T): T {
    lock.lock()
    return try {
      operation()
    } finally {
      lock.unlock()
    }
  }
}

internal class OwnedProxyServerRegistry {
  private sealed interface WebViewConfirmation {
    data object Unconfirmed : WebViewConfirmation
    data class Confirmed(val profile: NetworkRoute?) : WebViewConfirmation
  }
  private sealed interface Ownership {
    data object Unowned : Ownership
    data class Owned(
      val owner: Long,
      val server: LocalNetworkProxyServer?,
      val webView: WebViewConfirmation = WebViewConfirmation.Unconfirmed
    ) : Ownership
  }
  private val lock = Any()
  private var latestOwner = 0L
  private var latestOwnerRetired = false
  private var ownership: Ownership = Ownership.Unowned
  private var stateGeneration = 0L

  // The caller holds the shared WebView operation lock through apply and confirmation.
  fun apply(owner: Long, profile: NetworkRoute?, operation: () -> Int?): Int? {
    synchronized(lock) {
      check(owner == latestOwner && !latestOwnerRetired) { "代理 bridge 已失效" }
      val current = ownership
      if (current is Ownership.Owned && current.webView is WebViewConfirmation.Confirmed &&
        current.webView.profile == profile) {
        ownership = current.copy(owner = owner)
        return current.server?.port
      }
    }
    return operation()
  }

  fun confirmWebView(owner: Long, profile: NetworkRoute?, expectedGeneration: Long): Boolean = synchronized(lock) {
    val current = ownership
    if (current !is Ownership.Owned || current.owner != owner || latestOwner != owner ||
      stateGeneration != expectedGeneration || (profile == null) != (current.server == null)) {
      return@synchronized false
    }
    ownership = current.copy(webView = WebViewConfirmation.Confirmed(profile))
    true
  }

  fun markWebViewUnconfirmed() {
    synchronized(lock) {
      val current = ownership
      if (current is Ownership.Owned) {
        ownership = current.copy(webView = WebViewConfirmation.Unconfirmed)
      }
      stateGeneration += 1
    }
  }

  fun register(owner: Long) {
    synchronized(lock) {
      if (owner > latestOwner) {
        latestOwner = owner
        latestOwnerRetired = false
      }
    }
  }

  fun begin(owner: Long, onBegin: () -> Unit): LocalNetworkProxyServer? = synchronized(lock) {
    check(owner == latestOwner && !latestOwnerRetired) { "代理 bridge 已失效" }
    val previous = (ownership as? Ownership.Owned)?.server
    ownership = Ownership.Owned(owner, null)
    onBegin()
    stateGeneration += 1
    previous
  }

  fun commit(owner: Long, next: LocalNetworkProxyServer?, onCommit: () -> Unit): Boolean = synchronized(lock) {
    val current = ownership
    if (current !is Ownership.Owned || current.owner != owner || latestOwner != owner) {
      return@synchronized false
    }
    ownership = Ownership.Owned(owner, next)
    onCommit()
    stateGeneration += 1
    true
  }

  fun commitAppliedWebView(
    owner: Long, next: LocalNetworkProxyServer?, profile: NetworkRoute?, expectedGeneration: Long, onCommit: () -> Unit
  ): Boolean = synchronized(lock) {
    // A late callback can invalidate the transition while Chromium applies the override.
    if (stateGeneration != expectedGeneration || (profile == null) != (next == null)) return@synchronized false
    if (!commit(owner, next, onCommit)) return@synchronized false
    confirmWebView(owner, profile, stateGeneration)
  }

  fun release(owner: Long, onRelease: () -> Unit): LocalNetworkProxyServer? = synchronized(lock) {
    val current = ownership
    if (current !is Ownership.Owned || current.owner != owner) {
      return@synchronized null
    }
    val previous = current.server
    ownership = Ownership.Unowned
    onRelease()
    stateGeneration += 1
    previous
  }

  fun retire(owner: Long, onRelease: () -> Unit): LocalNetworkProxyServer? = synchronized(lock) {
    if (latestOwner == owner) latestOwnerRetired = true
    release(owner, onRelease)
  }

  fun requireCurrent(owner: Long) {
    synchronized(lock) {
      val current = ownership
      check(current is Ownership.Owned && current.owner == owner && latestOwner == owner) { "代理 bridge 已失效" }
    }
  }

  fun generation(): Long = synchronized(lock) { stateGeneration }
}

internal fun restoreWebViewProxyIfStateChanged(
  registry: OwnedProxyServerRegistry,
  expectedGeneration: Long,
  restore: () -> Unit
) {
  if (registry.generation() != expectedGeneration) {
    restore()
  }
}

internal class NetworkProxyWorkers {
  val proxyChanges = Executors.newSingleThreadExecutor()
  val readsAndCookies = Executors.newSingleThreadExecutor()

  fun shutdownNow(): List<Runnable> = proxyChanges.shutdownNow() + readsAndCookies.shutdownNow()
}

internal fun webViewProxyConfig(port: Int) = ProxyConfig.Builder()
  .addProxyRule("http://127.0.0.1:$port")
  .removeImplicitRules()
  .addBypassRule("localhost")
  .addBypassRule("*.localhost")
  .addBypassRule("127.0.0.0/8")
  .addBypassRule("10.0.2.2")
  .addBypassRule("[::1]")
  .build()

class NetworkProxyModule(private val reactContext: ReactApplicationContext) : ReactContextBaseJavaModule(reactContext) {
  private val workers = NetworkProxyWorkers()
  private val owner = ownerIds.incrementAndGet()
  @Volatile private var invalidated = false

  private val loginDeletionListener: () -> Unit = {
    if (!invalidated && reactContext.hasActiveReactInstance())
      reactContext.emitDeviceEvent("linuxDoLoginCookieDeleted", null)
  }
  private val imageDimensionListener: (String, String, Int, Int) -> Unit = { session, trace, width, height ->
    if (!invalidated && reactContext.hasActiveReactInstance()) {
      reactContext.emitDeviceEvent("forumImageDimensions", Arguments.createMap().apply {
        putString("sessionId", session)
        putString("traceId", trace)
        putInt("width", width)
        putInt("height", height)
      })
    }
  }
  private val connectivity = reactContext.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
  // Invalidate only. The bridge reads the app's current default outside the callback,
  // so a late loss of the old network cannot override its replacement.
  private val defaultNetworkCallback = object : ConnectivityManager.NetworkCallback() {
    private fun changed() {
      if (!invalidated && reactContext.hasActiveReactInstance())
        reactContext.emitDeviceEvent("forumDefaultNetworkChanged", null)
    }

    override fun onAvailable(network: Network) = changed()
    override fun onCapabilitiesChanged(network: Network, capabilities: NetworkCapabilities) = changed()
    override fun onLost(network: Network) = changed()
  }

  init {
    // Startup and foreground reads still work if Android refuses another callback.
    runCatching { connectivity.registerDefaultNetworkCallback(defaultNetworkCallback) }
    proxyServers.register(owner)
    LinuxDoCookieResponses.loginDeletionListener.set(loginDeletionListener)
    NetworkProxyRuntime.imageDimensionListener.set(imageDimensionListener)
  }

  override fun getName(): String = "NetworkProxyModule"

  private inner class WorkerTask(val promise: Promise, val errorCode: String, val action: () -> Unit) : Runnable {
    fun reject() = promise.reject(errorCode, "代理 bridge 已失效")
    override fun run() {
      if (invalidated) reject() else action()
    }
  }

  private fun runOnWorker(
    promise: Promise, errorCode: String, worker: Executor = workers.readsAndCookies, action: () -> Unit
  ) {
    val task = WorkerTask(promise, errorCode, action)
    try { worker.execute(task) } catch (_: RejectedExecutionException) { task.reject() }
  }

  @ReactMethod
  fun getDefaultWebViewUserAgent(promise: Promise) {
    runOnWorker(promise, "E_DEFAULT_USER_AGENT") {
      try {
        val userAgent = readProcessDefaultWebViewUserAgent(reactContext)
        check(!invalidated) { "默认浏览器身份 bridge 已失效" }
        promise.resolve(userAgent)
      } catch (error: Exception) {
        promise.reject("E_DEFAULT_USER_AGENT", "默认浏览器身份读取失败", error)
      }
    }
  }

  @ReactMethod
  fun applyProxy(profile: ReadableMap?, promise: Promise) {
    runOnWorker(promise, "proxy_apply_failed", workers.proxyChanges) {
      var transitionStarted = false
      var nextServer: LocalNetworkProxyServer? = null
      try {
        val appliedPort = webViewProxyOperations.run {
          check(!invalidated) { "代理 bridge 已销毁" }
          val parsed = profile?.let { parseProfile(it) }
          NetworkProxyRuntime.install(reactContext)
          proxyServers.apply(owner, parsed) {
            // ProxyController can load the provider without starting Chromium. Newer
            // providers reject its blocking worker-thread calls until startup completes.
            startForumWebView(reactContext).get(10, TimeUnit.SECONDS)
            check(!invalidated) { "代理 bridge 已销毁" }
            if (parsed != null && !WebViewFeature.isFeatureSupported(WebViewFeature.PROXY_OVERRIDE)) {
              throw UnsupportedOperationException("当前 WebView 不支持应用代理")
            }
            beginTransition()
            transitionStarted = true
            val generation = proxyServers.generation()
            val port = if (parsed == null) {
              clearWebViewProxy()
              if (!commitServer(null, parsed, generation)) {
                throw IllegalStateException("代理 bridge 已被替换")
              }
              null
            } else {
              val server = LocalNetworkProxyServer(parsed, connectivity = connectivity)
              nextServer = server
              server.start()
              applyWebViewProxy(server.port)
              if (!commitServer(server, parsed, generation)) {
                throw IllegalStateException("代理 bridge 已被替换")
              }
              nextServer = null // Publication transfers cleanup to the shared owner.
              server.port
            }
            port
          }
        }
        promise.resolve(statusMap(true, appliedPort))
      } catch (error: Exception) {
        if (transitionStarted) {
          if (releaseOwnedServer()) restoreWebViewProxyFromRuntime()
        }
        nextServer?.stop()
        promise.reject("proxy_apply_failed", error.message ?: "代理启动失败", error)
      }
    }
  }

  @ReactMethod
  fun readConnectLevelSessionFingerprint(promise: Promise) {
    val fingerprint = runCatching {
      val token = ManagedForumCookies.readHeader("https://connect.linux.do/").orEmpty()
        .splitToSequence(';')
        .map(String::trim)
        .filter { it.startsWith("auth.session-token=") }
        .map { it.substringAfter('=').trim() }
        .filter(String::isNotEmpty)
        .distinct()
        .singleOrNull() ?: return@runCatching null
      MessageDigest.getInstance("SHA-256").digest("connect-level\u0000$token".toByteArray()).toHexString()
    }.getOrNull()
    promise.resolve(fingerprint)
  }

  private inline fun resolveCatching(promise: Promise, code: String, message: String, action: () -> Any?) {
    try { promise.resolve(action()) } catch (error: Exception) { promise.reject(code, message, error) }
  }

  @ReactMethod
  fun readManagedCookieHeader(exactUrl: String, promise: Promise) =
    resolveCatching(promise, "cookie_read_failed", "无法读取当前 WebView Cookie") {
      Arguments.createMap().apply {
        if (!ManagedForumCookies.supports(exactUrl)) putString("status", "unsupported")
        else {
          putString("status", "ok")
          putString("header", ManagedForumCookies.readHeader(exactUrl).orEmpty())
        }
      }
    }

  @ReactMethod
  fun recoverForumReadChannel(source: String, expectedGeneration: Double, traceIdentity: String, promise: Promise) {
    runOnWorker(promise, "forum_read_channel_recovery_failed") {
      try {
        val result = NetworkProxyRuntime.recoverForumReadChannel(
          source, requireReadNetworkGeneration(expectedGeneration), traceIdentity
        )
        promise.resolve(Arguments.createMap().apply {
          putBoolean("ok", true)
          putBoolean("rotated", result.rotated)
          putDouble("previousGeneration", result.previousGeneration.toDouble())
          putDouble("generation", result.generation.toDouble())
          putInt("canceledQueued", result.canceledQueued)
          putInt("canceledRunning", result.canceledRunning)
        })
      } catch (error: Exception) {
        promise.reject("forum_read_channel_recovery_failed", error.message ?: "论坛读取通道自愈失败", error)
      }
    }
  }

  @ReactMethod
  fun retainReadNetworkGeneration(generation: Double, promise: Promise) =
    resolveCatching(promise, "read_network_generation_retain_failed", "无法保留读取网络运行时") {
      val lease = NetworkProxyRuntime.retainReadNetworkGeneration(requireReadNetworkGeneration(generation))
      Arguments.createMap().apply {
        putBoolean("retained", lease.retained)
        putDouble("generation", lease.generation.toDouble())
      }
    }

  @ReactMethod
  fun acknowledgeReadNetworkRuntimeApply(
    traceIdentity: String,
    previousGeneration: Double,
    generation: Double,
    promise: Promise
  ) = resolveCatching(promise, "read_network_runtime_apply_ack_failed", "无法确认读取网络运行时状态发布") {
    NetworkProxyRuntime.acknowledgeReadNetworkRuntimeApply(
      traceIdentity, requireReadNetworkGeneration(previousGeneration), requireReadNetworkGeneration(generation)
    )
  }

  @ReactMethod
  fun releaseReadNetworkGeneration(generation: Double, promise: Promise) =
    resolveCatching(promise, "read_network_generation_release_failed", "无法释放读取网络运行时") {
      NetworkProxyRuntime.releaseReadNetworkGeneration(requireReadNetworkGeneration(generation))
    }

  @ReactMethod
  fun getSystemNetworkType(promise: Promise) {
    val type = try {
      val network = connectivity.activeNetwork
      val caps = network?.let(connectivity::getNetworkCapabilities)
      when {
        network == null -> "offline"
        caps == null -> "unknown"
        caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN) -> "vpn"
        caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "wifi"
        caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "cellular"
        caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> "ethernet"
        else -> "unknown"
      }
    } catch (_: SecurityException) { "unknown" }
    promise.resolve(type)
  }

  @ReactMethod
  fun readNetworkDiagnosticEvents(promise: Promise) =
    resolveCatching(promise, "network_diagnostics_read_failed", "无法读取原生网络诊断") {
      Arguments.createArray().apply {
        NetworkProxyRuntime.readNetworkDiagnosticEvents().forEach { event ->
          pushMap(Arguments.createMap().apply {
            putDouble("timeMs", event.timeMs.toDouble())
            event.fields.forEach { (key, value) ->
              when (value) {
                is Boolean -> putBoolean(key, value)
                is Number -> putDouble(key, value.toDouble())
                is String -> putString(key, value)
              }
            }
          })
        }
      }
    }

  @ReactMethod
  fun setLinuxDoCookieResponseBarrier(blocked: Boolean, reason: String, diagnostics: ReadableMap, promise: Promise) {
    runOnWorker(promise, "cookie_barrier_failed") {
      try {
        LinuxDoCookieResponses.store.setBarrier(blocked, reason, diagnostics.toNonNullMap())
        promise.resolve(null)
      } catch (_: Exception) {
        promise.reject("cookie_barrier_failed", "登录会话交接未完成，请重试")
      }
    }
  }

  @ReactMethod
  fun setLinuxDoMediaRecheck(owner: String, active: Boolean, promise: Promise) {
    LinuxDoCookieResponses.store.setMediaRecheck(owner, active)
    promise.resolve(null)
  }

  @ReactMethod
  fun clearManagedLoginCookies(source: String, diagnostics: ReadableMap, promise: Promise) {
    runOnWorker(promise, "cookie_clear_failed") {
      try {
        promise.resolve(ManagedForumCookies.clearLoginCookies(source, diagnostics.toNonNullMap()))
      } catch (error: Exception) {
        promise.reject("cookie_clear_failed", "无法清除登录 Cookie", error)
      }
    }
  }

  private fun ReadableMap.toNonNullMap(): Map<String, Any> = buildMap {
    toHashMap().forEach { (key, value) -> if (value != null) put(key, value) }
  }

  @ReactMethod(isBlockingSynchronousMethod = true)
  fun normalizeProxyDnsName(host: String): String? = try {
    IDN.toASCII(host, IDN.USE_STD3_ASCII_RULES)
  } catch (_: IllegalArgumentException) {
    null
  }

  private fun parseProfile(profile: ReadableMap): NetworkRoute {
    val protocol = profile.getString("protocol") ?: "http"
    if (protocol == "doh") {
      val endpoint = requireNotNull(profile.getString("endpoint")?.toHttpUrlOrNull()) { "DoH 服务地址无效" }
      return EncryptedDnsProfile(endpoint)
    }
    val host = profile.getString("host")?.trim().orEmpty()
    val port = if (profile.hasKey("port")) profile.getDouble("port").toInt() else 0
    val username = if (profile.hasKey("username")) profile.getString("username")?.trim() else null
    val password = if (profile.hasKey("password")) profile.getString("password") else null
    require(protocol == "http" || protocol == "socks5") { "代理类型不正确" }
    require(host.isNotBlank()) { "服务器不能为空" }
    require(port in 1..65535) { "端口必须是 1-65535" }
    val connectionHost = if (host.any { it.code > 127 }) {
      requireNotNull(normalizeProxyDnsName(host)) { "服务器域名无效" }
    } else host
    return NetworkProxyProfile(protocol, connectionHost, port, username?.ifBlank { null }, password)
  }

  private fun applyWebViewProxy(port: Int) {
    if (!WebViewFeature.isFeatureSupported(WebViewFeature.PROXY_OVERRIDE)) {
      throw UnsupportedOperationException("当前 WebView 不支持应用内代理")
    }
    webViewProxyOperations.run {
      proxyServers.requireCurrent(owner)
      awaitWebViewProxyOperation("WebView 代理设置超时", onTimeoutOrLateCompletion = ::restoreWebViewProxyFromRuntime) { complete ->
        ProxyController.getInstance().setProxyOverride(webViewProxyConfig(port), DIRECT_EXECUTOR, complete)
      }
    }
  }

  private fun clearWebViewProxy() {
    if (!WebViewFeature.isFeatureSupported(WebViewFeature.PROXY_OVERRIDE)) return
    webViewProxyOperations.run {
      proxyServers.requireCurrent(owner)
      awaitWebViewProxyOperation("WebView 代理清除超时", onTimeoutOrLateCompletion = ::restoreWebViewProxyFromRuntime) { complete ->
        ProxyController.getInstance().clearProxyOverride(DIRECT_EXECUTOR, complete)
      }
    }
  }

  private fun restoreWebViewProxyFromRuntime() {
    proxyServers.markWebViewUnconfirmed()
    try {
      webViewProxyRestoreExecutor.execute {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.PROXY_OVERRIDE)) return@execute
        try {
          webViewProxyOperations.run {
            val generation = proxyServers.generation()
            val port = NetworkProxyRuntime.currentLocalProxyPort()
            awaitWebViewProxyOperation(
              "WebView 代理恢复超时",
              onLateCompletion = {
                restoreWebViewProxyIfStateChanged(proxyServers, generation, ::restoreWebViewProxyFromRuntime)
              }
            ) { complete ->
              val controller = ProxyController.getInstance()
              if (port == null) controller.clearProxyOverride(DIRECT_EXECUTOR, complete)
              else controller.setProxyOverride(webViewProxyConfig(port), DIRECT_EXECUTOR, complete)
            }
          }
        } catch (_: Exception) {
        }
      }
    } catch (_: Exception) {
    }
  }

  private fun statusMap(ok: Boolean, port: Int?) = Arguments.createMap().apply {
    putBoolean("ok", ok)
    if (port != null) putDouble("port", port.toDouble())
  }

  private fun beginTransition() {
    val previous = webViewProxyOperations.run {
      proxyServers.begin(owner) {
        NetworkProxyRuntime.blockNetworkRequests()
      }
    }
    previous?.stop()
  }

  private fun commitServer(next: LocalNetworkProxyServer?, profile: NetworkRoute?, generation: Long): Boolean = webViewProxyOperations.run {
    val ech = next?.encryptedDns?.let(NetworkProxyRuntime::encryptedTransport)
    !invalidated && proxyServers.commitAppliedWebView(owner, next, profile, generation) {
      NetworkProxyRuntime.setLocalProxyPort(next?.port, ech)
    }
  }

  private fun releaseOwnedServer(): Boolean {
    var released = false
    val previous = webViewProxyOperations.run {
      proxyServers.release(owner) {
        released = true
        NetworkProxyRuntime.blockNetworkRequests()
      }
    }
    previous?.stop()
    return released
  }

  override fun invalidate() {
    invalidated = true
    runCatching { connectivity.unregisterNetworkCallback(defaultNetworkCallback) }
    LinuxDoCookieResponses.loginDeletionListener.compareAndSet(loginDeletionListener, null)
    NetworkProxyRuntime.imageDimensionListener.compareAndSet(imageDimensionListener, null)
    workers.shutdownNow().filterIsInstance<WorkerTask>().forEach { it.reject() }
    var released = false
    val server = proxyServers.retire(owner) {
      released = true
      NetworkProxyRuntime.blockNetworkRequests()
    }
    server?.stop()
    if (released) restoreWebViewProxyFromRuntime()
    super.invalidate()
  }

  companion object {
    private val ownerIds = AtomicLong()
    private val proxyServers = OwnedProxyServerRegistry()
    private val webViewProxyOperations = SerializedWebViewProxyOperations()
    private val webViewProxyRestoreExecutor = Executors.newSingleThreadExecutor { runnable ->
      Thread(runnable, "WzWebViewProxyRestore").apply { isDaemon = true }
    }
  }
}
