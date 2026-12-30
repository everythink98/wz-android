package com.wz.reader

import java.io.InputStream
import java.net.ProtocolException
import okhttp3.Headers
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.asResponseBody
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.buffer
import okio.source

/** One HTTP exchange, downstream of GatewayChain's BridgeInterceptor. */
internal object YuetanMessage {
  fun path(request: Request): String {
    val url = request.url
    if (!url.isHttps || url.username.isNotEmpty() || url.password.isNotEmpty()) {
      throw ProtocolException("Unsupported HTTPS target")
    }
    val target = url.encodedPath + (url.encodedQuery?.let { "?$it" } ?: "")
    if (target.any { it !in '!'..'~' || it == '#' || it == '\\' }) {
      throw ProtocolException("Invalid HTTP request target")
    }
    return target
  }

  fun fields(request: Request): Array<String> {
    val method = request.method
    val headers = request.headers
    if (!token(method) || method.length > 64 || method.equals("CONNECT", true) || method.equals("PRI", true) ||
      headers["Upgrade"] != null || headers["Expect"] != null || request.body?.isDuplex() == true) {
      throw ProtocolException("Unsupported HTTP exchange")
    }
    val host = request.url.host.let { if (':' in it) "[$it]" else it }
    val authorities = headers.values("Host")
    val authority = authorities.singleOrNull()
    val hop = webViewHopFields(headers.values("Connection"))
    if ("host" in hop || "content-length" in hop || (authorities.isNotEmpty() &&
        !authority.equals("$host:${request.url.port}", true) &&
        !(request.url.port == 443 && authority.equals(host, true)))) {
      throw ProtocolException("Invalid HTTP authority or framing")
    }

    // OkHttp can assign chunked framing to a streaming body. Only the transport
    // owns the wire length, including when a bodyless request declares zero.
    val lengths = headers.values("Content-Length")
    val encodings = headers.values("Transfer-Encoding")
    if (encodings.isNotEmpty() && (request.body == null || lengths.isNotEmpty() ||
        !encodings.singleOrNull().equals("chunked", true))) {
      throw ProtocolException("Invalid HTTP transfer encoding")
    }
    if (lengths.isNotEmpty()) {
      val length = lengths.singleOrNull()?.takeIf { it.all { c -> c in '0'..'9' } }?.toLongOrNull()
      val expected = request.body?.contentLength() ?: 0L
      if (length == null || length != expected) throw ProtocolException("Invalid HTTP request length")
    }
    val result = ArrayList<String>()
    for ((name, value) in headers) {
      val key = name.lowercase()
      if (key in hop || key == "host" || key == "content-length" || key == "http2-settings" ||
          key.startsWith("proxy-") || key.startsWith("x-wz-")) continue
      if (!token(name) || value.any { it != '\t' && it !in ' '..'~' }) {
        throw ProtocolException("Invalid HTTP request field")
      }
      result.add(name)
      result.add(value)
    }
    return result.toTypedArray()
  }

  fun response(request: Request, status: Int, protocol: String, fields: Array<String>, stream: InputStream): Response {
    val empty = try {
      val version = when (protocol) {
        "http/1.1" -> Protocol.HTTP_1_1
        "h2" -> Protocol.HTTP_2
        else -> throw ProtocolException("Unknown HTTP protocol")
      }
      if (fields.size % 2 != 0) throw ProtocolException("Missing HTTP field value")
      val raw = Headers.Builder()
      for (i in fields.indices step 2) {
        val name = fields[i]
        val value = fields[i + 1]
        // JNI maps each response octet to a Latin-1 code point, including obs-text.
        if (!token(name) || value.any { it != '\t' && (it.code !in 32..255 || it.code == 127) } ||
            (version == Protocol.HTTP_2 && name.equals("Transfer-Encoding", true))) {
          throw ProtocolException("Invalid HTTP response field")
        }
        raw.addUnsafeNonAscii(name, value)
      }
      val headers = BrowserExchange.responseHeaders(status, raw.build())
      val length = headers["Content-Length"]?.toLong() ?: -1L
      val media = headers["Content-Type"]?.toMediaTypeOrNull()
      // Neither the JNI contract nor HTTP/2 supplies a reason phrase.
      val response = Response.Builder().request(request).code(status).message("").protocol(version).headers(headers)
      if (BrowserExchange.hasBody(request.method, status)) {
        // Preserve Content-Encoding and the encoded length. BridgeInterceptor
        // alone knows whether it negotiated transparent gzip for this request.
        return response.body(stream.source().buffer().asResponseBody(media, length)).build()
      }
      if ((status == 204 || status == 205) && length > 0) {
        throw ProtocolException("Unexpected HTTP response body")
      }
      // With a length, OkHttp 4.12 treats even a 304 as a possible gzip payload.
      if (request.method != "HEAD" && headers["Content-Encoding"].equals("gzip", true)) {
        if (status == 205) response.removeHeader("Content-Encoding") else response.removeHeader("Content-Length")
      }
      response.body(ByteArray(0).toResponseBody(media)).build()
    } catch (failure: Throwable) {
      try { stream.close() } catch (close: Exception) { failure.addSuppressed(close) }
      throw failure
    }
    // Even a bodyless response needs the terminal result delivered at EOF.
    return stream.use {
      if (it.read() != -1) throw ProtocolException("Unexpected HTTP response body")
      empty
    }
  }

  private fun token(value: String) = value.isNotEmpty() && value.all {
    it in 'a'..'z' || it in 'A'..'Z' || it in '0'..'9' || it in "!#$%&'*+-.^_`|~"
  }
}
