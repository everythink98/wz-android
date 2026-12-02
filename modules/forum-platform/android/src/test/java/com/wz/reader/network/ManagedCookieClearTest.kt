package com.wz.reader

import android.os.Looper
import android.webkit.CookieManager
import android.webkit.RoboCookieManager
import android.webkit.ValueCallback
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], manifest = Config.NONE, shadows = [ManagedCookieClearTest.CookieProvider::class])
class ManagedCookieClearTest {
  @Implements(CookieManager::class)
  class CookieProvider {
    companion object {
      lateinit var cookies: CookieManager
      @JvmStatic @Implementation fun getInstance(): CookieManager = cookies
    }
  }

  @Test
  fun clearWaitsForEveryPlatformCallbackThenFlushesBeforeCheckingEachHost() {
    val callbacks = CopyOnWriteArrayList<ValueCallback<Boolean>>()
    val observations = CopyOnWriteArrayList<String>()
    CookieProvider.cookies = object : RoboCookieManager() {
      override fun setCookie(url: String, value: String, callback: ValueCallback<Boolean>?) {
        assertEquals(Looper.getMainLooper(), Looper.myLooper())
        callbacks.add(requireNotNull(callback))
      }
      override fun flush() { observations.add("flush") }
      override fun getCookie(url: String): String {
        observations.add(url)
        return if (url == "https://nodeseek.com/") "session=retained" else "theme=dark"
      }
    }
    val worker = Executors.newSingleThreadExecutor()
    try {
      val cleared = worker.submit<Boolean> { NetworkProxyRuntime.clearManagedLoginCookies("nodeseek") }
      val main = shadowOf(Looper.getMainLooper())
      val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(4)
      while (callbacks.isEmpty() && !cleared.isDone && System.nanoTime() < deadline) {
        main.idle()
        if (callbacks.isEmpty()) Thread.sleep(1)
      }
      main.idle()
      assertTrue("expected expiration callbacks from the platform", callbacks.size > 1)
      callbacks.dropLast(1).forEach { it.onReceiveValue(true) }
      assertThrows(TimeoutException::class.java) { cleared.get(100, TimeUnit.MILLISECONDS) }
      assertTrue("flushed or read before the last callback: $observations", observations.isEmpty())
      callbacks.last().onReceiveValue(true)
      assertFalse("a retained login cookie was still readable", cleared.get(2, TimeUnit.SECONDS))
      assertEquals(listOf("flush", "https://www.nodeseek.com/", "https://nodeseek.com/"), observations)
    } finally {
      worker.shutdownNow()
    }
  }
}
