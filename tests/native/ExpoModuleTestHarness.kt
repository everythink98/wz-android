package com.wz.reader

import android.app.Activity
import android.content.Intent
import android.os.Looper
import com.facebook.react.bridge.BridgeReactContext
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.ModuleHolder
import expo.modules.kotlin.ModulesProvider
import expo.modules.kotlin.events.EventName
import expo.modules.kotlin.events.OnActivityResultPayload
import expo.modules.kotlin.modules.Module
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import java.lang.ref.WeakReference

internal class ExpoModuleTestHarness<T : Module>(
    module: T,
    private val currentActivity: () -> Activity,
) {
    val reactContext: BridgeReactContext = object : BridgeReactContext(RuntimeEnvironment.getApplication()) {
        override fun getCurrentActivity(): Activity = currentActivity()
    }
    val appContext: AppContext = AppContext(
        object : ModulesProvider {
            override fun getModulesMap(): Map<Class<out Module>, String?> = emptyMap()
        },
        expo.modules.core.ModuleRegistry(emptyList(), emptyList()),
        WeakReference(reactContext)
    )
    val holder: ModuleHolder<T>

    init {
        appContext.registry.register(module, null)
        holder = requireNotNull(appContext.registry.getModuleHolder(module))
        appContext.onCreate()
    }

    fun deliverActivityResult(requestCode: Int, resultCode: Int, intent: Intent? = null) {
        holder.post(EventName.ON_ACTIVITY_RESULT, currentActivity(), OnActivityResultPayload(requestCode, resultCode, intent))
    }

    fun tearDown() {
        // Expo's Kotlin-internal lifecycle entry is name-mangled between build variants.
        AppContext::class.java.declaredMethods.single {
            it.name.startsWith("onDestroy") && it.parameterCount == 0
        }.apply { isAccessible = true }.invoke(appContext)
        shadowOf(Looper.getMainLooper()).idle()
        currentActivity().finish()
    }
}
