package com.wz.reader

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import com.facebook.react.bridge.BridgeReactContext
import com.facebook.react.bridge.Promise
import com.facebook.react.internal.featureflags.ReactNativeFeatureFlagsForTests
import expo.modules.notifications.notifications.NotificationSerializer
import expo.modules.notifications.service.NotificationsService
import java.lang.reflect.Proxy
import java.util.UUID
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], manifest = Config.NONE)
class NotificationDigestReceiptTest {
  @Test
  fun eachPostingKeepsTheAndroidSlotAndCarriesItsOwnReceiptIntoTheExpoResponse() {
    ReactNativeFeatureFlagsForTests.setUp()
    val app = RuntimeEnvironment.getApplication()
    shadowOf(app).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
    val manager = app.getSystemService(NotificationManager::class.java)
    manager.createNotificationChannel(NotificationChannel("message-notifications", "Messages", NotificationManager.IMPORTANCE_DEFAULT))
    val module = NotificationDigestModule(BridgeReactContext(app))
    val slot = "wz-message-linuxdo-0"

    fun post(): String {
      val result = CompletableFuture<Any?>()
      val promise = Proxy.newProxyInstance(Promise::class.java.classLoader, arrayOf(Promise::class.java)) { _, method, args ->
        when (method.name) {
          "resolve" -> result.complete(args?.firstOrNull())
          "reject" -> result.completeExceptionally(AssertionError(args?.joinToString()))
        }
        null
      } as Promise
      module.present(slot, "Messages", "New activity", "linuxdo", promise)
      assertEquals(slot, result.get(10, TimeUnit.SECONDS))
      val posted = manager.activeNotifications.single()
      assertEquals(slot, posted.tag)
      assertEquals(0, posted.id)
      val intent = shadowOf(posted.notification.contentIntent).savedIntent
      val response = NotificationSerializer.toBundle(NotificationsService.getNotificationResponseFromBroadcastIntent(intent))
      val request = response.getBundle("notification")!!.getBundle("request")!!
      assertEquals(slot, request.getString("identifier"))
      val data = JSONObject(request.getBundle("content")!!.getString("dataString")!!)
      assertEquals("linuxdo", data.getString("source"))
      return data.optString("openReceiptId")
    }

    try {
      val first = post()
      val second = post()
      assertNotEquals(first, second)
      assertEquals(4, UUID.fromString(first).version())
      assertEquals(4, UUID.fromString(second).version())
    } finally {
      module.invalidate()
    }
  }
}
