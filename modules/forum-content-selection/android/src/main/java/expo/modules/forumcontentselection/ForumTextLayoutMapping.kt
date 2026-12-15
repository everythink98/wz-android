package expo.modules.forumcontentselection

import android.text.Spanned
import android.text.style.ReplacementSpan
import android.widget.TextView

internal sealed interface ForumTextLayoutMapping {
  data class Ready(val offsets: ForumTextOffsetMap) : ForumTextLayoutMapping
  data object StaleLayout : ForumTextLayoutMapping
  data object NotOwner : ForumTextLayoutMapping
  data object AmbiguousReplacementRanges : ForumTextLayoutMapping
}

// Greedy matching finds the earliest assignment. In any other complete assignment,
// the last owner that moves must use a skipped view before the next match or at the end.
internal inline fun <Owner : Any> alignForumSelectionOwners(
  candidateCount: Int,
  ownerCount: Int,
  match: (candidateIndex: Int, ownerOrdinal: Int) -> Owner?
): List<Owner>? {
  if (ownerCount == 0) return emptyList()
  if (ownerCount > candidateCount) return null
  val owners = ArrayList<Owner>(ownerCount)
  for (candidate in 0 until candidateCount) {
    val next = owners.size
    val owner = if (next < ownerCount) match(candidate, next) else null
    if (owner != null) {
      owners.add(owner)
    } else if (next > 0 && match(candidate, next - 1) != null) {
      return null
    }
  }
  return owners.takeIf { it.size == ownerCount }
}

internal fun forumTextLayoutMapping(view: TextView, expectedLogicalText: String): ForumTextLayoutMapping {
  val layout = view.layout ?: return ForumTextLayoutMapping.StaleLayout
  val layoutText = layout.text
  val text = layoutText.toString()
  if (layoutText !== view.text && text != view.text.toString()) {
    return ForumTextLayoutMapping.StaleLayout
  }
  val replacementRanges = if (layoutText is Spanned) {
    layoutText.getSpans(0, layoutText.length, ReplacementSpan::class.java)
      .mapNotNull { span ->
        val start = layoutText.getSpanStart(span)
        val end = layoutText.getSpanEnd(span)
        if (start >= 0 && end > start) ForumRemovedTextRange(start, end) else null
      }
  } else {
    emptyList()
  }
  val removedRanges = when (
    val match = matchForumReplacementRanges(text, replacementRanges, expectedLogicalText)
  ) {
    is ForumReplacementRangeMatch.Unique -> match.removedRanges
    ForumReplacementRangeMatch.NoMatch -> return ForumTextLayoutMapping.NotOwner
    ForumReplacementRangeMatch.Ambiguous -> return ForumTextLayoutMapping.AmbiguousReplacementRanges
  }
  val offsets = ForumTextOffsetMap.create(text, removedRanges)
    ?: return ForumTextLayoutMapping.AmbiguousReplacementRanges
  return ForumTextLayoutMapping.Ready(offsets)
}
