/*
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

@file:Suppress("DEPRECATION")

package com.facebook.react.views.scroll

import android.app.Activity
import android.content.Context
import android.graphics.Point
import android.util.DisplayMetrics
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.BridgeReactContext
import com.facebook.react.bridge.JavaOnlyMap
import com.facebook.react.bridge.UIManager
import com.facebook.react.internal.featureflags.ReactNativeFeatureFlags
import com.facebook.react.uimanager.DisplayMetricsHolder
import com.facebook.react.uimanager.ReactStylesDiffMap
import com.facebook.react.uimanager.UIManagerHelper
import com.facebook.react.uimanager.common.UIManagerType
import com.facebook.react.uimanager.events.EventDispatcher
import com.facebook.react.uimanager.events.EventDispatcherProvider
import com.facebook.react.views.view.ReactViewGroup
import com.facebook.react.R
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.mockito.MockedStatic
import org.mockito.Mockito
import org.mockito.kotlin.any
import org.mockito.kotlin.doAnswer
import org.mockito.kotlin.mock
import org.mockito.kotlin.whenever
import org.robolectric.RobolectricTestRunner
import org.robolectric.Robolectric
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33])
class MaintainVisibleScrollPositionHelperTest {
  private val events = mutableListOf<ScrollEvent>()
  private lateinit var context: TestContext
  private lateinit var maps: MockedStatic<Arguments>
  private lateinit var flags: MockedStatic<ReactNativeFeatureFlags>

  @Before
  fun setUp() {
    maps = Mockito.mockStatic(Arguments::class.java)
    maps.`when`<Any> { Arguments.createMap() }.thenAnswer { JavaOnlyMap() }
    flags = Mockito.mockStatic(ReactNativeFeatureFlags::class.java)
    val dispatcher = mock<EventDispatcher>()
    doAnswer { events.add(it.getArgument(0)); null }
        .whenever(dispatcher).dispatchEvent(any<ScrollEvent>())
    context = TestContext(RuntimeEnvironment.getApplication(), dispatcher)
    val metrics = DisplayMetrics().apply { density = 2f; scaledDensity = 2f }
    DisplayMetricsHolder.setScreenDisplayMetrics(metrics)
  }

  @After
  fun tearDown() {
    events.distinct().filter { it.isInitialized }.forEach { it.dispose() }
    flags.close()
    maps.close()
    DisplayMetricsHolder.setScreenDisplayMetrics(null)
  }

  @Test
  fun onlyTheOptedInRevealSuppressesTheAutomaticScrollbarFlash() {
    val flashes = mutableListOf<Boolean>()
    val scroll = object : ReactScrollView(context) {
      override fun awakenScrollBars(startDelay: Int, invalidate: Boolean): Boolean =
          super.awakenScrollBars(startDelay, invalidate).also { flashes.add(it) }

      fun flashWhileScrolling() = awakenScrollBars(0, true)
    }
    val manager = ReactScrollViewManager()
    fun suppress(value: Boolean?) {
      manager.updateProperties(scroll, ReactStylesDiffMap(JavaOnlyMap.of("suppressScrollbarOnReveal", value)))
    }
    fun reveal(): Boolean {
      scroll.onVisibilityAggregated(false)
      flashes.clear()
      scroll.onVisibilityAggregated(true)
      return flashes.single()
    }
    val activity = Robolectric.buildActivity(Activity::class.java).setup()
    try {
      scroll.isVerticalScrollBarEnabled = true
      scroll.isScrollbarFadingEnabled = true
      activity.get().setContentView(scroll)
      assertTrue(reveal())
      suppress(true)
      assertFalse(reveal())
      assertTrue(scroll.flashWhileScrolling())
      suppress(null)
      assertTrue(reveal())
    } finally {
      activity.pause().stop().destroy()
    }
  }

  @Test
  fun canceledDragSendsOneEndEventWithoutFlingVelocity() {
    val scroll = object : ReactScrollView(context) {
      fun begin(event: MotionEvent) = handleInterceptedTouchEvent(event)
    }
    scroll.id = 41
    scroll.addView(ReactViewGroup(context))
    scroll.layout(0, 0, 400, 400)
    scroll.getChildAt(0).layout(0, 0, 400, 1200)
    val down = MotionEvent.obtain(0, 0, MotionEvent.ACTION_DOWN, 20f, 100f, 0)
    val move = MotionEvent.obtain(0, 20, MotionEvent.ACTION_MOVE, 20f, 50f, 0)
    val cancel = MotionEvent.obtain(0, 30, MotionEvent.ACTION_CANCEL, 20f, 30f, 0)
    try {
      scroll.onTouchEvent(down)
      scroll.begin(move)
      scroll.onTouchEvent(move)
      scroll.onTouchEvent(cancel)
      scroll.onTouchEvent(cancel)
      assertEquals(1, events.count { it.eventName == "topScrollBeginDrag" })
      val end = events.single { it.eventName == "topScrollEndDrag" }
      assertEquals(0.0, end.internal_getEventData()!!.getMap("velocity")!!.getDouble("y"), 0.0)
    } finally {
      down.recycle()
      move.recycle()
      cancel.recycle()
    }
  }

  @Test
  fun layoutWithNoMovementStillAcknowledgesTheMountedRequest() {
    val (scrollView, anchor) = scrollView()
    val activity = Robolectric.buildActivity(Activity::class.java).setup()
    try {
      activity.get().setContentView(scrollView)
      assertTrue(scrollView.isAttachedToWindow)
      scrollView.layout(0, 0, 400, 400)
      (anchor.parent as ReactViewGroup).layout(0, 0, 2000, 2000)
      anchor.setTag(R.id.view_tag_native_id, "wz-flash-list-anchor:0")
      val helper = MaintainVisibleScrollPositionHelper(scrollView, false)
      helper.config = MaintainVisibleScrollPositionHelper.Config(0, null)
      val uiManager = mock<UIManager>()
      helper.willMountItems(uiManager)
      anchor.setTag(R.id.view_tag_native_id, "wz-flash-list-anchor:7")
      scrollView.scrollEventThrottle = 10_000
      scrollView.lastScrollDispatchTime = System.currentTimeMillis()
      helper.didMountItems(uiManager)

      val receipt = events.single()
      assertEquals("topScrollCorrection", receipt.eventName)
      assertFalse(receipt.canCoalesce())
      assertEquals(7.0, receipt.internal_getEventData()!!.getDouble("scrollCorrectionRequestId"), 0.0)
      assertCorrection(receipt, 0.0, 0.0)
    } finally {
      activity.pause().stop().destroy()
    }
  }

  @Test
  fun scrollEventsReportOnlyTheActualClampedMovementOnEitherAxis() {
    fun <T> checkClamping(scrollView: T, horizontal: Boolean) where
        T : ViewGroup, T : ReactScrollViewHelper.HasSmoothScroll,
        T : ReactScrollViewHelper.HasScrollEventThrottle, T : ReactScrollViewHelper.HasScrollState {
      val activity = Robolectric.buildActivity(Activity::class.java).setup()
      try {
        val content = ReactViewGroup(context)
        val anchor = View(context)
        scrollView.id = 42
        scrollView.addView(content)
        content.addView(anchor)
        activity.get().setContentView(scrollView)
        scrollView.layout(0, 0, 400, 400)
        content.layout(0, 0, 1000, 1000)
        anchor.layout(100, 100, 100, 100)
        anchor.setTag(R.id.view_tag_native_id, "wz-flash-list-anchor:0")
        scrollView.scrollTo(if (horizontal) 588 else 0, if (horizontal) 0 else 588)
        val helper = MaintainVisibleScrollPositionHelper(scrollView, horizontal)
        helper.config = MaintainVisibleScrollPositionHelper.Config(0, null)
        val uiManager = mock<UIManager>()
        helper.didMountItems(uiManager)
        val beforeMove = events.size
        anchor.offsetLeftAndRight(if (horizontal) 80 else 0)
        anchor.offsetTopAndBottom(if (horizontal) 0 else 80)
        anchor.setTag(R.id.view_tag_native_id, "wz-flash-list-anchor:2")
        helper.didMountItems(uiManager)

        assertEquals(if (horizontal) 600 else 0, scrollView.scrollX)
        assertEquals(if (horizontal) 0 else 600, scrollView.scrollY)
        val receipt = events.drop(beforeMove).single()
        assertEquals("topScrollCorrection", receipt.eventName)
        assertEquals(2.0, receipt.internal_getEventData()!!.getDouble("scrollCorrectionRequestId"), 0.0)
        assertCorrection(receipt, if (horizontal) 6.0 else 0.0, if (horizontal) 0.0 else 6.0)
        val beforeReaderMovement = events.size
        scrollView.scrollTo(if (horizontal) 584 else 0, if (horizontal) 0 else 584)
        assertTrue(events.drop(beforeReaderMovement).any { it.eventName == "topScroll" })
        ReactScrollViewHelper.emitScrollBeginDragEvent(scrollView)
        assertCorrection(events.last(), if (horizontal) 6.0 else 0.0, if (horizontal) 0.0 else 6.0)
      } finally {
        activity.pause().stop().destroy()
      }
    }
    checkClamping(ReactScrollView(context), false)
    checkClamping(ReactHorizontalScrollView(context), true)
    checkClamping(ReactNestedScrollView(context), false)
  }

  private fun withFabricManager(block: (UIManager) -> Unit) {
    val uiManager = mock<UIManager>()
    Mockito.mockStatic(UIManagerHelper::class.java, Mockito.CALLS_REAL_METHODS).use { managers ->
      managers.`when`<UIManager> { UIManagerHelper.getUIManager(context, UIManagerType.FABRIC) }
          .thenReturn(uiManager)
      block(uiManager)
    }
  }

  @Test
  fun contentLaidOutBeforeAttachmentKeepsTheSameFloorWhenAPrecedingPhotoShrinks() {
    val (scrollView, anchor) = scrollView()
    val activity = Robolectric.buildActivity(Activity::class.java).setup()
    withFabricManager { uiManager ->
      val container = FrameLayout(activity.get())
      activity.get().setContentView(container)
      val helper = MaintainVisibleScrollPositionHelper(scrollView, false)
      try {
        anchor.setTag(R.id.view_tag_native_id, "wz-flash-list-anchor:0")
        helper.config = MaintainVisibleScrollPositionHelper.Config(0, null)
        helper.start()
        helper.didMountItems(uiManager)
        assertTrue(events.isEmpty())
        container.addView(scrollView)
        helper.start()
        assertTrue(scrollView.isAttachedToWindow)
        assertFalse(scrollView.isLaidOut)
        scrollView.viewTreeObserver.dispatchOnPreDraw()
        assertEquals(1, events.size)
        scrollView.scrollTo(0, 900)
        anchor.offsetTopAndBottom(-300)
        anchor.setTag(R.id.view_tag_native_id, "wz-flash-list-anchor:1")
        helper.didMountItems(uiManager)
        helper.didMountItems(uiManager)
        assertEquals(600, scrollView.scrollY)
        assertEquals(1.0, events.last().internal_getEventData()!!.getDouble("scrollCorrectionRequestId"), 0.0)
      } finally {
        helper.stop()
        activity.pause().stop().destroy()
      }
    }
  }

  @Test
  fun aRetainedAnchorSettlesDetachedMovementOnceAndBindsItsReplacement() {
    val (scrollView, anchor) = scrollView()
    val activity = Robolectric.buildActivity(Activity::class.java).setup()
    withFabricManager { uiManager ->
      val container = FrameLayout(activity.get())
      activity.get().setContentView(container)
      container.addView(scrollView)
      val content = anchor.parent as ReactViewGroup
      val helper = MaintainVisibleScrollPositionHelper(scrollView, false)
      try {
        scrollView.layout(0, 0, 400, 400)
        content.layout(0, 0, 2000, 2000)
        anchor.layout(1000, 1000, 1000, 1000)
        anchor.setTag(R.id.view_tag_native_id, "wz-flash-list-anchor:1")
        helper.config = MaintainVisibleScrollPositionHelper.Config(0, null)
        helper.start()
        helper.didMountItems(uiManager)
        val oldCycle = events.last().internal_getEventData()!!.getDouble("scrollCorrectionCycle")

        helper.stop()
        container.removeView(scrollView)
        anchor.offsetTopAndBottom(80)
        anchor.setTag(R.id.view_tag_native_id, "wz-flash-list-anchor:2")
        container.addView(scrollView)
        scrollView.layout(0, 0, 400, 400)
        content.layout(0, 0, 2000, 0)
        helper.start()
        val beforeValidLayout = events.size
        helper.didMountItems(uiManager)
        assertEquals(0, scrollView.scrollY)
        assertEquals(beforeValidLayout, events.size)
        content.layout(0, 0, 2000, 2000)
        anchor.layout(1000, 1080, 1000, 1080)
        scrollView.viewTreeObserver.dispatchOnPreDraw()
        val reattached = events.last().internal_getEventData()!!
        assertEquals(80, scrollView.scrollY)
        assertTrue(reattached.getDouble("scrollCorrectionCycle") > oldCycle)
        assertEquals(2.0, reattached.getDouble("scrollCorrectionRequestId"), 0.0)
        val eventCount = events.size
        helper.didMountItems(uiManager)
        assertEquals(80, scrollView.scrollY)
        assertEquals(eventCount, events.size)

        content.removeView(anchor)
        val replacement = View(context).apply {
          id = 9
          layout(1000, 1000, 1000, 1000)
          setTag(R.id.view_tag_native_id, "wz-flash-list-anchor:4")
        }
        content.addView(replacement)
        helper.didMountItems(uiManager)
        val rebound = events.last()
        val reboundPayload = rebound.internal_getEventData()!!
        assertEquals(80, scrollView.scrollY)
        assertTrue(reboundPayload.getDouble("scrollCorrectionCycle") > reattached.getDouble("scrollCorrectionCycle"))
        assertEquals(4.0, reboundPayload.getDouble("scrollCorrectionRequestId"), 0.0)
        assertCorrection(rebound, 0.0, 0.0)
      } finally {
        helper.stop()
        activity.pause().stop().destroy()
      }
    }
  }

  @Test
  fun layoutCorrectionsTagSynchronousScrollEventsBeforeMovingEitherAxis() {
    for (horizontal in listOf(false, true)) {
      val (scrollView, anchor) = scrollView()
      val helper = MaintainVisibleScrollPositionHelper(scrollView, horizontal)
      helper.config = MaintainVisibleScrollPositionHelper.Config(0, null)
      val uiManager = mock<UIManager>()
      var cumulative = 0
      for (delta in listOf(600, -120, 80)) {
        helper.willMountItems(uiManager)
        anchor.offsetLeftAndRight(if (horizontal) delta else 0)
        anchor.offsetTopAndBottom(if (horizontal) 0 else delta)
        helper.didMountItems(uiManager)
        cumulative += delta

        val expected = if (horizontal) Point(cumulative, 0) else Point(0, cumulative)
        assertEquals(expected, scrollView.correctionsBeforeScroll.last())
        assertCorrection(events.last(), expected.x / 2.0, expected.y / 2.0)
        assertEquals(if (horizontal) cumulative else 0, scrollView.scrollX)
        assertEquals(if (horizontal) 0 else cumulative, scrollView.scrollY)
      }
    }
  }

  @Test
  fun queuedEventsKeepTheirCorrectionSnapshotAndPooledEventsResetIt() {
    val (scrollView, anchor) = scrollView()
    val helper = MaintainVisibleScrollPositionHelper(scrollView, false)
    helper.config = MaintainVisibleScrollPositionHelper.Config(0, null)
    val uiManager = mock<UIManager>()
    helper.willMountItems(uiManager)
    anchor.offsetTopAndBottom(600)
    helper.didMountItems(uiManager)
    val first = events.last()

    helper.willMountItems(uiManager)
    anchor.offsetTopAndBottom(120)
    helper.didMountItems(uiManager)
    assertCorrection(first, 0.0, 300.0)
    assertCorrection(events.last(), 0.0, 360.0)

    first.dispose()
    val reused = ScrollEvent.obtain(1, 42, ScrollEventType.SCROLL, 0f, 0f, 0f, 0f, 100, 100, 40, 40)
    try {
      assertSame(first, reused)
      assertCorrection(reused, 0.0, 0.0)
    } finally {
      reused.dispose()
    }
  }

  @Test
  fun gestureLifecycleEventsCarryTheSameCorrectionSnapshot() {
    val (scrollView, _) = scrollView()
    scrollView.reactScrollViewScrollState.contentOffsetCorrection.set(120, -80)
    ReactScrollViewHelper.emitScrollBeginDragEvent(scrollView)
    ReactScrollViewHelper.emitScrollEndDragEvent(scrollView, 0f, 0f)
    ReactScrollViewHelper.emitScrollMomentumBeginEvent(scrollView, 0, 0)
    ReactScrollViewHelper.emitScrollMomentumEndEvent(scrollView)
    scrollView.reactScrollViewScrollState.contentOffsetCorrection.set(200, 400)

    assertEquals(
        listOf("topScrollBeginDrag", "topScrollEndDrag", "topMomentumScrollBegin", "topMomentumScrollEnd"),
        events.map { it.eventName },
    )
    events.forEach { assertCorrection(it, 60.0, -40.0) }
  }

  @Test
  fun disablingClearsTheAnchorAndStartsANewCorrectionCycle() {
    val (scrollView, anchor) = scrollView()
    val helper = MaintainVisibleScrollPositionHelper(scrollView, false)
    val uiManager = mock<UIManager>()
    helper.config = MaintainVisibleScrollPositionHelper.Config(0, null)
    helper.willMountItems(uiManager)
    anchor.offsetTopAndBottom(600)
    helper.didMountItems(uiManager)
    val previousCycle = events.last()

    helper.config = null
    anchor.offsetTopAndBottom(120)
    helper.config = MaintainVisibleScrollPositionHelper.Config(0, null)
    helper.didMountItems(uiManager)
    assertEquals(Point(), scrollView.reactScrollViewScrollState.contentOffsetCorrection)
    assertEquals(600, scrollView.scrollY)
    assertCorrection(previousCycle, 0.0, 300.0)

    helper.willMountItems(uiManager)
    anchor.offsetTopAndBottom(-80)
    helper.didMountItems(uiManager)
    assertCorrection(events.last(), 0.0, -40.0)
  }

  @Test
  fun explicitlyDisablingEitherScrollViewClearsItsCorrectionCycle() {
    withFabricManager {
      fun assertDisabledClears(
          scrollView: ReactScrollViewHelper.HasScrollState,
          setConfig: (MaintainVisibleScrollPositionHelper.Config?) -> Unit,
      ) {
        setConfig(MaintainVisibleScrollPositionHelper.Config(0, null))
        try {
          scrollView.reactScrollViewScrollState.contentOffsetCorrection.set(120, -80)
          setConfig(null)
          assertEquals(Point(), scrollView.reactScrollViewScrollState.contentOffsetCorrection)
          setConfig(MaintainVisibleScrollPositionHelper.Config(0, null))
          assertEquals(Point(), scrollView.reactScrollViewScrollState.contentOffsetCorrection)
        } finally {
          setConfig(null)
        }
      }
      val vertical = ReactScrollView(context)
      assertDisabledClears(vertical, vertical::setMaintainVisibleContentPosition)
      val horizontal = ReactHorizontalScrollView(context)
      assertDisabledClears(horizontal, horizontal::setMaintainVisibleContentPosition)
    }
  }

  @Test
  fun temporaryWindowDetachKeepsConfiguredAnchoringAndItsCorrectionCycle() {
    val (scrollView, anchor) = scrollView()
    val helper = MaintainVisibleScrollPositionHelper(scrollView, false)
    withFabricManager { uiManager ->
      helper.config = MaintainVisibleScrollPositionHelper.Config(0, null)
      helper.start()
      try {
        helper.willMountItems(uiManager)
        anchor.offsetTopAndBottom(600)
        helper.didMountItems(uiManager)
        assertEquals(600, scrollView.scrollY)

        // ReactScrollView detaches/reattaches the same instance without resending its MVCP prop.
        helper.stop()
        helper.start()
        helper.willMountItems(uiManager)
        anchor.offsetTopAndBottom(80)
        helper.didMountItems(uiManager)

        assertEquals(680, scrollView.scrollY)
        assertEquals(Point(0, 680), scrollView.reactScrollViewScrollState.contentOffsetCorrection)
      } finally {
        helper.stop()
      }
    }
  }

  @Test
  fun replacingTheAnchorStartsANewCycleWhenIntermediateMountsAreSkipped() {
    val (scrollView, anchor) = scrollView()
    val helper = MaintainVisibleScrollPositionHelper(scrollView, false)
    val uiManager = mock<UIManager>()
    helper.config = MaintainVisibleScrollPositionHelper.Config(0, null)
    helper.willMountItems(uiManager)
    anchor.offsetTopAndBottom(600)
    helper.didMountItems(uiManager)

    helper.willMountItems(uiManager)
    val content = scrollView.getChildAt(0) as ReactViewGroup
    content.removeView(anchor)
    val replacement = View(context).apply { layout(1000, 1000, 1010, 1010) }
    content.addView(replacement)
    helper.didMountItems(uiManager)
    ReactScrollViewHelper.emitScrollBeginDragEvent(scrollView)
    assertCorrection(events.last(), 0.0, 0.0)

    helper.willMountItems(uiManager)
    replacement.offsetTopAndBottom(80)
    helper.didMountItems(uiManager)
    assertCorrection(events.last(), 0.0, 40.0)
  }

  private fun scrollView(): Pair<TestScrollView, View> {
    val scrollView = TestScrollView(context).apply { id = 42; layout(0, 0, 400, 400) }
    val content = ReactViewGroup(context).apply { layout(0, 0, 2000, 2000) }
    val anchor = View(context).apply { layout(1000, 1000, 1010, 1010) }
    content.addView(anchor)
    scrollView.addView(content)
    return scrollView to anchor
  }

  private fun assertCorrection(event: ScrollEvent, x: Double, y: Double) {
    val correction = event.internal_getEventData()!!.getMap("contentOffsetCorrection")!!
    assertEquals(x, correction.getDouble("x"), 0.0)
    assertEquals(y, correction.getDouble("y"), 0.0)
  }

  private class TestScrollView(context: Context) :
      FrameLayout(context), ReactScrollViewHelper.HasSmoothScroll,
      ReactScrollViewHelper.HasScrollState, ReactScrollViewHelper.HasScrollEventThrottle {
    override var reactScrollViewScrollState = ReactScrollViewHelper.ReactScrollViewScrollState()
    override var scrollEventThrottle = 0
    override var lastScrollDispatchTime = 0L
    val correctionsBeforeScroll = mutableListOf<Point>()

    override fun scrollToPreservingMomentum(x: Int, y: Int) {
      scrollToPreservingMomentum(x, y, false)
    }

    override fun scrollToPreservingMomentum(x: Int, y: Int, recordCorrection: Boolean) {
      correctionsBeforeScroll.add(Point(reactScrollViewScrollState.contentOffsetCorrection))
      reactScrollViewScrollState.withOffsetCorrection(recordCorrection) { scrollTo(x, y) }
      ReactScrollViewHelper.emitScrollEvent(this, 0f, 0f)
    }

    override fun onScrollChanged(l: Int, t: Int, oldl: Int, oldt: Int) {
      reactScrollViewScrollState.recordOffsetCorrection(l - oldl, t - oldt)
      super.onScrollChanged(l, t, oldl, oldt)
    }

    override fun reactSmoothScrollTo(x: Int, y: Int) {
      throw AssertionError("Unexpected smooth scroll")
    }
  }

  private class TestContext(context: Context, private val dispatcher: EventDispatcher) :
      BridgeReactContext(context), EventDispatcherProvider {
    override fun getEventDispatcher() = dispatcher
  }
}
