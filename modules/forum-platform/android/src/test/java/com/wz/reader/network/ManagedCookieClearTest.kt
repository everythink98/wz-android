package com.wz.reader

import android.os.Looper
import android.webkit.CookieManager
import android.webkit.RoboCookieManager
import android.webkit.ValueCallback
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.ExecutionException
import java.util.concurrent.Executors
import java.util.concurrent.Future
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

  private fun awaitExpiryRequests(callbacks: List<ValueCallback<Boolean>>, cleared: Future<*>) {
    val main = shadowOf(Looper.getMainLooper())
    val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(4)
    while (callbacks.isEmpty() && !cleared.isDone && System.nanoTime() < deadline) {
      main.idle()
      if (callbacks.isEmpty()) Thread.sleep(1)
    }
    main.idle()
    assertTrue("expected expiration callbacks from the platform", callbacks.isNotEmpty())
  }

  @Test
  fun readingAManagedHeaderDoesNotFlushOrChangeWebViewCookies() {
    val url = "https://www.nodeseek.com/"
    val observed = mutableListOf<String>()
    CookieProvider.cookies = object : RoboCookieManager() {
      override fun getCookie(url: String): String {
        observed.add(url)
        return "theme=dark"
      }
      override fun flush() { throw AssertionError("a read flushed the shared cookie store") }
      override fun setCookie(url: String, value: String) { throw AssertionError("a read changed a cookie") }
    }
    assertEquals("theme=dark", ManagedForumCookies.readHeader(url))
    assertEquals(listOf(url), observed)
  }

  @Test
  fun aMissingPlatformCallbackEndsTheClearWithoutFlushingOrReading() {
    val callbacks = CopyOnWriteArrayList<ValueCallback<Boolean>>()
    CookieProvider.cookies = object : RoboCookieManager() {
      override fun setCookie(url: String, value: String, callback: ValueCallback<Boolean>?) {
        callbacks.add(requireNotNull(callback))
      }
      override fun getCookie(url: String): String = throw AssertionError("read before expiry was confirmed")
      override fun flush() { throw AssertionError("flushed before expiry was confirmed") }
    }
    val worker = Executors.newSingleThreadExecutor()
    try {
      val cleared = worker.submit<Boolean> { ManagedForumCookies.clearLoginCookies("nodeseek") }
      awaitExpiryRequests(callbacks, cleared)
      val failure = assertThrows(ExecutionException::class.java) { cleared.get(8, TimeUnit.SECONDS) }
      assertTrue(failure.cause is IllegalStateException)
    } finally {
      worker.shutdownNow()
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
      val cleared = worker.submit<Boolean> { ManagedForumCookies.clearLoginCookies("nodeseek") }
      awaitExpiryRequests(callbacks, cleared)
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
