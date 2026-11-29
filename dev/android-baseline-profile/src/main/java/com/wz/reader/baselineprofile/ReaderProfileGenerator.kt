package com.wz.reader.baselineprofile

import androidx.benchmark.macro.junit4.BaselineProfileRule
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class ReaderProfileGenerator {
    @get:Rule val profile = BaselineProfileRule()

    @Test fun startup() = profile.collect(READER_PACKAGE, includeInStartupProfile = true) {
        pressHome()
        launchReader()
    }

    @Test fun heavyTopicBack() = profile.collect(READER_PACKAGE) {
        pressHome()
        launchReader()
        device.waitForFeedContent()
        prepareHeavyTopicReturn()
        device.returnFromHeavyTopic()
    }

    @Test fun searchWarm() = profile.collect(READER_PACKAGE) {
        pressHome()
        launchReader()
        device.searchRoundTrip()
        device.searchRoundTrip()
    }

    @Test fun feedScroll() = profile.collect(READER_PACKAGE) {
        pressHome()
        launchReader()
        device.waitForFeedContent()
        device.scrollFeed()
    }

    @Test fun longTopicScroll() = profile.collect(READER_PACKAGE) {
        pressHome()
        launchReader()
        device.waitForFeedContent()
        openHeavyTopic()
        device.scrollLongTopic()
    }

    @Test fun historyCold() = profile.collect(READER_PACKAGE) {
        pressHome()
        launchReader()
        device.openMore()
        device.openHistory()
        device.waitForPopulatedHistoryViewport()
        device.scrollHistory()
        device.returnFromHistory()
    }
}
