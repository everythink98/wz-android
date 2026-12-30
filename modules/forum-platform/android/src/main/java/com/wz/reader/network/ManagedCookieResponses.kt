package com.wz.reader

import android.webkit.CookieManager
import androidx.webkit.CookieManagerCompat
import androidx.webkit.WebViewFeature
import java.io.IOException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicIntegerArray
import java.util.concurrent.atomic.AtomicReference
import okhttp3.Call
import okhttp3.Cookie
import okhttp3.Interceptor
import okhttp3.Request
import okhttp3.Response

// Request-local observations only; CookieManager is the sole credential store.
internal fun cookieHeaderValues(header: String?, name: String): List<String> {
  if (header.isNullOrEmpty()) return emptyList()
  val result = ArrayList<String>(2)
  var start = 0
  val len = header.length
  while (start < len) {
    val sep = header.indexOf(';', start).let { if (it < 0) len else it }
    var left = start
    var right = sep
    while (left < right && header[left].isWhitespace()) left++
    while (right > left && header[right - 1].isWhitespace()) right--
    var eq = left
    while (eq < right && header[eq] != '=') eq++
    if (eq < right && eq - left == name.length && header.regionMatches(left, name, 0, name.length)) {
      result.add(header.substring(eq + 1, right))
    }
    start = sep + 1
  }
  return result
}

internal fun cfClearanceValues(header: String?): List<String> = cookieHeaderValues(header, "cf_clearance")

internal fun cfClearanceCookieHeader(header: String?): String =
  cfClearanceValues(header).filter(String::isNotBlank).joinToString("; ") { "cf_clearance=$it" }

internal class CookieResponseScope(val epoch: Long) {
  private sealed interface Access {
    val url: String?
    data class Unmanaged(override val url: String?) : Access
    data class Managed(override val url: String) : Access
    data class Downgraded(override val url: String) : Access
  }
  private var access: Access = Access.Unmanaged(null)
  val downgraded: Boolean get() = access is Access.Downgraded
  val url: String? get() = access.url
  val managedRead: Boolean get() = access is Access.Managed

  fun readOnlyMedia(request: Request): Boolean = !managedRead && request.tag(ForumMediaRequestTag::class.java) != null

  fun observe(url: String, source: String?) {
    access = if (source != "linuxdo" || access is Access.Downgraded) Access.Downgraded(url) else Access.Managed(url)
  }
}

internal class CookieResponseBatch(val size: Int) {
  val done = CountDownLatch(size)
  val abandoned = AtomicBoolean(false)
  private val next = AtomicInteger()
  private val results = AtomicIntegerArray(size) // 0 pending, 1 accepted, 2 rejected, 3 not submitted
  val successful: Boolean get() = (0 until size).all { results.get(it) <= 1 }
  private val settled = AtomicReference<(() -> Unit)?>(null)
  fun complete(accepted: Boolean, index: Int = next.getAndIncrement()) {
    finish(index, if (accepted) 1 else 2)
  }
  fun skip(index: Int) = finish(index, 3)
  private fun finish(index: Int, result: Int) {
    if (!results.compareAndSet(index, 0, result)) return
    done.countDown()
    if (done.count == 0L) settled.getAndSet(null)?.invoke()
  }
  fun whenSettled(callback: () -> Unit) {
    settled.set(callback)
    if (done.count == 0L) settled.getAndSet(null)?.invoke()
  }
  fun result(index: Int) = when (results.get(index)) { 1 -> "accepted"; 2 -> "rejected"; 3 -> "not_submitted"; else -> "pending" }
  fun await(timeoutMs: Long): Boolean = done.await(timeoutMs, TimeUnit.MILLISECONDS)
}

private fun loginCookieValues(header: String?): List<String> = cookieHeaderValues(header, "_t")

internal fun loginCookieValue(header: String?): String? = loginCookieValues(header).firstOrNull { it.isNotEmpty() }

private val BARRIER_REASONS = setOf("startup", "source-change", "surface-open", "surface-close", "identity-change", "explicit-clear")
private val BARRIER_DIAGNOSTIC_KEYS = setOf("appSessionId", "traceId", "surfaceGeneration")

internal fun cookieEndpoint(request: Request): String = when {
  request.url.encodedPath == "/session/current.json" -> "auth"
  request.url.host == "connect.linux.do" -> "connect"
  request.url.encodedPath == "/site.json" -> "site-config"
  request.url.encodedPath.startsWith("/categories") -> "categories"
  request.url.encodedPath.startsWith("/notifications") -> "notifications"
  request.url.encodedPath.startsWith("/t/") -> "topic"
  request.url.encodedPath.startsWith("/latest") || request.url.encodedPath.startsWith("/top") -> "feed"
  else -> "other"
}

internal fun cookieResponseItem(request: Request, value: String, index: Int): Map<String, Any> {
  val cookie = Cookie.parse(request.url, value)
  val name = value.substringBefore('=').trim()
  val expired = cookie != null && cookie.expiresAt <= System.currentTimeMillis()
  return mapOf(
    "cookieIndex" to index,
    "cookieKind" to when (name) {
      "_t" -> "login"; "_forum_session" -> "session"; "cf_clearance" -> "clearance"
      "_cfuvid", "__cf_bm" -> "bot-management"
      "auth.session-token" -> "connect"; else -> "other"
    },
    "cookieAction" to if (cookie == null) "unknown" else if (expired) "delete" else "set",
    "cookieLifetime" to if (cookie == null) "unknown" else if (expired) "expired" else if (cookie.persistent) "persistent" else "session"
  )
}

private data class PendingCookieWrite(
  val batch: CookieResponseBatch,
  val fields: Map<String, Any>,
  val items: List<Map<String, Any>>,
  val started: Long,
  val checkLoginDeletionUrl: String?
)

internal class ManagedCookieResponses(
  private val reader: (String) -> String?,
  private val writer: (String, List<String>) -> CookieResponseBatch,
  private val report: (Map<String, Any>) -> Unit = {},
  private val timeoutMs: Long = 5000L,
  private val flusher: () -> Unit = {},
  private val background: (() -> Unit) -> Unit = {},
  private val cookieInfoReader: () -> List<String>? = { null },
  private val onLoginCookieDeleted: () -> Unit = {}
) {
  // ponytail: serialize platform writes only; network requests remain concurrent.
  private val lock = Any()
  @Volatile private var epoch = 0L
  private val mediaRecheck = AtomicReference<String?>(null)

  fun setMediaRecheck(owner: String, active: Boolean) {
    if (active) mediaRecheck.set(owner) else mediaRecheck.updateAndGet { current -> if (current == owner) null else current }
  }

  fun isMediaRechecking(): Boolean = mediaRecheck.get() != null
  @Volatile private var writeSequence = 0L // Media can report the latest sequence without taking the writer lock.
  private data class Handoff(val blocked: Boolean, val surfaceClearance: List<String>? = null)
  private class Persistence(val pending: PendingCookieWrite?, val dirty: Map<String, Any>?) {
    companion object { val Clean = Persistence(null, null) }
  }
  private var handoff = Handoff(blocked = false)
  private var persistence = Persistence.Clean
  private val local = ThreadLocal<CookieResponseScope?>()

  private fun updatePersistence(pending: PendingCookieWrite?, dirty: Map<String, Any>?) {
    persistence = if (pending == null && dirty == null) Persistence.Clean else Persistence(pending, dirty)
  }

  private fun emit(fields: Map<String, Any>) = emitEvent { putAll(fields) }

  private inline fun emitEvent(populate: MutableMap<String, Any>.() -> Unit) {
    try {
      report(LinkedHashMap<String, Any>(20).apply {
        put("source", "linuxdo"); put("phase", "finish"); put("outcome", "success")
        populate()
      })
    } catch (_: Exception) { /* Diagnostics must not affect authentication. */ }
  }

  fun <T> within(block: () -> T): T {
    val previous = local.get()
    local.set(CookieResponseScope(epoch))
    try { return block() } finally {
      if (previous == null) local.remove() else local.set(previous)
    }
  }

  internal fun connectionEpoch(): Long = local.get()?.epoch ?: epoch

  fun observed(url: String, source: String?) {
    local.get()?.observe(url, source)
  }

  fun sending(request: Request, call: Call?) {
    val scope = local.get() ?: return
    if (request.url.host != "linux.do" && !request.url.host.endsWith(".linux.do")) return
    val cookieHeader = request.header("Cookie")
    val clearance = cfClearanceValues(cookieHeader)
    val login = loginCookieValues(cookieHeader)
    val stored = if (scope.readOnlyMedia(request)) null else runCatching { reader(request.url.toString()) }
    emitEvent {
      putRequestFields(request, call, this)
      put("operation", "cookie-request"); put("cookieTransport", request.cookieTransport())
      put("requestCookieEpoch", scope.epoch); put("cookieEpoch", epoch)
      put("hasCfClearance", clearance.any { it.isNotEmpty() })
      put("cfClearanceCount", clearance.size); put("cfClearanceDistinctCount", clearance.distinct().size)
      put("loginCookieCount", login.size); put("hasLoginCookie", login.any { it.isNotEmpty() })
      if (stored?.isSuccess == true) {
        val storedHeader = stored.getOrNull()
        val storedClearance = cfClearanceValues(storedHeader)
        val storedLogin = loginCookieValues(storedHeader)
        put("hasStoredCfClearance", storedClearance.any { it.isNotEmpty() })
        put("isCfClearanceCurrent", clearance == storedClearance)
        put("storedCfClearanceCount", storedClearance.size)
        put("storedCfClearanceDistinctCount", storedClearance.distinct().size)
        put("storedLoginCookieCount", storedLogin.size); put("isLoginCookieCurrent", login == storedLogin)
      }
      request.header("User-Agent")?.let { put("userAgentHash", "%08x".format(it.hashCode())) }
    }
  }

  private fun putRequestFields(request: Request, call: Call?, target: MutableMap<String, Any>) {
    request.tag(RequestDiagnosticTag::class.java)?.putFields(target)
    request.tag(ImageDiagnosticTag::class.java)?.putFields(target)
    call?.let { target["callId"] = opaqueNetworkIdentity(it) }
    target["cookieEndpoint"] = cookieEndpoint(request)
    target["method"] = request.method
  }

  private fun requestFields(request: Request, call: Call?): Map<String, Any> =
    LinkedHashMap<String, Any>(10).also { putRequestFields(request, call, it) }

  private fun settlePending(waitMs: Long): Boolean {
    val write = persistence.pending ?: return true
    if (!write.batch.await(waitMs)) return false
    updatePersistence(null, write.fields)
    write.items.forEachIndexed { index, item ->
      emit(write.fields + item + mapOf("operation" to "cookie-response", "cookieResult" to "settled",
        "cookieAccepted" to write.batch.result(index),
        "outcome" to if (write.batch.result(index) == "accepted") "success" else "failure",
        "elapsedMs" to TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - write.started)))
    }
    write.checkLoginDeletionUrl?.let { url ->
      if (runCatching { loginCookieValue(reader(url)) == null }.getOrDefault(false))
        background(onLoginCookieDeleted)
    }
    return true
  }

  private fun flushDirty(): Boolean {
    val fields = persistence.dirty ?: return true
    val start = System.nanoTime()
    try {
      flusher()
      updatePersistence(persistence.pending, null)
      emit(fields + mapOf("operation" to "cookie-persist", "cookieResult" to "persisted",
        "elapsedMs" to TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - start)))
      return true
    } catch (_: Exception) {
      emit(fields + mapOf("operation" to "cookie-persist", "cookieResult" to "flush_failed", "outcome" to "failure",
        "elapsedMs" to TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - start)))
      return false
    }
  }

  fun setBarrier(value: Boolean, reason: String = "identity-change", diagnostics: Map<String, Any> = emptyMap()) = synchronized(lock) {
    require(reason in BARRIER_REASONS)
    if (reason != "startup" || handoff.blocked != value) epoch++
    handoff = handoff.copy(blocked = true)
    val clearance = if (reason == "startup") null else runCatching { cfClearanceValues(reader("https://linux.do/")) }
    if (reason == "surface-open") handoff = handoff.copy(surfaceClearance = clearance?.getOrNull())
    val fields = buildMap<String, Any> {
      for ((key, entryValue) in diagnostics) if (key in BARRIER_DIAGNOSTIC_KEYS) put(key, entryValue)
      put("operation", "cookie-barrier")
      put("cookieEpoch", epoch)
      put("cookieBarrierReason", reason)
      if (reason != "startup") {
        runCatching { loginCookieValue(reader("https://linux.do/")) != null }.getOrNull()?.let { put("hasLoginCookie", it) }
      }
      val surfaceTransition = reason == "surface-open" || reason == "surface-close"
      if (surfaceTransition) {
        put("cookieTransport", "webview")
        putAll(cookieInfoFields())
      }
      if (clearance?.isSuccess == true) {
        val values = clearance.getOrThrow()
        put("hasCfClearance", values.any { it.isNotEmpty() })
        if (reason == "surface-close" && handoff.surfaceClearance != null) {
          put("didCfClearanceChange", handoff.surfaceClearance != values)
        }
      }
    }
    if (reason == "surface-close" || reason == "identity-change" || reason == "explicit-clear") {
      handoff = handoff.copy(surfaceClearance = null)
    }
    emit(fields + mapOf("phase" to "intent", "cookieBarrierBlocked" to true))
    if (!settlePending(timeoutMs)) {
      emit(fields + mapOf("cookieResult" to "callback_timeout", "outcome" to "failure"))
      throw IOException("Cookie response barrier unavailable")
    }
    // WebView owns its internal responses; its handoff still needs an explicit durable flush.
    if (reason == "surface-close") updatePersistence(persistence.pending, fields)
    if (!flushDirty()) throw IOException("Cookie persistence unavailable")
    handoff = handoff.copy(blocked = value)
    emit(fields + mapOf("cookieBarrierBlocked" to value))
  }

  private fun cookieInfoFields(): Map<String, Any> = try {
    val info = cookieInfoReader()
    if (info == null) mapOf("cfClearanceInfoResult" to "unsupported")
    else {
      val clearance = info.filter { it.substringBefore(';').trim().startsWith("cf_clearance=") }
      val partitioned = clearance.count { value ->
        value.split(';').drop(1).any { it.trim().equals("Partitioned", ignoreCase = true) }
      }
      mapOf("cfClearanceInfoResult" to "success", "cfClearancePartitionedCount" to partitioned,
        "cfClearanceUnpartitionedCount" to clearance.size - partitioned)
    }
  } catch (_: Exception) { mapOf("cfClearanceInfoResult" to "failed") }

  fun receive(response: Response, call: Call? = null) {
    val scope = local.get() ?: return
    val values = response.headers.values("Set-Cookie")
    val url = response.request.url.toString()
    val host = response.request.url.host
    if (!scope.managedRead && host != "linux.do" && !host.endsWith(".linux.do")) return
    fun fields() = requestFields(response.request, call) + mapOf("cookieCount" to values.size,
      "status" to response.code, "requestCookieEpoch" to scope.epoch, "cookieEpoch" to epoch)
    val items = values.mapIndexed { index, value -> cookieResponseItem(response.request, value, index) }
    fun record(reason: String, outcome: String = "noop", observed: List<Map<String, Any>> = items) {
      val event = fields() + mapOf("operation" to "cookie-response", "cookieResult" to reason,
        "cookieWriteSequence" to writeSequence, "outcome" to outcome)
      (observed.ifEmpty { listOf(emptyMap()) }).forEach { item -> emit(event + item) }
    }
    val denied = when {
      scope.downgraded -> "redirect_denied"
      !scope.managedRead || scope.url != url -> "source_denied"
      else -> null
    }
    if (denied != null && scope.readOnlyMedia(response.request)) {
      record(denied)
      return
    }
    synchronized(lock) {
      if (denied != null) { record(denied); return }
      if (handoff.blocked) { record("barrier_blocked"); return }
      if (scope.epoch != epoch) { record("epoch_changed"); return }
      if (!settlePending(timeoutMs)) { record("pending_write", "failure"); return }
      if (values.isEmpty()) { flushDirty(); record("absent"); return }
      // A diagnostic observation failure must never suppress a valid platform update.
      val before = runCatching { loginCookieValues(reader(url)).filter(String::isNotEmpty) }
      val sent = loginCookieValues(response.request.header("Cookie")).filter(String::isNotEmpty)
      val staleLogin = sent.isNotEmpty() && before.getOrNull()?.none(sent::contains) == true
      val acceptedIndices = if (staleLogin) {
        val loginIndices = items.indices.filter { items[it]["cookieKind"] == "login" }
        if (loginIndices.isNotEmpty()) record("login_superseded", observed = loginIndices.map(items::get))
        items.indices.filterNot(loginIndices::contains)
      } else items.indices.toList()
      if (acceptedIndices.isEmpty()) { flushDirty(); return }
      val acceptedItems = acceptedIndices.map(items::get)
      try {
        val batch = writer(url, acceptedIndices.map(values::get))
        writeSequence++
        val writeFields = fields() + mapOf("cookieWriteSequence" to writeSequence)
        val checkingDeletion = before.getOrNull()?.isNotEmpty() == true &&
          acceptedItems.any { it["cookieKind"] == "login" && it["cookieAction"] == "delete" }
        updatePersistence(PendingCookieWrite(batch, writeFields, acceptedItems, System.nanoTime(),
          url.takeIf { checkingDeletion }), persistence.dirty)
        if (!settlePending(timeoutMs)) {
          batch.abandoned.set(true)
          batch.whenSettled {
            // Never acquire this lock from a platform callback: the caller may be waiting for it.
            background {
              synchronized(lock) {
                if (persistence.pending?.batch === batch && settlePending(0)) flushDirty()
              }
            }
          }
          record("callback_timeout", "failure")
          return
        }
        val after = runCatching { loginCookieValues(reader(url)).filter(String::isNotEmpty) }
        emit(writeFields + mapOf("operation" to "cookie-response", "cookieResult" to "applied",
          "outcome" to if (batch.successful) "success" else "failure") +
          (if (after.isSuccess) mapOf("hasLoginCookie" to after.getOrThrow().isNotEmpty()) else emptyMap()) +
          (if (before.isSuccess && after.isSuccess) mapOf("loginCookieChanged" to (before.getOrNull() != after.getOrNull())) else emptyMap()))
        flushDirty()
      } catch (_: Exception) {
        record("write_failed", "failure")
      }
    }
  }
}

internal object LinuxDoCookieResponses {
  val loginDeletionListener = AtomicReference<(() -> Unit)?>(null)
  private val completionWorker = Executors.newSingleThreadExecutor { task -> Thread(task, "cookie-completion").apply { isDaemon = true } }
  val store = ManagedCookieResponses(
    reader = { CookieManager.getInstance().getCookie(it) },
    writer = ::writePlatformCookieResponses,
    report = { ReadNetworkDiagnostics.record(it) },
    flusher = { CookieManager.getInstance().flush() },
    background = { completionWorker.execute(it) },
    cookieInfoReader = {
      if (WebViewFeature.isFeatureSupported(WebViewFeature.GET_COOKIE_INFO))
        CookieManagerCompat.getCookieInfo(CookieManager.getInstance(), "https://linux.do/")
      else null
    },
    onLoginCookieDeleted = { loginDeletionListener.get()?.invoke() }
  )
}

internal fun writePlatformCookieResponses(url: String, values: List<String>): CookieResponseBatch {
  val batch = CookieResponseBatch(values.size)
  val posted = mainLooperHandler.post {
    values.forEachIndexed { index, value ->
      if (batch.abandoned.get()) batch.skip(index)
      else try {
        CookieManager.getInstance().setCookie(url, value) { accepted -> batch.complete(accepted, index) }
      } catch (_: Exception) { batch.complete(false, index) }
    }
  }
  if (!posted) repeat(values.size) { batch.complete(false, it) }
  return batch
}

internal class CookieResponseContextInterceptor(private val store: ManagedCookieResponses) : Interceptor {
  override fun intercept(chain: Interceptor.Chain): Response = store.within { chain.proceed(chain.request()) }
}

internal class CookieResponseInterceptor(private val store: ManagedCookieResponses) : Interceptor {
  private companion object {
    // React Native builds clients per request. Serialize verification writes to the shared WebView store.
    val yaohuo = YaohuoVerificationCookies()
  }

  override fun intercept(chain: Interceptor.Chain): Response {
    store.sending(chain.request(), chain.call())
    val response = chain.proceed(chain.request())
    try {
      yaohuo.receive(response)
    } catch (failure: Exception) {
      response.close()
      throw IOException("Could not apply the verification session", failure)
    }
    store.receive(response, chain.call())
    return response
  }
}
