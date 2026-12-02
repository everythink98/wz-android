package com.wz.reader

import android.app.Activity
import android.app.KeyguardManager
import android.hardware.biometrics.BiometricManager
import android.hardware.biometrics.BiometricPrompt
import android.os.Build
import android.os.CancellationSignal
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

internal fun requiresCredentialDeletionAuth(secureLock: Boolean, checkBiometrics: () -> Int): Boolean {
  if (secureLock) return true
  return when (checkBiometrics()) {
    BiometricManager.BIOMETRIC_SUCCESS -> true
    BiometricManager.BIOMETRIC_ERROR_NONE_ENROLLED, BiometricManager.BIOMETRIC_ERROR_NO_HARDWARE -> false
    else -> throw IllegalStateException("暂时无法确认设备的认证设置，请稍后重试。")
  }
}

class CredentialDeletionModule : Module() {
  private var active: CancellationSignal? = null

  override fun definition() = ModuleDefinition {
    Name("CredentialDeletion")
    OnActivityDestroys { active?.cancel() }
    OnDestroy { active?.cancel() }
    AsyncFunction("authorize") Coroutine { ->
      withContext(Dispatchers.Main.immediate) {
        val activity = requireNotNull(appContext.currentActivity) { "当前页面不可用。" }
        check(!activity.isFinishing && !activity.isDestroyed) { "当前页面不可用。" }
        val keyguard = requireNotNull(activity.getSystemService(KeyguardManager::class.java)) { "无法读取屏幕锁定设置。" }
        if (!requiresCredentialDeletionAuth(keyguard.isDeviceSecure) { biometricStatus(activity) }) return@withContext
        check(active == null) { "请先完成当前身份认证。" }
        val signal = CancellationSignal()
        active = signal
        try {
          prompt(activity, signal)
        } finally {
          active = null
        }
      }
    }
  }

  @Suppress("DEPRECATION")
  private fun biometricStatus(activity: Activity): Int {
    val manager = requireNotNull(activity.getSystemService(BiometricManager::class.java)) { "无法读取生物识别设置。" }
    return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      manager.canAuthenticate(BiometricManager.Authenticators.BIOMETRIC_STRONG)
    } else {
      manager.canAuthenticate()
    }
  }

  @Suppress("DEPRECATION")
  private suspend fun prompt(activity: Activity, signal: CancellationSignal) {
    val builder = BiometricPrompt.Builder(activity).setTitle("删除此站保存的账号密码")
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      builder.setAllowedAuthenticators(
        BiometricManager.Authenticators.BIOMETRIC_STRONG or BiometricManager.Authenticators.DEVICE_CREDENTIAL
      )
    } else {
      builder.setDeviceCredentialAllowed(true)
    }
    suspendCancellableCoroutine<Unit> { continuation ->
      continuation.invokeOnCancellation { signal.cancel() }
      builder.build().authenticate(signal, activity.mainExecutor, object : BiometricPrompt.AuthenticationCallback() {
        override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
          if (continuation.isActive) {
            if (signal.isCanceled || activity.isFinishing || activity.isDestroyed) {
              continuation.resumeWithException(IllegalStateException("身份认证已取消。"))
            } else {
              continuation.resume(Unit)
            }
          }
        }

        override fun onAuthenticationError(code: Int, message: CharSequence) {
          if (continuation.isActive) continuation.resumeWithException(IllegalStateException(message.toString()))
        }
      })
    }
  }
}
