package com.wz.reader

import android.app.job.JobInfo
import android.app.job.JobParameters
import android.app.job.JobScheduler
import android.app.job.JobService
import android.content.ComponentName
import android.os.Handler
import android.os.Looper
import android.os.PersistableBundle
import android.os.SystemClock
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.jstasks.HeadlessJsTaskConfig
import com.facebook.react.jstasks.HeadlessJsTaskContext
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod

// Only an already running feed can own this work. Never restart a subscription,
// persist credentials, or reschedule after the system stops the job.
class NewTopicBackgroundService : JobService() {
  override fun onStartJob(params: JobParameters): Boolean =
    active?.takeIf { it.owns(params) }?.begin() == true

  override fun onStopJob(params: JobParameters): Boolean {
    active?.takeIf { it.owns(params) }?.finish(cancel = false)
    return false
  }

  companion object {
    // Job callbacks, start, cancellation and expiry all run on the main looper.
    internal var active: NewTopicWindow? = null
  }
}

internal class NewTopicWindow(
  val owner: NewTopicBackgroundModule,
  private val scheduler: JobScheduler,
  private val until: Long,
  private val completion: Promise,
) {
  private val token = SystemClock.elapsedRealtimeNanos()
  private var task: Promise? = null

  fun begin(): Boolean {
    val remaining = until - SystemClock.elapsedRealtime()
    if (remaining <= 0 || !owner.react.hasActiveReactInstance()) {
      finish(cancel = false)
      return false
    }
    // Keep React Native's fetch completion and polling timers running only for this job.
    HeadlessJsTaskContext.getInstance(owner.react).startTask(
      HeadlessJsTaskConfig("NewTopicSubscription",
        Arguments.createMap().apply { putString("visit", token.toString()) }, remaining, true)
    )
    return true
  }

  fun join(visit: String, promise: Promise) {
    if (visit == token.toString() && task == null) task = promise
    else promise.resolve(null)
  }

  private val expiry = Runnable { finish() }
  private val handler = Handler(Looper.getMainLooper())

  fun owns(params: JobParameters) = params.extras.getLong("visit") == token

  fun start(service: ComponentName) {
    NewTopicBackgroundService.active?.finish()
    NewTopicBackgroundService.active = this
    val request = JobInfo.Builder(JOB_ID, service)
      .setExtras(PersistableBundle().apply { putLong("visit", token) })
      .setOverrideDeadline(0L)
      .build()
    val scheduled = try {
      scheduler.schedule(request) == JobScheduler.RESULT_SUCCESS
    } catch (_: IllegalStateException) {
      false
    } catch (_: SecurityException) {
      false
    }
    if (scheduled) handler.postDelayed(expiry, (until - SystemClock.elapsedRealtime()).coerceAtLeast(0L))
    else finish(cancel = false)
  }

  fun finish(cancel: Boolean = true) {
    if (NewTopicBackgroundService.active !== this) return
    NewTopicBackgroundService.active = null
    handler.removeCallbacks(expiry)
    if (cancel) scheduler.cancel(JOB_ID)
    completion.resolve(null)
    task?.resolve(null)
  }

  private companion object {
    const val JOB_ID = 0x575A4E54
  }
}

class NewTopicBackgroundModule(internal val react: ReactApplicationContext) :
  ReactContextBaseJavaModule(react) {
  private val main = Handler(Looper.getMainLooper())
  override fun getName() = "NewTopicBackgroundModule"

  @ReactMethod
  fun hold(durationMs: Double, promise: Promise) {
    val until = SystemClock.elapsedRealtime() + durationMs.toLong().coerceIn(0L, 300_000L)
    main.post {
      val scheduler = react.getSystemService(JobScheduler::class.java)
      if (scheduler == null) promise.resolve(null)
      else NewTopicWindow(this, scheduler, until, promise)
        .start(ComponentName(react, NewTopicBackgroundService::class.java))
    }
  }

  @ReactMethod
  fun release() {
    main.post { NewTopicBackgroundService.active?.takeIf { it.owner === this }?.finish() }
  }

  @ReactMethod
  fun join(visit: String, promise: Promise) {
    main.post { NewTopicBackgroundService.active?.join(visit, promise) ?: promise.resolve(null) }
  }

  override fun invalidate() {
    release()
    super.invalidate()
  }
}
