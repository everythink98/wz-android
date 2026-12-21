package expo.modules.video

import android.net.Uri
import android.content.Intent
import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaFormat
import android.media.MediaMuxer
import android.graphics.Color
import android.graphics.Bitmap
import android.graphics.Rect
import android.os.Handler
import android.os.Looper
import android.view.MotionEvent
import android.view.PixelCopy
import android.view.TextureView
import android.widget.FrameLayout
import android.os.SystemClock
import android.util.Log
import androidx.media3.common.C
import androidx.media3.common.ForwardingPlayer
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DataSpec
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.ui.PlayerView
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.core.app.ActivityScenario
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.runner.lifecycle.ActivityLifecycleCallback
import androidx.test.runner.lifecycle.ActivityLifecycleMonitorRegistry
import androidx.test.runner.lifecycle.Stage
import android.app.UiModeManager
import android.content.res.Configuration
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.ModulesProvider
import expo.modules.kotlin.modules.Module
import java.lang.ref.WeakReference
import expo.modules.video.managers.VideoManager
import expo.modules.kotlin.viewevent.ViewEventCallback
import expo.modules.video.player.VideoPlayer
import expo.modules.video.player.VideoPlayerLoadControl
import expo.modules.video.records.ButtonOptions
import expo.modules.video.records.VideoSource
import okhttp3.OkHttpClient
import okhttp3.ResponseBody
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okio.Buffer
import okio.ForwardingSource
import okio.buffer
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.Collections
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicInteger

@androidx.annotation.OptIn(UnstableApi::class)
@RunWith(AndroidJUnit4::class)
class ReaderPlaybackInstrumentedTest {
  private val instrumentation = InstrumentationRegistry.getInstrumentation()
  private val context get() = instrumentation.targetContext
  private lateinit var server: MockWebServer
  private val ranges = Collections.synchronizedList(mutableListOf<String>())
  private var bytes = wav()
  private var mime = "audio/wav"
  @Volatile private var responsePolicyHeader: Pair<String, String>? = null
  @Volatile private var throttledBytesPer100Ms = 0L
  private val networkBytes = AtomicLong()
  private val client = OkHttpClient.Builder().addNetworkInterceptor { chain ->
    val response = chain.proceed(chain.request())
    val body = response.body ?: return@addNetworkInterceptor response
    val counted = object : ForwardingSource(body.source()) {
      override fun read(sink: Buffer, byteCount: Long): Long =
        super.read(sink, byteCount).also { if (it > 0) networkBytes.addAndGet(it) }
    }.buffer()
    response.newBuilder().body(object : ResponseBody() {
      override fun contentType() = body.contentType()
      override fun contentLength() = body.contentLength()
      override fun source() = counted
    }).build()
  }.build()

  @Before fun setup() {
    VideoManager.cache = VideoCache(context)
    VideoManager.cache.setMaxCacheSize(256 * 1024 * 1024L)
    VideoManager.cache.clear()
    server = MockWebServer()
    server.dispatcher = object : Dispatcher() {
      override fun dispatch(request: RecordedRequest): MockResponse {
        val range = request.getHeader("Range")
        ranges.add(range ?: "full")
        val match = range?.let { Regex("bytes=(\\d+)-(\\d*)").matchEntire(it) }
        val start = match?.groupValues?.get(1)?.toInt() ?: 0
        val end = match?.groupValues?.get(2)?.toIntOrNull()?.coerceAtMost(bytes.lastIndex) ?: bytes.lastIndex
        if (start > end) return MockResponse().setResponseCode(416)
        val response = MockResponse().setResponseCode(if (range == null) 200 else 206)
          .setHeader("Content-Type", mime)
          .setHeader("Accept-Ranges", "bytes")
          .setHeader("Content-Range", "bytes $start-$end/${bytes.size}")
          .setBody(Buffer().write(bytes, start, end - start + 1))
        responsePolicyHeader?.let { (name, value) -> response.setHeader(name, value) }
        if (throttledBytesPer100Ms > 0) {
          response.setHeadersDelay(300, TimeUnit.MILLISECONDS)
          response.throttleBody(throttledBytesPer100Ms, 100, TimeUnit.MILLISECONDS)
        }
        return response
      }
    }
    server.start()
    ReadNetworkVideoClientRegistry.register(9L, client)
  }

  @After fun teardown() {
    VideoManager.cache.release()
    ReadNetworkVideoClientRegistry.unregister(9L, client)
    client.dispatcher.executorService.shutdown()
    client.connectionPool.evictAll()
    server.shutdown()
  }

  private fun source(cached: Boolean = true, identity: String = "forum:epoch-1", referer: String = "https://example.invalid/") = VideoSource(
    uri = Uri.parse(server.url("/fixture.wav").toString()),
    useCaching = cached,
    contentType = expo.modules.video.enums.ContentType.PROGRESSIVE,
    headers = mapOf(
      READ_NETWORK_GENERATION_HEADER to "9",
      "X-WZ-Forum-Media-Source" to "nodeseek",
      "X-WZ-Forum-Media-Identity" to identity,
      "Referer" to referer
    )
  )

  private fun read(source: VideoSource, start: Long, length: Long) {
    val factory = if (source.useCaching) buildCacheDataSourceFactory(context, source) else buildBaseDataSourceFactory(context, source)
    val data = factory.createDataSource()
    val output = Buffer()
    try {
      data.open(DataSpec.Builder().setUri(source.uri!!).setPosition(start).setLength(length).build())
      val block = ByteArray(4096)
      while (true) {
        val count = data.read(block, 0, block.size)
        if (count == C.RESULT_END_OF_INPUT) break
        output.write(block, 0, count)
      }
      assertArrayEquals(bytes.copyOfRange(start.toInt(), (start + length).toInt()), output.readByteArray())
    } finally { data.close() }
  }

  @Test fun inlineSurfaceBecomesReadyBeforePrepareAndFollowsItsBinding() {
    val scenario = ActivityScenario.launch<ReaderPlaybackTestActivity>(Intent(context, ReaderPlaybackTestActivity::class.java))
    val ready = CountDownLatch(1)
    val notices = mutableListOf<Boolean>()
    var app: AppContext? = null
    var owner: VideoPlayer? = null
    var inline: VideoView? = null
    try {
      scenario.onActivity { host ->
        val react = FullscreenFixtureReactContext(host)
        val moduleContext = AppContext(
          object : ModulesProvider { override fun getModulesMap(): Map<Class<out Module>, String?> = emptyMap() },
          expo.modules.core.ModuleRegistry(emptyList(), emptyList()), WeakReference(react)
        )
        app = moduleContext
        VideoManager.onModuleCreated(moduleContext)
        val video = VideoPlayer(host, moduleContext, null)
        owner = video
        val view = object : VideoView(react, moduleContext, true) {
          override val onVideoSurfaceReady = ViewEventCallback<Unit> {
            val texture = playerView.videoSurfaceView as TextureView
            val size = video.player.surfaceSize
            notices.add(playerView.player === video.player && texture.isAvailable &&
              size.width > 0 && size.height > 0 && size.width == texture.width && size.height == texture.height)
            ready.countDown()
          }
        }
        inline = view
        view.videoPlayer = video
        assertTrue("Binding alone cannot create an output", notices.isEmpty())
        val root = host.playerView.parent as FrameLayout
        host.playerView.layoutParams = FrameLayout.LayoutParams(320, 180).apply { topMargin = 620 }
        root.addView(view, FrameLayout.LayoutParams(480, 270).apply { topMargin = 300 })
      }
      assertTrue("No output notification before preparing a source", ready.await(4, TimeUnit.SECONDS))
      scenario.onActivity { host ->
        val video = checkNotNull(owner)
        val target = checkNotNull(inline).playerView
        val player = video.player
        assertNull(player.currentMediaItem)
        assertTrue((host.playerView.videoSurfaceView as TextureView).isAvailable)
        val before = notices.size
        // Media3 binds the new texture before clearing the previous view.
        PlayerView.switchTargetView(player, target, host.playerView)
        video.hasBeenDisconnectedFromVideoView()
        assertEquals("The fullscreen surface notified the old inline view", before, notices.size)
        PlayerView.switchTargetView(player, host.playerView, target)
        assertEquals("The inline view has not regained ownership yet", before, notices.size)
        video.changeVideoView(inline)
        assertTrue("Returning to an already bound surface missed readiness", notices.size > before)
        val returned = notices.size
        target.player = null
        assertEquals("A detached output is not ready", returned, notices.size)
        video.changeVideoView(inline)
        assertTrue("Rebinding the same view missed readiness", notices.size > returned)
        assertTrue("A notification referred to the wrong surface", notices.all { it })
      }
    } finally {
      scenario.onActivity { host ->
        host.playerView.player = null
        owner?.changeVideoView(null)
        inline?.let { it.videoPlayer = null; VideoManager.unregisterVideoView(it) }
        owner?.close()
        app?.let { VideoManager.onModuleDestroyed(it) }
      }
      scenario.close()
    }
  }

  @androidx.test.filters.SdkSuppress(minSdkVersion = 31)
  @Test fun applicationThemeChangeKeepsTheSameFullscreenActivityAndItCanExit() {
    val scenario = ActivityScenario.launch<ReaderPlaybackTestActivity>(Intent(context, ReaderPlaybackTestActivity::class.java))
    val manager = context.getSystemService(UiModeManager::class.java)
    val nightMask = Configuration.UI_MODE_NIGHT_MASK
    val oldNight = context.resources.configuration.uiMode and nightMask == Configuration.UI_MODE_NIGHT_YES
    val requestedMode = if (oldNight) UiModeManager.MODE_NIGHT_NO else UiModeManager.MODE_NIGHT_YES
    val expectedMask = if (oldNight) Configuration.UI_MODE_NIGHT_NO else Configuration.UI_MODE_NIGHT_YES
    var app: AppContext? = null
    lateinit var view: VideoView
    fun resumedFullscreen(withNightMask: Int? = null): FullscreenPlayerActivity? {
      var result: FullscreenPlayerActivity? = null
      instrumentation.runOnMainSync {
        result = ActivityLifecycleMonitorRegistry.getInstance().getActivitiesInStage(Stage.RESUMED)
          .filterIsInstance<FullscreenPlayerActivity>()
          .firstOrNull { withNightMask == null || it.resources.configuration.uiMode and nightMask == withNightMask }
      }
      return result
    }
    val lifecycleTimeoutMs = 5_000L
    fun awaitFullscreen(mask: Int? = null): FullscreenPlayerActivity {
      val deadline = SystemClock.elapsedRealtime() + lifecycleTimeoutMs
      while (SystemClock.elapsedRealtime() < deadline) {
        resumedFullscreen(mask)?.let { return it }
        SystemClock.sleep(30)
      }
      throw AssertionError("The real fullscreen Activity did not resume with night mask $mask")
    }
    try {
      scenario.onActivity { host ->
        val react = FullscreenFixtureReactContext(host)
        val moduleContext = AppContext(
          object : ModulesProvider { override fun getModulesMap(): Map<Class<out Module>, String?> = emptyMap() },
          expo.modules.core.ModuleRegistry(emptyList(), emptyList()), WeakReference(react)
        )
        app = moduleContext
        VideoManager.onModuleCreated(moduleContext)
        view = VideoView(react, moduleContext)
        host.setContentView(view)
        view.enterFullscreen()
      }
      val before = awaitFullscreen()
      instrumentation.runOnMainSync { manager.setApplicationNightMode(requestedMode) }
      val after = awaitFullscreen(expectedMask)
      assertSame(before, after)
      // The host can resume before the fullscreen Activity clears the inline flag in onDestroy.
      val monitor = ActivityLifecycleMonitorRegistry.getInstance()
      val destroyed = CountDownLatch(1)
      val callback = ActivityLifecycleCallback { activity, stage ->
        if (activity === after && stage == Stage.DESTROYED) destroyed.countDown()
      }
      try {
        instrumentation.runOnMainSync {
          assertTrue(view.isInFullscreen)
          monitor.addLifecycleCallback(callback)
          after.finish()
        }
        assertTrue("Fullscreen Activity was not destroyed", destroyed.await(lifecycleTimeoutMs, TimeUnit.MILLISECONDS))
        scenario.onActivity { assertFalse(view.isInFullscreen) }
      } finally {
        instrumentation.runOnMainSync { monitor.removeLifecycleCallback(callback) }
      }
    } finally {
      instrumentation.runOnMainSync {
        manager.setApplicationNightMode(if (oldNight) UiModeManager.MODE_NIGHT_YES else UiModeManager.MODE_NIGHT_NO)
        app?.let { VideoManager.onModuleDestroyed(it) }
      }
      scenario.close()
    }
  }

  @Test fun cachedRangesAvoidUpstreamAndTransportRotationPreservesIdentity() {
    val uncached = source(false)
    repeat(2) { read(uncached, 1000, 4000) }
    assertEquals(2, ranges.size) // Negative control matching the previous production source.
    val cached = source()
    read(cached, 0, bytes.size.toLong())
    val loadedRequests = ranges.size
    for (position in listOf(6000L, 1000L, 18000L, 0L)) read(cached, position, 4000)
    cached.headers = cached.headers!! + (READ_NETWORK_GENERATION_HEADER to "10")
    read(cached, 8000, 4000)
    assertEquals(loadedRequests, ranges.size)
    Log.i("ReaderPlaybackProof", "cached-seek upstreamRequests=0 ranges=$ranges")
  }

  @Test fun uncachedRangesAndDifferentRepresentationsReachTheServer() {
    val cached = source()
    read(cached, 0, 4000)
    read(cached, 12000, 4000)
    assertEquals(listOf("bytes=0-3999", "bytes=12000-15999"), ranges.toList())
    read(source(identity = "forum:epoch-2"), 0, 4000)
    read(source(referer = "https://other.invalid/"), 0, 4000)
    assertEquals(4, ranges.size)
    val key = forumVideoCacheKey(cached, cached.uri.toString())
    assertTrue(key.matches(Regex("[0-9a-f]{64}")))
    assertFalse(key.contains("epoch"))
  }

  @Test fun privateResponseDirectivesPreventCachedReadsAndWrites() {
    for ((header, value) in listOf("Vary" to "*", "Cache-Control" to "no-store")) {
      val cached = source().apply { uri = Uri.parse(server.url("/policy-$header.wav").toString()) }
      val key = forumVideoCacheKey(cached, cached.uri.toString())
      responsePolicyHeader = null
      read(cached, 0, 4000)
      assertFalse(VideoManager.cache.instance.getCachedSpans(key).isEmpty())
      responsePolicyHeader = header to value
      val before = ranges.size
      read(cached, 8000, 4000)
      read(cached, 0, 4000)
      assertEquals(before + 2, ranges.size)
      assertTrue(VideoManager.cache.instance.getCachedSpans(key).isEmpty())
    }
  }

  @Test fun variantIndexMatchesPrivateHeadersWithoutStoringTheirValues() {
    val marker = "fixture-private-header-value"
    val plain = source().apply {
      headers = mapOf("Cookie" to marker, "X-Variant" to marker)
    }
    responsePolicyHeader = "Vary" to "X-Variant"
    read(plain, 0, 4000)
    val index = java.io.File(context.cacheDir, "ExpoVideoCacheVariants").listFiles().orEmpty()
    assertTrue(index.any { it.isFile })
    assertFalse(index.any { it.readText().contains(marker) })
    read(plain, 0, 4000)
    assertEquals(1, ranges.size)
    plain.headers = plain.headers!! + ("X-Variant" to "other-variant")
    read(plain, 0, 4000)
    assertEquals(2, ranges.size)
  }

  @Test fun evictionRemainsBoundedAndMissingCachedSpansReload() {
    VideoManager.cache.setMaxCacheSize(8192)
    val cached = source()
    read(cached, 0, 4000)
    read(cached, 8000, 4000)
    read(cached, 16000, 4000)
    assertTrue(VideoManager.cache.instance.cacheSpace <= 8192)
    val before = ranges.size
    read(cached, 0, 4000)
    assertEquals(before + 1, ranges.size)
    // Restore only this test APK's cache setting.
    VideoManager.cache.setMaxCacheSize(256 * 1024 * 1024L)
  }

  @Test fun missingCacheFileFallsBackToUpstream() {
    val cached = source()
    read(cached, 0, 4000)
    val key = forumVideoCacheKey(cached, cached.uri.toString())
    val span = VideoManager.cache.instance.getCachedSpans(key).first()
    assertTrue(span.file!!.delete())
    read(cached, 0, 4000)
    assertEquals(2, ranges.size)
  }

  @Test fun downloadedVideoSeeksRenderFramesAndKeepCompactNativeControls() {
    bytes = mp4()
    mime = "video/mp4"
    val cached = source().apply { uri = Uri.parse(server.url("/fixture.mp4").toString()) }
    read(cached, 0, bytes.size.toLong())
    val requests = ranges.size
    val frameUs = java.util.concurrent.atomic.AtomicLong(-1L)
    val scenario = ActivityScenario.launch<ReaderPlaybackTestActivity>(Intent(context, ReaderPlaybackTestActivity::class.java))
    var player: ExoPlayer? = null
    try {
      scenario.onActivity { activity ->
        player = ExoPlayer.Builder(activity).build().apply {
          setVideoFrameMetadataListener { presentationTimeUs, _, _, _ -> frameUs.set(presentationTimeUs) }
          activity.playerView.player = this
          setMediaSource(buildExpoVideoMediaSource(activity, cached))
          prepare()
        }
      }
      awaitReady(player!!)
      for ((index, position) in listOf(3000L, 1000L, 6000L, 2000L, 7900L, 0L).withIndex()) {
        val started = SystemClock.elapsedRealtime()
        instrumentation.runOnMainSync { player!!.playWhenReady = index % 2 == 0; player!!.seekTo(position) }
        awaitReady(player!!)
        val deadline = SystemClock.elapsedRealtime() + 10_000
        while (kotlin.math.abs(frameUs.get() / 1000 - position) > 500 && SystemClock.elapsedRealtime() < deadline) SystemClock.sleep(10)
        assertTrue("No decoded frame near $position; last=${frameUs.get()}", kotlin.math.abs(frameUs.get() / 1000 - position) <= 500)
        Log.i("ReaderPlaybackProof", "videoSeekMs=$position frameMs=${SystemClock.elapsedRealtime() - started} upstreamRequests=${ranges.size - requests}")
      }
      assertEquals(requests, ranges.size)
      scenario.onActivity { activity ->
        player!!.pause()
        for (fullscreen in listOf(false, true)) {
          activity.playerView.applyReaderControls(fullscreen)
          activity.playerView.showController()
          val button = activity.playerView.findViewById<android.widget.ImageButton>(androidx.media3.ui.R.id.exo_play_pause)
          val density = activity.resources.displayMetrics.density
          assertEquals((56 * density).toInt(), button.layoutParams.width)
          val expectedIcon = ((if (fullscreen) 48 else 40) * density).toInt()
          assertTrue(kotlin.math.abs(expectedIcon - (button.layoutParams.width - button.paddingLeft - button.paddingRight)) <= 1)
          assertNotNull(button.contentDescription)
        }
        activity.playerView.applyReaderControls(false)
      }
      instrumentation.waitForIdleSync()
      val bitmap = instrumentation.uiAutomation.takeScreenshot()
      try {
        val target = java.io.File(context.getExternalFilesDir(null), "reader-video-controls.png")
        target.outputStream().use { bitmap.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, it) }
      } finally { bitmap.recycle() }
    } finally {
      instrumentation.runOnMainSync { player?.release() }
      scenario.close()
    }
  }

  private data class TimeBarShape(val length: Int, val thickness: Int, val thumbHeight: Int)

  @Test fun inlineTimeBarKeepsItsThumbAndSeekRangeAcrossSizes() {
    bytes = mp4()
    mime = "video/mp4"
    val media = source().apply { uri = Uri.parse(server.url("/fixture.mp4").toString()) }
    val scenario = ActivityScenario.launch<ReaderPlaybackTestActivity>(Intent(context, ReaderPlaybackTestActivity::class.java))
    var player: ExoPlayer? = null
    try {
      scenario.onActivity { activity ->
        val view = activity.playerView
        view.controllerShowTimeoutMs = 0
        view.controllerAutoShow = false
        view.applyButtonOptions(ButtonOptions())
        view.setFullscreenButtonClickListener { fail("Seeking opened fullscreen") }
        player = ExoPlayer.Builder(activity).build().apply {
          view.player = this
          setMediaSource(buildExpoVideoMediaSource(activity, media))
          prepare()
        }
        view.showController()
      }
      val active = checkNotNull(player)
      awaitReady(active)
      var normal: TimeBarShape? = null
      val layouts = listOf(320 to false, 136 to false, 92 to false, 320 to true, 136 to true)
      for ((heightDp, resizeWhileHidden) in layouts) {
        scenario.onActivity { activity ->
          val view = activity.playerView
          if (resizeWhileHidden) view.hideController()
          view.layoutParams = view.layoutParams.apply { height = (heightDp * view.resources.displayMetrics.density).toInt() }
          active.seekTo(active.duration / 2)
        }
        instrumentation.waitForIdleSync()
        if (resizeWhileHidden) {
          scenario.onActivity { activity ->
            assertFalse(activity.playerView.isControllerFullyVisible)
            activity.playerView.showController()
          }
          instrumentation.waitForIdleSync()
        }
        scenario.onActivity { activity ->
          val view = activity.playerView
          assertEquals((heightDp * view.resources.displayMetrics.density).toInt(), view.height)
          val actions = view.findViewById<android.view.ViewGroup>(R.id.wz_video_actions)
          val play = view.findViewById<android.view.View>(androidx.media3.ui.R.id.exo_play_pause)
          val fullscreen = view.findViewById<android.view.View>(androidx.media3.ui.R.id.exo_fullscreen)
          assertTrue("Missing bottom actions", actions.isShown && play.isShown && fullscreen.isShown)
          assertTrue("Bottom actions must fit", play.left >= 0 && fullscreen.right <= actions.width)
          assertEquals(view.height, actions.bottom)
          val bar = view.findViewById<android.view.View>(androidx.media3.ui.R.id.exo_progress)
          assertTrue(bar.isShown && bar.isEnabled)
          assertEquals(view.width, bar.width)
          val pixels = Bitmap.createBitmap(bar.width, bar.height, Bitmap.Config.ARGB_8888)
          val y = try {
            bar.draw(android.graphics.Canvas(pixels))
            // At half duration the center crosses the thumb and the quarter point crosses only the track.
            fun rows(x: Int) = (0 until bar.height).filter { pixels.getPixel(x, it) != Color.TRANSPARENT }
            val track = rows(bar.width / 4)
            assertTrue("Missing track", track.isNotEmpty())
            val middle = track[track.size / 2]
            val length = (0 until bar.width).count { pixels.getPixel(it, middle) != Color.TRANSPARENT }
            val shape = TimeBarShape(length, track.size, rows(bar.width / 2).size)
            if (normal == null) normal = shape
            assertEquals("Time bar at ${heightDp}dp, hidden resize=$resizeWhileHidden", normal, shape)
            assertTrue("Missing thumb", shape.thumbHeight > shape.thickness)
            middle
          } finally { pixels.recycle() }

          // Route touches through the player so a button overlapping the track will intercept the drag.
          val bounds = Rect()
          bar.getDrawingRect(bounds)
          view.offsetDescendantRectToMyCoords(bar, bounds)
          val trackY = (bounds.top + y).toFloat()
          assertTrue("Track overlaps the buttons", trackY < actions.top)
          for ((from, to) in listOf(0.94f to 0.25f, 0.82f to 0.5f)) {
            val down = SystemClock.uptimeMillis()
            fun touch(action: Int, fraction: Float) {
              val event = MotionEvent.obtain(down, SystemClock.uptimeMillis(), action, view.width * fraction, trackY, 0)
              try { view.dispatchTouchEvent(event) } finally { event.recycle() }
            }
            touch(MotionEvent.ACTION_DOWN, from)
            touch(MotionEvent.ACTION_MOVE, to)
            touch(MotionEvent.ACTION_UP, to)
            assertEquals("Seek at ${heightDp}dp", to.toDouble(), active.currentPosition.toDouble() / active.duration, 0.03)
          }
        }
      }
    } finally {
      instrumentation.runOnMainSync { player?.release() }
      scenario.close()
    }
  }

  private fun withInlineVideo(check: (ActivityScenario<ReaderPlaybackTestActivity>, ExoPlayer) -> Unit) {
    bytes = mp4()
    mime = "video/mp4"
    val media = source().apply { uri = Uri.parse(server.url("/fixture.mp4").toString()) }
    val scenario = ActivityScenario.launch<ReaderPlaybackTestActivity>(Intent(context, ReaderPlaybackTestActivity::class.java))
    var player: ExoPlayer? = null
    try {
      scenario.onActivity { activity ->
        val view = activity.playerView
        val density = view.resources.displayMetrics.density
        val post = android.widget.ScrollView(activity)
        val body = FrameLayout(activity).apply { minimumHeight = (2000 * density).toInt() }
        activity.setContentView(post)
        post.addView(body)
        body.addView(view, FrameLayout.LayoutParams(-1, (136 * density).toInt()).apply { topMargin = (96 * density).toInt() })
        view.controllerShowTimeoutMs = 0
        view.controllerAutoShow = false
        view.applyButtonOptions(ButtonOptions())
        view.setFullscreenButtonClickListener { fail("Unexpected fullscreen") }
        player = ExoPlayer.Builder(activity).build().apply {
          view.player = this
          setMediaSource(buildExpoVideoMediaSource(activity, media))
          prepare()
        }
        view.showController()
      }
      val active = checkNotNull(player)
      awaitReady(active)
      instrumentation.waitForIdleSync()
      check(scenario, active)
    } finally {
      instrumentation.runOnMainSync { player?.release() }
      scenario.close()
    }
  }

  private class Finger(private val view: android.view.View) {
    private var down = 0L
    fun send(action: Int, x: Float, y: Float, now: Long = SystemClock.uptimeMillis()) {
      if (action == MotionEvent.ACTION_DOWN) down = now
      val event = MotionEvent.obtain(down, now, action, view.width * x, y, 0)
      try { view.dispatchTouchEvent(event) } finally { event.recycle() }
    }
  }

  @Test fun verticalDragOnTimeBarScrollsThePostWithoutSeeking() = withInlineVideo { scenario, active ->
    scenario.onActivity { activity ->
      val view = activity.playerView
      val post = view.parent.parent as android.widget.ScrollView
      val bar = view.findViewById<android.view.View>(androidx.media3.ui.R.id.exo_progress)
      val bounds = Rect()
      bar.getDrawingRect(bounds)
      post.offsetDescendantRectToMyCoords(bar, bounds)
      val y = bounds.exactCenterY()
      val finger = Finger(post)
      finger.send(MotionEvent.ACTION_DOWN, 0.75f, y)
      finger.send(MotionEvent.ACTION_MOVE, 0.75f, y - view.height / 4)
      finger.send(MotionEvent.ACTION_MOVE, 0.75f, y - view.height / 2)
      finger.send(MotionEvent.ACTION_UP, 0.75f, y - view.height / 2)
      assertEquals("Scrolling the post changed playback position", 0L, active.currentPosition)
      assertTrue("Time bar blocked vertical scrolling", post.scrollY > 0)
    }
  }

  @Test fun horizontalSwipePreviewsAndSeeksOnlyOnRelease() = withInlineVideo { scenario, active ->
    scenario.onActivity { activity ->
      val view = activity.playerView
      view.hideController()
      val finger = Finger(view)
      val y = view.height / 2f
      for (end in listOf(MotionEvent.ACTION_CANCEL, MotionEvent.ACTION_UP)) {
        finger.send(MotionEvent.ACTION_DOWN, 0.25f, y)
        finger.send(MotionEvent.ACTION_MOVE, 0.45f, y)
        finger.send(MotionEvent.ACTION_MOVE, 0.75f, y)
        assertEquals(0L, active.currentPosition)
        assertTrue("Missing target time", view.hasFeedback("00:04"))
        finger.send(end, 0.75f, y)
        assertFalse(view.hasFeedback("00:04"))
        assertFalse(active.playWhenReady)
        assertEquals(if (end == MotionEvent.ACTION_UP) 0.5 else 0.0, active.currentPosition.toDouble() / active.duration, 0.01)
      }
    }
  }

  private fun PlayerView.hasFeedback(text: String) = (0 until childCount)
    .mapNotNull { getChildAt(it) as? android.widget.TextView }
    .any { it.isShown && it.text.contains(text) }

  @Test fun fullscreenVerticalSwipesAreScopedToTheirOwnSide() = withInlineVideo { scenario, active ->
    lateinit var full: PlayerView
    scenario.onActivity { activity ->
      activity.setContentView(R.layout.fullscreen_player_activity)
      full = activity.findViewById(R.id.player_view)
      full.controllerAutoShow = false
      PlayerView.switchTargetView(active, activity.playerView, full)
      full.hideController()
      activity.window.attributes = activity.window.attributes.apply { screenBrightness = 0.4f }
    }
    instrumentation.waitForIdleSync()
    scenario.onActivity { activity ->
      val finger = Finger(full)
      val start = full.height * 0.6f
      val end = full.height * 0.4f
      finger.send(MotionEvent.ACTION_DOWN, 0.2f, start)
      finger.send(MotionEvent.ACTION_MOVE, 0.2f, end)
      assertTrue("Missing brightness feedback", full.hasFeedback("亮度"))
      finger.send(MotionEvent.ACTION_UP, 0.2f, end)
      assertFalse(full.hasFeedback("亮度"))
      assertEquals(0.6f, activity.window.attributes.screenBrightness, 0.01f)
      // Exercise the volume side without changing the device's media volume.
      val audio = activity.getSystemService(android.media.AudioManager::class.java)
      val stream = android.media.AudioManager.STREAM_MUSIC
      val initial = audio.getStreamVolume(stream)
      val max = audio.getStreamMaxVolume(stream)
      val distance = android.view.ViewConfiguration.get(activity).scaledTouchSlop + 1f
      if (!audio.isVolumeFixed && max > 0 && distance * max < full.height / 2f) {
        finger.send(MotionEvent.ACTION_DOWN, 0.8f, start)
        finger.send(MotionEvent.ACTION_MOVE, 0.8f, start - distance)
        assertTrue("Missing volume feedback", full.hasFeedback("音量"))
        finger.send(MotionEvent.ACTION_UP, 0.8f, start - distance)
        assertFalse(full.hasFeedback("音量"))
        assertEquals(initial, audio.getStreamVolume(stream))
      }
      assertEquals(0.6f, activity.window.attributes.screenBrightness, 0.01f)
      assertEquals(0L, active.currentPosition)
    }
  }

  @Test fun narrowPlayersKeepPrimaryControlsAndTheCurrentTime() = withInlineVideo { scenario, active ->
    for (widthDp in listOf(320, 220, 320)) {
      scenario.onActivity { activity ->
        val view = activity.playerView
        view.layoutParams = view.layoutParams.apply { width = (widthDp * view.resources.displayMetrics.density).toInt() }
        active.setPlaybackSpeed(1.5f)
      }
      instrumentation.waitForIdleSync()
      scenario.onActivity { activity ->
        val view = activity.playerView
        val actions = view.findViewById<android.view.View>(R.id.wz_video_actions)
        val position = view.findViewById<android.widget.TextView>(androidx.media3.ui.R.id.exo_position)
        val settings = view.findViewById<android.view.View>(androidx.media3.ui.R.id.exo_settings)
        val fullscreen = view.findViewById<android.view.View>(androidx.media3.ui.R.id.exo_fullscreen)
        val speed = view.findViewById<android.widget.TextView>(androidx.media3.ui.R.id.exo_playback_speed)
        assertTrue(settings.isShown && fullscreen.isShown && fullscreen.right <= actions.width)
        assertTrue(position.isShown && position.text.isNotBlank())
        assertTrue(position.width >= position.paint.measureText(position.text.toString()))
        if (widthDp == 320) {
          assertTrue(speed.isShown && speed.isClickable && speed.text == "1.5×")
          assertTrue(view.findViewById<android.view.View>(androidx.media3.ui.R.id.exo_duration).isShown)
        } else assertFalse(speed.isShown)
      }
    }
    scenario.onActivity { it.playerView.applyButtonOptions(ButtonOptions(showSettings = false)) }
    instrumentation.waitForIdleSync()
    scenario.onActivity {
      assertFalse("Disabled settings exposed the speed menu",
        it.playerView.findViewById<android.view.View>(androidx.media3.ui.R.id.exo_playback_speed).isShown)
    }
  }

  @Test fun singleTapTogglesControlsAndDoubleTapTogglesPlayback() = withInlineVideo { scenario, active ->
    val timeout = android.view.ViewConfiguration.getDoubleTapTimeout().toLong()
    fun tap(double: Boolean = false) = scenario.onActivity { activity ->
      val view = activity.playerView
      val finger = Finger(view)
      // Keep inter-tap timing independent of ActivityScenario's wait for the UI thread to idle.
      fun tapAt(time: Long) {
        finger.send(MotionEvent.ACTION_DOWN, 0.35f, view.height * 0.15f, time - 16)
        finger.send(MotionEvent.ACTION_UP, 0.35f, view.height * 0.15f, time)
      }
      val now = SystemClock.uptimeMillis()
      if (double) tapAt(now - timeout / 3)
      tapAt(now)
    }
    tap()
    SystemClock.sleep(timeout + 50)
    scenario.onActivity { assertFalse(it.playerView.isControllerFullyVisible); assertFalse(active.playWhenReady) }
    for (playing in listOf(true, false)) {
      tap(double = true)
      SystemClock.sleep(timeout + 50)
      scenario.onActivity {
        assertEquals("Double tap must toggle playback only once", playing, active.playWhenReady)
        assertEquals("No delayed single tap", !playing, it.playerView.isControllerFullyVisible)
      }
    }
    tap()
    scenario.onActivity { it.playerView.player = null; it.playerView.player = active; it.playerView.showController() }
    SystemClock.sleep(timeout + 50)
    scenario.onActivity { assertTrue("Old tap crossed a player handoff", it.playerView.isControllerFullyVisible) }
  }

  @Test fun holdingVideoBoostsOnlyUntilThePressEnds() = withInlineVideo { scenario, active ->
    for (end in listOf<(Finger, PlayerView) -> Unit>(
      { finger, view -> finger.send(MotionEvent.ACTION_UP, 0.82f, view.height / 2f) },
      { finger, view -> finger.send(MotionEvent.ACTION_CANCEL, 0.82f, view.height / 2f) },
      { _, view -> view.useController = false },
      { _, view -> view.player = null }
    )) {
      val boosted = CountDownLatch(1)
      val listener = object : Player.Listener {
        override fun onPlaybackParametersChanged(playbackParameters: androidx.media3.common.PlaybackParameters) {
          if (playbackParameters.speed == 2f) boosted.countDown()
        }
      }
      lateinit var finger: Finger
      scenario.onActivity { activity ->
        val view = activity.playerView
        view.useController = true
        view.hideController()
        active.addListener(listener)
        active.setPlaybackSpeed(1.5f)
        active.play()
        finger = Finger(view)
        finger.send(MotionEvent.ACTION_DOWN, 0.82f, view.height / 2f)
      }
      assertTrue("Long press did not boost playback", boosted.await(2, TimeUnit.SECONDS))
      scenario.onActivity { activity ->
        val view = activity.playerView
        assertTrue(view.hasFeedback("2×"))
        end(finger, view)
        assertEquals("Restore selected speed", 1.5f, active.playbackParameters.speed, 0.001f)
        assertTrue(active.playWhenReady)
        assertFalse(view.hasFeedback("2×"))
        active.removeListener(listener)
      }
    }
  }

  @Test fun barTapAndDragKeepNativeControlsAndCancelCleanly() = withInlineVideo { scenario, active ->
    scenario.onActivity { activity ->
      val view = activity.playerView
      val bar = view.findViewById<android.view.View>(androidx.media3.ui.R.id.exo_progress)
      val rect = Rect()
      bar.getDrawingRect(rect)
      view.offsetDescendantRectToMyCoords(bar, rect)
      val y = rect.exactCenterY()
      val finger = Finger(view)
      finger.send(MotionEvent.ACTION_DOWN, 0.5f, y)
      finger.send(MotionEvent.ACTION_UP, 0.5f, y)
      val position = active.currentPosition
      assertEquals(0.5, position.toDouble() / active.duration, 0.01)
      val clock = view.findViewById<android.widget.TextView>(androidx.media3.ui.R.id.exo_position)
      val beforeDrag = clock.text.toString()
      finger.send(MotionEvent.ACTION_DOWN, 0.5f, y)
      finger.send(MotionEvent.ACTION_MOVE, 0.8f, y)
      assertTrue("No feedback while scrubbing", view.hasFeedback(" / "))
      assertEquals(position, active.currentPosition)
      finger.send(MotionEvent.ACTION_CANCEL, 0.8f, y)
      assertEquals(position, active.currentPosition)
      assertFalse(view.hasFeedback(" / "))
      assertFalse(bar.isPressed)
      assertEquals("Canceled scrub left a preview in the clock", beforeDrag, clock.text.toString())
      val play = view.findViewById<android.view.View>(androidx.media3.ui.R.id.exo_play_pause)
      play.getDrawingRect(rect)
      view.offsetDescendantRectToMyCoords(play, rect)
      finger.send(MotionEvent.ACTION_DOWN, rect.exactCenterX() / view.width, rect.exactCenterY())
      finger.send(MotionEvent.ACTION_UP, rect.exactCenterX() / view.width, rect.exactCenterY())
    }
    instrumentation.waitForIdleSync()
    scenario.onActivity { assertTrue("Play should take one tap", active.playWhenReady) }
  }

  @Test fun nativeInlineSettingsChangesSpeedInCompactPlayer() {
    val media = source()
    val scenario = ActivityScenario.launch<ReaderPlaybackTestActivity>(
      Intent(context, ReaderPlaybackTestActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    )
    var player: ExoPlayer? = null
    try {
      scenario.onActivity { activity ->
        val view = activity.playerView
        val density = view.resources.displayMetrics.density
        val host = android.widget.FrameLayout(activity)
        activity.setContentView(host)
        // A reader video sits below the page header, inside the system window's visible area.
        host.addView(view, android.widget.FrameLayout.LayoutParams(
          android.view.ViewGroup.LayoutParams.MATCH_PARENT,
          (136 * density).toInt()
        ).apply { topMargin = (56 * density).toInt() })
        view.controllerShowTimeoutMs = 0
        view.applyButtonOptions(ButtonOptions(showSettings = true, showBottomBar = true))
        player = ExoPlayer.Builder(context).build().apply {
          view.player = this
          setMediaSource(buildExpoVideoMediaSource(context, media))
          prepare()
        }
        view.showController()
      }
      val activePlayer = checkNotNull(player)
      awaitReady(activePlayer)
      val mediaResources = context.resources
      val speedMenu = mediaResources.getString(androidx.media3.ui.R.string.exo_controls_playback_speed)
      val speeds = mediaResources.getStringArray(androidx.media3.ui.R.array.exo_controls_playback_speeds)
      val layouts = listOf(
        Triple(92, speeds[5], 1.5f),
        Triple(136, speeds[5], 1.5f),
        Triple(320, speeds[6], 2f),
        Triple(136, speeds[5], 1.5f)
      )
      for ((heightDp, label, multiplier) in layouts) {
        scenario.onActivity { activity ->
          val view = activity.playerView
          val heightPx = (heightDp * view.resources.displayMetrics.density).toInt()
          view.layoutParams = view.layoutParams.apply { height = heightPx }
        }
        instrumentation.waitForIdleSync()
        var popupBottomRange = IntRange.EMPTY
        scenario.onActivity { activity ->
          val view = activity.playerView
          view.showController()
          val settings = view.findViewById<android.view.View>(androidx.media3.ui.R.id.exo_settings)
          assertTrue(settings.isShown && settings.isClickable)
          val speed = view.findViewById<android.widget.TextView>(androidx.media3.ui.R.id.exo_playback_speed)
          assertTrue(speed.isShown && speed.isClickable)
          assertTrue("Clock is missing in compact controls", view.findViewById<android.view.View>(androidx.media3.ui.R.id.exo_duration).isShown)
          assertTrue("Speed must not overlap settings", speed.right <= settings.left)
          val settingsBounds = android.graphics.Rect()
          val playerBounds = android.graphics.Rect()
          assertTrue(settings.getGlobalVisibleRect(settingsBounds) && view.getGlobalVisibleRect(playerBounds))
          val bottomGap = playerBounds.bottom - settingsBounds.bottom
          val density = view.resources.displayMetrics.density
          assertEquals("Player layout height", (heightDp * density).toInt(), view.height)
          val maxGap = (24 * density).toInt()
          assertTrue("Settings must sit at the bottom of the ${heightDp}dp player, gap=$bottomGap px", bottomGap in 0..maxGap)
          val screenLocation = IntArray(2)
          view.getLocationOnScreen(screenLocation)
          val playerBottom = screenLocation[1] + view.height
          popupBottomRange = (playerBottom - (40 * density).toInt())..playerBottom
          assertTrue(if (heightDp == 92) settings.performClick() else speed.performClick())
        }
        if (heightDp == 92) clickNativeMenuText(speedMenu, popupBottomRange)
        clickNativeMenuText(label, popupBottomRange)
        val playing = CountDownLatch(1)
        val playbackListener = object : Player.Listener {
          override fun onIsPlayingChanged(isPlaying: Boolean) {
            if (isPlaying) playing.countDown()
          }
        }
        instrumentation.runOnMainSync {
          assertEquals(multiplier, activePlayer.playbackParameters.speed, 0.001f)
          activePlayer.seekTo(0)
          activePlayer.addListener(playbackListener)
          activePlayer.play()
          if (activePlayer.isPlaying) playing.countDown()
        }
        assertTrue("Native playback did not start at ${multiplier}x", playing.await(5, TimeUnit.SECONDS))
        var startPositionMs = 0L
        var startWallTimeMs = 0L
        SystemClock.sleep(250)
        instrumentation.runOnMainSync {
          startPositionMs = activePlayer.currentPosition
          startWallTimeMs = SystemClock.elapsedRealtime()
        }
        SystemClock.sleep(1400)
        instrumentation.runOnMainSync {
          val progressedMs = activePlayer.currentPosition - startPositionMs
          val elapsedMs = SystemClock.elapsedRealtime() - startWallTimeMs
          val actualSpeed = progressedMs.toFloat() / elapsedMs
          activePlayer.pause()
          activePlayer.removeListener(playbackListener)
          assertEquals("Actual media progression at ${multiplier}x", multiplier, actualSpeed, 0.22f)
        }
      }
    } finally {
      instrumentation.runOnMainSync { player?.release() }
      scenario.close()
    }
  }

  private fun clickNativeMenuText(text: String, popupBottomRange: IntRange) {
    val deadline = SystemClock.elapsedRealtime() + 5000
    var nextScroll = SystemClock.elapsedRealtime() + 250
    var lastPopupBounds: android.graphics.Rect? = null
    do {
      val root = instrumentation.uiAutomation.rootInActiveWindow
      val items = root?.findAccessibilityNodeInfosByText(text).orEmpty()
      for (item in items.filter { it.text?.toString() == text }) {
        val control = generateSequence(item) { it.parent }.firstOrNull { it.isClickable }
        if (control != null && root != null) {
          val popupBounds = android.graphics.Rect()
          root.getBoundsInScreen(popupBounds)
          lastPopupBounds = popupBounds
          if (popupBounds.bottom in popupBottomRange && control.performAction(android.view.accessibility.AccessibilityNodeInfo.ACTION_CLICK)) return
        }
      }
      if (root != null && SystemClock.elapsedRealtime() >= nextScroll) {
        // Media3 clips the popup to the height of the inline controller, so speed rows can require scrolling.
        val queue = ArrayDeque(listOf(root))
        while (queue.isNotEmpty()) {
          val node = queue.removeFirst()
          if (node.isScrollable && node.performAction(android.view.accessibility.AccessibilityNodeInfo.ACTION_SCROLL_FORWARD)) {
            break
          }
          for (index in 0 until node.childCount) node.getChild(index)?.let(queue::addLast)
        }
        nextScroll = SystemClock.elapsedRealtime() + 350
      }
      SystemClock.sleep(50)
    } while (SystemClock.elapsedRealtime() < deadline)
    fail("Media3 menu item $text must be selectable with popup bottom in $popupBottomRange, last window=$lastPopupBounds")
  }

  @Test fun compareBackBufferCandidatesForRenderedVideoSeek() {
    val scenario = ActivityScenario.launch<ReaderPlaybackTestActivity>(Intent(context, ReaderPlaybackTestActivity::class.java))
    try {
      for ((keyframeSeconds, bitrate) in listOf(1 to 128_000, 5 to 1_500_000)) {
        bytes = mp4(keyframeSeconds, bitrate)
        mime = "video/mp4"
        val cached = source().apply { uri = Uri.parse(server.url("/seek-$keyframeSeconds.mp4").toString()) }
        read(cached, 0, bytes.size.toLong())
        for (backBufferMs in listOf(0L, 10_000L, 30_000L)) {
          val frameUs = java.util.concurrent.atomic.AtomicLong(-1)
          val requestsBefore = ranges.size
          var player: ExoPlayer? = null
          try {
            scenario.onActivity { activity ->
              player = ExoPlayer.Builder(activity).setLoadControl(VideoPlayerLoadControl(backBufferMs)).build().apply {
                setVideoFrameMetadataListener { timeUs, _, _, _ -> frameUs.set(timeUs) }
                activity.playerView.player = this
                setMediaSource(buildExpoVideoMediaSource(activity, cached))
                prepare()
                play()
              }
            }
            awaitReady(player!!)
            val until = SystemClock.elapsedRealtime() + 7000L
            while (frameUs.get() < 3_000_000 && SystemClock.elapsedRealtime() < until) SystemClock.sleep(10)
            assertTrue("Playback did not reach the test point", frameUs.get() >= 3_000_000)
            val start = SystemClock.elapsedRealtime()
            instrumentation.runOnMainSync {
              player!!.pause()
              player!!.seekTo(1_000)
            }
            while (kotlin.math.abs(frameUs.get() - 1_000_000L) > 150_000L && SystemClock.elapsedRealtime() - start < 5000L) {
              SystemClock.sleep(5)
            }
            val seekMs = SystemClock.elapsedRealtime() - start
            assertTrue("The requested video frame did not render", kotlin.math.abs(frameUs.get() - 1_000_000L) <= 150_000L)
            val upstreamRequests = ranges.size - requestsBefore
            assertEquals("A fully cached video should seek without another Range", 0, upstreamRequests)
            Log.i("ReaderPlaybackProof", "backBufferMs=$backBufferMs keyframeSeconds=$keyframeSeconds bitrate=$bitrate seekMs=$seekMs requests=$upstreamRequests pssKiB=${android.os.Debug.getPss()}")
          } finally {
            scenario.onActivity { activity ->
              activity.playerView.player = null
              player?.release()
            }
          }
        }
      }
    } finally {
      scenario.close()
    }
  }

  @Test fun realPlayerSeeksWithinDownloadedAudioWithoutNewRequests() {
    val cached = source()
    read(cached, 0, bytes.size.toLong())
    val requests = ranges.size
    var player: ExoPlayer? = null
    try {
      instrumentation.runOnMainSync {
        player = ExoPlayer.Builder(context).build().apply {
          setMediaSource(buildExpoVideoMediaSource(context, cached))
          prepare()
        }
      }
      awaitReady(player!!)
      for ((index, position) in listOf(3000L, 1000L, 6000L, 2000L, 7900L, 0L).withIndex()) {
        val started = SystemClock.elapsedRealtime()
        instrumentation.runOnMainSync { player!!.playWhenReady = index % 2 == 0; player!!.seekTo(position) }
        awaitReady(player!!)
        instrumentation.runOnMainSync { assertTrue(kotlin.math.abs(player!!.currentPosition - position) < 1000L) }
        Log.i("ReaderPlaybackProof", "seekMs=$position readyMs=${SystemClock.elapsedRealtime() - started}")
      }
      assertEquals(requests, ranges.size)
    } finally { instrumentation.runOnMainSync { player?.release() } }
  }

  @Test fun longGopVideoRendersTheLastSeekOnWarmAndPartialCache() {
    bytes = mp4(keyframeSeconds = 12, bitrate = 8_000_000, longGop = true)
    mime = "video/mp4"
    val scenario = ActivityScenario.launch<ReaderPlaybackTestActivity>(Intent(context, ReaderPlaybackTestActivity::class.java))
    try {
      for (warm in listOf(true, false)) {
        val source = source(identity = "long-gop-$warm").apply { uri = Uri.parse(server.url("/long-gop-$warm.mp4").toString()) }
        if (warm) read(source, 0, bytes.size.toLong())
        throttledBytesPer100Ms = if (warm) 0L else 128 * 1024L
        val frames = AtomicLong(-1)
        var player: ExoPlayer? = null
        try {
          scenario.onActivity { activity ->
            player = ExoPlayer.Builder(activity).setLoadControl(VideoPlayerLoadControl()).build().apply {
              setVideoFrameMetadataListener { pts, _, _, _ -> frames.set(pts) }
              activity.playerView.player = this
              setMediaSource(buildExpoVideoMediaSource(activity, source))
              prepare()
            }
          }
          val active = checkNotNull(player)
          awaitReady(active)
          if (!warm) instrumentation.runOnMainSync { assertTrue("Cold target already loaded", active.bufferedPosition < 11_375) }
          for (seeks in listOf(listOf(11_375L), listOf(18_750L, 6_750L, 22_375L), listOf(5_375L))) {
            val target = seeks.last()
            val start = SystemClock.elapsedRealtime()
            val requests = ranges.size
            val beforeBytes = networkBytes.get()
            var finalInput = start
            for (seek in seeks) {
              if (seek == target) finalInput = SystemClock.elapsedRealtime()
              instrumentation.runOnMainSync { active.seekTo(seek) }
              if (seek != target) SystemClock.sleep(35)
            }
            var displayedFrame = -1
            val expectedFrame = (target * 24 / 1000).toInt()
            do {
              if (kotlin.math.abs(frames.get() - target * 1000) < 4_000) {
                scenario.onActivity { activity ->
                  val texture = activity.playerView.videoSurfaceView as TextureView
                  texture.getBitmap(40, 16)?.let { bitmap ->
                    try {
                      displayedFrame = decodeFrameNumber(bitmap)
                    } finally { bitmap.recycle() }
                  }
                }
                if (displayedFrame == expectedFrame) break
              }
              SystemClock.sleep(15)
            } while (SystemClock.elapsedRealtime() - start < 15_000)
            assertTrue("No visible target frame at $target: pts=${frames.get()} displayed=$displayedFrame expected=$expectedFrame",
              kotlin.math.abs(frames.get() - target * 1000) < 4_000 && displayedFrame == expectedFrame)
            val received = networkBytes.get() - beforeBytes
            if (warm) assertEquals("Warm video reread the network", 0L, received)
            Log.i("ReaderPlaybackProof", "longGop warm=$warm seeks=$seeks targetMs=$target frame=$displayedFrame ptsUs=${frames.get()} releaseToTargetMs=${SystemClock.elapsedRealtime() - finalInput} ranges=${ranges.size - requests} bytes=$received pssKiB=${android.os.Debug.getPss()}")
          }
        } finally {
          scenario.onActivity { it.playerView.player = null; player?.release() }
        }
      }
    } finally { scenario.close() }
  }

  private enum class ReturnPlayback { ENDED, PAUSED, PLAYING }

  @Test fun endedFullscreenReturnDisplaysTheLastFrame() = verifyFullscreenReturn(ReturnPlayback.ENDED)

  @Test fun pausedFullscreenReturnDisplaysTheCurrentFrame() = verifyFullscreenReturn(ReturnPlayback.PAUSED)

  @Test fun detachedPausedInlineDoesNotRetainFullscreenBitmap() =
    verifyFullscreenReturn(ReturnPlayback.PAUSED, detachBeforeReturn = true)

  @Test fun playingFullscreenReturnDisplaysCurrentContentBeforeTheNextDecoderBuffer() =
    verifyFullscreenReturn(ReturnPlayback.PLAYING)

  private fun verifyFullscreenReturn(mode: ReturnPlayback, detachBeforeReturn: Boolean = false) {
    val ended = mode == ReturnPlayback.ENDED
    bytes = mp4(keyframeSeconds = 12, bitrate = 8_000_000, longGop = true)
    mime = "video/mp4"
    val source = source(identity = "return-$mode").apply { uri = Uri.parse(server.url("/surface-return.mp4").toString()) }
    read(source, 0, bytes.size.toLong())
    val scenario = ActivityScenario.launch<ReaderPlaybackTestActivity>(Intent(context, ReaderPlaybackTestActivity::class.java))
    lateinit var inline: PlayerView
    lateinit var fullscreen: PlayerView
    lateinit var active: ExoPlayer
    lateinit var attached: Player
    var deferInlineOutput = false
    try {
      scenario.onActivity { activity ->
        inline = activity.playerView
        val root = inline.parent as FrameLayout
        // API 35 lays this test window edge-to-edge beneath its framework action bar.
        inline.layoutParams = FrameLayout.LayoutParams(320, 192).apply { topMargin = 320 }
        fullscreen = activity.layoutInflater.inflate(R.layout.texture_player_view, root, false) as PlayerView
        root.addView(fullscreen, FrameLayout.LayoutParams(320, 192).apply { topMargin = 540 })
        for (view in listOf(inline, fullscreen)) {
          view.useController = false
          view.setKeepContentOnPlayerReset(true)
          view.setShutterBackgroundColor(Color.TRANSPARENT)
        }
      }
      val surfacesReady = CountDownLatch(2)
      scenario.onActivity {
        for (view in listOf(inline, fullscreen)) view.post { surfacesReady.countDown() }
      }
      assertTrue("Test PlayerViews were not laid out", surfacesReady.await(3, TimeUnit.SECONDS))
      scenario.onActivity { activity ->
        for (view in listOf(inline, fullscreen)) {
          val texture = view.videoSurfaceView as TextureView
          assertTrue("Missing laid-out TextureView", texture.isAvailable && texture.width > 0 && texture.height > 0)
        }
        active = ExoPlayer.Builder(activity).setLoadControl(VideoPlayerLoadControl()).build()
        attached = if (mode == ReturnPlayback.PLAYING) object : ForwardingPlayer(active) {
          override fun setVideoTextureView(texture: TextureView?) {
            if (!deferInlineOutput || texture !== inline.videoSurfaceView) super.setVideoTextureView(texture)
          }
        } else active
        inline.player = attached
        active.setMediaSource(buildExpoVideoMediaSource(activity, source))
        active.prepare()
      }
      awaitReady(active)
      scenario.onActivity { active.seekTo(1_125) }
      awaitVisibleFrame(scenario, inline, 27)
      scenario.onActivity {
        PlayerView.switchTargetView(attached, inline, fullscreen)
        active.seekTo(if (ended) 23_500 else 5_375)
      }
      val finalFrame = if (ended) 575 else 129
      if (ended) scenario.onActivity { active.play() }
      awaitVisibleFrame(scenario, fullscreen, finalFrame)
      if (detachBeforeReturn) {
        scenario.onActivity {
          (inline.parent as FrameLayout).removeView(inline)
          val texture = inline.videoSurfaceView as TextureView
          assertFalse(inline.isAttachedToWindow)
          assertTrue("Detached texture must retain a positive layout size", texture.width > 0 && texture.height > 0)
          assertFalse(active.playWhenReady)
          inline.restoreInlinePlayerFrom(fullscreen, active)
        }
        InstrumentationRegistry.getInstrumentation().waitForIdleSync()
        SystemClock.sleep(500)
        var retained = false
        scenario.onActivity {
          assertFalse(inline.isAttachedToWindow)
          assertFalse(active.playWhenReady)
          val overlay = inline.overlayFrameLayout
          val containsBitmap = (0 until (overlay?.childCount ?: 0)).any { index ->
            val image = overlay?.getChildAt(index) as? android.widget.ImageView
            (image?.drawable as? android.graphics.drawable.BitmapDrawable)?.bitmap?.isRecycled == false
          }
          retained = inline.getTag(R.id.wz_video_handoff_frame) != null && containsBitmap
          // A fresh attach/detach must release any frame that survived the earlier detach.
          val root = fullscreen.parent as FrameLayout
          root.addView(inline)
          assertTrue(inline.isAttachedToWindow)
          root.removeView(inline)
          assertNull(inline.getTag(R.id.wz_video_handoff_frame))
        }
        assertFalse("A detached paused inline PlayerView held the fullscreen bitmap after settling", retained)
        return
      }
      if (mode == ReturnPlayback.PLAYING) {
        assertEquals("The inline surface must still display its entry frame", 27, windowFrame(scenario, inline))
        scenario.onActivity {
          active.setPlaybackSpeed(0.25f)
          active.play()
        }
        awaitMovingFullscreenHandoff(scenario, inline, fullscreen, active, attached) { deferInlineOutput = true }
        return
      }
      var position = -1L
      var playIntent = false
      if (ended) {
        val deadline = SystemClock.elapsedRealtime() + 3_000
        while (SystemClock.elapsedRealtime() < deadline) {
          var finished = false
          scenario.onActivity { finished = active.playbackState == Player.STATE_ENDED }
          if (finished) break
          SystemClock.sleep(20)
        }
      }
      val requests = ranges.size
      val received = networkBytes.get()
      var handoffStarted = 0L
      var handoffMainUs = 0L
      scenario.onActivity {
        assertEquals(if (ended) Player.STATE_ENDED else Player.STATE_READY, active.playbackState)
        position = active.currentPosition
        playIntent = active.playWhenReady
        handoffStarted = SystemClock.elapsedRealtimeNanos()
        inline.restoreInlinePlayerFrom(fullscreen, active)
        handoffMainUs = (SystemClock.elapsedRealtimeNanos() - handoffStarted) / 1_000
      }
      awaitVisibleFrame(scenario, inline, finalFrame)
      val displayedUs = (SystemClock.elapsedRealtimeNanos() - handoffStarted) / 1_000
      SystemClock.sleep(250)
      assertEquals("Returned frame was subsequently erased", finalFrame, windowFrame(scenario, inline))
      scenario.onActivity {
        assertEquals(position, active.currentPosition)
        assertEquals(playIntent, active.playWhenReady)
        assertEquals(if (ended) Player.STATE_ENDED else Player.STATE_READY, active.playbackState)
      }
      assertEquals("Surface transfer requested upstream data", requests, ranges.size)
      assertEquals("Surface transfer read upstream bytes", received, networkBytes.get())
      if (!ended) {
        scenario.onActivity { active.play() }
        val deadline = SystemClock.elapsedRealtime() + 3_000
        var visible = finalFrame
        while (visible !in finalFrame + 3..finalFrame + 90 && SystemClock.elapsedRealtime() < deadline) {
          visible = windowFrame(scenario, inline)
          SystemClock.sleep(25)
        }
        assertTrue("Paused handoff did not yield to resumed video: $visible", visible in finalFrame + 3..finalFrame + 90)
      }
      // A retained frame must yield to the first real frame after an explicit new seek.
      scenario.onActivity { active.pause(); active.seekTo(8_375) }
      awaitVisibleFrame(scenario, inline, 201)
      Log.i("ReaderPlaybackProof", "fullscreen-return ended=$ended position=$position frame=$finalFrame nextFrame=201 bytes=0 mainUs=$handoffMainUs visibleUs=$displayedUs source=320x192 target=320x192")
    } finally {
      scenario.onActivity { inline.player = null; fullscreen.player = null; active.release() }
      scenario.close()
    }
  }

  private fun awaitMovingFullscreenHandoff(
    scenario: ActivityScenario<ReaderPlaybackTestActivity>,
    inline: PlayerView,
    fullscreen: PlayerView,
    active: ExoPlayer,
    attached: Player,
    deferInlineOutput: () -> Unit
  ) {
    val requests = ranges.size
    val received = networkBytes.get()
    val bitmap = Bitmap.createBitmap(40, 16, Bitmap.Config.ARGB_8888)
    val committed = CountDownLatch(1)
    val copied = AtomicInteger(-1)
    var sourceFrame = -1
    var startedNs = 0L
    var handoffMainUs = 0L
    var committedUs = 0L
    var copiedUs = 0L
    try {
      scenario.onActivity { activity ->
        assertTrue("Real playback must be running at handoff", active.isPlaying)
        val sourceTexture = fullscreen.videoSurfaceView as TextureView
        val pixels = checkNotNull(sourceTexture.getBitmap(40, 16))
        try { sourceFrame = decodeFrameNumber(pixels) } finally { pixels.recycle() }
        assertTrue("Fullscreen must present different content from inline entry", sourceFrame in 128..180)
        val target = inline.videoSurfaceView as TextureView
        val origin = IntArray(2)
        target.getLocationInWindow(origin)
        val bounds = Rect(origin[0], origin[1], origin[0] + target.width, origin[1] + target.height)
        inline.viewTreeObserver.registerFrameCommitCallback {
          committedUs = (SystemClock.elapsedRealtimeNanos() - startedNs) / 1_000
          PixelCopy.request(activity.window, bounds, bitmap, { status ->
            copiedUs = (SystemClock.elapsedRealtimeNanos() - startedNs) / 1_000
            copied.set(status)
            committed.countDown()
          }, Handler(Looper.getMainLooper()))
        }
        // Rebinding the decoder can precede the next buffer for the inline TextureView.
        // Hold only the new output assignment until the first window commit has been sampled.
        deferInlineOutput()
        startedNs = SystemClock.elapsedRealtimeNanos()
        inline.restoreInlinePlayerFrom(fullscreen, attached)
        handoffMainUs = (SystemClock.elapsedRealtimeNanos() - startedNs) / 1_000
        inline.invalidate()
      }
      assertTrue("The first committed inline window frame must be copied", committed.await(3, TimeUnit.SECONDS))
      assertEquals(PixelCopy.SUCCESS, copied.get())
      val firstInline = decodeFrameNumber(bitmap)
      Log.i("ReaderPlaybackProof", "movingFullscreenReturn sourceFrame=$sourceFrame firstInline=$firstInline mainUs=$handoffMainUs committedUs=$committedUs copiedUs=$copiedUs")
      scenario.onActivity {
        assertTrue(active.isPlaying)
        active.setVideoTextureView(inline.videoSurfaceView as TextureView)
      }
      var next = firstInline
      var firstCorrectUs = if (firstInline in sourceFrame..sourceFrame + 1) copiedUs else -1L
      val until = SystemClock.elapsedRealtime() + 4_000
      while (SystemClock.elapsedRealtime() < until && next !in sourceFrame + 2..sourceFrame + 36) {
        next = windowFrame(scenario, inline)
        if (firstCorrectUs < 0 && next in sourceFrame..sourceFrame + 36) {
          firstCorrectUs = (SystemClock.elapsedRealtimeNanos() - startedNs) / 1_000
        }
        if (next !in sourceFrame + 2..sourceFrame + 36) SystemClock.sleep(15)
      }
      Log.i("ReaderPlaybackProof", "movingFullscreenReturn firstCorrectCopyUs=$firstCorrectUs nextFrame=$next")
      assertTrue("First inline frame=$firstInline, fullscreen=$sourceFrame, old entry=27", firstInline in sourceFrame..sourceFrame + 1)
      assertTrue("Inline playback did not advance beyond its handoff image: $next", next in sourceFrame + 2..sourceFrame + 36)
      scenario.onActivity { assertTrue(active.isPlaying) }
      assertEquals("A surface handoff must reuse the buffered media", received, networkBytes.get())
      assertEquals(requests, ranges.size)
    } finally { bitmap.recycle() }
  }

  private fun awaitVisibleFrame(scenario: ActivityScenario<ReaderPlaybackTestActivity>, view: PlayerView, frame: Int) {
    var observed: Int
    val deadline = SystemClock.elapsedRealtime() + 4_000
    do {
      observed = windowFrame(scenario, view)
      if (observed == frame) return
      SystemClock.sleep(25)
    } while (SystemClock.elapsedRealtime() < deadline)
    var surface = -1
    var info = ""
    scenario.onActivity {
      val texture = view.videoSurfaceView as TextureView
      val origin = IntArray(2)
      texture.getLocationInWindow(origin)
      texture.getBitmap(40, 16)?.let { bitmap -> try { surface = decodeFrameNumber(bitmap) } finally { bitmap.recycle() } }
      info = "origin=${origin.toList()} size=${texture.width}x${texture.height} state=${view.player?.playbackState} position=${view.player?.currentPosition}"
    }
    fail("Visible handoff frame expected=$frame observed=$observed surface=$surface $info")
  }

  private fun windowFrame(scenario: ActivityScenario<ReaderPlaybackTestActivity>, view: PlayerView): Int {
    val result = AtomicInteger(-1)
    val ready = CountDownLatch(1)
    val bitmap = Bitmap.createBitmap(40, 16, Bitmap.Config.ARGB_8888)
    try {
      scenario.onActivity { activity ->
        val texture = view.videoSurfaceView as TextureView
        val origin = IntArray(2)
        texture.getLocationInWindow(origin)
        if (texture.width == 0 || texture.height == 0) { ready.countDown(); return@onActivity }
        val rect = Rect(origin[0], origin[1], origin[0] + texture.width, origin[1] + texture.height)
        PixelCopy.request(activity.window, rect, bitmap, { status -> result.set(status); ready.countDown() }, Handler(Looper.getMainLooper()))
      }
      assertTrue("PixelCopy callback timed out", ready.await(2, TimeUnit.SECONDS))
      return if (result.get() == PixelCopy.SUCCESS) decodeFrameNumber(bitmap) else -1
    } finally { bitmap.recycle() }
  }

  private fun decodeFrameNumber(bitmap: Bitmap): Int {
    var decoded = 0
    for (bit in 0 until 10) {
      val red = Color.red(bitmap.getPixel(4 * bit + 2, 8))
      if (red in 73..179) return -1
      if (red >= 180) decoded = decoded or (1 shl bit)
    }
    return decoded
  }

  @Test fun shortAudioBackSeekWhileTheUpstreamIsStillLoading() {
    bytes = wav(seconds = 45)
    throttledBytesPer100Ms = 4096
    for (backBufferMs in listOf(0L, 10_000L, 30_000L, null)) {
      val cached = source().apply { uri = Uri.parse(server.url("/throttled-$backBufferMs.wav").toString()) }
      var player: ExoPlayer? = null
      try {
        instrumentation.runOnMainSync {
          val loadControl = backBufferMs?.let(::VideoPlayerLoadControl) ?: VideoPlayerLoadControl()
          player = ExoPlayer.Builder(context).setLoadControl(loadControl).build().apply {
            setMediaSource(buildExpoVideoMediaSource(context, cached))
            prepare()
            play()
          }
        }
        val activePlayer = checkNotNull(player)
        awaitReady(activePlayer)
        awaitAudioPosition(activePlayer, 3_000L..4_500L)
        val requestsBeforeBackSeek = ranges.size
        val start = SystemClock.elapsedRealtime()
        instrumentation.runOnMainSync {
          assertTrue("The stream must still be partially loaded", activePlayer.bufferedPosition < 30_000L)
          activePlayer.pause()
          activePlayer.seekTo(1_000)
          activePlayer.play()
        }
        awaitAudioPosition(activePlayer, 1_060L..1_400L)
        val backSeekMs = SystemClock.elapsedRealtime() - start
        val backRequests = ranges.size - requestsBeforeBackSeek
        val requestsBeforeColdSeek = ranges.size
        val coldStart = SystemClock.elapsedRealtime()
        instrumentation.runOnMainSync { activePlayer.seekTo(35_000) }
        awaitAudioPosition(activePlayer, 35_060L..35_500L)
        val coldSeekMs = SystemClock.elapsedRealtime() - coldStart
        val coldRequests = ranges.size - requestsBeforeColdSeek
        assertTrue("A seek to uncached audio should reach the upstream", coldRequests > 0)
        Log.i("ReaderPlaybackProof", "throttledAudio backBufferMs=${backBufferMs ?: "production"} backMs=$backSeekMs backRequests=$backRequests coldMs=$coldSeekMs coldRequests=$coldRequests pssKiB=${android.os.Debug.getPss()}")
        if (backBufferMs == null) assertEquals("A short backward seek should reuse buffered audio", 0, backRequests)
      } finally {
        instrumentation.runOnMainSync { player?.release() }
      }
    }
  }

  private fun awaitAudioPosition(player: ExoPlayer, expected: LongRange, timeoutMs: Long = 8_000) {
    val limit = SystemClock.elapsedRealtime() + timeoutMs
    do {
      var playing = false
      var position = -1L
      instrumentation.runOnMainSync {
        playing = player.isPlaying
        position = player.currentPosition
      }
      if (playing && position in expected) return
      SystemClock.sleep(10)
    } while (SystemClock.elapsedRealtime() < limit)
    fail("Audio did not advance into $expected")
  }

  private fun awaitReady(player: ExoPlayer) {
    val ready = CountDownLatch(1)
    var error: Exception? = null
    val listener = object : Player.Listener {
      override fun onPlaybackStateChanged(state: Int) { if (state == Player.STATE_READY) ready.countDown() }
      override fun onPlayerError(failure: androidx.media3.common.PlaybackException) { error = failure; ready.countDown() }
    }
    instrumentation.runOnMainSync {
      player.addListener(listener)
      if (player.playbackState == Player.STATE_READY) ready.countDown()
    }
    try { assertTrue("Player did not become ready", ready.await(15, TimeUnit.SECONDS)); error?.let { throw it } }
    finally { instrumentation.runOnMainSync { player.removeListener(listener) } }
  }

  private fun wav(seconds: Int = 8): ByteArray {
    val samples = 8000 * seconds
    return ByteBuffer.allocate(44 + samples * 2).order(ByteOrder.LITTLE_ENDIAN).apply {
      put("RIFF".toByteArray()); putInt(36 + samples * 2); put("WAVEfmt ".toByteArray())
      putInt(16); putShort(1); putShort(1); putInt(8000); putInt(16000); putShort(2); putShort(16)
      put("data".toByteArray()); putInt(samples * 2)
      repeat(samples) { putShort(0) }
    }.array()
  }

  private fun mp4(keyframeSeconds: Int = 1, bitrate: Int = 128_000, longGop: Boolean = false): ByteArray {
    val file = java.io.File(context.cacheDir, "reader-playback-fixture.mp4")
    val codec = MediaCodec.createEncoderByType("video/avc")
    val muxer = MediaMuxer(file.absolutePath, MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4)
    var muxing = false
    try {
      val width = if (longGop) 320 else 160
      val height = if (longGop) 192 else 96
      val fps = if (longGop) 24 else 10
      val seconds = if (longGop) 24 else 8
      val endFrame = seconds * fps
      val data = ByteArray(width * height * 3 / 2) { 128.toByte() }
      val noise = ByteArray(width * height)
      val random = java.util.Random(17)
      val keyframeTimes = mutableListOf<Long>()
      codec.configure(MediaFormat.createVideoFormat("video/avc", width, height).apply {
        setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatYUV420Flexible)
        setInteger(MediaFormat.KEY_BIT_RATE, bitrate)
        setInteger(MediaFormat.KEY_FRAME_RATE, fps)
        setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, keyframeSeconds)
      }, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
      codec.start()
      var frame = 0
      var track = -1
      val info = MediaCodec.BufferInfo()
      val deadline = SystemClock.elapsedRealtime() + if (longGop) 120_000L else 30_000L
      while (SystemClock.elapsedRealtime() < deadline) {
        if (frame <= endFrame) {
          val inputIndex = codec.dequeueInputBuffer(10_000)
          if (inputIndex >= 0) {
            if (longGop) {
              random.nextBytes(noise)
              noise.copyInto(data)
              // Encode the individual frame number in ten grayscale blocks across the center strip.
              for (row in height / 2 - 20 until height / 2 + 20) for (bit in 0 until 10) {
                val start = row * width + bit * width / 10
                val end = row * width + (bit + 1) * width / 10
                java.util.Arrays.fill(data, start, end, if (frame and (1 shl bit) == 0) 32.toByte() else 216.toByte())
              }
            } else {
              java.util.Arrays.fill(data, 0, width * height, (32 + frame * 2).toByte())
            }
            codec.getInputBuffer(inputIndex)!!.put(data)
            codec.queueInputBuffer(inputIndex, 0, if (frame == endFrame) 0 else data.size, frame * 1_000_000L / fps,
              if (frame == endFrame) MediaCodec.BUFFER_FLAG_END_OF_STREAM else 0)
            frame++
          }
        }
        val index = codec.dequeueOutputBuffer(info, 10_000)
        if (index == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
          track = muxer.addTrack(codec.outputFormat); muxer.start(); muxing = true
        } else if (index >= 0) {
          if (info.size > 0 && info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG == 0) {
            muxer.writeSampleData(track, codec.getOutputBuffer(index)!!, info)
            if (info.flags and MediaCodec.BUFFER_FLAG_KEY_FRAME != 0) keyframeTimes.add(info.presentationTimeUs)
          }
          codec.releaseOutputBuffer(index, false)
          if (info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM != 0) break
        }
      }
      check(muxing && frame == endFrame + 1 && info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM != 0) { "Synthetic MP4 encoder did not finish" }
      muxer.stop(); muxing = false
      if (longGop) {
        val gapUs = (keyframeTimes + seconds * 1_000_000L).zipWithNext { first, next -> next - first }.maxOrNull() ?: 0
        val measuredBitrate = file.length() * 8 / seconds
        val lateTargets = listOf(11_375_000L, 22_375_000L)
        check(lateTargets.all { target -> keyframeTimes.lastOrNull { it <= target }?.let { target - it >= 8_000_000L } == true } &&
          gapUs >= 10_000_000 && measuredBitrate >= 4_000_000) {
          "Fixture does not meet long GOP/high bitrate requirement: keyframes=$keyframeTimes gapUs=$gapUs bitrate=$measuredBitrate"
        }
        Log.i("ReaderPlaybackProof", "fixture keyframes=$keyframeTimes gapUs=$gapUs bitrate=$measuredBitrate")
      }
      return file.readBytes()
    } finally {
      codec.stop(); codec.release()
      if (muxing) muxer.stop()
      muxer.release(); file.delete()
    }
  }
}
