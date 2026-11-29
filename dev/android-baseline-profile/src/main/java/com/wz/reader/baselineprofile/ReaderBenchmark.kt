package com.wz.reader.baselineprofile

import android.os.Bundle
import android.os.SystemClock
import android.util.Base64
import androidx.benchmark.macro.BaselineProfileMode
import androidx.benchmark.macro.CompilationMode
import androidx.benchmark.macro.FrameTimingMetric
import androidx.benchmark.macro.MacrobenchmarkScope
import androidx.benchmark.macro.StartupMode
import androidx.benchmark.macro.StartupTimingMetric
import androidx.benchmark.macro.junit4.MacrobenchmarkRule
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.uiautomator.UiDevice
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class ReaderBenchmark {
    @get:Rule val benchmark = MacrobenchmarkRule()

    private val args = InstrumentationRegistry.getArguments()
    private val iterations by lazy {
        requireNotNull(args.getString("wzIterations")?.toIntOrNull()).also {
            require(it in 1..30) { "wzIterations must be between 1 and 30" }
        }
    }
    private val expectedFilter by lazy {
        when (args.getString("wzCompilation")) {
            "none" -> "verify"
            "profile" -> "speed-profile"
            else -> error("wzCompilation must be none or profile")
        }
    }
    private val compilation by lazy {
        when (expectedFilter) {
            "verify" -> CompilationMode.None()
            else -> CompilationMode.Partial(BaselineProfileMode.Require, warmupIterations = 0)
        }
    }

    @Test fun startup() = measureStartup("feed-terminal")

    @Test fun startupLayout() = measureStartup("page-ready")

    private fun measureStartup(readyPhase: String) = benchmark.measureRepeated(
        packageName = READER_PACKAGE,
        metrics = listOf(StartupTimingMetric()),
        compilationMode = compilation,
        iterations = iterations,
        startupMode = StartupMode.COLD,
        setupBlock = {
            checkCompilation()
            pressHome()
        },
        measureBlock = {
            startActivityAndWait()
            val pid = readerPid()
            var blocked = device.hasVerificationOverlay()
            val ready = !blocked && device.waitForFeedTab()
            val deadline = SystemClock.elapsedRealtime() + 35_000
            var phases: String
            do {
                phases = device.executeShellCommand(
                    "logcat -d --pid=$pid -s WzStartup:I WzStartupSummary:I '*:S'"
                )
                blocked = blocked || device.hasVerificationOverlay()
                if (blocked || !ready || phases.contains("\"$readyPhase\"")) break
                Thread.sleep(500)
            } while (SystemClock.elapsedRealtime() < deadline)
            val validity = when {
                blocked -> "verification-blocked"
                !ready -> "missing-feed"
                else -> "valid"
            }
            InstrumentationRegistry.getInstrumentation().sendStatus(2, Bundle().apply {
                putString("wzStartupEvidence", "$pid $validity ${Base64.encodeToString(phases.toByteArray(), Base64.NO_WRAP)}")
            })
            if (blocked) throw VerificationOverlayBlocked()
        }
    )

    @Test fun searchCold() = measureFrames(
        setup = { prepareFreshJourney() },
        measure = { device.openSearch() }
    )

    @Test fun searchWarm() {
        var warmedPid: String? = null
        measureFrames(
            setup = {
                if (warmedPid == null) {
                    prepareFreshJourney { searchRoundTrip() }
                    warmedPid = readerPid()
                }
                check(readerPid() == warmedPid) { "Reader restarted during the warm Search batch" }
            },
            measure = {
                measureSearchTurn("feed-to-search", device::openSearch)
                measureSearchTurn("search-to-feed", device::returnToFeed)
            },
            settleMs = 0,
        )
    }

    @Test fun historyCold() = measureFrames(
        setup = {
            prepareFreshJourney { openMore() }
            device.executeShellCommand("dumpsys gfxinfo $READER_PACKAGE reset")
        },
        measure = {
            val pid = readerPid()
            var marker = 0L
            device.openHistory { marker = SystemClock.elapsedRealtimeNanos() }
            Thread.sleep(3_000)
            sendFrameStats("wzHistoryAction", "$pid $marker")
        },
        settleMs = 0,
    )

    @Test fun historyScroll() = measureFrames(
        setup = {
            prepareFreshJourney {
                openMore()
                openHistory()
                waitForIdle()
            }
        },
        measure = { device.scrollHistory() }
    )

    @Test fun feedScroll() = measureFrames(
        setup = { prepareFreshJourney { waitForFeedContent() } },
        measure = { device.scrollFeed() }
    )

    @Test fun longTopicScroll() = measureFrames(
        setup = {
            prepareFreshJourney { waitForFeedContent() }
            openHeavyTopic()
        },
        measure = { device.scrollLongTopic() }
    )

    @Test fun heavyTopicBack() {
        var warmedPid: String? = null
        measureFrames(
            setup = {
                if (warmedPid == null) {
                    prepareFreshJourney { waitForFeedContent() }
                    warmedPid = readerPid()
                }
                prepareHeavyTopicReturn()
                check(readerPid() == warmedPid) { "Reader restarted during the heavy-topic return batch" }
            },
            measure = {
                val pid = readerPid()
                var marker = 0L
                device.returnFromHeavyTopic { marker = SystemClock.elapsedRealtimeNanos() }
                SystemClock.sleep(1_150)
                check(readerPid() == pid) { "Reader restarted while returning from the topic" }
                InstrumentationRegistry.getInstrumentation().sendStatus(2, Bundle().apply {
                    putString("wzReturnAction", "$pid $marker")
                })
            },
            settleMs = 0,
        )
    }

    private fun MacrobenchmarkScope.measureSearchTurn(direction: String, navigate: (() -> Unit) -> Unit) {
        val pid = readerPid()
        device.executeShellCommand("dumpsys gfxinfo $READER_PACKAGE reset")
        var marker = 0L
        navigate { marker = SystemClock.elapsedRealtimeNanos() }
        Thread.sleep(SEARCH_SETTLE_MS)
        sendFrameStats("wzSearchAction", "$direction $pid $marker")
    }

    private fun MacrobenchmarkScope.sendFrameStats(key: String, action: String) {
        device.checkNoVerificationOverlay()
        val frames = device.executeShellCommand("dumpsys gfxinfo $READER_PACKAGE framestats")
        val encoded = Base64.encodeToString(frames.toByteArray(), Base64.NO_WRAP)
        InstrumentationRegistry.getInstrumentation().sendStatus(2, Bundle().apply {
            putString(key, "$action $encoded")
        })
    }

    private fun measureFrames(
        setup: MacrobenchmarkScope.() -> Unit,
        measure: MacrobenchmarkScope.() -> Unit,
        settleMs: Long = 3_000,
    ) = benchmark.measureRepeated(
        packageName = READER_PACKAGE,
        metrics = listOf(FrameTimingMetric()),
        compilationMode = compilation,
        iterations = iterations,
        setupBlock = {
            checkCompilation()
            setup()
        },
        measureBlock = {
            measure()
            Thread.sleep(settleMs)
            device.checkNoVerificationOverlay()
        }
    )

    private fun MacrobenchmarkScope.restartReader() {
        killProcess()
        pressHome()
        launchReader()
    }

    private fun MacrobenchmarkScope.prepareFreshJourney(navigate: UiDevice.() -> Unit = {}) {
        try {
            restartReader()
            device.navigate()
        } catch (blocked: VerificationOverlayBlocked) {
            InstrumentationRegistry.getInstrumentation().sendStatus(2, Bundle().apply {
                putString("wzRejectedPreparation", "verification-blocked")
            })
            throw blocked
        }
    }

    private fun MacrobenchmarkScope.readerPid(): String =
        device.executeShellCommand("pidof $READER_PACKAGE").trim().also { pid ->
            check(pid.matches(Regex("[0-9]+"))) { "Missing a single Reader PID" }
        }

    private fun MacrobenchmarkScope.checkCompilation() {
        val state = device.executeShellCommand("pm art dump $READER_PACKAGE")
        val filter = Regex("""\[status=([a-z-]+)] \[reason=[^]]+] \[primary-abi]""").find(state)?.groupValues?.get(1)
        check(filter == expectedFilter) { "Expected ART $expectedFilter, got ${filter ?: "no primary ABI status"}" }
    }
}
