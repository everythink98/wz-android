package com.wz.reader

import android.content.Context
import android.os.Looper
import android.webkit.WebSettings
import android.webkit.WebView
import com.bumptech.glide.Priority
import com.bumptech.glide.load.Options
import com.bumptech.glide.load.data.DataFetcher
import com.facebook.react.bridge.BridgeReactContext
import com.facebook.react.internal.featureflags.ReactNativeFeatureFlagsForTests
import com.yuetan.net.WebViewCapabilities
import expo.modules.image.okhttp.GlideUrlWrapper
import expo.modules.image.records.SourceMap
import java.io.IOException
import java.io.InputStream
import java.util.concurrent.CountDownLatch
import java.util.concurrent.ExecutionException
import java.util.concurrent.Executor
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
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

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], manifest = Config.NONE, shadows = [NetworkUserAgentTest.UserAgentSettings::class])
@LooperMode(LooperMode.Mode.PAUSED)
class NetworkUserAgentTest {
  private var previousHttpAgent: String? = null

  private fun observe(vararg samples: Int): Int {
    val readings = samples.iterator()
    return WebViewCapabilities.consensus { readings.nextInt() }
  }

  @Test fun providerConsensusPreservesAnObservedAbsenceAndRejectsDisagreement() {
    for (alps in listOf(0, 8, 16)) for (groups in listOf(0, 32, 64)) {
      for (other in 0..7) for (padding in listOf(0, 128)) {
        val value = alps or groups or other or padding
        assertEquals(value, observe(value, value, value))
        assertEquals(value, WebViewCapabilities.preferences(value))
        for (changed in listOf(4, 8, 16, 32, 64, 128)) {
          assertEquals(WebViewCapabilities.UNKNOWN, observe(value, value xor changed, value))
        }
      }
    }
    for (value in listOf(-1, 8 or 16, 32 or 64, 128 or 256, 512, Int.MAX_VALUE)) {
      assertEquals(WebViewCapabilities.UNKNOWN, observe(value))
      assertEquals(0, WebViewCapabilities.preferences(value))
    }
  }

  @Test fun longRandomOffersCannotDecidePaddingOrHideOtherDisagreements() {
    val base = 2 or 8 or 32
    val large = base or 256
    for (confirmed in listOf(base, base or 128)) {
      assertEquals(confirmed, observe(large, confirmed, large, confirmed, large, confirmed))
      assertEquals(WebViewCapabilities.UNKNOWN, observe(large, confirmed, large xor 8))
      assertEquals(WebViewCapabilities.UNKNOWN, observe(confirmed, large, confirmed xor 128))
      assertEquals(WebViewCapabilities.UNKNOWN, observe(confirmed, confirmed, large, -1))
    }
    var count = 0
    val provisional = WebViewCapabilities.consensus {
      check(++count <= 32)
      if (count <= 2) base or 128 else large
    }
    assertEquals(32, count)
    assertEquals(base, WebViewCapabilities.preferences(provisional))
    val storage = RuntimeEnvironment.getApplication().getSharedPreferences("partial-provider", Context.MODE_PRIVATE)
    val cache = WebViewCapabilityCache(storage, "webview")
    cache.save(provisional)
    assertEquals(WebViewCapabilities.UNKNOWN, cache.read())
  }

  @Test fun oldProviderRecordMustBeRemeasuredEvenWhenThePackageAndVersionAreUnchanged() {
    val storage = RuntimeEnvironment.getApplication().getSharedPreferences("provider-upgrade", Context.MODE_PRIVATE)
    val provider = "webview/138/36/36/191"
    val cache = WebViewCapabilityCache(storage, provider)
    for (old in listOf(provider, "v2/$provider", "v3/$provider")) {
      storage.edit().putString("provider", old).putInt("options", 2).apply()
      assertEquals(WebViewCapabilities.UNKNOWN, cache.read())
    }
    cache.save(observe(6, 2, 6))
    assertEquals(WebViewCapabilities.UNKNOWN, cache.read())
    val observed = 6 or 8 or 32 or 128
    cache.save(observe(observed, observed, observed))
    assertEquals(observed, WebViewCapabilityCache(storage, provider).read())
    assertEquals(WebViewCapabilities.UNKNOWN, WebViewCapabilityCache(storage, "webview/158/37/36/191").read())
    for (invalid in listOf(8 or 16, 32 or 64, 256, 512, -1)) {
      storage.edit().putInt("options", invalid).apply()
      assertEquals(WebViewCapabilities.UNKNOWN, cache.read())
    }
    storage.edit().putString("options", "damaged").apply()
    assertEquals(WebViewCapabilities.UNKNOWN, cache.read())
    cache.save(1)
    assertEquals(1, WebViewCapabilityCache(storage, provider).read())
  }

  @Test fun lastSampleCanConfirmOrInvalidateTheEntireForegroundObservation() {
    val base = 2 or 32
    val large = base or 256
    val storage = RuntimeEnvironment.getApplication().getSharedPreferences("last-sample", Context.MODE_PRIVATE)
    val cache = WebViewCapabilityCache(storage, "provider")
    val before = storage.all
    val oversized = observe(*IntArray(32) { large })
    assertEquals(base, WebViewCapabilities.preferences(oversized))
    cache.save(oversized)
    assertEquals(before, storage.all)
    val confirmed = base or 128
    val samples = IntArray(32) { if (it < 29) large else confirmed }
    assertEquals(confirmed, observe(*samples))
    for (conflict in listOf(base, confirmed xor 4, large xor 2)) {
      samples[31] = conflict
      val result = observe(*samples)
      assertEquals(WebViewCapabilities.UNKNOWN, result)
      cache.save(result)
      assertEquals(before, storage.all)
    }
  }

  @Test fun concurrentCloseAndOwnerReplacementDiscardAlreadyPostedObservations() {
    val main = shadowOf(Looper.getMainLooper())
    val callbacks = mutableListOf<String>()
    val executor = java.util.concurrent.Executors.newFixedThreadPool(2)
    try {
      val first = org.robolectric.Robolectric.buildActivity(android.app.Activity::class.java).setup()
      // Inline measurement on the main thread posts an inconclusive result.
      // Hold the looper until both close calls have returned.
      val old = WebViewCapabilities.observe(first.get(), Executor(Runnable::run)) { callbacks.add("old") }
      val start = CountDownLatch(1)
      val closing = List(2) { executor.submit { start.await(); old.close() } }
      start.countDown()
      closing.forEach { it.get(2, TimeUnit.SECONDS) }
      first.pause().stop().destroy()
      val next = org.robolectric.Robolectric.buildActivity(android.app.Activity::class.java).setup()
      WebViewCapabilities.observe(next.get(), Executor(Runnable::run)) { callbacks.add("current") }.use {
        main.idle()
        assertEquals(listOf("current"), callbacks)
      }
      next.pause().stop().destroy()
    } finally { executor.shutdownNow() }
  }

  @Test fun providerObservationWaitsForSharedStartupAndSkipsPausedActivities() {
    val provider = WebViewStartup()
    val ready = provider.start {}
    val tasks = ArrayDeque<Runnable>()
    val main = Executor { tasks.addLast(it) }
    val observed = mutableListOf<String>()
    val paused = afterWebViewStartup(ready, main) { observed.add("paused") }
    assertThrows(TimeoutException::class.java) { ready.get(1, TimeUnit.MILLISECONDS) }
    val second = provider.start { error("startup already pending") }
    afterWebViewStartup(second, main) { observed.add("foreground") }
    assertTrue(tasks.isEmpty())
    ready.complete(Unit)
    paused.cancel(false)
    while (tasks.isNotEmpty()) tasks.removeFirst().run()
    assertEquals(listOf("foreground"), observed)
    assertSame(ready, provider.start { error("already initialized") })
  }

  @Test fun failedStartupCannotCreateAnObserverOrPoisonTheNextAttempt() {
    val provider = WebViewStartup()
    val ready = provider.start {}
    var calls = 0
    afterWebViewStartup(ready, Executor(Runnable::run)) { calls++ }
    ready.completeExceptionally(IllegalStateException("provider unavailable"))
    assertEquals(0, calls)
    val retry = provider.start { it.complete(Unit) }
    afterWebViewStartup(retry, Executor(Runnable::run)) { calls++ }
    assertEquals(1, calls)
  }

  @Implements(WebView::class)
  class MissingProvider {
    companion object {
      val error = IllegalStateException("fixture provider unavailable")
      @JvmStatic @Implementation fun getWebViewClassLoader(): ClassLoader = throw error
    }
  }

  @Test @Config(shadows = [MissingProvider::class])
  fun asynchronousProviderFailureReachesTheStartupWaiter() {
    val ready = startForumWebView(RuntimeEnvironment.getApplication())
    val failure = assertThrows(ExecutionException::class.java) { ready.get(2, TimeUnit.SECONDS) }
    assertSame(MissingProvider.error, failure.cause)
  }

  @Test fun providerDispatchReportsMissingClassesButPropagatesFatalErrors() {
    val provider = WebViewStartup()
    val missing = NoClassDefFoundError("fixture provider")
    val failed = provider.start { throw missing }
    assertSame(missing, assertThrows(ExecutionException::class.java) { failed.get(1, TimeUnit.SECONDS) }.cause)
    val fatal = object : VirtualMachineError() {}
    try {
      assertSame(fatal, assertThrows(VirtualMachineError::class.java) { provider.start { throw fatal } })
    } finally {
      provider.current()?.cancel(false)
    }
  }

  @Test fun missingProviderCallbackExpiresOnlyTheSharedAttemptAndAllowsExplicitRetry() {
    val provider = WebViewStartup(timeoutMs = 200)
    var attempts = 0
    fun start() = provider.start { attempts++ }
    val first = start()
    assertSame(first, start())
    val failure = assertThrows(ExecutionException::class.java) { first.get(2, TimeUnit.SECONDS) }
    assertTrue(failure.cause is TimeoutException)
    assertEquals(1, attempts)
    val retry = start()
    assertEquals(2, attempts)
    assertFalse(first.complete(Unit))
    assertSame(retry, provider.current())
    assertTrue(retry.complete(Unit))
    assertSame(retry, start())
    assertEquals(2, attempts)
  }

  @Before fun setUp() {
    previousHttpAgent = System.getProperty("http.agent")
    System.setProperty("http.agent", SYSTEM_IDENTITY)
    UserAgentSettings.calls.set(0)
    UserAgentSettings.failure = null
    UserAgentSettings.value = "provider identity"
    ReactNativeFeatureFlagsForTests.setUp()
  }

  @After fun tearDown() {
    if (previousHttpAgent == null) System.clearProperty("http.agent")
    else System.setProperty("http.agent", previousHttpAgent!!)
    UserAgentSettings.failure = null
    shadowOf(Looper.getMainLooper()).idle()
  }

  @Test fun expoImageModelsUseTheProviderWithoutReplacingExplicitIdentities() {
    fun expectIdentity(cached: Boolean, wrapped: Boolean, headers: Map<String, String>, expected: String) {
      val read = readImage(headers, cached, wrapped)
      assertNull(read.error)
      assertEquals(expected, read.request!!.header("User-Agent"))
      assertEquals(if (expected == "provider identity") 1 else 0, read.providerReads)
      assertNull(read.request.header(FORUM_MEDIA_SOURCE_HEADER))
    }

    val media = mapOf(FORUM_MEDIA_SOURCE_HEADER.lowercase() to "nodeseek")
    expectIdentity(false, false, media, "provider identity")
    expectIdentity(true, true, media, "provider identity")
    expectIdentity(false, true, media + ("user-agent" to "saved browser identity"), "saved browser identity")
    // Even a value equal to Glide's default can be an explicit user choice.
    expectIdentity(true, false, media + ("User-Agent" to SYSTEM_IDENTITY), SYSTEM_IDENTITY)
    expectIdentity(false, true, emptyMap(), SYSTEM_IDENTITY)
  }

  @Test fun expoImageProviderFailureReachesTheConsumerWithoutTransport() {
    val failure = IllegalStateException("provider unavailable")
    val read = readImage(mapOf(FORUM_MEDIA_SOURCE_HEADER to "nodeseek"), true, true, failure)
    assertNull(read.request)
    assertEquals(1, read.providerReads)
    assertTrue(read.error is IOException)
    assertSame(failure, read.error!!.cause)
  }

  @Test fun bridgeRejectsProviderFailuresRetriesAndResolvesTheCachedIdentity() {
    val module = NetworkProxyModule(BridgeReactContext(RuntimeEnvironment.getApplication()))
    try {
      assertFalse(module.constants.orEmpty().containsKey("defaultWebViewUserAgent"))
      assertEquals(0, UserAgentSettings.calls.get())
      UserAgentSettings.failure = AssertionError("provider unavailable")
      val failure = callBridge(module)
      assertEquals("reject", failure.method)
      assertEquals("E_DEFAULT_USER_AGENT", failure.arguments.first())
      UserAgentSettings.failure = null
      UserAgentSettings.value = " "
      val blank = callBridge(module)
      assertEquals("reject", blank.method)
      assertEquals("E_DEFAULT_USER_AGENT", blank.arguments.first())
      UserAgentSettings.value = "  provider   identity  "
      repeat(2) {
        val result = callBridge(module)
        assertEquals("resolve", result.method)
        assertEquals(listOf("provider identity"), result.arguments)
      }
      assertEquals(3, UserAgentSettings.calls.get())
    } finally {
      module.invalidate()
    }
    val invalidated = callBridge(module)
    assertEquals("reject", invalidated.method)
    assertEquals("E_DEFAULT_USER_AGENT", invalidated.arguments.first())
    assertEquals(3, UserAgentSettings.calls.get())
  }

  private data class ImageRead(val request: Request?, val error: Exception?, val providerReads: Int)

  private fun readImage(
    headers: Map<String, String>,
    cached: Boolean,
    wrapped: Boolean,
    providerFailure: Exception? = null
  ): ImageRead {
    val received = AtomicReference<Request?>()
    val failure = AtomicReference<Exception?>()
    val done = CountDownLatch(1)
    val reads = AtomicInteger()
    val client = OkHttpClient.Builder()
      .addInterceptor(ForumMediaRequestInterceptor(defaultUserAgent = {
        reads.incrementAndGet()
        if (providerFailure != null) throw providerFailure
        "provider identity"
      }))
      .addInterceptor { chain ->
        received.set(chain.request())
        Response.Builder().request(chain.request()).protocol(Protocol.HTTP_1_1)
          .code(200).message("OK").body("image".toResponseBody()).build()
      }.build()
    val source = SourceMap(
      uri = "https://www.nodeseek.com/image.png",
      headers = headers,
      cacheKey = if (cached) "media-session:image" else null
    )
    val model = source.createGlideModelProvider(RuntimeEnvironment.getApplication())!!.getGlideModel() as GlideUrlWrapper
    val load = if (wrapped) CloseSafeGlideUrlWrapperLoader(client) { _, _, _, _ -> }
      .buildLoadData(model, 10, 10, Options())
    else CloseSafeGlideUrlLoader(client).buildLoadData(model.glideUrl, 10, 10, Options())
    val fetcher = requireNotNull(load).fetcher
    try {
      fetcher.loadData(Priority.NORMAL, object : DataFetcher.DataCallback<InputStream> {
        override fun onDataReady(data: InputStream?) {
          done.countDown()
        }
        override fun onLoadFailed(error: Exception) {
          failure.set(error)
          done.countDown()
        }
      })
      assertTrue("Glide must settle its consumer", done.await(5, TimeUnit.SECONDS))
      return ImageRead(received.get(), failure.get(), reads.get())
    } finally {
      fetcher.cleanup()
      client.dispatcher.executorService.shutdownNow()
      client.connectionPool.evictAll()
    }
  }

  private data class BridgeResult(val method: String, val arguments: List<Any?>)

  private fun callBridge(module: NetworkProxyModule): BridgeResult {
    val done = CountDownLatch(1)
    val result = AtomicReference<BridgeResult>()
    val calls = AtomicInteger()
    val promise = observePromise { method, args ->
      if (method == "resolve" || method == "reject") {
        calls.incrementAndGet()
        result.set(BridgeResult(method, args))
        done.countDown()
      }
    }
    module.getDefaultWebViewUserAgent(promise)
    val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5)
    while (!done.await(5, TimeUnit.MILLISECONDS) && System.nanoTime() < deadline) shadowOf(Looper.getMainLooper()).idle()
    assertEquals("the Promise must settle exactly once", 1, calls.get())
    return result.get()
  }

  @Implements(WebSettings::class)
  class UserAgentSettings {
    companion object {
      val calls = AtomicInteger()
      var value = "provider identity"
      var failure: AssertionError? = null

      @JvmStatic @Implementation fun getDefaultUserAgent(context: Context): String {
        assertSame(Looper.getMainLooper(), Looper.myLooper())
        calls.incrementAndGet()
        failure?.let { throw it }
        return value
      }
    }
  }

  companion object {
    private const val SYSTEM_IDENTITY = "Dalvik/system-identity"
  }
}
