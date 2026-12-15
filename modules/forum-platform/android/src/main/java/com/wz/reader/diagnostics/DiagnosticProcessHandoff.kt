package com.wz.reader

import android.app.ActivityManager
import android.app.Application
import android.app.ApplicationExitInfo
import android.os.Build
import android.os.Process
import android.os.Trace
import androidx.annotation.DoNotInline
import androidx.annotation.RequiresApi
import java.io.File
import java.io.FileDescriptor
import java.io.FileOutputStream
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import org.json.JSONObject

private fun pendingWrite(file: File) = File(file.parentFile, file.name + ".pending")

internal fun atomicDiagnosticWrite(
  file: File,
  text: String,
  sync: (FileDescriptor) -> Unit = FileDescriptor::sync,
  rename: (File, File) -> Unit = { source, target ->
    Files.move(source.toPath(), target.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
  }
) {
  val pending = pendingWrite(file)
  try {
    FileOutputStream(pending).use { stream ->
      stream.write(text.toByteArray())
      Trace.beginSection("WZ.Diagnostics.Fsync")
      try { sync(stream.fd) } finally { Trace.endSection() }
    }
    rename(pending, file)
  } catch (error: Throwable) {
    pending.delete()
    throw error
  }
}

internal fun installDiagnosticCrashHandler(
  persist: (Throwable) -> Unit,
  onFailure: () -> Unit,
  install: (Thread.UncaughtExceptionHandler) -> Unit = Thread::setDefaultUncaughtExceptionHandler
) {
  try {
    val previous = Thread.getDefaultUncaughtExceptionHandler()
    install(Thread.UncaughtExceptionHandler { thread, error ->
      try { persist(error) }
      catch (_: Throwable) { onFailure() }
      finally { previous?.uncaughtException(thread, error) }
    })
  } catch (_: Exception) {
    onFailure()
  }
}

internal data class DiagnosticPreviousExit(val outcome: String, val fields: Map<String, Any>)

/** Claim the last process marker before publishing this process, then query exit history on the writer. */
internal class DiagnosticProcessHandoff(
  private val application: Application,
  directory: File,
  private val readFailed: () -> Unit,
  private val writeFailed: () -> Unit,
  private val startedAt: Long = System.currentTimeMillis()
) {
  private val marker = File(directory, "process.json")
  private val previous = try {
    val pending = pendingWrite(marker)
    check(!pending.exists())
    if (!marker.exists()) null else {
      // Consume the marker before reading it. A death during read or registration must not replay it.
      Files.move(marker.toPath(), pending.toPath(), StandardCopyOption.ATOMIC_MOVE)
      JSONObject(pending.readText())
    }
  } catch (_: Exception) {
    readFailed()
    null
  }

  fun publish(
    context: Map<String, Any>,
    register: (ByteArray) -> Unit = { bytes ->
      if (Build.VERSION.SDK_INT >= 30) ProcessExitsApi30.register(application, bytes)
    },
    write: (File, String) -> Unit = { file, text -> atomicDiagnosticWrite(file, text) }
  ) {
    try {
      // Only the random process ID goes to Android. A missing summary cannot authenticate a new marker.
      register((context.getValue("processSessionId") as String).toByteArray())
    } catch (_: RuntimeException) {
      writeFailed()
    }
    try {
      val session = JSONObject(context).put("schemaVersion", 2).put("pid", Process.myPid()).put("startedAt", startedAt)
      write(marker, session.toString())
    } catch (_: Exception) {
      // Never offer the previous process as this one after a failed replacement.
      writeFailed()
      marker.delete()
    }
  }

  fun previousExit(): DiagnosticPreviousExit {
    if (Build.VERSION.SDK_INT < 30) return DiagnosticPreviousExit("noop", mapOf("state" to "unsupported"))
    val prior = previous ?: return unavailable
    return try {
      ProcessExitsApi30.find(application, prior, startedAt)
    } catch (_: Exception) {
      readFailed()
      unavailable.copy(outcome = "partial")
    }
  }
}

// An empty history cannot distinguish a user stop from a low-memory kill.
private val unavailable = DiagnosticPreviousExit("noop", mapOf("state" to "unavailable"))

@RequiresApi(30)
private object ProcessExitsApi30 {
  private val processSessionPattern = Regex("process-[a-f0-9]{32}")
  private val buildIdPattern = Regex("[a-f0-9]{32}")
  private val failureExitReasons = setOf("crash", "native-crash", "anr")

  @DoNotInline
  fun register(application: Application, summary: ByteArray) {
    application.getSystemService(ActivityManager::class.java).setProcessStateSummary(summary)
  }

  @DoNotInline
  fun find(application: Application, prior: JSONObject, startedAt: Long): DiagnosticPreviousExit {
    val pid = prior.opt("pid") as? Int ?: return unavailable
    val start = when (val saved = prior.opt("startedAt")) {
      is Long -> saved
      is Int -> saved.toLong()
      else -> return unavailable
    }
    val id = prior.optString("processSessionId")
    val build = prior.optString("buildId")
    if (pid <= 0 || start <= 0 || !processSessionPattern.matches(id) || !buildIdPattern.matches(build)) {
      return unavailable
    }
    val candidates = application.getSystemService(ActivityManager::class.java)
      .getHistoricalProcessExitReasons(application.packageName, pid, 0)
      .filter {
        it.packageUid == application.applicationInfo.uid && it.processName == application.packageName &&
          it.pid == pid && it.timestamp > 0
      }
    val summary = id.toByteArray()
    val exact = candidates.filter { it.processStateSummary?.contentEquals(summary) == true }
    val exit = when {
      // A wall clock rollback can put a real exit before its own start time.
      exact.isNotEmpty() -> exact.singleOrNull()
      // Only installs predating process summaries can fall back to a unique PID and clock window.
      !prior.has("schemaVersion") -> candidates.filter { it.timestamp in start..startedAt }
        .singleOrNull()?.takeIf { it.processStateSummary == null }
      else -> null
    } ?: return unavailable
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
    val outcome = if (reason in failureExitReasons) "failure" else "success"
    return DiagnosticPreviousExit(outcome, mapOf(
      "state" to "available", "exitReason" to reason, "exitTimeMs" to exit.timestamp,
      "exitReasonCode" to exit.reason, "exitStatus" to exit.status, "pssKb" to exit.pss,
      "rssKb" to exit.rss, "previousProcessSessionId" to id, "previousBuildId" to build
    ))
  }
}
