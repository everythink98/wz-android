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
import com.facebook.react.uimanager.ThemedReactContext
import com.facebook.react.uimanager.UIManagerHelper
import java.io.File
import java.util.concurrent.TimeUnit
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class PreviewRegionRenderingInstrumentedTest {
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
    var mounted: PreviewRegionImageView? = null
    try {
      bitmap.eraseColor(Color.RED)
      Canvas(bitmap).drawRect(48f, 0f, 96f, 64f, Paint().apply { color = Color.BLUE })
      source.outputStream().use { assertTrue(bitmap.compress(Bitmap.CompressFormat.PNG, 100, it)) }
      awaitImageRuntimeProof(instrumentation, activity)
      instrumentation.runOnMainSync {
        val proof = requireNotNull(activity.window.decorView.findViewWithTag<View>("image-runtime-proof"))
        val themed = UIManagerHelper.getReactContext(proof) as ThemedReactContext
        val view = PreviewRegionImageView(themed)
        mounted = view
        view.id = View.generateViewId()
        activity.findViewById<ViewGroup>(android.R.id.content).addView(view, FrameLayout.LayoutParams(width, height))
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
            left = bitmap.getPixel(8, 32)
            right = bitmap.getPixel(80, 32)
          }
          if (left == expectedLeft && right == expectedRight) return
          Thread.sleep(16)
        } while (System.nanoTime() < deadline)
        assertEquals("$region left pixel", expectedLeft, left)
        assertEquals("$region right pixel", expectedRight, right)
      }
      checkPixels("right viewport", Color.TRANSPARENT, Color.BLUE)
      instrumentation.runOnMainSync {
        manager.setViewport(view, JavaOnlyMap.of("x", 0.0, "y", 0.0, "width", 0.5, "height", 1.0))
      }
      checkPixels("left viewport", Color.RED, Color.TRANSPARENT)
      instrumentation.runOnMainSync { manager.setSuspended(view, true) }
      checkPixels("suspended", Color.TRANSPARENT, Color.TRANSPARENT)
    } finally {
      instrumentation.runOnMainSync {
        mounted?.let { (it.parent as? ViewGroup)?.removeView(it) }
        activity.finish()
      }
      bitmap.recycle()
      source.delete()
    }
  }
}
