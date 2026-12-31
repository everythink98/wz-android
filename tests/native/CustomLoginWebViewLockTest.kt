@file:Suppress("INVISIBLE_REFERENCE", "INVISIBLE_MEMBER")

package com.wz.reader

import android.app.Activity
import android.net.Uri
import android.os.Looper
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import androidx.webkit.JavaScriptExecutionException
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import androidx.webkit.WebViewOutcomeReceiver
import com.facebook.react.bridge.BridgeReactContext
import com.facebook.react.bridge.JavaOnlyArray
import com.facebook.react.bridge.JavaOnlyMap
import com.facebook.react.bridge.JavaScriptContextHolder
import com.facebook.react.bridge.JavaScriptModule
import com.facebook.react.bridge.WritableMap
import com.facebook.react.common.annotations.FrameworkAPI
import com.facebook.react.common.annotations.UnstableReactNativeAPI
import com.facebook.react.uimanager.ThemedReactContext
import com.facebook.react.uimanager.events.BlackHoleEventDispatcher
import com.facebook.react.uimanager.events.EventDispatcherProvider
import com.reactnativecommunity.webview.RNCWebView
import com.reactnativecommunity.webview.RNCWebViewClient
import com.reactnativecommunity.webview.RNCWebViewManagerImpl
import com.reactnativecommunity.webview.RNCWebViewWrapper
import java.lang.reflect.Proxy
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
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

@RunWith(RobolectricTestRunner::class)
@Config(
  sdk = [35],
  manifest = Config.NONE,
  shadows = [CustomLoginWebViewLockTest.WebViewFeatureShadow::class, CustomLoginWebViewLockTest.WebViewCompatShadow::class],
)
class CustomLoginWebViewLockTest {
  private lateinit var activity: ActivityController<Activity>
  private lateinit var webView: LockTestWebView
  private lateinit var wrapper: RNCWebViewWrapper
  private val manager = RNCWebViewManagerImpl()
  private val finishEvents = mutableListOf<String>()
  private val httpEvents = mutableListOf<WritableMap>()
  private val client = object : RNCWebViewClient() {
    override fun emitFinishEvent(webView: WebView, url: String) {
      finishEvents.add(url)
    }

    override fun createWebViewEvent(webView: WebView, url: String): WritableMap =
      JavaOnlyMap.of("url", url).also(httpEvents::add)
  }
  private var jsContext: JavaScriptContextHolder? = null
  private var jsBridgeDispatchCount = 0

  @Before
  @OptIn(FrameworkAPI::class, UnstableReactNativeAPI::class)
  fun setUp() {
    WebViewFeatureShadow.listenerAvailable = false
    WebViewCompatShadow.listeners.clear()
    jsBridgeDispatchCount = 0
    finishEvents.clear()
    httpEvents.clear()
    activity = Robolectric.buildActivity(Activity::class.java).setup()
    val react = object : BridgeReactContext(RuntimeEnvironment.getApplication()), EventDispatcherProvider {
      override fun getEventDispatcher() = BlackHoleEventDispatcher

      override fun getJavaScriptContextHolder(): JavaScriptContextHolder? = jsContext

      override fun <T : JavaScriptModule> getJSModule(jsInterface: Class<T>): T =
        requireNotNull(
          jsInterface.cast(
            Proxy.newProxyInstance(jsInterface.classLoader, arrayOf(jsInterface)) { _, _, _ ->
              jsBridgeDispatchCount += 1
              null
            }
          )
        )
    }
    val context = ThemedReactContext(react, activity.get(), "CustomLoginWebViewLockTest", 1)
    webView = LockTestWebView(context).apply { webViewClient = client }
    wrapper = RNCWebViewWrapper(context, webView)
    activity.get().setContentView(wrapper)
  }

  @After
  fun tearDown() {
    RNCWebView.setResourceHandlerFactory(null)
    WebViewCompatShadow.listeners.clear()
    if (::webView.isInitialized) webView.destroy()
    if (::activity.isInitialized) activity.pause().stop().destroy()
  }

  @Test
  fun verificationHandlerIsOptInRespectsNavigationAndClosesWithTheView() {
    val target = Request("https://cdk.linux.do/", mainFrame = true)
    val reached = mutableListOf<String>()
    var closed = 0
    val lockedAtCreation = mutableListOf<Pair<String?, Boolean>>()
    RNCWebView.setResourceHandlerFactory { view ->
      lockedAtCreation.add(view.appRequestMode to view.blocksAllAndroidMainFrameNavigations())
      object : RNCWebView.ResourceHandler {
        override fun intercept(request: WebResourceRequest): WebResourceResponse {
          reached.add(request.url.host!!)
          return WebResourceResponse("text/html", "UTF-8", "ok".byteInputStream())
        }

        override fun detach() { closed++ }
      }
    }
    assertNull(client.shouldInterceptRequest(webView, target))
    webView.setAndroidAppRequestMode("document")
    manager.setAndroidNavigationAllowedOrigins(wrapper, JavaOnlyArray.of("https://cdk.linux.do"))
    manager.setSource(wrapper, JavaOnlyMap.of("uri", "https://cdk.linux.do/"))
    manager.onAfterUpdateTransaction(wrapper)
    assertEquals(listOf("document" to false), lockedAtCreation)
    val blocked = Request("https://outside.example/", mainFrame = true)
    assertEquals(403, client.shouldInterceptRequest(webView, blocked)?.statusCode)
    assertEquals("ok", client.shouldInterceptRequest(webView, target)?.data?.bufferedReader()?.use { it.readText() })
    assertEquals(listOf("cdk.linux.do"), reached)
    webView.setAndroidAppRequestMode(null)
    assertEquals(1, closed)
    assertNull(client.shouldInterceptRequest(webView, target))
    webView.setAndroidAppRequestMode("submit")
    manager.setAndroidBlockAllMainFrameNavigations(wrapper, true)
    manager.setSource(wrapper, JavaOnlyMap.of("html", "<body></body>", "baseUrl", "https://linux.do/"))
    manager.onAfterUpdateTransaction(wrapper)
    assertEquals(listOf("document" to false, "submit" to true), lockedAtCreation)
    webView.destroy()
    assertEquals(2, closed)
  }

  @Test
  fun changingTheManagedForumDetachesItsHandlerWithoutLockingBrowserNavigation() {
    val windows = mutableListOf<Pair<String?, String?>>()
    var closed = 0
    RNCWebView.setResourceHandlerFactory { view ->
      windows.add(view.appRequestMode to view.appRequestOrigin)
      assertTrue(view.appRequestOrigins.isEmpty())
      object : RNCWebView.ResourceHandler {
        override fun intercept(request: WebResourceRequest): WebResourceResponse? = null
        override fun detach() { closed++ }
      }
    }
    webView.setAndroidAppRequestMode("document")
    webView.setAndroidAppRequestOrigin("https://linux.do")
    manager.setSource(wrapper, JavaOnlyMap.of("uri", "https://linux.do/auth/github"))
    manager.onAfterUpdateTransaction(wrapper)
    assertEquals(listOf("document" to "https://linux.do"), windows)
    assertNull(client.shouldInterceptRequest(webView, Request("https://github.com/login/oauth/authorize", mainFrame = true)))
    webView.setAndroidAppRequestOrigin("https://www.nodeseek.com")
    assertEquals(1, closed)
    webView.setAndroidAppRequestMode("read")
    manager.setSource(wrapper, JavaOnlyMap.of("uri", "https://www.nodeseek.com/"))
    manager.onAfterUpdateTransaction(wrapper)
    assertEquals(listOf("document" to "https://linux.do", "read" to "https://www.nodeseek.com"), windows)
    webView.setAndroidAppRequestOrigin(null)
    assertEquals(2, closed)
  }

  @Test
  fun independentPageWithoutFormActionNoneBlocksMainFramePostWith403WhileAllowingInitialDataAndSameOriginFetch() {
    val htmlWithoutFormAction = """
      <!doctype html>
      <html>
        <head><meta charset="utf-8"></head>
        <body>
          <form id="f" method="POST" action="https://linux.do/session.json">
            <input name="login" value="demo" />
          </form>
        </body>
      </html>
    """.trimIndent()

    manager.setAndroidNavigationAllowedOrigins(wrapper, JavaOnlyArray.of("https://linux.do"))
    manager.setAndroidNavigationAllowedSubframeOrigins(wrapper, JavaOnlyArray.of())
    manager.setAndroidBlockAllMainFrameNavigations(wrapper, true)
    manager.setSource(
      wrapper,
      JavaOnlyMap.of("html", htmlWithoutFormAction, "baseUrl", "https://linux.do/")
    )
    manager.onAfterUpdateTransaction(wrapper)

    val document = webView.dataLoads.single()
    assertEquals("https://linux.do/", document.baseUrl)
    assertEquals("https://linux.do/", document.historyUrl)

    // While the initial loadDataWithBaseURL latch is armed, a GET data: main-frame request is permitted.
    assertNull(
      client.shouldInterceptRequest(
        webView,
        Request("data:text/html;charset=utf-8;base64,PGh0bWw+", mainFrame = true, method = "GET")
      )
    )
    // Even before commit, a main-frame POST or HTTP(S) navigation is blocked with 403.
    assertEquals(
      403,
      client.shouldInterceptRequest(
        webView,
        Request("https://linux.do/session.json", mainFrame = true, method = "POST")
      )?.statusCode
    )

    // Initial synthetic document commits once via onPageStarted.
    client.onPageStarted(webView, "https://linux.do/", null)
    assertEquals(0, webView.stoppedLoads)
    assertEquals(1, webView.startInjections)

    // Layer 1: same-origin & cross-origin main-frame POST and GET navigations return 403 synchronously.
    val blockedMainFrameRequests = listOf(
      Request("https://linux.do/session.json", mainFrame = true, method = "POST"),
      Request("https://evil.example/exfil", mainFrame = true, method = "POST"),
      Request("https://linux.do/latest", mainFrame = true, method = "GET"),
      Request("https://evil.example/next", mainFrame = true, method = "GET"),
      Request("data:text/html,injected", mainFrame = true, method = "GET"),
      Request("data:text/html,injected", mainFrame = true, method = "POST"),
    )
    for (req in blockedMainFrameRequests) {
      val response = client.shouldInterceptRequest(webView, req)
      assertEquals("${req.method} ${req.url}", 403, response?.statusCode)
    }

    // Same-origin fetch() / XHR and subresource requests have isForMainFrame == false and pass through.
    assertNull(
      client.shouldInterceptRequest(
        webView,
        Request("https://linux.do/session.json", mainFrame = false, method = "POST")
      )
    )
    assertNull(
      client.shouldInterceptRequest(
        webView,
        Request("https://linux.do/session/csrf", mainFrame = false, method = "GET")
      )
    )
    assertNull(
      client.shouldInterceptRequest(
        webView,
        Request("https://challenges.cloudflare.com/turnstile/v0/api.js", mainFrame = false, method = "GET")
      )
    )
  }

  @Test
  @OptIn(FrameworkAPI::class)
  fun shouldOverrideUrlLoadingSynchronouslyEnforcesSubframeAndMainFrameLocksWithout250msJsLock() {
    // Non-zero JS context would enter the 250ms ShouldOverrideUrlLoadingLock if native lock did not short-circuit.
    jsContext = JavaScriptContextHolder(12345L)
    manager.setAndroidNavigationAllowedOrigins(wrapper, JavaOnlyArray.of("https://linux.do"))
    manager.setAndroidNavigationAllowedSubframeOrigins(
      wrapper,
      JavaOnlyArray.of("https://hcaptcha.com", "https://*.hcaptcha.com", "about:blank", "about:srcdoc")
    )
    manager.setAndroidBlockAllMainFrameNavigations(wrapper, true)

    // Allowed subframes continue in their original iframe without JS lock or root loadUrl.
    val allowedSubframes = listOf(
      "https://hcaptcha.com/frame",
      "HTTPS://HCaptcha.com:443/frame",
      "https://newassets.hcaptcha.com/captcha/v1",
      "https://a.b.hcaptcha.com/challenge",
      "about:blank",
      "about:srcdoc",
    )
    for (url in allowedSubframes) {
      assertFalse(url, client.shouldOverrideUrlLoading(webView, Request(url, mainFrame = false)))
    }

    // Non-HTTP(S) schemes, HTTP downgrades, and unlisted HTTPS subframe redirects are blocked synchronously.
    val blockedSubframes = listOf(
      "intent://scan/#Intent;scheme=zxing;end",
      "tel:10086",
      "mailto:test@example.com",
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "file:///etc/hosts",
      "blob:https://hcaptcha.com/1234",
      "http://hcaptcha.com/downgrade",
      "http://newassets.hcaptcha.com/downgrade",
      "https://evilhcaptcha.com/spoof",
      "https://unlisted.example.test/redirect",
      "https://user@hcaptcha.com/auth",
      "https://hcaptcha.com:8443/alt-port",
      "about:blank#hash",
    )
    for (url in blockedSubframes) {
      assertTrue(url, client.shouldOverrideUrlLoading(webView, Request(url, mainFrame = false, redirect = true)))
    }

    // All main-frame navigations (including same-origin and legacy deprecated signature) are blocked synchronously.
    val blockedMainFrames = listOf(
      "https://linux.do/login",
      "https://linux.do/",
      "https://hcaptcha.com/",
      "https://evil.example/phish",
      "intent://open#Intent;end",
      "javascript:alert(1)",
      "about:blank",
    )
    for (url in blockedMainFrames) {
      assertTrue(url, client.shouldOverrideUrlLoading(webView, Request(url, mainFrame = true)))
      @Suppress("DEPRECATION")
      assertTrue("legacy:$url", client.shouldOverrideUrlLoading(webView, url))
    }

    assertEquals(0, jsBridgeDispatchCount)
    assertTrue(webView.rootLoads.isEmpty())

    // Empty subframe allowlist (Stage 2) rejects every subframe URL, including about:blank & same-origin.
    manager.setAndroidNavigationAllowedSubframeOrigins(wrapper, JavaOnlyArray.of())
    for (url in listOf("https://linux.do/frame", "https://hcaptcha.com/frame", "about:blank", "about:srcdoc")) {
      assertTrue("stage2:$url", client.shouldOverrideUrlLoading(webView, Request(url, mainFrame = false)))
    }
    assertEquals(0, jsBridgeDispatchCount)
  }

  @Test
  fun classifiesOnlyMainFrameHttpErrorsAndReadsResponseHeadersWithWhitespace() {
    val empty = WebResourceResponse("application/json", "UTF-8", 404, "Not Found", mapOf("content-length" to " 0 "), null)
    val challenge = WebResourceResponse("text/html", "UTF-8", 403, "Forbidden", mapOf("CF-Mitigated" to " challenge "), null)
    client.onReceivedHttpError(webView, Request("https://linux.do/resource", mainFrame = false), challenge)
    assertTrue(httpEvents.isEmpty())

    client.onReceivedHttpError(webView, Request("https://linux.do/session/current.json", mainFrame = true), empty)
    client.onReceivedHttpError(webView, Request("https://linux.do/login", mainFrame = true), challenge)
    assertEquals(2, httpEvents.size)
    assertTrue(httpEvents[0].hasKey("hasEmptyResponseBody"))
    assertTrue(httpEvents[0].getBoolean("hasEmptyResponseBody"))
    assertFalse(httpEvents[0].getBoolean("hasCfMitigatedChallenge"))
    assertTrue(httpEvents[1].getBoolean("hasCfMitigatedChallenge"))
    assertFalse(httpEvents[1].hasKey("hasEmptyResponseBody"))
  }

  @Test
  fun wildcardSubframeRulesRejectApexAndMalformedOrOverbroadEntries() {
    manager.setAndroidNavigationAllowedSubframeOrigins(
      wrapper,
      JavaOnlyArray.of(
        "https://*.engagelab.com",
        "https://*.com",
        "https://*.*.engagelab.com",
        "http://challenges.cloudflare.com",
        "javascript:alert(1)",
        "https://challenges.cloudflare.com/path-not-allowed",
      )
    )
    manager.setAndroidBlockAllMainFrameNavigations(wrapper, true)

    assertFalse(client.shouldOverrideUrlLoading(webView, Request("https://captcha-api.engagelab.com/v1", mainFrame = false)))
    assertTrue(client.shouldOverrideUrlLoading(webView, Request("https://engagelab.com/v1", mainFrame = false)))
    assertTrue(client.shouldOverrideUrlLoading(webView, Request("https://evilengagelab.com/v1", mainFrame = false)))
    assertTrue(client.shouldOverrideUrlLoading(webView, Request("https://anything.com/v1", mainFrame = false)))
    assertTrue(client.shouldOverrideUrlLoading(webView, Request("http://challenges.cloudflare.com/", mainFrame = false)))
    assertTrue(client.shouldOverrideUrlLoading(webView, Request("https://challenges.cloudflare.com/", mainFrame = false)))
  }

  @Test
  fun onPageStartedSingleUseLatchAllowsInitialDataDocumentAndFailsClosedOnSubsequentTopNavigation() {
    manager.setAndroidNavigationAllowedOrigins(wrapper, JavaOnlyArray.of("https://linux.do"))
    manager.setAndroidBlockAllMainFrameNavigations(wrapper, true)

    // Unarmed onPageStarted fails closed even for the allowed origin.
    wrapper.id = 42
    client.onPageStarted(webView, "https://linux.do/", null)
    assertEquals(1, webView.stoppedLoads)
    assertEquals(0, webView.startInjections)
    assertEquals("RNCWebViewMainFrameRejected", httpEvents.single().getString("domain"))
    assertEquals(android.webkit.WebViewClient.ERROR_UNSUPPORTED_SCHEME, httpEvents.single().getInt("code"))
    client.onPageFinished(webView, "https://linux.do/")
    assertEquals(0, webView.finishInjections)

    // Arm via loadSource({ html, baseUrl }) -> first onPageStarted succeeds.
    manager.setSource(wrapper, JavaOnlyMap.of("html", "<html></html>", "baseUrl", "https://linux.do/"))
    manager.onAfterUpdateTransaction(wrapper)
    client.onPageStarted(webView, "https://linux.do/", null)
    assertEquals(1, webView.stoppedLoads)
    assertEquals(1, webView.startInjections)
    client.onPageFinished(webView, "https://linux.do/")
    assertEquals(1, webView.finishInjections)
    assertEquals(listOf("https://linux.do/"), finishEvents)

    // Any subsequent unexpected top-frame onPageStarted (even same-origin) fails closed and clears trust.
    client.onPageStarted(webView, "https://linux.do/second-page", null)
    assertEquals(2, webView.stoppedLoads)
    assertEquals(1, webView.startInjections)
    client.onPageFinished(webView, "https://linux.do/")
    client.onPageFinished(webView, "https://linux.do/second-page")
    assertEquals(1, webView.finishInjections)
    assertEquals(listOf("https://linux.do/"), finishEvents)

    // Disallowed baseUrl armed via loadDataWithBaseURL also fails closed.
    manager.setSource(wrapper, JavaOnlyMap.of("html", "<html></html>", "baseUrl", "https://evil.example/"))
    manager.onAfterUpdateTransaction(wrapper)
    client.onPageStarted(webView, "https://evil.example/", null)
    assertEquals(3, webView.stoppedLoads)
    assertEquals(1, webView.startInjections)

    // Loading a uri source disarms any pending initial data latch.
    manager.setSource(wrapper, JavaOnlyMap.of("html", "<html></html>", "baseUrl", "https://linux.do/"))
    manager.onAfterUpdateTransaction(wrapper)
    manager.setSource(wrapper, JavaOnlyMap.of("uri", "https://linux.do/login"))
    manager.onAfterUpdateTransaction(wrapper)
    client.onPageStarted(webView, "https://linux.do/", null)
    assertEquals(4, webView.stoppedLoads)
    assertEquals(1, webView.startInjections)
  }

  @Test
  fun webMessageListenerDeliversOnlyFromTheCommittedTopFrame() {
    val trustedOrigin = "https://login.example"
    val otherAllowedOrigin = "https://alternate.example"
    WebViewFeatureShadow.listenerAvailable = true
    manager.setAndroidNavigationAllowedOrigins(wrapper, JavaOnlyArray.of(trustedOrigin, otherAllowedOrigin))
    manager.setAndroidBlockAllMainFrameNavigations(wrapper, true)
    manager.setMessagingEnabled(wrapper, true)
    val listener = WebViewCompatShadow.listeners.getValue(webView to "ReactNativeWebView")
    val reply = object : JavaScriptReplyProxy() {
      override fun postMessage(message: String) = error("Unexpected string reply")
      override fun postMessage(arrayBuffer: ByteArray) = error("Unexpected binary reply")
      override fun executeJavaScript(
        script: String,
        callback: WebViewOutcomeReceiver<String, JavaScriptExecutionException>?,
      ) = error("Unexpected JavaScript reply")
    }
    fun receive(data: String, origin: String = trustedOrigin, mainFrame: Boolean = true) {
      listener.onPostMessage(webView, WebMessageCompat(data), Uri.parse(origin), mainFrame, reply)
      shadowOf(Looper.getMainLooper()).idle()
    }

    manager.setSource(wrapper, JavaOnlyMap.of("html", "<html></html>", "baseUrl", "$trustedOrigin/"))
    manager.onAfterUpdateTransaction(wrapper)
    receive("before commit")
    assertTrue(webView.messages.isEmpty())

    client.onPageStarted(webView, "$trustedOrigin/", null)
    receive("trusted frame")
    receive("trusted subframe", mainFrame = false)
    receive("different allowed origin", origin = otherAllowedOrigin)
    receive("unlisted origin", origin = "https://unlisted.example")
    assertEquals(listOf(trustedOrigin to "trusted frame"), webView.messages)

    client.onPageStarted(webView, "$trustedOrigin/next", null)
    receive("retired document")
    assertEquals(listOf(trustedOrigin to "trusted frame"), webView.messages)
  }

  @Test
  fun fallbackPostMessageStopsDeliveringWhenMessagingIsDisabledOrTheViewBecomesLocked() {
    val page = "https://login.example/page"
    webView.loadUrl(page)
    manager.setMessagingEnabled(wrapper, true)
    val bridge = requireNotNull(shadowOf(webView).getJavascriptInterface("ReactNativeWebView"))
    val postMessage = bridge.javaClass.getMethod("postMessage", String::class.java).apply { isAccessible = true }
    fun send(data: String) {
      postMessage.invoke(bridge, data)
      shadowOf(Looper.getMainLooper()).idle()
    }

    send("unlocked")
    manager.setMessagingEnabled(wrapper, false)
    send("messaging disabled")
    manager.setMessagingEnabled(wrapper, true)
    send("enabled again")
    manager.setAndroidNavigationAllowedOrigins(wrapper, JavaOnlyArray.of("https://login.example"))
    send("locked")
    assertEquals(listOf(page to "unlocked", page to "enabled again"), webView.messages)
  }

  @Test
  fun lockedViewWithoutWebMessageListenerDoesNotRegisterFallbackJavascriptInterface() {
    manager.setAndroidNavigationAllowedOrigins(wrapper, JavaOnlyArray.of("https://login.example"))
    manager.setAndroidBlockAllMainFrameNavigations(wrapper, true)
    manager.setMessagingEnabled(wrapper, true)

    assertNull(shadowOf(webView).getJavascriptInterface("ReactNativeWebView"))
  }

  @Test
  fun defaultOffPropsPreserveExistingCreditAuthWebViewBehavior() {
    manager.setAndroidNavigationAllowedOrigins(wrapper, JavaOnlyArray.of("https://credit.linux.do"))

    assertFalse(webView.blocksAllAndroidMainFrameNavigations())
    assertNull(
      client.shouldInterceptRequest(
        webView,
        Request("https://credit.linux.do/pay", mainFrame = true, method = "POST")
      )
    )
    assertEquals(
      403,
      client.shouldInterceptRequest(
        webView,
        Request("https://other.example/pay", mainFrame = true, method = "POST")
      )?.statusCode
    )

    // Multiple same-origin navigations succeed when androidBlockAllMainFrameNavigations is default-off.
    client.onPageStarted(webView, "https://credit.linux.do/step1", null)
    client.onPageFinished(webView, "https://credit.linux.do/step1")
    client.onPageStarted(webView, "https://credit.linux.do/step2", null)
    client.onPageFinished(webView, "https://credit.linux.do/step2")
    assertEquals(0, webView.stoppedLoads)
    assertEquals(2, webView.startInjections)
    assertEquals(2, webView.finishInjections)
    assertEquals(listOf("https://credit.linux.do/step1", "https://credit.linux.do/step2"), finishEvents)

    // Default subframe allowlist (null) falls through to existing allowedOrigins behavior.
    assertFalse(client.shouldOverrideUrlLoading(webView, Request("https://credit.linux.do/sub", mainFrame = false)))
    assertTrue(client.shouldOverrideUrlLoading(webView, Request("https://other.example/sub", mainFrame = false)))
  }

  private data class DataLoad(val baseUrl: String?, val historyUrl: String?)

  private class LockTestWebView(context: ThemedReactContext) : RNCWebView(context) {
    val rootLoads = mutableListOf<String>()
    val dataLoads = mutableListOf<DataLoad>()
    val messages = mutableListOf<Pair<String?, String?>>()
    var stoppedLoads = 0
    var startInjections = 0
    var finishInjections = 0

    override fun isWebMessageListenerSupported(): Boolean = true

    override fun getUrl(): String? = rootLoads.lastOrNull()

    override fun dispatchDirectMessage(data: WritableMap) {
      messages.add(data.getString("url") to data.getString("data"))
    }

    override fun stopLoading() {
      stoppedLoads += 1
    }

    override fun callInjectedJavaScriptBeforeContentLoaded() {
      startInjections += 1
    }

    override fun callInjectedJavaScript() {
      finishInjections += 1
    }

    override fun loadUrl(url: String) {
      rootLoads.add(url)
    }

    override fun loadUrl(url: String, additionalHttpHeaders: MutableMap<String, String>) {
      rootLoads.add(url)
    }

    override fun loadDataWithBaseURL(
      baseUrl: String?,
      data: String,
      mimeType: String?,
      encoding: String?,
      historyUrl: String?,
    ) {
      dataLoads.add(DataLoad(baseUrl, historyUrl))
    }
  }

  @Implements(WebViewFeature::class, isInAndroidSdk = false)
  class WebViewFeatureShadow {
    companion object {
      var listenerAvailable = false

      @JvmStatic
      @Implementation
      fun isFeatureSupported(feature: String): Boolean = listenerAvailable && feature == WebViewFeature.WEB_MESSAGE_LISTENER
    }
  }

  @Implements(WebViewCompat::class, isInAndroidSdk = false)
  class WebViewCompatShadow {
    companion object {
      val listeners = mutableMapOf<Pair<WebView, String>, WebViewCompat.WebMessageListener>()

      @JvmStatic
      @Implementation
      fun addWebMessageListener(
        view: WebView,
        jsObjectName: String,
        allowedOriginRules: Set<String>,
        listener: WebViewCompat.WebMessageListener,
      ) {
        listeners[view to jsObjectName] = listener
      }
    }
  }
}
