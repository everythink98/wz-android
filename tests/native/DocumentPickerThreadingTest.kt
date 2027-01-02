package com.wz.reader

import android.app.Activity
import android.app.Dialog
import android.content.ClipData
import android.content.ContentProvider
import android.content.ContentValues
import android.content.Intent
import android.content.pm.ProviderInfo
import android.database.Cursor
import android.database.MatrixCursor
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.os.ParcelFileDescriptor
import android.provider.DocumentsContract
import android.provider.OpenableColumns
import expo.modules.documentpicker.DocumentInfo
import expo.modules.documentpicker.DocumentPickerCopyLimits
import expo.modules.documentpicker.DocumentPickerFileSizeOverride
import expo.modules.documentpicker.DocumentPickerModule
import expo.modules.documentpicker.DocumentPickerOptions
import expo.modules.documentpicker.DocumentPickerResult
import expo.modules.documentpicker.ImagePickerPresenter
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.Promise
import expo.modules.kotlin.events.EventName
import expo.modules.kotlin.events.OnActivityResultPayload
import expo.modules.kotlin.exception.CodedException
import kotlinx.coroutines.Job
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.LooperMode
import org.robolectric.shadows.ShadowContentResolver
import java.io.File
import java.io.IOException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/** Exercises the installed Expo module's activity-result callback, resolver and cache copy. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], manifest = Config.NONE)
@LooperMode(LooperMode.Mode.PAUSED)
class DocumentPickerThreadingTest {
    private lateinit var harness: ExpoModuleTestHarness<DocumentPickerModule>
    private lateinit var provider: PickerDocumentProvider
    private lateinit var activity: Activity
    private var lastCode = 0
    private lateinit var lastIntent: Intent
    private val appContext get() = harness.appContext
    private val holder get() = harness.holder
    private val reactContext get() = harness.reactContext

    @Before
    fun setUp() {
        activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        harness = ExpoModuleTestHarness(DocumentPickerModule()) { activity }
        provider = PickerDocumentProvider().apply {
            attachInfo(RuntimeEnvironment.getApplication(), ProviderInfo().apply { authority = AUTHORITY })
        }
        ShadowContentResolver.registerProviderInternal(AUTHORITY, provider)
    }

    @After
    fun tearDown() {
        if (::provider.isInitialized) provider.release.countDown()
        if (::harness.isInitialized) harness.tearDown()
        else if (::activity.isInitialized) activity.finish()
    }

    @Test
    fun selectingAnImageInPlaceKeepsTheHostAndUsesTheBoundedCopyExactlyOnce() {
        val picker = TestPresenter()
        appContext.registry.register(picker, null)
        val promise = pick(limits = DocumentPickerCopyLimits(maxBytes = 5, maxFiles = 1))
        assertEquals("Selecting a photo must not background the editor", 0, lastCode)
        val session = picker.sessions.single()
        session.result(uri("chosen"))
        session.browse()
        session.result(uri("late"))
        awaitSettlement(promise)
        assertNull(shadowOf(activity).nextStartedActivityForResult)
        assertEquals(1, session.closes)
        assertEquals(listOf("chosen"), provider.opened)
        assertArrayEquals(provider.bytes, File(requireNotNull(promise.value?.assets?.single()?.uri?.path)).readBytes())
        val over = pick(limits = DocumentPickerCopyLimits(maxBytes = 4, maxFiles = 1))
        picker.sessions.last().result(uri("large"))
        awaitSettlement(over)
        assertEquals(uri("large"), over.value?.assets?.single()?.uri)
        assertEquals(listOf("chosen"), provider.opened)
    }

    @Test
    fun cancelledOrDetachedPresentationsCannotAffectAnotherSelectionOrOpenFiles() {
        val picker = TestPresenter()
        appContext.registry.register(picker, null)
        val first = pick()
        val cancelled = picker.sessions.single()
        cancelled.result(null)
        assertEquals(true, first.value?.canceled)
        val second = pick()
        val detached = picker.sessions.last()
        holder.post(EventName.ACTIVITY_DESTROYS)
        assertEquals(true, second.value?.canceled)
        activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val third = pick()
        cancelled.result(uri("old"))
        detached.browse()
        assertEquals(0, third.settlements)
        assertNull(shadowOf(activity).nextStartedActivityForResult)
        holder.post(EventName.MODULE_DESTROY)
        picker.sessions.last().result(uri("closed"))
        assertNotNull(third.error)
        assertEquals(1, third.settlements)
        assertEquals(listOf(1, 1, 1), picker.sessions.map { it.closes })
        assertEquals(0, provider.reads)
    }

    @Test
    fun browsingFilesTransfersTheSameRequestOnceAndMultipleSelectionRemainsExternal() {
        val picker = TestPresenter()
        appContext.registry.register(picker, null)
        val promise = pick()
        val session = picker.sessions.single()
        session.browse()
        val external = requireNotNull(shadowOf(activity).nextStartedActivityForResult)
        assertEquals(Intent.ACTION_GET_CONTENT, external.intent.action)
        assertEquals(1, session.closes)
        session.result(null)
        session.browse()
        assertNull(shadowOf(activity).nextStartedActivityForResult)
        assertEquals(0, promise.settlements)
        result(Intent().setData(uri("external")), requestCode = external.requestCode)
        awaitSettlement(promise)
        assertEquals(listOf("external"), provider.opened)
        assertPickerIntent(Intent.ACTION_GET_CONTENT, multiple = true)
        assertEquals(1, picker.sessions.size)
    }

    private class TestPresenter : Module(), ImagePickerPresenter {
        class Session(activity: Activity, val result: (Uri?) -> Unit, val browse: () -> Unit) : Dialog(activity) {
            var closes = 0
            override fun dismiss() {
                closes++
                super.dismiss()
            }
        }
        val sessions = mutableListOf<Session>()
        override fun definition() = ModuleDefinition { Name("TestImagePresenter") }
        override fun createDialog(activity: Activity, onResult: (Uri?) -> Unit, onBrowse: () -> Unit) =
            Session(activity, onResult, onBrowse).also { sessions.add(it) }
    }

    @Test
    fun cachedSingleImageUsesContentImportWithTheExistingMimeAndOpenableContract() {
        assertPickerIntent(Intent.ACTION_GET_CONTENT)
    }

    @Test
    fun cachedMultipleImagesUseContentImportWithoutAnAppSelectionLimit() {
        assertPickerIntent(Intent.ACTION_GET_CONTENT, multiple = true)
    }

    @Test
    fun imagesKeptAtTheirOriginalUriUseOpenDocument() {
        assertPickerIntent(Intent.ACTION_OPEN_DOCUMENT, copy = false)
    }

    @Test
    fun wildcardAttachmentsUseOpenDocumentAndKeepMultipleSelection() {
        assertPickerIntent(Intent.ACTION_OPEN_DOCUMENT, types = listOf("*/*"), multiple = true)
    }

    @Test
    fun mixedJsonBackupTypesUseOpenDocumentAndPreserveEveryMimeFilter() {
        assertPickerIntent(Intent.ACTION_OPEN_DOCUMENT, types = listOf("application/json", "text/json", "*/*"))
    }

    private fun assertPickerIntent(
        action: String,
        copy: Boolean = true,
        multiple: Boolean = false,
        types: List<String> = listOf("image/*"),
    ) {
        pick(copy = copy, multiple = multiple, types = types)
        assertTrue(lastCode in 1..0xffff)
        val intent = lastIntent
        assertEquals(action, intent.action)
        assertTrue(intent.hasCategory(Intent.CATEGORY_OPENABLE))
        assertEquals(multiple, intent.getBooleanExtra(Intent.EXTRA_ALLOW_MULTIPLE, false))
        assertEquals(if (types.size == 1) types.single() else "*/*", intent.type)
        if (types.size > 1) assertArrayEquals(types.toTypedArray(), intent.getStringArrayExtra(Intent.EXTRA_MIME_TYPES))
        else assertNull(intent.getStringArrayExtra(Intent.EXTRA_MIME_TYPES))
        assertFalse("The importer must not add its own photo selection cap", intent.hasExtra("android.provider.extra.PICK_IMAGES_MAX"))
    }

    @Test
    fun slowMetadataProviderLeavesTheMainLooperAvailableUntilSelectionCompletes() {
        assertSlowProviderLeavesMainLooperAvailable(PickerDocumentProvider.BlockAt.QUERY)
    }

    @Test
    fun slowCacheCopyProviderLeavesTheMainLooperAvailableUntilSelectionCompletes() {
        assertSlowProviderLeavesMainLooperAvailable(PickerDocumentProvider.BlockAt.OPEN)
    }

    private fun assertSlowProviderLeavesMainLooperAvailable(blockAt: PickerDocumentProvider.BlockAt) {
        provider.blockAt = blockAt
        val promise = pick()
        result(Intent().setData(uri("first")))
        shadowOf(Looper.getMainLooper()).idle()
        assertTrue("The real resolver must reach the blocking provider", provider.entered.await(2, TimeUnit.SECONDS))
        var heartbeat = false
        Handler(Looper.getMainLooper()).post { heartbeat = true }
        shadowOf(Looper.getMainLooper()).idle()
        assertFalse("Activity-result delivery must not wait for provider I/O", provider.timedOut)
        assertNotSame("Provider I/O ran on the Android UI thread", Looper.getMainLooper().thread, provider.ioThread)
        assertTrue("The main looper must render/process work while the provider is blocked", heartbeat)
        assertEquals("Do not resolve before the cache copy completes", 0, promise.settlements)

        val overlapping = RecordingPromise()
        val busy = assertThrows(CodedException::class.java) { pick(promise = overlapping) }
        assertEquals("ERR_PICKING_IN_PROGRESS", busy.code)
        assertEquals(0, overlapping.settlements)
        provider.release.countDown()
        awaitSettlement(promise)
        assertNull(promise.errorCause?.stackTraceToString(), promise.error)
        assertSame(Looper.getMainLooper().thread, promise.settledOn)
        val asset = requireNotNull(promise.value?.assets).single()
        assertEquals("first.png", asset.name)
        assertEquals("image/png", asset.mimeType)
        assertEquals("file", asset.uri.scheme)
        assertArrayEquals(provider.bytes, File(requireNotNull(asset.uri.path)).readBytes())

        val next = pick(copy = false)
        result(Intent().setData(uri("second")))
        awaitSettlement(next)
        assertEquals(uri("second"), requireNotNull(next.value?.assets).single().uri)
        assertEquals(1, promise.settlements)
    }

    @Test
    fun multipleSelectionPreservesAssetOrderAndCopiesEveryFile() {
        val promise = pick(multiple = true)
        result(multipleSelection("first", "second"))
        awaitSettlement(promise)
        val assets = requireNotNull(promise.value?.assets)
        assertEquals(listOf("first.png", "second.png"), assets.map { it.name })
        assertCopiedPair(assets)
    }

    @Test
    fun keepsTheSelectionWhenAProviderOmitsMetadata() {
        provider.omitMetadata = "second"
        val promise = pick(multiple = true)
        result(multipleSelection("first", "second"))
        awaitSettlement(promise)
        assertNull(promise.error)
        assertCopiedPair(requireNotNull(promise.value?.assets))
    }

    private fun assertCopiedPair(assets: List<DocumentInfo>) {
        assertEquals(listOf("file", "file"), assets.map { it.uri.scheme })
        assertNotEquals(assets[0].uri, assets[1].uri)
        assertArrayEquals(provider.bytes, File(requireNotNull(assets[0].uri.path)).readBytes())
        assertArrayEquals(provider.secondBytes, File(requireNotNull(assets[1].uri.path)).readBytes())
    }

    @Test
    fun rejectsNonContentUrisBeforeReadingMetadata() {
        val promise = pick()
        result(Intent().setData(Uri.parse("file:///unused-picker-test.png")))
        awaitSettlement(promise)
        assertNotNull(promise.error)
        assertEquals(0, provider.reads)
    }

    @Test
    fun aLaterProviderFailureRemovesOnlyTheCopiesMadeByThatSelection() {
        val baseline = pickerCacheFiles()
        val existing = pick()
        result(Intent().setData(uri("existing")))
        awaitSettlement(existing)
        val before = pickerCacheFiles()
        val existingCopy = (before - baseline).single()

        provider.failOpen = "second"
        val failed = pick(multiple = true)
        result(multipleSelection("first", "second"))
        awaitSettlement(failed)
        assertNotNull(failed.error)
        assertEquals(before, pickerCacheFiles())
        assertArrayEquals(provider.bytes, existingCopy.readBytes())
    }

    @Test
    fun selectionCountIsCheckedBeforeAnyProviderReadOrCopy() {
        val before = pickerCacheFiles()
        val promise = pick(multiple = true, limits = DocumentPickerCopyLimits(maxBytes = 5, maxFiles = 1))
        val selection = multipleSelection("first", "second")
        val typeReads = provider.typeReads
        result(selection)
        awaitSettlement(promise)
        assertEquals("ERR_PICKER_FILE_COUNT", promise.error)
        assertEquals(0, provider.reads)
        assertEquals(typeReads, provider.typeReads)
        assertTrue(provider.opened.isEmpty())
        assertEquals(before, pickerCacheFiles())
    }

    @Test
    fun dotlessNamesUseTheOrdinaryCopyLimitUnlessTheMimeConfirmsAnImage() {
        provider.names = mapOf("plain" to "png", "suffix" to "photo.PNG", "mime" to "unnamed")
        provider.types = mapOf("plain" to "application/octet-stream", "suffix" to "application/octet-stream")
        val promise = pick(
            multiple = true,
            limits = DocumentPickerCopyLimits(
                maxBytes = 4,
                alternate = DocumentPickerFileSizeOverride(5, listOf("image/png"), listOf("png"))
            )
        )
        result(multipleSelection("plain", "suffix", "mime"))
        awaitSettlement(promise)
        assertNull(promise.error)
        assertEquals(uri("plain"), requireNotNull(promise.value?.assets).first().uri)
        assertEquals(listOf("suffix", "mime"), provider.opened)
    }

    @Test
    fun knownAndUnknownOversizedFilesDoNotDiscardAnAcceptedImage() {
        provider.unknownSize = "unknown"
        val before = pickerCacheFiles()
        val promise = pick(
            multiple = true,
            limits = DocumentPickerCopyLimits(
                maxBytes = 4,
                alternate = DocumentPickerFileSizeOverride(5, emptyList(), listOf("jpeg"))
            )
        )
        result(multipleSelection("known", "unknown", "accepted"))
        awaitSettlement(promise)
        assertNull(promise.error)
        val assets = requireNotNull(promise.value?.assets)
        assertEquals(listOf(uri("known"), uri("unknown")), assets.take(2).map { it.uri })
        assertEquals(listOf(5L, 5L, 5L), assets.map { it.size })
        assertEquals(listOf("unknown", "accepted"), provider.opened)
        val copied = (pickerCacheFiles() - before).single()
        assertEquals(Uri.fromFile(copied), assets.last().uri)
        assertArrayEquals(provider.bytes, copied.readBytes())
    }

    @Test
    fun cancellationDoesNoProviderWorkAndImmediatelyAllowsAnotherPicker() {
        val first = pick()
        result(null, Activity.RESULT_CANCELED)
        assertEquals(true, first.value?.canceled)
        assertEquals(1, first.settlements)
        assertEquals(0, provider.reads)
        val next = pick(copy = false)
        result(Intent().setData(uri("next")))
        awaitSettlement(next)
        assertEquals(uri("next"), requireNotNull(next.value?.assets).single().uri)
    }

    @Test
    fun recreationKeepsThePickerButFinishingReleasesItAndLateResultsCannotSettleANewPicker() {
        val rotated = pick(copy = false)
        holder.post(EventName.ACTIVITY_DESTROYS)
        activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        assertEquals(0, rotated.settlements)
        result(Intent().setData(uri("rotated")))
        awaitSettlement(rotated)
        assertEquals(uri("rotated"), requireNotNull(rotated.value?.assets).single().uri)
        val first = pick(copy = false)
        val staleCode = lastCode
        activity.finish()
        holder.post(EventName.ACTIVITY_DESTROYS)
        assertEquals(1, first.settlements)
        assertEquals(true, first.value?.canceled)
        activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val next = pick(copy = false)
        result(null, Activity.RESULT_CANCELED, staleCode)
        assertEquals(0, next.settlements)
        result(Intent().setData(uri("next")))
        awaitSettlement(next)
        assertEquals(uri("next"), requireNotNull(next.value?.assets).single().uri)
    }

    @Test
    fun finishingReleasesAPendingBackupSaveButARecreatedHostCanDeliverItsResult() {
        val backup = com.wz.reader.BackupExportModule()
        appContext.registry.register(backup, null)
        val backupHolder = requireNotNull(appContext.registry.getModuleHolder(backup))
        // Expo's ModuleHolder test adapter supports ordinary AsyncFunction only.
        // Run the registered Coroutine body with the same Main dispatcher as Android.
        val registered = requireNotNull(backupHolder.definition.asyncFunctions["saveBackupDocument"])
        @Suppress("UNCHECKED_CAST")
        val save = registered.javaClass.getDeclaredField("body").apply { isAccessible = true }.get(registered)
            as suspend CoroutineScope.(Array<out Any?>) -> Any?
        fun start(promise: RecordingPromise): Int {
            appContext.mainQueue.launch {
                try { promise.resolve(save(arrayOf("test.json", "{}"))) }
                catch (failure: Exception) { promise.reject("ERR_BACKUP", failure.message, failure) }
            }
            var code: Int? = null
            awaitCondition("backup opens the document creator") {
                if (code == null) code = shadowOf(activity).nextStartedActivityForResult?.requestCode
                code != null
            }
            return requireNotNull(code)
        }
        fun cancel(code: Int) = backupHolder.post(EventName.ON_ACTIVITY_RESULT, activity,
            OnActivityResultPayload(code, Activity.RESULT_CANCELED, null))
        val first = RecordingPromise()
        val staleCode = start(first)
        backupHolder.post(EventName.ACTIVITY_DESTROYS)
        assertEquals(0, first.settlements)
        activity.finish()
        backupHolder.post(EventName.ACTIVITY_DESTROYS)
        awaitSettlement(first)
        assertEquals("canceled", first.exportedStatus)
        activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val next = RecordingPromise()
        val activeCode = start(next)
        cancel(staleCode)
        assertEquals(0, next.settlements)
        backupHolder.post(EventName.ACTIVITY_DESTROYS)
        activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        cancel(activeCode)
        awaitSettlement(next)
        assertNull(next.error)
        assertEquals("canceled", next.exportedStatus)
    }

    @Test
    fun destroyRejectsThePendingRequestBeforeMainScopeCancellation() {
        val promise = pick()
        holder.post(EventName.MODULE_DESTROY)
        assertEquals("A waiting picker must not retain an unresolved promise after module destruction", 1, promise.settlements)
        assertNotNull(promise.error)
        result(Intent().setData(uri("late")))
        shadowOf(Looper.getMainLooper()).idle()
        assertEquals(1, promise.settlements)
        assertEquals(0, provider.reads)
    }

    @Test
    fun cancellingTheScopeBeforeResultWorkStartsStillSettlesThePromise() {
        val promise = pick()
        result(Intent().setData(uri("queued")))
        appContext.mainQueue.cancel()
        awaitSettlement(promise)
        assertNotNull(promise.error)
        assertEquals(0, provider.reads)
    }

    @Test
    fun destroyWhileProviderIsBlockedRejectsOnceWithoutWaitingForIo() {
        provider.blockAt = PickerDocumentProvider.BlockAt.QUERY
        val promise = pick()
        result(Intent().setData(uri("in-flight")))
        shadowOf(Looper.getMainLooper()).idle()
        assertTrue(provider.entered.await(2, TimeUnit.SECONDS))
        assertFalse(provider.timedOut)
        assertEquals(0, promise.settlements)
        val destruction = Thread { holder.post(EventName.MODULE_DESTROY) }.apply { start() }
        destruction.join(1000)
        assertFalse("Module destruction must not wait for provider I/O", destruction.isAlive)
        assertEquals(1, promise.settlements)
        assertNotNull(promise.error)
        val destroyed = assertThrows(CodedException::class.java) { pick() }
        assertEquals("ERR_APP_CONTEXT_LOST", destroyed.code)
        provider.release.countDown()
        awaitCondition("Cancelled I/O must finish without a second settlement") {
            appContext.mainQueue.coroutineContext[Job]!!.children.none()
        }
        assertEquals(1, promise.settlements)
    }

    @Test
    fun providerFailureRejectsOnceAndReleasesThePickerForTheNextRequest() {
        provider.failRead = true
        val first = pick()
        result(Intent().setData(uri("bad")))
        awaitSettlement(first)
        assertNotNull(first.error)
        provider.failRead = false
        val next = pick(copy = false)
        result(Intent().setData(uri("next")))
        awaitSettlement(next)
        assertNull(next.error)
        assertEquals(uri("next"), requireNotNull(next.value?.assets).single().uri)
    }

    private fun pick(
        copy: Boolean = true,
        multiple: Boolean = false,
        promise: RecordingPromise = RecordingPromise(),
        types: List<String> = listOf("image/*"),
        limits: DocumentPickerCopyLimits? = null,
    ): RecordingPromise {
        holder.call("getDocumentAsync", arrayOf(DocumentPickerOptions(copy, types, multiple, limits)), promise)
        shadowOf(activity).nextStartedActivityForResult?.let {
            lastCode = it.requestCode
            lastIntent = it.intent
        }
        return promise
    }

    private fun pickerCacheFiles() = File(reactContext.cacheDir, "DocumentPicker").listFiles()?.toSet().orEmpty()

    private fun multipleSelection(first: String, vararg remaining: String) = Intent().apply {
        clipData = ClipData.newUri(reactContext.contentResolver, "files", uri(first)).apply {
            remaining.forEach { addItem(ClipData.Item(uri(it))) }
        }
    }

    private fun result(intent: Intent?, code: Int = Activity.RESULT_OK, requestCode: Int = lastCode) {
        harness.deliverActivityResult(requestCode, code, intent)
    }

    private fun awaitSettlement(promise: RecordingPromise) {
        awaitCondition("The picker must settle") { promise.settlements != 0 }
        assertEquals("The picker must settle exactly once", 1, promise.settlements)
    }

    private fun awaitCondition(message: String, condition: () -> Boolean) {
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5)
        while (!condition() && System.nanoTime() < deadline) {
            shadowOf(Looper.getMainLooper()).idle()
            Thread.sleep(5)
        }
        assertTrue(message, condition())
    }

    private class RecordingPromise : Promise {
        var settlements = 0
        var value: DocumentPickerResult? = null
        var exportedStatus: String? = null
        var error: String? = null
        var errorCause: Throwable? = null
        var settledOn: Thread? = null
        override fun resolve(value: Any?) {
            settledOn = Thread.currentThread()
            settlements++
            this.value = value as? DocumentPickerResult
            exportedStatus = (value as? Map<*, *>)?.get("status") as? String
        }
        override fun reject(code: String?, message: String?, cause: Throwable?) {
            settledOn = Thread.currentThread()
            settlements++
            errorCause = cause
            error = code ?: message ?: "rejected"
        }
    }

    class PickerDocumentProvider : ContentProvider() {
        enum class BlockAt { QUERY, OPEN }
        var blockAt: BlockAt? = null
        var failRead = false
        var failOpen: String? = null
        var unknownSize: String? = null
        var omitMetadata: String? = null
        var names: Map<String, String> = emptyMap()
        var types: Map<String, String> = emptyMap()
        val opened = mutableListOf<String>()
        var reads = 0
        var typeReads = 0
        val bytes = byteArrayOf(1, 2, 3, 4, 5)
        val secondBytes = bytes.reversedArray()
        val entered = CountDownLatch(1)
        val release = CountDownLatch(1)
        @Volatile var timedOut = false
        @Volatile var ioThread: Thread? = null

        private fun blockAt(point: BlockAt) {
            if (blockAt != point) return
            ioThread = Thread.currentThread()
            entered.countDown()
            if (!release.await(2, TimeUnit.SECONDS)) {
                timedOut = true
                throw IOException("Test provider remained blocked")
            }
        }

        override fun onCreate() = true
        override fun query(uri: Uri, projection: Array<out String>?, selection: String?, selectionArgs: Array<out String>?, sortOrder: String?): Cursor {
            reads++
            blockAt(BlockAt.QUERY)
            if (failRead) throw IOException("Provider failed to read metadata")
            val name = uri.lastPathSegment
            if (name == omitMetadata) return MatrixCursor(emptyArray())
            val extension = if (name == "accepted") "jpeg" else "png"
            return MatrixCursor(arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE, DocumentsContract.Document.COLUMN_LAST_MODIFIED)).apply {
                addRow(arrayOf<Any?>(names[name] ?: "$name.$extension", bytes.size.toLong().takeUnless { name == unknownSize }, 123L))
            }
        }
        override fun getType(uri: Uri): String {
            typeReads++
            return types[uri.lastPathSegment] ?: "image/png"
        }
        override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor {
            blockAt(BlockAt.OPEN)
            val name = requireNotNull(uri.lastPathSegment)
            opened.add(name)
            if (name == failOpen) throw IOException("Provider could not open this document")
            val file = File(requireNotNull(context).cacheDir, "picker-provider-${uri.lastPathSegment}.png")
            file.writeBytes(if (name == "second") secondBytes else bytes)
            return ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY)
        }
        override fun insert(uri: Uri, values: ContentValues?): Uri? = null
        override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?) = 0
        override fun update(uri: Uri, values: ContentValues?, selection: String?, selectionArgs: Array<out String>?) = 0
    }

    companion object {
        private const val AUTHORITY = "com.wz.reader.picker-test"
        private fun uri(name: String) = Uri.parse("content://$AUTHORITY/$name")
    }
}
