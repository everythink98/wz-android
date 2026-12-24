package expo.modules.image.events

import android.graphics.Bitmap
import android.graphics.drawable.BitmapDrawable
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33], manifest = Config.NONE)
class GlideRequestListenerTest {
  @Test
  fun emptyBitmapDrawableFallsBackToReportedDimensions() {
    val drawable = BitmapDrawable(RuntimeEnvironment.getApplication().resources, null as Bitmap?)
    assertEquals(68 to 342, resolveImageLoadDimensions(-1, -1, 68, 342, drawable))
  }

  @Test
  fun decodedBitmapReportsPixelDimensionsAcrossScreenDensities() {
    val bitmap = Bitmap.createBitmap(48, 36, Bitmap.Config.ARGB_8888).apply { density = 420 }
    val drawable = BitmapDrawable(RuntimeEnvironment.getApplication().resources, bitmap)
    drawable.setTargetDensity(560)
    assertEquals(64, drawable.intrinsicWidth)
    assertEquals(
      48 to 36,
      resolveImageLoadDimensions(-1, -1, drawable.intrinsicWidth, drawable.intrinsicHeight, drawable)
    )
  }

  @Test
  fun usesOriginalDimensionsCapturedDuringDownsampling() {
    assertEquals(
      1_000 to 5_000,
      resolveImageLoadDimensions(
        sourceWidth = 1_000,
        sourceHeight = 5_000,
        decodedWidth = 68,
        decodedHeight = 342
      )
    )
  }

  @Test
  fun fallsBackToDecodedDimensionsWhenOriginalDimensionsAreUnavailable() {
    assertEquals(
      68 to 342,
      resolveImageLoadDimensions(
        sourceWidth = -1,
        sourceHeight = -1,
        decodedWidth = 68,
        decodedHeight = 342
      )
    )
    assertEquals(
      68 to 342,
      resolveImageLoadDimensions(
        sourceWidth = 1_000,
        sourceHeight = -1,
        decodedWidth = 68,
        decodedHeight = 342
      )
    )
  }
}
