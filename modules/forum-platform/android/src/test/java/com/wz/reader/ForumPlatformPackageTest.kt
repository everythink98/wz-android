package com.wz.reader

import com.facebook.react.bridge.BridgeReactContext
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableMap
import com.facebook.react.internal.featureflags.ReactNativeFeatureFlagsForTests
import com.facebook.react.module.model.ReactModuleInfo
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], manifest = Config.NONE)
class ForumPlatformPackageTest {
  private lateinit var context: BridgeReactContext

  @Before
  fun setUp() {
    ReactNativeFeatureFlagsForTests.setUp()
    context = BridgeReactContext(RuntimeEnvironment.getApplication())
  }

  private fun checkBridgeMethods(owner: Class<*>, module: String) {
    fun requireBridge(name: String, vararg parameters: Class<*>) {
      val method = owner.getDeclaredMethod(name, *parameters)
      assertEquals(Void.TYPE, method.returnType)
      checkNotNull(method.getAnnotation(ReactMethod::class.java)) { "$name is not registered with React Native" }
    }
    val string = String::class.java
    val map = ReadableMap::class.java
    val timeout = Double::class.javaPrimitiveType!!
    val promise = Promise::class.java
    when (module) {
      "NetworkProxyModule" -> {
        requireBridge("readManagedCookieHeader", string, promise)
        requireBridge("clearManagedLoginCookies", string, map, promise)
      }
      "SvgRendererModule" -> {
        requireBridge("renderPoster", string, string, timeout, string, promise)
        requireBridge("fetchSvgDocument", string, map, timeout, string, promise)
        requireBridge("fetchAvatarSvgDocument", string, map, timeout, string, promise)
        requireBridge("cancelSvgRequest", string)
      }
    }
  }

  @Test
  fun registersEachNativeViewWithoutReplacingTheExistingImageView() {
    val registered = ForumPlatformPackage().createViewManagers(context).map { it.getName() }
    assertEquals(
      setOf(
        "WzPreviewRegionImage",
        "WzWebmSticker",
        "WzComposerKeyboardHost",
        "WzSearchHistoryIcon",
        "WzSearchHistoryFrame",
        "WzRetainedTabScene",
      ),
      registered.toSet(),
    )
    assertEquals("each native view has exactly one manager", registered.toSet().size, registered.size)
  }

  @Test
  fun exposesEachExistingBridgeOnceWithoutEagerInitialization() {
    val platform = ForumPlatformPackage()
    val modules = platform.getReactModuleInfoProvider().getReactModuleInfos()
    assertEquals(
      setOf(
        "NetworkProxyModule", "SvgRendererModule", "NewTopicBackgroundModule", "ApkInstallerModule",
        "ForumSearchCustomTabModule", "NotificationDigestModule",
      ),
      modules.keys,
    )
    modules.forEach { (name, info) ->
      assertEquals(name, info.name)
      assertFalse(info.needsEagerInit)
      assertFalse(info.canOverrideExistingModule)
      assertFalse(info.isCxxModule)
      val module = requireNotNull(platform.getModule(name, context))
      try {
        assertEquals(name, module.name)
        assertEquals(info.className, module.javaClass.name)
        assertEquals(ReactModuleInfo.classIsTurboModule(module.javaClass), info.isTurboModule)
        checkBridgeMethods(module.javaClass, name)
      } finally {
        module.invalidate()
      }
    }
    assertNull(platform.getModule("unregistered", context))
  }
}
