package com.wz.reader

import android.app.Activity
import android.content.Intent
import android.net.Uri
import com.facebook.react.bridge.BridgeReactContext
import com.facebook.react.internal.featureflags.ReactNativeFeatureFlagsForTests
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], manifest = Config.NONE)
class DiagnosticActivityTest {
  @Test fun distinguishesResultDeliveryFromFinishingWithoutRetainingTheIntent() {
    ReactNativeFeatureFlagsForTests.setUp()
    val app = RuntimeEnvironment.getApplication()
    val handler = Thread.getDefaultUncaughtExceptionHandler()
    try {
      DiagnosticJournal.install(app, "d".repeat(32), "1.0", 1)
      val context = BridgeReactContext(app)
      val module = DiagnosticsModule(context)
      val data = Intent().setData(Uri.parse("content://PRIVATE_PROVIDER/PRIVATE_NAME"))
      val launch = Intent(data).addFlags(Intent.FLAG_ACTIVITY_NO_HISTORY)
      val host = Robolectric.buildActivity(Activity::class.java, launch).setup()
      val activity = host.get()
      module.initialize()
      context.onActivityResult(activity, 1234, Activity.RESULT_OK, data)
      context.onActivityResult(activity, 1235, Activity.RESULT_CANCELED, null)
      module.invalidate()
      context.onActivityResult(activity, 1236, Activity.RESULT_OK, data)
      activity.finish()
      host.pause().stop().destroy()

      val snapshot = CompletableFuture<Map<String, Any>>()
      DiagnosticJournal.snapshot { snapshot.complete(it) }
      val lines = snapshot.get(10, TimeUnit.SECONDS)["nativeLines"] as String
      assertFalse(lines.contains("PRIVATE_"))
      val events = lines.lineSequence().filter(String::isNotBlank).map { JSONObject(it) }.toList()
      val results = events.filter { it.optString("state") == "activity-result" }
      assertEquals(listOf("success", "canceled"), results.map { it.getString("outcome") })
      val created = events.single { it.optString("state") == "activity-created" }
      assertEquals(true, created.getBoolean("isNoHistory"))
      for (state in listOf("background", "activity-destroyed")) {
        val exit = events.single { it.optString("state") == state }
        assertEquals(true, exit.getBoolean("isFinishing"))
        assertEquals(false, exit.getBoolean("isChangingConfigurations"))
      }
    } finally {
      Thread.setDefaultUncaughtExceptionHandler(handler)
    }
  }
}
