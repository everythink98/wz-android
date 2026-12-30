package com.wz.reader

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout

import java.io.File
import java.io.IOException
import java.util.concurrent.TimeUnit
import okhttp3.Call
import okhttp3.EventListener
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.SocketPolicy
import okio.Buffer
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class ImageDownloadTest {
  @get:Rule val temporary = TemporaryFolder.builder().assureDeletion().build()

  private val pngSignature = byteArrayOf(0x89.toByte(), 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)

  @Test fun oldOwnedFilesAreRemovedWhenTheDirectoryIsUsedAgain() {
    val cache = temporary.newFolder("old-image-test")
    val captureDirectory = File(cache, "topic-share-captures").apply { mkdir() }
    val shareDirectory = File(cache, "topic-share").apply { mkdir() }
    val stale = System.currentTimeMillis() - TimeUnit.DAYS.toMillis(2)
    fun orphan(directory: File, name: String) = File(directory, name).apply {
      writeText("previous process")
      assertTrue(setLastModified(stale))
    }
    val part = orphan(captureDirectory, "capture-12.part")
    val completed = orphan(captureDirectory, "capture-13.png")
    val foreign = orphan(captureDirectory, "user.png")
    val shared = orphan(shareDirectory, "capture-13.png")
    val fresh = File(captureDirectory, "capture-14.png").apply { writeText("recent output") }

    val exported = writeTemporaryImage(captureDirectory, "capture-", {}) { outer ->
      outer.writeText("active output")
      val concurrent = writeTemporaryImage(captureDirectory, "capture-", {}) { inner ->
        assertTrue(outer.exists())
        inner.writeText("second writer")
        "png"
      }
      assertEquals("second writer", concurrent.readText())
      "png"
    }
    assertFalse(part.exists())
    assertFalse(completed.exists())
    assertTrue(foreign.exists())
    assertTrue(shared.exists())
    assertTrue(fresh.exists())
    assertEquals("active output", exported.readText())
  }
  @Test fun aCompletedFileWithTheSameNameSurvivesANewWriter() {
    val directory = temporary.newFolder("image-name-test")
    lateinit var previous: File
    assertThrows(IOException::class.java) {
      writeTemporaryImage(directory, "image-", {}) { partial ->
        previous = File(directory, "${partial.nameWithoutExtension}.png").apply { writeText("previous") }
        partial.writeText("new")
        "png"
      }
    }
    assertEquals("previous", previous.readText())
    assertEquals(listOf(previous), directory.listFiles()!!.toList())
  }

  @Test fun oneHandleOwnsOneFileUntilReleaseAndRejectsLateCompletion() {
    val directory = temporary.newFolder("image-operation-test")
    var interruptions = 0
    val operation = TemporaryImageOperation()
    operation.start { interruptions++ }
    assertThrows(IllegalStateException::class.java) { operation.start() }
    val completed = File(directory, "completed.png").apply { writeText("image") }
    operation.publish(completed)
    operation.cancel()
    assertTrue(completed.exists())
    operation.release()
    assertFalse(completed.exists())
    assertEquals(0, interruptions)

    val early = TemporaryImageOperation()
    early.start { interruptions++ }
    early.release()
    early.release()
    assertEquals(1, interruptions)
    val late = File(directory, "late.png").apply { writeText("image") }
    assertThrows(IOException::class.java) { early.publish(late) }
    assertFalse(late.exists())
    assertThrows(IOException::class.java) { early.start() }
  }

  private fun withDownload(
    path: String, response: MockResponse, listener: EventListener = EventListener.NONE,
    test: MockWebServer.(Call, File) -> Unit
  ) {
    val directory = temporary.newFolder()
    MockWebServer().use { server ->
      server.enqueue(response)
      val client = OkHttpClient.Builder().eventListener(listener).build()
      try {
        val call = client.newCall(Request.Builder().url(server.url(path)).build())
        server.test(call, directory)
      } finally {
        client.shutdownForTest()
      }
    }
  }

  private fun assertRejectedDownload(path: String, response: MockResponse) {
    withDownload(path, response) { call, directory ->
      assertThrows(IOException::class.java) { streamImageDownload(call, directory) {} }
      assertEquals(0, directory.listFiles()!!.size)
    }
  }

  @Test fun streamsAllBytesAndUsesTheResponseExtension() {
    val bytes = ByteArray(1024 * 1024 + 13) { (it % 251).toByte() }.apply {
      byteArrayOf(0, 0, 0, 20).copyInto(this)
      "ftypavif".toByteArray().copyInto(this, 4)
    }
    withDownload("/wrong.jpg", MockResponse().setHeader("Content-Type", "image/jpeg").setBody(Buffer().write(bytes))) { call, directory ->
      val result = streamImageDownload(call, directory) {}
      assertEquals(bytes.size.toLong(), result.byteCount)
      assertEquals("image/avif", result.contentType)
      assertEquals("avif", result.file.extension)
      assertArrayEquals(bytes, result.file.readBytes())
      assertEquals(listOf(result.file), directory.listFiles()!!.toList())
    }
  }

  @Test fun rejectsAPartialImageEvenWhenTheHeaderAndSegmentLengthMatch() {
    val prefix = ByteArray(1024).apply { pngSignature.copyInto(this) }
    val response = MockResponse().setResponseCode(206)
      .setHeader("Content-Type", "image/png")
      .setHeader("Content-Range", "bytes 0-1023/4096")
      .setBody(Buffer().write(prefix))
    assertRejectedDownload("/original.png", response)
  }

  @Test fun inlineImageRequiresTheSameRecognizedFormatAsItsDeclaredExtension() {
    val file = temporary.newFile("inline-image.png")
    file.writeText("<html>not an image</html>")
    assertThrows(IOException::class.java) { validateInlineImage(file, "png") }
    file.writeBytes(pngSignature)
    assertThrows(IOException::class.java) { validateInlineImage(file, "jpg") }
    validateInlineImage(file, "png")
  }

  @Test fun rejectsHtmlWithoutLeavingAPartialFileEvenWhenTheImageMimeIsWrong() {
    for (prefix in listOf("<!-- origin error -->", "<!-- ${" ".repeat(1024)} -->")) {
      val html = "\uFEFF  $prefix\n<!DOCTYPE html><html><body>missing image</body></html>"
      for (type in listOf("text/html", "image/png", "image/svg+xml")) {
        assertRejectedDownload("/image.png", MockResponse().setHeader("Content-Type", type).setBody(html))
      }
    }
  }

  private fun assertSvgDownload(path: String, type: String, svg: String) {
    withDownload(path, MockResponse().setHeader("Content-Type", type).setBody(svg)) { call, directory ->
      val result = streamImageDownload(call, directory) {}
      assertEquals("image/svg+xml", result.contentType)
      assertEquals("svg", result.file.extension)
      assertEquals(svg, result.file.readText())
    }
  }

  @Test fun genericResponsesUseTheSvgRootWithinTheBoundedPrefix() {
    val svg = """<?xml version="1.0"?><!-- illustration --><svg xmlns="http://www.w3.org/2000/svg"/>"""
    assertSvgDownload("/wrong.gif", "application/octet-stream", svg)
    for (text in listOf("<html>$svg</html>", " ".repeat(1024) + svg)) {
      assertRejectedDownload("/false.svg", MockResponse().setBody(text))
    }
  }

  @Test fun declaredSvgCanReadAValidRootAfterALongProlog() {
    val svg = "<?xml version=\"1.0\"?><!--${"x".repeat(1400)}--><svg xmlns=\"http://www.w3.org/2000/svg\"><rect width=\"1\" height=\"1\"/></svg>"
    for (type in listOf("image/svg+xml", "application/svg+xml; charset=UTF-8")) {
      assertSvgDownload("/original.jpg", type, svg)
    }
  }

  @Test fun declaredSvgFallbackStillRequiresValidXmlWithinTheReadBudget() {
    val shortInvalid = "<svg><g></svg>"
    assertRejectedDownload("/ordinary.svg", MockResponse().setHeader("Content-Type", "image/svg+xml").setBody(shortInvalid))
    val prolog = "<!--${"x".repeat(1400)}-->"
    val svgDocuments = listOf("$prolog<svg><g></svg>", "$prolog<!DOCTYPE svg><svg/>", "<!--${"x".repeat(MAX_SVG_BYTES)}--><svg/>")
    for (svg in svgDocuments) {
      assertRejectedDownload("/original.svg", MockResponse().setHeader("Content-Type", "image/svg+xml").setChunkedBody(svg, 8192))
    }
  }

  @Test fun declaredImageRejectsAnHtmlFragmentButKeepsAnSvgWithANamespacePrefix() {
    val fragment = """<meta charset="utf-8"><main>Image unavailable</main>"""
    assertRejectedDownload("/original.png", MockResponse().setHeader("Content-Type", "image/png").setBody(fragment))
    val svg = "\uFEFF" + """<?xml version="1.0"?><s:svg xmlns:s="http://www.w3.org/2000/svg"/>"""
    assertSvgDownload("/original.svg", "image/svg+xml", svg)
  }

  @Test fun cancellationBetweenChunksClosesResponseAndDeletesPartialFile() {
    val bytes = ByteArray(100000).apply { pngSignature.copyInto(this) }
    val response = MockResponse().setHeader("Content-Type", "image/png").setBody(Buffer().write(bytes))
    var bodyEnds = 0
    val listener = object : EventListener() {
      override fun responseBodyEnd(call: Call, byteCount: Long) { bodyEnds++ }
    }
    withDownload("/image.png", response, listener) { call, directory ->
      var partial: File? = null
      var written = 0L
      val cancelled = IOException("canceled")
      val error = assertThrows(IOException::class.java) {
        streamImageDownload(call, directory, openOutput = { partial = it; it.outputStream() }) {
          written = partial?.length() ?: 0L
          if (written > 0) throw cancelled
        }
      }
      assertSame(cancelled, error)
      assertTrue(written in 1L until bytes.size.toLong())
      assertEquals(1, bodyEnds)
      assertEquals(0, directory.listFiles()!!.size)
    }
  }

  @Test fun limitsKnownAndChunkedRasterWritesAndPreservesTheExactBoundary() {
    val prefix = ByteArray(1024).apply { pngSignature.copyInto(this) }
    val oversized = MockResponse().setBody(Buffer().write(prefix)).setHeader("Content-Length", 128L * 1024 * 1024 + 1)
    withDownload("/declared-image", oversized) { call, directory ->
      val failure = assertThrows(IOException::class.java) {
        streamImageDownload(call, directory, openOutput = { error("oversized image opened a writer") }) {}
      }
      assertEquals("图片文件过大", failure.message)
      assertEquals(0, directory.listFiles()!!.size)
    }
    for (chunked in listOf(false, true)) for (extra in listOf(0, 1)) {
      val bytes = ByteArray(64 + extra).apply { pngSignature.copyInto(this) }
      val response = MockResponse().setHeader("Content-Type", "image/png")
      if (chunked) response.setChunkedBody(Buffer().write(bytes), 8) else response.setBody(Buffer().write(bytes))
      withDownload("/image", response) { call, directory ->
        if (extra == 0) {
          assertEquals(64L, streamImageDownload(call, directory, maxRasterBytes = 64) {}.file.length())
        } else {
          assertThrows(IOException::class.java) { streamImageDownload(call, directory, maxRasterBytes = 64) {} }
          assertEquals(0, directory.listFiles()!!.size)
        }
      }
    }
  }

  @Test fun cancellingTheCoroutineClosesABlockedNetworkRead() {
    withDownload("/image", MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE)) { call, directory ->
      runBlocking {
        val transfer = launch(Dispatchers.IO) { downloadCancellableImage(call, directory) {} }
        try {
          assertNotNull(takeRequest(3, TimeUnit.SECONDS))
          transfer.cancel()
          withTimeout(2000) { transfer.join() }
          assertTrue(call.isCanceled())
          assertEquals(0, directory.listFiles()!!.size)
        } finally {
          call.cancel()
        }
      }
    }
  }

  @Test fun cancellationAtFilePublicationDoesNotDeliverOrLeaveTheDownloadedImage() {
    withDownload("/cover.png", MockResponse().setHeader("Content-Type", "image/png").setBody(Buffer().write(pngSignature))) { call, directory ->
      val unrelated = File(directory, "existing.png").apply { writeText("keep") }
      assertThrows(IOException::class.java) {
        streamImageDownload(call, directory) {
          if (directory.listFiles()!!.any { it != unrelated && it.extension == "png" }) throw IOException("canceled")
        }
      }
      assertEquals(listOf(unrelated), directory.listFiles()!!.toList())
    }
  }

  @Test fun interruptedAndTimedOutBodiesRemoveTheAlreadyOpenedOutput() {
    for (timeout in listOf(false, true)) {
      val bytes = ByteArray(64 * 1024).apply { pngSignature.copyInto(this) }
      val response = MockResponse().setHeader("Content-Type", "image/png").setBody(Buffer().write(bytes))
      if (timeout) response.throttleBody(8192, 2, TimeUnit.SECONDS)
      else response.setSocketPolicy(SocketPolicy.DISCONNECT_DURING_RESPONSE_BODY)
      withDownload("/body.png", response) { call, directory ->
        if (timeout) call.timeout().timeout(750, TimeUnit.MILLISECONDS)
        var outputOpened = false
        assertThrows(IOException::class.java) {
          streamImageDownload(call, directory, openOutput = { file ->
            outputOpened = true
            file.outputStream()
          }) {}
        }
        assertTrue("failure must occur during body transfer, not while waiting for headers", outputOpened)
        assertEquals(0, directory.listFiles()!!.size)
      }
    }
  }
}
