package com.wz.reader

import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.Socket
import java.net.SocketTimeoutException
import java.util.concurrent.ExecutorService
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.atomic.AtomicBoolean
import okhttp3.Call
import okhttp3.Headers
import okio.buffer
import okio.sink
import okio.source

private fun Headers.hasUpgradeToken() = values("Connection").any { line ->
  line.split(',').any { it.trim().equals("upgrade", true) }
}

private fun readGatewayFields(lines: List<String>): Headers {
  val fields = Headers.Builder()
  for (line in lines.drop(1)) {
    val index = line.indexOf(':')
    require(index > 0 && line.substring(0, index).all { it.isLetterOrDigit() || it in "!#$%&'*+-.^_`|~" })
    fields.add(line.substring(0, index), line.substring(index + 1))
  }
  return fields.build()
}

// Only one exchange per browser connection. Chromium owns redirects. A raw
// origin socket is opened exclusively for an explicit WebSocket upgrade.
internal fun serveGatewayHttp1(
  host: String, browser: Socket, calls: Call.Factory, pool: ExecutorService, idleTimeoutMs: Int,
  policy: GatewayExchangePolicy, timing: WebPageTiming? = null, openWebSocket: () -> Socket
) {
  val input = browser.getInputStream().buffered()
  val output = browser.getOutputStream()
  val lines = readHeaderBlock(input).dropLast(4).split("\r\n")
  val line = lines.first().split(' ')
  val fields = try { readGatewayFields(lines) } catch (_: IllegalArgumentException) {
    return writeGatewayError(output, 400)
  }
  val method = line.first()
  val length = fields["content-length"]?.toLongOrNull() ?: 0L
  val upgrade = fields["Upgrade"] != null
  val omit = webViewHopFields(fields.values("Connection"))
  if (line.size != 3 || line.last() != "HTTP/1.1" || !GatewayHttpPolicy.allowed(method) ||
    (!GatewayHttpPolicy.canHaveBody(method) && length != 0L) || fields["Transfer-Encoding"] != null ||
    fields["Expect"] != null || "host" in omit || "content-length" in omit ||
    !GatewayHttpPolicy.acceptsTarget(host, fields.values("Host").singleOrNull(), line[1], fields) ||
    (upgrade && (method != "GET" || fields.values("Sec-WebSocket-Key").size != 1 ||
      !fields.values("Upgrade").singleOrNull().equals("websocket", true) ||
      !fields.hasUpgradeToken()))) {
    return writeGatewayError(output, 400)
  }

  val document = timing?.document(fields["Sec-Fetch-Dest"])
  var sent = false
  try {
    if (!policy.isRouteActive) throw IOException("Gateway retired")
    if (upgrade) {
      openWebSocket().use { origin ->
        if (!policy.isRouteActive) throw IOException("Gateway retired")
        val request = gatewayBlock(lines.first(), BrowserExchange.endToEnd(fields), upgrade = true)
        origin.getOutputStream().apply { write(request); flush() }
        val upstream = origin.getInputStream().buffered()
        val (statusLine, status, response) = readUpgradeResponse(upstream)
        if (!policy.isRouteActive) throw IOException("Gateway retired")
        document?.headers(status)
        if (status == 101) {
          if (!response.hasUpgradeToken() || !response.values("Upgrade").singleOrNull().equals("websocket", true)) {
            throw IOException("Invalid upgrade")
          }
          sent = true
          output.write(gatewayBlock(statusLine, BrowserExchange.endToEnd(response), upgrade = true))
          output.flush()
          pipeBoth(browser, origin, pool, idleTimeoutMs, leftInput = input, rightInput = upstream)
        } else {
          // Rejections (including Set-Cookie and redirects) still belong to Chromium.
          val headers = BrowserExchange.responseHeaders(status, response)
          sent = true
          output.write(gatewayBlock(statusLine, headers, chunked = response["Transfer-Encoding"] != null))
          if (BrowserExchange.hasBody(method, status)) {
            val lengthLeft = headers["Content-Length"]?.toLong()
            copyUpgradeRejection(upstream, output, lengthLeft, policy)
          }
        }
      }
    } else {
      val done = AtomicBoolean()
      lateinit var call: Call
      // Reading a second request is never permitted. Once the exact request
      // body is consumed, EOF here means the window closed during execute().
      val watch = Runnable {
        if (browser.isConnected && !done.get()) {
          try { pool.execute { watchWindow(browser, input, done, call, policy) } }
          catch (shutdown: RejectedExecutionException) { throw IOException("Gateway retired", shutdown) }
        }
      }
      val request = BrowserExchange.request(host, method, line[1], fields, input.source(), false, policy, watch)
      call = calls.newCall(request)
      try {
        if (request.body == null) watch.run()
        if (!policy.isRouteActive) throw IOException("Gateway retired")
        call.execute().use { response ->
          if (!policy.isRouteActive) throw IOException("Gateway retired")
          val headers = BrowserExchange.responseHeaders(response.code, response.headers)
          val body = BrowserExchange.hasBody(method, response.code)
          val chunked = body && headers["Content-Length"] == null
          val message = response.message.takeIf { it.all { c -> c in ' '..'~' } }.orEmpty()
          document?.headers(response.code)
          sent = true
          output.write(gatewayBlock("HTTP/1.1 ${response.code} $message", headers, chunked = chunked))
          output.flush()
          if (body) BrowserExchange.copyResponse(response, output.sink().buffer(), chunked, policy)
        }
      } catch (failure: IOException) {
        call.cancel()
        throw failure
      } finally {
        done.set(true)
      }
    }
    document?.end()
  } catch (error: IOException) {
    document?.failed()
    if (!sent && policy.isRouteActive) writeGatewayError(output, 502) else throw error
  }
}

private fun watchWindow(browser: Socket, input: InputStream, done: AtomicBoolean, call: Call, policy: GatewayExchangePolicy) {
  while (!done.get()) {
    try {
      if (input.read() >= 0) return
    } catch (_: SocketTimeoutException) {
      if (policy.isRouteActive && !browser.isClosed) continue
    } catch (_: IOException) { /* The downstream socket closed. */ }
    if (!done.get()) call.cancel()
    return
  }
}

private fun gatewayBlock(line: String, headers: Headers, upgrade: Boolean = false, chunked: Boolean = false) =
  buildString {
    append(line).append("\r\n")
    for ((name, value) in headers) append("$name: $value\r\n")
    if (chunked) append("Transfer-Encoding: chunked\r\n")
    append(if (upgrade) "Connection: Upgrade\r\nUpgrade: websocket\r\n\r\n" else "Connection: close\r\n\r\n")
  }.toByteArray(Charsets.ISO_8859_1)

private fun readUpgradeResponse(input: InputStream): Triple<String, Int, Headers> {
  while (true) {
    val lines = readHeaderBlock(input).dropLast(4).split("\r\n")
    val code = lines.first().split(' ').getOrNull(1)?.toIntOrNull() ?: throw IOException("Invalid status")
    if (code in 100..199 && code != 101) continue
    val headers = try { readGatewayFields(lines) } catch (e: IllegalArgumentException) {
      throw IOException("Invalid upgrade response", e)
    }
    return Triple(lines.first(), code, headers)
  }
}

private fun writeGatewayError(output: OutputStream, status: Int) {
  output.write("HTTP/1.1 $status Gateway Error\r\nCache-Control: no-store\r\nConnection: close\r\nContent-Length: 0\r\n\r\n".toByteArray())
}

private fun copyUpgradeRejection(input: InputStream, output: OutputStream, length: Long?, policy: GatewayExchangePolicy) {
  var remaining = length ?: Long.MAX_VALUE
  val buffer = ByteArray(16_384)
  while (remaining > 0) {
    val count = input.read(buffer, 0, minOf(remaining, buffer.size.toLong()).toInt())
    if (count == -1) {
      if (length == null) return
      throw IOException("Truncated gateway body")
    }
    if (!policy.isRouteActive) throw IOException("Gateway retired")
    output.write(buffer, 0, count)
    remaining -= count
  }
}
