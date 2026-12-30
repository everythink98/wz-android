package com.wz.reader

import android.app.job.JobInfo
import android.app.job.JobParameters
import android.app.job.JobScheduler
import android.content.ComponentName
import android.os.Looper
import android.os.SystemClock
import com.facebook.react.bridge.BridgeReactContext
import com.facebook.react.internal.featureflags.ReactNativeFeatureFlagsForTests
import java.time.Duration
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements
import org.robolectric.annotation.LooperMode
import org.robolectric.shadow.api.Shadow
import org.robolectric.shadows.ShadowSystemClock

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], manifest = Config.NONE)
@LooperMode(LooperMode.Mode.PAUSED)
class NewTopicBackgroundServiceTest {
  private lateinit var owner: NewTopicBackgroundModule
  private val jobs = mutableListOf<JobInfo>()
  private val cancellations = mutableListOf<Int>()
  private val completed = mutableListOf<String>()

  @Before fun setUp() {
    ReactNativeFeatureFlagsForTests.setUp()
    owner = NewTopicBackgroundModule(BridgeReactContext(RuntimeEnvironment.getApplication()))
  }

  @After fun tearDown() {
    NewTopicBackgroundService.active?.finish()
  }

  private fun completion(name: String) = observePromise { method, _ ->
    assertEquals("resolve", method)
    completed.add(name)
  }

  private fun start(
    cancel: (Int) -> Unit = {},
    schedule: (JobInfo) -> Int = { JobScheduler.RESULT_SUCCESS }
  ): NewTopicWindow {
    val window = NewTopicWindow(
      owner, SystemClock.elapsedRealtime() + 300_000L, completion("hold"),
      { jobs.add(it); schedule(it) },
      { cancellations.add(it); cancel(it) }
    )
    window.start(ComponentName(owner.react, NewTopicBackgroundService::class.java))
    return window
  }

  @Test fun expeditedWindowRequiresConnectivityAndReleaseEndsTheJoinedTaskOnlyOnce() {
    val window = start()
    val job = jobs.single()
    assertTrue(job.isExpedited)
    assertNotNull(job.requiredNetwork)
    assertFalse(job.isPersisted)
    window.join(job.extras.getLong("visit").toString(), completion("task"))
    assertTrue(completed.isEmpty())
    owner.release()
    shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMinutes(6))
    assertEquals(listOf(job.id), cancellations)
    assertEquals(listOf("hold", "task"), completed)
    assertNull(NewTopicBackgroundService.active)
  }

  @Test fun quotaFallbackUsesTheSameVisitAndOnlyTheRemainingBudget() {
    start { job ->
      if (job.isExpedited) {
        ShadowSystemClock.advanceBy(Duration.ofSeconds(25))
        JobScheduler.RESULT_FAILURE
      } else JobScheduler.RESULT_SUCCESS
    }
    assertEquals(listOf(true, false), jobs.map { it.isExpedited })
    assertTrue(jobs.all { it.requiredNetwork != null })
    assertEquals(jobs.first().id, jobs.last().id)
    assertEquals(jobs.first().extras.getLong("visit"), jobs.last().extras.getLong("visit"))
    val main = shadowOf(Looper.getMainLooper())
    main.idleFor(Duration.ofMillis(274_999))
    assertTrue(completed.isEmpty())
    main.idleFor(Duration.ofMillis(1))
    assertEquals(listOf("hold"), completed)
    assertEquals(listOf(jobs.last().id), cancellations)
  }

  @Test @Config(sdk = [29]) fun olderAndroidSchedulesASingleConnectedJob() {
    val window = start()
    assertNotNull(jobs.single().requiredNetwork)
    window.finish(cancel = false)
    assertEquals(listOf("hold"), completed)
    assertTrue(cancellations.isEmpty())
  }

  @Test fun quotaRefusalAfterExpiryCannotStartASecondJob() {
    start {
      ShadowSystemClock.advanceBy(Duration.ofMinutes(5))
      JobScheduler.RESULT_FAILURE
    }
    assertEquals(1, jobs.size)
    assertNull(NewTopicBackgroundService.active)
    assertEquals(listOf("hold"), completed)
    assertTrue(cancellations.isEmpty())
  }

  @Test fun rejectedFallbackAndSchedulerExceptionsFinishWithoutRetryingLater() {
    start { JobScheduler.RESULT_FAILURE }
    assertNull(NewTopicBackgroundService.active)
    assertEquals(listOf(true, false), jobs.map { it.isExpedited })
    start { throw SecurityException("scheduler unavailable") }
    shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMinutes(6))
    assertEquals(3, jobs.size)
    assertEquals(listOf("hold", "hold"), completed)
    assertTrue(cancellations.isEmpty())
    assertNull(NewTopicBackgroundService.active)
  }

  @Implements(JobParameters::class)
  class ScheduledJob {
    lateinit var job: JobInfo
    @Implementation fun getExtras() = job.extras
  }

  private fun JobInfo.parameters() = Shadow.newInstanceOf(JobParameters::class.java).also {
    Shadow.extract<ScheduledJob>(it).job = this
  }

  @Test @Config(shadows = [ScheduledJob::class])
  fun systemStopDoesNotResubmitOrCancelTheJob() {
    val service = NewTopicBackgroundService()
    start()
    val previous = jobs.single().parameters()
    ShadowSystemClock.advanceBy(Duration.ofMillis(1))
    val window = start()
    val current = jobs.last().parameters()
    window.join(current.extras.getLong("visit").toString(), completion("task"))
    assertFalse(service.onStopJob(previous))
    assertSame(window, NewTopicBackgroundService.active)
    assertEquals(listOf("hold"), completed)

    assertFalse(service.onStopJob(current))
    assertNull(NewTopicBackgroundService.active)
    assertEquals(listOf("hold", "hold", "task"), completed)
    assertFalse(service.onStopJob(current))
    shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMinutes(6))
    assertFalse(window.begin())
    assertEquals(2, jobs.size)
    assertEquals(listOf(jobs.first().id), cancellations)
    assertEquals(listOf("hold", "hold", "task"), completed)
  }

  @Test fun lateJoinAfterSleepReleasesBothPromisesEvenIfCancelFails() {
    val window = start(cancel = { throw IllegalStateException("scheduler unavailable") })
    val job = jobs.single()
    ShadowSystemClock.simulateDeepSleep(Duration.ofMinutes(6))
    window.join(job.extras.getLong("visit").toString(), completion("task"))
    assertNull(NewTopicBackgroundService.active)
    assertEquals(listOf(job.id), cancellations)
    assertEquals(listOf("hold", "task"), completed)
  }
}
