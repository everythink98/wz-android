package expo.modules.forumcontentselection

import org.json.JSONArray
import org.json.JSONObject

internal data class ForumSelectionRowDefinition(
  val documentId: String,
  val rowKey: String,
  val nativeId: String,
  val selectionToken: String
)

internal enum class ForumSelectionAffinity {
  Upstream,
  Downstream
}

internal data class ForumSelectionAnchor(
  val documentId: String,
  val revision: String,
  val rowKey: String,
  val ownerOrdinal: Int,
  val utf16Offset: Int,
  val affinity: ForumSelectionAffinity
)

internal data class ForumSelectionRange(
  val start: ForumSelectionAnchor,
  val end: ForumSelectionAnchor
)

private fun comparePositions(
  left: ForumSelectionAnchor,
  right: ForumSelectionAnchor,
  leftRow: Int,
  rightRow: Int
): Int {
  if (leftRow != rightRow) return leftRow.compareTo(rightRow)
  if (left.ownerOrdinal != right.ownerOrdinal) return left.ownerOrdinal.compareTo(right.ownerOrdinal)
  if (left.utf16Offset != right.utf16Offset) return left.utf16Offset.compareTo(right.utf16Offset)
  return left.affinity.compareTo(right.affinity)
}

internal data class ForumOwnerSelectionSlice(
  val startOffset: Int,
  val startAffinity: ForumSelectionAffinity,
  val endOffset: Int,
  val endAffinity: ForumSelectionAffinity
)

internal enum class ForumSelectionFailure(val eventCode: String) {
  BlankIdentity("blank-identity"),
  DuplicateNativeId("duplicate-native-id"),
  DuplicateRowKey("duplicate-row-key"),
  InvalidSelectionToken("invalid-selection-token"),
  RevisionReused("revision-reused")
}

internal sealed interface ForumSelectionUpdate {
  data object Applied : ForumSelectionUpdate
  data class Invalid(val failure: ForumSelectionFailure) : ForumSelectionUpdate
}

private data class CopyInsertion(
  val at: Int,
  val text: String
)

private data class OwnerToken(
  val text: String,
  val tape: List<CopyInsertion>,
  val trailing: String
) {
  fun appendSlice(
    output: StringBuilder,
    start: Int = 0,
    end: Int = text.length,
    includeInsertionsAtStart: Boolean = true,
    includeInsertionsAtEnd: Boolean = true
  ) {
    if (start > end) return
    var cursor = start
    for (insertion in tape) {
      if (insertion.at > end) break
      if (insertion.at < start) continue
      if (insertion.at == start && !includeInsertionsAtStart) continue
      if (insertion.at == end && !includeInsertionsAtEnd) continue
      output.append(text, cursor, insertion.at)
      output.append(insertion.text)
      cursor = insertion.at
    }
    output.append(text, cursor, end)
  }
}

private data class SelectionToken(
  val prefix: String,
  val owners: List<OwnerToken>
) {
  fun appendTo(output: StringBuilder) {
    output.append(prefix)
    for (owner in owners) {
      owner.appendSlice(output)
      output.append(owner.trailing)
    }
  }
}

private data class ParsedRow(
  val definition: ForumSelectionRowDefinition,
  val token: SelectionToken
)

internal class ForumSelectionDocument {
  private class CompiledDocument(
    val revision: String,
    val rows: List<ParsedRow>,
    val rowIndexesByKey: Map<String, Int>,
    val rowsByNativeId: Map<String, ForumSelectionRowDefinition>
  ) {
    fun row(key: String): ParsedRow? = rowIndexesByKey[key]?.let { rows[it] }

    fun matches(definitions: List<ForumSelectionRowDefinition>): Boolean =
      rows.size == definitions.size && rows.indices.all { rows[it].definition == definitions[it] }

    fun boundary(documentId: String, towardEnd: Boolean): ParsedRow? {
      val indexes = if (towardEnd) rows.indices.reversed() else rows.indices
      for (index in indexes) {
        val row = rows[index]
        if (row.definition.documentId == documentId && row.token.owners.isNotEmpty()) return row
      }
      return null
    }
  }

  private sealed interface Selection {
    val range: ForumSelectionRange?
    data object Empty : Selection { override val range: ForumSelectionRange? = null }
    data class Range(override val range: ForumSelectionRange) : Selection
    data class All(override val range: ForumSelectionRange) : Selection
  }

  // Keep the raw handle order for dragging. Highlighting and copying use the
  // same document order, derived once when a validated selection changes.
  private class SelectionBounds(document: CompiledDocument, raw: ForumSelectionRange) {
    val range: ForumSelectionRange
    val firstRow: Int
    val lastRow: Int

    init {
      val start = document.rowIndexesByKey.getValue(raw.start.rowKey)
      val end = document.rowIndexesByKey.getValue(raw.end.rowKey)
      firstRow = minOf(start, end)
      lastRow = maxOf(start, end)
      range = if (comparePositions(raw.start, raw.end, start, end) <= 0) {
        raw
      } else {
        ForumSelectionRange(raw.end, raw.start)
      }
    }

    fun includes(row: Int, owner: Int): Boolean =
      (row > firstRow || row == firstRow && owner >= range.start.ownerOrdinal) &&
        (row < lastRow || row == lastRow && owner <= range.end.ownerOrdinal)

    fun startIn(row: Int, owner: Int) = range.start.takeIf { row == firstRow && owner == it.ownerOrdinal }
    fun endIn(row: Int, owner: Int) = range.end.takeIf { row == lastRow && owner == it.ownerOrdinal }
  }

  private sealed interface DocumentState {
    data object Disabled : DocumentState
    data class Ready(val document: CompiledDocument, val selection: Selection) : DocumentState {
      val bounds = selection.range?.let { SelectionBounds(document, it) }
    }
  }
  private var state: DocumentState = DocumentState.Disabled

  val isEnabled: Boolean
    get() = state is DocumentState.Ready

  fun reset() {
    state = DocumentState.Disabled
  }

  fun replace(nextRevision: String, nextDefinitions: List<ForumSelectionRowDefinition>): ForumSelectionUpdate {
    val current = (state as? DocumentState.Ready)?.document
    if (current != null && current.revision == nextRevision && current.matches(nextDefinitions)) {
      return ForumSelectionUpdate.Applied
    }

    if (nextRevision.isBlank()) return invalidate(ForumSelectionFailure.BlankIdentity)
    val indexes = HashMap<String, Int>(nextDefinitions.size)
    val nativeRows = HashMap<String, ForumSelectionRowDefinition>(nextDefinitions.size)
    nextDefinitions.forEachIndexed { index, row ->
      if (row.documentId.isBlank() || row.rowKey.isBlank() || row.nativeId.isBlank()) {
        return invalidate(ForumSelectionFailure.BlankIdentity)
      }
      indexes[row.rowKey] = index
      nativeRows[row.nativeId] = row
    }
    if (indexes.size != nextDefinitions.size) return invalidate(ForumSelectionFailure.DuplicateRowKey)
    if (nativeRows.size != nextDefinitions.size) return invalidate(ForumSelectionFailure.DuplicateNativeId)
    if (current != null && current.revision == nextRevision && current.rows.isNotEmpty()) {
      return invalidate(ForumSelectionFailure.RevisionReused)
    }

    // An expanded quote can move many rows. Only identical rows keep their parsed content.
    val parsedRows = nextDefinitions.map { definition ->
      val previous = current?.row(definition.rowKey)
      if (previous?.definition == definition) return@map previous
      val token = SelectionTokenParser.parse(definition.selectionToken)
        ?: return invalidate(ForumSelectionFailure.InvalidSelectionToken)
      ParsedRow(definition, token)
    }

    state = DocumentState.Ready(
      CompiledDocument(nextRevision, parsedRows, indexes, nativeRows),
      Selection.Empty
    )
    return ForumSelectionUpdate.Applied
  }

  fun cancel() {
    val current = state as? DocumentState.Ready ?: return
    state = current.copy(selection = Selection.Empty)
  }

  fun selection(): ForumSelectionRange? = (state as? DocumentState.Ready)?.selection?.range

  fun rowForNativeId(nativeId: String): ForumSelectionRowDefinition? =
    (state as? DocumentState.Ready)?.document?.rowsByNativeId?.get(nativeId)

  fun select(start: ForumSelectionAnchor, end: ForumSelectionAnchor): Boolean {
    val current = state as? DocumentState.Ready ?: return false
    if (!isValid(start) || !isValid(end) || start.documentId != end.documentId) return false
    val nextRange = ForumSelectionRange(start, end)
    if (current.selection.range == nextRange) return false
    state = current.copy(selection = Selection.Range(nextRange))
    return true
  }

  fun canSelectAll(documentId: String): Boolean {
    val current = state as? DocumentState.Ready ?: return false
    val selection = current.selection
    return (selection !is Selection.All || selection.range.start.documentId != documentId) &&
      current.document.boundary(documentId, towardEnd = false) != null
  }

  fun atDocumentBoundary(anchor: ForumSelectionAnchor, towardEnd: Boolean): Boolean {
    val document = (state as? DocumentState.Ready)?.document ?: return false
    val row = document.boundary(anchor.documentId, towardEnd) ?: return false
    return row.definition.rowKey == anchor.rowKey &&
      anchor.ownerOrdinal == (if (towardEnd) row.token.owners.lastIndex else 0) &&
      anchor.utf16Offset == (if (towardEnd) row.token.owners.last().text.length else 0)
  }

  fun selectAll(documentId: String): Boolean {
    val current = state as? DocumentState.Ready ?: return false
    val document = current.document
    val first = document.boundary(documentId, towardEnd = false) ?: return false
    val last = document.boundary(documentId, towardEnd = true) ?: return false
    val start = ForumSelectionAnchor(
      documentId, document.revision, first.definition.rowKey, 0, 0, ForumSelectionAffinity.Upstream
    )
    val end = ForumSelectionAnchor(
      documentId, document.revision, last.definition.rowKey,
      last.token.owners.lastIndex, last.token.owners.last().text.length, ForumSelectionAffinity.Downstream
    )
    val selection = Selection.All(ForumSelectionRange(start, end))
    if (current.selection == selection) return false
    state = current.copy(selection = selection)
    return true
  }

  fun expectedOwnerTexts(documentId: String, rowKey: String): List<String>? =
    (state as? DocumentState.Ready)?.document?.row(rowKey)
      ?.takeIf { it.definition.documentId == documentId }
      ?.token?.owners?.map { it.text }

  fun anchor(
    documentId: String,
    rowKey: String,
    ownerOrdinal: Int,
    utf16Offset: Int,
    affinity: ForumSelectionAffinity
  ): ForumSelectionAnchor? {
    val revision = (state as? DocumentState.Ready)?.document?.revision ?: return null
    return ForumSelectionAnchor(documentId, revision, rowKey, ownerOrdinal, utf16Offset, affinity).takeIf(::isValid)
  }

  fun selectedSlice(documentId: String, rowKey: String, ownerOrdinal: Int): ForumOwnerSelectionSlice? {
    val current = state as? DocumentState.Ready ?: return null
    val bounds = current.bounds ?: return null
    if (bounds.range.start.documentId != documentId) return null
    val index = current.document.rowIndexesByKey[rowKey] ?: return null
    if (!bounds.includes(index, ownerOrdinal)) return null
    val row = current.document.rows[index]
    if (row.definition.documentId != documentId) return null
    val owner = row.token.owners.getOrNull(ownerOrdinal) ?: return null
    val start = bounds.startIn(index, ownerOrdinal)
    val end = bounds.endIn(index, ownerOrdinal)
    val startOffset = start?.utf16Offset ?: 0
    val endOffset = end?.utf16Offset ?: owner.text.length
    val startAffinity = start?.affinity ?: ForumSelectionAffinity.Upstream
    val endAffinity = end?.affinity ?: ForumSelectionAffinity.Downstream
    if (startOffset == endOffset && startAffinity >= endAffinity) return null
    return ForumOwnerSelectionSlice(startOffset, startAffinity, endOffset, endAffinity)
  }

  fun normalizedSelection(): ForumSelectionRange? = (state as? DocumentState.Ready)?.bounds?.range

  fun actionableText(): String? = copySelection()?.takeIf { it.isNotEmpty() }

  fun copySelection(): String? {
    val current = state as? DocumentState.Ready ?: return null
    val rows = current.document.rows
    val bounds = current.bounds ?: return null
    val range = bounds.range
    if (current.selection is Selection.All) {
      return buildString {
        for (row in rows) {
          if (row.definition.documentId == range.start.documentId) row.token.appendTo(this)
        }
      }
    }
    if (range.start == range.end) return ""

    return buildString {
      for (rowIndex in bounds.firstRow..bounds.lastRow) {
        val row = rows[rowIndex]
        if (row.definition.documentId != range.start.documentId) return null
        if (rowIndex != bounds.firstRow || (range.start.ownerOrdinal == 0 && range.start.utf16Offset == 0 &&
            range.start.affinity == ForumSelectionAffinity.Upstream)) {
          append(row.token.prefix)
        }
        row.token.owners.forEachIndexed { ownerIndex, owner ->
          if (!bounds.includes(rowIndex, ownerIndex)) return@forEachIndexed
          val start = bounds.startIn(rowIndex, ownerIndex)
          val end = bounds.endIn(rowIndex, ownerIndex)
          owner.appendSlice(
            this,
            start = start?.utf16Offset ?: 0,
            end = end?.utf16Offset ?: owner.text.length,
            includeInsertionsAtStart = start?.affinity != ForumSelectionAffinity.Downstream,
            includeInsertionsAtEnd = end?.affinity != ForumSelectionAffinity.Upstream
          )
          if (end == null) append(owner.trailing)
        }
      }
    }
  }

  fun compareAnchors(left: ForumSelectionAnchor, right: ForumSelectionAnchor): Int? {
    val document = (state as? DocumentState.Ready)?.document ?: return null
    if (left.documentId != right.documentId || left.revision != document.revision || right.revision != document.revision) return null
    val leftRow = rowIndex(document, left.documentId, left.rowKey)
    val rightRow = rowIndex(document, right.documentId, right.rowKey)
    if (leftRow < 0 || rightRow < 0) return null
    return comparePositions(left, right, leftRow, rightRow)
  }

  fun compareOwnerOrder(
    documentId: String,
    leftRowKey: String,
    leftOwnerOrdinal: Int,
    rightRowKey: String,
    rightOwnerOrdinal: Int
  ): Int? {
    val document = (state as? DocumentState.Ready)?.document ?: return null
    val leftRow = rowIndex(document, documentId, leftRowKey)
    val rightRow = rowIndex(document, documentId, rightRowKey)
    if (leftRow < 0 || rightRow < 0) return null
    return if (leftRow != rightRow) leftRow.compareTo(rightRow) else leftOwnerOrdinal.compareTo(rightOwnerOrdinal)
  }

  private fun rowIndex(document: CompiledDocument, documentId: String, rowKey: String): Int {
    val index = document.rowIndexesByKey[rowKey] ?: return -1
    return if (document.rows[index].definition.documentId == documentId) index else -1
  }

  private fun isValid(anchor: ForumSelectionAnchor): Boolean {
    val document = (state as? DocumentState.Ready)?.document ?: return false
    if (anchor.revision != document.revision || anchor.ownerOrdinal < 0 || anchor.utf16Offset < 0) return false
    val row = document.row(anchor.rowKey)?.takeIf {
      it.definition.documentId == anchor.documentId
    } ?: return false
    val owner = row.token.owners.getOrNull(anchor.ownerOrdinal) ?: return false
    return anchor.utf16Offset <= owner.text.length
  }

  private fun invalidate(failure: ForumSelectionFailure): ForumSelectionUpdate.Invalid {
    reset()
    return ForumSelectionUpdate.Invalid(failure)
  }
}

private object SelectionTokenParser {
  private const val MAX_OWNERS = 2_048
  private const val MAX_TAPE_ENTRIES = 8_192
  private const val MAX_SEGMENTS = 8_192
  private val EMPTY_TOKEN = SelectionToken("", emptyList())
  private const val CANONICAL_EMPTY_TOKEN = """{"owners":[],"prefix":[],"version":1}"""
  private const val VERSION_FIRST_EMPTY_TOKEN = """{"version":1,"prefix":[],"owners":[]}"""

  fun parse(raw: String): SelectionToken? {
    if (raw == CANONICAL_EMPTY_TOKEN || raw == VERSION_FIRST_EMPTY_TOKEN) return EMPTY_TOKEN
    return runCatching {
      val root = JSONObject(raw)
      if (root.optInt("version", -1) != 1) return null
      val prefixJson = root.optJSONArray("prefix")
      val prefix = if (prefixJson == null) "" else parseSegments(prefixJson) ?: return null
      val ownersJson = root.optJSONArray("owners") ?: return null
      val ownerCount = ownersJson.length()
      if (ownerCount > MAX_OWNERS) return null
      if (ownerCount == 0) return if (prefix.isEmpty()) EMPTY_TOKEN else SelectionToken(prefix, emptyList())
      val owners = ArrayList<OwnerToken>(ownerCount)
      repeat(ownerCount) { ownerIndex ->
        val ownerJson = ownersJson.optJSONObject(ownerIndex) ?: return null
        val text = ownerJson.optStringStrict("text") ?: return null
        val tapeJson = ownerJson.optJSONArray("tape") ?: return null
        val tapeCount = tapeJson.length()
        if (tapeCount > MAX_TAPE_ENTRIES) return null
        val tape = if (tapeCount == 0) {
          emptyList()
        } else {
          ArrayList<CopyInsertion>(tapeCount).also { list ->
            var previousOffset = -1
            repeat(tapeCount) { tapeIndex ->
              val insertionJson = tapeJson.optJSONObject(tapeIndex) ?: return null
              val at = insertionJson.optInt("at", -1)
              val insertedText = insertionJson.optStringStrict("text") ?: return null
              if (at < previousOffset || at < 0 || at > text.length) return null
              previousOffset = at
              list += CopyInsertion(at, insertedText)
            }
          }
        }
        val trailing = parseSegments(ownerJson.optJSONArray("trailing") ?: return null) ?: return null
        owners += OwnerToken(text, tape, trailing)
      }
      SelectionToken(prefix, owners)
    }.getOrNull()
  }

  private fun parseSegments(array: JSONArray): String? {
    val count = array.length()
    if (count > MAX_SEGMENTS) return null
    if (count == 0) return ""
    if (count == 1) return parseSegmentText(array.optJSONObject(0))
    return buildString {
      repeat(count) { index ->
        append(parseSegmentText(array.optJSONObject(index)) ?: return null)
      }
    }
  }

  private fun parseSegmentText(item: JSONObject?): String? {
    if (item == null) return null
    val kind = item.optStringStrict("kind") ?: return null
    if (kind != "media" && kind != "separator") return null
    return item.optStringStrict("text")
  }
}

private fun JSONObject.optStringStrict(name: String): String? {
  if (!has(name) || isNull(name) || opt(name) !is String) return null
  return getString(name)
}
