package com.wz.reader

import android.app.Activity
import android.content.res.Resources
import android.view.WindowInsets
import android.widget.FrameLayout
import androidx.core.graphics.Insets
import androidx.core.view.WindowInsetsAnimationCompat
import androidx.core.view.WindowInsetsCompat
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.BridgeReactContext
import com.facebook.react.bridge.JavaOnlyArray
import com.facebook.react.bridge.JavaOnlyMap
import com.facebook.react.bridge.JavaScriptModule
import com.facebook.react.bridge.WritableArray
import com.facebook.react.bridge.WritableMap
import com.facebook.react.internal.featureflags.ReactNativeFeatureFlagsForTests
import com.facebook.react.uimanager.DisplayMetricsHolder
import com.facebook.react.uimanager.ThemedReactContext
import com.facebook.react.uimanager.events.Event
import com.facebook.react.uimanager.events.RCTEventEmitter
import com.facebook.react.views.view.ReactViewGroup
import com.reactnativekeyboardcontroller.listeners.KeyboardAnimationCallback
import com.reactnativekeyboardcontroller.listeners.KeyboardAnimationCallbackConfig
import java.lang.reflect.Proxy
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.android.controller.ActivityController
import org.robolectric.annotation.Config
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], manifest = Config.NONE, shadows = [ComposerKeyboardTest.ArgumentsShadow::class, ComposerKeyboardTest.DispatchShadow::class])
class ComposerKeyboardTest {
  private lateinit var activity: ActivityController<Activity>
  private lateinit var callback: KeyboardAnimationCallback
  private var windowHeight = 0
  private val ime = WindowInsetsCompat.Type.ime()
  private val animation = WindowInsetsAnimationCompat(ime, null, 250)
  private fun insets(height: Int) = WindowInsetsCompat.Builder()
    .setInsets(ime, Insets.of(0, 0, 0, height)).setVisible(ime, height > 0)
    .setInsets(WindowInsetsCompat.Type.navigationBars(), Insets.of(0, 0, 0, 24)).build()

  @Before fun setUp() {
    ReactNativeFeatureFlagsForTests.setUp()
    val app = RuntimeEnvironment.getApplication()
    DisplayMetricsHolder.initDisplayMetricsIfNotInitialized(app)
    activity = Robolectric.buildActivity(Activity::class.java).setup().visible()
    val react = object : BridgeReactContext(app) {
      override fun <T : JavaScriptModule> getJSModule(type: Class<T>): T =
        requireNotNull(type.cast(Proxy.newProxyInstance(type.classLoader, arrayOf(type)) { _, _, _ -> null }))
    }
    val themed = ThemedReactContext(react, activity.get(), "KeyboardProof", 1)
    val window = object : FrameLayout(themed) {
      override fun getRootWindowInsets(): WindowInsets = requireNotNull(insets(windowHeight).toWindowInsets())
    }
    val receiver = ReactViewGroup(themed).apply { id = 7 }
    window.addView(receiver)
    activity.get().setContentView(window)
    callback = KeyboardAnimationCallback(receiver, window, themed, KeyboardAnimationCallbackConfig(
      persistentInsetTypes = WindowInsetsCompat.Type.systemBars(), deferredInsetTypes = ime, hasTranslucentNavigationBar = true
    ))
    DispatchShadow.frames.clear()
  }

  @After fun tearDown() {
    callback.destroy()
    activity.pause().stop().destroy()
  }

  private fun start(height: Int) {
    windowHeight = height
    callback.onStart(animation, WindowInsetsAnimationCompat.BoundsCompat(Insets.NONE, Insets.of(0, 0, 0, 336)))
  }

  @Test fun publishesTheCurrentFrameBeforeSettlingAtTheActualWindowHeight() {
    start(336)
    assertTrue(DispatchShadow.frames.isEmpty())
    callback.onProgress(insets(140), listOf(animation))
    callback.onEnd(animation)
    assertEquals(listOf("topKeyboardMoveStart" to 336, "topKeyboardMove" to 140, "topKeyboardMoveEnd" to 336), DispatchShadow.frames)

    DispatchShadow.frames.clear()
    start(0)
    callback.onProgress(insets(76), listOf(animation))
    callback.onEnd(animation)
    assertEquals(listOf("topKeyboardMoveStart" to 0, "topKeyboardMove" to 76, "topKeyboardMoveEnd" to 0), DispatchShadow.frames)
  }

  @Test fun ignoresTheSuspendedWindowAndResynchronizesAfterAnInterruptedHide() {
    callback.syncKeyboardPosition(336.0, true)
    DispatchShadow.frames.clear()
    start(0)
    callback.suspend(true)
    callback.onProgress(insets(140), listOf(animation))
    callback.onEnd(animation)
    assertTrue(DispatchShadow.frames.isEmpty())
    callback.suspend(false)
    callback.syncKeyboardPosition()
    assertEquals(listOf("topKeyboardMove" to 0, "topKeyboardMoveEnd" to 0), DispatchShadow.frames)
    DispatchShadow.frames.clear()
    windowHeight = 280
    callback.syncKeyboardPosition()
    assertEquals(listOf("topKeyboardMove" to 280, "topKeyboardMoveEnd" to 280), DispatchShadow.frames)
  }

  @Implements(Arguments::class)
  class ArgumentsShadow {
    companion object {
      @JvmStatic @Implementation fun createMap(): WritableMap = JavaOnlyMap()
      @JvmStatic @Implementation fun createArray(): WritableArray = JavaOnlyArray()
    }
  }

  // Observe the same RN event name and payload that the library delivers to its JS hook.
  @Implements(className = "com.reactnativekeyboardcontroller.extensions.ThemedReactContextKt", isInAndroidSdk = false)
  class DispatchShadow {
    companion object {
      val frames = mutableListOf<Pair<String, Int>>()
      @JvmStatic @Implementation fun dispatchEvent(context: ThemedReactContext?, viewId: Int, event: Event<*>) {
        event.dispatch(object : RCTEventEmitter {
          override fun receiveEvent(targetTag: Int, eventName: String, params: WritableMap?) {
            val height = requireNotNull(params).getDouble("height") * Resources.getSystem().displayMetrics.density
            frames.add(eventName to Math.round(height).toInt())
          }
        })
      }
    }
  }
}
