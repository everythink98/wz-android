package com.wz.reader

import java.io.BufferedReader
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.URI
import okhttp3.JavaNetCookieJar
import okhttp3.OkHttpClient

internal fun openLoopbackServer(timeoutMs: Int = 5000, backlog: Int = 8): ServerSocket =
  ServerSocket(0, backlog, InetAddress.getByName("127.0.0.1")).apply {
    if (timeoutMs > 0) soTimeout = timeoutMs
  }

internal fun readHttpHeaders(reader: BufferedReader): Map<String, String> {
  val headers = mutableMapOf<String, String>()
  while (true) {
    val line = reader.readLine() ?: break
    if (line.isEmpty()) break
    val separator = line.indexOf(':')
    if (separator > 0) {
      headers[line.substring(0, separator).lowercase()] = line.substring(separator + 1).trim()
    }
  }
  return headers
}

internal fun Socket.readHttpRequestHeaders(timeoutMs: Int = 0): Map<String, String> {
  if (timeoutMs > 0) soTimeout = timeoutMs
  val reader = getInputStream().bufferedReader()
  reader.readLine()
  return readHttpHeaders(reader)
}

internal fun Socket.readHttpRequestCookie(timeoutMs: Int = 0): String? =
  readHttpRequestHeaders(timeoutMs)["cookie"]

internal fun Socket.writeEmptyHttpResponse(status: String = "200 OK", extraHeaders: String = "") {
  getOutputStream().apply {
    write(("HTTP/1.1 $status\r\n${extraHeaders}Content-Length: 0\r\nConnection: close\r\n\r\n").toByteArray())
    flush()
  }
}

internal fun managedCookieOkHttpClient(
  store: ManagedCookieResponses,
  sourceForUri: (URI) -> String? = { "linuxdo" },
  cookieReader: (String) -> String?,
  configure: OkHttpClient.Builder.() -> Unit = {}
): OkHttpClient = OkHttpClient.Builder()
  .cookieJar(JavaNetCookieJar(ReadOnlyWebViewCookieHandler(store, sourceForUri, cookieReader)))
  .addInterceptor(CookieResponseContextInterceptor(store))
  .addNetworkInterceptor(CookieResponseInterceptor(store))
  .apply(configure)
  .build()

internal fun OkHttpClient.shutdownForTest() {
  dispatcher.executorService.shutdown()
  connectionPool.evictAll()
}
