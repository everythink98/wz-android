package expo.modules.forumcontentselection

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ForumSelectionGesturePolicyTest {
  @Test
  fun `local handle and visible row use the same root origin on either axis`() {
    for (windowOffset in listOf(0, 96, 180, -80)) {
      assertEquals(53f, forumCoordinateInRoot(13f, windowOffset + 40, windowOffset), 0f)
    }
  }

  @Test
  fun `missed long presses do not retain recycled rows before a selection starts`() {
    val alignments = mutableMapOf<Any, String>()
    repeat(42) { alignments.retainForumSelectionRow(Any(), false, "miss") }
    assertTrue(alignments.isEmpty())
    val selected = Any()
    alignments.retainForumSelectionRow(selected, true, "selected text")
    assertEquals("selected text", alignments[selected])
  }
  @Test
  fun `long press tolerance never exceeds locked four dp table pan threshold`() {
    assertEquals(12f, forumLongPressMotionTolerancePx(scaledTouchSlopPx = 30f, density = 3f), 0f)
    assertEquals(6f, forumLongPressMotionTolerancePx(scaledTouchSlopPx = 6f, density = 3f), 0f)
  }
}
