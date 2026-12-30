@file:Suppress("INVISIBLE_REFERENCE", "INVISIBLE_MEMBER")

package com.wz.reader

import android.content.Context
import android.content.SharedPreferences
import com.facebook.jni.HybridData
import com.facebook.react.bridge.BridgeReactContext
import expo.modules.kotlin.KotlinInteropModuleRegistry
import expo.modules.kotlin.ModulesProvider
import expo.modules.kotlin.jni.ExpectedType
import expo.modules.kotlin.jni.JNIAsyncFunctionBody
import expo.modules.kotlin.jni.JNIDeallocator
import expo.modules.kotlin.jni.JavaCallback
import expo.modules.kotlin.jni.PromiseImpl
import expo.modules.kotlin.jni.decorators.JSDecoratorsBridgingObject
import expo.modules.kotlin.modules.Module
import java.lang.ref.WeakReference
import java.security.PrivateKey
import java.security.PublicKey
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ExecutionException
import java.util.concurrent.TimeUnit
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements
import org.robolectric.shadow.api.Shadow

@RunWith(RobolectricTestRunner::class)
@Config(
  sdk = [35],
  manifest = Config.NONE,
  shadows = [
    UserApiKeyCryptoBridgeTest.KeyStoreShadow::class,
    UserApiKeyCryptoBridgeTest.HybridDataShadow::class,
    UserApiKeyCryptoBridgeTest.DecoratorShadow::class,
    UserApiKeyCryptoBridgeTest.CallbackShadow::class,
  ],
)
class UserApiKeyCryptoBridgeTest {
  private lateinit var react: BridgeReactContext
  private lateinit var registry: KotlinInteropModuleRegistry
  private lateinit var deallocator: JNIDeallocator
  private lateinit var functions: Map<String, JNIAsyncFunctionBody>
  private lateinit var prefs: SharedPreferences

  @Before
  fun setUp() {
    val application = RuntimeEnvironment.getApplication()
    react = BridgeReactContext(application)
    prefs = application.getSharedPreferences("wz_linuxdo_otp_key_meta", Context.MODE_PRIVATE)
    val provider = object : ModulesProvider {
      override fun getModulesMap(): Map<Class<out Module>, String?> = mapOf(UserApiKeyCryptoModule::class.java to null)
    }
    registry = KotlinInteropModuleRegistry(
      provider,
      expo.modules.core.ModuleRegistry(emptyList(), emptyList()),
      WeakReference(react),
    )
    val app = registry.appContext
    val module = requireNotNull(app.registry.getModuleHolder("UserApiKeyCrypto"))
    deallocator = JNIDeallocator(shouldCreateDestructorThread = false)
    val decorator = JSDecoratorsBridgingObject(deallocator)
    module.definition.functions.forEach { it.attachToJSObject(app, decorator, module.name) }
    functions = Shadow.extract<DecoratorShadow>(decorator).functions.toMap()
  }

  @After
  fun tearDown() {
    if (::deallocator.isInitialized) deallocator.close()
    if (::registry.isInitialized) registry.onDestroy()
  }

  @Test
  fun generatesDecryptsAndDeletesThroughTheExportedPromises() {
    val alias = "${USER_API_KEY_ALIAS_PREFIX}bridge_attempt01"
    val pem = call("generateKeyPair", alias) as String
    val publicKey = parsePemPublicKey(pem)
    assertEquals(2048, publicKey.modulus.bitLength())
    val createdAt = prefs.getLong(alias, 0L)
    assertTrue(createdAt > 0)

    val payload = """{"key":"fixture","nonce":"fixture-nonce"}"""
    val otp = "0123456789abcdef0123456789abcdef"
    val encryptedPayload = encryptToBase64(publicKey, payload.toByteArray(), "RSA/ECB/PKCS1Padding")
    val encryptedOtp = encryptToBase64(publicKey, "$otp\n".toByteArray(), "RSA/ECB/PKCS1Padding")
    val expected = mapOf("payloadJson" to payload, "otp" to otp)
    assertEquals(expected, call("decryptCallback", alias, encryptedPayload, encryptedOtp))
    assertEquals(expected, call("decryptCallback", alias, encryptedPayload, encryptedOtp))
    assertEquals(createdAt, prefs.getLong(alias, 0L))

    assertNull(call("deleteKeyAlias", alias))
    assertTrue(prefs.all.isEmpty())
    assertRejected("decryptCallback", alias, encryptedPayload, encryptedOtp)
  }

  @Test
  fun cleanupRejectsInvalidAgesAndSupportsOmittedNullAndExplicitAges() {
    val expired = "${USER_API_KEY_ALIAS_PREFIX}bridge_expired01"
    val fresh = "${USER_API_KEY_ALIAS_PREFIX}bridge_fresh001"
    val orphan = "${USER_API_KEY_ALIAS_PREFIX}bridge_orphan01"
    call("generateKeyPair", expired)
    call("generateKeyPair", fresh)
    prefs.edit()
      .putLong(expired, System.currentTimeMillis() - 16 * 60 * 1000)
      .putLong(orphan, 1L)
      .apply()
    val before = prefs.all.toMap()

    for (age in listOf(-1.0, Double.NaN, Double.POSITIVE_INFINITY, Double.MAX_VALUE)) {
      assertRejected("cleanupExpiredKeyAliases", age)
      assertEquals(before, prefs.all)
    }
    assertEquals(1, call("cleanupExpiredKeyAliases"))
    assertEquals(mapOf(fresh to before.getValue(fresh)), prefs.all)
    assertEquals(0, call("cleanupExpiredKeyAliases", null))
    assertEquals(1, call("cleanupExpiredKeyAliases", 0.0))
    assertTrue(prefs.all.isEmpty())
  }

  @Test
  fun metadataCanBeReadByANewStoreAndPrunedWithoutRemovingActiveAliases() {
    val store = SharedPrefsUserApiKeyAliasMetadataStore(prefs)
    assertNull(store.getCreatedAt("missing"))
    store.recordCreatedAt("active", 123L)
    store.recordCreatedAt("removed", 456L)
    store.recordCreatedAt("orphan", 789L)
    store.recordCreatedAt("invalid", 0L)
    val reader = SharedPrefsUserApiKeyAliasMetadataStore(prefs)
    assertEquals(123L, reader.getCreatedAt("active"))
    assertNull(reader.getCreatedAt("invalid"))

    reader.remove("removed")
    assertNull(store.getCreatedAt("removed"))
    reader.pruneExcept(setOf("active"))
    assertEquals(mapOf("active" to 123L), prefs.all)
  }

  private fun call(name: String, vararg args: Any?): Any? {
    val callback = JavaCallback(HybridData())
    val result = Shadow.extract<CallbackShadow>(callback).result
    functions.getValue(name).invoke(Array(args.size) { args[it] }, PromiseImpl(callback))
    return result.get(5, TimeUnit.SECONDS)
  }

  private fun assertRejected(name: String, vararg args: Any?) {
    val error = assertThrows(ExecutionException::class.java) { call(name, *args) }
    assertTrue(error.cause is BridgeRejection)
  }

  private class BridgeRejection(code: String?, message: String) : Exception("$code: $message")

  // The JVM uses software RSA while the module still opens its real SharedPreferences store.
  @Implements(className = "com.wz.reader.AndroidKeyStoreUserApiKeyBackend", isInAndroidSdk = false)
  class KeyStoreShadow {
    private val backend = UserApiKeyCryptoModuleTest.FakeKeyBackend()

    @Implementation
    fun generateRsaKeyPair(alias: String, createdAtMs: Long): PublicKey = backend.generateRsaKeyPair(alias, createdAtMs)

    @Implementation
    fun getPrivateKey(alias: String): PrivateKey? = backend.getPrivateKey(alias)

    @Implementation
    fun getCreatedAtMs(alias: String): Long? = backend.getCreatedAtMs(alias)

    @Implementation
    fun listAliases(): List<String> = backend.listAliases()

    @Implementation
    fun deleteAlias(alias: String) = backend.deleteAlias(alias)
  }

  @Implements(HybridData::class, isInAndroidSdk = false)
  class HybridDataShadow {
    companion object {
      @JvmStatic
      @Implementation
      fun __staticInitializer__() = Unit
    }

    // The real constructor registers a GC destructor that calls fbjni independently of resetNative().
    @Implementation
    fun __constructor__() = Unit

    @Implementation
    fun resetNative() = Unit
  }

  // Capture JNI calls so Expo's Kotlin argument conversion and dispatch still run on the JVM.
  @Implements(JSDecoratorsBridgingObject::class, isInAndroidSdk = false)
  class DecoratorShadow {
    val functions = mutableMapOf<String, JNIAsyncFunctionBody>()

    @Implementation
    fun initHybrid() = HybridData()

    @Implementation
    fun registerAsyncFunction(
      name: String,
      takesOwner: Boolean,
      enumerable: Boolean,
      desiredTypes: Array<ExpectedType>,
      body: JNIAsyncFunctionBody,
    ) {
      functions[name] = body
    }
  }

  @Implements(JavaCallback::class, isInAndroidSdk = false)
  class CallbackShadow {
    val result = CompletableFuture<Any?>()

    @Implementation
    fun invokeNative() {
      result.complete(null)
    }

    @Implementation
    fun invokeNative(value: String) {
      result.complete(value)
    }

    @Implementation
    fun invokeNative(value: Int) {
      result.complete(value)
    }

    @Implementation
    fun invokeNative(value: Map<String, Any?>) {
      result.complete(value)
    }

    @Implementation
    fun invokeNative(code: String?, message: String) {
      result.completeExceptionally(BridgeRejection(code, message))
    }
  }
}
