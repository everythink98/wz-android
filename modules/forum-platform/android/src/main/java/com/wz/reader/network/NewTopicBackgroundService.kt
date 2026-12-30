package com.wz.reader

import android.app.job.JobInfo
import android.app.job.JobParameters
import android.app.job.JobScheduler
import android.app.job.JobService
import android.content.ComponentName
import android.os.Build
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
  private val until: Long,
  private val completion: Promise,
  private val schedule: (JobInfo) -> Int,
  private val cancelJob: (Int) -> Unit,
) {
  private val token = SystemClock.elapsedRealtimeNanos()
  private var task: Promise? = null

  fun begin(): Boolean {
    if (NewTopicBackgroundService.active !== this) return false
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
    if (visit != token.toString() || task != null || NewTopicBackgroundService.active !== this) {
      promise.resolve(null)
      return
    }
    task = promise
    if (SystemClock.elapsedRealtime() >= until) finish()
  }

  private val expiry = Runnable { finish() }
  private val handler = Handler(Looper.getMainLooper())

  fun owns(params: JobParameters) = params.extras.getLong("visit") == token

  fun start(service: ComponentName) {
    NewTopicBackgroundService.active?.finish()
    NewTopicBackgroundService.active = this
    fun submit(expedited: Boolean): Int {
      if (NewTopicBackgroundService.active !== this || SystemClock.elapsedRealtime() >= until) {
        return JobScheduler.RESULT_FAILURE
      }
      val request = JobInfo.Builder(JOB_ID, service)
        .setExtras(PersistableBundle().apply { putLong("visit", token) })
        .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
      if (expedited && Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) request.setExpedited(true)
      return schedule(request.build())
    }
    // Quota refusal leaves no job pending. Fall back only at admission, using
    // the original visit and elapsed-time deadline, never after onStopJob.
    val scheduled = try {
      val expedited = Build.VERSION.SDK_INT >= Build.VERSION_CODES.S
      val result = submit(expedited)
      if (expedited && result == JobScheduler.RESULT_FAILURE) submit(false) == JobScheduler.RESULT_SUCCESS
      else result == JobScheduler.RESULT_SUCCESS
    } catch (_: RuntimeException) {
      false
    }
    if (NewTopicBackgroundService.active !== this) return
    val remaining = until - SystemClock.elapsedRealtime()
    if (!scheduled) finish(cancel = false)
    else if (remaining <= 0 || !handler.postDelayed(expiry, remaining)) finish()
  }

  fun finish(cancel: Boolean = true) {
    if (NewTopicBackgroundService.active !== this) return
    NewTopicBackgroundService.active = null
    handler.removeCallbacks(expiry)
    if (cancel) try {
      cancelJob(JOB_ID)
    } catch (_: RuntimeException) {
      // The visit is already invalid. A late callback cannot claim it, and
      // both JS promises must still be released if the scheduler is unavailable.
    }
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
      else NewTopicWindow(this, until, promise, scheduler::schedule, scheduler::cancel)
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
