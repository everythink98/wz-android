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
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.SocketPolicy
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

  private fun outcome(result: CompletableFuture<String?>): Promise =
    Proxy.newProxyInstance(Promise::class.java.classLoader, arrayOf(Promise::class.java)) { _, method, args ->
      when (method.name) {
        "reject" -> result.complete(args?.firstOrNull() as? String)
        "resolve" -> result.complete("resolved")
      }
      null
    } as Promise

  private fun submit(context: Context): CompletableFuture<String?> {
    val result = CompletableFuture<String?>()
    enqueueSvgPosterForTest(context, encodedSvg, null, outcome(result), 10_000)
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
  fun cancellingThroughTheBridgeInterruptsTheEncoderAndRecyclesTheBitmap() {
    interruptEncoding(afterRename = false, cancelFromBridge = true)
  }

  @Test @Config(shadows = [HostRename::class])
  fun losingTheRendererAfterRenameBeforeMainReceiptRollsBackItsFile() {
    interruptEncoding(afterRename = true)
  }

  @Test @Config(shadows = [HostRename::class])
  fun rejectedRollbackMustNotSwallowRendererLossOrPoisonTheSameKeyRetry() {
    interruptEncoding(afterRename = true, rejectRollback = true)
  }

  private fun interruptEncoding(afterRename: Boolean, rejectRollback: Boolean = false, cancelFromBridge: Boolean = false) {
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
      val module = SvgRendererModule(BridgeReactContext(context), renderer = renderer)
      module.renderPoster(encodedSvg, "late-poster", 10_000.0, "encoding", promise)
      main.idle()
      worker.submit {}.get(5, TimeUnit.SECONDS)
      main.idleFor(Duration.ofSeconds(3))
      assertTrue("Encoder did not start: $events", encoded.await(5, TimeUnit.SECONDS))
      val expected = if (cancelFromBridge) {
        module.cancelSvgRequest("encoding")
        module.cancelSvgRequest("encoding")
        main.idle()
        // No resume signal. Cancellation itself must free the serial worker and its bitmap.
        worker.submit {}.get(3, TimeUnit.SECONDS)
        assertTrue(captured.isRecycled)
        assertTrue(!renderer.hasRetainedWebView())
        "svg_cancelled"
      } else if (afterRename) {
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
  fun anUnansweredSvgCallReportsItsOwnDeadline() {
    MockWebServer().use { server ->
      server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE))
      val client = OkHttpClient()
      val module = SvgRendererModule(BridgeReactContext(RuntimeEnvironment.getApplication()), calls = client)
      val result = CompletableFuture<String?>()
      try {
        module.fetchSvgDocument(server.url("/slow").toString(), JavaOnlyMap(), 200.0, "slow", outcome(result))
        assertEquals("svg_fetch_timeout", waitFor(result))
      } finally {
        module.invalidate()
        client.dispatcher.executorService.shutdownNow()
        client.connectionPool.evictAll()
      }
    }
  }

  @Test
  fun anAccountRecheckStopsAnSvgReadWithoutReportingADeadline() {
    val store = ManagedCookieResponses({ null }, { _, _ -> error("Media cannot write cookies") })
    val client = OkHttpClient.Builder()
      .addInterceptor(ForumMediaRequestInterceptor({ "linuxdo" }, { "test" }, store))
      .addInterceptor { throw java.net.SocketTimeoutException() }
      .build()
    val module = SvgRendererModule(BridgeReactContext(RuntimeEnvironment.getApplication()), calls = client)
    fun fetch(id: String): String? {
      val result = CompletableFuture<String?>()
      val headers = JavaOnlyMap().apply { putString(FORUM_MEDIA_SOURCE_HEADER, "linuxdo") }
      module.fetchSvgDocument("https://example.invalid/secure-uploads/image.svg", headers, 10_000.0, id, outcome(result))
      return waitFor(result)
    }
    try {
      store.setMediaRecheck("account", true)
      assertEquals("svg_fetch_failed", fetch("paused"))
      store.setMediaRecheck("account", false)
      assertEquals("svg_fetch_timeout", fetch("read-timeout"))
    } finally {
      module.invalidate()
      client.dispatcher.executorService.shutdownNow()
    }
  }

  @Test @Config(shadows = [PosterArguments::class])
  fun cancellingAnUnansweredDocumentReleasesTheOnlyNetworkSlotForANewRead() {
    MockWebServer().use { server ->
      server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE))
      server.enqueue(MockResponse().setHeader("Content-Type", "image/svg+xml").setBody("<svg/>"))
      val client = OkHttpClient()
      client.dispatcher.maxRequestsPerHost = 1
      val module = SvgRendererModule(BridgeReactContext(RuntimeEnvironment.getApplication()), calls = client)
      val results = mutableListOf<String>()
      fun promise(id: String) = Proxy.newProxyInstance(
        Promise::class.java.classLoader, arrayOf(Promise::class.java)
      ) { _, method, args ->
        when (method.name) {
          "reject" -> results.add("$id " + args?.firstOrNull())
          "resolve" -> results.add("$id " + (args?.firstOrNull() as ReadableMap).getString("base64"))
        }
        null
      } as Promise
      try {
        module.fetchSvgDocument(server.url("/old").toString(), JavaOnlyMap(), 10_000.0, "old", promise("old"))
        assertEquals("/old", server.takeRequest(3, TimeUnit.SECONDS)?.path)
        module.cancelSvgRequest("old")
        module.fetchAvatarSvgDocument(server.url("/new").toString(), JavaOnlyMap(), 10_000.0, "new", promise("new"))
        assertEquals("/new", server.takeRequest(3, TimeUnit.SECONDS)?.path)
        val main = shadowOf(Looper.getMainLooper())
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(3)
        while (results.size < 2 && System.nanoTime() < deadline) {
          main.idle()
          Thread.sleep(1)
        }
        module.invalidate()
        main.idle()
        assertEquals(listOf("old svg_cancelled", "new " + Base64.getEncoder().encodeToString("<svg/>".toByteArray())), results)
      } finally {
        module.invalidate()
        client.dispatcher.executorService.shutdownNow()
        client.connectionPool.evictAll()
      }
    }
  }

  @Test
  fun cancellingTheActiveAndQueuedPagesImmediatelyAdmitsAFreshPage() {
    val main = shadowOf(Looper.getMainLooper())
    val pages = mutableListOf<String?>()
    val renderer = SvgPosterRenderer(Executor { it.run() }, { app ->
      object : WebView(app) {
        override fun loadDataWithBaseURL(base: String?, data: String, mime: String?, encoding: String?, history: String?) {
          pages.add(base)
        }
      }
    })
    val module = SvgRendererModule(BridgeReactContext(RuntimeEnvironment.getApplication()), renderer = renderer)
    val results = mutableListOf<String>()
    fun load(id: String) {
      val promise = Proxy.newProxyInstance(Promise::class.java.classLoader, arrayOf(Promise::class.java)) { _, method, args ->
        if (method.name == "reject") results.add("$id " + args?.firstOrNull())
        null
      } as Promise
      module.renderPoster(encodedSvg, null, 10_000.0, id, promise)
    }
    load("active")
    load("queued")
    main.idle()
    assertEquals(1, pages.size)
    module.cancelSvgRequest("active")
    module.cancelSvgRequest("queued")
    load("fresh")
    main.idle()
    assertEquals(2, pages.size)
    assertEquals(1, renderer.webViewDestructionCount())
    assertTrue(renderer.hasRetainedWebView())
    module.cancelSvgRequest("fresh")
    main.idle()
    assertTrue(!renderer.hasRetainedWebView())
    main.idleFor(Duration.ofSeconds(11))
    assertEquals(listOf("active svg_cancelled", "queued svg_cancelled", "fresh svg_cancelled"), results)
  }

  @Test
  fun invalidatingTheBridgeReleasesTheActivePageAndQueuedPosterBeforeTheirDeadlines() {
    val module = SvgRendererModule(BridgeReactContext(RuntimeEnvironment.getApplication()))
    val results = mutableListOf<String>()
    val promise = Proxy.newProxyInstance(Promise::class.java.classLoader, arrayOf(Promise::class.java)) { _, method, args ->
      when (method.name) {
        "reject" -> results.add(args?.firstOrNull() as String)
        "resolve" -> results.add("resolved")
      }
      null
    } as Promise
    val main = shadowOf(Looper.getMainLooper())
    PosterWebView.permissions = null
    PosterWebView.finishPage = true
    try {
      module.renderPoster(encodedSvg, null, 10_000.0, "active", promise)
      module.renderPoster(encodedSvg, null, 10_000.0, "queued", promise)
      val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5)
      while (PosterWebView.permissions == null && System.nanoTime() < deadline) {
        main.idle()
        Thread.sleep(1)
      }
      assertTrue(hasRetainedSvgPosterWebView())
      assertTrue(results.isEmpty())
      module.invalidate()
      main.idle()
      assertTrue(!hasRetainedSvgPosterWebView())
      main.idleFor(Duration.ofSeconds(11))
      assertEquals(listOf("svg_cancelled", "svg_cancelled"), results)
    } finally {
      PosterWebView.finishPage = false
    }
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
    module.renderPoster(Base64.getEncoder().encodeToString(svg.toByteArray()), null, 10_000.0, "sandbox", promise)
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
