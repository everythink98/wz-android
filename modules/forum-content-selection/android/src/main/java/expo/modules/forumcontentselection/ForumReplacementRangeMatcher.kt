package expo.modules.forumcontentselection

internal sealed interface ForumReplacementRangeMatch {
  data class Unique(val removedRanges: List<ForumRemovedTextRange>) : ForumReplacementRangeMatch
  data object NoMatch : ForumReplacementRangeMatch
  data object Ambiguous : ForumReplacementRangeMatch
}

private const val MAX_REPLACEMENT_RANGES = 512
private const val MAX_REPLACEMENT_STATES = 4_096

internal fun matchForumReplacementRanges(
  layoutText: String,
  replacementRanges: List<ForumRemovedTextRange>,
  expectedLogicalText: String
): ForumReplacementRangeMatch {
  if (replacementRanges.isEmpty()) {
    return if (layoutText == expectedLogicalText) ForumReplacementRangeMatch.Unique(emptyList())
    else ForumReplacementRangeMatch.NoMatch
  }
  val ranges = replacementRanges.distinct().sortedBy { it.start }
  if (ranges.size > MAX_REPLACEMENT_RANGES) return ForumReplacementRangeMatch.NoMatch
  var previousEnd = 0
  var replaceableLength = 0
  ranges.forEach { range ->
    if (range.start < previousEnd || range.start < 0 || range.end <= range.start || range.end > layoutText.length) {
      return ForumReplacementRangeMatch.NoMatch
    }
    replaceableLength += range.end - range.start
    previousEnd = range.end
  }
  // At most replaceableLength + 1 offsets coexist. Preserve the original fail-closed limit when it can be hit.
  val removalLimit = if (replaceableLength < MAX_REPLACEMENT_STATES) {
    layoutText.length - expectedLogicalText.length
  } else replaceableLength
  if (removalLimit == 0 && layoutText == expectedLogicalText) return ForumReplacementRangeMatch.Unique(emptyList())

  // All paths at the same logical offset have the same possible continuations.
  // After two paths meet they can never yield a unique match.
  var states: Map<Int, MatchPath> = mapOf(0 to MatchPath.KeptAll)
  var layoutCursor = 0
  for (range in ranges) {
    val required = range.start - layoutCursor
    val spanLength = range.end - range.start
    val next = mutableMapOf<Int, MatchPath>()
    for ((offset, path) in states) {
      if (!expectedLogicalText.regionMatches(offset, layoutText, layoutCursor, required)) continue
      val spanOffset = offset + required
      if (expectedLogicalText.regionMatches(spanOffset, layoutText, range.start, spanLength)) {
        next.addPath(spanOffset + spanLength, path)
      }
      if (range.end - spanOffset <= removalLimit) {
        next.addPath(spanOffset, if (path === MatchPath.Ambiguous) path else MatchPath.Removed(range, path))
      }
    }
    if (next.isEmpty() || next.size > MAX_REPLACEMENT_STATES) return ForumReplacementRangeMatch.NoMatch
    states = next
    layoutCursor = range.end
  }

  val tailLength = layoutText.length - layoutCursor
  val tailOffset = expectedLogicalText.length - tailLength
  var path = states[tailOffset] ?: return ForumReplacementRangeMatch.NoMatch
  if (!expectedLogicalText.regionMatches(tailOffset, layoutText, layoutCursor, tailLength)) {
    return ForumReplacementRangeMatch.NoMatch
  }
  if (path === MatchPath.Ambiguous) return ForumReplacementRangeMatch.Ambiguous
  val removed = mutableListOf<ForumRemovedTextRange>()
  while (path is MatchPath.Removed) {
    removed.add(path.range)
    path = path.previous
  }
  removed.reverse()
  return ForumReplacementRangeMatch.Unique(removed)
}

private sealed interface MatchPath {
  data object KeptAll : MatchPath
  data object Ambiguous : MatchPath
  class Removed(val range: ForumRemovedTextRange, val previous: MatchPath) : MatchPath
}

private fun MutableMap<Int, MatchPath>.addPath(offset: Int, path: MatchPath) {
  this[offset] = if (containsKey(offset)) MatchPath.Ambiguous else path
}
