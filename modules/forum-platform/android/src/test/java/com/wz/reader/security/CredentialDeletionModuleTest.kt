package com.wz.reader

import android.hardware.biometrics.BiometricManager
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class CredentialDeletionModuleTest {
  @Test
  fun requiresAuthenticationWithOnlyAScreenLock() {
    assertTrue(requiresCredentialDeletionAuth(true) { error("PIN does not depend on the biometric sensor") })
  }

  @Test
  fun requiresAuthenticationWhenBiometricsAreEnrolled() {
    assertTrue(requiresCredentialDeletionAuth(false) { BiometricManager.BIOMETRIC_SUCCESS })
  }

  @Test
  fun allowsConfirmedDeletionWhenNeitherProtectionIsSet() {
    for (status in listOf(BiometricManager.BIOMETRIC_ERROR_NONE_ENROLLED, BiometricManager.BIOMETRIC_ERROR_NO_HARDWARE)) {
      assertFalse(requiresCredentialDeletionAuth(false) { status })
    }
  }

  @Test
  fun retainsTheCredentialOnTemporaryOrUnknownDeviceErrors() {
    for (status in listOf(BiometricManager.BIOMETRIC_ERROR_HW_UNAVAILABLE, -1)) {
      assertThrows(IllegalStateException::class.java) { requiresCredentialDeletionAuth(false) { status } }
    }
    assertThrows(IllegalStateException::class.java) { requiresCredentialDeletionAuth(false) { error("service unavailable") } }
  }
}
