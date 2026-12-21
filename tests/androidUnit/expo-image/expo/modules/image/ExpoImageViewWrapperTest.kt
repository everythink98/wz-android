package expo.modules.image

import android.app.Activity
import android.graphics.Color
import android.graphics.drawable.BitmapDrawable
import android.graphics.drawable.ColorDrawable
import android.graphics.drawable.Drawable
import android.graphics.drawable.PictureDrawable
import android.os.Looper
import android.widget.FrameLayout
import com.bumptech.glide.RequestBuilder
import com.bumptech.glide.RequestManager
import com.bumptech.glide.load.Options
import com.bumptech.glide.load.resource.SimpleResource
import com.bumptech.glide.request.target.Target
import com.caverock.androidsvg.SVG
import com.facebook.react.bridge.BridgeReactContext
import com.facebook.react.bridge.WritableMap
import com.facebook.react.uimanager.events.Event
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.viewevent.ViewEvent
import expo.modules.image.decodedsource.DecodedModel
import expo.modules.image.records.DecodedSource
import expo.modules.image.records.ImageProgressEvent
import expo.modules.image.svg.SVGDrawableTranscoder
import expo.modules.image.svg.SVGIntrinsicSize
import java.lang.ref.WeakReference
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
    setCache("requestManager", requests)
    setCache("appContextRef", WeakReference(appContext))
    setCache("activityRef", WeakReference(activity.get()))
    parent = FrameLayout(activity.get())
    activity.get().setContentView(parent)
    view = ExpoImageViewWrapper(BridgeReactContext(activity.get()), appContext)
    parent.addView(view, FrameLayout.LayoutParams(100, 100))
    shadowOf(Looper.getMainLooper()).idle()
    view.layout(0, 0, 100, 100)
    shadowOf(Looper.getMainLooper()).idle()
    assertTrue(view.isAttachedToWindow)
    clearInvocations(requests)
  }

  @After
  fun tearDown() {
    if (::parent.isInitialized) parent.removeAllViews()
    shadowOf(Looper.getMainLooper()).idle()
    activity.pause().stop().destroy()
    setCache("requestManager", null)
    setCache("appContextRef", WeakReference<AppContext>(null))
    setCache("activityRef", WeakReference<Activity>(null))
  }

  @Test
  fun scrollingSvgUsesABoundedBitmapAndFullPreviewKeepsAVector() {
    val svg = SVG.getFromString(
      """<svg xmlns="http://www.w3.org/2000/svg" width="4096" height="2048" viewBox="0 0 4096 2048">
        <path d="M0 0H2048V2048H0Z" fill="red"/>
      </svg>""".trimIndent()
    )
    val source = SimpleResource(svg)
    val transcoder = SVGDrawableTranscoder(activity.get())
    val options = Options().set(CustomOptions.rasterizeSvg, true)
    val body = transcoder.transcode(source, options)
    try {
      val drawable = body.get()
      assertTrue("A scrolling SVG must draw from a bitmap", drawable is BitmapDrawable)
      val bitmap = (drawable as BitmapDrawable).bitmap
      assertEquals(2048, bitmap.width)
      assertEquals(1024, bitmap.height)
      assertEquals(4096, (drawable as SVGIntrinsicSize).svgIntrinsicWidth)
      assertEquals(2048, drawable.svgIntrinsicHeight)
      assertTrue(body.size >= bitmap.byteCount)
      assertNotSame(drawable, body.get())
    } finally {
      body.recycle()
    }
    assertTrue(transcoder.transcode(source, Options()).get() is PictureDrawable)
  }

  @Test
  fun progressCanCoalesceToTheLatestPayloadWhileLifecycleEventsStayOrdered() {
    val field = ViewEvent::class.java.getDeclaredField("coalescingKey").apply { isAccessible = true }
    @Suppress("UNCHECKED_CAST")
    val key = field.get(view.onProgress) as ((ImageProgressEvent) -> Short)?
    assertNotNull("progress bursts must opt into RN's frame queue coalescing", key)
    val coalescingKey = requireNotNull(key).invoke(ImageProgressEvent(10, 100))
    for (callback in listOf(view.onLoadStart, view.onLoad, view.onError, view.onDisplay)) {
      assertNull("load boundaries must remain independent queue entries", field.get(callback))
    }

    val eventClass = Class.forName("expo.modules.kotlin.events.KEventEmitterWrapper\$UIEvent")
    val constructor = eventClass.declaredConstructors.single().apply { isAccessible = true }
    val firstData = mock(WritableMap::class.java)
    val latestData = mock(WritableMap::class.java)
    val first = constructor.newInstance(1, view.id, "onProgress", firstData, coalescingKey) as Event<*>
    shadowOf(Looper.getMainLooper()).idleFor(java.time.Duration.ofMillis(1))
    val latest = constructor.newInstance(1, view.id, "onProgress", latestData, coalescingKey) as Event<*>
    assertTrue(first.canCoalesce())
    assertEquals(first.getCoalescingKey(), latest.getCoalescingKey())
    assertEquals("topProgress", latest.eventName)
    assertSame(latest, first.coalesce(latest))
    val eventData = eventClass.getDeclaredMethod("getEventData").apply { isAccessible = true }
    assertSame(latestData, eventData.invoke(latest))
    for (name in listOf("onLoadStart", "onLoad", "onError", "onDisplay")) {
      val boundary = constructor.newInstance(1, view.id, name, null, null) as Event<*>
      assertFalse(boundary.canCoalesce())
    }
  }

  @Test
  fun resizeWaitsForTheCallbackStackAndOnlyTheLatestSizeRuns() {
    view.layout(0, 0, 200, 200)
    view.layout(0, 0, 300, 300)
    view.layout(0, 0, 200, 200)
    verifyNoInteractions(requests)
    shadowOf(Looper.getMainLooper()).idle()
    // An empty source clears the two real wrapper targets when rerenderIfNeeded runs.
    verify(requests, times(2)).clear(any(Target::class.java))
    verifyNoMoreInteractions(requests)
  }

  @Test
  fun detachedViewsDoNotRunQueuedResizeWork() {
    view.layoutParams = FrameLayout.LayoutParams(200, 200)
    view.layout(0, 0, 200, 200)
    parent.removeView(view)
    shadowOf(Looper.getMainLooper()).idle()
    verifyNoInteractions(requests)
    parent.addView(view, FrameLayout.LayoutParams(200, 200))
    shadowOf(Looper.getMainLooper()).idle()
    assertEquals(200, view.width)
    assertEquals(200, view.height)
    verify(requests, times(2)).clear(any(Target::class.java))
  }

  @Test
  fun destroyedViewsDoNotRestartQueuedResizeWork() {
    view.layout(0, 0, 200, 200)
    view.onViewDestroys()
    clearInvocations(requests)
    shadowOf(Looper.getMainLooper()).idle()
    verifyNoInteractions(requests)
  }

  @Test
  fun changingTheRecyclingKeyInvalidatesThePreviousConsumersResize() {
    view.recyclingKey = "old-consumer"
    view.layout(0, 0, 200, 200)
    view.recyclingKey = "new-consumer"
    view.rerenderIfNeeded()
    clearInvocations(requests)
    shadowOf(Looper.getMainLooper()).idle()
    verifyNoInteractions(requests)
  }

  @Test
  fun recyclingToANewImageDoesNotReplayThePreviousImagesResize() {
    replaceImageWhileResizeIsQueued(changeRecyclingKey = true)
  }

  @Test
  fun changingOnlyTheSourceDoesNotReplayThePreviousImagesResize() {
    replaceImageWhileResizeIsQueued(changeRecyclingKey = false)
  }

  @Test
  fun changingSvgLayerOptionsLeavesTheSameOrdinaryBitmapRequestAlone() {
    replaceImageWhileResizeIsQueued(changeRecyclingKey = false, exerciseLayerToggle = true)
  }

  private fun replaceImageWhileResizeIsQueued(changeRecyclingKey: Boolean, exerciseLayerToggle: Boolean = false) {
    val first = ColorDrawable(Color.RED)
    val second = ColorDrawable(Color.BLUE)
    val requested = mutableListOf<Drawable>()
    val targets = mutableListOf<Target<Drawable>>()
    val events = mutableListOf<String>()
    // Control only Glide's load completion and the external JS event sink. The wrapper chooses
    // sources/targets, queues the display, clears the previous image and renders real Drawables.
    @Suppress("UNCHECKED_CAST")
    val request = mock(RequestBuilder::class.java, RETURNS_SELF) as RequestBuilder<Drawable>
    var selected: Drawable? = null
    `when`(requests.asDrawable()).thenReturn(request)
    doAnswer {
      selected = (it.getArgument<Any>(0) as DecodedModel).drawable
      request
    }.`when`(request).load(any<Any>())
    doAnswer {
      val target = it.getArgument<Target<Drawable>>(0)
      requested.add(selected!!)
      targets.add(target)
      target.onResourceReady(selected!!, null)
      target
    }.`when`(request).into(any<Target<Drawable>>())
    mockConstruction(ViewEvent::class.java) { event, construction ->
      @Suppress("UNCHECKED_CAST")
      val callback = event as ViewEvent<Any>
      doAnswer { events.add(construction.arguments()[0] as String); null }.`when`(callback).invoke(Unit)
    }.use {
      if (exerciseLayerToggle) {
        view.layoutParams = FrameLayout.LayoutParams(2200, 2200)
        view.layout(0, 0, 2200, 2200)
        shadowOf(Looper.getMainLooper()).idle()
      }
      view.recyclingKey = "consumer-a"
      view.sources = listOf(DecodedSource(first))
      view.rerenderIfNeeded()
      shadowOf(Looper.getMainLooper()).idle()
      assertSame(first, displayedDrawable())
      assertEquals(listOf("onLoadStart", "onDisplay"), events)

      if (exerciseLayerToggle) {
        assertFalse(view.supportsSvgHardwareLayer())
        for (value in listOf(true, false, true, false)) {
          view.cacheSvgInHardwareLayer = value
          view.rerenderIfNeeded()
          shadowOf(Looper.getMainLooper()).idle()
        }
        assertEquals(listOf(first), requested)
        assertSame(first, displayedDrawable())
      }

      view.layoutParams = FrameLayout.LayoutParams(200, 200)
      view.layout(0, 0, 200, 200)
      if (changeRecyclingKey) view.recyclingKey = "consumer-b"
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
      assertSame(second, (view.sources.single() as DecodedSource).drawable)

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
    val images = view.getChildAt(0) as FrameLayout
    assertEquals(1, images.childCount)
    val drawable = ColorDrawable(Color.RED)
    val target = ImageViewWrapperTarget(WeakReference(view))
    view.cacheSvgInHardwareLayer = true
    view.transition = expo.modules.image.records.ImageTransition(duration = 100)
    view.onResourceReady(target, drawable)
    shadowOf(Looper.getMainLooper()).idleFor(java.time.Duration.ofMillis(200))
    assertSame(drawable, displayedDrawable())
    assertEquals(1f, images.getChildAt(0).alpha)
    assertEquals(1, images.childCount)
    view.cacheSvgInHardwareLayer = false
    view.recyclingKey = "first"
    view.recyclingKey = "second"
    view.rerenderIfNeeded()
    assertEquals(1, images.childCount)
    clearInvocations(requests)
    view.onViewDestroys()
    verify(requests, times(2)).clear(any(Target::class.java))
    assertEquals(1, images.childCount)
    assertNull((images.getChildAt(0) as ExpoImageView).drawable)
  }

  @Test
  fun replacingADisplayedImageCreatesOneSpareAndReusesItForLaterTransitions() {
    val images = view.getChildAt(0) as FrameLayout
    val first = ImageViewWrapperTarget(WeakReference(view))
    val second = ImageViewWrapperTarget(WeakReference(view))
    val a = ColorDrawable(Color.RED)
    val b = ColorDrawable(Color.BLUE)
    val c = ColorDrawable(Color.GREEN)
    val loop = shadowOf(Looper.getMainLooper())
    view.transition = expo.modules.image.records.ImageTransition(duration = 100)
    view.onResourceReady(first, a)
    loop.idleFor(java.time.Duration.ofMillis(200))
    assertEquals(1, images.childCount)
    val firstContext = images.getChildAt(0).context
    // The registered Activity can disappear after construction while the delivery is queued.
    `when`(view.appContext.throwingActivity).thenCallRealMethod()
    view.onResourceReady(second, b)
    loop.idleFor(java.time.Duration.ofMillis(20))
    assertEquals(2, images.childCount)
    assertTrue((0 until images.childCount).all { images.getChildAt(it).context === firstContext })
    clearInvocations(requests)
    view.onResourceReady(first, c)
    loop.idleFor(java.time.Duration.ofMillis(220))
    assertEquals(2, images.childCount)
    assertSame(c, displayedDrawable())
    verify(requests, never()).clear(first)
    view.onViewDestroys()
    assertTrue((0 until images.childCount).all { (images.getChildAt(it) as ExpoImageView).drawable == null })
  }

  private fun displayedDrawable(): Drawable {
    val images = view.getChildAt(0) as FrameLayout
    return (0 until images.childCount).map { images.getChildAt(it) as ExpoImageView }
      .mapNotNull { it.drawable }.single()
  }

  private fun setCache(name: String, value: Any?) {
    ExpoImageViewWrapper::class.java.getDeclaredField(name).apply {
      isAccessible = true
      set(null, value)
    }
  }
}
