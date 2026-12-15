package expo.modules.forumcontentselection

internal data class ForumRemovedTextRange(
  val start: Int,
  val end: Int
)

/**
 * Maps the UTF-16 text owned by Android Layout to the compiler's logical text.
 * Removed ranges are read from public ReplacementSpan metadata; this class never mutates the Spanned text.
 */
internal class ForumTextOffsetMap private constructor(
  val logicalText: String,
  val removedRanges: List<ForumRemovedTextRange>,
  private val offsets: Offsets?
) {
  private class Offsets(val logical: IntArray, val before: IntArray, val after: IntArray)

  // Without removed spans both coordinate systems are the original UTF-16 string.
  private fun lookup(table: IntArray?, offset: Int): Int =
    if (table == null) offset.coerceIn(0, logicalText.length) else table[offset.coerceIn(0, table.lastIndex)]

  fun layoutToLogical(offset: Int): Int = lookup(offsets?.logical, offset)

  fun logicalToLayoutBefore(offset: Int): Int = lookup(offsets?.before, offset)

  fun logicalToLayoutAfter(offset: Int): Int = lookup(offsets?.after, offset)

  fun layoutOffset(offset: Int, affinity: ForumSelectionAffinity): Int = when (affinity) {
    ForumSelectionAffinity.Upstream -> logicalToLayoutBefore(offset)
    ForumSelectionAffinity.Downstream -> logicalToLayoutAfter(offset)
  }

  fun removedRangeAt(layoutOffset: Int): ForumRemovedTextRange? {
    var low = 0
    var high = removedRanges.size
    // A boundary shared by adjacent spans belongs to the earlier span.
    while (low < high) {
      val mid = (low + high) ushr 1
      if (removedRanges[mid].end < layoutOffset) low = mid + 1 else high = mid
    }
    return removedRanges.getOrNull(low)?.takeIf { it.start <= layoutOffset }
  }

  companion object {
    fun create(layoutText: String, removedRanges: List<ForumRemovedTextRange>): ForumTextOffsetMap? {
      if (removedRanges.isEmpty()) return ForumTextOffsetMap(layoutText, emptyList(), null)
      val sorted = removedRanges.sortedBy { it.start }
      var previousEnd = 0
      var logicalLength = layoutText.length
      sorted.forEach { range ->
        if (range.start < previousEnd || range.start < 0 || range.end <= range.start || range.end > layoutText.length) {
          return null
        }
        logicalLength -= range.end - range.start
        previousEnd = range.end
      }

      val layoutToLogical = IntArray(layoutText.length + 1)
      val before = IntArray(logicalLength + 1)
      val after = IntArray(logicalLength + 1)
      val logicalText = buildString(logicalLength) {
        var cursor = 0
        var nextRange = 0
        while (cursor < layoutText.length) {
          val range = sorted.getOrNull(nextRange)
          if (range != null && cursor == range.start) {
            // Adjacent spans share one offset. Only its downstream edge moves.
            while (cursor < range.end) layoutToLogical[++cursor] = length
            after[length] = cursor
            nextRange++
          } else {
            append(layoutText[cursor++])
            layoutToLogical[cursor] = length
            before[length] = cursor
            after[length] = cursor
          }
        }
      }
      return ForumTextOffsetMap(logicalText, sorted, Offsets(layoutToLogical, before, after))
    }
  }
}
