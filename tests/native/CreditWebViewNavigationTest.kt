package com.wz.reader

import android.app.Activity
import android.graphics.Rect
import android.os.Looper
import android.view.ViewGroup
import android.view.inputmethod.InputMethodManager
import android.webkit.WebView
import com.facebook.react.bridge.JavaOnlyArray
import com.facebook.react.bridge.JavaOnlyMap
import com.facebook.react.bridge.JavaScriptContextHolder
import com.facebook.react.bridge.WritableMap
import com.facebook.react.common.annotations.FrameworkAPI
import com.facebook.react.common.annotations.UnstableReactNativeAPI
import com.facebook.react.uimanager.ThemedReactContext
import com.facebook.react.uimanager.events.RCTModernEventEmitter
import com.reactnativecommunity.webview.RNCWebView
import com.reactnativecommunity.webview.RNCWebViewClient
import com.reactnativecommunity.webview.RNCWebViewManager
import com.reactnativecommunity.webview.RNCWebViewManagerImpl
import com.reactnativecommunity.webview.RNCWebViewWrapper
import com.reactnativecommunity.webview.events.TopMainFrameLoadStartEvent
import org.junit.After
import org.junit.Assert.assertFalse
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.android.controller.ActivityController
import org.robolectric.annotation.Config
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements
import org.robolectric.annotation.LooperMode
import org.robolectric.annotation.RealObject
import org.robolectric.shadow.api.Shadow
import org.robolectric.shadows.ShadowWebView
import org.robolectric.util.ReflectionHelpers.ClassParameter

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], manifest = Config.NONE)
class CreditWebViewNavigationTest {
    private lateinit var activity: ActivityController<Activity>
    private lateinit var webView: NavigationWebView
    private lateinit var wrapper: RNCWebViewWrapper
    private val client = RNCWebViewClient()
    private var jsContext: JavaScriptContextHolder? = null

    @Before
    @OptIn(FrameworkAPI::class, UnstableReactNativeAPI::class)
    fun setUp() {
        activity = Robolectric.buildActivity(Activity::class.java).setup()
        val react = object : NoOpJsReactContext(RuntimeEnvironment.getApplication()) {
            override fun getJavaScriptContextHolder(): JavaScriptContextHolder? = jsContext
        }
        val context = ThemedReactContext(react, activity.get(), "CreditNavigationTest", 1)
        webView = NavigationWebView(context).apply { webViewClient = client }
        wrapper = RNCWebViewWrapper(context, webView)
        activity.get().setContentView(wrapper)
        RNCWebViewManagerImpl().setAndroidNavigationAllowedOrigins(
            wrapper, JavaOnlyArray.of("https://reader.example.test", "https://challenge.example.test")
        )
    }

    @After
    fun tearDown() {
        if (::webView.isInitialized) webView.destroy()
        if (::activity.isInitialized) activity.pause().stop().destroy()
    }

    @Implements(WebView::class)
    class FocusableWebView : ShadowWebView() {
        @RealObject private lateinit var view: WebView

        // Robolectric's WebView provider returns false without forwarding focus to Android.
        @Implementation
        fun requestFocus(direction: Int, previous: Rect?): Boolean =
            Shadow.directlyOn<Boolean, ViewGroup>(
                view, ViewGroup::class.java, "requestFocus",
                ClassParameter.from(Integer.TYPE, direction), ClassParameter.from(Rect::class.java, previous)
            )
    }

    @Test
    @Config(shadows = [FocusableWebView::class])
    @LooperMode(LooperMode.Mode.PAUSED)
    fun bothFocusCommandsFocusTheWebViewBeforePostingTheKeyboardRequest() {
        val keyboard = requireNotNull(webView.context.getSystemService(InputMethodManager::class.java))
        val main = shadowOf(Looper.getMainLooper())
        webView.isFocusableInTouchMode = true
        wrapper.isFocusableInTouchMode = true
        for (focus in listOf<() -> Unit>(
            { RNCWebViewManagerImpl().receiveCommand(wrapper, "requestFocus", JavaOnlyArray()) },
            { RNCWebViewManager().requestFocus(wrapper) }
        )) {
            assertTrue(wrapper.requestFocus())
            main.idle()
            assertFalse(webView.hasFocus())
            keyboard.hideSoftInputFromWindow(wrapper.windowToken, 0)
            focus()
            assertTrue(webView.hasFocus())
            assertFalse(shadowOf(keyboard).isSoftInputVisible)
            main.idle()
            assertTrue(shadowOf(keyboard).isSoftInputVisible)
        }
    }

    @Test
    @Suppress("DEPRECATION", "OVERRIDE_DEPRECATION")
    fun mainFrameStartKeepsItsUrlAndLoadingFlagThroughBothDispatchEntrypoints() {
        val url = "https://reader.example.test/home"
        val payload = JavaOnlyMap.of("url", url, "loading", true)
        val event = TopMainFrameLoadStartEvent(42, payload)
        val received = mutableListOf<WritableMap>()
        val emitter = object : RCTModernEventEmitter {
            override fun receiveEvent(
                surfaceId: Int, targetTag: Int, eventName: String, canCoalesceEvent: Boolean,
                customCoalesceKey: Int, params: WritableMap?, category: Int
            ) {
                assertEquals(42, targetTag)
                assertEquals("topMainFrameLoadStart", eventName)
                received.add(requireNotNull(params))
            }
        }
        assertFalse(event.canCoalesce())
        event.dispatch(emitter)
        event.dispatchModern(emitter)
        assertEquals(listOf(url, url), received.map { it.getString("url") })
        assertTrue(received.all { it.getBoolean("loading") })
    }

    @Test
    fun allowedSubframeAndMainFrameContinueTheirOriginalRequestsWithoutJsBridge() {
        assertFalse(client.shouldOverrideUrlLoading(webView, Request("https://challenge.example.test/frame", false)))
        assertFalse(client.shouldOverrideUrlLoading(webView, Request("https://reader.example.test/home", true)))
        assertTrue(webView.rootLoads.isEmpty())
    }

    @Test
    fun allowedSubframeAndLegacyRequestContinueDuringJsDebugging() {
        jsContext = JavaScriptContextHolder(0)
        assertFalse(client.shouldOverrideUrlLoading(webView, Request("HTTPS://Challenge.example.test:443/frame", false)))
        @Suppress("DEPRECATION")
        assertFalse(client.shouldOverrideUrlLoading(webView, "https://reader.example.test/home"))
        assertTrue(webView.rootLoads.isEmpty())
    }

    @Test
    fun rejectsNonMatchingOriginsWithoutUsingJsFallback() {
        val rejected = listOf(
            "http://reader.example.test/home",
            "https://other.example.test/home",
            "https://reader.example.test:9443/home"
        )
        for (url in rejected) {
            assertTrue(url, client.shouldOverrideUrlLoading(webView, Request(url, false)))
            assertTrue(url, client.shouldOverrideUrlLoading(webView, Request(url, true)))
        }
        assertTrue(webView.rootLoads.isEmpty())
    }

    @Test
    fun rejectsMainFrameStartBeforeInjectingEvenWithoutOverrideEvent() {
        client.onPageStarted(webView, "https://other.example.test/home", null)
        assertEquals(1, webView.stoppedLoads)
        assertEquals(0, webView.startInjections)
        client.onPageFinished(webView, "https://other.example.test/home")
        assertEquals(0, webView.finishInjections)
        assertEquals(403, client.shouldInterceptRequest(webView, Request("https://other.example.test/home", true))?.statusCode)
        assertEquals(null, client.shouldInterceptRequest(webView, Request("https://reader.example.test/home", true)))
    }

    private class NavigationWebView(context: ThemedReactContext) : RNCWebView(context) {
        val rootLoads = mutableListOf<String>()
        var stoppedLoads = 0
        var startInjections = 0
        var finishInjections = 0

        override fun stopLoading() { stoppedLoads += 1 }

        override fun callInjectedJavaScriptBeforeContentLoaded() { startInjections += 1 }

        override fun callInjectedJavaScript() { finishInjections += 1 }

        override fun loadUrl(url: String) {
            rootLoads.add(url)
        }
    }
}
