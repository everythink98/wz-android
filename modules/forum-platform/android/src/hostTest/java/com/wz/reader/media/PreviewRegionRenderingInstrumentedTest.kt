package com.wz.reader

import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.facebook.react.bridge.JavaOnlyMap
import com.facebook.react.bridge.WritableMap
import com.facebook.react.uimanager.ThemedReactContext
import com.facebook.react.uimanager.UIManagerHelper
import com.facebook.react.uimanager.events.Event
import com.facebook.react.uimanager.events.EventDispatcher
import com.facebook.react.uimanager.events.EventDispatcherListener
import com.facebook.react.uimanager.events.RCTModernEventEmitter
import java.io.File
import java.util.concurrent.TimeUnit
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class PreviewRegionRenderingInstrumentedTest {
  private data class SourceSize(val surfaceId: Int, val viewTag: Int, val data: Map<String, Any?>?)

  private class SourceSizeListener : EventDispatcherListener, RCTModernEventEmitter {
    val received = mutableListOf<SourceSize>()

    override fun onEventDispatch(event: Event<*>) {
      // Read the Fabric payload before the dispatcher recycles the event.
      if (event.eventName == "topSourceSize") event.dispatchModern(this)
    }

    @Suppress("OVERRIDE_DEPRECATION")
    override fun receiveEvent(
      surfaceId: Int,
      targetTag: Int,
      eventName: String,
      canCoalesceEvent: Boolean,
      customCoalesceKey: Int,
      params: WritableMap?,
      category: Int,
    ) {
      received.add(SourceSize(surfaceId, targetTag, params?.toHashMap()))
    }
  }

  @Test
  fun localPreviewDrawsOnlyTheRequestedImageRegionAndClearsItWhenSuspended() {
    val instrumentation = InstrumentationRegistry.getInstrumentation()
    val context = instrumentation.targetContext
    val activity = instrumentation.startActivitySync(
      Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    )
    val width = 96
    val height = 64
    val source = File.createTempFile("preview-region-", ".png", context.cacheDir)
    val bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
    val manager = PreviewRegionImageViewManager()
    val sizes = SourceSizeListener()
    var dispatcher: EventDispatcher? = null
    var mounted: PreviewRegionImageView? = null
    try {
      bitmap.eraseColor(Color.RED)
      Canvas(bitmap).drawRect(48f, 0f, 96f, 64f, Paint().apply { color = Color.BLUE })
      source.outputStream().use { assertTrue(bitmap.compress(Bitmap.CompressFormat.PNG, 100, it)) }
      awaitImageRuntimeProof(instrumentation, activity)
      instrumentation.runOnMainSync {
        val proof = requireNotNull(activity.window.decorView.findViewWithTag<View>("image-runtime-proof"))
        val themed = UIManagerHelper.getReactContext(proof) as ThemedReactContext
        dispatcher = requireNotNull(UIManagerHelper.getEventDispatcher(themed)).also { it.addListener(sizes) }
        val view = PreviewRegionImageView(themed)
        mounted = view
        do {
          view.id = View.generateViewId()
        } while (view.id == themed.surfaceId || activity.findViewById<View>(view.id) != null)
        // The handler must receive the original dimensions, not the layout or decoded tile size.
        activity.findViewById<ViewGroup>(android.R.id.content).addView(view, FrameLayout.LayoutParams(width / 2, height / 2))
        manager.setViewport(view, JavaOnlyMap.of("x", 0.5, "y", 0.0, "width", 0.5, "height", 1.0))
        manager.setFilePath(view, source.absolutePath)
      }
      val view = requireNotNull(mounted)
      fun checkPixels(region: String, expectedLeft: Int, expectedRight: Int) {
        var left = Color.TRANSPARENT
        var right = Color.TRANSPARENT
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5)
        do {
          instrumentation.runOnMainSync {
            bitmap.eraseColor(Color.TRANSPARENT)
            view.draw(Canvas(bitmap))
            left = bitmap.getPixel(4, 16)
            right = bitmap.getPixel(40, 16)
          }
          if (left == expectedLeft && right == expectedRight) return
          Thread.sleep(16)
        } while (System.nanoTime() < deadline)
        assertEquals("$region left pixel", expectedLeft, left)
        assertEquals("$region right pixel", expectedRight, right)
      }
      checkPixels("right viewport", Color.TRANSPARENT, Color.BLUE)
      val surfaceId = (view.context as ThemedReactContext).surfaceId
      assertTrue("Expected a mounted Fabric surface", surfaceId > 0)
      val expected = SourceSize(surfaceId, view.id, mapOf("width" to width.toDouble(), "height" to height.toDouble()))
      assertEquals(listOf(expected), sizes.received)
      instrumentation.runOnMainSync {
        manager.setViewport(view, JavaOnlyMap.of("x", 0.0, "y", 0.0, "width", 0.5, "height", 1.0))
      }
      checkPixels("left viewport", Color.RED, Color.TRANSPARENT)
      instrumentation.runOnMainSync { manager.setSuspended(view, true) }
      checkPixels("suspended", Color.TRANSPARENT, Color.TRANSPARENT)
      assertEquals("Viewport changes must not repeat the source size", listOf(expected), sizes.received)
    } finally {
      instrumentation.runOnMainSync {
        dispatcher?.removeListener(sizes)
        mounted?.let { (it.parent as? ViewGroup)?.removeView(it) }
        activity.finish()
      }
      bitmap.recycle()
      source.delete()
    }
  }
}
