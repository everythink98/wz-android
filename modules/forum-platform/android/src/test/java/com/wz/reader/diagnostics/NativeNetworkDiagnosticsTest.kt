package com.wz.reader

import android.app.Application
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], manifest = Config.NONE, application = Application::class)
class NativeNetworkDiagnosticsTest {
  private fun JSONObject.fields() = keys().asSequence().associateWith { get(it) }

  @Test fun recordsOnlyClosedEchResultsForKnownSites() {
    val start = ReadNetworkDiagnostics.snapshot().size
    val results = mapOf(
      "PLAIN" to "noop", "ACCEPTED" to "success", "UPDATED" to "success",
      "FALLBACK" to "noop", "UNSUPPORTED" to "noop", "CONFIG_TIMEOUT" to "noop"
    )
    for (status in results.keys) recordEchHandshake("linux.do", status)
    recordEchHandshake("private.invalid", "ACCEPTED")
    recordEchHandshake("linux.do", "ACCEPTED private.invalid")
    val expected = results.map { (status, outcome) ->
      mapOf("operation" to "request", "phase" to "ech-end", "source" to "linuxdo",
        "echStatus" to status.lowercase(), "outcome" to outcome)
    }
    assertEquals(expected, ReadNetworkDiagnostics.snapshot().drop(start).map { it.fields })
  }

  @Test fun writesOnlyTheExpectedNetworkFieldsToTheNativeJournal() {
    val data = checkNotNull(javaClass.getResourceAsStream("/native-network-diagnostics.json"))
    val cases = data.bufferedReader().use { JSONArray(it.readText()) }
    val base = mapOf("operation" to "request", "phase" to "connection-acquired")
    val handler = Thread.getDefaultUncaughtExceptionHandler()
    try {
      DiagnosticJournal.install(RuntimeEnvironment.getApplication(), "d".repeat(32), "1.0", 1)
      for (index in 0 until cases.length()) {
        val input = cases.getJSONObject(index).getJSONObject("input").fields()
        DiagnosticJournal.recordNetwork(index.toLong(), base + input)
      }
      val result = CompletableFuture<Map<String, Any>>()
      DiagnosticJournal.snapshot { result.complete(it) }
      val lines = result.get(10, TimeUnit.SECONDS).getValue("nativeLines") as String
      val events = lines.lineSequence().filter(String::isNotBlank).map(::JSONObject)
        .filter { it.optString("diagnosticKind") == "network" }.toList()
      assertEquals(cases.length(), events.size)
      for ((index, event) in events.withIndex()) {
        val sample = cases.getJSONObject(index)
        val expected = base + sample.getJSONObject("native").fields() + DiagnosticJournal.context() +
          mapOf("timeMs" to index, "diagnosticKind" to "network")
        assertEquals(sample.getString("name"), expected, event.fields())
      }
    } finally {
      Thread.setDefaultUncaughtExceptionHandler(handler)
    }
  }
}
