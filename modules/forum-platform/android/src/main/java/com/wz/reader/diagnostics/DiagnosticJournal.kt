package com.wz.reader

import android.app.Activity
import android.app.Application
import android.content.ComponentCallbacks2
import android.content.Intent
import android.content.res.Configuration
import android.os.Bundle
import android.os.Process
import android.os.SystemClock
import android.util.Log
import com.facebook.react.ReactActivity
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.util.UUID
import java.util.Properties
import java.text.SimpleDateFormat
import java.util.Locale
import java.util.Date
import java.util.TimeZone
import java.util.concurrent.Executor
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference

/** One bounded channel. Called only by the journal's serial writer. */
internal class DiagnosticLogStore(
  private val directory: File,
  private val channel: String,
  private val now: () -> Long = System::currentTimeMillis,
  private val segmentBytes: Int = 2 * 1024 * 1024,
  private val segmentCount: Int = 4,
  private val retentionMs: Long = 7L * 24 * 60 * 60 * 1000
) {
  var droppedCount = 0L; private set
  var rotationCount = 0L; private set
  var expiredSegmentCount = 0L; private set
  var writeFailureCount = 0L; private set
  var readFailureCount = 0L; private set
  private val pattern = Regex("${Regex.escape(channel)}-(-?[0-9]+)-([0-9]+)(?:-(-?[0-9]+))?\\.jsonl")
  private val healthFile = File(directory, "$channel-health.properties")
  private var persistedHealth = health()

  init {
    try {
      val saved = Properties().apply { healthFile.inputStream().use { load(it) } }
      fun count(key: String) = saved.getProperty(key)?.toLongOrNull()?.coerceAtLeast(0) ?: 0L
      droppedCount = count("droppedCount"); rotationCount = count("rotationCount")
      expiredSegmentCount = count("expiredSegmentCount")
      writeFailureCount = count("writeFailureCount"); readFailureCount = count("readFailureCount")
      persistedHealth = health()
    } catch (_: Exception) { if (healthFile.exists()) readFailureCount++ }
  }

  private fun saveHealth() {
    val current = health()
    if (current == persistedHealth) return
    try {
      val values = Properties().apply { current.forEach { (key, value) -> setProperty(key, value.toString()) } }
      healthFile.outputStream().use { values.store(it, null) }
      persistedHealth = current
    } catch (_: Exception) { writeFailureCount++ }
  }

  private class Segment(val file: File, val orderTime: Long, val sequence: Long, val createdAt: Long)

  private fun segment(file: File): Segment? = pattern.matchEntire(file.name)?.let { match ->
    val fields = match.groupValues
    val orderTime = fields[1].toLong()
    Segment(file, orderTime, fields[2].toLong(), fields[3].ifEmpty { null }?.toLong() ?: orderTime)
  }

  private fun segments(): List<Segment> {
    val entries = directory.listFiles()
    if (entries == null) {
      check(!directory.exists()) { "diagnostic directory unavailable" }
      return emptyList()
    }
    return entries.mapNotNull(::segment).sortedWith(compareBy<Segment> { it.orderTime }.thenBy { it.sequence })
  }

  private fun retentionCutoff() = now().coerceAtLeast(Long.MIN_VALUE + retentionMs) - retentionMs

  private fun createSegment(last: Segment?): Segment {
    val createdAt = now()
    val orderTime = maxOf(createdAt, last?.orderTime ?: createdAt)
    val sequence = if (last != null && orderTime == last.orderTime) last.sequence + 1 else 0L
    // If the clock moved back, keep the actual creation time for expiry and the append order for rotation.
    val actualTimeSuffix = if (orderTime == createdAt) "" else "-$createdAt"
    val file = File(directory, "$channel-$orderTime-$sequence$actualTimeSuffix.jsonl").also { check(it.createNewFile()) }
    return Segment(file, orderTime, sequence, createdAt)
  }

  private fun prune(reserve: Int = 0, all: List<Segment> = segments()): List<Segment> {
    val cutoff = retentionCutoff()
    var attemptedExpiry = false
    for (segment in all) {
      if (segment.createdAt >= cutoff) continue
      attemptedExpiry = true
      if (segment.file.delete()) expiredSegmentCount++ else readFailureCount++
    }
    // Reconcile with disk after a deletion attempt, including failures.
    val retained = if (attemptedExpiry) segments() else all
    val excess = retained.size - segmentCount + reserve
    if (excess <= 0) return retained
    for (segment in retained.take(excess)) {
      if (segment.file.delete()) rotationCount++ else readFailureCount++
    }
    return segments()
  }

  fun append(lines: List<String>) {
    if (lines.isEmpty()) return
    var written = 0
    try {
      check(directory.isDirectory || directory.mkdirs())
      var retained = prune()
      var current = retained.lastOrNull()
      var currentBytes = 0L
      var output: FileOutputStream? = null
      try {
        for (line in lines) {
          val bytes = (line.trimEnd('\n') + "\n").toByteArray(Charsets.UTF_8)
          if (bytes.size > segmentBytes) { droppedCount++; written++; continue }
          if (output == null) currentBytes = current?.file?.length() ?: 0L
          if (current == null || currentBytes + bytes.size > segmentBytes) {
            output?.close(); output = null
            retained = prune(1, retained)
            check(retained.size < segmentCount)
            current = createSegment(current)
            retained = retained + current
            currentBytes = 0L
          }
          if (output == null) output = FileOutputStream(current.file, true)
          output.write(bytes)
          currentBytes += bytes.size
          written++
        }
      } finally { output?.close() }
    } catch (_: Exception) {
      writeFailureCount++
      droppedCount += lines.size - written
    } finally { saveHealth() }
  }

  fun read(onFailure: () -> Unit = {}): String = buildString {
    try {
      for (segment in prune()) {
        if (segment.createdAt < retentionCutoff()) continue
        try { append(segment.file.readText()) }
        catch (_: Exception) { readFailureCount++; onFailure() }
      }
    } catch (_: Exception) { readFailureCount++; onFailure() }
    finally { saveHealth() }
  }

  fun health(): Map<String, Any> = mapOf(
    "droppedCount" to droppedCount, "rotationCount" to rotationCount, "expiredSegmentCount" to expiredSegmentCount,
    "writeFailureCount" to writeFailureCount, "readFailureCount" to readFailureCount
  )
}

// Network refreshes share a single pending slot on the serial writer. Full exports always run.
internal class DiagnosticSnapshots(
  private val writer: Executor,
  private val now: () -> Long,
  private val read: (networkOnly: Boolean, queueMs: Long) -> Map<String, Any>
) {
  private class Request(
    val networkTimeoutMs: Double?,
    val started: Long,
    val reject: (String) -> Unit,
    val complete: (Map<String, Any>) -> Unit
  )

  private val waiting = AtomicReference<Request?>()

  fun submit(networkTimeoutMs: Double?, reject: (String) -> Unit, complete: (Map<String, Any>) -> Unit) {
    val request = Request(networkTimeoutMs, now(), reject, complete)
    if (networkTimeoutMs == null) return schedule { request }
    if (!networkTimeoutMs.isFinite() || networkTimeoutMs <= 0) return reject("diagnostic_read_timeout")
    val previous = waiting.getAndSet(request)
    if (previous == null) schedule { waiting.getAndSet(null) }
    else previous.reject("diagnostic_read_superseded")
  }

  private fun schedule(take: () -> Request?) {
    try { writer.execute { take()?.let(::deliver) } }
    catch (_: RejectedExecutionException) { take()?.let { it.reject("diagnostic_read_failed") } }
  }

  private fun deliver(request: Request) {
    val budget = request.networkTimeoutMs
    val queueMs = now() - request.started
    if (budget != null && queueMs >= budget) return request.reject("diagnostic_read_timeout")
    val snapshot = try { read(budget != null, queueMs) }
    catch (_: Exception) { return request.reject("diagnostic_read_failed") }
    if (budget != null && now() - request.started >= budget) return request.reject("diagnostic_read_timeout")
    // The bridge conversion happens in this callback, after the submitting call has returned.
    try { request.complete(snapshot) }
    catch (_: Exception) { request.reject("diagnostic_read_failed") }
  }
}

object DiagnosticJournal {
  private const val MAX_CRASH_BYTES = 256 * 1024
  private val processSessionId = "process-" + UUID.randomUUID().toString().replace("-", "")
  private val executor = Executors.newSingleThreadScheduledExecutor { runnable ->
    Thread(runnable, "diagnostic-writer").apply { isDaemon = true }
  }
  private sealed class StorageBinding(
    val directory: File? = null,
    val js: DiagnosticLogStore? = null,
    val native: DiagnosticLogStore? = null
  ) {
    data object Unbound : StorageBinding()
    class DirectoryBound(directory: File) : StorageBinding(directory)
    class JsStoreBound(directory: File, js: DiagnosticLogStore) : StorageBinding(directory, js)
    class StoresBound(directory: File, js: DiagnosticLogStore, native: DiagnosticLogStore) :
      StorageBinding(directory, js, native)
  }
  @Volatile private var binding: StorageBinding = StorageBinding.Unbound
  private val pendingBatch = PendingDiagnosticBatch(executor, { binding.directory != null }) { batch ->
    val js = binding.js
    val jsLines = ArrayList<String>()
    val nativeLines = ArrayList<String>()
    for ((channel, line) in batch) {
      when (channel) {
        "js" -> jsLines.add(line)
        "native" -> nativeLines.add(line)
      }
    }
    js?.append(jsLines)
    binding.native?.append(nativeLines)
  }
  private val crashWriteFailureCount = AtomicLong()
  private val crashReadFailureCount = AtomicLong()

  var buildId: String = ""
    private set
  private var appVersion = ""
  private var versionCode = 0

  fun context(): Map<String, Any> = mapOf(
    "buildId" to buildId, "processSessionId" to processSessionId,
    "appVersion" to appVersion, "versionCode" to versionCode
  )

  fun install(application: Application, buildId: String, appVersion: String, versionCode: Int) {
    if (binding.directory != null) return
    this.buildId = buildId
    this.appVersion = appVersion
    this.versionCode = versionCode
    android.os.Trace.beginSection("WZ.Diagnostics.Install")
    try {
      recordStartupPhase("diagnostics-start")
      val directory = File(application.noBackupFilesDir, "diagnostics")
      check(directory.isDirectory || directory.mkdirs())
      binding = StorageBinding.DirectoryBound(directory)
      val js = DiagnosticLogStore(directory, "js")
      binding = StorageBinding.JsStoreBound(directory, js)
      val native = DiagnosticLogStore(directory, "native")
      binding = StorageBinding.StoresBound(directory, js, native)
      val writeFailed: () -> Unit = { crashWriteFailureCount.incrementAndGet() }
      val handoff = DiagnosticProcessHandoff(application, directory, { crashReadFailureCount.incrementAndGet() }, writeFailed)
      recordStartupPhase("diagnostics-read")
      handoff.publish(context())
      recordStartupPhase("diagnostics-written")
      recordApp("startup", "success", mapOf("state" to "started"))
      executor.execute {
        val exit = handoff.previousExit()
        recordApp("previous-exit", exit.outcome, exit.fields)
      }
      installDiagnosticCrashHandler(::persistNativeCrash, writeFailed)
      application.registerComponentCallbacks(object : ComponentCallbacks2 {
        override fun onConfigurationChanged(configuration: Configuration) = Unit
        override fun onLowMemory() = recordApp("lifecycle", "partial", mapOf("state" to "memory-pressure", "level" to 80))
        override fun onTrimMemory(level: Int) = recordApp("lifecycle", "partial", mapOf("state" to "memory-pressure", "level" to level))
      })
      var started = 0
      application.registerActivityLifecycleCallbacks(object : Application.ActivityLifecycleCallbacks {
        override fun onActivityStarted(activity: Activity) {
          if (started++ == 0) recordApp("lifecycle", "success", mapOf("state" to "foreground"))
        }
        override fun onActivityStopped(activity: Activity) {
          started = (started - 1).coerceAtLeast(0)
          if (started == 0) recordActivityExit("background", activity)
        }
        override fun onActivityCreated(activity: Activity, state: Bundle?) = recordApp("lifecycle", "success", mapOf(
          "state" to "activity-created", "isReactActivity" to (activity is ReactActivity),
          "isNoHistory" to (((activity.intent?.flags ?: 0) and Intent.FLAG_ACTIVITY_NO_HISTORY) != 0)
        ))
        override fun onActivityResumed(activity: Activity) = Unit
        override fun onActivityPaused(activity: Activity) = Unit
        override fun onActivitySaveInstanceState(activity: Activity, state: Bundle) = Unit
        override fun onActivityDestroyed(activity: Activity) = recordActivityExit("activity-destroyed", activity)
        private fun recordActivityExit(state: String, activity: Activity) = recordApp("lifecycle", "success", mapOf(
          "state" to state, "isReactActivity" to (activity is ReactActivity),
          "isFinishing" to activity.isFinishing, "isChangingConfigurations" to activity.isChangingConfigurations
        ))
      })
    } catch (_: Exception) { crashWriteFailureCount.incrementAndGet() }
    finally { android.os.Trace.endSection() }
  }

  private val UTC_TIME_ZONE = TimeZone.getTimeZone("UTC")
  private val isoUtcFormat = ThreadLocal.withInitial {
    SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.ROOT).apply { timeZone = UTC_TIME_ZONE }
  }
  private val crashSymbolPattern = Regex("[A-Za-z_$][A-Za-z0-9_.$]{0,199}")

  private fun putContext(target: JSONObject): JSONObject = target
    .put("buildId", buildId)
    .put("processSessionId", processSessionId)
    .put("appVersion", appVersion)
    .put("versionCode", versionCode)

  private fun event(operation: String, outcome: String, fields: Map<String, Any>): JSONObject =
    putContext(JSONObject()).put("schemaVersion", 1).put("time", isoUtcFormat.get()!!.format(Date()))
      .put("appSessionId", processSessionId).put("traceId", "native-" + UUID.randomUUID().toString().replace("-", ""))
      .put("area", "app").put("operation", operation).put("phase", "finish").put("outcome", outcome)
      .put("durationMs", 0).apply { fields.forEach { (key, value) -> put(key, value) } }

  private fun recordApp(operation: String, outcome: String, fields: Map<String, Any>) =
    pendingBatch.enqueue("native", event(operation, outcome, fields).toString())

  // Activity results can precede foregrounding or be lost before a picker promise settles.
  // Keep only the Android result class, never the request code, Intent or file metadata.
  internal fun recordActivityResult(resultCode: Int) {
    val outcome = when (resultCode) {
      Activity.RESULT_OK -> "success"
      Activity.RESULT_CANCELED -> "canceled"
      else -> "noop"
    }
    recordApp("lifecycle", outcome, mapOf("state" to "activity-result"))
  }

  private val startupPhases = listOf(
    "diagnostics-start", "diagnostics-read", "diagnostics-written", "network-start", "network-client",
    "glide-start", "glide-ready", "image-loader-ready", "network-ready", "js-entry", "react-mounted",
    "reader-start", "reader-read", "reader-parsed", "reader-cleaned", "reader-serialized", "reader-ready",
    "sessions-start", "sessions-read", "sessions-ready", "navigation-ready", "page-layout", "page-ready",
    "splash-hidden", "feed-content", "feed-terminal", "feed-empty", "feed-error"
  ).associateWith<String, Long?> { null }.toMutableMap()

  @Synchronized
  fun recordStartupPhase(phase: String): Boolean {
    if (phase !in startupPhases || startupPhases[phase] != null) return false
    val elapsedMs = SystemClock.elapsedRealtime() - Process.getStartElapsedRealtime()
    startupPhases[phase] = elapsedMs
    try {
      val fields = mapOf<String, Any>("state" to phase, "elapsedMs" to elapsedMs)
      val line = event("startup-timing", "success", fields).toString()
      // Only closed phase names and build/process identity enter logcat, never user data.
      Log.i("WzStartup", line)
      if ((phase == "page-ready" || phase == "feed-terminal") &&
        startupPhases["page-ready"] != null && startupPhases["feed-terminal"] != null
      ) {
        // Some devices omit individual log records. Emit the observed times together once.
        val summary = JSONObject(context())
          .put("operation", "startup-timing-summary")
          .put("phases", JSONObject(startupPhases.filterValues { it != null }))
        Log.i("WzStartupSummary", summary.toString())
      }
      if (binding.directory != null) pendingBatch.enqueue("native", line)
    } catch (_: Exception) { /* Timing must not change startup. */ }
    return true
  }

  private fun exceptionType(error: Throwable) =
    error.javaClass.name.takeIf { crashSymbolPattern.matches(it) } ?: "Throwable"

  private fun sanitizedStack(error: Throwable, frames: Int): String =
    generateSequence(error) { it.cause }.take(8).flatMap { cause ->
      listOf(exceptionType(cause)) +
        cause.stackTrace.take(frames).map { frame ->
          val owner = frame.className.takeIf { crashSymbolPattern.matches(it) } ?: "unknown"
          val method = frame.methodName.takeIf { crashSymbolPattern.matches(it) || it == "<init>" || it == "<clinit>" } ?: "unknown"
          "    at $owner.$method([source]:${frame.lineNumber.coerceAtLeast(0)})"
        }
    }.joinToString("\n")

  internal fun recordWebViewStartup(durationMs: Long, error: Throwable?) {
    if (binding.directory == null) return
    try {
      val fields = mutableMapOf<String, Any>("durationMs" to durationMs)
      if (error != null) {
        fields["errorType"] = exceptionType(error)
        fields["stack"] = sanitizedStack(error, 6)
      }
      recordApp("webview-startup", if (error == null) "success" else "failure", fields)
    } catch (_: Exception) { pendingBatch.recordDrop() }
  }

  private fun persistNativeCrash(error: Throwable) {
    flushBeforeCrash()
    val stack = sanitizedStack(error, 24)
    val line = event("native-crash", "failure", mapOf("isFatal" to true, "stack" to stack)).toString() + "\n"
    val crash = binding.directory?.let { File(it, "crash.jsonl") } ?: return
    val previousJsCrash = try {
      crash.readText().takeIf { it.contains(processSessionId) && it.contains("\"operation\":\"js-error\"") } ?: ""
    } catch (_: Exception) { "" }
    writeCrash(nativeCrashWithContext(previousJsCrash, line))
  }

  internal fun nativeCrashWithContext(previous: String, latest: String): String =
    if (previous.toByteArray().size + latest.toByteArray().size <= MAX_CRASH_BYTES) previous + latest else latest

  fun persistJsCrash(lines: String): Boolean = try {
    writeCrash(lines); flushBeforeCrash(); true
  } catch (_: Exception) { crashWriteFailureCount.incrementAndGet(); false }

  private fun flushBeforeCrash() {
    try { executor.submit { pendingBatch.flush() }.get(250, TimeUnit.MILLISECONDS) }
    catch (_: Exception) { /* Retain the independent crash summary even when the ordinary writer is unavailable. */ }
  }

  @Synchronized private fun writeCrash(lines: String) {
    val bytes = lines.toByteArray()
    require(bytes.size <= MAX_CRASH_BYTES)
    val directory = binding.directory ?: error("diagnostic storage unavailable")
    atomicFileWrite(File(directory, "crash.jsonl"), bytes, "WZ.Diagnostics.Fsync")
  }

  fun appendJs(lines: String) {
    if (lines.toByteArray().size > PendingDiagnosticBatch.MAX_PENDING_BYTES) {
      pendingBatch.recordDrop(); return
    }
    lines.lineSequence().filter { it.isNotBlank() }.forEach { pendingBatch.enqueue("js", it) }
  }

  fun recordNetwork(timeMs: Long, fields: Map<String, Any>) {
    try {
      val output = JSONObject()
      forEachSafeNetworkField(fields) { key, value -> output.put(key, value) }
      output.put("diagnosticKind", "network").put("timeMs", timeMs)
      putContext(output)
      pendingBatch.enqueue("native", output.toString())
    } catch (_: Exception) { pendingBatch.recordDrop() }
  }

  private val snapshots = DiagnosticSnapshots(executor, SystemClock::elapsedRealtime, ::readSnapshot)

  fun snapshot(
    networkTimeoutMs: Double? = null,
    reject: (String) -> Unit = { Log.w("WzDiagnostics", it) },
    complete: (Map<String, Any>) -> Unit
  ) = snapshots.submit(networkTimeoutMs, reject, complete)

  private fun readSnapshot(networkOnly: Boolean, queueMs: Long): Map<String, Any> {
    val started = SystemClock.elapsedRealtime()
    pendingBatch.flush()
    val storage = binding
    var incomplete = storage.js == null || storage.native == null
    val js = storage.js?.read { incomplete = true } ?: ""
    val native = storage.native?.read { incomplete = true } ?: ""
    val health = mutableMapOf<String, Any>("available" to (storage.directory != null), "incomplete" to incomplete)
    val result = mutableMapOf<String, Any>("jsLines" to js, "nativeLines" to native, "health" to health)
    if (networkOnly) {
      health["queueMs"] = queueMs
      health["readMs"] = SystemClock.elapsedRealtime() - started
      health["lineChars"] = js.length + native.length
      return result
    }
    result["crashLines"] = try {
      val file = storage.directory?.let { File(it, "crash.jsonl") }
      if (file?.exists() == true) file.readText() else ""
    } catch (_: Exception) { crashReadFailureCount.incrementAndGet(); "" }
    health["queueDroppedCount"] = pendingBatch.droppedCount
    health["crashWriteFailureCount"] = crashWriteFailureCount.get()
    health["crashReadFailureCount"] = crashReadFailureCount.get()
    health["js"] = storage.js?.health() ?: emptyMap<String, Any>()
    health["native"] = storage.native?.health() ?: emptyMap<String, Any>()
    return result
  }

  private val networkEnums = mapOf(
      "cancelReason" to GatewayCancelReason.entries.map { it.name.lowercase() }.toSet(),
      "transportError" to transportErrorCodes,
      "socketFailure" to setOf("reset", "aborted", "closed", "refused", "unreachable", "timeout", "broken_pipe", "other"),
      "socketErrno" to setOf("ECONNRESET", "ECONNABORTED", "EBADF", "ENOTCONN", "ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH", "ETIMEDOUT", "EPIPE", "other"),
      "operation" to setOf("install", "request", "rotate-read-runtime", "cookie-response", "cookie-request", "cookie-persist", "cookie-barrier"),
      "cookieKind" to setOf("login", "session", "clearance", "bot-management", "connect", "other"),
      "cfClearanceInfoResult" to setOf("success", "unsupported", "failed"),
      "cookieAction" to setOf("set", "delete", "unknown"),
      "cookieLifetime" to setOf("session", "persistent", "expired", "unknown"),
      "cookieAccepted" to setOf("accepted", "rejected", "not_submitted", "pending"),
      "cookieEndpoint" to setOf("auth", "connect", "site-config", "categories", "notifications", "topic", "feed", "other"),
      "cookieTransport" to setOf("yuetan", "okhttp", "webview", "cronet"),
      "echStatus" to echHandshakeOutcomes.keys,
      "cookieBarrierReason" to setOf("startup", "source-change", "surface-open", "surface-close", "identity-change", "explicit-clear"),
      "cookieResult" to setOf("settled", "persisted", "flush_failed", "redirect_denied", "barrier_blocked", "epoch_changed", "login_superseded", "callback_timeout", "pending_write", "absent", "applied", "source_denied", "stale", "canceled", "baseline_changed", "write_failed"),
      "phase" to setOf("request-config", "gateway-exchange", "request-headers-start", "request-headers-end", "request-failed", "connection-write-stalled", "call-start", "image-lease-released", "image-call-failed", "response-body-end", "response-failed", "dns-start", "dns-end", "connect-start", "tls-start", "tls-end", "ech-end", "webview-route", "verification-failed", "connect-end", "connect-failed", "connection-acquired", "connection-released", "response-start", "response-headers", "call-end", "call-failed", "call-canceled", "intent", "publish", "cancel", "drain", "finish"),
      "resource" to setOf("document", "script", "style", "other", "credit-page", "connect-page", "store-auth", "store-api", "cdk-page", "cdk-post", "forum-page", "forum-post",
        "login-prepare", "login-submit", "logout-csrf", "logout", "worker-read"),
      "dnsQuery" to setOf("address", "https"),
      "webRoute" to setOf("form", "fetch", "xhr", "chunks", "cors", "browser", "blocked", "delegated", "gateway-h1", "gateway-h2",
        "page-open", "page-nav", "page-start", "page-end", "page-error", "page-return", "page-close"),
      "verificationFailure" to setOf("dns", "tls", "redirect", "response", "body", "transport", "http"),
      "source" to (forumSites.sources + "anonymous"),
      "lane" to setOf("forum", "media"), "method" to setOf("GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"),
      "addressFamily" to setOf("ipv4", "ipv6", "ipv4,ipv6", "unknown"),
      "protocol" to setOf("http/1.0", "http/1.1", "h2_prior_knowledge", "h2", "spdy/3.1", "quic", "unknown"),
      "proxyType" to setOf("direct", "http", "socks"),
      "routeMode" to GatewayRoute.entries.map { it.label }.toSet(),
      "transportPhase" to setOf("queue", "connect", "proxy", "tls", "send", "headers"),
      "tlsVersion" to setOf("TLSv1.3", "TLSv1.2", "TLSv1.1", "TLSv1", "SSLv3", "unknown"),
      "outcome" to setOf("success", "failure", "canceled", "noop", "rollback", "retired"),
      "imageConsumer" to setOf("fresco", "glide", "svg-probe", "save-image"),
      "imageFailure" to setOf("executor_rejected", "timeout", "canceled", "http_error", "read_error", "decode_error", "tls_error", "dns_error", "network_error", "unknown"),
      "imageContentType" to setOf("image", "svg", "html", "other", "unknown")
    )
  private val networkNumbers = setOf("surfaceGeneration", "generation", "previousGeneration", "elapsedMs", "queuedCount", "runningCount", "leaseCount", "cronetActiveCount", "status", "byteCount", "attempt", "cookieCount", "loginCookieCount", "storedLoginCookieCount", "cfClearanceCount", "storedCfClearanceCount", "cfClearanceDistinctCount", "storedCfClearanceDistinctCount", "cfClearancePartitionedCount", "cfClearanceUnpartitionedCount", "cookieRevision", "cookieIndex", "cookieEpoch", "requestCookieEpoch", "cookieWriteSequence")
  private val networkIntegers = setOf("connectTimeoutMs", "readTimeoutMs", "writeTimeoutMs", "callTimeoutMs",
    "transportActiveCount", "gatewayBudgetMs", "addressCount", "transportQueueMs", "tcpConnectMs",
    "proxyHandshakeMs", "tlsHandshakeMs", "transportSendMs", "responseWaitMs", "dialRounds",
    "transportConnectionId", "connectionRequestIndex", "streamsAtSubmit",
    "tcpRttStartUs", "tcpRttEndUs", "tcpRetransmits", "tcpUnacked") +
    GatewayStage.entries.map { it.field }
  private val networkBooleans = setOf("mayHaveSent", "connectionReused", "proxyLoopback", "localGateway502", "hasDiscoursePresent", "hasLoginCookie", "loginCookieChanged", "cookieBarrierBlocked",
    "hasCfClearance", "hasStoredCfClearance", "isCfClearanceCurrent", "isLoginCookieCurrent", "didCfClearanceChange")
  private val networkStringPatterns by lazy {
    val identity = Regex("[0-9a-f]{1,8}")
    mapOf(
      "userAgentHash" to identity, "callId" to identity, "clientId" to identity, "poolId" to identity,
      "dispatcherId" to identity, "connectionId" to identity, "forumPoolId" to identity, "mediaPoolId" to identity,
      "imageClientId" to identity,
      "imageTraceId" to READ_NETWORK_TRACE_ID_PATTERN, "traceId" to READ_NETWORK_TRACE_ID_PATTERN, "traceIdentity" to READ_NETWORK_TRACE_ID_PATTERN,
      "imageSessionId" to DiagnosticIds.session, "appSessionId" to DiagnosticIds.session,
      "requestId" to DiagnosticIds.request, "mediaRef" to DiagnosticIds.media,
      "errorType" to Regex("[A-Za-z][A-Za-z0-9_$]{0,79}")
    )
  }

  private fun isSafeNetworkField(key: String, value: Any): Boolean = when (value) {
    is String -> networkEnums[key]?.contains(value) == true || networkStringPatterns[key]?.matches(value) == true
    is Boolean -> key in networkBooleans
    is Number -> {
      if (key == "socketLocalPort") value is Int && value in 1..65535
      else {
        val number = value.toDouble()
        number.isFinite() && number in 0.0..1_000_000_000.0 && (
          key in networkNumbers || (key in networkIntegers && number % 1.0 == 0.0)
        )
      }
    }
    else -> false
  }

  internal inline fun forEachSafeNetworkField(fields: Map<String, Any>, consume: (String, Any) -> Unit) {
    for ((key, value) in fields) if (isSafeNetworkField(key, value)) consume(key, value)
  }
}
