package expo.modules.forumcontentselection

import android.content.Context
import android.graphics.Path
import android.graphics.drawable.Drawable
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import kotlin.math.roundToInt

@RunWith(AndroidJUnit4::class)
class ForumSelectionIsolationProofTest {
  @Test
  fun edgeScrollDeltaScalesWithDensity() = onMainThread {
    val context = ApplicationProvider.getApplicationContext<Context>()
    val density = context.resources.displayMetrics.density
    val viewportHeightPx = (200f * density).roundToInt().coerceAtLeast(1)

    assertEquals(28f * density, forumEdgeScrollDeltaPx(viewportHeightPx.toFloat(), viewportHeightPx, density), 0.01f)
    assertEquals(-28f * density, forumEdgeScrollDeltaPx(0f, viewportHeightPx, density), 0.01f)
    assertEquals(0f, forumEdgeScrollDeltaPx(viewportHeightPx / 2f, viewportHeightPx, density), 0.01f)
  }

  @Test
  fun localHighlightUpdateInvalidatesItsTextOwner() = onMainThread {
    val highlight = ForumSelectionHighlightDrawable(0x440000FF)
    var invalidationCount = 0
    highlight.callback = object : Drawable.Callback {
      override fun invalidateDrawable(who: Drawable) {
        invalidationCount += 1
      }

      override fun scheduleDrawable(who: Drawable, what: Runnable, `when`: Long) = Unit

      override fun unscheduleDrawable(who: Drawable, what: Runnable) = Unit
    }

    highlight.update(Path(), 10, 10)
    assertEquals(1, invalidationCount)
    highlight.update(Path(), 10, 10)
    assertEquals(2, invalidationCount)
  }

  private fun onMainThread(block: () -> Unit) {
    InstrumentationRegistry.getInstrumentation().runOnMainSync(Runnable(block))
  }
}
