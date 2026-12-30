package com.wz.reader

import java.io.EOFException
import java.io.IOException
import java.net.ProtocolException
import okhttp3.Headers
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.Response
import okio.Buffer
import okio.BufferedSink
import okio.Source

internal object GatewayHttpPolicy {
  private val pseudo = setOf(":authority", ":method", ":scheme", ":path")
  private val reads = setOf("GET", "HEAD", "OPTIONS")
  private val writes = setOf("POST", "PUT", "PATCH", "DELETE")

  @JvmStatic fun canHaveBody(method: String?) = method in writes
  @JvmStatic fun allowed(method: String?) = method in reads || canHaveBody(method)

  fun acceptsTarget(host: String, authority: String?, path: String?, headers: Headers): Boolean {
    if (authority != host && authority != "$host:443") return false
    if (path == null || !path.startsWith("/") || path.any { it.code < 33 || it.code == 127 || it == '#' || it == '\\' }) return false
    // A submission marker belongs to a particular, still-open WebView. The socket
    // adapter has no authority to look it up, consume it or forward it.
    if (headers["x-wz-body"] != null || "__wz_form=" in path || headers.names().any { it.startsWith("proxy-", true) }) return false
    val url = "https://$host$path".toHttpUrlOrNull() ?: return false
    if (url.host != host || url.port != 443 || "__wz_form" in url.queryParameterNames) return false
    val lengths = headers.values("content-length")
    return lengths.isEmpty() || (lengths.size == 1 && lengths.single().all { it in '0'..'9' } &&
      lengths.single().toLongOrNull() != null && headers["transfer-encoding"] == null)
  }

  @JvmStatic fun accepts(host: String, headers: Headers): Boolean {
    if (pseudo.any { headers.values(it).size != 1 } || headers[":scheme"] != "https") return false
    if (headers.names().any { it.startsWith(":") && it !in pseudo || it.lowercase() in webViewHopFields(emptyList()) }) return false
    if (!canHaveBody(headers[":method"]) && (headers["content-length"]?.toLongOrNull() ?: 0L) != 0L) return false
    return headers["host"] == null && headers["expect"] == null &&
      acceptsTarget(host, headers[":authority"], headers[":path"], headers)
  }
}

// Browser cookies already reflect the current window and its redirects. Only
// the browser may update that state from the individual Set-Cookie fields.
internal object BrowserExchange {
  fun endToEnd(fields: Headers): Headers {
    val omit = webViewHopFields(fields.values("Connection"))
    val result = fields.newBuilder()
    for (name in fields.names()) {
      if (name.startsWith(':') || name.lowercase() in omit ||
        name.startsWith("x-wz-", true) || name.startsWith("proxy-", true)) result.removeAll(name)
    }
    return result.build()
  }

  @JvmStatic fun request(
    host: String, method: String, path: String, fields: Headers, source: Source,
    framed: Boolean, policy: GatewayExchangePolicy, consumed: Runnable?
  ): Request {
    val filtered = endToEnd(fields)
    val headers = filtered.newBuilder()
      .removeAll("Host").removeAll("Content-Length").removeAll("Accept-Encoding")
    // HTTP/2 may split Cookie across fields. Recombine before handing it to
    // an engine which might write HTTP/1 or replace duplicate request fields.
    val cookies = filtered.values("Cookie")
    if (cookies.size > 1) headers.set("Cookie", cookies.joinToString("; "))
    val body = if (GatewayHttpPolicy.canHaveBody(method)) {
      val length = fields["content-length"]?.toLong() ?: if (framed) -1L else 0L
      OneShotRequestBody(BrowserUpload(source, length, framed, policy, consumed))
    } else null
    return Request.Builder().url("https://$host$path").headers(headers.build()).method(method, body).build()
  }

  @JvmStatic fun hasBody(method: String, status: Int) =
    method != "HEAD" && status != 204 && status != 205 && status != 304

  @JvmStatic fun responseHeaders(status: Int, headers: Headers): Headers {
    val lengths = headers.values("content-length")
    val framing = headers.values("transfer-encoding")
    if (status !in 200..599 || lengths.size > 1 ||
      (lengths.isNotEmpty() && (lengths.single().any { it !in '0'..'9' } || lengths.single().toLongOrNull() == null)) ||
      (framing.isNotEmpty() && (lengths.isNotEmpty() || !framing.singleOrNull().equals("chunked", true)))) {
      throw ProtocolException("Invalid gateway response framing")
    }
    return endToEnd(headers)
  }

  // Callers terminate their frame or chunk stream only after a complete read.
  @JvmStatic fun copyResponse(response: Response, output: BufferedSink, chunked: Boolean, policy: GatewayExchangePolicy) {
    val input = response.body?.source() ?: throw EOFException("Missing gateway response body")
    val expected = response.header("Content-Length")?.toLong()
    val buffer = Buffer()
    var total = 0L
    while (true) {
      val count = input.read(buffer, 16_384)
      if (!policy.isRouteActive) throw IOException("Gateway retired")
      if (count == -1L) break
      total += count
      if (expected != null && total > expected) throw ProtocolException("Excess gateway data")
      if (chunked) output.writeHexadecimalUnsignedLong(count).writeUtf8("\r\n")
      output.write(buffer, count)
      if (chunked) output.writeUtf8("\r\n")
      output.flush()
    }
    if (expected != null && total != expected) throw EOFException("Truncated gateway response")
    if (chunked) output.writeUtf8("0\r\n\r\n").flush()
  }
}

private class BrowserUpload(
  private val source: Source, private val length: Long, private val framed: Boolean,
  private val policy: GatewayExchangePolicy, private val consumed: Runnable?
) : RequestBody() {
  override fun contentType() = null
  override fun contentLength() = length

  override fun writeTo(sink: BufferedSink) {
    val buffer = Buffer()
    var total = 0L
    // HTTP/1 owns precisely Content-Length bytes. HTTP/2 owns a stream and
    // must reach END_STREAM, including when a length was declared.
    while (framed || total < length) {
      val count = source.read(buffer, if (framed) 16_384L else minOf(16_384L, length - total))
      if (!policy.isRouteActive) throw IOException("Gateway retired")
      if (count == -1L) break
      total += count
      if (length >= 0 && total > length) throw ProtocolException("Excess gateway upload")
      sink.write(buffer, count)
      // A streaming fetch may wait for an acknowledgement after just a few bytes.
      if (length < 0) sink.emit()
    }
    if (length >= 0 && total != length) throw EOFException("Truncated gateway upload")
    consumed?.run()
  }
}
