package com.wz.reader

import android.os.Looper
import android.content.Context
import android.content.ContextWrapper
import android.content.res.Resources
import android.graphics.Bitmap
import android.system.Os
import android.webkit.DownloadListener
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebView
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.BridgeReactContext
import com.facebook.react.bridge.JavaOnlyMap
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReadableMap
import com.facebook.react.bridge.WritableMap
import java.io.File
import java.lang.reflect.Proxy
import java.time.Duration
import java.util.Base64
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executor
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.TimeUnit
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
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

  @Implements(Arguments::class)
  class PosterArguments {
    companion object {
      @JvmStatic @Implementation fun createMap(): WritableMap = JavaOnlyMap()
    }
  }

  @Test @Config(shadows = [PosterArguments::class])
  fun configurationFailureDestroysThePartialViewAndRendersTheQueuedPoster() {
    val events = mutableListOf<String>()
    val context = RuntimeEnvironment.getApplication() as Context
    var created = 0
    val renderer = SvgPosterRenderer(Executor { it.run() }, { app ->
      val ordinal = ++created
      object : WebView(app) {
        override fun setDownloadListener(listener: DownloadListener?) {
          if (ordinal == 1) throw IllegalStateException("Synthetic WebView configuration failure")
          super.setDownloadListener(listener)
        }
        override fun loadUrl(url: String) {
          events.add("navigate $ordinal")
          super.loadUrl(url)
        }
        override fun loadDataWithBaseURL(base: String?, data: String, mime: String?, encoding: String?, history: String?) {
          events.add("load $ordinal")
          webViewClient.onPageFinished(this, checkNotNull(base))
        }
        override fun postVisualStateCallback(requestId: Long, callback: VisualStateCallback) {
          callback.onComplete(requestId)
        }
        override fun destroy() {
          events.add("destroy $ordinal")
          super.destroy()
        }
      }
    })
    fun promise(label: String) = Proxy.newProxyInstance(
      Promise::class.java.classLoader, arrayOf(Promise::class.java)
    ) { _, method, args ->
      when (method.name) {
        "reject" -> events.add("$label rejected " + args?.firstOrNull())
        "resolve" -> {
          val uri = (args?.firstOrNull() as ReadableMap).getString("uri")
          assertTrue(checkNotNull(uri).startsWith("data:image/png;base64,"))
          events.add("$label resolved")
        }
      }
      null
    } as Promise
    renderer.enqueue(context, encodedSvg, null, 10_000L, promise("first"))
    renderer.enqueue(context, encodedSvg, null, 10_000L, promise("next"))
    shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(5))
    assertEquals(listOf("destroy 1", "first rejected svg_render_failed", "load 2", "destroy 2", "next resolved"), events)
  }

  private class RendererLoss : RenderProcessGoneDetail() {
    override fun didCrash() = true
    override fun rendererPriorityAtExit() = WebView.RENDERER_PRIORITY_BOUND
  }

  @Implements(WebView::class)
  class LostRendererWebView : ShadowWebView() {
    @RealObject private lateinit var view: WebView

    @Implementation
    override fun loadDataWithBaseURL(base: String?, html: String?, mime: String?, encoding: String?, history: String?) {
      val client = view.webViewClient
      val detail = RendererLoss()
      client.onRenderProcessGone(view, detail)
      client.onRenderProcessGone(view, detail)
    }
  }

  @Test @Config(shadows = [LostRendererWebView::class])
  fun duplicateRendererLossDestroysTheOwnedViewOnlyOnce() {
    val before = svgPosterWebViewDestructionCount()
    val result = submit(RuntimeEnvironment.getApplication())
    assertEquals("svg_renderer_gone", waitFor(result))
    assertEquals(before + 1, svgPosterWebViewDestructionCount())
  }

  @Implements(WebView::class)
  class LossAfterBlankWebView : ShadowWebView() {
    @RealObject private lateinit var view: WebView
    @Implementation override fun getUrl() = "about:blank"
    @Implementation override fun loadDataWithBaseURL(
      base: String?, html: String?, mime: String?, encoding: String?, history: String?
    ) {
      throw IllegalStateException("Reached the page loader")
    }
    @Implementation override fun loadUrl(url: String) {
      val client = view.webViewClient
      client.onPageFinished(view, url)
      // The next preparation is active but it has not attached to a renderer yet.
      client.onRenderProcessGone(view, RendererLoss())
    }
  }

  @Test @Config(shadows = [LossAfterBlankWebView::class])
  fun oldRendererExitingAfterBlankDoesNotCancelTheNextPreparation() {
    val context = RuntimeEnvironment.getApplication() as Context
    val before = svgPosterWebViewCreationCount()
    val first = submit(context)
    val next = submit(context)
    assertEquals("svg_render_failed", waitFor(first))
    assertEquals("svg_render_failed", waitFor(next))
    assertEquals(before + 2, svgPosterWebViewCreationCount())
  }

  @Implements(Os::class)
  class HostRename {
    companion object {
      @JvmStatic @Implementation fun rename(from: String, to: String) {
        check(File(from).renameTo(File(to)))
      }
    }
  }

  @Test @Config(shadows = [HostRename::class])
  fun timeoutDuringEncodingCannotPublishALatePoster() {
    interruptEncoding(afterRename = false)
  }

  @Test @Config(shadows = [HostRename::class])
  fun losingTheRendererAfterRenameBeforeMainReceiptRollsBackItsFile() {
    interruptEncoding(afterRename = true)
  }

  @Test @Config(shadows = [HostRename::class])
  fun rejectedRollbackMustNotSwallowRendererLossOrPoisonTheSameKeyRetry() {
    interruptEncoding(afterRename = true, rejectRollback = true)
  }

  private fun interruptEncoding(afterRename: Boolean, rejectRollback: Boolean = false) {
    val main = shadowOf(Looper.getMainLooper())
    val worker = Executors.newSingleThreadExecutor()
    val encoded = CountDownLatch(1)
    val resume = CountDownLatch(1)
    val events = mutableListOf<String?>()
    val promise = Proxy.newProxyInstance(Promise::class.java.classLoader, arrayOf(Promise::class.java)) { _, method, args ->
      events.add(if (method.name == "reject") args?.firstOrNull() as? String else method.name)
      null
    } as Promise
    val context = RuntimeEnvironment.getApplication() as Context
    val cache = context.cacheDir.resolve("svg-posters")
    lateinit var view: WebView
    lateinit var captured: Bitmap
    var rejectNext = false
    val executor = Executor { task ->
      if (rejectNext) {
        rejectNext = false
        throw RejectedExecutionException("Injected failure while submitting the cache rollback")
      }
      worker.execute(task)
    }
    val renderer = SvgPosterRenderer(executor, { app ->
      object : WebView(app) {
        override fun loadDataWithBaseURL(base: String?, data: String, mime: String?, encoding: String?, history: String?) {
          webViewClient.onPageFinished(this, checkNotNull(base))
        }
        override fun postVisualStateCallback(requestId: Long, callback: VisualStateCallback) {
          callback.onComplete(requestId)
        }
      }.also { view = it }
    }) { bitmap, out ->
      encodeSvgPosterPng(bitmap, out)
      captured = bitmap
      encoded.countDown()
      check(resume.await(10, TimeUnit.SECONDS))
    }
    try {
      renderer.enqueue(context, encodedSvg, "late-poster", 10_000L, promise)
      main.idle()
      worker.submit {}.get(5, TimeUnit.SECONDS)
      main.idleFor(Duration.ofSeconds(3))
      assertTrue("Encoder did not start: $events", encoded.await(5, TimeUnit.SECONDS))
      val expected = if (afterRename) {
        resume.countDown()
        worker.submit {}.get(5, TimeUnit.SECONDS)
        assertTrue(cache.list().orEmpty().single().endsWith(".png"))
        assertTrue(events.isEmpty())
        rejectNext = rejectRollback
        view.webViewClient.onRenderProcessGone(view, RendererLoss())
        "svg_renderer_gone"
      } else {
        main.idleFor(Duration.ofSeconds(10))
        "svg_render_timeout"
      }
      assertEquals(listOf(expected), events)
      resume.countDown()
      worker.submit {}.get(5, TimeUnit.SECONDS)
      main.idle()
      assertEquals(listOf(expected), events)
      assertTrue(captured.isRecycled)
      if (rejectRollback) {
        assertEquals(renderer.webViewCreationCount(), renderer.webViewDestructionCount())
        renderer.enqueue(context, encodedSvg, "late-poster", 10_000L, promise)
        main.idle()
        worker.submit {}.get(5, TimeUnit.SECONDS)
        main.idle()
        assertEquals("Retry must load a new page", 2, renderer.webViewCreationCount())
        view.webViewClient.onRenderProcessGone(view, RendererLoss())
        assertEquals(listOf(expected, expected), events)
      }
      assertTrue("Interrupted encoder published a cache file", cache.list().orEmpty().isEmpty())
    } finally {
      resume.countDown()
      worker.shutdownNow()
    }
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
