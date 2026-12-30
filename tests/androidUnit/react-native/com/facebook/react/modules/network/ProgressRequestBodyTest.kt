package com.facebook.react.modules.network

import okhttp3.MultipartBody
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okio.Buffer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ProgressRequestBodyTest {
  @Test
  fun multipartProgressMatchesEveryWriteIncludingTheFinalPartialBlock() {
    val file = ByteArray(1 shl 20) { it.toByte() }
    val body = MultipartBody.Builder("offline-only")
        .setType(MultipartBody.FORM)
        .addFormDataPart("file", "sample", file.toRequestBody())
        .build()
    assertProgress(body, 1_048_703L)
  }

  @Test
  fun plainBodyProgressRestartsOnEachWrite() {
    for (size in listOf(4, 28, 32)) {
      val bytes = ByteArray(size * 1024) { it.toByte() }
      assertProgress(bytes.toRequestBody(), bytes.size.toLong())
    }
  }

  private fun assertProgress(body: RequestBody, size: Long) {
    val expected = Buffer().also(body::writeTo)
    assertEquals(size, expected.size)
    lateinit var sink: Buffer
    var previous = 0L
    var completions = 0
    val measured = ProgressRequestBody(body) { loaded, total, done ->
      assertEquals(size, total)
      assertEquals(sink.size, loaded)
      assertTrue(loaded > previous && loaded <= total)
      assertEquals(loaded == total, done)
      if (done) {
        if (body is MultipartBody) assertTrue("Missing intermediate upload progress", previous > 0)
        completions++
      }
      previous = loaded
    }

    repeat(2) { attempt ->
      sink = Buffer()
      previous = 0L
      measured.writeTo(sink)
      assertEquals(expected, sink)
      assertEquals(size, previous)
      assertEquals(attempt + 1, completions)
    }
  }
}
