package com.wz.reader

import com.wz.reader.GatewayAdmission.Priority.BACKGROUND
import com.wz.reader.GatewayAdmission.Priority.FOREGROUND
import java.io.Closeable
import java.io.InterruptedIOException
import java.net.SocketTimeoutException
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import org.junit.Assert.*
import org.junit.Test

class GatewayAdmissionTest {
  private val admission = GatewayAdmission()

  private fun take(priority: GatewayAdmission.Priority, ms: Long = 2000, stopped: () -> Boolean = { false }) =
    admission.acquire(priority, System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(ms), stopped)

  @Test fun backgroundLoadLeavesTwoPlacesForForeground() {
    val held = (1..8).mapNotNull {
      try { take(BACKGROUND, 50) } catch (_: SocketTimeoutException) { null }
    }
    try {
      take(FOREGROUND, 200).use {
        take(FOREGROUND, 200).use {
          assertEquals(6, held.size)
          assertThrows(SocketTimeoutException::class.java) { take(FOREGROUND, 50).close() }
        }
      }
    } finally {
      held.forEach(Closeable::close)
    }
  }

  @Test fun foregroundCanFillAllSlotsAndDoubleCloseReturnsOnlyOne() {
    val held = List(8) { take(FOREGROUND) }
    try {
      held.first().close()
      held.first().close()
      take(BACKGROUND).use {
        assertThrows(SocketTimeoutException::class.java) { take(FOREGROUND, 50).close() }
      }
    } finally {
      held.forEach(Closeable::close)
    }
  }

  @Test fun skipOnlyTheBlockedClassAndKeepArrivalOrderWhenBothAreEligible() {
    val held = List(6) { take(BACKGROUND) }
    val workers = Executors.newFixedThreadPool(2)
    try {
      fun queue(priority: GatewayAdmission.Priority) = CountDownLatch(1).let { entered ->
        val result = workers.submit<Closeable> { take(priority) { entered.countDown(); false } }
        assertTrue(entered.await(1, TimeUnit.SECONDS))
        result
      }
      val older = queue(BACKGROUND)
      take(FOREGROUND).use {
        take(FOREGROUND).use {
          val newer = queue(FOREGROUND)
          assertFalse(older.isDone)
          held.first().close()
          older.get(1, TimeUnit.SECONDS).use { assertFalse(newer.isDone) }
          newer.get(1, TimeUnit.SECONDS).close()
        }
      }
    } finally {
      workers.shutdownNow()
      held.forEach(Closeable::close)
    }
  }

  @Test fun canceledAndExpiredWaitersDoNotBlockSuccessors() {
    val held = List(8) { take(FOREGROUND) }
    val worker = Executors.newSingleThreadExecutor()
    try {
      val entered = CountDownLatch(1)
      val canceled = AtomicBoolean()
      val waiting = worker.submit<Throwable?> {
        runCatching { take(FOREGROUND) { entered.countDown(); canceled.get() }.close() }.exceptionOrNull()
      }
      assertTrue(entered.await(1, TimeUnit.SECONDS))
      canceled.set(true)
      val cancellation = waiting.get(1, TimeUnit.SECONDS)
      assertTrue(cancellation is InterruptedIOException && cancellation !is SocketTimeoutException)
      assertThrows(SocketTimeoutException::class.java) { take(BACKGROUND, 50).close() }
      held.first().close()
      take(BACKGROUND).close()
    } finally {
      worker.shutdownNow()
      held.forEach(Closeable::close)
    }
  }

  @Test fun interruptionRemovesTheWaiterBeforeTheNextRelease() {
    val held = List(8) { take(FOREGROUND) }
    val worker = Executors.newSingleThreadExecutor()
    try {
      val entered = CompletableFuture<Thread>()
      val waiting = worker.submit<Throwable?> {
        runCatching { take(BACKGROUND) { entered.complete(Thread.currentThread()); false }.close() }.exceptionOrNull()
      }
      entered.get(1, TimeUnit.SECONDS).interrupt()
      assertEquals(InterruptedException::class.java, waiting.get(1, TimeUnit.SECONDS)?.javaClass)
      held.first().close()
      take(FOREGROUND).close()
    } finally {
      worker.shutdownNow()
      held.forEach(Closeable::close)
    }
  }
}
