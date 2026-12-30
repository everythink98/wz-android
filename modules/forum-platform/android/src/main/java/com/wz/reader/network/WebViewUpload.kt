package com.wz.reader

import java.io.Closeable
import java.io.IOException
import java.io.InterruptedIOException
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.TimeUnit
import okhttp3.RequestBody
import okio.BufferedSink

// The first part is ready when Chromium starts the request. Only one more
// part is accepted until the writer acknowledges it. Never wait on WebView's
// UI thread or persist any request data in a cache file.
internal class WebViewUpload(private val first: ByteArray) : RequestBody(), Closeable {
  private class Part(val bytes: ByteArray, val last: Boolean, val acknowledge: (Boolean) -> Unit)
  private val queue = ArrayBlockingQueue<Part>(1)
  private val canceled = Part(byteArrayOf(), true) {}
  private var received = first.size.toLong()
  @Volatile private var closed = false

  @Synchronized fun offer(offset: Long, bytes: ByteArray, last: Boolean, ack: (Boolean) -> Unit): Boolean {
    if (closed || received != offset || bytes.isEmpty() || !queue.offer(Part(bytes, last, ack))) return false
    received = if (last) -1 else received + bytes.size
    return true
  }

  @Synchronized override fun close() {
    if (closed) return
    closed = true
    queue.poll()?.acknowledge(false)
    queue.offer(canceled)
  }

  override fun contentType() = null
  override fun isOneShot() = true

  override fun writeTo(sink: BufferedSink) {
    if (closed) throw IOException("Upload canceled")
    sink.write(first)
    while (true) {
      val part = try {
        queue.poll(30, TimeUnit.SECONDS) ?: throw InterruptedIOException("Upload timed out")
      } catch (_: InterruptedException) {
        Thread.currentThread().interrupt()
        throw InterruptedIOException("Upload interrupted")
      }
      var written = false
      try {
        if (closed || part === canceled) throw IOException("Upload canceled")
        sink.write(part.bytes)
        written = true
      } finally {
        part.acknowledge(written)
      }
      if (part.last) return
    }
  }
}
