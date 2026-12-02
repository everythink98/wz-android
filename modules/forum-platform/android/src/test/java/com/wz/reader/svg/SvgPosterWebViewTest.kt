package com.wz.reader

import android.os.Looper
import android.content.Context
import android.content.ContextWrapper
import android.content.res.Resources
import android.graphics.Bitmap
import android.webkit.WebView
import com.facebook.react.bridge.BridgeReactContext
import com.facebook.react.bridge.Promise
import java.lang.reflect.Proxy
import java.util.Base64
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements
import org.robolectric.annotation.RealObject
import org.robolectric.shadows.ShadowWebView
import org.robolectric.shadows.ShadowLegacyBitmap

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], manifest = Config.NONE, shadows = [SvgPosterWebViewTest.PosterWebView::class])
class SvgPosterWebViewTest {
  private val encodedSvg = Base64.getEncoder().encodeToString(
    "<svg xmlns='http://www.w3.org/2000/svg' width='16' height='8'><rect width='16' height='8'/></svg>".toByteArray()
  )

  private fun submit(context: Context): CompletableFuture<String?> {
    val result = CompletableFuture<String?>()
    val promise = Proxy.newProxyInstance(Promise::class.java.classLoader, arrayOf(Promise::class.java)) { _, method, args ->
      when (method.name) {
        "reject" -> result.complete(args?.firstOrNull() as? String)
        "resolve" -> result.complete("resolved")
      }
      null
    } as Promise
    enqueueSvgPosterForTest(context, encodedSvg, null, promise, 10_000)
    return result
  }

  private fun waitFor(result: CompletableFuture<String?>): String? {
    val main = shadowOf(Looper.getMainLooper())
    val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5)
    while (!result.isDone && System.nanoTime() < deadline) {
      main.idleFor(java.time.Duration.ofMillis(30))
      if (!result.isDone) Thread.sleep(2)
    }
    return result.get(1, TimeUnit.SECONDS)
  }

  @Test fun preparationMemoryFailureRejectsThisRequestAndRunsTheNextOne() {
    val ordinary = RuntimeEnvironment.getApplication() as Context
    val failure = object : ContextWrapper(ordinary) {
      override fun getApplicationContext(): Context = this
      override fun getResources(): Resources = throw OutOfMemoryError("synthetic SVG metadata allocation failure")
    }
    val first = submit(failure)
    val next = submit(ordinary)
    assertEquals("svg_render_oom", waitFor(first))
    assertEquals("svg_render_failed", waitFor(next))
  }

  @Test fun missingBlankNavigationDiscardsTheOldRendererBeforeTheNextRequestDeadline() {
    val context = RuntimeEnvironment.getApplication() as Context
    val before = svgPosterWebViewCreationCount()
    val first = submit(context)
    val next = submit(context)
    assertEquals("svg_render_failed", waitFor(first))
    assertEquals("svg_render_failed", waitFor(next))
    assertEquals(before + 2, svgPosterWebViewCreationCount())
  }

  @Implements(Bitmap::class)
  class EncodingBitmap : ShadowLegacyBitmap() {
    @Implementation override fun compress(format: Bitmap.CompressFormat, quality: Int, stream: java.io.OutputStream): Boolean =
      throw OutOfMemoryError("synthetic PNG allocation failure")
  }

  @Test @Config(shadows = [PosterWebView::class, EncodingBitmap::class])
  fun encodingMemoryFailureRejectsThisRequestBeforeTheNextOneStarts() {
    val context = RuntimeEnvironment.getApplication() as Context
    PosterWebView.finishPage = true
    try {
      val first = submit(context)
      val second = submit(context)
      assertEquals("svg_render_oom", waitFor(first))
      assertEquals("svg_render_oom", waitFor(second))
    } finally {
      PosterWebView.finishPage = false
    }
  }

  @Implements(WebView::class)
  class PosterWebView : ShadowWebView() {
    @RealObject private lateinit var view: WebView

    companion object {
      var permissions: Map<String, Boolean>? = null
      var finishPage = false
    }

    @Implementation
    override fun loadDataWithBaseURL(base: String?, html: String?, mime: String?, encoding: String?, history: String?) {
      permissions = with(view.settings) {
        mapOf("network" to !blockNetworkLoads, "javascript" to javaScriptEnabled, "file" to allowFileAccess, "content" to allowContentAccess)
      }
      if (finishPage) {
        view.webViewClient.onPageFinished(view, base)
        return
      }
      // Stop at the platform load boundary after observing the actual poster WebView.
      throw IllegalStateException("Captured poster settings")
    }

    @Implementation fun postVisualStateCallback(id: Long, callback: WebView.VisualStateCallback) = callback.onComplete(id)
  }

  @Test
  fun loadingThePosterUsesAWebViewWithNetworkScriptsAndLocalAccessDisabled() {
    PosterWebView.permissions = null
    val result = CompletableFuture<String?>()
    val promise = Proxy.newProxyInstance(Promise::class.java.classLoader, arrayOf(Promise::class.java)) { _, method, args ->
      when (method.name) {
        "reject" -> result.complete(args?.firstOrNull() as? String)
        "resolve" -> result.complete("resolved")
      }
      null
    } as Promise
    val module = SvgRendererModule(BridgeReactContext(RuntimeEnvironment.getApplication()))
    val svg = "<svg xmlns='http://www.w3.org/2000/svg' width='16' height='8'><rect width='16' height='8'/></svg>"
    module.renderPoster(Base64.getEncoder().encodeToString(svg.toByteArray()), null, 10_000.0, promise)
    val main = shadowOf(Looper.getMainLooper())
    val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10)
    while (!result.isDone && System.nanoTime() < deadline) {
      main.idle()
      if (!result.isDone) Thread.sleep(1)
    }
    assertEquals("svg_render_failed", result.get(1, TimeUnit.SECONDS))
    assertEquals(mapOf("network" to false, "javascript" to false, "file" to false, "content" to false), PosterWebView.permissions)
  }
}
