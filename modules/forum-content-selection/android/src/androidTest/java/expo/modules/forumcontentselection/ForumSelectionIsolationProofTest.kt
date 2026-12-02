package expo.modules.forumcontentselection

import android.content.Context
import android.graphics.Path
import android.graphics.drawable.Drawable
import android.view.View
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import org.junit.runner.RunWith
import kotlin.math.roundToInt

@RunWith(AndroidJUnit4::class)
class ForumSelectionIsolationProofTest {
  @Test
  fun edgeAutoScrollReportsFlashListCompatibleDpDeltaForThreeScreenViewport() = onMainThread {
    val context = ApplicationProvider.getApplicationContext<Context>()
    val density = context.resources.displayMetrics.density
    val viewportHeightPx = (200f * density).roundToInt().coerceAtLeast(1)
    val threeScreenContent = View(context).apply { minimumHeight = viewportHeightPx * 3 }
    assertEquals(viewportHeightPx * 3, threeScreenContent.minimumHeight)

    val event = requireNotNull(
      forumAutoScrollPayload(
        pointerYpx = viewportHeightPx.toFloat(),
        viewportHeightPx = viewportHeightPx,
        density = density
      )
    )
    val eventMap = event.asEventMap()
    assertEquals(28f, eventMap.getValue("delta") as Float, 0.01f)
    assertEquals(setOf("delta"), eventMap.keys)

    val topEvent = requireNotNull(
      forumAutoScrollPayload(
        pointerYpx = 0f,
        viewportHeightPx = viewportHeightPx,
        density = density
      )
    )
    assertEquals(-28f, topEvent.deltaDp, 0.01f)
    assertNull(
      forumAutoScrollPayload(
        pointerYpx = viewportHeightPx / 2f,
        viewportHeightPx = viewportHeightPx,
        density = density
      )
    )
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
