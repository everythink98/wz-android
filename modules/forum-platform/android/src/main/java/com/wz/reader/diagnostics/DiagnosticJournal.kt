package com.wz.reader

import android.app.Activity
import android.app.ActivityManager
import android.app.Application
import android.app.ApplicationExitInfo
import android.content.ComponentCallbacks2
import android.content.res.Configuration
import android.os.Build
import android.os.Bundle
import android.os.Process
import android.os.SystemClock
import android.util.Log
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.util.UUID
import java.util.Properties
import java.text.SimpleDateFormat
import java.util.Locale
import java.util.Date
import java.util.TimeZone
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong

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

  private class Segment(val file: File, private val fields: List<String>) {
    val orderTime get() = fields[1].toLong()
    val sequence get() = fields[2].toLong()
    val createdAt get() = fields[3].ifEmpty { fields[1] }.toLong()
  }

  private fun segment(file: File): Segment? =
    pattern.matchEntire(file.name)?.let { Segment(file, it.groupValues) }

  private fun segments(): List<Segment> {
    val entries = directory.listFiles()
    if (entries == null) {
      check(!directory.exists()) { "diagnostic directory unavailable" }
      return emptyList()
    }
    return entries.mapNotNull(::segment).sortedWith(compareBy<Segment> { it.orderTime }.thenBy { it.sequence })
  }

  private fun retentionCutoff() = now().coerceAtLeast(Long.MIN_VALUE + retentionMs) - retentionMs

  private fun createSegment(previous: File?): File {
    val createdAt = now()
    val last = previous?.let { checkNotNull(segment(it)) }
    val orderTime = maxOf(createdAt, last?.orderTime ?: createdAt)
    val sequence = if (last != null && orderTime == last.orderTime) last.sequence + 1 else 0L
    // If the clock moved back, keep the actual creation time for expiry and the append order for rotation.
    val actualTimeSuffix = if (orderTime == createdAt) "" else "-$createdAt"
    return File(directory, "$channel-$orderTime-$sequence$actualTimeSuffix.jsonl").also { check(it.createNewFile()) }
  }

  private fun prune(reserve: Int = 0): List<Segment> {
    val cutoff = retentionCutoff()
    val all = segments()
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
      var current = prune().lastOrNull()?.file
      var currentBytes = 0L
      var output: FileOutputStream? = null
      try {
        for (line in lines) {
          val bytes = (line.trimEnd('\n') + "\n").toByteArray(Charsets.UTF_8)
          if (bytes.size > segmentBytes) { droppedCount++; written++; continue }
          if (output == null) currentBytes = current?.length() ?: 0L
          if (current == null || currentBytes + bytes.size > segmentBytes) {
            output?.close(); output = null
            check(prune(1).size < segmentCount)
            current = createSegment(current)
            currentBytes = 0L
          }
          if (output == null) output = FileOutputStream(current, true)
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

  fun read(): String = buildString {
    try {
      for (segment in prune()) {
        if (segment.createdAt < retentionCutoff()) continue
        try { append(segment.file.readText()) } catch (_: Exception) { readFailureCount++ }
      }
    } catch (_: Exception) { readFailureCount++ }
    finally { saveHealth() }
  }

  fun health(): Map<String, Any> = mapOf(
    "droppedCount" to droppedCount, "rotationCount" to rotationCount, "expiredSegmentCount" to expiredSegmentCount,
    "writeFailureCount" to writeFailureCount, "readFailureCount" to readFailureCount
  )
}

object DiagnosticJournal {
  private const val MAX_CRASH_BYTES = 256 * 1024
  private val processSessionId = "process-" + UUID.randomUUID().toString().replace("-", "")
  private val executor = Executors.newSingleThreadScheduledExecutor { runnable ->
    Thread(runnable, "diagnostic-writer").apply { isDaemon = true }
  }
  private val lock = Any()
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
  private val pendingBatch = PendingDiagnosticBatch(executor, lock, { binding.directory != null }) { batch ->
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
      val sessionFile = File(directory, "process.json")
      val previous = try { JSONObject(sessionFile.readText()) } catch (_: Exception) { null }
      recordStartupPhase("diagnostics-read")
      val session = JSONObject(context()).put("pid", Process.myPid()).put("startedAt", System.currentTimeMillis())
      try { atomicWrite(sessionFile, session.toString()) } catch (_: Exception) { crashWriteFailureCount.incrementAndGet() }
      recordStartupPhase("diagnostics-written")
      recordApp("startup", "success", mapOf("state" to "started"))
      executor.execute { collectPreviousExit(application, previous) }
      val original = Thread.getDefaultUncaughtExceptionHandler()
      Thread.setDefaultUncaughtExceptionHandler { thread, error ->
        try { persistNativeCrash(error) } catch (_: Throwable) { /* Always delegate. */ }
        finally { original?.uncaughtException(thread, error) }
      }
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
          if (started == 0) recordApp("lifecycle", "success", mapOf("state" to "background"))
        }
        override fun onActivityCreated(activity: Activity, state: Bundle?) = Unit
        override fun onActivityResumed(activity: Activity) = Unit
        override fun onActivityPaused(activity: Activity) = Unit
        override fun onActivitySaveInstanceState(activity: Activity, state: Bundle) = Unit
        override fun onActivityDestroyed(activity: Activity) = Unit
      })
    } catch (_: Exception) { crashWriteFailureCount.incrementAndGet() }
    finally { android.os.Trace.endSection() }
  }

  private fun atomicWrite(file: File, text: String) {
    val temporary = File(file.parentFile, file.name + ".pending")
    FileOutputStream(temporary).use { stream ->
      stream.write(text.toByteArray())
      android.os.Trace.beginSection("WZ.Diagnostics.Fsync")
      try { stream.fd.sync() } finally { android.os.Trace.endSection() }
    }
    check(temporary.renameTo(file))
  }

  private fun event(operation: String, outcome: String, fields: Map<String, Any>): JSONObject =
    JSONObject(context()).put("schemaVersion", 1).put("time", SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.ROOT).apply { timeZone = TimeZone.getTimeZone("UTC") }.format(Date()))
      .put("appSessionId", processSessionId).put("traceId", "native-" + UUID.randomUUID().toString().replace("-", ""))
      .put("area", "app").put("operation", operation).put("phase", "finish").put("outcome", outcome)
      .put("durationMs", 0).apply { fields.forEach { (key, value) -> put(key, value) } }

  private fun recordApp(operation: String, outcome: String, fields: Map<String, Any>) =
    pendingBatch.enqueue("native", event(operation, outcome, fields).toString())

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

  private fun collectPreviousExit(application: Application, prior: JSONObject?) {
    if (Build.VERSION.SDK_INT < 30) {
      recordApp("previous-exit", "noop", mapOf("state" to "unsupported")); return
    }
    try {
      val records = application.getSystemService(ActivityManager::class.java)
        .getHistoricalProcessExitReasons(application.packageName, 0, 16)
      val exit = records.firstOrNull {
        prior != null && it.pid == prior.optInt("pid") && it.timestamp >= prior.optLong("startedAt")
      }
      if (exit == null) {
        recordApp("previous-exit", "noop", mapOf("state" to "unavailable")); return
      }
      val reason = when (exit.reason) {
        ApplicationExitInfo.REASON_CRASH -> "crash"
        ApplicationExitInfo.REASON_CRASH_NATIVE -> "native-crash"
        ApplicationExitInfo.REASON_ANR -> "anr"
        ApplicationExitInfo.REASON_LOW_MEMORY -> "low-memory"
        ApplicationExitInfo.REASON_EXCESSIVE_RESOURCE_USAGE -> "resource-limit"
        ApplicationExitInfo.REASON_USER_REQUESTED, ApplicationExitInfo.REASON_USER_STOPPED -> "user-stopped"
        ApplicationExitInfo.REASON_EXIT_SELF -> "self-exit"
        ApplicationExitInfo.REASON_SIGNALED -> "signal"
        else -> "other"
      }
      val fields = mutableMapOf<String, Any>(
        "state" to "available", "exitReason" to reason, "exitTimeMs" to exit.timestamp,
        "exitReasonCode" to exit.reason,
        "exitStatus" to exit.status, "pssKb" to exit.pss, "rssKb" to exit.rss
      )
      if (prior != null) {
        val id = prior.optString("processSessionId")
        if (id.matches(Regex("process-[a-f0-9]{32}"))) fields["previousProcessSessionId"] = id
        val build = prior.optString("buildId")
        if (build.matches(Regex("[a-f0-9]{32}"))) fields["previousBuildId"] = build
      }
      recordApp("previous-exit", if (reason in setOf("crash", "native-crash", "anr")) "failure" else "success", fields)
    } catch (_: Exception) { recordApp("previous-exit", "partial", mapOf("state" to "unavailable")) }
  }

  private fun persistNativeCrash(error: Throwable) {
    flushBeforeCrash()
    val symbol = Regex("[A-Za-z_$][A-Za-z0-9_.$]{0,199}")
    val causes = generateSequence(error) { it.cause }.take(8).toList()
    val stack = causes.flatMap { cause ->
      listOf(cause.javaClass.name.takeIf { symbol.matches(it) } ?: "Throwable") +
        cause.stackTrace.take(24).map { frame ->
          val owner = frame.className.takeIf { symbol.matches(it) } ?: "unknown"
          val method = frame.methodName.takeIf { symbol.matches(it) || it == "<init>" || it == "<clinit>" } ?: "unknown"
          "    at $owner.$method([source]:${frame.lineNumber.coerceAtLeast(0)})"
        }
    }.joinToString("\n")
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
    require(lines.toByteArray().size <= MAX_CRASH_BYTES)
    val directory = binding.directory ?: error("diagnostic storage unavailable")
    atomicWrite(File(directory, "crash.jsonl"), lines)
  }

  fun appendJs(lines: String) {
    if (lines.toByteArray().size > PendingDiagnosticBatch.MAX_PENDING_BYTES) {
      pendingBatch.recordDrop(); return
    }
    lines.lineSequence().filter { it.isNotBlank() }.forEach { pendingBatch.enqueue("js", it) }
  }

  fun recordNetwork(timeMs: Long, fields: Map<String, Any>) {
    try {
      val output = JSONObject(safeNetworkFields(fields)).put("diagnosticKind", "network").put("timeMs", timeMs)
      context().forEach { (key, value) -> output.put(key, value) }
      pendingBatch.enqueue("native", output.toString())
    } catch (_: Exception) { pendingBatch.recordDrop() }
  }

  fun snapshot(complete: (Map<String, Any>) -> Unit) {
    executor.execute {
      pendingBatch.flush()
      val js = binding.js?.read() ?: ""
      val native = binding.native?.read() ?: ""
      val crash = try {
        val file = binding.directory?.let { File(it, "crash.jsonl") }
        if (file?.exists() == true) file.readText() else ""
      } catch (_: Exception) { crashReadFailureCount.incrementAndGet(); "" }
      complete(mapOf(
        "jsLines" to js, "nativeLines" to native, "crashLines" to crash,
        "health" to mapOf(
          "available" to (binding.directory != null), "queueDroppedCount" to pendingBatch.droppedCount,
          "crashWriteFailureCount" to crashWriteFailureCount.get(),
          "crashReadFailureCount" to crashReadFailureCount.get(),
          "js" to (binding.js?.health() ?: emptyMap<String, Any>()),
          "native" to (binding.native?.health() ?: emptyMap<String, Any>())
        )
      ))
    }
  }

  private val networkEnums = mapOf(
      "socketFailure" to setOf("reset", "aborted", "closed", "refused", "unreachable", "timeout", "broken_pipe", "other"),
      "socketErrno" to setOf("ECONNRESET", "ECONNABORTED", "EBADF", "ENOTCONN", "ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH", "ETIMEDOUT", "EPIPE", "other"),
      "operation" to setOf("install", "request", "rotate-read-runtime", "cookie-response", "cookie-request", "cookie-persist", "cookie-barrier"),
      "cookieKind" to setOf("login", "session", "clearance", "bot-management", "connect", "other"),
      "cfClearanceInfoResult" to setOf("success", "unsupported", "failed"),
      "cookieAction" to setOf("set", "delete", "unknown"),
      "cookieLifetime" to setOf("session", "persistent", "expired", "unknown"),
      "cookieAccepted" to setOf("accepted", "rejected", "not_submitted", "pending"),
      "cookieEndpoint" to setOf("auth", "connect", "site-config", "categories", "notifications", "topic", "feed", "other"),
      "cookieTransport" to setOf("okhttp", "cronet", "webview"),
      "cookieBarrierReason" to setOf("startup", "source-change", "surface-open", "surface-close", "identity-change", "explicit-clear"),
      "cookieResult" to setOf("settled", "persisted", "flush_failed", "redirect_denied", "barrier_blocked", "epoch_changed", "login_superseded", "callback_timeout", "pending_write", "absent", "applied", "source_denied", "stale", "canceled", "baseline_changed", "write_failed"),
      "phase" to setOf("request-config", "request-headers-start", "request-headers-end", "request-failed", "connection-write-stalled", "call-start", "image-lease-released", "image-call-failed", "response-body-end", "response-failed", "dns-start", "dns-end", "connect-start", "tls-start", "tls-end", "connect-end", "connect-failed", "connection-acquired", "connection-released", "response-start", "response-headers", "call-end", "call-failed", "call-canceled", "intent", "publish", "cancel", "drain", "finish"),
      "source" to setOf("v2ex", "nodeseek", "linuxdo", "yaohuo", "anonymous"),
      "lane" to setOf("forum", "media"), "method" to setOf("GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"),
      "addressFamily" to setOf("ipv4", "ipv6", "ipv4,ipv6", "unknown"),
      "protocol" to setOf("http/1.0", "http/1.1", "h2_prior_knowledge", "h2", "spdy/3.1", "quic", "unknown"),
      "proxyType" to setOf("direct", "http", "socks"),
      "tlsVersion" to setOf("TLSv1.3", "TLSv1.2", "TLSv1.1", "TLSv1", "SSLv3", "unknown"),
      "outcome" to setOf("success", "failure", "canceled", "noop", "rollback", "retired"),
      "imageConsumer" to setOf("fresco", "glide", "svg-probe", "save-image"),
      "imageFailure" to setOf("executor_rejected", "timeout", "canceled", "http_error", "read_error", "decode_error", "tls_error", "dns_error", "network_error", "unknown"),
      "imageContentType" to setOf("image", "svg", "html", "other", "unknown")
    )
  private val networkNumbers = setOf("surfaceGeneration", "generation", "previousGeneration", "elapsedMs", "queuedCount", "runningCount", "leaseCount", "cronetActiveCount", "status", "byteCount", "attempt", "cookieCount", "loginCookieCount", "storedLoginCookieCount", "cfClearanceCount", "storedCfClearanceCount", "cfClearanceDistinctCount", "storedCfClearanceDistinctCount", "cfClearancePartitionedCount", "cfClearanceUnpartitionedCount", "cookieRevision", "cookieIndex", "cookieEpoch", "requestCookieEpoch", "cookieWriteSequence")
  private val networkTimeoutNumbers = setOf("connectTimeoutMs", "readTimeoutMs", "writeTimeoutMs", "callTimeoutMs")
  private val networkBooleans = setOf("hasDiscoursePresent", "hasLoginCookie", "loginCookieChanged", "cookieBarrierBlocked",
    "hasCfClearance", "hasStoredCfClearance", "isCfClearanceCurrent", "isLoginCookieCurrent", "didCfClearanceChange")
  private val networkStringPatterns by lazy {
    val identity = Regex("[0-9a-f]{1,8}")
    val trace = Regex("(?:trace-[1-9][0-9]{0,9}|[0-9a-f]{1,16})")
    val session = Regex("session-[a-z0-9]{1,16}-[a-z0-9]{1,16}")
    mapOf(
      "userAgentHash" to identity, "callId" to identity, "clientId" to identity, "poolId" to identity,
      "dispatcherId" to identity, "connectionId" to identity, "forumPoolId" to identity, "mediaPoolId" to identity,
      "imageClientId" to identity, "imageTraceId" to trace, "traceId" to trace, "traceIdentity" to trace,
      "imageSessionId" to session, "appSessionId" to session, "requestId" to Regex("request-[1-9][0-9]{0,9}"),
      "mediaRef" to Regex("media-[1-9][0-9]{0,9}"), "errorType" to Regex("[A-Za-z][A-Za-z0-9_$]{0,79}")
    )
  }

  internal fun safeNetworkFields(fields: Map<String, Any>): Map<String, Any> {
    val output = mutableMapOf<String, Any>()
    for ((key, value) in fields) {
      when {
        key == "socketLocalPort" && value is Int && value in 1..65535 -> output[key] = value
        value is Boolean && key in networkBooleans -> output[key] = value
        value is String && (networkEnums[key]?.contains(value) == true || networkStringPatterns[key]?.matches(value) == true) -> output[key] = value
        value is Number && key in networkTimeoutNumbers && value.toDouble().isFinite() &&
          value.toDouble() in 0.0..1_000_000_000.0 && value.toDouble() % 1.0 == 0.0 -> output[key] = value
        value is Number && key in networkNumbers && value.toDouble().isFinite() && value.toDouble() in 0.0..1_000_000_000.0 -> output[key] = value
      }
    }
    return output
  }
}
