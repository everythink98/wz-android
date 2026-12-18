package com.wz.reader

import com.facebook.react.bridge.BridgeReactContext
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableMap
import com.facebook.react.internal.featureflags.ReactNativeFeatureFlagsForTests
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

  @Test
  fun networkAndSvgModulesRegisterLazilyWithTheirRequiredBridgeMethods() {
    val packages = listOf(
      NetworkProxyPackage() to NetworkProxyModule::class.java,
      SvgRendererPackage() to SvgRendererModule::class.java
    )
    for ((pkg, module) in packages) {
      val modules = pkg.getReactModuleInfoProvider().getReactModuleInfos()
      assertEquals(setOf(module.simpleName), modules.keys)
      val info = modules.getValue(module.simpleName)
      assertEquals(module.simpleName, info.name)
      assertEquals(module.name, info.className)
      assertFalse(info.needsEagerInit)
      assertNull(pkg.getModule("unregistered", context))
      val instance = requireNotNull(pkg.getModule(info.name, context))
      try {
        assertEquals(module, instance.javaClass)
        assertEquals(info.name, instance.name)
      } finally {
        instance.invalidate()
      }
    }
    fun requireBridge(owner: Class<*>, name: String, vararg parameters: Class<*>) {
      val method = owner.getDeclaredMethod(name, *parameters)
      assertEquals(Void.TYPE, method.returnType)
      checkNotNull(method.getAnnotation(ReactMethod::class.java)) { "$name is not registered with React Native" }
    }
    val string = String::class.java
    val map = ReadableMap::class.java
    val timeout = Double::class.javaPrimitiveType!!
    val promise = Promise::class.java
    requireBridge(NetworkProxyModule::class.java, "readManagedCookieHeader", string, promise)
    requireBridge(NetworkProxyModule::class.java, "clearManagedLoginCookies", string, map, promise)
    requireBridge(SvgRendererModule::class.java, "renderPoster", string, string, timeout, string, promise)
    requireBridge(SvgRendererModule::class.java, "fetchSvgDocument", string, map, timeout, string, promise)
    requireBridge(SvgRendererModule::class.java, "fetchAvatarSvgDocument", string, map, timeout, string, promise)
    requireBridge(SvgRendererModule::class.java, "cancelSvgRequest", string)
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
      setOf("NewTopicBackgroundModule", "ApkInstallerModule", "ForumSearchCustomTabModule", "NotificationDigestModule"),
      modules.keys,
    )
    modules.forEach { (name, info) ->
      assertEquals(name, info.name)
      assertEquals("com.wz.reader.$name", info.className)
      assertFalse(info.needsEagerInit)
      assertFalse(info.canOverrideExistingModule)
      assertFalse(info.isCxxModule)
      assertFalse(info.isTurboModule)
      val module = requireNotNull(platform.getModule(name, context))
      try {
        assertEquals(name, module.name)
        assertEquals(info.className, module.javaClass.name)
      } finally {
        module.invalidate()
      }
    }
    assertNull(platform.getModule("unregistered", context))
  }
}
