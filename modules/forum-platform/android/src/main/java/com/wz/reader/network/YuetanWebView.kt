package com.wz.reader

import android.app.Activity
import android.app.Application
import android.content.Context
import android.content.SharedPreferences
import android.os.Build
import android.os.Bundle
import android.webkit.WebView
import com.yuetan.net.WebViewCapabilities
import java.util.concurrent.CompletableFuture
import java.util.concurrent.Executor
import java.util.concurrent.Executors

// Cancel only this activity's continuation. Other clients may still be
// waiting for the process-wide initialization.
internal fun afterWebViewStartup(ready: CompletableFuture<Unit>, main: Executor, begin: () -> Unit) =
  ready.thenRunAsync({ begin() }, main)

internal class WebViewCapabilityCache(private val storage: SharedPreferences, provider: String) {
  // Earlier records did not distinguish absent padding from an oversized hello.
  private val key = "v4/$provider"

  fun read(): Int {
    val entry = storage.all
    if (entry["provider"] != key) return WebViewCapabilities.UNKNOWN
    val value = entry["options"] as? Int ?: return WebViewCapabilities.UNKNOWN
    return if (WebViewCapabilities.isKnown(value)) value else WebViewCapabilities.UNKNOWN
  }

  fun save(value: Int) {
    if (WebViewCapabilities.isKnown(value)) {
      storage.edit().putString("provider", key).putInt("options", value).apply()
    }
  }
}

/** Learn the installed provider locally and only while an activity is resumed.
 * No page is navigated, no site cookies are read and no request waits on this.
 * webViewProxyConfig excludes *.localhost from every app proxy override. */
internal object YuetanWebView : Application.ActivityLifecycleCallbacks {
  private val worker = Executors.newSingleThreadExecutor { r ->
    Thread(r, "YuetanWebView").apply { isDaemon = true }
  }
  @Volatile private var observed = WebViewCapabilities.UNKNOWN
  private var current: Measurement? = null
  private val main = Executor { mainLooperHandler.post(it) }

  fun install(application: Application) = application.registerActivityLifecycleCallbacks(this)

  fun preferences(): Int = WebViewCapabilities.preferences(observed)

  private fun identity(activity: Context): String? {
    val provider = WebView.getCurrentWebViewPackage() ?: return null
    return listOf(provider.packageName, provider.longVersionCode, Build.VERSION.SDK_INT,
      activity.applicationInfo.targetSdkVersion, activity.packageManager.getPackageInfo(activity.packageName, 0).longVersionCode)
      .joinToString("/")
  }

  override fun onActivityResumed(activity: Activity) {
    // Android restarts a process that has loaded a replaced WebView provider.
    // Only a missing or inconclusive observation needs another attempt here.
    if (WebViewCapabilities.isKnown(observed)) return
    current?.close()
    current = Measurement(activity)
  }

  private class Measurement(val owner: Activity) {
    private var running: WebViewCapabilities? = null
    private val pending = afterWebViewStartup(startForumWebView(owner), main) {
      if (current === this && !owner.isFinishing && !owner.isDestroyed) begin()
    }

    private fun begin() {
      // Package metadata and a cold preferences file can both block. Never hold
      // an Activity on the worker or publish a reading from a retired window.
      val app = owner.applicationContext
      CompletableFuture.supplyAsync({
        val key = identity(app) ?: return@supplyAsync null
        val cache = WebViewCapabilityCache(app.getSharedPreferences("yuetan.transport.provider", Context.MODE_PRIVATE), key)
        cache to cache.read()
      }, worker).whenCompleteAsync({ cached, _ ->
        if (current !== this || owner.isFinishing || owner.isDestroyed) return@whenCompleteAsync
        if (cached == null || WebViewCapabilities.isKnown(cached.second)) {
          observed = cached?.second ?: WebViewCapabilities.UNKNOWN
          current = null
        } else {
          running = WebViewCapabilities.observe(owner, worker) { options ->
            if (current !== this) return@observe
            current = null
            observed = options
            cached.first.save(options)
          }
        }
      }, main)
    }

    fun close() {
      pending.cancel(false)
      running?.close()
    }
  }

  override fun onActivityPaused(activity: Activity) {
    if (current?.owner === activity) {
      current?.close()
      current = null
    }
  }

  override fun onActivityDestroyed(activity: Activity) = onActivityPaused(activity)
  override fun onActivityStarted(activity: Activity) = Unit
  override fun onActivityStopped(activity: Activity) = Unit
  override fun onActivityCreated(activity: Activity, state: Bundle?) = Unit
  override fun onActivitySaveInstanceState(activity: Activity, state: Bundle) = Unit
}
