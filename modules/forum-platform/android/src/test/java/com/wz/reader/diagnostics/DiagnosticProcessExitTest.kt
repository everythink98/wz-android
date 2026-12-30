package com.wz.reader

import android.app.ActivityManager
import android.app.Application
import android.app.ApplicationExitInfo
import java.io.File
import java.io.IOException
import java.io.SyncFailedException
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowActivityManager.ApplicationExitInfoBuilder

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], manifest = Config.NONE, application = Application::class)
class DiagnosticProcessExitTest {
  private val prior = "process-" + "a".repeat(32)
  private val build = "b".repeat(32)
  private val app get() = RuntimeEnvironment.getApplication()

  private fun exit(
    at: Long,
    session: String?,
    name: String = app.packageName,
    uid: Int = app.applicationInfo.uid,
    pid: Int = 42
  ) {
    val record = ApplicationExitInfoBuilder.newBuilder()
      .setPackageUid(uid)
      .setProcessName(name)
      .setPid(pid)
      .setTimestamp(at)
      .setReason(ApplicationExitInfo.REASON_CRASH_NATIVE)
      .setStatus(11)
      .apply { if (session != null) setProcessStateSummary(session.toByteArray()) }
      .build()
    shadowOf(app.getSystemService(ActivityManager::class.java)).addApplicationExitInfo(record)
  }

  private val directory get() = File(app.noBackupFilesDir, "diagnostics").apply { mkdirs() }
  private val file get() = File(directory, "process.json")
  private val marker get() = JSONObject().put("pid", 42).put("startedAt", 1000)
    .put("processSessionId", prior).put("buildId", build)
  private val current = mapOf("processSessionId" to ("process-" + "d".repeat(32)), "buildId" to build)
  private var readFailures = 0
  private var writeFailures = 0
  private fun handoff() = DiagnosticProcessHandoff(app, directory, { readFailures++ }, { writeFailures++ }, 5000)

  private fun restart(saved: JSONObject = marker): JSONObject {
    file.writeText(saved.toString())
    return JSONObject(handoff().previousExit().fields)
  }

  private fun snapshot(): Map<String, Any> {
    val result = CompletableFuture<Map<String, Any>>()
    DiagnosticJournal.snapshot { result.complete(it) }
    return result.get(10, TimeUnit.SECONDS)
  }

  private fun installAndReadExit(afterInstall: () -> Unit = {}): JSONObject {
    file.writeText(marker.toString())
    val handler = Thread.getDefaultUncaughtExceptionHandler()
    try {
      DiagnosticJournal.install(app, "d".repeat(32), "1.0", 1)
      afterInstall()
      val lines = snapshot().getValue("nativeLines") as String
      return lines.lineSequence().filter(String::isNotBlank).map(::JSONObject)
        .single { it.optString("operation") == "previous-exit" }
    } finally {
      Thread.setDefaultUncaughtExceptionHandler(handler)
    }
  }

  private fun assertUnavailable(event: JSONObject) {
    assertEquals("unavailable", event.getString("state"))
    assertFalse(event.has("previousProcessSessionId"))
    assertFalse(event.has("exitReason"))
  }

  @Test fun rejectsAnotherSessionEvenWhenItsPidAndTimestampFit() {
    exit(2000, "process-" + "c".repeat(32))
    assertUnavailable(restart())
  }

  @Test fun exactProcessIdentitySurvivesWallClockRollback() {
    exit(900, prior)
    val event = restart()
    assertEquals("native-crash", event.getString("exitReason"))
    assertEquals(11, event.getInt("exitStatus"))
    assertEquals(prior, event.getString("previousProcessSessionId"))
    assertEquals(build, event.getString("previousBuildId"))
  }

  @Test fun doesNotAttachAMalformedMarkerToAnUnrelatedExit() {
    exit(2000, null)
    assertUnavailable(restart(JSONObject().put("pid", 42)))
  }

  @Test fun doesNotGuessWhenTwoLegacyRecordsReuseTheSamePid() {
    exit(2000, null)
    exit(3000, null)
    assertUnavailable(restart())
  }

  @Test fun ignoresADifferentProcessOfTheSameApplication() {
    exit(2000, null, app.packageName + ":worker")
    assertUnavailable(restart())
  }

  @Test fun rejectsAnExitFromAnotherPackageUid() {
    exit(2000, prior, uid = app.applicationInfo.uid + 1)
    assertUnavailable(restart())
  }

  @Test fun doesNotAcceptAnExitAfterTheCurrentStartupFromALegacyMarker() {
    exit(System.currentTimeMillis() + 60_000, null)
    assertUnavailable(restart())
  }

  @Test fun failedCrashRenameCleansThePendingFileAndDelegatesExactlyOnce() {
    val original = Thread.getDefaultUncaughtExceptionHandler()
    val failure = IllegalStateException("synthetic")
    val delivered = mutableListOf<Throwable>()
    exit(900, prior)
    val crash = File(directory, "crash.jsonl")
    assertTrue(crash.mkdirs())
    fun failures() = (snapshot().getValue("health") as Map<*, *>)["crashWriteFailureCount"] as Long
    try {
      Thread.setDefaultUncaughtExceptionHandler { _, error -> delivered.add(error) }
      val event = installAndReadExit {
        val handler = checkNotNull(Thread.getDefaultUncaughtExceptionHandler())
        val before = failures()
        handler.uncaughtException(Thread.currentThread(), failure)
        assertEquals(before + 1, failures())
        assertSame(failure, delivered.single())
        assertFalse(File(directory, "crash.jsonl.pending").exists())

        assertTrue(crash.delete())
        val next = IllegalArgumentException("second")
        handler.uncaughtException(Thread.currentThread(), next)
        assertEquals(listOf(failure, next), delivered)
        assertEquals(before + 1, failures())
        val saved = JSONObject(crash.readText())
        assertEquals("native-crash", saved.getString("operation"))
        assertEquals(DiagnosticJournal.context()["processSessionId"], saved.getString("processSessionId"))
        assertTrue(saved.getString("stack").contains(next.javaClass.name))
      }
      assertEquals(prior, event.getString("previousProcessSessionId"))
      assertEquals("native-crash", event.getString("exitReason"))
      assertFalse(File(directory, "crash.jsonl.pending").exists())
    } finally {
      Thread.setDefaultUncaughtExceptionHandler(original)
    }
  }

  @Test fun onlyTheExactSessionWinsAcrossRepeatedPidsAndClockRollback() {
    exit(900, prior)
    exit(2000, "process-" + "f".repeat(32))
    val event = restart(marker.put("schemaVersion", 2))
    assertEquals(prior, event.getString("previousProcessSessionId"))
    assertEquals(900, event.getInt("exitTimeMs"))
  }

  @Test fun unrelatedNewerRecordsCannotHideAnExactMatchAfterClockRollback() {
    exit(900, prior)
    repeat(16) { exit(2000L + it, null, pid = 100 + it) }
    val event = restart(marker.put("schemaVersion", 2))
    assertEquals(prior, event.getString("previousProcessSessionId"))
    assertEquals(900, event.getInt("exitTimeMs"))
  }

  @Test fun newMarkersNeverFallBackToPidAloneWhenSummaryIsUnavailable() {
    exit(2000, null)
    assertUnavailable(restart(marker.put("schemaVersion", 2)))
  }

  @Test fun registrationFailureStillReplacesTheOldMarkerWithoutEnablingLegacyFallback() {
    file.writeText(marker.toString())
    var summary: ByteArray? = null
    handoff().publish(current, register = {
      summary = it
      throw IllegalStateException("throttled")
    })
    assertEquals(1, writeFailures)
    assertEquals(current.getValue("processSessionId"), checkNotNull(summary).decodeToString())
    val saved = JSONObject(file.readText())
    assertEquals(2, saved.getInt("schemaVersion"))
    assertEquals(current.getValue("processSessionId"), saved.getString("processSessionId"))
  }

  @Test fun interruptionAfterReadingTheMarkerCannotReplayTheSameExitOnTheNextLaunch() {
    file.writeText(marker.toString())
    exit(2000, prior)
    val interrupted = handoff()
    assertEquals(prior, interrupted.previousExit().fields["previousProcessSessionId"])
    val next = handoff()
    assertUnavailable(JSONObject(next.previousExit().fields))
    next.publish(current, register = {})
    assertEquals(current.getValue("processSessionId"), JSONObject(file.readText()).getString("processSessionId"))
  }

  @Test fun interruptionDuringSystemRegistrationCannotOfferTheOlderExitAgain() {
    file.writeText(marker.toString())
    exit(2000, prior)
    val interrupted = AssertionError("process stopped")
    val failure = runCatching { handoff().publish(current, register = { throw interrupted }) }.exceptionOrNull()
    assertSame(interrupted, failure)
    assertUnavailable(JSONObject(handoff().previousExit().fields))
  }

  @Test fun interruptedReplacementCannotReplayAnOlderExitAndTheNextWriteRecovers() {
    file.writeText(marker.toString())
    val pending = File(directory, "process.json.pending")
    pending.writeText("{")
    exit(2000, prior)
    val interrupted = handoff()
    assertUnavailable(JSONObject(interrupted.previousExit().fields))
    assertEquals(1, readFailures)
    interrupted.publish(current, register = {})
    assertFalse(pending.exists())
    assertEquals(current.getValue("processSessionId"), JSONObject(file.readText()).getString("processSessionId"))
  }

  @Test fun failedSyncOrRenamePreservesCrashEvidenceButNeverReusesAnOldProcessMarker() {
    exit(2000, prior)
    for (syncFailure in listOf(true, false)) {
      val write = { target: File, text: String ->
        atomicFileWrite(target, text.toByteArray(), "WZ.Diagnostics.Fsync",
          sync = { if (syncFailure) throw SyncFailedException("injected") else it.sync() },
          rename = { _, _ -> throw IOException("injected rename") }
        )
      }
      val crash = File(directory, "crash.jsonl")
      crash.writeText("previous")
      val failure = runCatching { write(crash, "new") }.exceptionOrNull()
      if (syncFailure) assertTrue(failure is SyncFailedException) else assertEquals("injected rename", failure?.message)
      assertFalse(File(directory, "crash.jsonl.pending").exists())
      assertEquals("previous", crash.readText())

      file.writeText(marker.toString())
      val before = writeFailures
      val pending = handoff()
      pending.publish(current, register = {}, write = write)
      assertEquals(before + 1, writeFailures)
      assertFalse(File(directory, "process.json.pending").exists())
      assertFalse(file.exists())
      assertEquals(prior, pending.previousExit().fields["previousProcessSessionId"])
      assertUnavailable(JSONObject(handoff().previousExit().fields))
    }
  }

  @Test fun rejectedHandlerInstallationKeepsTheOriginalAndCountsTheFailure() {
    val original = Thread.getDefaultUncaughtExceptionHandler()
    installDiagnosticCrashHandler({ error("handler not installed") }, { writeFailures++ }) {
      throw SecurityException("injected")
    }
    assertSame(original, Thread.getDefaultUncaughtExceptionHandler())
    assertEquals(1, writeFailures)
  }

  @Test fun retainsAUniqueLegacyExitOnUpgrade() {
    exit(2000, null)
    assertEquals(prior, restart().getString("previousProcessSessionId"))
  }

  @Test fun emptyHistoryCannotDistinguishLowMemoryFromForceStop() {
    assertUnavailable(restart())
  }

  @Test @Config(sdk = [29]) fun olderDevicesReportUnsupported() {
    val event = installAndReadExit()
    assertEquals("unsupported", event.getString("state"))
    assertFalse(event.has("exitReason"))
  }
}
