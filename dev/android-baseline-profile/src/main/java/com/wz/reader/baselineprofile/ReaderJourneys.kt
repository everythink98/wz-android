package com.wz.reader.baselineprofile

import android.net.Uri
import android.os.Bundle
import android.os.SystemClock
import android.util.Base64
import androidx.benchmark.macro.MacrobenchmarkScope
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.uiautomator.By
import androidx.test.uiautomator.BySelector
import androidx.test.uiautomator.UiDevice
import androidx.test.uiautomator.UiObject2
import androidx.test.uiautomator.Until
import org.json.JSONObject
import java.util.regex.Pattern

internal const val READER_PACKAGE = "com.wz.reader"
internal const val SEARCH_SETTLE_MS = 3_000L
private const val UI_TIMEOUT_MS = 10_000L
private const val CONTENT_TIMEOUT_MS = 25_000L
private data class HeavyTopic(val url: String, val source: String, val id: String, val title: String)

private fun heavyTopic(): HeavyTopic {
    val encoded = InstrumentationRegistry.getArguments().getString("wzHeavyTopic")
        ?: return HeavyTopic("https://www.nodeseek.com/post-863650-1", "nodeseek", "863650", "整活帖")
    val data = JSONObject(Base64.decode(encoded, Base64.URL_SAFE).toString(Charsets.UTF_8))
    return HeavyTopic(data.getString("url"), data.getString("source"), data.getString("id"), data.optString("title"))
}

internal class VerificationOverlayBlocked : IllegalStateException("Site verification overlay blocked the Reader journey")

internal fun MacrobenchmarkScope.launchReader() {
    startActivityAndWait()
    device.await(By.res("main-tab-feed"))
}

internal fun UiDevice.waitForFeedTab(): Boolean =
    wait(Until.hasObject(By.res("main-tab-feed").pkg(READER_PACKAGE)), UI_TIMEOUT_MS)

internal fun UiDevice.hasVerificationOverlay(): Boolean =
    hasObject(By.res("linuxdo-read-recovery-close").pkg(READER_PACKAGE))

internal fun UiDevice.waitForFeedContent() {
    await(By.res(Pattern.compile(".*feed-outcome-(data|partial)-.*")), CONTENT_TIMEOUT_MS)
}

internal fun UiDevice.scrollFeed() {
    val firstCard = "feed-topic-first"
    val viewport = await(By.res(Pattern.compile(".*feed-outcome-data-.*")).scrollable(true), CONTENT_TIMEOUT_MS).visibleBounds
    await(By.res(firstCard))
    val x = viewport.centerX()
    val top = viewport.top + viewport.height() * 29 / 100
    val bottom = viewport.top + viewport.height() * 74 / 100
    check(swipe(x, bottom, x, top, 60)) { "Unable to scroll through the Feed" }
    check(wait(Until.gone(By.res(firstCard).pkg(READER_PACKAGE)), UI_TIMEOUT_MS)) { "Feed did not scroll beyond its first card" }
    check(swipe(x, top, x, bottom, 60)) { "Unable to scroll back up through the Feed" }
    await(By.res(firstCard))
}

internal fun MacrobenchmarkScope.openHeavyTopic() {
    val topic = heavyTopic()
    val link = Uri.Builder().scheme("exp+wz-android").authority("open-topic")
        .appendQueryParameter("url", topic.url).build()
    val shellLink = "'${link.toString().replace("'", "'\\''")}'"
    // Preserve the populated Feed in the current task during Baseline Profile collection.
    val result = device.executeShellCommand("am start -W -a android.intent.action.VIEW -d $shellLink $READER_PACKAGE")
    check(result.lineSequence().any { it.trim() == "Status: ok" }) { "Unable to open ${topic.source}:${topic.id}" }
    val expected = By.res("topic-screen-${topic.source}-${topic.id}")
        .hasDescendant(By.res("topic-detail-loaded"))
    if (topic.title.isNotEmpty()) {
        expected.hasDescendant(By.res("topic-opening-title").textContains(topic.title))
    }
    device.await(expected, CONTENT_TIMEOUT_MS)
    InstrumentationRegistry.getInstrumentation().sendStatus(2, Bundle().apply {
        putString("wzHeavyTopic", "${topic.source} ${topic.id}")
    })
}

internal fun MacrobenchmarkScope.prepareHeavyTopicReturn() {
    openHeavyTopic()
    val x = device.displayWidth / 2
    val height = device.displayHeight
    val upper = height * 670 / 2400
    check(device.swipe(x, height * 1890 / 2400, x, upper, 34)) { "Unable to scroll the heavy topic down" }
    SystemClock.sleep(250)
    check(device.swipe(x, upper, x, height * 1620 / 2400, 34)) { "Unable to scroll the heavy topic up" }
    SystemClock.sleep(1_100)
    device.checkNoVerificationOverlay()
}

internal fun UiDevice.scrollLongTopic() {
    val initial = topicViewport()
    val x = displayWidth / 2
    val top = displayHeight * 670 / 2400
    val bottom = displayHeight * 1890 / 2400
    repeat(4) {
        check(swipe(x, bottom, x, top, 34)) { "Unable to scroll down through the long topic" }
        SystemClock.sleep(120)
    }
    val lower = topicViewport()
    check(lower != initial) { "The long topic did not move down" }
    repeat(4) {
        check(swipe(x, top, x, bottom, 34)) { "Unable to scroll back up through the long topic" }
        SystemClock.sleep(120)
    }
    check(topicViewport() != lower) { "The long topic did not move back up" }
}

private fun UiDevice.topicViewport(): List<Pair<String, Int>> =
    await(By.res("topic-detail-loaded").scrollable(true)).findObjects(By.text(Pattern.compile(".+"))).mapNotNull {
        val bounds = it.visibleBounds
        if (bounds.isEmpty) null else it.text?.let { text -> text to bounds.top }
    }

internal fun UiDevice.returnFromHeavyTopic(beforeBack: () -> Unit = {}) {
    beforeBack()
    executeShellCommand("input keyevent KEYCODE_BACK")
    val leftTopic = wait(Until.gone(By.res("topic-detail-loaded").pkg(READER_PACKAGE)), UI_TIMEOUT_MS)
    checkNoVerificationOverlay()
    check(leftTopic) { "The heavy topic remained in the foreground" }
    waitForFeedContent()
}

internal fun UiDevice.openSearch(beforeTap: () -> Unit = {}) {
    val tab = await(By.res("main-tab-search"))
    beforeTap()
    tab.click()
    await(By.res("search-query"))
    await(By.descStartsWith("搜索最近记录 "))
}

internal fun UiDevice.returnToFeed(beforeTap: () -> Unit = {}) {
    val tab = await(By.res("main-tab-feed"))
    beforeTap()
    tab.click()
    val leftSearch = wait(Until.gone(By.res("search-query")), UI_TIMEOUT_MS)
    checkNoVerificationOverlay()
    check(leftSearch) { "Search did not leave the foreground" }
}

internal fun UiDevice.searchRoundTrip() {
    openSearch()
    SystemClock.sleep(SEARCH_SETTLE_MS)
    returnToFeed()
    SystemClock.sleep(SEARCH_SETTLE_MS)
}

internal fun UiDevice.openMore() {
    await(By.res("main-tab-more")).click()
    await(historyEntry())
}

internal fun UiDevice.openHistory(beforeTap: () -> Unit = {}) {
    val entry = await(historyEntry())
    beforeTap()
    entry.click()
    await(By.res("library-history-first"))
}

internal fun UiDevice.waitForPopulatedHistoryViewport() {
    val viewport = await(By.res("library-history-ready")).visibleBounds
    val firstHalfEnds = viewport.centerY()
    val rows = By.descStartsWith("Profile 测试历史 ").pkg(READER_PACKAGE)
    val deadline = SystemClock.uptimeMillis() + UI_TIMEOUT_MS
    do {
        checkNoVerificationOverlay()
        if (findObjects(rows).any { row ->
            val bounds = row.visibleBounds
            bounds.top >= firstHalfEnds && bounds.height() >= viewport.height() / 40
        }) return
        SystemClock.sleep(100)
    } while (SystemClock.uptimeMillis() < deadline)
    error("The lower half of the History fixture did not fill")
}

internal fun UiDevice.scrollHistory() {
    val first = await(By.res("library-history-first")).visibleBounds
    val viewport = await(By.res("library-history-ready")).visibleBounds
    val x = viewport.centerX()
    val inset = viewport.height() / 4
    check(inset > 0 && swipe(x, viewport.bottom - inset, x, viewport.top + inset, 32)) {
        "Unable to swipe the History viewport"
    }
    waitForIdle()
    checkNoVerificationOverlay()
    val current = findObject(By.res("library-history-first").pkg(READER_PACKAGE))?.visibleBounds
    check(current != first && hasObject(By.res("library-history-ready").pkg(READER_PACKAGE))) { "History did not scroll" }
}

internal fun UiDevice.returnFromHistory() {
    check(pressBack()) { "Unable to return from History" }
    await(historyEntry())
}

private fun historyEntry(): BySelector = By.desc("历史").clickable(true)

internal fun UiDevice.checkNoVerificationOverlay() {
    if (hasVerificationOverlay()) throw VerificationOverlayBlocked()
}

private fun UiDevice.await(selector: BySelector, timeoutMs: Long = UI_TIMEOUT_MS): UiObject2 {
    checkNoVerificationOverlay()
    val view = wait(Until.findObject(selector.pkg(READER_PACKAGE)), timeoutMs)
    checkNoVerificationOverlay()
    return checkNotNull(view) {
        "Missing $selector in the Reader journey"
    }
}
