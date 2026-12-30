package com.wz.reader

import java.io.Closeable
import java.io.EOFException
import java.io.IOException
import java.io.InputStream
import java.io.InterruptedIOException
import java.net.ProtocolException
import java.net.SocketTimeoutException
import java.util.concurrent.ExecutionException
import java.util.concurrent.Executor
import java.util.concurrent.FutureTask
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.Semaphore
import java.util.concurrent.TimeUnit
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock
import okhttp3.RequestBody
import okio.Buffer
import okio.Sink
import okio.Timeout
import okio.buffer

/** A single writeTo per request. Open on a worker and close even if dispatch fails. */
internal class YuetanUpload private constructor(val stream: InputStream?, val length: Long) : Closeable {
  override fun close() { stream?.close() }

  companion object {
    // Shared across staged bodies. Allows a 50 MiB video plus multipart framing.
    const val MAX_UNKNOWN_BYTES = 64 * 1024 * 1024
    private val staging = Semaphore(MAX_UNKNOWN_BYTES)
    private const val WINDOW = 64L * 1024
    private const val STREAM_TO_EOF = -2L

    fun open(
      body: RequestBody?, writers: Executor, streamUnknown: Boolean = false, prepareUntil: Long? = null, canceled: () -> Boolean
    ): YuetanUpload {
      if (body == null) return YuetanUpload(null, -1)
      var input: UploadInput? = null
      try {
        checkActive(canceled)
        if (body.isDuplex()) throw ProtocolException("Duplex upload unsupported")
        val length = body.contentLength()
        checkActive(canceled)
        if (length < -1) throw ProtocolException("Invalid upload length")
        val expected = if (streamUnknown && length == -1L) STREAM_TO_EOF else length
        input = UploadInput(body, expected, canceled)
        try {
          writers.execute(input.writer)
        } catch (busy: RejectedExecutionException) {
          throw InterruptedIOException("Upload engine closed").apply { initCause(busy) }
        }
        // The browser may wait for a server acknowledgement before sending the next
        // frame. Stage other unknown bodies and validate small forms before dispatch.
        val wireLength = if (expected == STREAM_TO_EOF || expected > WINDOW) expected else input.awaitLength(prepareUntil)
        return YuetanUpload(input, wireLength)
      } catch (failure: Throwable) {
        abort(input ?: (body as? Closeable), failure)
      }
    }

    private fun abort(source: Closeable?, failure: Throwable): Nothing {
      try {
        source?.close()
      } catch (cleanup: Exception) {
        if (cleanup !== failure) failure.addSuppressed(cleanup)
      }
      throw failure
    }

    private fun checkActive(canceled: () -> Boolean) {
      if (canceled()) throw GatewayCanceled("Upload canceled")
      if (Thread.currentThread().isInterrupted) throw InterruptedIOException("Upload canceled")
    }
  }

  private class UploadInput(
    body: RequestBody, private val expected: Long, private val canceled: () -> Boolean
  ) : InputStream() {
    private val lock = ReentrantLock()
    private val changed = lock.newCondition()
    private val pending = Buffer()
    private val owner = body as? Closeable
    private val staged = expected == -1L
    private var written = 0L
    private var closed = false
    val writer = object : FutureTask<Unit>({ produce(body) }) {
      override fun done() = lock.withLock { changed.signalAll() }
    }

    private fun produce(body: RequestBody) {
      checkActive(canceled)
      val sink = object : Sink {
        override fun timeout() = Timeout.NONE
        override fun flush() = Unit
        override fun close() = Unit
        override fun write(source: Buffer, byteCount: Long) = lock.withLock {
          if (expected >= 0 && byteCount > expected - written) throw ProtocolException("Excess upload data")
          var left = byteCount
          while (left > 0) {
            if (closed) throw IOException("Upload closed")
            checkActive(canceled)
            if (!staged && pending.size == WINDOW) {
              awaitChange()
              continue
            }
            val count = minOf(left, if (staged) WINDOW else WINDOW - pending.size)
            if (staged && !staging.tryAcquire(count.toInt())) throw IOException("Upload staging limit")
            written += count
            pending.write(source, count)
            left -= count
            changed.signalAll()
          }
        }
      }.buffer()
      body.writeTo(sink)
      sink.close()
      if (expected >= 0 && written < expected) throw EOFException("Truncated upload")
    }

    private fun awaitChange() {
      try {
        // Cancellation may be delivered as a predicate while open() is still staging.
        changed.await(50, TimeUnit.MILLISECONDS)
      } catch (_: InterruptedException) {
        Thread.currentThread().interrupt()
        throw InterruptedIOException("Upload interrupted")
      }
    }

    private fun finished(): Boolean {
      if (closed) throw IOException("Upload closed")
      checkActive(canceled)
      if (!writer.isDone) return false
      try {
        writer.get()
      } catch (failed: ExecutionException) {
        throw failed.cause as? IOException ?: IOException("Upload producer failed", failed.cause)
      } catch (_: InterruptedException) {
        Thread.currentThread().interrupt()
        throw InterruptedIOException("Upload interrupted")
      }
      return true
    }

    // Only staging precedes admission to the native transport. After dispatch
    // it owns the idle timer and closes this source if the exchange stalls.
    fun awaitLength(prepareUntil: Long?): Long = lock.withLock {
      while (!finished()) {
        if (prepareUntil != null && System.nanoTime() >= prepareUntil) throw SocketTimeoutException("上传准备超时")
        awaitChange()
      }
      written
    }

    override fun read(): Int {
      val one = ByteArray(1)
      return if (read(one, 0, 1) == -1) -1 else one[0].toInt() and 255
    }

    override fun read(bytes: ByteArray, offset: Int, length: Int): Int {
      if (offset < 0 || length < 0 || offset > bytes.size - length) throw IndexOutOfBoundsException()
      if (length == 0) return 0
      try {
        lock.withLock {
          while (true) {
            val done = finished()
            // The consumer stops at Content-Length without an EOF read. Hold one byte
            // until writeTo succeeds so a late failure cannot look like a full body.
            val available = pending.size - if (!done && written == expected) 1L else 0L
            if (available > 0) {
              val count = pending.read(bytes, offset, minOf(length, available.toInt()))
              changed.signalAll()
              return count
            }
            if (done) return -1
            awaitChange()
          }
        }
      } catch (failure: IOException) {
        abort(this, failure)
      }
    }

    override fun close() {
      lock.withLock {
        if (closed) return
        closed = true
        pending.clear()
        if (staged) staging.release(written.toInt())
        changed.signalAll()
      }
      writer.cancel(true)
      owner?.close()
    }
  }
}
