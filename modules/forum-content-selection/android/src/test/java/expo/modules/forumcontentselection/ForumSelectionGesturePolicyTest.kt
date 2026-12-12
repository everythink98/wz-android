package expo.modules.forumcontentselection

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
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
    repeat(42) { alignments.retainForumSelectionRow(Any(), false) { error("inactive row captured") } }
    assertTrue(alignments.isEmpty())
    val selected = Any()
    alignments.retainForumSelectionRow(selected, true) { "selected text" }
    assertEquals("selected text", alignments[selected])
  }

  @Test
  fun `only one complete ordered assignment may bind the row`() {
    fun align(views: String, owners: String) =
      alignForumSelectionOwners(views.length, owners.length) { view, owner ->
        view.takeIf { views[it] == owners[owner] }
      }
    assertEquals(emptyList<Int>(), align("decor", ""))
    assertEquals(listOf(1, 3, 4), align("-A-AB-", "AAB"))
    assertNull(align("AA-B", "AB"))
    assertNull(align("A-BB", "AB"))
    assertNull(align("AB-BC", "ABC"))
    assertNull(align("BA", "AB"))
    assertNull(align("AB", "ABC"))
  }

  @Test
  fun `a stale layout in the gap after the final match still defers the row`() {
    fun align(): List<Int>? = alignForumSelectionOwners(2, 1) { view, _ ->
      if (view == 1) return null
      view
    }
    assertNull(align())
  }

  @Test
  fun `long press tolerance never exceeds locked four dp table pan threshold`() {
    assertEquals(12f, forumLongPressMotionTolerancePx(scaledTouchSlopPx = 30f, density = 3f), 0f)
    assertEquals(6f, forumLongPressMotionTolerancePx(scaledTouchSlopPx = 6f, density = 3f), 0f)
  }
}
