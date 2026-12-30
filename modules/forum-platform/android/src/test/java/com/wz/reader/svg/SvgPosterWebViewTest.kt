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

  private val context: Context get() = RuntimeEnvironment.getApplication()

  private fun outcome(result: CompletableFuture<String?>): Promise = observePromise { method, args ->
    when (method) {
      "reject" -> result.complete(args.firstOrNull() as? String)
      "resolve" -> result.complete("resolved")
    }
  }

  private fun submit(context: Context): CompletableFuture<String?> {
    val result = CompletableFuture<String?>()
    enqueueSvgPosterForTest(context, encodedSvg, null, outcome(result), 10_000)
    return result
  }

  private fun <T> waitFor(result: CompletableFuture<T>): T {
    val main = shadowOf(Looper.getMainLooper())
    val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5)
    while (!result.isDone && System.nanoTime() < deadline) {
      main.idleFor(java.time.Duration.ofMillis(30))
      if (!result.isDone) Thread.sleep(2)
    }
    return result.get(1, TimeUnit.SECONDS)
  }

  @Test fun pendingAnimationFrameSettlesOnceWhenTheViewOrModuleGoesAway() {
    val activity = org.robolectric.Robolectric.buildActivity(android.app.Activity::class.java).setup().visible()
    try {
      for (stop in listOf("detach", "invalidate", "ready")) {
        val lifetime = kotlinx.coroutines.Job()
        lateinit var visual: WebView.VisualStateCallback
        val view = object : WebView(activity.get()) {
          override fun postVisualStateCallback(requestId: Long, callback: VisualStateCallback) {
            visual = callback
          }
        }
        activity.get().setContentView(view)
        val outcomes = mutableListOf<Boolean>()
        awaitSvgFrame(view, 17, lifetime, observePromise { method, args ->
          if (method == "resolve") outcomes.add(args[0] as Boolean)
        })
        when (stop) {
          "detach" -> activity.get().setContentView(android.view.View(activity.get()))
          "invalidate" -> lifetime.cancel()
          else -> visual.onComplete(17)
        }
        shadowOf(Looper.getMainLooper()).idle()
        assertEquals(stop, listOf(stop == "ready"), outcomes)
        visual.onComplete(17)
        shadowOf(Looper.getMainLooper()).idleFor(2, TimeUnit.SECONDS)
        assertEquals(1, outcomes.size)
      }
    } finally {
      activity.pause().stop().destroy()
    }
  }

  @Test fun preparationMemoryFailureRejectsThisRequestAndRunsTheNextOne() {
    val ordinary = context
    val failure = object : ContextWrapper(ordinary) {
      override fun getApplicationContext(): Context = this
      override fun getResources(): Resources = throw OutOfMemoryError("synthetic SVG metadata allocation failure")
    }
    val first = submit(failure)
    val next = submit(ordinary)
    assertEquals("svg_render_oom", waitFor(first))
    assertEquals("svg_render_failed", waitFor(next))
  }

  private fun assertQueuedPosterGetsNewRenderer(loseAfterBlank: Boolean) {
    val events = mutableListOf<String>()
    var created = 0
    val renderer = SvgPosterRenderer(Executor { it.run() }, { app ->
      val ordinal = ++created
      object : WebView(app) {
        override fun getUrl() = "about:blank"
        override fun loadDataWithBaseURL(base: String?, html: String, mime: String?, encoding: String?, history: String?) {
          events.add("load $ordinal")
          throw IllegalStateException("Reached the page loader")
        }
        override fun loadUrl(url: String) {
          events.add(url)
          if (loseAfterBlank) {
            val client = webViewClient
            client.onPageFinished(this, url)
            events.add("finished")
            client.onRenderProcessGone(this, RendererLoss())
            events.add("gone")
          }
        }
      }
    })
    val results = List(2) {
      CompletableFuture<String?>().also { renderer.enqueue(context, encodedSvg, null, 10_000L, outcome(it)) }
    }
    val main = shadowOf(Looper.getMainLooper())
    main.idle()
    if (loseAfterBlank) {
      assertEquals(listOf("load 1", "about:blank", "finished", "gone", "load 2"), events)
    } else {
      assertEquals(listOf("load 1", "about:blank"), events)
      main.idleFor(Duration.ofSeconds(3))
      assertEquals(listOf("load 1", "about:blank", "load 2"), events)
    }
    assertEquals(2, renderer.webViewCreationCount())
    results.forEach { assertEquals("svg_render_failed", it.get(1, TimeUnit.SECONDS)) }
  }

  @Test fun missingBlankNavigationDiscardsTheOldRendererBeforeTheNextRequestDeadline() {
    assertQueuedPosterGetsNewRenderer(loseAfterBlank = false)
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
    fun promise(label: String) = observePromise { method, args ->
      when (method) {
        "reject" -> events.add("$label rejected " + args.firstOrNull())
        "resolve" -> {
          val uri = (args.firstOrNull() as ReadableMap).getString("uri")
          assertTrue(checkNotNull(uri).startsWith("data:image/png;base64,"))
          events.add("$label resolved")
        }
      }
    }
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
    val result = submit(context)
    assertEquals("svg_renderer_gone", waitFor(result))
    assertEquals(before + 1, svgPosterWebViewDestructionCount())
  }

  @Test fun oldRendererExitingAfterBlankDoesNotCancelTheNextPreparation() {
    assertQueuedPosterGetsNewRenderer(loseAfterBlank = true)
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
    val promise = observePromise { method, args ->
      events.add(if (method == "reject") args.firstOrNull() as? String else method)
    }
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
    val events = mutableListOf<String>()
    var loads = 0
    PosterWebView.finishPage = true
    PosterWebView.onLoad = { events.add("load ${++loads}") }
    try {
      val first = submit(context)
      val second = submit(context)
      first.thenAccept { events.add("first $it") }
      second.thenAccept { events.add("second $it") }
      waitFor(first)
      waitFor(second)
      assertEquals(listOf("load 1", "first svg_render_oom", "load 2", "second svg_render_oom"), events)
    } finally {
      PosterWebView.onLoad = null
      PosterWebView.finishPage = false
    }
  }

  @Implements(WebView::class)
  class PosterWebView : ShadowWebView() {
    @RealObject private lateinit var view: WebView

    companion object {
      var permissions: Map<String, Boolean>? = null
      var finishPage = false
      var onLoad: (() -> Unit)? = null
    }

    @Implementation
    override fun loadDataWithBaseURL(base: String?, html: String?, mime: String?, encoding: String?, history: String?) {
      onLoad?.invoke()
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

  private fun withSvgClient(client: OkHttpClient, exercise: (SvgRendererModule) -> Unit) {
    val module = SvgRendererModule(BridgeReactContext(context), calls = client)
    try {
      exercise(module)
    } finally {
      module.invalidate()
      client.dispatcher.executorService.shutdownNow()
      client.connectionPool.evictAll()
    }
  }

  private fun withUnansweredRequest(exercise: (MockWebServer, OkHttpClient, SvgRendererModule) -> Unit) {
    MockWebServer().use { server ->
      server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE))
      val client = OkHttpClient()
      withSvgClient(client) { module -> exercise(server, client, module) }
    }
  }

  @Test
  fun anUnansweredSvgCallReportsItsOwnDeadline() {
    withUnansweredRequest { server, _, module ->
      val result = CompletableFuture<String?>()
      module.fetchSvgDocument(server.url("/slow").toString(), JavaOnlyMap(), 200.0, "slow", outcome(result))
      assertEquals("svg_fetch_timeout", waitFor(result))
    }
  }

  @Test
  fun theSvgDeadlineStillAppliesAfterResponseHeadersArrive() {
    MockWebServer().use { server ->
      server.enqueue(MockResponse().setHeader("Content-Type", "image/svg+xml")
        .setBody("<svg/>").setBodyDelay(2, TimeUnit.SECONDS))
      val headers = CountDownLatch(1)
      val client = OkHttpClient.Builder().addInterceptor { chain ->
        chain.proceed(chain.request()).also { headers.countDown() }
      }.build()
      withSvgClient(client) { module ->
        val result = CompletableFuture<String?>()
        module.fetchSvgDocument(server.url("/body").toString(), JavaOnlyMap(), 500.0, "body", outcome(result))
        assertTrue(headers.await(2, TimeUnit.SECONDS))
        assertEquals("svg_fetch_timeout", waitFor(result))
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
    withSvgClient(client) { module ->
      fun fetch(id: String): String? {
        val result = CompletableFuture<String?>()
        val headers = JavaOnlyMap().apply { putString(FORUM_MEDIA_SOURCE_HEADER, "linuxdo") }
        module.fetchSvgDocument("https://example.invalid/secure-uploads/image.svg", headers, 10_000.0, id, outcome(result))
        return waitFor(result)
      }
      store.setMediaRecheck("account", true)
      assertEquals("svg_fetch_failed", fetch("paused"))
      store.setMediaRecheck("account", false)
      assertEquals("svg_fetch_timeout", fetch("read-timeout"))
    }
  }

  @Test @Config(shadows = [PosterArguments::class])
  fun onlySuccessfulBoundedAvatarProbesReportTheDeclaredBitmapTypeAndCachePolicy() {
    MockWebServer().use { server ->
      withSvgClient(OkHttpClient()) { module ->
        fun fetch(
          avatar: Boolean, code: Int = 200, cache: String = "public", body: String = "<svg/>",
          type: String = "image/png; variant=avatar"
        ): ReadableMap? {
          server.enqueue(MockResponse().setResponseCode(code).setHeader("Content-Type", type)
            .setHeader("Cache-Control", cache).setBody(body))
          val url = server.url("/avatar").toString()
          val result = CompletableFuture<ReadableMap?>()
          val promise = observePromise { method, args ->
            when (method) {
              "resolve" -> result.complete(args.firstOrNull() as ReadableMap?)
              "reject" -> result.completeExceptionally(AssertionError(args.firstOrNull()))
            }
          }
          if (avatar) module.fetchAvatarSvgDocument(url, JavaOnlyMap(), 10_000.0, "avatar", promise)
          else module.fetchSvgDocument(url, JavaOnlyMap(), 10_000.0, "document", promise)
          return waitFor(result)
        }
        for (noStore in listOf(false, true)) {
          val result = requireNotNull(fetch(true, cache = if (noStore) "private, no-store" else "public"))
          assertEquals("image/png", result.getString("contentType"))
          assertEquals(noStore, result.getBoolean("noStore"))
          assertTrue(!result.hasKey("base64"))
        }
        assertEquals(null, fetch(false))
        val binary = requireNotNull(fetch(true, type = "Application/Octet-Stream; charset=utf-8"))
        assertEquals("<svg/>", String(Base64.getDecoder().decode(binary.getString("base64"))))
        val html = requireNotNull(fetch(true, type = "text/html"))
        assertEquals("text/html", html.getString("contentType"))
        assertTrue(!html.hasKey("base64"))
        assertEquals(null, fetch(true, code = 503))
        assertEquals(null, fetch(true, body = "x".repeat(64 * 1024 + 1)))
      }
    }
  }

  @Test @Config(shadows = [PosterArguments::class])
  fun cancellingAnUnansweredDocumentReleasesTheOnlyNetworkSlotForANewRead() {
    withUnansweredRequest { server, client, module ->
      server.enqueue(MockResponse().setHeader("Content-Type", "image/svg+xml").setBody("<svg/>"))
      client.dispatcher.maxRequestsPerHost = 1
      val results = mutableListOf<String>()
      fun promise(id: String) = observePromise { method, args ->
        when (method) {
          "reject" -> results.add("$id " + args.firstOrNull())
          "resolve" -> results.add("$id " + (args.firstOrNull() as ReadableMap).getString("base64"))
        }
      }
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
    val module = SvgRendererModule(BridgeReactContext(context), renderer = renderer)
    val results = mutableListOf<String>()
    fun load(id: String) {
      val promise = observePromise { method, args ->
        if (method == "reject") results.add("$id " + args.firstOrNull())
      }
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
    val module = SvgRendererModule(BridgeReactContext(context))
    val results = mutableListOf<String>()
    val promise = observePromise { method, args ->
      when (method) {
        "reject" -> results.add(args.firstOrNull() as String)
        "resolve" -> results.add("resolved")
      }
    }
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
    val module = SvgRendererModule(BridgeReactContext(context))
    module.renderPoster(encodedSvg, null, 10_000.0, "sandbox", outcome(result))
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
