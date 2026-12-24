package com.wz.reader

import android.app.Application
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.drawable.BitmapDrawable
import android.widget.ImageView
import com.bumptech.glide.load.Options
import com.bumptech.glide.load.resource.drawable.UnitDrawableDecoder
import java.io.ByteArrayOutputStream
import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], manifest = Config.NONE, application = Application::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class TopicShareImageTest {
  private fun image(color: Int): BitmapDrawable {
    val pixels = Bitmap.createBitmap(80, 321, Bitmap.Config.ARGB_8888)
    pixels.eraseColor(color)
    for (y in 0 until pixels.height) pixels.setPixel(y % pixels.width, y, Color.argb(128, y % 256, 20, 30))
    return BitmapDrawable(RuntimeEnvironment.getApplication().resources, pixels)
  }

  private fun png(drawable: BitmapDrawable) = ByteArrayOutputStream().use {
    check(drawable.bitmap.compress(Bitmap.CompressFormat.PNG, 100, it))
    it.toByteArray()
  }

  @Test fun packedImageReportsDecodedPixelsAfterDensityChange() {
    val source = image(Color.GREEN)
    source.bitmap.density = 420
    source.setTargetDensity(560)
    assertNotEquals(source.bitmap.width, source.intrinsicWidth)
    val packed = requireNotNull(ShareRaster.matching(png(source), source))
    assertEquals(source.bitmap.width, packed.intrinsicWidth)
    assertEquals(source.bitmap.height, packed.intrinsicHeight)
  }

  @Test fun rejectsStalePixelsCorruptionAndResizedSources() {
    val reference = image(Color.RED)
    assertNull(ShareRaster.matching(png(image(Color.GREEN)), reference))
    assertNull(ShareRaster.matching(byteArrayOf(1, 2, 3), reference))
    val scaled = Bitmap.createScaledBitmap(reference.bitmap, 40, 160, true)
    assertNull(ShareRaster.matching(png(reference), BitmapDrawable(RuntimeEnvironment.getApplication().resources, scaled)))
  }

  @Test fun clearingThePreviousGlideViewDoesNotDropTheCurrentPreviewCallback() {
    val reference = image(Color.RED)
    val source = requireNotNull(ShareRaster.matching(png(reference), reference))
    val resource = requireNotNull(UnitDrawableDecoder().decode(source, 80, 321, Options()))
    val previous = ImageView(RuntimeEnvironment.getApplication())
    val current = ImageView(RuntimeEnvironment.getApplication())
    previous.setImageDrawable(resource.get())
    current.setImageDrawable(resource.get())
    previous.setImageDrawable(null)
    assertSame(current, current.drawable.callback)
  }

  @Test fun abortsIfTheImageChangesDuringTheBackgroundDecode() {
    val sources = listOf(image(Color.GREEN), image(Color.BLUE)).map { requireNotNull(ShareRaster.matching(png(it), it)) }
    val strip = Bitmap.createBitmap(80, 100, Bitmap.Config.ARGB_8888)
    ShareStripCanvas(strip).use { canvas ->
      var pass = 0
      assertThrows(IllegalStateException::class.java) {
        runBlocking {
          canvas.render({}) {
            val source = sources[pass++]
            source.setBounds(0, 0, 80, 321)
            source.draw(canvas)
          }
        }
      }
    }
  }

  @Test fun scaledStripsDecodeOnlyIntersectingOriginalsAndPreserveEveryPixel() = runBlocking {
    val originals = listOf(image(Color.BLUE), image(Color.GREEN), image(Color.RED))
    val sources = originals.map { requireNotNull(ShareRaster.matching(png(it), it)) }
    val width = 158
    val height = 1800
    val expected = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
    val actual = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
    fun draw(canvas: Canvas, images: List<android.graphics.drawable.Drawable>, top: Int) {
      val checkpoint = canvas.save()
      canvas.drawColor(Color.WHITE)
      canvas.translate(0f, -top.toFloat())
      canvas.scale(1.5f, 1.5f)
      images.forEachIndexed { i, image ->
        image.setBounds(3, i * 400, 100, i * 400 + 400)
        image.draw(canvas)
      }
      canvas.restoreToCount(checkpoint)
    }
    val baseline = Canvas(expected)
    val output = Canvas(actual)
    val strip = Bitmap.createBitmap(width, TOPIC_SHARE_STRIP_HEIGHT, Bitmap.Config.ARGB_8888)
    val originalCanvas = Canvas(strip)
    var decodes = 0
    ShareStripCanvas(strip).use { canvas ->
      for (top in 0 until height step strip.height) {
        draw(originalCanvas, originals, top)
        baseline.drawBitmap(strip, 0f, top.toFloat(), null)
        canvas.render({ decodes++ }) { draw(canvas, sources, top) }
        if (top == 0) assertEquals(1, decodes)
        output.drawBitmap(strip, 0f, top.toFloat(), null)
      }
    }
    assertEquals(3, decodes)
    for (y in 0 until height) for (x in 0 until width) {
      assertEquals("pixel ($x, $y)", expected.getPixel(x, y), actual.getPixel(x, y))
    }
  }
}
