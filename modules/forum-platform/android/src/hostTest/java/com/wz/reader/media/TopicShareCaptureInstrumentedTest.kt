package com.wz.reader

import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapRegionDecoder
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Rect
import android.os.SystemClock
import android.view.View
import android.view.ViewGroup
import android.view.accessibility.AccessibilityNodeInfo
import android.widget.FrameLayout
import android.widget.ScrollView
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import java.io.IOException
import java.io.OutputStream
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import kotlin.math.ceil

@RunWith(AndroidJUnit4::class)
class TopicShareCaptureInstrumentedTest {
  private val instrumentation get() = InstrumentationRegistry.getInstrumentation()

  private fun findView(root: View, testId: String): View? =
    if (root.getTag(com.facebook.react.R.id.react_test_id) == testId) root
    else if (root is ViewGroup) (0 until root.childCount).firstNotNullOfOrNull { findView(root.getChildAt(it), testId) }
    else null

  private fun awaitView(activity: android.app.Activity, testId: String): View {
    val deadline = SystemClock.elapsedRealtime() + 40_000
    while (SystemClock.elapsedRealtime() < deadline) {
      var view: View? = null
      instrumentation.runOnMainSync { view = findView(activity.window.decorView, testId) }
      view?.let { return it }
      SystemClock.sleep(25)
    }
    error("Missing $testId")
  }

  private fun awaitEnabledButton(label: String, action: (AccessibilityNodeInfo) -> Boolean = { true }) {
    fun find(node: AccessibilityNodeInfo?): AccessibilityNodeInfo? =
      if (node?.text?.toString()?.equals(label, ignoreCase = true) == true ||
        node?.contentDescription?.toString()?.equals(label, ignoreCase = true) == true) node
      else if (node != null) (0 until node.childCount).firstNotNullOfOrNull { find(node.getChild(it)) }
      else null
    val appPackage = instrumentation.targetContext.packageName
    val deadline = SystemClock.elapsedRealtime() + 40_000
    while (SystemClock.elapsedRealtime() < deadline) {
      val root = instrumentation.uiAutomation.rootInActiveWindow
      if (root?.packageName?.toString() == appPackage) {
        var node = find(root)
        while (node != null && !node.isClickable && node.isEnabled) node = node.parent
        if (node?.isClickable == true && node.isEnabled && node.isVisibleToUser && action(node)) return
      }
      SystemClock.sleep(25)
    }
    error("No enabled button for $label in $appPackage")
  }

  private fun click(label: String) = awaitEnabledButton(label) { it.performAction(AccessibilityNodeInfo.ACTION_CLICK) }

  @Suppress("DEPRECATION")
  @Test fun realFabricScrollViewAndExpoImageCaptureThroughTheJsBridge() {
    val context = instrumentation.targetContext
    val receipt = File(context.cacheDir, "topic-share-capture-proof.json")
    val activity = instrumentation.startActivitySync(Intent(context, MainActivity::class.java)
      .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK))
    var file: File? = null
    try {
      awaitView(activity, "long-capture-ready")
      val scroll = awaitView(activity, "long-capture-content") as ScrollView
      lateinit var content: ViewGroup
      var sourceWidth = 0
      var sourceHeight = 0
      val markers = mutableListOf<Pair<Rect, Int>>()
      instrumentation.runOnMainSync {
        content = scroll.getChildAt(0) as ViewGroup
        sourceWidth = content.width
        sourceHeight = content.height
        assertTrue(sourceHeight > 32_000)
        for ((testId, color) in listOf("long-capture-head" to android.graphics.Color.RED,
          "long-capture-image" to android.graphics.Color.BLUE, "long-capture-tail" to android.graphics.Color.GREEN)) {
          val marker = checkNotNull(findView(content, testId))
          val rect = Rect(0, 0, marker.width, marker.height)
          content.offsetDescendantRectToMyCoords(marker, rect)
          markers.add(rect to color)
        }
        scroll.scrollTo(0, 4096)
      }
      click("Capture")
      awaitView(activity, "long-capture-complete")
      val captured = File(android.net.Uri.parse(org.json.JSONObject(receipt.readText()).getString("uri")).path!!)
      file = captured
      assertEquals(File(context.cacheDir, "topic-share-captures").canonicalFile, captured.parentFile!!.canonicalFile)
      val decoder = checkNotNull(BitmapRegionDecoder.newInstance(captured.absolutePath, false))
      try {
        val scale = 1440.0 / sourceWidth
        assertEquals(1440, decoder.width)
        assertEquals(ceil(sourceHeight * scale).toInt(), decoder.height)
        for ((rect, color) in markers) {
          val x = (rect.centerX() * scale).toInt()
          val y = (rect.centerY() * scale).toInt()
          val pixel = checkNotNull(decoder.decodeRegion(Rect(x, y, x + 1, y + 1), null))
          try { assertEquals("marker $rect", color, pixel.getPixel(0, 0)) } finally { pixel.recycle() }
        }
      } finally { decoder.recycle() }
      instrumentation.runOnMainSync {
        assertEquals(4096, scroll.scrollY)
        assertEquals(sourceWidth, content.width)
        assertEquals(sourceHeight, content.height)
      }
      click("Release")
      awaitView(activity, "long-capture-released")
      assertFalse(captured.exists())
      instrumentation.sendStatus(0, android.os.Bundle().apply {
        putString("stream", "\nLONG_CAPTURE_BRIDGE source=${sourceWidth}x$sourceHeight markers=3 file=released scroll=unchanged\n")
      })
    } finally {
      file?.delete()
      receipt.delete()
      instrumentation.runOnMainSync { activity.finish() }
    }
  }

  @Suppress("DEPRECATION")
  @Test fun singleLongPngIncludesAllRowsAndKeepsEveryBitmapUnder256Rows() = runBlocking(Dispatchers.IO) {
    val context = instrumentation.targetContext
    val activity = instrumentation.startActivitySync(Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    val directory = File(context.cacheDir, "topic-share-pixels-proof-${System.nanoTime()}")
    fun color(y: Int): Int = (0xff000000L or ((y - y % 12).toLong() shl 8) or 0x31L).toInt()
    try {
      for ((sourceWidth, sourceHeight) in listOf(360 to 1200, 1080 to 3600, 360 to 10_001, 720 to 20_001,
        1080 to 30_002, 1440 to 40_000, 1440 to 40_001, 1920 to 53_333)) {
        lateinit var scroll: ScrollView
        val width = 1440
        val scale = width.toDouble() / sourceWidth
        val height = ceil(sourceHeight * scale).toInt()
        val draws = AtomicInteger()
        instrumentation.runOnMainSync {
          val content = object : View(context) {
            private val paint = Paint().apply { isAntiAlias = false }
            override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
              setMeasuredDimension(sourceWidth, sourceHeight)
            }
            override fun onDraw(canvas: Canvas) {
              if (!canvas.isHardwareAccelerated) draws.incrementAndGet()
              val clip = canvas.clipBounds
              // Twelve source rows have integer edges at every tested output scale.
              for (y in maxOf(0, clip.top / 12 * 12) until minOf(sourceHeight, clip.bottom) step 12) {
                paint.color = color(y)
                canvas.drawRect(0f, y.toFloat(), sourceWidth.toFloat(), minOf(y + 12, sourceHeight).toFloat(), paint)
              }
            }
          }
          scroll = ScrollView(context).apply {
            addView(content, FrameLayout.LayoutParams(sourceWidth, sourceHeight))
            isFillViewport = false
          }
          activity.setContentView(scroll, ViewGroup.LayoutParams(sourceWidth, 200))
          scroll.measure(View.MeasureSpec.makeMeasureSpec(sourceWidth, View.MeasureSpec.EXACTLY), View.MeasureSpec.makeMeasureSpec(200, View.MeasureSpec.EXACTLY))
          scroll.layout(0, 0, sourceWidth, 200)
          scroll.scrollTo(0, 4096)
        }
        var allocations = 0
        val result = captureTopicShareContent(scroll, directory, {}, createBitmap = { bitmapWidth, bitmapHeight ->
          allocations++
          assertEquals(width, bitmapWidth)
          assertTrue(bitmapHeight in 1..256)
          Bitmap.createBitmap(bitmapWidth, bitmapHeight, Bitmap.Config.ARGB_8888)
        })
        assertEquals(1, allocations)
        assertEquals(width, result.width)
        assertEquals(height, result.height)
        assertTrue(draws.get() >= (height + 255) / 256)
        val decoder = checkNotNull(BitmapRegionDecoder.newInstance(result.file.absolutePath, false))
        try {
          assertEquals(width, decoder.width)
          assertEquals(height, decoder.height)
          val rows = listOf(0, 1, 255, 256, 257, 511, 512, 31_999, 32_000, height - 2, height - 1).filter { it < height }
          for (top in rows) {
            val bitmap = checkNotNull(decoder.decodeRegion(Rect(0, top, width, top + 1), null))
            try {
              val sourceY = ((top + 0.5) / scale).toInt()
              for (x in 0 until width) {
                assertEquals("sourceWidth=$sourceWidth pixel $x,$top", color(sourceY), bitmap.getPixel(x, 0))
              }
            } finally { bitmap.recycle() }
          }
        } finally { decoder.recycle() }
        instrumentation.runOnMainSync {
          assertEquals(minOf(4096, sourceHeight - 200), scroll.scrollY)
          assertEquals(sourceWidth, scroll.getChildAt(0).width)
          assertEquals(sourceHeight, scroll.getChildAt(0).height)
        }
        assertEquals(listOf(result.file), directory.listFiles()!!.toList())
        assertTrue(result.file.delete())
      }

      lateinit var textScroll: ScrollView
      val text = "Clear text 0123456789"
      instrumentation.runOnMainSync {
        val content = object : View(context) {
          private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = android.graphics.Color.BLACK; textSize = 18f }
          override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) { setMeasuredDimension(360, 60) }
          override fun onDraw(canvas: Canvas) { canvas.drawText(text, 8f, 30f, paint) }
        }
        textScroll = ScrollView(context).apply { addView(content, FrameLayout.LayoutParams(360, 60)) }
        activity.setContentView(textScroll, ViewGroup.LayoutParams(360, 60))
        textScroll.measure(View.MeasureSpec.makeMeasureSpec(360, View.MeasureSpec.EXACTLY),
          View.MeasureSpec.makeMeasureSpec(60, View.MeasureSpec.EXACTLY))
        textScroll.layout(0, 0, 360, 60)
        assertEquals("text fixture width", 360, content.width)
        assertEquals("text fixture height", 60, content.height)
      }
      val result = captureTopicShareContent(textScroll, directory, {})
      val captured = checkNotNull(BitmapFactory.decodeFile(result.file.absolutePath))
      val lowResolution = Bitmap.createBitmap(360, 60, Bitmap.Config.ARGB_8888)
      try {
        lowResolution.eraseColor(android.graphics.Color.WHITE)
        Canvas(lowResolution).drawText(text, 8f, 30f,
          Paint(Paint.ANTI_ALIAS_FLAG).apply { color = android.graphics.Color.BLACK; textSize = 18f })
        assertEquals(1440, captured.width)
        assertEquals(240, captured.height)
        val enlarged = Bitmap.createScaledBitmap(lowResolution, 1440, 240, true)
        try {
          val capturedPixels = IntArray(1440 * 240)
          val enlargedPixels = IntArray(1440 * 240)
          captured.getPixels(capturedPixels, 0, 1440, 0, 0, 1440, 240)
          enlarged.getPixels(enlargedPixels, 0, 1440, 0, 0, 1440, 240)
          val capturedEdges = capturedPixels.count { android.graphics.Color.red(it) in 1..254 }
          val enlargedEdges = enlargedPixels.count { android.graphics.Color.red(it) in 1..254 }
          instrumentation.sendStatus(0, android.os.Bundle().apply {
            putString("stream", "\nLONG_CAPTURE_TEXT_EDGES captured=$capturedEdges bitmapEnlargement=$enlargedEdges\n")
          })
          assertTrue("text must contain opaque glyph strokes", capturedPixels.any { it == android.graphics.Color.BLACK })
          assertTrue("text must retain antialiasing", capturedEdges > 0)
          assertTrue("native text must have fewer blurred edge pixels than bitmap enlargement", capturedEdges < enlargedEdges)
        } finally { enlarged.recycle() }
      } finally { captured.recycle(); lowResolution.recycle(); result.file.delete() }
    } finally {
      directory.deleteRecursively()
      instrumentation.runOnMainSync { activity.finish() }
    }
  }

  @Test fun realShareSheetPreservesOriginalImageDetailAndExportsOnePng() {
    val context = instrumentation.targetContext
    val directory = File(context.cacheDir, "topic-share")
    val existing = directory.listFiles()?.toSet() ?: emptySet()
    val activity = instrumentation.startActivitySync(Intent(context, MainActivity::class.java)
      .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK))
    var file: File? = null
    try {
      awaitView(activity, "long-capture-ready")
      click("Open share sheet")
      click("分享图片")
      val deadline = SystemClock.elapsedRealtime() + 40_000
      while (SystemClock.elapsedRealtime() < deadline) {
        file = directory.listFiles()?.singleOrNull { it !in existing && it.extension == "png" }
        if (file != null) break
        SystemClock.sleep(25)
      }
      val captured = checkNotNull(file) { "Share sheet did not export its PNG" }
      val chooserPackage = checkNotNull(context.packageManager.resolveActivity(
        Intent.createChooser(Intent(Intent.ACTION_SEND).setType("image/png"), ""), 0)?.activityInfo?.packageName)
      val chooserDeadline = SystemClock.elapsedRealtime() + 20_000
      while (SystemClock.elapsedRealtime() < chooserDeadline &&
        instrumentation.uiAutomation.rootInActiveWindow?.packageName?.toString() != chooserPackage) {
        SystemClock.sleep(25)
      }
      assertEquals("system share chooser must appear", chooserPackage,
        instrumentation.uiAutomation.rootInActiveWindow?.packageName?.toString())
      val bitmap = checkNotNull(BitmapFactory.decodeFile(captured.absolutePath))
      try {
        assertEquals(1440, bitmap.width)
        var maximumTransitions = 0
        var rightAlignedRows = 0
        for (y in 0 until bitmap.height step 8) {
          var previous = 0
          var transitions = 0
          var firstBlue = bitmap.width
          var bluePixels = 0
          for (x in 0 until bitmap.width) {
            val color = bitmap.getPixel(x, y)
            val stripe = when {
              android.graphics.Color.red(color) > 220 && android.graphics.Color.blue(color) < 35 -> 1
              android.graphics.Color.blue(color) > 220 && android.graphics.Color.red(color) < 35 -> 2
              else -> 0
            }
            if (stripe == 2) {
              firstBlue = minOf(firstBlue, x)
              bluePixels++
            }
            if (stripe != 0) {
              if (previous != 0 && previous != stripe) transitions++
              previous = stripe
            }
          }
          maximumTransitions = maxOf(maximumTransitions, transitions)
          // The 48 dp square sits in the last quarter of the paper. The striped original spans the full column.
          if (firstBlue > bitmap.width * 3 / 4 && bluePixels > bitmap.width / 15) rightAlignedRows++
        }
        assertTrue("original image stripe detail must survive preview and export", maximumTransitions >= 170)
        assertTrue("paragraph alignment must reach the exported picture", rightAlignedRows * 8 > bitmap.width / 15)
        instrumentation.sendStatus(0, android.os.Bundle().apply {
          putString("stream", "\nSHARE_SHEET_PNG size=${bitmap.width}x${bitmap.height} bytes=${captured.length()} stripeTransitions=$maximumTransitions\n")
        })
      } finally { bitmap.recycle() }
      instrumentation.sendKeyDownUpSync(android.view.KeyEvent.KEYCODE_BACK)
      awaitEnabledButton("分享图片")
      assertEquals("canceling the chooser must retain the single exported PNG", listOf(captured),
        directory.listFiles().orEmpty().filter { it !in existing && it.extension == "png" })
    } finally {
      file?.delete()
      instrumentation.runOnMainSync { activity.finish() }
    }
  }

  @Test fun cancellationDiskFailureAndChangingLayoutDiscardThePartialPng() = runBlocking(Dispatchers.IO) {
    val context = instrumentation.targetContext
    val activity = instrumentation.startActivitySync(Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    val directory = File(context.cacheDir, "topic-share-failure-proof-${System.nanoTime()}")
    try {
      for (mode in listOf("cancel", "disk", "layout")) {
        val draws = AtomicInteger()
        lateinit var scroll: ScrollView
        instrumentation.runOnMainSync {
          val content = object : View(context) {
            override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
              setMeasuredDimension(67, 1025)
            }
            override fun onDraw(canvas: Canvas) {
              canvas.drawColor(android.graphics.Color.BLUE)
              if (!canvas.isHardwareAccelerated && draws.incrementAndGet() == 2 && mode == "layout") {
                layout(left, top, right, bottom + 1)
              }
            }
          }
          scroll = ScrollView(context).apply { addView(content, FrameLayout.LayoutParams(67, 1025)) }
          activity.setContentView(scroll, ViewGroup.LayoutParams(67, 200))
          scroll.measure(View.MeasureSpec.makeMeasureSpec(67, View.MeasureSpec.EXACTLY), View.MeasureSpec.makeMeasureSpec(200, View.MeasureSpec.EXACTLY))
          scroll.layout(0, 0, 67, 200)
        }
        val failure = try {
          captureTopicShareContent(scroll, directory,
            checkActive = { if (mode == "cancel" && draws.get() >= 2) throw IOException("canceled") },
            openOutput = { file ->
              val output = file.outputStream()
              object : OutputStream() {
                override fun write(value: Int) {
                  if (mode == "disk" && draws.get() >= 2) throw IOException("disk full")
                  output.write(value)
                }
                override fun close() { output.close() }
              }
            })
          null
        } catch (error: Exception) { error }
        assertNotNull("$mode must fail", failure)
        assertTrue("$mode must fail after drawing has started", draws.get() >= 2)
        assertEquals(when (mode) {
          "cancel" -> "canceled"
          "disk" -> "disk full"
          else -> "分享图片正文已变化，请重试。"
        }, failure?.message)
        assertTrue(directory.isDirectory)
        assertEquals(0, directory.listFiles()!!.size)
      }
    } finally {
      directory.deleteRecursively()
      instrumentation.runOnMainSync { activity.finish() }
    }
  }
}
