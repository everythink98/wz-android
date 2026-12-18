package com.wz.reader

import android.content.Context
import android.content.SharedPreferences
import java.io.File
import java.io.FileDescriptor
import java.io.SyncFailedException
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], manifest = Config.NONE)
class StoreOrderJournalTest {
  @get:Rule val folder = TemporaryFolder()
  private val keys = mutableMapOf<String, SecretKey>()
  private lateinit var prefs: SharedPreferences
  private val pending = """[{"intent":{"productId":"12345","quantity":1,"expectedAmount":5},"submissionToken":"ord_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}]"""
  private val bound = pending.replace("}]", ""","orderNo":"order-123"}]""")
  private val other = pending.replace("a".repeat(32), "b".repeat(32))
  private val oldName = "key_v1-linuxdo-store-orders-v1.11"
  private val oldAlias = "AES/GCM/NoPadding:key_v1:keystoreUnauthenticated"

  @Before fun setUp() {
    prefs = RuntimeEnvironment.getApplication().getSharedPreferences("legacy-orders", Context.MODE_PRIVATE)
    prefs.edit().clear().commit()
  }

  private fun newKey(alias: String): SecretKey =
    KeyGenerator.getInstance("AES").apply { init(256) }.generateKey().also { keys[alias] = it }

  private fun journal(
    sync: (FileDescriptor) -> Unit = FileDescriptor::sync,
    syncDirectory: (File) -> Unit = {},
    preferences: SharedPreferences = prefs,
  ) = StoreOrderJournal(
    folder.root, preferences, File(preferencesDirectory, "legacy-orders.xml"), keys::get, ::newKey, sync, syncDirectory
  )

  @Test fun failedSyncDoesNotPublishAnUncommittedOrderOrForgetAnExistingOne() {
    val failing = journal(sync = { throw SyncFailedException("injected") })
    assertThrows(SyncFailedException::class.java) { failing.replace("11", null, pending) }
    assertNull(failing.read("11"))
    assertNull(journal().read("11"))
    journal().replace("11", null, pending)
    assertThrows(SyncFailedException::class.java) { failing.replace("11", pending, "[]") }
    assertEquals(pending, failing.read("11"))
    assertEquals(pending, journal().read("11"))
    assertFalse(folder.root.listFiles()!!.single().readText().contains("productId"))
  }

  @Test fun interruptedDirectorySyncCannotAuthorizeARetryWithoutDurability() {
    val failing = journal(syncDirectory = { throw SyncFailedException("injected") })
    assertThrows(SyncFailedException::class.java) { failing.replace("11", null, pending) }
    assertThrows(SyncFailedException::class.java) { failing.read("11") }
    assertEquals(pending, journal().read("11"))
  }

  @Test fun competingSnapshotsCannotOverwriteANewerSubmissionOrAnotherBuyer() {
    val first = journal()
    val second = journal()
    assertNull(first.read("11"))
    second.replace("11", null, pending)
    assertThrows(IllegalStateException::class.java) { first.replace("11", null, "[]") }
    assertEquals(pending, first.read("11"))
    assertNull(first.read("22"))
    first.replace("22", null, "[]")
    assertEquals(pending, second.read("11"))
    assertEquals("[]", second.read("22"))
    assertThrows(IllegalArgumentException::class.java) { first.read("../11") }
  }

  @Test fun missingKeysAndDamagedCiphertextNeverBecomeAnEmptyJournal() {
    journal().replace("11", null, pending)
    val saved = keys.toMap()
    keys.clear()
    assertThrows(IllegalStateException::class.java) { journal().read("11") }
    assertThrows(IllegalStateException::class.java) { journal().replace("11", null, "[]") }
    assertTrue(keys.isEmpty())
    keys.putAll(saved)
    val file = folder.root.listFiles()!!.single()
    file.writeBytes(file.readBytes().also { it[0] = it[0].inc() })
    assertThrows(java.security.GeneralSecurityException::class.java) { journal().read("11") }
  }

  private fun legacyEnvelope(value: String): String {
    val key = keys[oldAlias] ?: newKey(oldAlias)
    val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.ENCRYPT_MODE, key) }
    return JSONObject()
      .put("scheme", "aes").put("keystoreAlias", "key_v1")
      .put("usesKeystoreSuffix", true).put("requireAuthentication", false)
      .put("ct", Base64.getEncoder().encodeToString(cipher.doFinal(value.toByteArray())))
      .put("iv", Base64.getEncoder().encodeToString(cipher.iv)).put("tlen", 128)
      .toString()
  }

  // SecureStore in v1.3.181 rejects unknown schemes, but can delete an AES entry
  // and return null on key loss. A null result authorizes another reservation.
  private fun readAsV1(): String? {
    val fallback = oldName.removePrefix("key_v1-")
    val raw = prefs.getString(oldName, null) ?: prefs.getString(fallback, null) ?: return null
    val entry = JSONObject(raw)
    val scheme = entry.getString("scheme")
    check(scheme == "aes" || scheme == "hybrid")
    if (scheme == "hybrid") return null
    val key = keys[oldAlias] ?: run {
      prefs.edit().remove(oldName).remove(fallback).commit()
      return null
    }
    val decoder = Base64.getDecoder()
    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
    cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(entry.getInt("tlen"), decoder.decode(entry.getString("iv"))))
    return cipher.doFinal(decoder.decode(entry.getString("ct"))).toString(Charsets.UTF_8)
  }

  @Test fun legacyEncryptedSubmissionsSurviveKeyAndDiskFailuresUntilAnAtomicReplacement() {
    val legacy = legacyEnvelope(pending)
    prefs.edit().putString(oldName, legacy).commit()
    val key = keys.remove(oldAlias)!!
    assertThrows(IllegalStateException::class.java) { journal().read("11") }
    assertEquals(legacy, prefs.getString(oldName, null))
    keys[oldAlias] = key
    val failing = journal(sync = { throw SyncFailedException("injected") })
    assertThrows(SyncFailedException::class.java) { failing.replace("11", pending, "[]") }
    assertEquals(legacy, prefs.getString(oldName, null))
    assertEquals(pending, journal().read("11"))
    journal().replace("11", pending, "[]")
    assertFalse(prefs.contains(oldName))
    prefs.edit().putString(oldName, legacy).commit()
    assertEquals(pending, journal().read("11"))
  }

  @Test fun retainingDataAcrossUpgradeRollbackAndUpgradeNeverGrantsTwoReservations() {
    prefs.edit().putString(oldName, legacyEnvelope(pending)).commit()
    assertEquals(pending, readAsV1())
    assertEquals(pending, journal().read("11"))
    journal().replace("11", pending, bound)
    assertThrows(IllegalStateException::class.java) { readAsV1() }
    keys.remove(oldAlias)
    assertThrows(IllegalStateException::class.java) { readAsV1() }
    assertEquals(bound, journal().read("11"))
    journal().replace("11", bound, "[]")
    assertNull(readAsV1())
    prefs.edit().putString(oldName, legacyEnvelope(other)).commit()
    assertEquals(other, readAsV1())
    assertThrows(IllegalStateException::class.java) { journal().replace("11", "[]", pending) }
    assertEquals(other, journal().read("11"))
    assertThrows(IllegalStateException::class.java) { readAsV1() }
  }

  private val preferencesDirectory get() = File(RuntimeEnvironment.getApplication().dataDir, "shared_prefs")

  @Test fun anUndurableLegacyHandoffCannotAuthorizeSubmissionEvenIfCommitUpdatedMemory() {
    val failing = journal(syncDirectory = { if (it == preferencesDirectory) throw SyncFailedException("injected") })
    assertThrows(SyncFailedException::class.java) { failing.replace("11", null, pending) }
    assertThrows(SyncFailedException::class.java) { failing.read("11") }
    assertEquals(pending, journal().read("11"))
    assertThrows(IllegalStateException::class.java) { readAsV1() }
  }

  @Test fun corruptedLegacyFilesNeverAuthorizeAnEmptyReservationOrOverwriteTheOriginal() {
    val context = RuntimeEnvironment.getApplication()
    val order = "<string name=\"$oldName\">${legacyEnvelope(pending)}</string>"
    for ((index, xml) in listOf("", "<map>$order", "<map>$order<unknown/></map>").withIndex()) {
      val name = "damaged-orders-$index"
      val file = File(preferencesDirectory, "$name.xml")
      file.parentFile!!.mkdirs()
      file.writeText(xml)
      val loaded = context.getSharedPreferences(name, Context.MODE_PRIVATE)
      assertTrue(loaded.all.isEmpty())
      val journal = StoreOrderJournal(folder.root, loaded, file, keys::get, ::newKey, syncDirectory = {})
      assertThrows(IllegalStateException::class.java) { journal.read("11") }
      assertThrows(IllegalStateException::class.java) { journal.replace("11", null, other) }
      assertEquals(xml, file.readText())
      assertTrue(folder.root.listFiles()!!.isEmpty())
    }
  }

  @Test fun newAndIntentionallyEmptiedLegacyStoresCanStartTheirFirstReservation() {
    val context = RuntimeEnvironment.getApplication()
    val initialFiles = listOf(
      null,
      "<?xml version='1.0' encoding='utf-8' standalone='yes' ?>\n<map />\n",
      "<map><string name=\"unrelated\">value</string></map>"
    )
    for ((index, xml) in initialFiles.withIndex()) {
      val name = "new-orders-$index"
      val file = File(preferencesDirectory, "$name.xml")
      if (xml != null) {
        file.parentFile!!.mkdirs()
        file.writeText(xml)
      }
      val loaded = context.getSharedPreferences(name, Context.MODE_PRIVATE)
      val journal = StoreOrderJournal(folder.newFolder(), loaded, file, keys::get, ::newKey, syncDirectory = {})
      assertNull(journal.read("11"))
      journal.replace("11", null, pending)
      assertEquals(pending, journal.read("11"))
      if (index == 2) assertEquals("value", loaded.getString("unrelated", null))
    }
  }

  @Test fun aPreviousPreferenceSnapshotStillEligibleForRestoreBlocksHandoff() {
    // Android reads this file in preference to the newly committed XML after a restart.
    val backup = File(preferencesDirectory, "legacy-orders.xml.bak")
    val retainedBackup = withCommit {
      backup.writeText("<map/>")
      true
    }
    try {
      val unsafe = journal(preferences = retainedBackup)
      assertThrows(IllegalStateException::class.java) { unsafe.replace("11", null, pending) }
      assertThrows(IllegalStateException::class.java) { unsafe.read("11") }
    } finally {
      backup.delete()
    }
    assertEquals(pending, journal().read("11"))
    assertThrows(IllegalStateException::class.java) { readAsV1() }
  }

  @Test fun restoringPreCommitPreferencesCannotReopenAnOrderWithTheJournalReader() {
    journal().replace("11", null, pending)
    // Model a restart with the older preferences backup despite a successful commit.
    assertTrue(prefs.edit().remove(oldName).commit())
    assertNull(readAsV1())
    assertThrows(IllegalStateException::class.java) { journal().replace("11", null, other) }
    assertEquals(pending, journal().read("11"))
    assertThrows(IllegalStateException::class.java) { readAsV1() }
  }

  private fun readConflict(): JSONObject {
    val file = folder.root.listFiles()!!.single()
    val bytes = file.readBytes()
    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
    cipher.init(Cipher.DECRYPT_MODE, keys[file.name], GCMParameterSpec(128, bytes, 0, 12))
    cipher.updateAAD(file.name.toByteArray())
    return JSONObject(cipher.doFinal(bytes, 12, bytes.size - 12).toString(Charsets.UTF_8))
  }

  @Test fun conflictingSubmissionsBlockBothVersionsAndPreserveTheEvidence() {
    journal().replace("11", null, pending)
    val legacy = legacyEnvelope(other)
    prefs.edit().putString(oldName, legacy).commit()
    assertThrows(IllegalStateException::class.java) { journal().read("11") }
    assertThrows(IllegalStateException::class.java) { journal().replace("11", pending, "[]") }
    assertThrows(IllegalStateException::class.java) { readAsV1() }
    assertEquals(legacy, readConflict().getString("legacy"))
    assertEquals(pending, readConflict().getString("orders"))
  }

  private fun failingPreferences(attempts: MutableList<String?>) = withCommit {
    attempts.add(prefs.getString(oldName, null))
    false
  }

  private fun withCommit(afterCommit: () -> Boolean) =
    object : SharedPreferences by prefs {
      override fun edit(): SharedPreferences.Editor {
        val editor = prefs.edit()
        return object : SharedPreferences.Editor by editor {
          override fun putString(key: String?, value: String?) = apply { editor.putString(key, value) }
          override fun remove(key: String?) = apply { editor.remove(key) }
          override fun commit(): Boolean {
            check(editor.commit())
            return afterCommit()
          }
        }
      }
    }

  @Test fun failedConflictHandoffCannotLoseEvidenceEvenIfV1LaterDeletesItsEntry() {
    journal().replace("11", null, pending)
    val legacy = legacyEnvelope(other)
    prefs.edit().putString(oldName, legacy).commit()
    val attempts = mutableListOf<String?>()
    val failing = journal(preferences = failingPreferences(attempts))
    assertThrows(IllegalStateException::class.java) { failing.read("11") }
    assertThrows(IllegalStateException::class.java) { failing.read("11") }
    assertEquals(2, attempts.distinct().size)
    // On process restart a failed commit can leave the original v1 value.
    prefs.edit().putString(oldName, legacy).commit()
    keys.remove(oldAlias)
    assertNull(readAsV1())
    assertThrows(IllegalStateException::class.java) { journal().read("11") }
    assertThrows(IllegalStateException::class.java) { journal().replace("11", pending, "[]") }
    assertThrows(IllegalStateException::class.java) { readAsV1() }
    assertEquals(legacy, readConflict().getString("legacy"))
    assertEquals(pending, readConflict().getString("orders"))
  }

  @Test fun failedPreferenceCommitMustBeRetriedEvenWhenTheMarkerIsVisibleInMemory() {
    val attempts = mutableListOf<String?>()
    val failing = failingPreferences(attempts)
    assertThrows(IllegalStateException::class.java) { journal(preferences = failing).replace("11", null, pending) }
    assertThrows(IllegalStateException::class.java) { journal(preferences = failing).read("11") }
    assertEquals(2, attempts.distinct().size)
    assertEquals(pending, journal().read("11"))
    assertThrows(IllegalStateException::class.java) { readAsV1() }
  }

  @Test fun aCrashAfterTheReferenceCommitAndBeforeFilePublicationKeepsTheSameOrder() {
    prefs.edit().putString(oldName, legacyEnvelope(pending)).commit()
    var writes = 0
    val failing = journal(sync = { if (++writes == 2) throw SyncFailedException("injected") else it.sync() })
    assertThrows(SyncFailedException::class.java) { failing.read("11") }
    assertThrows(IllegalStateException::class.java) { readAsV1() }
    assertEquals(pending, journal().read("11"))
    assertThrows(IllegalStateException::class.java) { readAsV1() }
  }

  @Test fun anInterruptedMigrationKeepsTheSameSubmissionOnEitherSideOfTheHandoff() {
    prefs.edit().putString(oldName, legacyEnvelope(pending)).commit()
    val failing = journal(syncDirectory = { throw SyncFailedException("injected") })
    assertThrows(SyncFailedException::class.java) { failing.read("11") }
    assertEquals(pending, readAsV1())
    assertEquals(pending, journal().read("11"))
    assertThrows(IllegalStateException::class.java) { readAsV1() }
    folder.root.listFiles()!!.single().delete()
    assertThrows(IllegalStateException::class.java) { journal().read("11") }
    assertThrows(IllegalStateException::class.java) { journal().replace("11", null, pending) }
  }
}
