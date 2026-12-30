package com.wz.reader

import android.webkit.WebResourceRequest
import com.facebook.react.bridge.BridgeReactContext
import com.facebook.react.bridge.JavaOnlyArray
import com.facebook.react.bridge.JavaScriptModule
import com.facebook.react.uimanager.ThemedReactContext
import com.reactnativecommunity.webview.RNCWebView
import com.reactnativecommunity.webview.RNCWebViewManagerImpl
import com.reactnativecommunity.webview.RNCWebViewWrapper
import java.lang.reflect.Proxy
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], manifest = Config.NONE)
class WebViewPolicyTest {
  @Test fun aMountedWindowReconcilesItsRequestPolicyWithoutReloadingTheSource() {
    val app = RuntimeEnvironment.getApplication()
    val context = object : BridgeReactContext(app) {
      override fun <T : JavaScriptModule> getJSModule(type: Class<T>): T =
        type.cast(Proxy.newProxyInstance(type.classLoader, arrayOf(type)) { _, _, _ -> null })!!
    }
    val view = RNCWebView(ThemedReactContext(context, app, "test", -1))
    val wrapper = RNCWebViewWrapper(app, view)
    val manager = RNCWebViewManagerImpl()
    val live = mutableListOf<Set<String>>()
    RNCWebView.setResourceHandlerFactory { window ->
      val origins = window.appRequestOrigins
      live.add(origins)
      object : RNCWebView.ResourceHandler {
        override fun intercept(request: WebResourceRequest) = null
        override fun detach() { live.remove(origins) }
      }
    }
    try {
      view.setAndroidNavigationAllowedOrigins(JavaOnlyArray.of("https://linux.do"))
      view.setAndroidAppRequestMode("document")
      manager.onAfterUpdateTransaction(wrapper)
      assertEquals(listOf(setOf("https://linux.do")), live)
      view.setAndroidNavigationAllowedOrigins(JavaOnlyArray.of("https://www.nodeseek.com"))
      manager.onAfterUpdateTransaction(wrapper)
      assertEquals(listOf(setOf("https://www.nodeseek.com")), live)
      view.setAndroidAppRequestMode(null)
      manager.onAfterUpdateTransaction(wrapper)
      assertEquals(0, live.size)
    } finally {
      RNCWebView.setResourceHandlerFactory(null)
      view.destroy()
    }
  }
}
