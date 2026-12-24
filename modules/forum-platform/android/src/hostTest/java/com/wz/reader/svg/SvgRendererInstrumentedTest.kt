package com.wz.reader

import android.content.ContextWrapper
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.drawable.BitmapDrawable
import android.net.Uri
import android.util.Base64
import android.view.View
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebView
import android.webkit.WebViewClient
import com.bumptech.glide.Glide
import com.caverock.androidsvg.SVG
import com.facebook.react.bridge.BridgeReactContext
import com.facebook.react.bridge.JavaOnlyMap
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.PromiseImpl
import com.facebook.react.bridge.ReadableMap
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.io.Closeable
import java.net.ServerSocket
import java.net.SocketTimeoutException
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class SvgRendererInstrumentedTest {
  private val instrumentation
    get() = InstrumentationRegistry.getInstrumentation()

  private fun fixture(): String =
    instrumentation.context.assets.open("complex-svg-document.svg")
      .bufferedReader()
      .use { it.readText() }

  private class PendingPoster {
    val settled = CountDownLatch(1)
    val settlements = AtomicInteger(0)
    var result: ReadableMap? = null
    var failure: AssertionError? = null
    var code: String? = null

    private val bridge = PromiseImpl(
      { arguments ->
        val value = arguments.firstOrNull()
        if (value != null && value !is ReadableMap) failure = AssertionError("Unexpected SVG bridge result")
        result = value as? ReadableMap
        settled.countDown()
      },
      { arguments ->
        failure = AssertionError("SVG poster rejected: " + arguments.joinToString())
        code = (arguments.firstOrNull() as? ReadableMap)?.getString("code")
        settled.countDown()
      }
    )
    // PromiseImpl silently ignores a second settlement. Count at the caller boundary instead.
    val promise = object : Promise by bridge {
      override fun resolve(value: Any?) {
        settlements.incrementAndGet()
        bridge.resolve(value)
      }
      override fun reject(code: String?, message: String?) {
        settlements.incrementAndGet()
        bridge.reject(code, message)
      }
      override fun reject(code: String?, message: String?, throwable: Throwable?) {
        settlements.incrementAndGet()
        bridge.reject(code, message, throwable)
      }
    }
  }

  private fun enqueuePoster(svg: String, cacheKey: String?, timeoutMs: Long = 30_000L): PendingPoster {
    val pending = PendingPoster()
    enqueueSvgPosterForTest(
      instrumentation.targetContext,
      Base64.encodeToString(svg.toByteArray(Charsets.UTF_8), Base64.NO_WRAP),
      cacheKey,
      pending.promise,
      timeoutMs
    )
    return pending
  }

  private fun awaitPoster(pending: PendingPoster): ReadableMap {
    assertTrue("SVG poster did not settle", pending.settled.await(35, TimeUnit.SECONDS))
    pending.failure?.let { throw it }
    return checkNotNull(pending.result)
  }

  private fun hasRetainedRenderer(): Boolean {
    var retained = true
    instrumentation.runOnMainSync {
      retained = hasRetainedSvgPosterWebView()
    }
    return retained
  }

  private fun draw(view: WebView, width: Int, height: Int): Bitmap {
    val bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
    instrumentation.runOnMainSync { view.draw(Canvas(bitmap)) }
    return bitmap
  }

  private class RendererLoss : RenderProcessGoneDetail() {
    override fun didCrash() = true
    override fun rendererPriorityAtExit() = WebView.RENDERER_PRIORITY_BOUND
  }

  private class Visual(
    val view: WebView,
    val client: WebViewClient,
    val replay: () -> Unit
  ) {
    fun rendererGone() = client.onRenderProcessGone(view, RendererLoss())
  }

  /** Inject only callback ordering and an encoder stall. Chromium still loads, draws and encodes real pixels. */
  private inner class PosterProbe(
    holdEncoder: Boolean = false,
    loseDuringClear: Boolean = false
  ) : Closeable {
    private val root = instrumentation.targetContext.cacheDir.resolve("poster-race-" + System.nanoTime())
      .apply { check(mkdir()) }
    private val context = object : ContextWrapper(instrumentation.targetContext) {
      override fun getCacheDir() = root
    }
    private val svg = Base64.encodeToString(fixture().toByteArray(), Base64.NO_WRAP)
    private val worker = Executors.newSingleThreadExecutor()
    private val requests = mutableListOf<PendingPoster>()
    private val visuals = LinkedBlockingQueue<Visual>()
    val bitmaps = CopyOnWriteArrayList<Bitmap>()
    val encoded = CountDownLatch(1)
    val resume = CountDownLatch(if (holdEncoder) 1 else 0)
    val clears = AtomicInteger(0)
    val grantedPrivileges = mutableSetOf<String>()
    val renderer = SvgPosterRenderer(worker, { app ->
      object : WebView(app) {
        override fun addJavascriptInterface(obj: Any, name: String) {
          grantedPrivileges.add("JavaScript interface")
          super.addJavascriptInterface(obj, name)
        }

        @Suppress("DEPRECATION")
        override fun postVisualStateCallback(requestId: Long, callback: VisualStateCallback) {
          // Robolectric 4.16 gives file origins broader defaults than the target Android WebView.
          with(settings) {
            if (allowFileAccessFromFileURLs) grantedPrivileges.add("file access from file URLs")
            if (allowUniversalAccessFromFileURLs) grantedPrivileges.add("universal access from file URLs")
            if (databaseEnabled) grantedPrivileges.add("database")
            if (domStorageEnabled) grantedPrivileges.add("DOM storage")
          }
          val view = this
          val client = webViewClient
          super.postVisualStateCallback(requestId, object : VisualStateCallback() {
            override fun onComplete(id: Long) {
              val visual = Visual(view, client) { callback.onComplete(id) }
              visual.replay()
              visual.replay()
              visuals.add(visual)
            }
          })
        }
        override fun loadUrl(url: String) {
          if (url == "about:blank") {
            clears.incrementAndGet()
            if (loseDuringClear) {
              val client = webViewClient
              client.onRenderProcessGone(this, RendererLoss())
              client.onPageFinished(this, url)
              return
            }
          }
          super.loadUrl(url)
        }
      }
    }) { bitmap, output ->
      encodeSvgPosterPng(bitmap, output)
      bitmaps.add(bitmap)
      encoded.countDown()
      check(resume.await(20, TimeUnit.SECONDS))
    }

    fun submit(key: String?, timeoutMs: Long = 30_000L) = PendingPoster().also {
      requests.add(it)
      renderer.enqueue(context, svg, key, timeoutMs, it.promise)
    }

    fun visual(): Visual = checkNotNull(visuals.poll(12, TimeUnit.SECONDS)) {
      "Expected another Chromium render, rejections=" + requests.map { it.code }
    }

    fun assertDrained(expectedViews: Int) {
      worker.submit {}.get(5, TimeUnit.SECONDS)
      var retained = true
      instrumentation.runOnMainSync { retained = renderer.hasRetainedWebView() }
      assertFalse(retained)
      assertEquals(expectedViews, renderer.webViewCreationCount())
      assertEquals(expectedViews, renderer.webViewDestructionCount())
      assertTrue("A stale callback settled a promise twice", requests.all { it.settlements.get() == 1 })
      assertEquals(2, bitmaps.size)
      assertTrue("An encoder retained its bitmap", bitmaps.all { it.isRecycled })
      assertTrue(visuals.isEmpty())
    }

    override fun close() {
      resume.countDown()
      val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(35)
      requests.forEach { it.settled.await((deadline - System.nanoTime()).coerceAtLeast(0), TimeUnit.NANOSECONDS) }
      worker.shutdown()
      check(worker.awaitTermination(5, TimeUnit.SECONDS))
      val cache = root.resolve("svg-posters")
      cache.listFiles().orEmpty().forEach { check(it.delete()) }
      check(!cache.exists() || cache.delete())
      check(root.delete())
    }
  }

  @Test
  fun anonymousGlideSvgLoadProducesTargetPixelsWithoutViewOptions() {
    val svg = """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 300">
      <path d="M0 0H300V300H0Z" fill="red"/>
    </svg>""".toByteArray()
    val requests = Glide.with(instrumentation.targetContext)
    // Neither a file extension nor the Expo view's props participate in this load.
    val target = requests.asDrawable().load(svg).submit(120, 120)
    try {
      val drawable = target.get(10, TimeUnit.SECONDS)
      assertTrue("Glide handed vector commands to the view", drawable is BitmapDrawable)
      val bitmap = (drawable as BitmapDrawable).bitmap
      assertEquals(120, bitmap.width)
      assertEquals(60, bitmap.height)
      assertEquals(Color.RED, bitmap.getPixel(30, 30))
      assertEquals(Color.TRANSPARENT, bitmap.getPixel(90, 30))
    } finally {
      requests.clear(target)
    }
  }

  @Test
  fun chromiumPostersDoNotGrantScriptBridgesStorageOrFileOriginPrivileges() {
    PosterProbe().use { probe ->
      val pending = probe.submit(null)
      probe.visual()
      awaitPoster(pending)
      assertEquals(emptySet<String>(), probe.grantedPrivileges)
    }
  }

  @Test
  fun duplicateVisualAndRendererLossDuringBlankCannotSettleTheNextPoster() {
    PosterProbe(loseDuringClear = true).use { probe ->
      val first = probe.submit(null)
      val next = probe.submit(null)
      val old = probe.visual()
      awaitPoster(first)
      assertEquals(1, probe.clears.get())
      val fresh = probe.visual()
      assertNotSame(old.view, fresh.view)
      instrumentation.runOnMainSync {
        old.replay()
        old.rendererGone()
        old.client.onPageFinished(old.view, "about:blank")
      }
      assertTrue(checkNotNull(awaitPoster(next).getString("uri")).startsWith("data:image/png;base64,"))
      probe.assertDrained(expectedViews = 2)
    }
  }

  @Test
  fun totalTimeoutWhileEncodingCannotSupplyALateCacheHitAfterBlankNavigation() {
    interruptEncoder("svg_render_timeout")
  }

  @Test
  fun rendererGoneDuringEncodingCannotPublishOrDestroyTheRetry() {
    interruptEncoder("svg_renderer_gone")
  }

  private fun interruptEncoder(expectedCode: String) {
    PosterProbe(holdEncoder = true).use { probe ->
      val lost = expectedCode == "svg_renderer_gone"
      val first = probe.submit("same-key", if (lost) 30_000L else 9_000L)
      val retry = probe.submit("same-key")
      val old = probe.visual()
      assertTrue("No real PNG was encoded", probe.encoded.await(8, TimeUnit.SECONDS))
      if (lost) instrumentation.runOnMainSync { old.rendererGone() }
      assertTrue("Cancellation waited behind the encoder", first.settled.await(12, TimeUnit.SECONDS))
      assertEquals(expectedCode, first.code)
      assertFalse("A canceled request recycled a worker-owned bitmap", probe.bitmaps.single().isRecycled)
      assertEquals(if (lost) 0 else 1, probe.clears.get())
      probe.resume.countDown()

      // A late cache publication would let this same-key retry skip Chromium entirely.
      val fresh = probe.visual()
      if (lost) assertNotSame(old.view, fresh.view) else assertSame(old.view, fresh.view)
      instrumentation.runOnMainSync {
        old.replay()
        if (lost) old.rendererGone()
      }
      val result = awaitPoster(retry)
      val uri = checkNotNull(result.getString("uri"))
      assertEquals(uri, awaitPoster(probe.submit("same-key")).getString("uri"))
      val bitmap = checkNotNull(BitmapFactory.decodeFile(checkNotNull(Uri.parse(uri).path)))
      try {
        assertEquals(result.getInt("width"), bitmap.width)
        assertEquals(result.getInt("height"), bitmap.height)
      } finally {
        bitmap.recycle()
      }
      probe.assertDrained(expectedViews = if (lost) 2 else 1)
    }
  }

  @Test
  fun svgBridgeEnforcesDocumentAndAvatarLimitsOnChunkedImageProbes() {
    val context = BridgeReactContext(instrumentation.targetContext)
    val module = SvgRendererPackage().getModule("SvgRendererModule", context) as SvgRendererModule
    val session = "session-svg-" + java.lang.Long.toUnsignedString(System.nanoTime(), 36)
    try {
      MockWebServer().use { server ->
        for ((avatar, limit) in listOf(false to 1024 * 1024, true to 64 * 1024)) {
          for (size in listOf(limit, limit + 1)) {
            val body = "<svg xmlns='http://www.w3.org/2000/svg'/>".padEnd(size)
            // No Content-Length. The excess byte arrives in a separate HTTP chunk.
            server.enqueue(MockResponse().setHeader("Content-Type", "image/svg+xml")
              .setHeader("Cache-Control", "no-store").setChunkedBody(body, 8192))
            val url = server.url("/$size.svg").toString()
            val trace = "trace-$size"
            val headers = JavaOnlyMap.of("X-WZ-Image-Trace", trace, "X-WZ-Image-Session", session)
            val pending = PendingPoster()
            if (avatar) module.fetchAvatarSvgDocument(url, headers, 10_000.0, "avatar", pending.promise)
            else module.fetchSvgDocument(url, headers, 10_000.0, "document", pending.promise)
            assertTrue("SVG probe did not finish for $size bytes", pending.settled.await(12, TimeUnit.SECONDS))
            pending.failure?.let { throw it }
            if (size == limit) {
              val result = checkNotNull(pending.result)
              assertTrue(result.getBoolean("noStore"))
              val encoded = checkNotNull(result.getString("base64"))
              assertArrayEquals(body.toByteArray(), Base64.decode(encoded, Base64.DEFAULT))
            } else {
              assertTrue("SVG probe accepted $size bytes, limit $limit", pending.result == null)
            }
            val received = checkNotNull(server.takeRequest(2, TimeUnit.SECONDS))
            assertNull(received.getHeader("X-WZ-Image-Trace"))
            assertNull(received.getHeader("X-WZ-Image-Session"))
            val response = NetworkProxyRuntime.readNetworkDiagnosticEvents().single {
              it.fields["imageSessionId"] == session && it.fields["imageTraceId"] == trace &&
                it.fields["phase"] == "response-headers"
            }
            assertEquals("svg-probe", response.fields["imageConsumer"])
          }
        }
      }
    } finally {
      module.invalidate()
    }
  }

  @Test
  fun noStorePosterReturnsAPngWithoutCreatingACachedFile() {
    val cache = instrumentation.targetContext.cacheDir.resolve("svg-posters")
    val before = cache.list().orEmpty().toSet()
    val result = awaitPoster(enqueuePoster(fixture(), null))
    val uri = checkNotNull(result.getString("uri"))
    val prefix = "data:image/png;base64,"
    assertTrue(uri.startsWith(prefix))
    val png = Base64.decode(uri.substring(prefix.length), Base64.DEFAULT)
    val decoded = BitmapFactory.decodeByteArray(png, 0, png.size)
    try {
      assertEquals(result.getInt("width"), decoded.width)
    } finally {
      decoded.recycle()
    }
    assertEquals(before, cache.list().orEmpty().toSet())
  }

  @Test
  fun posterDrawFailureRecyclesTheAllocatedBitmapBeforeRethrowing() {
    val failures = listOf<Throwable>(
      IllegalStateException("controlled poster draw failure"),
      OutOfMemoryError("controlled poster draw allocation failure")
    )
    failures.forEach { failure ->
      var bitmap: Bitmap? = null
      try {
        val thrown = runCatching {
          drawSvgPosterBitmap(PosterDimensions(2, 2)) {
            bitmap = it
            throw failure
          }
        }.exceptionOrNull()
        assertSame("poster drawing replaced the original failure", failure, thrown)
        assertTrue("poster drawing leaked its allocated bitmap on failure", bitmap?.isRecycled == true)
      } finally {
        bitmap?.takeUnless { it.isRecycled }?.recycle()
      }
    }
  }

  @Test
  fun successfulPosterDrawTransfersTheLiveBitmapToEncoding() {
    var bitmap: Bitmap? = null
    try {
      val captured = drawSvgPosterBitmap(PosterDimensions(2, 2)) {
        bitmap = it
        assertEquals(Color.TRANSPARENT, it.getPixel(1, 1))
        Canvas(it).drawColor(Color.BLUE)
      }
      assertSame("poster drawing copied or replaced the allocated bitmap", bitmap, captured)
      assertFalse("poster drawing recycled a bitmap before encoding could own it", captured.isRecycled)
      assertEquals(Color.BLUE, captured.getPixel(0, 0))
    } finally {
      bitmap?.takeUnless { it.isRecycled }?.recycle()
    }
  }

  @Test
  fun rendererAdmissionRejectsThe33rdRequestBeforeMainDispatchAndRecovers() {
    val pending = mutableListOf<PendingPoster>()
    val nonce = System.nanoTime().toString()
    val creationsBefore = svgPosterWebViewCreationCount()
    val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(35)
    var heldBeforeDispatch = 0
    var overflowCodeBeforeDispatch: String? = null
    try {
      instrumentation.runOnMainSync {
        repeat(32) { index -> pending += enqueuePoster("<not-svg/>", "admission-$nonce-$index") }
        heldBeforeDispatch = pending.count { it.settled.count == 1L }
        val overflow = enqueuePoster("<not-svg/>", "admission-$nonce-overflow").also { pending += it }
        if (overflow.settled.count == 0L) overflowCodeBeforeDispatch = overflow.code
      }
      assertEquals(32, heldBeforeDispatch)
      assertEquals("svg_queue_full", overflowCodeBeforeDispatch)
      pending.forEach {
        assertTrue("admitted SVG did not settle", it.settled.await(
          (deadline - System.nanoTime()).coerceAtLeast(0L), TimeUnit.NANOSECONDS))
      }
      assertTrue(pending.take(32).all { it.code == "svg_invalid_input" })
      val retry = enqueuePoster("<not-svg/>", "admission-$nonce-retry").also { pending += it }
      assertTrue("released admission was not reusable", retry.settled.await(
        (deadline - System.nanoTime()).coerceAtLeast(0L), TimeUnit.NANOSECONDS))
      assertEquals("svg_invalid_input", retry.code)
    } finally {
      var drained = true
      pending.forEach {
        drained = it.settled.await((deadline - System.nanoTime()).coerceAtLeast(0L), TimeUnit.NANOSECONDS) && drained
      }
      instrumentation.waitForIdleSync()
      assertTrue("SVG admission cleanup did not drain every submission", drained)
      assertFalse("invalid SVG admission retained the renderer", hasRetainedRenderer())
      assertEquals("invalid SVG admission created a WebView", creationsBefore, svgPosterWebViewCreationCount())
    }
  }

  @Test
  fun expiredMainDispatchReturnsEveryReservationWithoutStartingPreparationOrRenderer() {
    val pending = mutableListOf<PendingPoster>()
    val nonce = System.nanoTime().toString()
    val creationsBefore = svgPosterWebViewCreationCount()
    val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(35)
    try {
      instrumentation.runOnMainSync {
        // These are real pre-main-dispatch reservations. No request can enter the queue yet.
        repeat(32) { index ->
          pending += enqueuePoster("<not-svg/>", "dispatch-deadline-$nonce-$index", timeoutMs = 1L)
        }
        assertTrue("reserved requests settled before main dispatch", pending.all { it.settled.count == 1L })
        Thread.sleep(20L)
      }
      pending.forEach { item ->
        assertTrue("expired reservation did not settle", item.settled.await(
          (deadline - System.nanoTime()).coerceAtLeast(0L), TimeUnit.NANOSECONDS))
        assertEquals("svg_render_timeout", item.code)
      }
      instrumentation.waitForIdleSync()
      assertTrue("expired request settled more than once", pending.all { it.settlements.get() == 1 })
      // Invalid input proves this retry reached preparation, rather than leaking all 32 permits.
      val retry = enqueuePoster("<not-svg/>", "dispatch-deadline-$nonce-retry").also { pending += it }
      assertTrue("reservation was not reusable", retry.settled.await(
        (deadline - System.nanoTime()).coerceAtLeast(0L), TimeUnit.NANOSECONDS))
      assertEquals("svg_invalid_input", retry.code)
    } finally {
      var drained = true
      pending.forEach { item ->
        drained = item.settled.await((deadline - System.nanoTime()).coerceAtLeast(0L), TimeUnit.NANOSECONDS) && drained
      }
      instrumentation.waitForIdleSync()
      assertTrue("SVG deadline proof left a pending request", drained)
      assertFalse("expired reservations retained the renderer", hasRetainedRenderer())
      assertEquals("expired reservations created a WebView", creationsBefore, svgPosterWebViewCreationCount())
      assertTrue("terminal reservation callback repeated", pending.all { it.settlements.get() == 1 })
    }
  }

  @Test
  fun currentAndroidSvgFailsButChromiumPosterIsNonEmptyAndReleasesAfterQueuedWork() {
    val svg = fixture()
    val legacyBitmap = Bitmap.createBitmap(320, 180, Bitmap.Config.ARGB_8888)
    var legacyFailure: Throwable? = null
    try {
      SVG.getFromString(svg).renderToCanvas(Canvas(legacyBitmap))
    } catch (error: Throwable) {
      legacyFailure = error
    } finally {
      legacyBitmap.recycle()
    }
    assertTrue("fixture must preserve the AndroidSVG 1.4 failure", legacyFailure is NullPointerException)

    val creationsBefore = svgPosterWebViewCreationCount()
    val destructionsBefore = svgPosterWebViewDestructionCount()
    val nonce = System.nanoTime().toString()
    // Two pending requests prove reuse and queue draining; queue capacity has its own oracle.
    val pending = (0 until 2).map { index ->
      enqueuePoster(svg, "instrumented-" + nonce + "-" + index)
    }
    try {
      val posters = pending.map(::awaitPoster)
      assertEquals(
        "poster queue must reuse one WebView while work remains",
        1,
        svgPosterWebViewCreationCount() - creationsBefore
      )
      assertEquals(
        "idle poster renderer must destroy its WebView",
        1,
        svgPosterWebViewDestructionCount() - destructionsBefore
      )
      assertFalse("idle poster renderer must not retain its WebView", hasRetainedRenderer())
      val creationsAfterBatch = svgPosterWebViewCreationCount()
      val destructionsAfterBatch = svgPosterWebViewDestructionCount()
      awaitPoster(enqueuePoster(svg, "instrumented-" + nonce + "-0"))
      assertEquals("poster cache hit must not create a WebView", creationsAfterBatch, svgPosterWebViewCreationCount())
      assertEquals("poster cache hit must not destroy a WebView", destructionsAfterBatch, svgPosterWebViewDestructionCount())
      assertFalse("poster cache hit must not retain a WebView", hasRetainedRenderer())
      posters.forEach { poster ->
        val bitmap = checkNotNull(BitmapFactory.decodeFile(checkNotNull(Uri.parse(poster.getString("uri")).path)))
        try {
          assertEquals(poster.getInt("width"), bitmap.width)
          assertEquals(poster.getInt("height"), bitmap.height)
          val row = IntArray(bitmap.width)
          assertTrue("Chromium poster must contain visible pixels", (0 until bitmap.height).any { y ->
            bitmap.getPixels(row, 0, row.size, 0, y, row.size, 1)
            row.any { Color.alpha(it) != 0 }
          })
        } finally {
          bitmap.recycle()
        }
      }
    } finally {
      pending.mapNotNull { it.result?.getString("uri") }.distinct().forEach { uri ->
        val file = java.io.File(checkNotNull(Uri.parse(uri).path)).canonicalFile
        check(file.toPath().startsWith(instrumentation.targetContext.cacheDir.canonicalFile.toPath()))
        assertTrue("owned poster cleanup failed", !file.exists() || file.delete())
      }
    }
  }

  @Test
  fun dynamicSvgAdvancesFramesWithoutExternalNetwork() {
    ServerSocket(0).use { server ->
      server.soTimeout = 500
      val externalUrl = "http://127.0.0.1:" + server.localPort + "/blocked.png"
      val svg = fixture().replace(
        "</svg>",
        "<image href=\"" + externalUrl + "\" width=\"1\" height=\"1\" />" +
          "<script>fetch('" + externalUrl + "')</script></svg>"
      )
      val html = buildSvgPosterHtml(
        Base64.encodeToString(svg.toByteArray(Charsets.UTF_8), Base64.NO_WRAP),
        320,
        180
      )
      val ready = CountDownLatch(1)
      lateinit var view: WebView
      instrumentation.runOnMainSync {
        view = WebView(instrumentation.targetContext).apply {
          settings.javaScriptEnabled = false
          settings.allowFileAccess = false
          settings.allowContentAccess = false
          settings.blockNetworkLoads = true
          settings.blockNetworkImage = true
          webViewClient = object : WebViewClient() {
            override fun onPageFinished(view: WebView, url: String) {
              view.postVisualStateCallback(1L, object : WebView.VisualStateCallback() {
                override fun onComplete(requestId: Long) {
                  ready.countDown()
                }
              })
            }
          }
          val widthSpec = View.MeasureSpec.makeMeasureSpec(320, View.MeasureSpec.EXACTLY)
          val heightSpec = View.MeasureSpec.makeMeasureSpec(180, View.MeasureSpec.EXACTLY)
          measure(widthSpec, heightSpec)
          layout(0, 0, 320, 180)
          loadDataWithBaseURL("https://svg-renderer.invalid/test/", html, "text/html", "UTF-8", null)
        }
      }
      assertTrue("dynamic SVG did not reach a visual state", ready.await(10, TimeUnit.SECONDS))
      Thread.sleep(180)
      val first = draw(view, 320, 180)
      Thread.sleep(300)
      val second = draw(view, 320, 180)
      try {
        val firstPixels = IntArray(320 * 180)
        val secondPixels = IntArray(320 * 180)
        first.getPixels(firstPixels, 0, 320, 0, 0, 320, 180)
        second.getPixels(secondPixels, 0, 320, 0, 0, 320, 180)
        assertTrue("SMIL animation must change pixels", firstPixels.indices.any { firstPixels[it] != secondPixels[it] })
      } finally {
        first.recycle()
        second.recycle()
        instrumentation.runOnMainSync { view.destroy() }
      }
      try {
        server.accept().close()
        fail("untrusted SVG made an external request")
      } catch (_: SocketTimeoutException) {
        Unit
      }
    }
  }
}
