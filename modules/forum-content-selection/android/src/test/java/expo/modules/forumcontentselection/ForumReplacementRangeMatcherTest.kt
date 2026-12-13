package expo.modules.forumcontentselection

import org.junit.Assert.assertEquals
import org.junit.Test

class ForumReplacementRangeMatcherTest {
  @Test
  fun `equal and shorter text still fail closed above the replacement state limit`() {
    var end = 0
    val ranges = List(12) { bit ->
      val start = end
      end += 1 shl bit
      ForumRemovedTextRange(start, end)
    }
    val text = "x".repeat(end)
    assertEquals(ForumReplacementRangeMatch.Unique(emptyList()), matchForumReplacementRanges(text, ranges, text))
    val more = ranges + ForumRemovedTextRange(end, end + 1)
    assertEquals(ForumReplacementRangeMatch.NoMatch, matchForumReplacementRanges(text + "x", more, text + "x"))
    assertEquals(ForumReplacementRangeMatch.NoMatch, matchForumReplacementRanges(text + "xx", more, text + "x"))
  }

  @Test
  fun `plain text must match exactly and equal text cannot excuse overlapping spans`() {
    assertEquals(ForumReplacementRangeMatch.Unique(emptyList()), matchForumReplacementRanges("a", emptyList(), "a"))
    assertEquals(ForumReplacementRangeMatch.NoMatch, matchForumReplacementRanges("a", emptyList(), "b"))
    assertEquals(
      ForumReplacementRangeMatch.NoMatch,
      matchForumReplacementRanges("abc", listOf(ForumRemovedTextRange(0, 2), ForumRemovedTextRange(1, 3)), "abc")
    )
  }

  @Test
  fun `keeps Unicode emoji ReplacementSpan while removing inline media placeholder`() {
    val emoji = "\uD83D\uDE00"
    assertEquals(
      ForumReplacementRangeMatch.Unique(listOf(ForumRemovedTextRange(3, 4))),
      matchForumReplacementRanges(
        layoutText = "A${emoji}0B",
        replacementRanges = listOf(ForumRemovedTextRange(1, 3), ForumRemovedTextRange(3, 4)),
        expectedLogicalText = "A${emoji}B"
      )
    )
  }

  @Test
  fun `fails closed when more than one ReplacementSpan subset matches compiler text`() {
    assertEquals(
      ForumReplacementRangeMatch.Ambiguous,
      matchForumReplacementRanges(
        layoutText = "00",
        replacementRanges = listOf(ForumRemovedTextRange(0, 1), ForumRemovedTextRange(1, 2)),
        expectedLogicalText = "0"
      )
    )
  }

  @Test
  fun `fails closed when no atomic ReplacementSpan subset matches compiler text`() {
    assertEquals(
      ForumReplacementRangeMatch.NoMatch,
      matchForumReplacementRanges(
        layoutText = "A0B",
        replacementRanges = listOf(ForumRemovedTextRange(1, 2)),
        expectedLogicalText = "AX"
      )
    )
  }
}
