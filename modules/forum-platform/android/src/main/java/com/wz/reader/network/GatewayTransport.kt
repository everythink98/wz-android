package com.wz.reader

import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import okhttp3.Call
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody
import okio.Buffer
import okio.ForwardingSource
import okio.buffer

private const val GATEWAY_CANCEL_POLL_MS = 100L

internal class ReleasingResponseBody(
  private val delegate: ResponseBody,
  private val observeBytes: ((Buffer, Long) -> Unit)? = null,
  private val release: () -> Unit
) : ResponseBody() {
  private enum class ReleaseClaim { AVAILABLE, CONSUMED }
  private val releaseClaim = AtomicReference(ReleaseClaim.AVAILABLE)
  private fun releaseOnce() {
    if (releaseClaim.compareAndSet(ReleaseClaim.AVAILABLE, ReleaseClaim.CONSUMED)) release()
  }

  private val trackedSource = object : ForwardingSource(delegate.source()) {
    override fun read(sink: Buffer, byteCount: Long): Long = try {
      super.read(sink, byteCount).also { read ->
        if (read == -1L) releaseOnce()
        else if (read > 0) observeBytes?.invoke(sink, read)
      }
    } catch (error: Throwable) {
      releaseOnce()
      throw error
    }

    override fun close() {
      try {
        super.close()
      } finally {
        releaseOnce()
      }
    }
  }.buffer()

  override fun contentType() = delegate.contentType()
  override fun contentLength() = delegate.contentLength()
  override fun source() = trackedSource
}

internal interface GatewayTransport {
  val generation: Long
  fun execute(request: Request, outerCall: Call): Response?
  fun activeCallsCount(): Int
  fun retire(cancelActive: Boolean = true)
}

internal class GatewayOperation(val execute: () -> Response, val cancel: () -> Unit)

internal class TrackedGatewayTransport(
  override val generation: Long,
  private val prepare: (Request, Call) -> GatewayOperation,
  private val lifecycleExecutor: ScheduledExecutorService,
  private val closeTransport: () -> Unit
) : GatewayTransport {
  private val lock = Any()
  private val activeCalls = mutableMapOf<GatewayOperation, Call>()
  private enum class Lifetime { ACCEPTING, RETIRING, SHUTDOWN_PENDING, SHUTDOWN_STARTED }
  private var lifetime = Lifetime.ACCEPTING
  private val retired: Boolean get() = lifetime != Lifetime.ACCEPTING
  private var cancellationWatch: ScheduledFuture<*>? = null

  private fun cancelAbandonedCalls() {
    val canceled = synchronized(lock) { activeCalls.filterValues { it.isCanceled() }.keys.toList() }
    canceled.forEach { it.cancel() }
  }

  override fun execute(request: Request, outerCall: Call): Response? {
    if (outerCall.isCanceled()) return null
    val call = prepare(request, outerCall)
    val registered = try {
      synchronized(lock) {
        if (retired) false else {
          if (cancellationWatch == null) {
            cancellationWatch = lifecycleExecutor.scheduleWithFixedDelay(
              ::cancelAbandonedCalls, GATEWAY_CANCEL_POLL_MS, GATEWAY_CANCEL_POLL_MS, TimeUnit.MILLISECONDS
            )
          }
          activeCalls[call] = outerCall
          true
        }
      }
    } catch (error: RejectedExecutionException) {
      call.cancel()
      throw error
    }
    if (!registered) {
      call.cancel()
      return null
    }
    return try {
      val response = call.execute()
      val body = response.body
      if (body == null) {
        finish(call)
        response
      } else {
        response.newBuilder()
          .body(ReleasingResponseBody(body) { finish(call) })
          .build()
      }
    } catch (error: Throwable) {
      call.cancel()
      finish(call)
      throw error
    }
  }

  override fun activeCallsCount(): Int = synchronized(lock) { activeCalls.size }

  override fun retire(cancelActive: Boolean) {
    val calls = synchronized(lock) {
      if (!retired) lifetime = Lifetime.RETIRING
      if (cancelActive) activeCalls.keys.toList() else emptyList()
    }
    calls.forEach { call -> call.cancel() }
    shutdownIfIdle()
  }

  private fun finish(call: GatewayOperation) {
    synchronized(lock) {
      activeCalls.remove(call)
      if (activeCalls.isEmpty()) {
        cancellationWatch?.cancel(false)
        cancellationWatch = null
      }
    }
    shutdownIfIdle()
  }

  private fun shutdownIfIdle() {
    synchronized(lock) {
      if (lifetime != Lifetime.RETIRING || activeCalls.isNotEmpty()) return
      lifetime = Lifetime.SHUTDOWN_PENDING
    }
    val shutdown = Runnable {
      synchronized(lock) {
        if (lifetime != Lifetime.SHUTDOWN_PENDING) return@Runnable
        lifetime = Lifetime.SHUTDOWN_STARTED
      }
      closeTransport()
    }
    try {
      lifecycleExecutor.execute(shutdown)
    } catch (error: RejectedExecutionException) {
      if (synchronized(lock) { lifetime == Lifetime.SHUTDOWN_STARTED }) throw error
      // Never shut down the engine inline from a response or cancellation callback.
      Thread(shutdown, "WzTransportShutdown").apply { isDaemon = true; start() }
    }
  }
}

internal fun expoImageClient(client: OkHttpClient): OkHttpClient =
  client.newBuilder()
    .callTimeout(0, TimeUnit.MILLISECONDS)
    .connectTimeout(15, TimeUnit.SECONDS)
    .readTimeout(30, TimeUnit.SECONDS)
    .build()
