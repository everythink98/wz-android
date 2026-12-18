package com.wz.reader

import android.content.Context
import android.content.SharedPreferences
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.nio.ByteBuffer
import java.nio.charset.CharacterCodingException
import java.nio.charset.CodingErrorAction
import java.security.GeneralSecurityException
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.PrivateKey
import java.security.PublicKey
import java.security.cert.X509Certificate
import java.util.Base64
import java.util.Date
import javax.crypto.Cipher

internal const val USER_API_KEY_ALIAS_PREFIX = "wz_linuxdo_otp_rsa_"
internal const val DEFAULT_USER_API_KEY_MAX_AGE_MS = 15L * 60L * 1000L
private const val ANDROID_KEYSTORE_PROVIDER = "AndroidKeyStore"
private const val KEY_METADATA_PREFS = "wz_linuxdo_otp_key_meta"
private const val RSA_KEY_SIZE_BITS = 2048
private const val CERTIFICATE_VALIDITY_MS = 24L * 60L * 60L * 1000L
private const val MAX_ENCRYPTED_BASE64_LENGTH = 8192
private const val MAX_ENCRYPTED_BYTES = 1024

private val VALID_KEY_ALIAS_PATTERN = Regex("^wz_linuxdo_otp_rsa_[A-Za-z0-9_-]{8,128}$")
private val BASE64_STANDARD_PATTERN = Regex("^[A-Za-z0-9+/]+={0,2}$")
private val SUPPORTED_RSA_TRANSFORMATIONS = listOf(
  "RSA/ECB/PKCS1Padding",
  "RSA/ECB/OAEPWithSHA-1AndMGF1Padding",
  "RSA/ECB/OAEPWithSHA-256AndMGF1Padding",
)

internal data class DecryptedUserApiCallback(
  val payloadJson: String,
  val otp: String,
)

internal interface UserApiKeyBackend {
  fun generateRsaKeyPair(alias: String, createdAtMs: Long): PublicKey
  fun getPrivateKey(alias: String): PrivateKey?
  fun getCreatedAtMs(alias: String): Long?
  fun listAliases(): List<String>
  fun deleteAlias(alias: String)
}

internal interface UserApiKeyAliasMetadataStore {
  fun recordCreatedAt(alias: String, createdAtMs: Long)
  fun getCreatedAt(alias: String): Long?
  fun remove(alias: String)
  fun pruneExcept(activeAliases: Set<String>)
}

internal class SharedPrefsUserApiKeyAliasMetadataStore(
  private val prefs: SharedPreferences,
) : UserApiKeyAliasMetadataStore {
  override fun recordCreatedAt(alias: String, createdAtMs: Long) {
    check(prefs.edit().putLong(alias, createdAtMs).commit()) { "Could not persist authorization." }
  }

  override fun getCreatedAt(alias: String): Long? =
    if (prefs.contains(alias)) prefs.getLong(alias, 0L).takeIf { it > 0L } else null

  override fun remove(alias: String) {
    check(prefs.edit().remove(alias).commit()) { "Could not persist authorization removal." }
  }

  override fun pruneExcept(activeAliases: Set<String>) {
    val stale = prefs.all.keys.filter { it !in activeAliases }
    if (stale.isEmpty()) return
    val editor = prefs.edit()
    for (key in stale) editor.remove(key)
    editor.apply()
  }
}

private class AndroidKeyStoreUserApiKeyBackend : UserApiKeyBackend {
  private fun loadKeyStore(): KeyStore =
    KeyStore.getInstance(ANDROID_KEYSTORE_PROVIDER).apply { load(null) }

  override fun generateRsaKeyPair(alias: String, createdAtMs: Long): PublicKey {
    val keyStore = loadKeyStore()
    if (keyStore.containsAlias(alias)) {
      keyStore.deleteEntry(alias)
    }
    val generator = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_RSA, ANDROID_KEYSTORE_PROVIDER)
    val spec = KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_DECRYPT)
      .setKeySize(RSA_KEY_SIZE_BITS)
      .setEncryptionPaddings(
        KeyProperties.ENCRYPTION_PADDING_RSA_PKCS1,
        KeyProperties.ENCRYPTION_PADDING_RSA_OAEP,
      )
      .setDigests(KeyProperties.DIGEST_SHA1, KeyProperties.DIGEST_SHA256)
      .setCertificateNotBefore(Date(createdAtMs))
      .setCertificateNotAfter(Date(createdAtMs + CERTIFICATE_VALIDITY_MS))
      .build()
    generator.initialize(spec)
    return generator.generateKeyPair().public
  }

  override fun getPrivateKey(alias: String): PrivateKey? {
    val keyStore = loadKeyStore()
    if (!keyStore.containsAlias(alias)) return null
    val entry = keyStore.getEntry(alias, null) as? KeyStore.PrivateKeyEntry ?: return null
    return entry.privateKey
  }

  override fun getCreatedAtMs(alias: String): Long? {
    val keyStore = loadKeyStore()
    if (!keyStore.containsAlias(alias)) return null
    val certDate = (keyStore.getCertificate(alias) as? X509Certificate)?.notBefore?.time
    if (certDate != null && certDate > 0L) return certDate
    val entryDate = keyStore.getCreationDate(alias)?.time
    return entryDate?.takeIf { it > 0L }
  }

  override fun listAliases(): List<String> = loadKeyStore().aliases().toList()

  override fun deleteAlias(alias: String) {
    val keyStore = loadKeyStore()
    if (keyStore.containsAlias(alias)) keyStore.deleteEntry(alias)
  }
}

internal fun validateUserApiKeyAlias(rawAlias: String): String {
  val alias = rawAlias.trim()
  require(VALID_KEY_ALIAS_PATTERN.matches(alias)) {
    "Invalid User API key alias."
  }
  return alias
}

internal fun encodePublicKeyToPem(publicKey: PublicKey): String {
  val encoded = Base64.getMimeEncoder(64, byteArrayOf('\n'.code.toByte())).encodeToString(publicKey.encoded)
  return "-----BEGIN PUBLIC KEY-----\n$encoded\n-----END PUBLIC KEY-----"
}

internal fun decodeEncryptedBase64(raw: String): ByteArray {
  val cleaned = buildString(raw.length) {
    for (ch in raw) when (ch) {
      '\r', '\n', '\t' -> Unit
      ' ', '-' -> append('+')
      '_' -> append('/')
      else -> append(ch)
    }
  }
  require(cleaned.isNotEmpty() && cleaned.length <= MAX_ENCRYPTED_BASE64_LENGTH) {
    "Encrypted parameter is empty or exceeds maximum length."
  }
  val remainder = cleaned.length % 4
  require(remainder != 1) { "Encrypted parameter has invalid Base64 length." }
  val padded = if (remainder == 0) cleaned else cleaned + "=".repeat(4 - remainder)
  require(BASE64_STANDARD_PATTERN.matches(padded)) {
    "Encrypted parameter contains invalid Base64 characters."
  }
  val bytes = Base64.getDecoder().decode(padded)
  require(bytes.isNotEmpty() && bytes.size <= MAX_ENCRYPTED_BYTES) {
    "Encrypted ciphertext size is invalid."
  }
  return bytes
}

private fun decodeStrictUtf8(bytes: ByteArray): String {
  val decoder = Charsets.UTF_8.newDecoder()
    .onMalformedInput(CodingErrorAction.REPORT)
    .onUnmappableCharacter(CodingErrorAction.REPORT)
  return decoder.decode(ByteBuffer.wrap(bytes)).toString()
}

internal class UserApiKeyCryptoStore(
  private val backend: UserApiKeyBackend,
  private val metadata: UserApiKeyAliasMetadataStore,
  private val clock: () -> Long = System::currentTimeMillis,
) {
  @Synchronized
  fun generateKeyPair(keyAlias: String): String {
    val alias = validateUserApiKeyAlias(keyAlias)
    val now = clock()
    val publicKey = backend.generateRsaKeyPair(alias, now)
    try {
      metadata.recordCreatedAt(alias, now)
      return encodePublicKeyToPem(publicKey)
    } catch (failure: Exception) {
      runCatching { deleteKeyAlias(alias) }.exceptionOrNull()?.let(failure::addSuppressed)
      throw failure
    }
  }

  /**
   * Read-only decryption of the Discourse `user-api-key` callback (`payload` + `oneTimePassword`/`otp`).
   * Never deletes [keyAlias] on success or failure; callers must delete explicitly after CAS claim or cancel.
   */
  fun decryptCallback(keyAlias: String, payloadB64: String, otpB64: String): DecryptedUserApiCallback {
    val alias = validateUserApiKeyAlias(keyAlias)
    // The persisted creation record grants use of this key. A leftover Keystore entry alone cannot restore it.
    val createdAt = checkNotNull(metadata.getCreatedAt(alias)) { "No pending authorization for key." }
    check(clock() - createdAt in 0L until DEFAULT_USER_API_KEY_MAX_AGE_MS) { "Authorization expired." }
    val payloadBytes = decodeEncryptedBase64(payloadB64)
    val otpBytes = decodeEncryptedBase64(otpB64)
    val privateKey = backend.getPrivateKey(alias)
      ?: throw IllegalStateException("Key alias not found in keystore.")

    var lastError: Exception? = null
    for (transformation in SUPPORTED_RSA_TRANSFORMATIONS) {
      try {
        val payloadCipher = Cipher.getInstance(transformation)
        payloadCipher.init(Cipher.DECRYPT_MODE, privateKey)
        val payloadPlain = decodeStrictUtf8(payloadCipher.doFinal(payloadBytes))

        val otpCipher = Cipher.getInstance(transformation)
        otpCipher.init(Cipher.DECRYPT_MODE, privateKey)
        val otpPlain = decodeStrictUtf8(otpCipher.doFinal(otpBytes)).trim()

        if (payloadPlain.isNotEmpty() && otpPlain.isNotEmpty()) {
          return DecryptedUserApiCallback(payloadJson = payloadPlain, otp = otpPlain)
        }
      } catch (error: GeneralSecurityException) {
        lastError = error
      } catch (error: CharacterCodingException) {
        lastError = error
      } catch (error: IllegalArgumentException) {
        lastError = error
      }
    }
    throw IllegalStateException("Failed to decrypt Discourse callback payload.", lastError)
  }

  @Synchronized
  fun deleteKeyAlias(keyAlias: String) {
    val alias = validateUserApiKeyAlias(keyAlias)
    try {
      metadata.remove(alias)
    } finally {
      backend.deleteAlias(alias)
    }
  }

  @Synchronized
  fun cleanupExpiredKeyAliases(maxAgeMs: Long = DEFAULT_USER_API_KEY_MAX_AGE_MS): Int {
    require(maxAgeMs >= 0L) { "maxAgeMs must be non-negative." }
    val now = clock()
    val managedAliases = backend.listAliases().filter { it.startsWith(USER_API_KEY_ALIAS_PREFIX) }
    val remaining = HashSet<String>()
    var deleted = 0
    for (alias in managedAliases) {
      val createdAt = metadata.getCreatedAt(alias) ?: backend.getCreatedAtMs(alias) ?: 0L
      val expired = maxAgeMs == 0L || createdAt <= 0L || (now - createdAt) >= maxAgeMs
      if (expired) {
        backend.deleteAlias(alias)
        metadata.remove(alias)
        deleted += 1
      } else {
        remaining.add(alias)
      }
    }
    metadata.pruneExcept(remaining)
    return deleted
  }
}

class UserApiKeyCryptoModule : Module() {
  private val store: UserApiKeyCryptoStore by lazy {
    val context = requireNotNull(appContext.reactContext).applicationContext
    val prefs = context.getSharedPreferences(KEY_METADATA_PREFS, Context.MODE_PRIVATE)
    UserApiKeyCryptoStore(
      backend = AndroidKeyStoreUserApiKeyBackend(),
      metadata = SharedPrefsUserApiKeyAliasMetadataStore(prefs),
    )
  }

  override fun definition() = ModuleDefinition {
    Name("UserApiKeyCrypto")

    AsyncFunction("generateKeyPair") Coroutine { keyAlias: String ->
      withContext(Dispatchers.IO) {
        store.generateKeyPair(keyAlias)
      }
    }

    AsyncFunction("decryptCallback") Coroutine { keyAlias: String, payloadB64: String, otpB64: String ->
      withContext(Dispatchers.Default) {
        val decrypted = store.decryptCallback(keyAlias, payloadB64, otpB64)
        mapOf(
          "payloadJson" to decrypted.payloadJson,
          "otp" to decrypted.otp,
        )
      }
    }

    AsyncFunction("deleteKeyAlias") Coroutine { keyAlias: String ->
      withContext(Dispatchers.IO) {
        store.deleteKeyAlias(keyAlias)
      }
    }

    AsyncFunction("cleanupExpiredKeyAliases") Coroutine { maxAgeMs: Double? ->
      val resolvedMaxAgeMs = if (maxAgeMs == null) {
        DEFAULT_USER_API_KEY_MAX_AGE_MS
      } else {
        require(maxAgeMs.isFinite() && maxAgeMs >= 0.0 && maxAgeMs <= Long.MAX_VALUE.toDouble()) {
          "maxAgeMs must be a finite non-negative number."
        }
        maxAgeMs.toLong()
      }
      withContext(Dispatchers.IO) {
        store.cleanupExpiredKeyAliases(resolvedMaxAgeMs)
      }
    }
  }
}
