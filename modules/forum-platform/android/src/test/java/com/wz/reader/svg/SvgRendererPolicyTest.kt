package com.wz.reader

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class SvgRendererPolicyTest {
  @get:Rule val temporary = TemporaryFolder.builder().assureDeletion().build()

  @Test
  fun failedDeletionRetainsOnlyTheUnacceptedFileForRetry() {
    val publication = SvgPosterPublication()
    var attempts = 0
    val output = object : java.io.File("unconfirmed.png") {
      override fun exists() = true
      override fun delete() = when (++attempts) {
        1 -> throw SecurityException("Access temporarily unavailable")
        2 -> false
        3 -> true
        else -> error("Deleted an accepted poster")
      }
    }
    publication.wrote(output)
    assertFalse(publication.discardUnaccepted())
    assertFalse(publication.discardUnaccepted())
    assertTrue(publication.discardUnaccepted())
    publication.wrote(output)
    publication.accept(output)
    assertTrue(publication.discardUnaccepted())
    assertEquals(3, attempts)
  }

  @Test
  fun lookupPreservesTheRequestedPosterWhenTheDirectoryIsOverBudget() {
    val directory = temporary.newFolder("svg-cache-test")
    val requested = directory.resolve("old.png").apply { writeText("fixture"); setLastModified(1L) }
    repeat(MAX_POSTER_CACHE_FILES) { directory.resolve("new-$it.png").writeText("fixture") }
    assertTrue(findCachedSvgPoster(requested) { it.isFile })
    assertEquals(MAX_POSTER_CACHE_FILES, directory.listFiles()!!.size)
  }

  @Test
  fun cacheMissCleansTemporaryFilesWhileLeavingUnrelatedEntriesAlone() {
    val directory = temporary.newFolder("svg-cache-test")
    val partial = directory.resolve(".partial.tmp").apply { writeText("incomplete") }
    val existing = directory.resolve("ready.png").apply { writeText("fixture") }
    val nested = directory.resolve("nested.tmp").apply { mkdir() }
    assertFalse(findCachedSvgPoster(directory.resolve("missing.png")) { it.isFile })
    assertFalse(partial.exists())
    assertTrue(existing.isFile)
    assertTrue(nested.isDirectory)
  }

  @Test
  fun enforcesDecodedInputAndCacheKeyLimits() {
    validateDecodedSvgSize(ByteArray(MAX_SVG_BYTES))
    assertThrows(Exception::class.java) {
      validateDecodedSvgSize(ByteArray(MAX_SVG_BYTES + 1))
    }
    for (key in listOf("", "x".repeat(MAX_SVG_CACHE_KEY_CHARS + 1), "svg-invalid\u0000key")) {
      assertThrows(Exception::class.java) { validateSvgCacheKey(key) }
    }
  }

  @Test
  fun sizesAtScreenPixelsAndUsesExplicitViewportBeforeViewBox() {
    val explicitSquare = """<svg width="400" height="400" viewBox="0 0 16 9"></svg>"""
    assertEquals(PosterDimensions(1080, 1080), computeSvgPosterDimensions(1080, explicitSquare))

    val singleExplicitSide = """<svg width="320" viewBox="0 0 320 180"></svg>"""
    assertEquals(PosterDimensions(1080, 608), computeSvgPosterDimensions(1080, singleExplicitSide))

    val physicalUnits = """<svg width="2in" height="1in"></svg>"""
    assertEquals(PosterDimensions(1200, 600), computeSvgPosterDimensions(1200, physicalUnits))

    val commentDecoy = """<!-- <svg viewBox="0 0 1 100"> --><svg viewBox="0 0 2 1"></svg>"""
    assertEquals(PosterDimensions(1200, 600), computeSvgPosterDimensions(1200, commentDecoy))
  }

  @Test
  fun invalidViewBoxComponentsUseTheFallbackInsteadOfChangingThePosterRatio() {
    for (box in listOf("0 0 invalid 8 1", "NaN 0 8 1", "0 1e999 8 1", "0,,0,8,1", "0 0 8", "0 0 -8 1")) {
      val svg = """<svg viewBox="$box"/>"""
      assertNull(box, svgDocumentDimensions(svg))
      assertEquals(box, PosterDimensions(1080, 540), computeSvgPosterDimensions(1080, svg))
    }
    val valid = """<svg viewBox="  -2.4, 1e-1, 8e0, 1  "/>"""
    assertEquals(PosterDimensions(1080, 135), computeSvgPosterDimensions(1080, valid))
    val explicit = """<svg width="8" height="1" viewBox="0 0 invalid 3 1"/>"""
    assertEquals(PosterDimensions(1080, 135), computeSvgPosterDimensions(1080, explicit))
  }

  @Test
  fun documentDimensionsComeFromTheValidatedDecodedRoot() {
    val encodedHeight = """<svg width="100" height="&#50;00" viewBox="0 0 1 1"></svg>"""
    assertEquals(SvgDocumentDimensions(100.0, 200.0), svgDocumentDimensions(encodedHeight))

    val commentDecoy = """<!-- <svg viewBox="0 0 1 100"> --><svg viewBox="0 0 2 1"></svg>"""
    assertEquals(SvgDocumentDimensions(2.0, 1.0), svgDocumentDimensions(commentDecoy))
  }

  @Test
  fun utf8BomDoesNotChangeTheValidatedSvgRoot() {
    val document = "\uFEFF" + """<?xml version="1.0"?><s:svg xmlns:s="http://www.w3.org/2000/svg" viewBox="0 0 8 5"/>"""
    assertTrue(isValidSvgDocument(document.toByteArray(Charsets.UTF_8)))
    assertEquals(SvgDocumentDimensions(8.0, 5.0), svgDocumentDimensions(document))
    assertFalse(isValidSvgDocument("\uFEFF<!DOCTYPE svg><svg/>".toByteArray(Charsets.UTF_8)))
    assertFalse(isValidSvgDocument("""<s:svg xmlns:s="urn:other"/>""".toByteArray(Charsets.UTF_8)))
  }

  @Test
  fun boundedReaderStopsAfterOneMiBPlusOneByte() {
    val exact = okio.Buffer().write(ByteArray(MAX_SVG_BYTES))
    assertEquals(MAX_SVG_BYTES, boundedSvgBytes(exact)?.size)

    val oversized = okio.Buffer().write(ByteArray(MAX_SVG_BYTES + 1024))
    assertNull(boundedSvgBytes(oversized))
    assertEquals(1023L, oversized.size)
  }

  @Test
  fun fetchTimeoutCannotOutliveTheRemainingRecoveryBudget() {
    assertEquals(250L, boundedSvgFetchTimeoutMs(250.9))
    assertEquals(10_000L, boundedSvgFetchTimeoutMs(15_000.0))
  }

  @Test
  fun posterDimensionsNeverExceedEdgeOrPixelBudgets() {
    val square = computeSvgPosterDimensions(4096, """<svg viewBox="0 0 1 1"></svg>""")
    assertTrue(square.width <= MAX_POSTER_EDGE)
    assertTrue(square.height <= MAX_POSTER_EDGE)
    assertTrue(square.width.toLong() * square.height.toLong() <= MAX_POSTER_PIXELS)

    val tall = computeSvgPosterDimensions(4096, """<svg viewBox="0 0 1 1000000"></svg>""")
    assertTrue(tall.width >= 1)
    assertTrue(tall.height <= MAX_POSTER_EDGE)
    assertTrue(tall.width.toLong() * tall.height.toLong() <= MAX_POSTER_PIXELS)
  }

  @Test
  fun generatedHtmlCarriesOnlyBase64SvgAndFailClosedPolicy() {
    val fixture = checkNotNull(javaClass.classLoader?.getResource("complex-svg-document.svg")).readText()
    val size = computeSvgPosterDimensions(1080, fixture)
    assertEquals(PosterDimensions(1080, 608), size)
    val base64 = java.util.Base64.getEncoder().encodeToString(fixture.toByteArray())
    val html = buildSvgPosterHtml(base64, size.width, size.height)
    assertFalse(html.contains("<svg"))
    assertTrue(html.contains("Content-Security-Policy"))
    assertTrue(html.contains("default-src 'none'"))
    assertTrue(html.contains("img-src data:"))
    assertTrue(html.contains("script-src 'none'"))
    assertTrue(html.contains("connect-src 'none'"))
    assertTrue(html.contains("object-src 'none'"))
    assertTrue(html.contains("data:image/svg+xml;base64," + base64))
    assertFalse(html.contains("<script"))
    assertFalse(html.contains("http://"))
    assertFalse(html.contains("https://"))
  }

  @Test
  fun rejectsMalformedXmlAndNonSvgRootsBeforeChromiumCanCacheABrokenImage() {
    validateSvgDocument("""<svg xmlns="http://www.w3.org/2000/svg"><g /></svg>""")
    val invalidDocuments = listOf(
      """<svg><g></svg>""",
      """<html><svg /></html>""",
      """<!DOCTYPE svg SYSTEM "https://example.com/evil.dtd"><svg />"""
    )
    for (document in invalidDocuments) {
      assertThrows(Exception::class.java) { validateSvgDocument(document) }
    }
  }

  @Test
  fun cachePolicyIsBoundedLruAndAlwaysProtectsReturnedFile() {
    val entries = listOf(
      SvgPosterCacheEntry("new.png", 40, 30),
      SvgPosterCacheEntry("middle.png", 40, 20),
      SvgPosterCacheEntry("old.png", 40, 10)
    )
    assertEquals(
      setOf("old.png"),
      svgPosterCacheEntriesToEvict(entries, null, maxFiles = 2, maxBytes = 100)
    )
    assertEquals(
      setOf("middle.png"),
      svgPosterCacheEntriesToEvict(entries, "old.png", maxFiles = 2, maxBytes = 100)
    )
  }

  @Test
  fun cacheBytesAreBudgetedByRecencyIncludingTheProtectedPoster() {
    val entries = listOf(
      SvgPosterCacheEntry("old.png", 40, 10),
      SvgPosterCacheEntry("middle.png", 50, 20),
      SvgPosterCacheEntry("new.png", 60, 30)
    )
    fun evict(protect: String?, limit: Long) =
      svgPosterCacheEntriesToEvict(entries, protect, maxFiles = 3, maxBytes = limit)
    assertEquals(setOf("middle.png"), evict(null, 100))
    assertEquals(setOf("middle.png"), evict("old.png", 100))
    assertEquals(setOf("new.png"), evict("middle.png", 100))
    assertEquals(setOf("middle.png", "new.png"), evict("old.png", 89))
  }

  @Test
  fun stalePageErrorsCannotFailTheCurrentRenderRequest() {
    val current = "https://svg-renderer.invalid/render/2/"
    assertTrue(isCurrentSvgPageError(current, current, isForMainFrame = true))
    assertFalse(isCurrentSvgPageError(current, "https://svg-renderer.invalid/render/1/", isForMainFrame = true))
    assertFalse(isCurrentSvgPageError(current, current, isForMainFrame = false))
  }

  @Test
  fun cacheIdentityIncludesSvgBytesAndCachedPngMustMatchExpectedBounds() {
    val dimensions = PosterDimensions(320, 180)
    val first = sha256PosterFileName("svg-0123456789abcdef", "first".toByteArray(), dimensions)
    val same = sha256PosterFileName("svg-0123456789abcdef", "first".toByteArray(), dimensions)
    val changed = sha256PosterFileName("svg-0123456789abcdef", "second".toByteArray(), dimensions)
    assertEquals(first, same)
    assertEquals("f59a8c15b77e4c815c8a8898f3ec85a842563898dbab5ff26b17001b9e32d55e.png", first)
    assertFalse(first == changed)

    assertTrue(validCachedPosterBounds(320, 180, dimensions))
    assertFalse(validCachedPosterBounds(321, 180, dimensions))
    assertFalse(validCachedPosterBounds(MAX_POSTER_EDGE + 1, 180, PosterDimensions(MAX_POSTER_EDGE + 1, 180)))
  }

  @Test
  fun streamingSaxValidationPreservesEdgeCasesAndRejectsTrailingCorruption() {
    val nested = "<svg xmlns='http://www.w3.org/2000/svg' width='' viewBox='0,0 16 9'>" +
      "<g><rect width='1' height='1'/></g>".repeat(50) + "</svg>"
    assertEquals(SvgDocumentDimensions(16.0, 9.0), svgDocumentDimensions(nested))
    assertThrows(Exception::class.java) { validateSvgDocument("<!-- only comment -->") }
    assertThrows(Exception::class.java) { validateSvgDocument("<svg width='10' height='10'><g></svg>") }
    assertThrows(Exception::class.java) { validateSvgDocument("<svg><g/></svg><extra/>") }
  }
}
