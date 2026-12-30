package com.wz.reader

import com.yuetan.net.Transport
import java.io.Closeable
import java.net.SocketTimeoutException
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.Executor
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

/** Leave capacity for interactive work even during sustained media and page loads. */
internal class GatewayAdmission : Closeable {
  enum class Priority { FOREGROUND, BACKGROUND }

  private companion object {
    const val MAX_ACTIVE = Transport.MAX_CONCURRENT_CALLS
    const val FOREGROUND_RESERVE = 2
  }

  private val lock = ReentrantLock(true)
  private val waiting = ArrayDeque<Permit>()
  private var active = 0
  private var background = 0

  // A permit can schedule at most one upload. The queue covers the handover
  // while the last worker is returning from a completed request.
  private val writers = ThreadPoolExecutor(MAX_ACTIVE, MAX_ACTIVE, 15, TimeUnit.SECONDS,
    ArrayBlockingQueue(MAX_ACTIVE), { task -> Thread(task, "Yuetan upload").apply { isDaemon = true } }
  ).apply { allowCoreThreadTimeOut(true) }

  override fun close() = writers.shutdown()

  inner class Permit(val priority: Priority) : Closeable, Executor {
    val ready = lock.newCondition()
    private var closed = false
    private var producing = false

    // FutureTask.cancel(true) can finish before a blocking writeTo actually exits.
    // Both the transport and the writer must finish before admitting another call.
    override fun execute(command: Runnable) {
      lock.withLock {
        check(!closed && !producing)
        producing = true
      }
      try {
        writers.execute {
          try { command.run() } finally { writerFinished() }
        }
      } catch (failure: Throwable) {
        writerFinished()
        throw failure
      }
    }

    private fun writerFinished() = lock.withLock {
      producing = false
      if (closed) release()
    }

    override fun close() {
      lock.withLock {
        if (closed) return
        closed = true
        if (!producing) release()
      }
    }

    private fun release() {
      active--
      if (priority == Priority.BACKGROUND) background--
      next()?.ready?.signal()
    }
  }

  // Skip earlier background waiters only when the remaining places are reserved.
  private fun next(): Permit? = when {
    active >= MAX_ACTIVE -> null
    background < MAX_ACTIVE - FOREGROUND_RESERVE -> waiting.firstOrNull()
    else -> waiting.firstOrNull { it.priority == Priority.FOREGROUND }
  }

  /** [stopped] runs under the queue lock and must only inspect cancellation state. */
  fun acquire(priority: Priority, deadlineNanos: Long, stopped: () -> Boolean): Permit {
    val permit = Permit(priority)
    if (!lock.tryLock(deadlineNanos - System.nanoTime(), TimeUnit.NANOSECONDS)) {
      throw SocketTimeoutException("请求已超时")
    }
    try {
      waiting.addLast(permit)
      while (true) {
        if (stopped()) throw GatewayCanceled()
        val left = deadlineNanos - System.nanoTime()
        if (left <= 0) throw SocketTimeoutException("请求已超时")
        if (next() === permit) {
          active++
          if (priority == Priority.BACKGROUND) background++
          return permit
        }
        // Recheck cancellation without losing the original position in the queue.
        permit.ready.awaitNanos(minOf(left, TimeUnit.MILLISECONDS.toNanos(75)))
      }
    } finally {
      waiting.remove(permit)
      next()?.ready?.signal()
      lock.unlock()
    }
  }
}
