package com.wz.reader

import java.security.KeyFactory
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.PrivateKey
import java.security.PublicKey
import java.security.interfaces.RSAPublicKey
import java.security.spec.X509EncodedKeySpec
import java.util.Base64
import javax.crypto.Cipher
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class UserApiKeyCryptoModuleTest {
  internal class FakeKeyBackend : UserApiKeyBackend {
    data class StoredEntry(val keyPair: KeyPair, val createdAtMs: Long?)

    val entries = LinkedHashMap<String, StoredEntry>()

    override fun generateRsaKeyPair(alias: String, createdAtMs: Long): PublicKey {
      val generator = KeyPairGenerator.getInstance("RSA")
      generator.initialize(2048)
      val pair = generator.generateKeyPair()
      entries[alias] = StoredEntry(pair, createdAtMs)
      return pair.public
    }

    override fun getPrivateKey(alias: String): PrivateKey? = entries[alias]?.keyPair?.private

    override fun getCreatedAtMs(alias: String): Long? = entries[alias]?.createdAtMs

    override fun listAliases(): List<String> = entries.keys.toList()

    override fun deleteAlias(alias: String) {
      entries.remove(alias)
    }

    fun putRawEntry(alias: String, createdAtMs: Long?) {
      val generator = KeyPairGenerator.getInstance("RSA")
      generator.initialize(2048)
      entries[alias] = StoredEntry(generator.generateKeyPair(), createdAtMs)
    }
  }

  private class FakeMetadataStore : UserApiKeyAliasMetadataStore {
    val timestamps = LinkedHashMap<String, Long>()

    override fun recordCreatedAt(alias: String, createdAtMs: Long) {
      timestamps[alias] = createdAtMs
    }

    override fun getCreatedAt(alias: String): Long? = timestamps[alias]

    override fun remove(alias: String) {
      timestamps.remove(alias)
    }

    override fun pruneExcept(activeAliases: Set<String>) {
      timestamps.keys.retainAll(activeAliases)
    }
  }

  @Test
  fun generates2048BitRsaKeyPairAndExportsValidSpkiPem() {
    val backend = FakeKeyBackend()
    val metadata = FakeMetadataStore()
    val store = UserApiKeyCryptoStore(backend, metadata) { 1_700_000_000_000L }

    val alias = "${USER_API_KEY_ALIAS_PREFIX}attempt_0001"
    val pem = store.generateKeyPair(alias)
    val rsaPublicKey = parsePemPublicKey(pem)

    assertEquals(2048, rsaPublicKey.modulus.bitLength())
    assertTrue(backend.entries.containsKey(alias))
    assertEquals(1_700_000_000_000L, metadata.timestamps[alias])
  }

  @Test
  fun decryptCallbackIsStrictlyReadOnlyUntilExplicitDelete() {
    val backend = FakeKeyBackend()
    val metadata = FakeMetadataStore()
    val store = UserApiKeyCryptoStore(backend, metadata) { 1_700_000_000_000L }

    val alias = "${USER_API_KEY_ALIAS_PREFIX}attempt_0002"
    val publicKey = parsePemPublicKey(store.generateKeyPair(alias))

    val expectedPayload = """{"key":"user_api_key_abc123","nonce":"0123456789abcdef0123456789abcdef","push":false,"api":4}"""
    val expectedOtp = "deadbeef0123456789abcdef01234567"

    // Simulate Ruby Base64 line wrapping and URL query '+' -> ' ' mangling.
    val rawPayloadB64 = encryptToBase64(publicKey, expectedPayload.toByteArray(Charsets.UTF_8), "RSA/ECB/PKCS1Padding")
    val mangledPayloadB64 = rawPayloadB64.chunked(60).joinToString("\n").replace('+', ' ')
    val rawOtpB64 = encryptToBase64(publicKey, "$expectedOtp\n".toByteArray(Charsets.UTF_8), "RSA/ECB/PKCS1Padding")
    val urlSafeOtpB64 = rawOtpB64.replace('+', '-').replace('/', '_').trimEnd('=')

    val first = store.decryptCallback(alias, mangledPayloadB64, urlSafeOtpB64)
    assertEquals(expectedPayload, first.payloadJson)
    assertEquals(expectedOtp, first.otp)

    // Key alias MUST remain intact after decryptCallback (read-only contract).
    assertTrue(backend.entries.containsKey(alias))
    val second = store.decryptCallback(alias, rawPayloadB64, rawOtpB64)
    assertEquals(expectedPayload, second.payloadJson)
    assertEquals(expectedOtp, second.otp)

    // Explicit delete removes both key entry and metadata.
    store.deleteKeyAlias(alias)
    assertFalse(backend.entries.containsKey(alias))
    assertFalse(metadata.timestamps.containsKey(alias))
    assertThrows(IllegalStateException::class.java) {
      store.decryptCallback(alias, rawPayloadB64, rawOtpB64)
    }
  }

  @Test
  fun refusesCanceledCallbackAfterRestartWhenKeyDeletionFailed() {
    val backend = FakeKeyBackend()
    val metadata = FakeMetadataStore()
    val alias = "${USER_API_KEY_ALIAS_PREFIX}attempt_canceled"
    val activeAlias = "${USER_API_KEY_ALIAS_PREFIX}attempt_active"
    val failingBackend = object : UserApiKeyBackend by backend {
      override fun deleteAlias(alias: String) {
        error("Keystore unavailable")
      }
    }
    val store = UserApiKeyCryptoStore(failingBackend, metadata)
    val publicKey = parsePemPublicKey(store.generateKeyPair(alias))
    val activeKey = parsePemPublicKey(store.generateKeyPair(activeAlias))
    fun encrypted(key: PublicKey, value: String) =
      encryptToBase64(key, value.toByteArray(), "RSA/ECB/PKCS1Padding")

    assertThrows(IllegalStateException::class.java) { store.deleteKeyAlias(alias) }
    assertTrue(backend.entries.containsKey(alias))
    assertFalse(metadata.timestamps.containsKey(alias))
    val restarted = UserApiKeyCryptoStore(backend, metadata)
    assertThrows(IllegalStateException::class.java) {
      restarted.decryptCallback(alias, encrypted(publicKey, "payload"), encrypted(publicKey, "otp"))
    }
    val callback = restarted.decryptCallback(activeAlias, encrypted(activeKey, "payload"), encrypted(activeKey, "otp"))
    assertEquals("payload", callback.payloadJson)
  }

  @Test
  fun neverIssuesAnAuthorizationIfItsCreationRecordCouldNotBeSaved() {
    val backend = FakeKeyBackend()
    val metadata = FakeMetadataStore()
    val failingMetadata = object : UserApiKeyAliasMetadataStore by metadata {
      override fun recordCreatedAt(alias: String, createdAtMs: Long) {
        metadata.recordCreatedAt(alias, createdAtMs)
        error("Persistence unavailable")
      }
    }
    val store = UserApiKeyCryptoStore(backend, failingMetadata)
    val alias = "${USER_API_KEY_ALIAS_PREFIX}attempt_not_saved"
    assertThrows(IllegalStateException::class.java) { store.generateKeyPair(alias) }
    assertFalse(backend.entries.containsKey(alias))
    assertFalse(metadata.timestamps.containsKey(alias))
  }

  @Test
  fun restoredCallbackRequiresItsOriginalUnexpiredCreationRecord() {
    var now = 1_700_000_000_000L
    val backend = FakeKeyBackend()
    val metadata = FakeMetadataStore()
    val alias = "${USER_API_KEY_ALIAS_PREFIX}attempt_restored"
    val publicKey = backend.generateRsaKeyPair(alias, now)
    metadata.recordCreatedAt(alias, now)
    val store = UserApiKeyCryptoStore(backend, metadata) { now }
    val payload = encryptToBase64(publicKey, "payload".toByteArray(), "RSA/ECB/PKCS1Padding")
    val otp = encryptToBase64(publicKey, "otp".toByteArray(), "RSA/ECB/PKCS1Padding")
    now += DEFAULT_USER_API_KEY_MAX_AGE_MS - 1
    assertEquals("payload", store.decryptCallback(alias, payload, otp).payloadJson)
    now += 1
    assertThrows(IllegalStateException::class.java) { store.decryptCallback(alias, payload, otp) }
  }

  @Test
  fun decryptCallbackSupportsOaepPaddingModesReadOnly() {
    val backend = FakeKeyBackend()
    val metadata = FakeMetadataStore()
    val store = UserApiKeyCryptoStore(backend, metadata) { 1_700_000_000_000L }

    val alias = "${USER_API_KEY_ALIAS_PREFIX}attempt_oaep01"
    val publicKey = parsePemPublicKey(store.generateKeyPair(alias))
    val payload = """{"key":"oaep_key_999","nonce":"fedcba9876543210"}"""
    val otp = "0123456789abcdef0123456789abcdef"

    for (transformation in listOf("RSA/ECB/OAEPWithSHA-1AndMGF1Padding", "RSA/ECB/OAEPWithSHA-256AndMGF1Padding")) {
      val payloadB64 = encryptToBase64(publicKey, payload.toByteArray(Charsets.UTF_8), transformation)
      val otpB64 = encryptToBase64(publicKey, otp.toByteArray(Charsets.UTF_8), transformation)
      val decrypted = store.decryptCallback(alias, payloadB64, otpB64)
      assertEquals(transformation, payload, decrypted.payloadJson)
      assertEquals(transformation, otp, decrypted.otp)
      assertTrue(backend.entries.containsKey(alias))
    }
  }

  @Test
  fun failedDecryptNeverDeletesActiveKeyAliasAndPerAttemptAliasesAreIsolated() {
    val backend = FakeKeyBackend()
    val metadata = FakeMetadataStore()
    val store = UserApiKeyCryptoStore(backend, metadata) { 1_700_000_000_000L }

    val aliasA = "${USER_API_KEY_ALIAS_PREFIX}attempt_aaaa1111"
    val aliasB = "${USER_API_KEY_ALIAS_PREFIX}attempt_bbbb2222"
    val pubA = parsePemPublicKey(store.generateKeyPair(aliasA))
    val pubB = parsePemPublicKey(store.generateKeyPair(aliasB))

    val payloadB = """{"key":"key_for_b","nonce":"nonce_b"}"""
    val otpB = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    val payloadBForB = encryptToBase64(pubB, payloadB.toByteArray(Charsets.UTF_8), "RSA/ECB/PKCS1Padding")
    val otpBForB = encryptToBase64(pubB, otpB.toByteArray(Charsets.UTF_8), "RSA/ECB/PKCS1Padding")

    // Wrong key ciphertext against aliasA must fail without removing aliasA.
    assertThrows(IllegalStateException::class.java) {
      store.decryptCallback(aliasA, payloadBForB, otpBForB)
    }
    assertTrue(backend.entries.containsKey(aliasA))

    // Valid ciphertext against aliasA still succeeds.
    val payloadA = """{"key":"key_for_a","nonce":"nonce_a"}"""
    val otpA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    val payloadAForA = encryptToBase64(pubA, payloadA.toByteArray(Charsets.UTF_8), "RSA/ECB/PKCS1Padding")
    val otpAForA = encryptToBase64(pubA, otpA.toByteArray(Charsets.UTF_8), "RSA/ECB/PKCS1Padding")
    assertEquals(payloadA, store.decryptCallback(aliasA, payloadAForA, otpAForA).payloadJson)

    // Deleting aliasA must NEVER touch aliasB.
    store.deleteKeyAlias(aliasA)
    assertFalse(backend.entries.containsKey(aliasA))
    assertTrue(backend.entries.containsKey(aliasB))
    val decryptedB = store.decryptCallback(aliasB, payloadBForB, otpBForB)
    assertEquals(payloadB, decryptedB.payloadJson)
    assertEquals(otpB, decryptedB.otp)
  }

  @Test
  fun rejectsInvalidOrForeignAliasesAndMalformedUtf8Plaintext() {
    val backend = FakeKeyBackend()
    val metadata = FakeMetadataStore()
    val store = UserApiKeyCryptoStore(backend, metadata) { 1_700_000_000_000L }

    backend.putRawEntry("expo_secure_store_master", 1L)
    val invalidAliases = listOf(
      "",
      "expo_secure_store_master",
      "wz_linuxdo_otp_rsa_short",
      "wz_linuxdo_otp_rsa_../escape",
      "wz_linuxdo_otp_rsa_has space123"
    )
    for (badAlias in invalidAliases) {
      assertThrows(badAlias, IllegalArgumentException::class.java) { store.generateKeyPair(badAlias) }
      assertThrows(badAlias, IllegalArgumentException::class.java) { store.decryptCallback(badAlias, "AAAA", "AAAA") }
      assertThrows(badAlias, IllegalArgumentException::class.java) { store.deleteKeyAlias(badAlias) }
    }
    assertTrue(backend.entries.containsKey("expo_secure_store_master"))

    val alias = "${USER_API_KEY_ALIAS_PREFIX}attempt_utf8_01"
    val pub = parsePemPublicKey(store.generateKeyPair(alias))
    val badUtf8 = byteArrayOf(0xFF.toByte(), 0xFE.toByte(), 0x80.toByte())
    val badPayloadB64 = encryptToBase64(pub, badUtf8, "RSA/ECB/PKCS1Padding")
    val validOtpB64 = encryptToBase64(pub, "0123456789abcdef".toByteArray(Charsets.UTF_8), "RSA/ECB/PKCS1Padding")
    assertThrows(IllegalStateException::class.java) {
      store.decryptCallback(alias, badPayloadB64, validOtpB64)
    }
  }

  @Test
  fun cleanupExpiredKeyAliasesDeletesExpiredAndOrphanManagedAliasesWhilePreservingFreshAndForeignKeys() {
    var now = 1_700_000_000_000L
    val backend = FakeKeyBackend()
    val metadata = FakeMetadataStore()
    val store = UserApiKeyCryptoStore(backend, metadata) { now }

    val foreignAlias = "expo_secure_store_master"
    val expiredAlias = "${USER_API_KEY_ALIAS_PREFIX}attempt_expired1"
    val orphanAlias = "${USER_API_KEY_ALIAS_PREFIX}attempt_orphan01"
    val freshAlias = "${USER_API_KEY_ALIAS_PREFIX}attempt_fresh001"

    backend.putRawEntry(foreignAlias, 1_000L)
    store.generateKeyPair(expiredAlias)
    backend.putRawEntry(orphanAlias, null)

    now += 16L * 60L * 1000L
    val freshPub = parsePemPublicKey(store.generateKeyPair(freshAlias))
    metadata.recordCreatedAt("${USER_API_KEY_ALIAS_PREFIX}stale_meta_only", 1_000L)

    val deletedCount = store.cleanupExpiredKeyAliases(DEFAULT_USER_API_KEY_MAX_AGE_MS)
    assertEquals(2, deletedCount)
    assertFalse(backend.entries.containsKey(expiredAlias))
    assertFalse(backend.entries.containsKey(orphanAlias))
    assertTrue(backend.entries.containsKey(freshAlias))
    assertTrue(backend.entries.containsKey(foreignAlias))
    assertEquals(setOf(freshAlias), metadata.timestamps.keys)

    val payload = """{"key":"fresh_key","nonce":"fresh_nonce"}"""
    val otp = "1234567890abcdef1234567890abcdef"
    val decrypted = store.decryptCallback(
      freshAlias,
      encryptToBase64(freshPub, payload.toByteArray(Charsets.UTF_8), "RSA/ECB/PKCS1Padding"),
      encryptToBase64(freshPub, otp.toByteArray(Charsets.UTF_8), "RSA/ECB/PKCS1Padding"),
    )
    assertEquals(payload, decrypted.payloadJson)
    assertEquals(otp, decrypted.otp)
  }
}

internal fun parsePemPublicKey(pem: String): RSAPublicKey {
  assertTrue(pem.startsWith("-----BEGIN PUBLIC KEY-----\n"))
  assertTrue(pem.endsWith("\n-----END PUBLIC KEY-----"))
  val body = pem
    .removePrefix("-----BEGIN PUBLIC KEY-----")
    .removeSuffix("-----END PUBLIC KEY-----")
    .replace("\n", "")
    .replace("\r", "")
    .trim()
  val decoded = Base64.getDecoder().decode(body)
  val publicKey = KeyFactory.getInstance("RSA").generatePublic(X509EncodedKeySpec(decoded))
  return publicKey as RSAPublicKey
}

internal fun encryptToBase64(publicKey: PublicKey, plaintext: ByteArray, transformation: String): String {
  val cipher = Cipher.getInstance(transformation)
  cipher.init(Cipher.ENCRYPT_MODE, publicKey)
  return Base64.getEncoder().encodeToString(cipher.doFinal(plaintext))
}
