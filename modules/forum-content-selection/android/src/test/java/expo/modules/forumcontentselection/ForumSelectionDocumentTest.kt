package expo.modules.forumcontentselection

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

class ForumSelectionDocumentTest {
  private fun row(
    rowKey: String,
    nativeId: String,
    ownerText: String,
    trailing: String = "\n",
    tape: String = "[]"
  ) = ForumSelectionRowDefinition(
    documentId = "reply:42",
    rowKey = rowKey,
    nativeId = nativeId,
    selectionToken = """{"version":1,"prefix":[],"owners":[{"text":${ownerText.quoteJson()},"tape":$tape,"trailing":[{"kind":"separator","text":${trailing.quoteJson()}}]}]}"""
  )

  @Test
  fun `copies a cross-row range from stable logical anchors without mounted views`() {
    val document = ForumSelectionDocument()
    assertEquals(
      ForumSelectionUpdate.Applied,
      document.replace("revision-1", listOf(row("row-1", "native-1", "alpha"), row("row-2", "native-2", "beta", "")))
    )

    assertTrue(
      document.select(
        ForumSelectionAnchor("reply:42", "revision-1", "row-1", 0, 2, ForumSelectionAffinity.Downstream),
        ForumSelectionAnchor("reply:42", "revision-1", "row-2", 0, 2, ForumSelectionAffinity.Upstream)
      )
    )

    assertEquals("pha\nbe", document.copySelection())
  }

  @Test
  fun `reversed endpoints exclude boundary media from both highlights and copied text`() {
    val document = ForumSelectionDocument()
    val rows = listOf(
      row("first", "a", "A", tape = """[{"at":1,"text":"[tail]"}]"""),
      row("middle", "b", "M", tape = """[{"at":0,"text":"[middle]"}]"""),
      row("last", "c", "C", tape = """[{"at":0,"text":"[start]"}]""")
    )
    assertEquals(ForumSelectionUpdate.Applied, document.replace("r1", rows))
    val first = ForumSelectionAnchor("reply:42", "r1", "first", 0, 1, ForumSelectionAffinity.Downstream)
    val last = ForumSelectionAnchor("reply:42", "r1", "last", 0, 0, ForumSelectionAffinity.Upstream)
    for ((start, end) in listOf(first to last, last to first)) {
      assertTrue(document.select(start, end))
      assertNull(document.selectedSlice("reply:42", "first", 0))
      assertNull(document.selectedSlice("reply:42", "last", 0))
      assertEquals(
        ForumOwnerSelectionSlice(0, ForumSelectionAffinity.Upstream, 1, ForumSelectionAffinity.Downstream),
        document.selectedSlice("reply:42", "middle", 0)
      )
      assertEquals("\n[middle]M\n", document.copySelection())
    }
  }

  @Test
  fun `injects media copy tape at UTF-16 offsets in stable array order`() {
    val document = ForumSelectionDocument()
    val emoji = "A\uD83D\uDE00B"
    val tape = """[{"at":1,"text":"[first]"},{"at":1,"text":"[second]"}]"""
    assertEquals(ForumSelectionUpdate.Applied, document.replace("r1", listOf(row("row", "native", emoji, "", tape))))
    assertTrue(
      document.select(
        ForumSelectionAnchor("reply:42", "r1", "row", 0, 1, ForumSelectionAffinity.Upstream),
        ForumSelectionAnchor("reply:42", "r1", "row", 0, emoji.length, ForumSelectionAffinity.Upstream)
      )
    )

    assertEquals("[first][second]\uD83D\uDE00B", document.copySelection())
  }

  @Test
  fun `changing the manifest resets the range and follows reordered replaced and removed rows`() {
    val document = ForumSelectionDocument()
    val first = row("one", "native1", "one")
    val second = row("two", "native2", "two")
    val third = row("three", "native3", "three")
    val initial = mutableListOf(first, second, third)
    assertEquals(ForumSelectionUpdate.Applied, document.replace("a", initial))
    assertTrue(document.selectAll("reply:42"))
    val old = requireNotNull(document.selection())
    initial.clear()
    val changed = row("one", "other", "changed", "")
    assertEquals(ForumSelectionUpdate.Applied, document.replace("b", listOf(third, changed)))
    assertNull(document.selection())
    assertFalse(document.select(old.start, old.end))
    assertNull(document.rowForNativeId("native1"))
    assertNull(document.rowForNativeId("native2"))
    assertEquals(changed, document.rowForNativeId("other"))
    assertTrue(document.selectAll("reply:42"))
    assertEquals("three\nchanged", document.copySelection())
    assertEquals(
      ForumSelectionUpdate.Invalid(ForumSelectionFailure.InvalidSelectionToken),
      document.replace("c", listOf(third, changed.copy(selectionToken = "{}")))
    )
    assertFalse(document.isEnabled)
  }

  @Test
  fun `rejects duplicate mapping and reused revision with different rows`() {
    val document = ForumSelectionDocument()
    assertEquals(ForumSelectionUpdate.Applied, document.replace("r1", listOf(row("one", "same", "one"))))
    assertEquals(
      ForumSelectionUpdate.Invalid(ForumSelectionFailure.DuplicateNativeId),
      document.replace("r2", listOf(row("one", "same", "one"), row("two", "same", "two")))
    )
    assertFalse(document.isEnabled)

    assertEquals(ForumSelectionUpdate.Applied, document.replace("r3", listOf(row("one", "one", "one"))))
    assertEquals(
      ForumSelectionUpdate.Invalid(ForumSelectionFailure.RevisionReused),
      document.replace("r3", listOf(row("two", "two", "two")))
    )
    assertFalse(document.isEnabled)
  }

  @Test
  fun `empty manifests accept same revision rows and reset discards document`() {
    val document = ForumSelectionDocument()
    assertEquals(ForumSelectionUpdate.Applied, document.replace("r1", emptyList()))
    assertTrue(document.isEnabled)
    assertFalse(document.selectAll("reply:42"))

    val definition = row("row", "native", "text", "")
    assertEquals(ForumSelectionUpdate.Applied, document.replace("r1", listOf(definition)))
    val anchor = requireNotNull(document.anchor("reply:42", "row", 0, 0, ForumSelectionAffinity.Downstream))
    assertTrue(document.select(anchor, anchor))
    assertEquals("", document.copySelection())
    assertNull(document.actionableText())

    document.cancel()
    assertTrue(document.isEnabled)
    assertNull(document.selection())
    assertSame(definition, document.rowForNativeId("native"))
    assertTrue(document.selectAll("reply:42"))
    document.reset()
    assertFalse(document.isEnabled)
    assertNull(document.rowForNativeId("native"))
    assertNull(document.copySelection())
    assertFalse(document.selectAll("reply:42"))
  }

  @Test
  fun `revision change clears logical selection`() {
    val document = ForumSelectionDocument()
    val first = row("row", "native", "text", "")
    assertEquals(ForumSelectionUpdate.Applied, document.replace("r1", listOf(first)))
    assertTrue(
      document.select(
        ForumSelectionAnchor("reply:42", "r1", "row", 0, 0, ForumSelectionAffinity.Downstream),
        ForumSelectionAnchor("reply:42", "r1", "row", 0, 4, ForumSelectionAffinity.Upstream)
      )
    )
    assertEquals("text", document.copySelection())

    assertEquals(ForumSelectionUpdate.Applied, document.replace("r2", listOf(first)))
    assertNull(document.copySelection())
  }

  @Test
  fun `identical revision and manifest retain compiled row identity`() {
    val document = ForumSelectionDocument()
    val definition = row("row", "native", "text", "")
    assertEquals(ForumSelectionUpdate.Applied, document.replace("r1", listOf(definition)))
    val compiledRow = requireNotNull(document.rowForNativeId("native"))

    assertEquals(ForumSelectionUpdate.Applied, document.replace("r1", listOf(definition.copy())))
    assertSame(compiledRow, document.rowForNativeId("native"))
  }

  @Test
  fun `malformed token and invalid anchor offset fail closed`() {
    val document = ForumSelectionDocument()
    val malformed = ForumSelectionRowDefinition("reply:42", "row", "native", "{\"version\":2}")
    assertEquals(
      ForumSelectionUpdate.Invalid(ForumSelectionFailure.InvalidSelectionToken),
      document.replace("r1", listOf(malformed))
    )
    assertFalse(document.isEnabled)

    assertEquals(ForumSelectionUpdate.Applied, document.replace("r2", listOf(row("row", "native", "ok", ""))))
    assertFalse(
      document.select(
        ForumSelectionAnchor("reply:42", "r2", "row", 0, 3, ForumSelectionAffinity.Downstream),
        ForumSelectionAnchor("reply:42", "r2", "row", 0, 2, ForumSelectionAffinity.Upstream)
      )
    )
  }

  @Test
  fun `copies media-only prefix when its row is between text anchors`() {
    val document = ForumSelectionDocument()
    val mediaOnly = ForumSelectionRowDefinition(
      documentId = "reply:42",
      rowKey = "media",
      nativeId = "media-native",
      selectionToken = """{"version":1,"prefix":[{"kind":"media","text":"[sticker]"},{"kind":"separator","text":"\n"}],"owners":[]}"""
    )
    assertEquals(
      ForumSelectionUpdate.Applied,
      document.replace(
        "r1",
        listOf(row("before", "before-native", "A"), mediaOnly, row("after", "after-native", "B", ""))
      )
    )
    assertTrue(
      document.select(
        ForumSelectionAnchor("reply:42", "r1", "before", 0, 0, ForumSelectionAffinity.Downstream),
        ForumSelectionAnchor("reply:42", "r1", "after", 0, 1, ForumSelectionAffinity.Upstream)
      )
    )

    assertEquals("A\n[sticker]\nB", document.copySelection())
  }

  private fun documentWithLeadingMedia(): ForumSelectionDocument {
    val document = ForumSelectionDocument()
    val leadingMedia = ForumSelectionRowDefinition(
      documentId = "reply:42",
      rowKey = "leading-media",
      nativeId = "leading-media-native",
      selectionToken = """{"version":1,"prefix":[{"kind":"media","text":"[leading sticker]"},{"kind":"separator","text":"\n"}],"owners":[]}"""
    )
    assertEquals(
      ForumSelectionUpdate.Applied,
      document.replace("r1", listOf(leadingMedia, row("text", "text-native", "body", "")))
    )
    return document
  }

  @Test
  fun `select all includes leading media-only rows without inventing a text owner`() {
    val document = documentWithLeadingMedia()

    assertTrue(document.selectAll("reply:42"))
    assertEquals("[leading sticker]\nbody", document.copySelection())
    val range = requireNotNull(document.selection())
    assertTrue(document.atDocumentBoundary(range.start, towardEnd = false))
    assertTrue(document.atDocumentBoundary(range.end, towardEnd = true))
    assertFalse(document.atDocumentBoundary(range.start.copy(utf16Offset = 1), towardEnd = false))
    assertFalse(document.atDocumentBoundary(range.end.copy(utf16Offset = 3), towardEnd = true))
  }

  @Test
  fun `identical selection is a no-op and preserves select all copy semantics`() {
    val document = documentWithLeadingMedia()
    assertTrue(document.selectAll("reply:42"))
    val selection = requireNotNull(document.selection())

    assertFalse(document.select(selection.start, selection.end))
    assertEquals(selection, document.selection())
    assertEquals("[leading sticker]\nbody", document.copySelection())
  }

  @Test
  fun `select all upgrades an identical manual range to full document copy semantics`() {
    val document = documentWithLeadingMedia()
    assertTrue(
      document.select(
        ForumSelectionAnchor("reply:42", "r1", "text", 0, 0, ForumSelectionAffinity.Upstream),
        ForumSelectionAnchor("reply:42", "r1", "text", 0, 4, ForumSelectionAffinity.Downstream)
      )
    )
    assertEquals("body", document.copySelection())

    assertTrue(document.selectAll("reply:42"))
    assertEquals("[leading sticker]\nbody", document.copySelection())
    assertFalse(document.selectAll("reply:42"))
  }

  @Test
  fun `select all capability follows the current selection semantics`() {
    val document = ForumSelectionDocument()
    assertEquals(
      ForumSelectionUpdate.Applied,
      document.replace("r1", listOf(row("row", "native", "body", "")))
    )
    assertTrue(
      document.select(
        ForumSelectionAnchor("reply:42", "r1", "row", 0, 0, ForumSelectionAffinity.Downstream),
        ForumSelectionAnchor("reply:42", "r1", "row", 0, 2, ForumSelectionAffinity.Upstream)
      )
    )
    assertTrue(document.canSelectAll("reply:42"))

    assertTrue(document.selectAll("reply:42"))

    assertFalse(document.canSelectAll("reply:42"))
    assertTrue(
      document.select(
        ForumSelectionAnchor("reply:42", "r1", "row", 0, 1, ForumSelectionAffinity.Downstream),
        ForumSelectionAnchor("reply:42", "r1", "row", 0, 3, ForumSelectionAffinity.Upstream)
      )
    )
    assertTrue(document.canSelectAll("reply:42"))
  }

  @Test
  fun `reverse handles preserve tape boundary affinity`() {
    val document = ForumSelectionDocument()
    val tape = """[{"at":0,"text":"[zero]"},{"at":1,"text":"[one]"},{"at":2,"text":"[two]"}]"""
    assertEquals(ForumSelectionUpdate.Applied, document.replace("r1", listOf(row("row", "native", "AB", "", tape))))
    val low = ForumSelectionAnchor("reply:42", "r1", "row", 0, 0, ForumSelectionAffinity.Upstream)
    val high = ForumSelectionAnchor("reply:42", "r1", "row", 0, 2, ForumSelectionAffinity.Upstream)

    assertTrue(document.select(high, low))
    assertEquals("[zero]A[one]B", document.copySelection())

    assertTrue(document.select(low, high.copy(affinity = ForumSelectionAffinity.Downstream)))
    assertEquals("[zero]A[one]B[two]", document.copySelection())
  }

  @Test
  fun `inline media boundary affinity includes only the visually crossed side`() {
    val document = ForumSelectionDocument()
    val tape = """[{"at":1,"text":"[media]"}]"""
    assertEquals(ForumSelectionUpdate.Applied, document.replace("r1", listOf(row("row", "native", "AB", "", tape))))
    val startBeforeMedia = ForumSelectionAnchor("reply:42", "r1", "row", 0, 1, ForumSelectionAffinity.Upstream)
    val startAfterMedia = ForumSelectionAnchor("reply:42", "r1", "row", 0, 1, ForumSelectionAffinity.Downstream)
    val endBeforeMedia = ForumSelectionAnchor("reply:42", "r1", "row", 0, 1, ForumSelectionAffinity.Upstream)
    val endAfterMedia = ForumSelectionAnchor("reply:42", "r1", "row", 0, 1, ForumSelectionAffinity.Downstream)
    val ownerStart = ForumSelectionAnchor("reply:42", "r1", "row", 0, 0, ForumSelectionAffinity.Downstream)
    val ownerEnd = ForumSelectionAnchor("reply:42", "r1", "row", 0, 2, ForumSelectionAffinity.Upstream)

    assertTrue(document.select(startBeforeMedia, ownerEnd))
    assertEquals("[media]B", document.copySelection())

    assertTrue(document.select(startAfterMedia, ownerEnd))
    assertEquals("B", document.copySelection())

    assertTrue(document.select(ownerStart, endBeforeMedia))
    assertEquals("A", document.copySelection())

    assertTrue(document.select(ownerStart, endAfterMedia))
    assertEquals("A[media]", document.copySelection())

    assertTrue(document.select(ownerEnd, startBeforeMedia))
    assertEquals("[media]B", document.copySelection())
  }

  @Test
  fun `row prefix follows the same physical upstream boundary as inline media tape`() {
    val document = ForumSelectionDocument()
    val prefixed = ForumSelectionRowDefinition(
      documentId = "reply:42",
      rowKey = "row",
      nativeId = "native",
      selectionToken = """{"version":1,"prefix":[{"kind":"media","text":"[prefix]"}],"owners":[{"text":"A","tape":[],"trailing":[]}]}"""
    )
    assertEquals(ForumSelectionUpdate.Applied, document.replace("r1", listOf(prefixed)))
    val end = ForumSelectionAnchor("reply:42", "r1", "row", 0, 1, ForumSelectionAffinity.Upstream)

    assertTrue(
      document.select(
        ForumSelectionAnchor("reply:42", "r1", "row", 0, 0, ForumSelectionAffinity.Upstream),
        end
      )
    )
    assertEquals("[prefix]A", document.copySelection())

    assertTrue(
      document.select(
        ForumSelectionAnchor("reply:42", "r1", "row", 0, 0, ForumSelectionAffinity.Downstream),
        end
      )
    )
    assertEquals("A", document.copySelection())
  }

  @Test
  fun `reverse handles clip each owner and keep a media-only middle owner`() {
    val document = ForumSelectionDocument()
    val first = ForumSelectionRowDefinition(
      "reply:42", "first", "first-native",
      """{"version":1,"owners":[
        {"text":"skip","tape":[],"trailing":[]},
        {"text":"AB","tape":[],"trailing":[]},
        {"text":"","tape":[{"at":0,"text":"[media]"}],"trailing":[]}
      ]}"""
    )
    val last = row("last", "last-native", "CD")
    val foreign = row("other", "other-native", "EF").copy(documentId = "other")
    assertEquals(ForumSelectionUpdate.Applied, document.replace("r", listOf(first, last, foreign)))
    val before = ForumSelectionAffinity.Upstream
    val after = ForumSelectionAffinity.Downstream
    val low = requireNotNull(document.anchor("reply:42", "first", 1, 1, after))
    val high = requireNotNull(document.anchor("reply:42", "last", 0, 1, before))
    assertTrue(document.select(high, low))
    assertEquals(ForumSelectionRange(low, high), document.normalizedSelection())
    assertEquals("B[media]C", document.copySelection())
    assertNull(document.selectedSlice("reply:42", "first", 0))
    assertEquals(ForumOwnerSelectionSlice(1, after, 2, after), document.selectedSlice("reply:42", "first", 1))
    assertEquals(ForumOwnerSelectionSlice(0, before, 0, after), document.selectedSlice("reply:42", "first", 2))
    assertEquals(ForumOwnerSelectionSlice(0, before, 1, before), document.selectedSlice("reply:42", "last", 0))
    assertNull(document.selectedSlice("other", "other", 0))
    assertTrue(document.select(low, low))
    assertNull(document.selectedSlice("reply:42", "first", 1))
  }

  @Test
  fun `same logical offset orders physical before and after sides and copies only crossed media`() {
    val document = ForumSelectionDocument()
    val tape = """[{"at":1,"text":"[media]"}]"""
    assertEquals(ForumSelectionUpdate.Applied, document.replace("r1", listOf(row("row", "native", "AB", "", tape))))
    val before = ForumSelectionAnchor("reply:42", "r1", "row", 0, 1, ForumSelectionAffinity.Upstream)
    val after = ForumSelectionAnchor("reply:42", "r1", "row", 0, 1, ForumSelectionAffinity.Downstream)

    assertEquals(-1, document.compareAnchors(before, after))
    assertTrue(document.select(before, after))
    assertEquals("[media]", document.copySelection())
    assertEquals(
      ForumOwnerSelectionSlice(1, ForumSelectionAffinity.Upstream, 1, ForumSelectionAffinity.Downstream),
      document.selectedSlice("reply:42", "row", 0)
    )

    assertTrue(document.select(after, before))
    assertEquals("[media]", document.copySelection())
    assertTrue(document.select(before, before))
    assertEquals("", document.copySelection())
  }

  @Test
  fun `canonical empty tokens and org json edge cases preserve parsing and fail-closed rules`() {
    val document = ForumSelectionDocument()
    val canonicalEmpty = ForumSelectionRowDefinition(
      documentId = "reply:42",
      rowKey = "empty-canonical",
      nativeId = "empty-canonical-native",
      selectionToken = """{"owners":[],"prefix":[],"version":1}"""
    )
    val versionFirstEmpty = ForumSelectionRowDefinition(
      documentId = "reply:42",
      rowKey = "empty-version-first",
      nativeId = "empty-version-first-native",
      selectionToken = """{"version":1,"prefix":[],"owners":[]}"""
    )
    val jsOrdered = ForumSelectionRowDefinition(
      documentId = "reply:42",
      rowKey = "js-order",
      nativeId = "js-order-native",
      selectionToken = """{"owners":[{"tape":[{"text":"[\uD83D\uDE00]","at":1}],"text":"A\"B","trailing":[{"id":"m1","kind":"media","text":"[img]"},{"kind":"separator","text":"\n"}]}],"prefix":[{"id":"p1","kind":"media","text":"[pre]"}],"version":1}"""
    )
    assertEquals(
      ForumSelectionUpdate.Applied,
      document.replace("r1", listOf(canonicalEmpty, versionFirstEmpty, jsOrdered))
    )
    assertTrue(document.selectAll("reply:42"))
    assertEquals("[pre]A[\uD83D\uDE00]\"B[img]\n", document.copySelection())

    val invalidTokens = listOf(
      """{"owners":[{"tape":[{"at":5,"text":"x"}],"text":"AB","trailing":[]}],"prefix":[],"version":1}""",
      """{"owners":[{"tape":[{"at":2,"text":"b"},{"at":1,"text":"a"}],"text":"AB","trailing":[]}],"prefix":[],"version":1}""",
      """{"owners":[{"tape":[],"text":123,"trailing":[]}],"prefix":[],"version":1}""",
      """{"owners":[{"tape":[],"text":"bad\escape","trailing":[]}],"prefix":[],"version":1}""",
      """{"owners":[{"tape":[],"text":"ok","trailing":[{"kind":"bogus","text":"x"}]}],"prefix":[],"version":1}"""
    )
    invalidTokens.forEachIndexed { index, badToken ->
      assertEquals(
        "token #$index must fail closed",
        ForumSelectionUpdate.Invalid(ForumSelectionFailure.InvalidSelectionToken),
        document.replace("bad-$index", listOf(ForumSelectionRowDefinition("reply:42", "row", "native", badToken)))
      )
      assertFalse(document.isEnabled)
    }
  }

  @Test
  fun `compareOwnerOrder matches document row and owner ordering without anchor allocation`() {
    val document = ForumSelectionDocument()
    assertNull(document.compareOwnerOrder("doc:1", "r1", 0, "r2", 0))
    val twoOwners = """{"version":1,"prefix":[],"owners":[{"text":"first","tape":[],"trailing":[]},{"text":"second","tape":[],"trailing":[]}]}"""
    val oneOwner = """{"version":1,"prefix":[],"owners":[{"text":"third","tape":[],"trailing":[]}]}"""
    assertEquals(
      ForumSelectionUpdate.Applied,
      document.replace(
        "rev-order",
        listOf(
          ForumSelectionRowDefinition("doc:1", "r1", "n1", twoOwners),
          ForumSelectionRowDefinition("doc:1", "r2", "n2", oneOwner),
          ForumSelectionRowDefinition("doc:2", "r3", "n3", oneOwner)
        )
      )
    )
    assertTrue(document.compareOwnerOrder("doc:1", "r1", 0, "r1", 1)!! < 0)
    assertTrue(document.compareOwnerOrder("doc:1", "r1", 1, "r2", 0)!! < 0)
    assertTrue(document.compareOwnerOrder("doc:1", "r2", 0, "r1", 0)!! > 0)
    assertEquals(0, document.compareOwnerOrder("doc:1", "r1", 1, "r1", 1))
    assertNull(document.compareOwnerOrder("doc:1", "r1", 0, "r3", 0))
    assertNull(document.compareOwnerOrder("doc:1", "missing", 0, "r1", 0))
  }
}

private fun String.quoteJson(): String = org.json.JSONObject.quote(this)
