package com.wz.reader

import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.net.ProtocolException
import java.util.zip.GZIPOutputStream
import okhttp3.Headers
import okhttp3.Interceptor
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okio.Buffer
import org.junit.Assert.*
import org.junit.Test

class YuetanMessageTest {
  private val request = Request.Builder().url("https://forum.example/").build()
  private val policy = GatewayExchangePolicy { true }

  private class Stream(text: String = "") : ByteArrayInputStream(text.toByteArray()) {
    var closed = 0
    override fun close() { closed++ }
  }

  // Run the production bridge and stop at the transport boundary, before any socket or DNS lookup.
  private fun bridge(request: Request, send: (Request) -> Response): Response {
    val client = OkHttpClient.Builder().addInterceptor { chain ->
      GatewayChain.exchange(chain, chain.request(), Interceptor { error("Unexpected connection") }) {
        send(it.request())
      }
    }.build()
    return client.newCall(request).execute()
  }

  @Test fun preservesEncodedPathQueryAndEmptyQueryWithoutFragments() {
    fun path(url: String) = YuetanMessage.path(request.newBuilder().url(url).build())
    assertEquals("/a%2Fb/%E9%98%85?q=a+b&q=%2B&empty=", path("https://forum.example/a%2Fb/阅?q=a+b&q=%2B&empty=#skip"))
    assertEquals("/?", path("https://forum.example?#fragment"))
    assertEquals("/", path("https://forum.example/#fragment"))
    assertThrows(ProtocolException::class.java) { path("https://user@forum.example/") }
    assertThrows(ProtocolException::class.java) { path("http://forum.example/") }
  }

  @Test fun preservesOrderedEndToEndFieldsAndDropsTransportAndPrivateFields() {
    val input = request.newBuilder().url("https://forum.example:8443/")
      .header("Host", "FORUM.EXAMPLE:8443").header("Content-Length", "0")
      .addHeader("Connection", "Keep-Alive, X-First").addHeader("connection", "X-Second")
      .header("X-First", "local").header("x-second", "local").header("Keep-Alive", "timeout=5")
      .header("Proxy-Authorization", "fixture").header("Proxy-Connection", "close")
      .header("TE", "trailers").header("Trailer", "test").header("HTTP2-Settings", "local")
      .header("X-WZ-Body", "local").addHeader("X-Repeat", "one").header("Authorization", "fixture")
      .addHeader("x-repeat", "two").header("Cookie", "a=1; b=2").header("Range", "bytes=2-4").build()
    assertArrayEquals(arrayOf("X-Repeat", "one", "Authorization", "fixture", "x-repeat", "two",
      "Cookie", "a=1; b=2", "Range", "bytes=2-4"), YuetanMessage.fields(input))
    val upload = request.newBuilder().post("abc".toRequestBody())
    assertEquals(0, YuetanMessage.fields(upload.header("Content-Length", "3").build()).size)
    assertEquals(0, YuetanMessage.fields(upload.removeHeader("Content-Length")
      .header("Transfer-Encoding", "chunked").build()).size)
  }

  @Test fun rejectsMisaddressedAmbiguousOrUnsupportedExchanges() {
    val post = request.newBuilder().post("abc".toRequestBody()).build()
    for (invalid in listOf(
      request.newBuilder().method("CONNECT", null), request.newBuilder().method("PRI", null),
      request.newBuilder().header("Host", "other.example"),
      request.newBuilder().url("https://forum.example:8443/").header("Host", "forum.example"),
      request.newBuilder().header("Host", "forum.example").addHeader("Host", "forum.example"),
      request.newBuilder().header("Expect", "100-continue"), request.newBuilder().header("Upgrade", "websocket"),
      request.newBuilder().header("Connection", "Content-Length"), request.newBuilder().header("Content-Length", "1"),
      request.newBuilder().header(":path", "/other"),
      request.newBuilder().headers(Headers.Builder().addUnsafeNonAscii("X-Test", "非 ASCII").build()),
      post.newBuilder().header("Content-Length", "4"), post.newBuilder().header("Content-Length", "+3"),
      post.newBuilder().header("Content-Length", "3").addHeader("Content-Length", "3"),
      post.newBuilder().header("Transfer-Encoding", "chunked").header("Content-Length", "3"),
      post.newBuilder().header("Transfer-Encoding", "gzip")
    )) assertThrows(ProtocolException::class.java) { YuetanMessage.fields(invalid.build()) }
  }

  @Test fun redirectAndRepeatedSetCookieRemainVisibleInOrderWithoutPrefetchingBody() {
    val source = Stream("data")
    val fields = arrayOf("Set-Cookie", "first=1", "Connection", "X-Local", "X-Local", "omit",
      "Location", "/next", "set-cookie", "second=2", "X-Name", "café", "Transfer-Encoding", "chunked",
      "Content-Type", "text/plain; charset=utf-8")
    YuetanMessage.response(request, 307, "http/1.1", fields, source).use {
      assertSame(request, it.request)
      assertEquals(307, it.code)
      assertEquals(Protocol.HTTP_1_1, it.protocol)
      assertEquals(listOf("Set-Cookie", "Location", "set-cookie", "X-Name", "Content-Type"), it.headers.map { p -> p.first })
      assertEquals(listOf("first=1", "second=2"), it.headers("Set-Cookie"))
      assertEquals("café", it.header("X-Name"))
      val body = it.body!!
      assertEquals("text/plain; charset=utf-8", body.contentType().toString())
      assertEquals(-1L, body.contentLength())
      assertEquals(4, source.available())
      assertEquals('d'.code, body.byteStream().read())
    }
    assertEquals(1, source.closed)
  }

  @Test fun onlyAutomaticGzipIsDecodedAndBrowserFramesTheDecodedBytesOnce() {
    val sink = ByteArrayOutputStream()
    GZIPOutputStream(sink).use { it.write("decoded".toByteArray()) }
    val gzip = sink.toByteArray()
    fun send(wire: Request): Response {
      assertEquals(listOf("gzip"), wire.headers("Accept-Encoding"))
      assertTrue(YuetanMessage.fields(wire).toList().chunked(2).contains(listOf("Accept-Encoding", "gzip")))
      return YuetanMessage.response(wire, 200, "h2",
        arrayOf("content-encoding", "gzip", "content-length", gzip.size.toString()), gzip.inputStream())
    }
    val browser = BrowserExchange.request("forum.example", "GET", "/",
      Headers.Builder().add("Accept-Encoding", "br, gzip").build(), Buffer(), false, policy, null)
    bridge(browser, ::send).use {
      assertEquals(Protocol.HTTP_2, it.protocol)
      assertNull(it.header("Content-Length"))
      assertNull(it.header("Content-Encoding"))
      val output = Buffer()
      BrowserExchange.copyResponse(it, output, true, policy)
      assertEquals("7\r\ndecoded\r\n0\r\n\r\n", output.readUtf8())
    }
    bridge(request.newBuilder().header("Accept-Encoding", "gzip").build(), ::send).use {
      assertEquals("gzip", it.header("Content-Encoding"))
      assertEquals(gzip.size.toLong(), it.body!!.contentLength())
      assertArrayEquals(gzip, it.body!!.bytes())
    }
  }

  @Test fun representationLengthDoesNotTurnAHeadOrNotModifiedIntoAGzipBody() {
    for (code in listOf(200, 204, 205, 304)) {
      val source = Stream()
      val query = if (code == 200) request.newBuilder().head().build() else request
      val length = if (code == 204 || code == 205) "0" else "125"
      bridge(query) { wire ->
        YuetanMessage.response(wire, code, "h2", arrayOf("Content-Length", length, "Content-Encoding", "gzip",
          "ETag", "v1"), source)
      }.use {
        assertEquals("v1", it.header("ETag"))
        if (code == 200) assertEquals("125", it.header("Content-Length"))
        assertEquals(0L, it.body!!.contentLength())
        assertTrue(it.body!!.bytes().isEmpty())
      }
      assertEquals(1, source.closed)
    }
    YuetanMessage.response(request, 304, "h2", arrayOf("Content-Length", "125"), Stream()).use {
      assertEquals("125", it.header("Content-Length"))
      assertEquals(0L, it.body!!.contentLength())
    }
  }

  @Test fun noContentClosesOnceAndPreservesTheOriginalFailure() {
    val failure = IOException("close failed")
    var closes = 0
    val source = object : InputStream() {
      override fun read() = -1
      override fun close() { closes++; throw failure }
    }
    assertSame(failure, assertThrows(IOException::class.java) {
      YuetanMessage.response(request, 204, "h2", emptyArray(), source)
    })
    assertEquals(1, closes)
  }

  @Test fun invalidResponsesReleaseTheirSourceAndNeverBecomeSuccessfulEmptyBodies() {
    fun reject(vararg fields: String, code: Int = 200, protocol: String = "http/1.1", data: String = "") {
      val source = Stream(data)
      assertThrows(ProtocolException::class.java) {
        YuetanMessage.response(request, code, protocol, arrayOf(*fields), source)
      }
      assertEquals(1, source.closed)
    }
    reject("X-Test")
    reject("X-Test", "a\r\nb")
    reject(":status", "200")
    reject(code = 101)
    reject(code = 600)
    reject(protocol = "h3")
    reject("Content-Length", "1", "Content-Length", "2")
    reject("Content-Length", "2", "Transfer-Encoding", "chunked")
    reject("Transfer-Encoding", "chunked", protocol = "h2")
    reject("Content-Length", "1", code = 204)
    reject(code = 304, data = "invalid")
    val failure = IOException("incomplete")
    val broken = object : InputStream() { override fun read(): Int = throw failure }
    YuetanMessage.response(request, 200, "h2", emptyArray(), broken).use {
      assertSame(failure, assertThrows(IOException::class.java) { it.body!!.bytes() })
    }
  }
}
