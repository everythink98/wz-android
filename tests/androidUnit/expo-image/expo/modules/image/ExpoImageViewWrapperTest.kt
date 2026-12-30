package expo.modules.image

import android.app.Activity
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Picture
import android.graphics.Rect
import android.graphics.drawable.BitmapDrawable
import android.graphics.drawable.ColorDrawable
import android.graphics.drawable.Drawable
import android.os.Looper
import android.widget.FrameLayout
import androidx.core.view.descendants
import com.bumptech.glide.Glide
import com.bumptech.glide.RequestBuilder
import com.bumptech.glide.RequestManager
import com.bumptech.glide.load.DataSource
import com.bumptech.glide.load.Options
import com.bumptech.glide.load.resource.SimpleResource
import com.bumptech.glide.manager.RequestTracker
import com.bumptech.glide.request.Request
import com.bumptech.glide.request.RequestOptions
import com.bumptech.glide.request.target.Target
import com.caverock.androidsvg.SVG
import com.caverock.androidsvg.renderWhileNeeded
import com.facebook.react.bridge.BridgeReactContext
import com.facebook.react.bridge.JavaOnlyMap
import com.facebook.react.uimanager.UIManagerHelper
import com.facebook.react.uimanager.events.Event
import com.facebook.react.uimanager.events.EventDispatcher
import com.facebook.react.uimanager.events.RCTModernEventEmitter
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.events.KEventEmitterWrapper
import expo.modules.kotlin.viewevent.ViewEvent
import expo.modules.image.decodedsource.DecodedModel
import expo.modules.image.events.GlideRequestListener
import expo.modules.image.okhttp.GlideUrlWrapper
import expo.modules.image.records.CachePolicy
import expo.modules.image.records.DecodedSource
import expo.modules.image.records.ImageProgressEvent
import expo.modules.image.records.SourceMap
import expo.modules.image.svg.SVGDrawableTranscoder
import expo.modules.image.svg.SVGDecoder
import expo.modules.image.svg.SVGBitmapDrawable
import expo.modules.image.svg.SvgPreview
import expo.modules.image.svg.SvgRenderDemand
import expo.modules.image.svg.renderRegion
import java.lang.ref.WeakReference
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.mockito.Mockito.*
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import org.robolectric.annotation.LooperMode

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33], manifest = Config.NONE)
@LooperMode(LooperMode.Mode.PAUSED)
class ExpoImageViewWrapperTest {
  private val activity = Robolectric.buildActivity(Activity::class.java).setup().visible()
  private lateinit var parent: FrameLayout
  private lateinit var view: ExpoImageViewWrapper
  private lateinit var requests: RequestManager

  @Before
  fun setUp() {
    val appContext = mock(AppContext::class.java)
    `when`(appContext.throwingActivity).thenReturn(activity.get())
    requests = mock(RequestManager::class.java)
    parent = FrameLayout(activity.get())
    activity.get().setContentView(parent)
    mockStatic(Glide::class.java).use { glide ->
      glide.`when`<RequestManager> { Glide.with(activity.get()) }.thenReturn(requests)
      view = ExpoImageViewWrapper(BridgeReactContext(activity.get()), appContext)
    }
    parent.addView(view, FrameLayout.LayoutParams(100, 100))
    shadowOf(Looper.getMainLooper()).idle()
    view.layout(0, 0, 100, 100)
    shadowOf(Looper.getMainLooper()).idle()
    assertTrue(view.isAttachedToWindow)
    clearInvocations(requests)
  }

  @After
  fun tearDown() {
    if (::view.isInitialized) view.onViewDestroys()
    if (::parent.isInitialized) parent.removeAllViews()
    shadowOf(Looper.getMainLooper()).idle()
    activity.pause().stop().destroy()
  }

  @Suppress("UNCHECKED_CAST")
  private fun drawableBuilder(
    options: Options? = null,
    onTarget: ((Target<Drawable>) -> Unit)? = null
  ): RequestBuilder<Drawable> {
    val builder = mock(RequestBuilder::class.java, RETURNS_SELF) as RequestBuilder<Drawable>
    `when`(requests.asDrawable()).thenReturn(builder)
    if (options != null) {
      doAnswer {
        options.putAll(it.getArgument<RequestOptions>(0).options)
        builder
      }.`when`(builder).apply(any(RequestOptions::class.java))
    }
    if (onTarget != null) {
      doAnswer {
        it.getArgument<Target<Drawable>>(0).also(onTarget)
      }.`when`(builder).into(any<Target<Drawable>>())
    }
    return builder
  }

  private fun observeViewEvents(receive: (String, Any?) -> Unit) =
    mockConstruction(ViewEvent::class.java) { event, construction ->
      val name = construction.arguments()[0] as String
      @Suppress("UNCHECKED_CAST")
      val callback = event as ViewEvent<Any?>
      doAnswer {
        receive(name, it.getArgument(0))
        null
      }.`when`(callback).invoke(any())
    }

  @Test
  fun originalAnimationIsAvailableAlongsideTheBitmapOnlyForBoundedOptedInImages() {
    val css = """<style>@keyframes pulse { to { opacity:0 } } rect { animation:pulse 2s infinite }</style>"""
    val smil = """<animateTransform attributeName="transform" type="rotate" from="0" to="90" dur="1s"/>"""
    fun document(child: String) =
      """<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10">$child<rect width="10" height="10"/></svg>"""
    fun animation(xml: String, collect: Boolean): String? {
      val options = Options().set(CustomOptions.collectSvgAnimation, collect)
      val decoded = SVGDecoder().decode(xml.byteInputStream(), 100, 100, options)!!
      @Suppress("UNCHECKED_CAST")
      val resource = SVGDrawableTranscoder(activity.get()).transcode(
        decoded as com.bumptech.glide.load.engine.Resource<SVG?>, options
      )!!
      return try {
        val bitmap = resource.get() as SVGBitmapDrawable
        assertEquals(100, bitmap.bitmap.width)
        bitmap.animation
      } finally {
        resource.recycle()
      }
    }
    assertEquals(document(css), animation(document(css), true))
    assertEquals(document(smil), animation(document(smil), true))
    assertNull(animation(document(css), false))
    assertNull(animation(document(""), true))
    assertNull(animation(document(css + "<!--" + " ".repeat(1024 * 1024) + "-->"), true))
  }

  @Test
  fun aRetiredBodyRequestNeverPublishesAnSvgBitmapEvenIfTheSameViewIsReused() {
    verifyRenderLifetime(collect = true, cache = CachePolicy.DISK)
  }

  @Test
  fun aRetiredAvatarStopsRenderingButReentryCanHitGlidesMemoryCache() {
    verifyRenderLifetime(collect = false, cache = CachePolicy.MEMORY_AND_DISK)
  }

  private fun verifyRenderLifetime(collect: Boolean, cache: CachePolicy) {
    val captured = Options()
    drawableBuilder(captured)
    view.collectSvgAnimation = collect
    view.cachePolicy = cache
    val source = SourceMap(uri = "https://example.invalid/avatar")
    fun start(): Options {
      mockConstruction(ViewEvent::class.java).use {
        view.sources = listOf(source)
        view.rerenderIfNeeded(force = true)
      }
      return Options().apply { putAll(captured) }
    }
    val original = start()
    assertEquals(collect, original.get(CustomOptions.collectSvgAnimation) == true)
    view.sources = emptyList()
    view.rerenderIfNeeded(force = true)
    val current = start()
    if (!collect) {
      assertEquals("Glide memory lookups compare Options", original, current)
      assertEquals(original.hashCode(), current.hashCode())
    }
    val transcoder = SVGDrawableTranscoder(activity.get())
    fun render(options: Options) = transcoder.transcode(
      SimpleResource(SVG.getFromString("""<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="8" height="8"/></svg>""")),
      options
    )
    assertNull("A recycled view must retire its original render", render(original))
    requireNotNull(render(current)).recycle()
    view.onViewDestroys()
    assertNull("Destroying the last viewer must retire the render", render(current))
  }

  @Test
  fun recyclingClearsAnAlreadyRunningResizeBeforeRetiringItsDemand() {
    val running = mock(Request::class.java)
    `when`(running.isRunning).thenReturn(true)
    val targets = mutableListOf<Target<Drawable>>()
    val options = Options()
    drawableBuilder(options) { target ->
      targets.add(target)
      if (targets.size == 1) target.onResourceReady(ColorDrawable(Color.RED), null)
      else target.setRequest(running)
    }
    mockConstruction(ViewEvent::class.java).use {
      view.recyclingKey = "first"
      view.sources = listOf(SourceMap(uri = "https://example.invalid/old.svg"))
      view.rerenderIfNeeded()
      shadowOf(Looper.getMainLooper()).idle()
      view.layoutParams = FrameLayout.LayoutParams(200, 200)
      view.layout(0, 0, 200, 200)
      shadowOf(Looper.getMainLooper()).idle()
      assertEquals(2, targets.size)
      val resize = targets[1]
      val demand = requireNotNull(options.get(SvgRenderDemand.option))
      var clearedWhileLive = false
      doAnswer {
        clearedWhileLive = !demand.isRetired
        resize.setRequest(null)
        null
      }.`when`(requests).clear(resize)
      view.recyclingKey = "next"
      view.sources = listOf(SourceMap(uri = "https://example.invalid/next.svg"))
      view.rerenderIfNeeded()
      assertTrue("the resize must leave Glide before retirement", clearedWhileLive)
      assertTrue(demand.isRetired)
    }
  }

  @Test
  fun droppedViewsLeaveUnfinishedGlideJobsBeforeTheExitTransitionEnds() = checkDroppedLoad(false)

  @Test
  fun aDisplayedPlaceholderDoesNotKeepTheRunningMainRequestAlive() = checkDroppedLoad(true)

  @Test
  fun aPausedLoadCannotResumeOnTheOutgoingScreen() = checkDroppedLoad(false, paused = true)

  private fun checkDroppedLoad(placeholder: Boolean, paused: Boolean = false) {
    val request = mock(Request::class.java)
    `when`(request.isRunning).thenReturn(!paused)
    val tracker = RequestTracker()
    if (paused) tracker.pauseRequests()
    lateinit var pending: Target<Drawable>
    val builder = drawableBuilder { target ->
      pending = target
      pending.setRequest(request)
      tracker.runRequest(request)
    }
    mockConstruction(ViewEvent::class.java).use {
      view.sources = listOf(SourceMap(uri = "https://example.invalid/avatar"))
      view.rerenderIfNeeded()
      if (placeholder) {
        val thumbnail = ColorDrawable(Color.GREEN)
        view.onResourceReady(pending as ImageViewWrapperTarget, thumbnail, isPlaceholder = true)
        shadowOf(Looper.getMainLooper()).idle()
        assertSame(thumbnail, displayedDrawable())
      }
      doAnswer {
        tracker.clearAndRemove(request)
        pending.onLoadCleared(null)
        pending.setRequest(null)
        null
      }.`when`(requests).clear(pending)
      view.layout(0, 0, 200, 200)
      view.retirePendingLoads()
      shadowOf(Looper.getMainLooper()).idle()
      assertTrue(view.isAttachedToWindow)
      if (paused) {
        tracker.resumeRequests()
        verify(request, never()).begin()
      }
      verify(requests).clear(pending)
      // The outgoing screen can still be laid out while Android retains it for the transition.
      view.layoutParams = FrameLayout.LayoutParams(240, 240)
      view.layout(0, 0, 240, 240)
      shadowOf(Looper.getMainLooper()).idle()
      verify(builder, times(1)).into(any<Target<Drawable>>())
      view.onViewDestroys()
    }
  }

  @Test
  fun clearingOneReaderDoesNotCancelTheSharedGlideRenderOrReviveItOnReentry() {
    fun acquire(model: String = "shared.svg") = SvgRenderDemand.acquire(model, 108, 108, false, false)
    val first = acquire()
    val second = acquire(String("shared.svg".toCharArray()))
    val options = Options().set(SvgRenderDemand.option, first)
    val preview = Options().set(SvgRenderDemand.option, second).set(CustomOptions.svgPreview, true)
    val document = SVG.getFromString("""<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8">
      <g><rect width="8" height="8" fill="blue"/></g></svg>""")
    val transcoder = SVGDrawableTranscoder(activity.get())
    fun render(config: Options) = transcoder.transcode(SimpleResource(document), config)
    first.release()
    requireNotNull(render(options)).recycle()
    requireNotNull(render(preview)).recycle()
    second.release()
    val returning = acquire()
    try {
      assertNull(render(options))
      assertNull(render(preview))
      requireNotNull(render(Options().set(SvgRenderDemand.option, returning))).recycle()
    } finally {
      returning.release()
    }
  }

  @Test
  fun keepingAnAvatarVisibleDoesNotKeepBodyOrPreviewRendersAlive() {
    val avatar = SvgRenderDemand.acquire("shared", 108, 108, false, false)
    val body = SvgRenderDemand.acquire("shared", 756, 756, true, false)
    val preview = SvgRenderDemand.acquire("shared", 756, 756, true, true)
    body.release()
    assertTrue(body.isRetired)
    assertFalse(preview.isRetired)
    preview.release()
    assertTrue(preview.isRetired)
    assertFalse(avatar.isRetired)
    avatar.release()
  }

  @Test
  @GraphicsMode(GraphicsMode.Mode.NATIVE)
  fun cancellationInterruptsNestedSvgDrawingAndLeavesTheDocumentReusable() {
    val svg = SVG.getFromString("""<svg xmlns="http://www.w3.org/2000/svg" width="20" height="10">
      <g><g><rect width="10" height="10" fill="red"/><rect x="10" width="10" height="10" fill="blue"/></g></g>
    </svg>""")
    val bitmap = Bitmap.createBitmap(20, 10, Bitmap.Config.ARGB_8888)
    val canvas = Canvas(bitmap)
    val output = svg.renderWhileNeeded({ bitmap.getPixel(2, 2) != Color.RED }) {
      svg.renderToCanvas(canvas)
      bitmap
    }
    assertNull(output)
    assertEquals(Color.RED, bitmap.getPixel(2, 2))
    assertEquals(Color.TRANSPARENT, bitmap.getPixel(12, 2))
    svg.renderToCanvas(Canvas(bitmap))
    assertEquals(Color.BLUE, bitmap.getPixel(12, 2))
    var reads = 0
    assertNull(svg.renderWhileNeeded({ ++reads <= 5 }) { svg.renderToPicture() })
  }

  @Test
  fun scrollingImagesRasterizeSvgEvenInASmallHardwareAcceleratedView() {
    val body = spy(view)
    doReturn(true).`when`(body).isHardwareAccelerated
    val options = Options()
    drawableBuilder(options)
    mockConstruction(ViewEvent::class.java).use {
      body.sources = listOf(DecodedSource(ColorDrawable(Color.RED)))
      body.rerenderIfNeeded()
    }
    val svg = SVG.getFromString(
      """<svg xmlns="http://www.w3.org/2000/svg" width="288" height="216" viewBox="0 0 720 540">
        <rect width="720" height="540" fill="blue"/>
      </svg>"""
    )
    val result = SVGDrawableTranscoder(activity.get()).transcode(SimpleResource(svg), options)!!
    try {
      val drawable = result.get()
      assertTrue("Scrolling must not replay SVG commands on the display thread", drawable is BitmapDrawable)
      assertEquals(288, (drawable as BitmapDrawable).bitmap.width)
      assertEquals(720, (drawable as SVGBitmapDrawable).svgIntrinsicWidth)
      drawable.preview = SvgPreview(scale = 2.0)
      assertNull("A scrolling image must never retain vector detail", drawable.preview)
    } finally {
      result.recycle()
    }
  }

  @Test
  fun directGlideLoadsUseBoundedBitmapsAndPreserveTheOriginalSize() {
    val svg = SVG.getFromString(
      """<svg xmlns="http://www.w3.org/2000/svg" width="4096" height="2048" viewBox="0 0 4096 2048">
        <path d="M0 0H2048V2048H0Z" fill="red"/>
      </svg>""".trimIndent()
    )
    val source = SimpleResource(svg)
    val transcoder = SVGDrawableTranscoder(activity.get())
    // Direct Glide loads (share assets, prefetch and placeholders) have no view props.
    val body = transcoder.transcode(source, Options())!!
    try {
      val drawable = body.get()
      assertTrue("A scrolling SVG must draw from a bitmap", drawable is BitmapDrawable)
      val bitmap = (drawable as BitmapDrawable).bitmap
      assertEquals(2048, bitmap.width)
      assertEquals(1024, bitmap.height)
      assertEquals(4096, (drawable as SVGBitmapDrawable).svgIntrinsicWidth)
      assertEquals(2048, drawable.svgIntrinsicHeight)
      assertTrue(body.size >= bitmap.byteCount)
      assertNotSame(drawable, body.get())
    } finally {
      body.recycle()
    }
  }

  @Test
  @GraphicsMode(GraphicsMode.Mode.NATIVE)
  fun zoomedSvgRasterizesOnlyTheVisibleAreaWithinTheSamePixelBudget() {
    val picture = Picture()
    val canvas = picture.beginRecording(1080, 810)
    canvas.drawRect(405f, 150f, 540f, 405f, Paint().apply { color = Color.BLUE })
    picture.endRecording()
    assertNull(renderRegion(picture, SvgPreview(scale = 2.0, x = Double.NaN)))
    assertNull(renderRegion(picture, SvgPreview(scale = 2.0, y = Double.POSITIVE_INFINITY)))
    val region = checkNotNull(renderRegion(picture, SvgPreview(scale = 4.0, x = 0.25, width = 0.25, height = 0.5)))
    assertEquals(1080, region.width)
    assertEquals(1620, region.height)
    assertEquals(Color.TRANSPARENT, region.getPixel(270, 810))
    assertEquals(Color.TRANSPARENT, region.getPixel(810, 270))
    assertEquals(Color.BLUE, region.getPixel(810, 810))
    region.recycle()
    val capped = checkNotNull(renderRegion(picture, SvgPreview(scale = 40.0)))
    assertEquals(2048, capped.width)
    assertEquals(1536, capped.height)
    capped.recycle()
  }

  @Test
  fun zoomChangesOnlyTheDisplayedSvgWithoutStartingAnotherRequest() {
    val svg = SVG.getFromString(
      """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100" width="200" height="100">
        <path d="M0 0H100V100H0Z" fill="red"/>
      </svg>"""
    )
    val options = Options()
    var target: Target<Drawable>? = null
    val request = drawableBuilder(options) { target = it }
    mockConstruction(ViewEvent::class.java).use {
      view.svgPreview = SvgPreview()
      view.sources = listOf(DecodedSource(ColorDrawable(Color.RED)))
      view.rerenderIfNeeded()
      val preview = SVGDrawableTranscoder(activity.get()).transcode(SimpleResource(svg), options)!!
      try {
        val drawable = preview.get() as SVGBitmapDrawable
        val other = preview.get() as SVGBitmapDrawable
        // A gesture can settle before the image arrives.
        view.svgPreview = SvgPreview(scale = 2.0, x = 0.5, width = 0.5)
        view.rerenderIfNeeded()
        checkNotNull(target).onResourceReady(drawable, null)
        shadowOf(Looper.getMainLooper()).idle()
        assertSame(drawable, displayedDrawable())
        val canvas = mock(Canvas::class.java)
        drawable.draw(canvas)
        verify(canvas, never()).drawPicture(any(Picture::class.java), any(Rect::class.java))
        assertEquals(view.svgPreview, drawable.preview)
        assertNull(other.preview)

        view.svgPreview = SvgPreview()
        view.rerenderIfNeeded()
        drawable.draw(canvas)
        verify(canvas, never()).drawPicture(any(Picture::class.java), any(Rect::class.java))
        assertEquals(SvgPreview(), drawable.preview)
        verify(request, times(1)).into(any<Target<Drawable>>())
      } finally {
        view.onViewDestroys()
        preview.recycle()
      }
    }
  }

  @Test
  fun networkProgressBelongsOnlyToTheCurrentAttemptEvenWhenGlideKeysMatch() {
    val builder = drawableBuilder()
    lateinit var selected: GlideUrlWrapper
    doAnswer {
      selected = it.getArgument(0)
      builder
    }.`when`(builder).load(any<Any>())
    fun load(path: String, trace: String): GlideUrlWrapper {
      view.recyclingKey = path
      view.sources = listOf(SourceMap(uri = "https://example.invalid/$path", headers = mapOf("X-WZ-Image-Trace" to trace)))
      view.rerenderIfNeeded()
      return selected
    }
    val events = mutableListOf<Int>()
    val loop = shadowOf(Looper.getMainLooper())
    fun recordProgress() = observeViewEvents { name, payload ->
      if (name == "onProgress") events.add((payload as ImageProgressEvent).loaded)
    }
    // ViewEvent is created on the calling thread. Observe both direct and posted delivery.
    fun progress(model: GlideUrlWrapper, loaded: Long) {
      CompletableFuture.runAsync {
        recordProgress().use { requireNotNull(model.progressListener).onProgress(loaded, 100, false) }
      }.get(5, TimeUnit.SECONDS)
    }
    recordProgress().use {
      val first = load("photo", "first")
      progress(first, 5)
      loop.idle()
      assertEquals(listOf(5), events)
      val retry = load("photo", "retry")
      assertEquals("retry diagnostics must not split the Glide key", first, retry)
      progress(first, 90)
      progress(retry, 1)
      loop.idle()
      val next = load("other", "next")
      progress(retry, 80)
      progress(next, 2)
      loop.idle()
      progress(next, 3)
      view.retirePendingLoads()
      progress(next, 4)
      loop.idle()
      assertEquals(listOf(5, 1, 2), events)
    }
  }

  @Test
  fun progressCanCoalesceToTheLatestPayloadWhileLifecycleEventsStayOrdered() {
    val keys = mutableMapOf<String, Any?>()
    mockConstruction(ViewEvent::class.java) { _, call ->
      keys[call.arguments()[0] as String] = call.arguments()[2]
    }.use { listOf(view.onProgress, view.onLoadStart, view.onLoad, view.onError, view.onDisplay) }
    for (name in listOf("onLoadStart", "onLoad", "onError", "onDisplay")) {
      assertNull("load boundaries must remain independent queue entries", keys.getValue(name))
    }
    @Suppress("UNCHECKED_CAST")
    val key = requireNotNull(keys["onProgress"]) as (ImageProgressEvent) -> Short

    val events = mutableListOf<Event<*>>()
    val dispatcher = mock(EventDispatcher::class.java) { call ->
      events.add(call.getArgument(0))
      null
    }
    val context = BridgeReactContext(activity.get())
    val emitter = KEventEmitterWrapper(mock(expo.modules.core.interfaces.services.EventEmitter::class.java),
      WeakReference(context))
    fun progress(loaded: Int): Event<*> {
      emitter.emit(view.id, "onProgress", JavaOnlyMap.of("loaded", loaded), key(ImageProgressEvent(loaded, 100)))
      return events.removeAt(0)
    }
    mockStatic(UIManagerHelper::class.java).use { managers ->
      managers.`when`<EventDispatcher> { UIManagerHelper.getEventDispatcher(context) }.thenReturn(dispatcher)
      val first = progress(10)
      shadowOf(Looper.getMainLooper()).idleFor(java.time.Duration.ofMillis(1))
      val latest = progress(90)
      assertTrue(first.canCoalesce())
      assertEquals(first.getCoalescingKey(), latest.getCoalescingKey())
      val event = requireNotNull(first.coalesce(latest))
      val received = mock(RCTModernEventEmitter::class.java)
      event.dispatchModern(received)
      @Suppress("DEPRECATION")
      verify(received).receiveEvent(view.id, "topProgress", JavaOnlyMap.of("loaded", 90))
    }
  }

  @Test
  fun clearingTheSourceDuringResizeReleasesThePreviousGlideTargetOnce() {
    lateinit var active: Target<Drawable>
    drawableBuilder { active = it }
    mockConstruction(ViewEvent::class.java).use {
      view.sources = listOf(SourceMap(uri = "https://example.invalid/old"))
      view.rerenderIfNeeded()
      clearInvocations(requests)
      view.sources = emptyList()
      view.layout(0, 0, 200, 200)
      view.layout(0, 0, 300, 300)
      view.layout(0, 0, 200, 200)
      verifyNoInteractions(requests)
      shadowOf(Looper.getMainLooper()).idle()
      verify(requests).clear(active)
    }
  }

  @Test
  fun resizeSubmitsOnlyTheLatestDimensionsToGlide() {
    val sizes = mutableListOf<Pair<Int, Int>>()
    drawableBuilder { target -> target.getSize { width, height -> sizes += width to height } }
    mockConstruction(ViewEvent::class.java).use {
      view.recyclingKey = "first"
      view.sources = listOf(SourceMap(uri = "https://example.invalid/resize"))
      view.rerenderIfNeeded()
      assertEquals(listOf(100 to 100), sizes)
      sizes.clear()
      for ((width, height) in listOf(200 to 120, 300 to 240, 420 to 280)) {
        view.layoutParams = FrameLayout.LayoutParams(width, height)
        view.layout(0, 0, width, height)
      }
      assertTrue(sizes.isEmpty())
      shadowOf(Looper.getMainLooper()).idle()
      assertEquals(listOf(420 to 280), sizes)

      // Both an owner change and destruction retire work for a real, bound image.
      sizes.clear()
      view.layoutParams = FrameLayout.LayoutParams(240, 240)
      view.layout(0, 0, 240, 240)
      view.recyclingKey = "next"
      view.rerenderIfNeeded()
      shadowOf(Looper.getMainLooper()).idle()
      assertTrue("resize from a previous owner started a load", sizes.isEmpty())

      view.layoutParams = FrameLayout.LayoutParams(360, 360)
      view.layout(0, 0, 360, 360)
      view.onViewDestroys()
      shadowOf(Looper.getMainLooper()).idle()
      assertTrue("a destroyed view started a load", sizes.isEmpty())
    }
  }

  @Test
  fun detachedViewsDoNotRunQueuedResizeWork() {
    val sizes = mutableListOf<Pair<Int, Int>>()
    drawableBuilder { target -> target.getSize { width, height -> sizes += width to height } }
    mockConstruction(ViewEvent::class.java).use {
      view.sources = listOf(SourceMap(uri = "https://example.invalid/resize"))
      view.layoutParams = FrameLayout.LayoutParams(200, 200)
      view.layout(0, 0, 200, 200)
      parent.removeView(view)
      shadowOf(Looper.getMainLooper()).idle()
      assertTrue("the detached view must not start a load", sizes.isEmpty())
      parent.addView(view, FrameLayout.LayoutParams(200, 200))
      shadowOf(Looper.getMainLooper()).idle()
      assertEquals(listOf(200 to 200), sizes)
    }
  }

  @Test
  fun aRecycledViewPublishesOnlyTheLastSynchronousCacheHit() {
    val first = ColorDrawable(Color.RED)
    val last = ColorDrawable(Color.BLUE)
    var displays = 0
    drawableBuilder { target ->
      val request = mock(Request::class.java)
      `when`(request.isComplete).thenReturn(true)
      target.setRequest(request)
      target.onResourceReady((view.sources.single() as DecodedSource).drawable, null)
    }
    observeViewEvents { name, payload ->
      if (name == "onDisplay" && payload == Unit) displays++
    }.use {
      for (drawable in listOf(first, last)) {
        view.recyclingKey = drawable.toString()
        view.sources = listOf(DecodedSource(drawable))
        view.rerenderIfNeeded()
      }
      shadowOf(Looper.getMainLooper()).idle()
      assertSame(last, displayedDrawable())
      assertEquals(1, displays)
      clearInvocations(requests)
      view.retirePendingLoads()
      verifyNoInteractions(requests)
      assertSame(last, displayedDrawable())
    }
  }

  @Test
  fun queuedLoadAndErrorEventsBelongOnlyToTheirOriginalViewBinding() {
    `when`(view.appContext.mainQueue).thenReturn(CoroutineScope(Dispatchers.Main))
    val target = ImageViewWrapperTarget(WeakReference(view))
    val listener = GlideRequestListener(WeakReference(view))
    val resource = ColorDrawable(Color.RED)
    val model = DecodedModel(resource)
    val events = mutableListOf<String>()
    observeViewEvents { name, _ -> events.add(name) }.use {
      listener.onLoadFailed(null, model, target, true)
      shadowOf(Looper.getMainLooper()).idle()
      listener.onResourceReady(resource, model, target, DataSource.MEMORY_CACHE, true)
      shadowOf(Looper.getMainLooper()).idle()
      assertEquals(listOf("onError", "onLoad"), events)
      events.clear()
      listener.onResourceReady(resource, model, target, DataSource.MEMORY_CACHE, true)
      view.sources = emptyList()
      view.rerenderIfNeeded()
      listener.onLoadFailed(null, model, target, true)
      view.retirePendingLoads()
      shadowOf(Looper.getMainLooper()).idle()
      assertTrue("obsolete callbacks leaked: $events", events.isEmpty())
    }
  }

  @Test
  fun droppingAViewDiscardsQueuedPixelsButKeepsItsLastDisplayedFrame() {
    mockConstruction(ViewEvent::class.java).use {
      val first = ColorDrawable(Color.RED)
      view.onResourceReady(ImageViewWrapperTarget(WeakReference(view)), first)
      shadowOf(Looper.getMainLooper()).idle()
      view.onResourceReady(ImageViewWrapperTarget(WeakReference(view)), ColorDrawable(Color.BLUE))
      view.retirePendingLoads()
      shadowOf(Looper.getMainLooper()).idle()
      assertSame(first, displayedDrawable())
      view.onViewDestroys()
      assertTrue(imageViews().all { it.drawable == null })
    }
  }

  @Test
  fun zoomReusesAPhotoAndChangingItsSourceSupersedesAnOldResize() {
    val first = ColorDrawable(Color.RED)
    val second = ColorDrawable(Color.BLUE)
    val requested = mutableListOf<Drawable>()
    val targets = mutableListOf<Target<Drawable>>()
    val events = mutableListOf<String>()
    // Control only Glide's load completion and the external JS event sink. The wrapper chooses
    // sources/targets, queues the display, clears the previous image and renders real Drawables.
    lateinit var selected: Drawable
    val request = drawableBuilder { target ->
      requested.add(selected)
      targets.add(target)
      target.onResourceReady(selected, null)
    }
    doAnswer {
      selected = it.getArgument<DecodedModel>(0).drawable
      request
    }.`when`(request).load(any<Any>())
    observeViewEvents { name, payload ->
      if (payload == Unit) events.add(name)
    }.use {
      view.recyclingKey = "consumer-a"
      view.sources = listOf(DecodedSource(first))
      view.rerenderIfNeeded()
      shadowOf(Looper.getMainLooper()).idle()
      assertSame(first, displayedDrawable())
      assertEquals(listOf("onLoadStart", "onDisplay"), events)

      for (preview in listOf(SvgPreview(scale = 2.0, x = 0.5, width = 0.5), SvgPreview(), null)) {
        view.svgPreview = preview
        view.rerenderIfNeeded()
        shadowOf(Looper.getMainLooper()).idle()
      }
      assertEquals(listOf(first), requested)
      assertSame(first, displayedDrawable())

      view.layoutParams = FrameLayout.LayoutParams(200, 200)
      view.layout(0, 0, 200, 200)
      view.sources = listOf(DecodedSource(second))
      view.rerenderIfNeeded()
      assertEquals(listOf(first, second), requested)
      val currentTarget = targets.last()
      clearInvocations(requests)
      shadowOf(Looper.getMainLooper()).idle()

      assertEquals("old resize must not restart the new source", listOf(first, second), requested)
      verify(requests, never()).clear(currentTarget)
      assertEquals(listOf("onLoadStart", "onDisplay", "onLoadStart", "onDisplay"), events)
      assertSame(second, displayedDrawable())

      // Rewrapping an unchanged source must not discard a legitimate size update.
      requested.clear()
      events.clear()
      view.layoutParams = FrameLayout.LayoutParams(300, 300)
      view.layout(0, 0, 300, 300)
      view.sources = listOf(DecodedSource(second))
      view.rerenderIfNeeded()
      assertTrue(requested.isEmpty())
      shadowOf(Looper.getMainLooper()).idle()
      assertEquals(listOf(second), requested)
      assertEquals(listOf("onLoadStart", "onDisplay"), events)
      assertSame(second, displayedDrawable())
    }
  }

  @Test
  fun loadingAndDestroyingOneImageKeepsOnlyItsNativeImageView() {
    val drawable = ColorDrawable(Color.RED)
    view.svgPreview = SvgPreview()
    view.transition = expo.modules.image.records.ImageTransition(duration = 100)
    lateinit var target: Target<Drawable>
    drawableBuilder {
      target = it
      it.onResourceReady(drawable, null)
    }
    mockConstruction(ViewEvent::class.java).use {
      view.sources = listOf(DecodedSource(drawable))
      view.rerenderIfNeeded()
      shadowOf(Looper.getMainLooper()).idleFor(java.time.Duration.ofMillis(200))
    }
    assertSame(drawable, displayedDrawable())
    assertEquals(1f, imageViews().single().alpha)
    clearInvocations(requests)
    view.onViewDestroys()
    verify(requests).clear(target)
    assertTrue(imageViews().all { it.drawable == null })
  }

  @Test
  fun overlappingTransitionsKeepAtMostTwoImageViewsAndReleaseAllPixels() {
    val first = ImageViewWrapperTarget(WeakReference(view))
    val second = ImageViewWrapperTarget(WeakReference(view))
    val a = ColorDrawable(Color.RED)
    val b = ColorDrawable(Color.BLUE)
    val c = ColorDrawable(Color.GREEN)
    val loop = shadowOf(Looper.getMainLooper())
    view.transition = expo.modules.image.records.ImageTransition(duration = 100)
    view.onResourceReady(first, a)
    loop.idleFor(java.time.Duration.ofMillis(200))
    assertSame(a, imageViews().single().drawable)
    // The registered Activity can disappear after construction while the delivery is queued.
    `when`(view.appContext.throwingActivity).thenCallRealMethod()
    view.onResourceReady(second, b)
    loop.idleFor(java.time.Duration.ofMillis(20))
    val during = imageViews()
    assertTrue(during.size in 1..2)
    assertTrue(during.any { it.drawable === b })
    clearInvocations(requests)
    view.onResourceReady(first, c)
    loop.idleFor(java.time.Duration.ofMillis(220))
    assertTrue("transition allocated another image view", during.containsAll(imageViews()))
    assertSame(c, displayedDrawable())
    verify(requests, never()).clear(first)
    view.onViewDestroys()
    assertTrue(imageViews().all { it.drawable == null })
  }

  private fun imageViews() = view.descendants.filterIsInstance<ExpoImageView>().toList()

  private fun displayedDrawable(): Drawable = imageViews().mapNotNull { it.drawable }.single()
}
