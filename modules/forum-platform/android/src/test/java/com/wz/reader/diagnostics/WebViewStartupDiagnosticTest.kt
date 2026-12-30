package com.wz.reader

import android.app.Application
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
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
class WebViewStartupDiagnosticTest {
  @Test fun recordsLateWebViewFailureOncePerAttemptWithoutMessagesOrFileNames() {
    val handler = Thread.getDefaultUncaughtExceptionHandler()
    try {
      DiagnosticJournal.install(RuntimeEnvironment.getApplication(), "d".repeat(32), "1.0", 1)
      val provider = WebViewStartup()
      val pending = provider.start {}
      provider.start { error("the pending attempt must be shared") }
      val cause = UnsatisfiedLinkError("PRIVATE_LIBRARY").apply {
        stackTrace = arrayOf(StackTraceElement("provider.WebView", "start", "PRIVATE_PATH", 42))
      }
      assertTrue(pending.completeExceptionally(IllegalStateException("PRIVATE_URL", cause)))
      assertTrue(provider.start {}.completeExceptionally(TimeoutException("PRIVATE_TIMEOUT")))
      assertTrue(provider.start {}.complete(Unit))
      val snapshot = CompletableFuture<Map<String, Any>>()
      DiagnosticJournal.snapshot { snapshot.complete(it) }
      val events = (snapshot.get(10, TimeUnit.SECONDS)["nativeLines"] as String).lineSequence()
        .filter(String::isNotBlank).map { JSONObject(it) }
        .filter { it.optString("operation") == "webview-startup" }.toList()
      assertEquals(listOf("failure", "failure", "success"), events.map { it.getString("outcome") })
      assertEquals("java.lang.IllegalStateException", events[0].getString("errorType"))
      assertTrue(events[0].getString("stack").contains("provider.WebView.start([source]:42)"))
      assertEquals("java.util.concurrent.TimeoutException", events[1].getString("errorType"))
      assertTrue(events.all { it.getLong("durationMs") >= 0L && !it.toString().contains("PRIVATE_") })
    } finally {
      Thread.setDefaultUncaughtExceptionHandler(handler)
    }
  }
}
