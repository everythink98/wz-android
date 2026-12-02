package com.wz.reader

import android.app.Activity
import android.app.PendingIntent
import android.content.ComponentName
import android.content.Intent
import android.content.pm.ActivityInfo
import android.content.pm.ApplicationInfo
import android.content.pm.ResolveInfo
import android.content.pm.ServiceInfo
import android.net.Uri
import android.os.Bundle
import androidx.browser.customtabs.CustomTabsIntent
import androidx.browser.customtabs.CustomTabsService
import com.facebook.react.bridge.BridgeReactContext
import com.facebook.react.bridge.PromiseImpl
import com.facebook.react.internal.featureflags.ReactNativeFeatureFlagsForTests
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.android.controller.ActivityController
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], manifest = Config.NONE)
class ForumSearchCustomTabModuleTest {
  private val browser = "com.example.browser"
  private val search = "https://www.google.com/search?q=site%3Alinux.do+codex"
  private lateinit var host: ActivityController<Activity>
  private lateinit var context: BridgeReactContext

  @Before fun setUp() {
    ReactNativeFeatureFlagsForTests.setUp()
    host = Robolectric.buildActivity(Activity::class.java).setup()
    context = BridgeReactContext(host.get().application)
    context.onHostResume(host.get())
  }

  @After fun tearDown() {
    context.onHostPause()
    context.onHostDestroy()
    host.pause().stop().destroy()
  }

  private fun registerBrowser() {
    val packages = shadowOf(host.get().packageManager)
    val app = ApplicationInfo().apply { packageName = browser }
    val activity = ResolveInfo().apply {
      activityInfo = ActivityInfo().apply {
        applicationInfo = app
        packageName = browser
        name = "$browser.Browser"
      }
    }
    val service = ResolveInfo().apply {
      serviceInfo = ServiceInfo().apply {
        applicationInfo = app
        packageName = browser
        name = "$browser.Tabs"
      }
    }
    packages.setResolveInfosForIntent(Intent(Intent.ACTION_VIEW, Uri.parse("http://")), listOf(activity))
    val binding = Intent(CustomTabsService.ACTION_CUSTOM_TABS_CONNECTION).setPackage(browser)
    packages.setResolveInfosForIntent(binding, listOf(service))
  }

  private fun openSearch(): List<Any?> {
    val results = mutableListOf<Any?>()
    val promise = PromiseImpl({ args -> results.add(args.single()) }, { throw AssertionError("Search was rejected") })
    ForumSearchCustomTabModule(context).open(search, promise)
    return results
  }

  @Test fun opensTheSearchAndReturnsTheBrowsersCurrentTopicThroughTheMenu() {
    registerBrowser()
    assertEquals(listOf(true), openSearch())
    val activity = host.get()
    val launched = requireNotNull(shadowOf(activity).nextStartedActivity) { "No browser received the search Intent" }
    assertEquals(Intent.ACTION_VIEW, launched.action)
    assertEquals(browser, launched.`package`)
    assertEquals(Uri.parse(search), launched.data)
    val items = launched.getParcelableArrayListExtra(CustomTabsIntent.EXTRA_MENU_ITEMS, Bundle::class.java)
    val menu = requireNotNull(items).single()
    assertEquals("在阅坛中打开当前主题", menu.getString(CustomTabsIntent.KEY_MENU_ITEM_TITLE))
    val currentTopic = Uri.parse("https://linux.do/t/topic/123/4")
    val action = requireNotNull(menu.getParcelable(CustomTabsIntent.KEY_PENDING_INTENT, PendingIntent::class.java))
    action.send(activity, 0, Intent().setData(currentTopic))
    val returned = requireNotNull(shadowOf(activity).nextStartedActivity)
    assertEquals(ComponentName(context.packageName, context.packageName + ".MainActivity"), returned.component)
    assertEquals(Intent.ACTION_VIEW, returned.action)
    assertEquals(currentTopic, returned.data)
  }

  @Test fun aMissingProviderDoesNotLaunchOrReportSuccess() {
    assertEquals(listOf(false), openSearch())
    assertNull(shadowOf(host.get()).nextStartedActivity)
  }

  @Test fun aProviderWithoutAnActivityToOpenTheSearchReportsFailure() {
    registerBrowser()
    shadowOf(host.get().application).checkActivities(true)
    assertEquals(listOf(false), openSearch())
    assertNull(shadowOf(host.get()).nextStartedActivity)
  }
}
