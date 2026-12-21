package expo.modules.blur

import android.app.Activity
import android.content.Context
import android.graphics.Canvas
import android.graphics.RenderNode
import android.view.View
import android.widget.FrameLayout
import eightbitlab.com.blurview.BlurTarget
import eightbitlab.com.blurview.BlurView
import eightbitlab.com.blurview.RenderScriptBlur
import expo.modules.blur.enums.BlurMethod
import expo.modules.kotlin.AppContext
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.mockito.Mockito.mock
import org.mockito.Mockito.mockConstruction
import org.mockito.Mockito.any
import org.mockito.Mockito.times
import org.mockito.Mockito.verify
import org.mockito.Mockito.`when`
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.LooperMode

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], manifest = Config.NONE)
@LooperMode(LooperMode.Mode.PAUSED)
class ExpoBlurViewTest {
  private class CountingTarget(context: Context) : BlurTarget(context) {
    var locationReads = 0
    override fun getLocationOnScreen(location: IntArray) {
      locationReads += 1
      super.getLocationOnScreen(location)
    }
  }

  private fun withFixture(block: (ExpoBlurView, FrameLayout, List<CountingTarget>) -> Unit) {
    val activity = Robolectric.buildActivity(Activity::class.java).setup().visible()
    try {
      val context = activity.get()
      val appContext = mock(AppContext::class.java)
      `when`(appContext.throwingActivity).thenReturn(context)
      val host = FrameLayout(context)
      context.setContentView(host)
      val targets = (1..3).map { id ->
        val target = ExpoBlurTargetView(context, appContext)
        val inner = CountingTarget(context)
        target.removeView(target.blurTargetView)
        ExpoBlurTargetView::class.java.getDeclaredField("blurTargetView").also {
          it.isAccessible = true
          it.set(target, inner)
        }
        target.addView(inner)
        `when`(appContext.findView<ExpoBlurTargetView>(id)).thenReturn(target)
        host.addView(target, FrameLayout.LayoutParams(80, 80))
        inner
      }
      val view = ExpoBlurView(context, appContext)
      host.addView(view, FrameLayout.LayoutParams(40, 40))
      block(view, host, targets)
    } finally {
      activity.pause().stop().destroy()
    }
  }

  private fun locationReads(host: FrameLayout, targets: List<CountingTarget>): List<Int> {
    targets.forEach { it.locationReads = 0 }
    host.viewTreeObserver.dispatchOnPreDraw()
    return targets.map { it.locationReads }
  }

  @Test
  fun rebindClearsFallbackTintAndSkipsZeroRadiusSampling() = withFixture { view, host, targets ->
    view.setBlurMethod(BlurMethod.DIMEZIS_BLUR_VIEW_SDK_31_PLUS)
    view.setBlurRadius(40f)
    view.setBlurTargetId(1)
    assertEquals(android.graphics.Color.TRANSPARENT, (view.background as? android.graphics.drawable.ColorDrawable)?.color)
    view.setBlurTargetId(null)
    view.setBlurRadius(0f)
    view.setBlurTargetId(2)
    assertEquals(listOf(0, 0, 0), locationReads(host, targets))
    view.setBlurRadius(40f)
    assertEquals(listOf(0, 1, 0), locationReads(host, targets))
  }

  @Test
  fun switchingTargetsStopsReadingThePreviousTargetOnPreDraw() = withFixture { view, host, targets ->
    view.setBlurMethod(BlurMethod.DIMEZIS_BLUR_VIEW_SDK_31_PLUS)
    for (id in 1..3) view.setBlurTargetId(id)
    assertEquals(listOf(0, 0, 1), locationReads(host, targets))
    repeat(30) { view.setBlurTargetId(it % 3 + 1) }
    assertEquals(listOf(0, 0, 1), locationReads(host, targets))
  }

  @Test
  fun keepingTheSameTargetAndSettingsRetainsOnlyOneListener() = withFixture { view, host, targets ->
    view.setBlurMethod(BlurMethod.DIMEZIS_BLUR_VIEW_SDK_31_PLUS)
    view.setBlurTargetId(1)
    repeat(3) {
      view.setBlurTargetId(1)
      view.setBlurMethod(BlurMethod.DIMEZIS_BLUR_VIEW_SDK_31_PLUS)
      view.setBlurRadius(40f)
    }
    repeat(3) {
      view.setBlurTargetId(null)
      view.setBlurTargetId(1)
    }
    assertEquals(listOf(1, 0, 0), locationReads(host, targets))
  }

  @Test
  fun clearingTheTargetStopsItsListenerAndANewTargetCanResume() = withFixture { view, host, targets ->
    view.setBlurMethod(BlurMethod.DIMEZIS_BLUR_VIEW_SDK_31_PLUS)
    view.setBlurTargetId(1)
    view.setBlurTargetId(null)
    assertEquals(listOf(0, 0, 0), locationReads(host, targets))
    view.setBlurTargetId(2)
    assertEquals(listOf(0, 1, 0), locationReads(host, targets))
  }

  @Test
  fun detachingRemovesAllListenersAndReattachingRestoresOnlyTheCurrentOne() = withFixture { view, host, targets ->
    view.setBlurMethod(BlurMethod.DIMEZIS_BLUR_VIEW_SDK_31_PLUS)
    view.setBlurTargetId(1)
    view.setBlurTargetId(2)
    host.removeView(view)
    assertEquals(listOf(0, 0, 0), locationReads(host, targets))
    host.addView(view, FrameLayout.LayoutParams(40, 40))
    assertEquals(listOf(0, 1, 0), locationReads(host, targets))
  }

  @Test
  fun visibilityOptInPausesAutomaticSamplingAndResumesTheSameTarget() = withFixture { view, host, targets ->
    view.setBlurMethod(BlurMethod.DIMEZIS_BLUR_VIEW_SDK_31_PLUS)
    view.setBlurTargetId(1)
    val renderer = view.getChildAt(0)
    renderer.onVisibilityAggregated(false)
    assertEquals(listOf(1, 0, 0), locationReads(host, targets))

    view.setPauseWhenHidden(true)
    assertEquals(listOf(0, 0, 0), locationReads(host, targets))
    view.setBlurRadius(34f)
    assertEquals(listOf(0, 0, 0), locationReads(host, targets))

    renderer.onVisibilityAggregated(true)
    assertEquals(listOf(1, 0, 0), locationReads(host, targets))
    renderer.onVisibilityAggregated(false)
    assertEquals(listOf(0, 0, 0), locationReads(host, targets))
  }

  @Test
  @Config(sdk = [29, 35], manifest = Config.NONE)
  fun aNoneMethodDoesNotInstallTargetListeners() = withFixture { view, host, targets ->
    view.setBlurTargetId(1)
    view.setBlurMethod(BlurMethod.NONE)
    view.setBlurTargetId(2)
    view.setBlurRadius(40f)
    assertEquals(listOf(0, 0, 0), locationReads(host, targets))
  }

  @Test
  @Config(sdk = [29], manifest = Config.NONE)
  fun sdk31OnlyBlurKeepsItsOlderApiFallbackAfterTargetChanges() {
    // Count attempted renderer construction without requiring Robolectric to load a RenderScript driver.
    mockConstruction(RenderScriptBlur::class.java).use { renderer ->
      withFixture { view, host, targets ->
        view.setBlurMethod(BlurMethod.DIMEZIS_BLUR_VIEW_SDK_31_PLUS)
        view.setBlurTargetId(1)
        view.setBlurTargetId(2)
        view.setBlurRadius(40f)
        assertEquals("SDK 31-only blur must never construct a RenderScript fallback", 0, renderer.constructed().size)
        assertEquals(listOf(0, 0, 0), locationReads(host, targets))
        assertEquals(View.VISIBLE, view.visibility)
      }
    }
  }

  @Test
  @Config(sdk = [29], manifest = Config.NONE)
  fun theGeneralBlurMethodStillConfiguresItsOlderApiRenderer() {
    mockConstruction(RenderScriptBlur::class.java).use { renderer ->
      withFixture { view, _, _ ->
        view.setBlurMethod(BlurMethod.DIMEZIS_BLUR_VIEW)
        view.setBlurTargetId(1)
        view.setBlurTargetId(2)
        assertEquals(2, renderer.constructed().size)
      }
    }
  }

  @Test
  fun disjointViewportDrawsTintWithoutDrawingTheFullTarget() = withFixture { view, host, targets ->
    view.setBlurMethod(BlurMethod.DIMEZIS_VIEWPORT)
    view.setBlurTargetId(1)
    view.setBlurRadius(8f)
    val exact = View.MeasureSpec.makeMeasureSpec(1000, View.MeasureSpec.EXACTLY)
    host.measure(exact, exact)
    host.layout(0, 0, 1000, 1000)
    view.offsetLeftAndRight(500)
    val target = targets.first()
    target.layout(0, 0, 80, 80)
    val node = mock(RenderNode::class.java)
    `when`(node.hasDisplayList()).thenReturn(true)
    BlurTarget::class.java.getDeclaredField("renderNode").apply {
      isAccessible = true
      set(target, node)
    }
    val inner = view.getChildAt(0) as BlurView
    inner.layout(0, 0, 40, 40)
    val tint = android.graphics.Color.RED
    inner.setOverlayColor(tint)
    val canvas = mock(Canvas::class.java)
    `when`(canvas.isHardwareAccelerated).thenReturn(true)

    inner.draw(canvas)
    verify(canvas, times(0)).drawRenderNode(any(RenderNode::class.java))
    verify(canvas).drawColor(tint)
  }

  @Test
  fun targetChangesKeepTheActualHardwareDrawPath() = withFixture { view, _, _ ->
    view.setBlurMethod(BlurMethod.DIMEZIS_BLUR_VIEW_SDK_31_PLUS)
    view.setBlurTargetId(1)
    val inner = view.getChildAt(0) as BlurView
    val exact = View.MeasureSpec.makeMeasureSpec(40, View.MeasureSpec.EXACTLY)
    inner.measure(exact, exact)
    inner.layout(0, 0, 40, 40)
    val canvas = mock(Canvas::class.java)
    `when`(canvas.isHardwareAccelerated).thenReturn(true)
    inner.draw(canvas)
    view.setBlurTargetId(2)
    inner.draw(canvas)
    verify(canvas, times(2)).drawRenderNode(any(RenderNode::class.java))
  }
}
