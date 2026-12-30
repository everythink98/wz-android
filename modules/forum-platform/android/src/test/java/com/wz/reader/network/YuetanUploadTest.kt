package com.wz.reader

import java.io.Closeable
import java.io.EOFException
import java.io.IOException
import java.io.InterruptedIOException
import java.net.ProtocolException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.ExecutionException
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import okhttp3.Headers
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okio.Buffer
import okio.BufferedSink
import okio.Pipe
import org.junit.Assert.*
import org.junit.Test

class YuetanUploadTest {
  private class Body(
    private val length: Long, private val duplex: Boolean = false, private val closeError: IOException? = null,
    private val produce: (BufferedSink) -> Unit
  ) : RequestBody(), Closeable {
    val writes = AtomicInteger()
    val closes = AtomicInteger()
    override fun contentType() = null
    override fun contentLength() = length
    override fun isDuplex() = duplex
    override fun isOneShot() = true
    override fun writeTo(sink: BufferedSink) {
      if (writes.incrementAndGet() != 1) throw IOException("Replayed upload")
      produce(sink)
    }
    override fun close() {
      closes.incrementAndGet()
      closeError?.let { throw it }
    }
  }

  private val admission = GatewayAdmission()

  @org.junit.After fun cleanup() = admission.close()

  private fun GatewayAdmission.enter(ms: Long = 2000) = acquire(
    GatewayAdmission.Priority.FOREGROUND, System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(ms)
  ) { false }

  private fun open(body: RequestBody?, streamUnknown: Boolean = false, canceled: () -> Boolean = { false }) =
    admission.enter().use { YuetanUpload.open(body, it, streamUnknown, canceled = canceled) }

  @Test(timeout = 5000) fun dispatchedStreamIsOwnedByTransportUntilIdleOrCanceled() {
    val plan = GatewayPlan(RouteConnections.NoAppOverride(), ProxyTarget("upload.example", 443), null,
      deadlineNanos = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(180), network = 0)
    val data = ByteArray(160 * 1024) { it.toByte() }
    val body = Body(data.size.toLong()) { it.write(data) }
    val canceled = AtomicBoolean()
    admission.enter().use { plan.openUpload(body, it, canceled::get) }.use { upload ->
      val stream = requireNotNull(upload.stream)
      assertEquals(0, stream.read())
      while (System.nanoTime() < plan.deadlineNanos) Thread.sleep(5)
      // The caller has submitted the stream. Its original dial budget no longer owns progress.
      assertEquals(1, stream.read())
      canceled.set(true)
      assertThrows(InterruptedIOException::class.java) { stream.read() }
    }
    assertEquals(1, body.writes.get())
    assertEquals(1, body.closes.get())
  }

  @Test(timeout = 5000) fun preparationCannotWaitForeverForAnUnframedUpload() {
    val plan = GatewayPlan(RouteConnections.NoAppOverride(), ProxyTarget("upload.example", 443), null,
      deadlineNanos = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(120), network = 0)
    val stop = CountDownLatch(1)
    val body = Body(-1) { stop.await() }
    try {
      assertThrows(java.net.SocketTimeoutException::class.java) {
        admission.enter().use { plan.openUpload(body, it) { false } }
      }
      assertEquals(1, body.closes.get())
    } finally { stop.countDown() }
  }

  @Test(timeout = 5000) fun browserCanWaitForPrefixAcknowledgementBeforeSendingTheNextFrame() {
    val frames = Pipe(64)
    frames.source.timeout().timeout(2, TimeUnit.SECONDS)
    val consumed = AtomicBoolean()
    val request = BrowserExchange.request("forum.example", "POST", "/stream", Headers.Builder().build(),
      frames.source, true, GatewayExchangePolicy { true }) { consumed.set(true) }
    frames.sink.use { browser ->
      browser.write(Buffer().writeUtf8("test-"), 5)
      open(request.body, streamUnknown = true) { false }.use {
        assertEquals(com.yuetan.net.Transport.Request.UNKNOWN_LENGTH, it.length)
        val stream = it.stream!!
        val prefix = ByteArray(16_384)
        assertEquals(5, stream.read(prefix))
        assertEquals("test-", String(prefix, 0, 5, Charsets.UTF_8))
        assertFalse(consumed.get())
        browser.write(Buffer().writeUtf8("body"), 4)
        browser.close()
        assertEquals("body", stream.readBytes().decodeToString())
        assertTrue(consumed.get())
      }
    }
  }

  @Test(timeout = 5000) fun browserUploadFailureAfterAPrefixIsNotEndOfStream() {
    val resume = CountDownLatch(1)
    val failure = IOException("reset")
    val body = Body(-1) {
      it.writeByte(1).emit()
      resume.await()
      throw failure
    }
    open(body, streamUnknown = true) { false }.use {
      val stream = it.stream!!
      assertEquals(1, stream.read())
      resume.countDown()
      assertSame(failure, assertThrows(IOException::class.java) { stream.read() })
    }
    assertEquals(1, body.closes.get())
  }

  @Test fun absentEmptyAndUnknownBodiesHaveSeparateWireLengths() {
    open(null).use {
      assertNull(it.stream)
      assertEquals(-1L, it.length)
    }
    val empty = Body(0) {}
    open(empty).use {
      assertEquals(0L, it.length)
      assertEquals(-1, it.stream!!.read())
    }
    assertEquals(1, empty.writes.get())
    open(Body(-1) { it.close() }).use { assertEquals(0L, it.length) }
    val bytes = ByteArray(160_003) { it.toByte() }
    val once = Body(-1) { sink ->
      sink.write(bytes, 0, 4000).flush()
      sink.write(bytes, 4000, bytes.size - 4000)
    }
    open(once).use {
      assertEquals(bytes.size.toLong(), it.length)
      val stream = it.stream!!
      assertEquals(0, stream.read(ByteArray(0)))
      assertArrayEquals(bytes, stream.readBytes())
      assertEquals(-1, stream.read())
      stream.close()
    }
    assertEquals(1, once.writes.get())
    assertEquals(1, once.closes.get())
  }

  @Test fun fixedBytesStreamAcrossManyWindowsWithoutTruncation() {
    val bytes = ByteArray(2 * 1024 * 1024 + 19) { (it * 31).toByte() }
    open(bytes.toRequestBody()).use {
      assertEquals(bytes.size.toLong(), it.length)
      assertArrayEquals(bytes, it.stream!!.readBytes())
    }
  }

  @Test fun invalidSmallBodiesFailBeforeDispatch() {
    val unsupported = Body(8, duplex = true) { fail("duplex body consumed") }
    assertThrows(ProtocolException::class.java) { open(unsupported) }
    assertEquals(0, unsupported.writes.get())
    assertEquals(1, unsupported.closes.get())
    assertThrows(ProtocolException::class.java) { open(Body(-2) {}) }
    assertThrows(ProtocolException::class.java) { open(Body(0) { it.writeByte(1) }) }
    assertThrows(ProtocolException::class.java) { open(Body(1) { it.writeUtf8("too long") }) }
    assertThrows(EOFException::class.java) { open(Body(20) { it.writeUtf8("short") }) }
    val error = IOException("source failed")
    assertSame(error, assertThrows(IOException::class.java) { open(Body(-1) { throw error }) })
    val runtime = IllegalStateException("producer failed")
    assertSame(runtime, assertThrows(IOException::class.java) { open(Body(1) { throw runtime }) }.cause)
  }

  @Test(timeout = 5000) fun exactLengthReaderCannotMissFailureAfterTheFinalWrite() {
    val first = ByteArray(64 * 1024)
    val tailWritten = CountDownLatch(1)
    val release = CountDownLatch(1)
    val failure = IOException("after final flush")
    val cleanup = IOException("cleanup failed")
    val body = Body(first.size + 1L, closeError = cleanup) {
      it.write(first).writeByte(42).flush()
      tailWritten.countDown()
      release.await()
      throw failure
    }
    open(body).use {
      val input = it.stream!!
      val prefix = ByteArray(first.size)
      var received = 0
      while (received < prefix.size) {
        val count = input.read(prefix, received, prefix.size - received)
        assertTrue(count > 0)
        received += count
      }
      assertTrue(tailWritten.await(2, TimeUnit.SECONDS))
      val tail = FutureTask { input.read() }
      Thread(tail).apply { isDaemon = true }.start()
      try {
        assertThrows(TimeoutException::class.java) { tail.get(100, TimeUnit.MILLISECONDS) }
      } finally {
        release.countDown()
      }
      assertSame(failure, assertThrows(ExecutionException::class.java) { tail.get() }.cause)
      assertSame(cleanup, failure.suppressed.single())
    }
    assertEquals(1, body.closes.get())
  }

  @Test(timeout = 5000) fun cancellationInterruptsBlockedUnknownProducerAndClosesOnce() {
    val entered = CountDownLatch(1)
    val exited = CountDownLatch(1)
    val canceled = AtomicBoolean()
    val body = Body(-1) {
      entered.countDown()
      try { CountDownLatch(1).await() } finally { exited.countDown() }
    }
    val opening = FutureTask { open(body, canceled = canceled::get) }
    Thread(opening).apply { isDaemon = true }.start()
    assertTrue(entered.await(2, TimeUnit.SECONDS))
    canceled.set(true)
    val failure = assertThrows(ExecutionException::class.java) { opening.get(2, TimeUnit.SECONDS) }
    assertTrue(failure.cause is InterruptedIOException)
    assertTrue(exited.await(1, TimeUnit.SECONDS))
    assertEquals(1, body.closes.get())
    val never = Body(0) { fail("already canceled") }
    assertThrows(InterruptedIOException::class.java) { open(never, canceled = canceled::get) }
    assertEquals(0, never.writes.get())
    assertEquals(1, never.closes.get())
  }

  @Test(timeout = 5000) fun streamingLengthErrorsNeverDeliverTheAdvertisedCount() {
    val expected = 128 * 1024
    for (delta in listOf(-1, 1)) {
      var received = 0
      val body = Body(expected.toLong()) { it.write(ByteArray(expected + delta)) }
      open(body).use { upload ->
        val block = ByteArray(16 * 1024)
        val failure = assertThrows(IOException::class.java) {
          while (received < expected) {
            val n = upload.stream!!.read(block, 0, minOf(block.size, expected - received))
            assertTrue(n > 0)
            received += n
          }
        }
        assertTrue(if (delta < 0) failure is EOFException else failure is ProtocolException)
        assertTrue(received < expected)
      }
      assertEquals(1, body.closes.get())
    }
  }

  @Test(timeout = 5000) fun activeCancellationReleasesABlockedReaderAndItsProducer() {
    for (length in listOf(100_000L, -1L)) verifyCancellation(length)
  }

  private fun verifyCancellation(length: Long) {
    val entered = CountDownLatch(1)
    val stopped = CountDownLatch(1)
    val canceled = AtomicBoolean()
    val body = Body(length) {
      entered.countDown()
      try { CountDownLatch(1).await() } finally { stopped.countDown() }
    }
    open(body, streamUnknown = true, canceled = canceled::get).use {
      assertTrue(entered.await(2, TimeUnit.SECONDS))
      val reader = FutureTask { it.stream!!.read() }
      Thread(reader).apply { isDaemon = true }.start()
      canceled.set(true)
      val error = assertThrows(ExecutionException::class.java) { reader.get(2, TimeUnit.SECONDS) }
      assertTrue(error.cause is InterruptedIOException)
      assertTrue(stopped.await(1, TimeUnit.SECONDS))
    }
    assertEquals(1, body.closes.get())
  }

  @Test(timeout = 5000) fun closingAnUnreadPipeStopsTheProducerWithoutDrainingTheBody() {
    for (length in listOf(64L * 1024 + 1, -1L)) verifyEarlyClose(length)
  }

  private fun verifyEarlyClose(length: Long) {
    val full = CountDownLatch(1)
    val exited = CountDownLatch(1)
    val completed = AtomicBoolean()
    val body = Body(length) { sink ->
      val block = ByteArray(64 * 1024)
      try {
        sink.write(block).flush()
        full.countDown()
        sink.writeByte(1).emit()
        completed.set(true)
      } finally { exited.countDown() }
    }
    open(body, streamUnknown = true) { false }.use { upload ->
      assertEquals(if (length < 0) com.yuetan.net.Transport.Request.UNKNOWN_LENGTH else length, upload.length)
      assertTrue(full.await(2, TimeUnit.SECONDS))
      assertFalse(exited.await(100, TimeUnit.MILLISECONDS))
      upload.stream!!.close()
      assertThrows(IOException::class.java) { upload.stream.read() }
    }
    assertTrue(exited.await(1, TimeUnit.SECONDS))
    assertFalse(completed.get())
    assertEquals(1, body.closes.get())
  }

  @Test(timeout = 10000) fun unknownLengthBudgetIsSharedAndReturnedAfterClose() {
    val block = ByteArray(64 * 1024)
    val blocks = YuetanUpload.MAX_UNKNOWN_BYTES / block.size
    val held = Body(-1) { sink -> repeat(blocks - 1) { sink.write(block) } }
    open(held).use {
      assertEquals((blocks - 1L) * block.size, it.length)
      assertThrows(IOException::class.java) { open(Body(-1) { sink -> sink.write(block).writeByte(1) }) }
      // The failed producer must return even the blocks it had already staged.
      open(Body(-1) { sink -> sink.write(block) }).use { last ->
        assertEquals(block.size.toLong(), last.length)
        open(Body(-1) { it.writeByte(7) }, streamUnknown = true) { false }.use { live ->
          assertEquals(7, live.stream!!.read())
        }
        assertThrows(IOException::class.java) { open(Body(-1) { it.writeByte(1) }) }
      }
    }
    open(Body(-1) { it.writeByte(255).write(block) }).use { assertEquals(255, it.stream!!.read()) }
  }

  @Test(timeout = 5000) fun uploadsStayWithTheirAdmittedEngineUntilWriteToReturns() {
    val first = GatewayAdmission()
    val second = GatewayAdmission()
    val plan = GatewayPlan(RouteConnections.NoAppOverride(), ProxyTarget("upload.example", 443), null)
    val started = CountDownLatch(8)
    val finish = CountDownLatch(1)
    val bodies = mutableListOf<YuetanUpload>()
    val permits = mutableListOf<Closeable>()
    try {
      repeat(8) {
        val permit = first.enter()
        permits += permit
        val body = Body(100_000) {
          started.countDown()
          while (finish.count != 0L) {
            try { finish.await() } catch (_: InterruptedException) { /* still closing the upstream */ }
          }
        }
        bodies += plan.openUpload(body, permit) { false }
      }
      assertTrue(started.await(1, TimeUnit.SECONDS))
      bodies.first().close()
      permits.first().close()
      assertThrows(java.net.SocketTimeoutException::class.java) { first.enter(100).close() }
      second.enter().use { permit ->
        plan.openUpload("ok".toRequestBody(), permit) { false }.use {
          assertEquals("ok", it.stream!!.readBytes().decodeToString())
        }
      }
      finish.countDown()
      first.enter().close()
    } finally {
      finish.countDown()
      bodies.forEach { it.close() }
      permits.forEach { it.close() }
      first.close()
      second.close()
    }
  }
}
