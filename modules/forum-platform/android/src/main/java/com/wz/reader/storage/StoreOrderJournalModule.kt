package com.wz.reader

import android.content.Context
import android.content.SharedPreferences
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.system.Os
import android.system.OsConstants
import android.util.Xml
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.io.FileDescriptor
import java.nio.file.Files
import java.security.KeyStore
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject
import org.xmlpull.v1.XmlPullParser

private const val AES_GCM = "AES/GCM/NoPadding"
private const val IV_BYTES = 12
private const val TAG_BITS = 128
private const val LEGACY_PREFERENCES = "SecureStore"
private const val JOURNAL_REFERENCE = "wz-store-orders-v2"
private val journalLock = Any()

private fun findOrderKey(alias: String): SecretKey? {
  val keys = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
  if (!keys.containsAlias(alias)) return null
  return keys.getKey(alias, null) as SecretKey
}

private fun generateOrderKey(alias: String): SecretKey {
  val spec = KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
    .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
    .setKeySize(256)
    .build()
  return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").run {
    init(spec)
    generateKey()
  }
}

private fun syncOrderDirectory(directory: File) {
  val fd = Os.open(directory.path, OsConstants.O_RDONLY, 0)
  try { Os.fsync(fd) } finally { Os.close(fd) }
}

internal class StoreOrderJournal(
  private val directory: File,
  private val legacy: SharedPreferences,
  private val legacyFile: File,
  private val findKey: (String) -> SecretKey? = ::findOrderKey,
  private val generateKey: (String) -> SecretKey = ::generateOrderKey,
  private val sync: (FileDescriptor) -> Unit = FileDescriptor::sync,
  private val syncDirectory: (File) -> Unit = ::syncOrderDirectory,
) {
  private fun target(uid: String): File {
    require(uid.matches(Regex("[1-9][0-9]*")))
    return File(directory, "wz-store-orders-v2-$uid")
  }

  // v1.3.181 used SecureStore's default AES key. Never delete on key loss.
  private fun readLegacy(record: JSONObject): String {
    check(record.getString("scheme") == "aes" && !record.optBoolean("requireAuthentication"))
    check(record.getInt("tlen") == TAG_BITS)
    val suffix = if (record.optBoolean("usesKeystoreSuffix")) ":keystoreUnauthenticated" else ""
    val key = checkNotNull(findKey("$AES_GCM:key_v1$suffix"))
    val decoder = Base64.getDecoder()
    val cipher = Cipher.getInstance(AES_GCM)
    cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(TAG_BITS, decoder.decode(record.getString("iv"))))
    return cipher.doFinal(decoder.decode(record.getString("ct"))).toString(Charsets.UTF_8)
  }

  // An ordinary journal is the original JSON array. A quarantined conflict
  // is a single encrypted object containing that array and the old envelope.
  private data class Snapshot(val payload: String, val revision: String) {
    val conflicted get() = payload.startsWith('{')
  }

  private fun readFile(file: File): Snapshot? {
    if (Files.notExists(file.toPath())) return null
    val bytes = Files.readAllBytes(file.toPath())
    // A previous rename may have succeeded just before its directory sync failed.
    // A retry must never rely on a submission ID that can still disappear.
    syncDirectory(directory)
    check(bytes.size >= IV_BYTES + TAG_BITS / 8)
    val cipher = Cipher.getInstance(AES_GCM)
    cipher.init(Cipher.DECRYPT_MODE, checkNotNull(findKey(file.name)), GCMParameterSpec(TAG_BITS, bytes, 0, IV_BYTES))
    cipher.updateAAD(file.name.toByteArray())
    val orders = cipher.doFinal(bytes, IV_BYTES, bytes.size - IV_BYTES).toString(Charsets.UTF_8)
    return Snapshot(orders, Base64.getEncoder().encodeToString(bytes.copyOf(IV_BYTES)))
  }

  // SharedPreferencesImpl exposes an empty map both for a new store and for a
  // failed XML read. Only accept absence when the on-disk store agrees.
  private fun emptyLegacyStore(): Boolean {
    if (Files.notExists(legacyFile.toPath())) return true
    return try {
      legacyFile.inputStream().buffered().use { input ->
        val parser = Xml.newPullParser()
        parser.setInput(input, null)
        parser.nextTag() == XmlPullParser.START_TAG && parser.name == "map" &&
          parser.nextTag() == XmlPullParser.END_TAG && parser.next() == XmlPullParser.END_DOCUMENT
      }
    } catch (_: Exception) {
      false
    }
  }

  private fun legacyValue(name: String): String? {
    val values = legacy.all
    check(Files.notExists(legacyBackup)) { "Order journal restore is pending" }
    check(values.isNotEmpty() || emptyLegacyStore()) { "Cannot verify legacy order storage" }
    return (values["key_v1-$name"] ?: values[name]) as String?
  }

  private val legacyBackup = legacyFile.toPath().resolveSibling("${legacyFile.name}.bak")

  // An unknown scheme rejects v1 reads before SecureStore can remove a value
  // with an unavailable key. Only the encrypted file contains active orders.
  private fun setReference(name: String, reference: JSONObject?) {
    val editor = legacy.edit().remove(name)
    if (reference == null) editor.remove("key_v1-$name")
    else editor.putString("key_v1-$name", reference.toString())
    check(editor.commit()) { "Order journal handoff failed" }
    // SharedPreferencesImpl restores a surviving .bak before it opens the XML.
    // Publish the matching journal revision only after that rename is durable.
    val path = legacyFile.toPath()
    check(Files.isRegularFile(path) && Files.notExists(legacyBackup)) {
      "Order journal handoff is not stable"
    }
    syncDirectory(requireNotNull(legacyFile.parentFile))
  }

  private fun writeFile(file: File, next: String, referenceName: String? = null) {
    val key = findKey(file.name) ?: run {
      check(Files.notExists(file.toPath()))
      generateKey(file.name)
    }
    val cipher = Cipher.getInstance(AES_GCM)
    cipher.init(Cipher.ENCRYPT_MODE, key)
    val iv = cipher.iv
    check(iv.size == IV_BYTES)
    cipher.updateAAD(file.name.toByteArray())
    val bytes = iv + cipher.doFinal(next.toByteArray())
    if (referenceName != null) {
      // commit(false) may still publish to memory. Only an authenticated file
      // with this fresh IV proves the corresponding commit returned true.
      val revision = Base64.getEncoder().encodeToString(iv)
      setReference(referenceName, JSONObject().put("scheme", JOURNAL_REFERENCE).put("revision", revision))
    }
    atomicFileWrite(file, bytes, "WZ.StoreOrders.Fsync", sync)
    syncDirectory(directory)
  }

  private fun publish(file: File, name: String, orders: String, current: String?) {
    // Before retiring an old envelope, leave a recoverable copy if there is
    // no active file yet. A crash here can only leave identical reservations.
    if (current == null || current == "[]") writeFile(file, orders)
    writeFile(file, orders, name)
  }

  private fun load(file: File, name: String): String? {
    val current = readFile(file)
    val raw = legacyValue(name)
    val record = raw?.let { JSONObject(it) }
    val referenced = record?.getString("scheme") == JOURNAL_REFERENCE
    if (referenced || current?.conflicted == true) {
      checkNotNull(current) { "Missing order journal" }
      if (!referenced && raw != null) {
        // Never discard a third, unrelated legacy value or nest conflicts.
        check(JSONObject(current.payload).getString("legacy") == raw) { "Conflicting order journals" }
      }
      if (current.payload == "[]") setReference(name, null)
      else if (!referenced || record?.optString("revision") != current.revision) writeFile(file, current.payload, name)
      check(!current.conflicted) { "Conflicting order journals" }
      return current.payload
    }

    val pending = current?.payload?.takeUnless { it == "[]" }
    val previous = try {
      record?.let(::readLegacy)
    } catch (failure: Exception) {
      if (pending == null) throw failure
      null
    }
    if (pending != null && raw != null && previous != "[]" && previous != pending) {
      // Preserve both pieces of evidence before touching the legacy slot.
      val conflict = JSONObject().put("orders", pending).put("legacy", raw).toString()
      writeFile(file, conflict)
      writeFile(file, conflict, name)
      error("Conflicting order journals")
    }
    val orders = pending ?: previous?.takeUnless { it == "[]" }
    if (orders == null) return current?.payload ?: previous
    publish(file, name, orders, current?.payload)
    return orders
  }

  fun read(uid: String): String? = synchronized(journalLock) {
    load(target(uid), "linuxdo-store-orders-v1.$uid")
  }

  fun replace(uid: String, expected: String?, next: String) = synchronized(journalLock) {
    val file = target(uid)
    val name = "linuxdo-store-orders-v1.$uid"
    val current = load(file, name)
    check(current == expected) { "Order journal changed" }
    if (next == "[]") {
      writeFile(file, next)
      if (legacy.contains("key_v1-$name") || legacy.contains(name)) setReference(name, null)
    } else publish(file, name, next, current)
  }
}

class StoreOrderJournalModule : Module() {
  private val journal by lazy {
    val context = requireNotNull(appContext.reactContext).applicationContext
    StoreOrderJournal(
      context.noBackupFilesDir,
      context.getSharedPreferences(LEGACY_PREFERENCES, Context.MODE_PRIVATE),
      File(context.dataDir, "shared_prefs/$LEGACY_PREFERENCES.xml")
    )
  }

  override fun definition() = ModuleDefinition {
    Name("StoreOrderJournal")
    AsyncFunction("read") Coroutine { uid: String ->
      withContext(Dispatchers.IO) { journal.read(uid) }
    }
    AsyncFunction("replace") Coroutine { uid: String, expected: String?, next: String ->
      withContext(Dispatchers.IO) { journal.replace(uid, expected, next) }
    }
  }
}
