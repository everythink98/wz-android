package com.wz.reader

import android.app.Application
import java.io.File
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], manifest = Config.NONE, application = Application::class)
class DiagnosticNetworkSnapshotTest {
  @Test fun reportsOnlyCurrentUnreadableSegmentsAndKeepsAllReadableHistory() {
    val app = RuntimeEnvironment.getApplication()
    val directory = File(app.noBackupFilesDir, "diagnostics")
    val handler = Thread.getDefaultUncaughtExceptionHandler()
    fun read(networkOnly: Boolean = true): Map<String, Any> {
      val result = CompletableFuture<Map<String, Any>>()
      DiagnosticJournal.snapshot(
        networkTimeoutMs = if (networkOnly) 5000.0 else null,
        reject = { result.completeExceptionally(IllegalStateException(it)) }
      ) { result.complete(it) }
      return result.get(10, TimeUnit.SECONDS)
    }
    try {
      DiagnosticJournal.install(app, "d".repeat(32), "1.0", 1)
      val history = (0..160).joinToString("\n", postfix = "\n") { """{"index":$it}""" }
      DiagnosticJournal.appendJs(history)
      DiagnosticJournal.recordNetwork(7L, mapOf("operation" to "request", "phase" to "dns-end"))
      assertEquals(history, read()["jsLines"])
      val unreadable = File(directory, "js-${System.currentTimeMillis()}-17.jsonl")
      assertTrue(unreadable.mkdir())
      assertTrue(File(directory, "crash.jsonl").mkdir())
      val partial = read()
      assertEquals(false, partial.containsKey("crashLines"))
      val health = partial["health"] as Map<*, *>
      assertEquals(true, health["available"])
      assertTrue((health["queueMs"] as Long) >= 0L)
      assertTrue((health["readMs"] as Long) >= 0L)
      assertEquals(history.length + (partial["nativeLines"] as String).length, health["lineChars"])
      assertEquals(true, health["incomplete"])
      assertEquals(history, partial["jsLines"])
      val native = (partial["nativeLines"] as String).lineSequence().filter(String::isNotBlank)
      assertTrue(native.any { JSONObject(it).optString("phase") == "dns-end" })
      assertTrue(unreadable.delete())
      assertEquals(false, (read()["health"] as Map<*, *>)["incomplete"])
      val full = read(networkOnly = false)
      assertEquals("", full["crashLines"])
      assertEquals(1L, (full["health"] as Map<*, *>)["crashReadFailureCount"])
    } finally {
      Thread.setDefaultUncaughtExceptionHandler(handler)
    }
  }
}
