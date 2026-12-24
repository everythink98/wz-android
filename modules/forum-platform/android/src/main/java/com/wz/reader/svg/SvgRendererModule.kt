package com.wz.reader

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.system.Os
import android.util.Base64
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import com.facebook.react.BaseReactPackage
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReadableMap
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.module.model.ReactModuleInfo
import com.facebook.react.module.model.ReactModuleInfoProvider
import com.facebook.react.uimanager.UIManagerHelper
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.OutputStream
import java.io.StringReader
import java.nio.ByteBuffer
import java.nio.charset.CodingErrorAction
import java.security.MessageDigest
import java.util.ArrayDeque
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executor
import java.util.concurrent.Executors
import java.util.concurrent.FutureTask
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.atomic.AtomicReference
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.TimeUnit
import javax.xml.parsers.SAXParserFactory
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt
import kotlin.math.sqrt
import kotlinx.coroutines.CompletableJob
import kotlinx.coroutines.Job
import okhttp3.CacheControl
import okhttp3.Call
import okhttp3.Callback
import okhttp3.Request
import okhttp3.Response
import okio.Buffer
import okio.BufferedSource
import org.xml.sax.Attributes
import org.xml.sax.InputSource
import org.xml.sax.SAXException
import org.xml.sax.helpers.DefaultHandler

internal const val MAX_SVG_BYTES = 1024 * 1024
private const val MAX_AVATAR_SVG_BYTES = 64 * 1024
internal const val MAX_POSTER_EDGE = 4096
internal const val MAX_POSTER_PIXELS = 4_194_304L
internal const val MAX_SVG_CACHE_KEY_CHARS = 512
internal const val MAX_POSTER_CACHE_FILES = 32
internal const val MAX_POSTER_CACHE_BYTES = 64L * 1024L * 1024L
internal const val MAX_RENDER_REQUESTS = 32
private const val TOTAL_RENDER_TIMEOUT_MS = 30_000L
private const val DOCUMENT_FETCH_TIMEOUT_MS = 10_000L
private const val VISUAL_STATE_CALLBACK_TIMEOUT_MS = 2_000L
private const val VISUAL_SETTLE_DELAY_MS = 2_000L
private const val POSTER_CACHE_DIR = "svg-posters"

internal const val SVG_POSTER_CSP =
  "default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'none'; " +
    "connect-src 'none'; font-src 'none'; media-src 'none'; object-src 'none'; " +
    "frame-src 'none'; child-src 'none'; worker-src 'none'; manifest-src 'none'; " +
    "base-uri 'none'; form-action 'none'; navigate-to 'none'"

internal data class PosterDimensions(val width: Int, val height: Int)
internal data class SvgDocumentDimensions(val width: Double, val height: Double)

internal data class SvgPosterCacheEntry(
  val name: String,
  val size: Long,
  val lastModified: Long
)

internal fun boundedSvgFetchTimeoutMs(requestedMs: Double): Long =
  requestedMs.toLong().coerceIn(1L, DOCUMENT_FETCH_TIMEOUT_MS)

internal fun isCurrentSvgPageError(
  expectedPageUrl: String?,
  errorUrl: String,
  isForMainFrame: Boolean
): Boolean = isForMainFrame && expectedPageUrl != null && expectedPageUrl == errorUrl

internal data class SvgRootAttributes(
  val height: String?,
  val viewBox: String?,
  val width: String?
)

private data class PreparedPoster(
  val dimensions: PosterDimensions,
  val documentDimensions: SvgDocumentDimensions,
  val outputFile: File?,
  val html: String,
  val cacheHit: Boolean
)

private class SvgPosterException(
  val code: String,
  message: String,
  cause: Throwable? = null
) : Exception(message, cause)

private enum class SvgPagePhase { LOADING, AWAITING_VISUAL, AWAITING_CAPTURE, CAPTURING, ENCODING }

private sealed interface SvgRenderStage {
  object Reserved : SvgRenderStage
  object Queued : SvgRenderStage
  object Preparing : SvgRenderStage
  data class Page(val prepared: PreparedPoster, val url: String, val phase: SvgPagePhase) : SvgRenderStage
  object Settled : SvgRenderStage
}

private class RenderRequest(
  val id: Long,
  val context: Context,
  val svgBase64: String,
  val cacheKey: String?,
  totalTimeoutMs: Long,
  val promise: Promise,
  val job: CompletableJob
) {
  val deadlineUptimeMs = SystemClock.uptimeMillis() + totalTimeoutMs
  // Only the main thread advances the request. The encoder reads its permission before publishing.
  @Volatile private var stage: SvgRenderStage = SvgRenderStage.Reserved
  private val page get() = stage as? SvgRenderStage.Page
  val expired: Boolean get() = SystemClock.uptimeMillis() >= deadlineUptimeMs
  val canEncode: Boolean get() = job.isActive && page?.phase == SvgPagePhase.ENCODING && !expired
  val encodingFile: File? get() = page?.takeIf { it.phase == SvgPagePhase.ENCODING }?.prepared?.outputFile
  val expectedPageUrl: String? get() = page?.url
  var totalTimeout: Runnable? = null
  var visualTimeout: Runnable? = null

  fun queued() {
    check(stage === SvgRenderStage.Reserved)
    stage = SvgRenderStage.Queued
  }

  fun prepare() {
    check(stage === SvgRenderStage.Queued)
    stage = SvgRenderStage.Preparing
  }

  fun load(prepared: PreparedPoster, url: String): Boolean {
    if (!job.isActive || stage !== SvgRenderStage.Preparing) return false
    stage = SvgRenderStage.Page(prepared, url, SvgPagePhase.LOADING)
    return true
  }

  fun awaitVisual(url: String): Boolean =
    expectedPageUrl == url && advance(SvgPagePhase.LOADING, SvgPagePhase.AWAITING_VISUAL) != null

  fun visualReady(): Boolean = advance(SvgPagePhase.AWAITING_VISUAL, SvgPagePhase.AWAITING_CAPTURE) != null

  fun capture(): PreparedPoster? = advance(SvgPagePhase.AWAITING_CAPTURE, SvgPagePhase.CAPTURING)

  fun beginEncoding(): Boolean = advance(SvgPagePhase.CAPTURING, SvgPagePhase.ENCODING) != null

  // Each request loads one page. Duplicate or late callbacks cannot advance it twice.
  private fun advance(from: SvgPagePhase, to: SvgPagePhase): PreparedPoster? {
    val current = page ?: return null
    if (!job.isActive || current.phase != from) return null
    stage = current.copy(phase = to)
    return current.prepared
  }

  fun settle(): Boolean {
    if (stage === SvgRenderStage.Settled) return false
    stage = SvgRenderStage.Settled
    return true
  }
}

private val SVG_VIEWBOX_SPLIT = Regex("[\\s,]+")
private val SVG_LENGTH_PATTERN =
  Regex("^\\s*([+]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:[eE][+-]?\\d+)?)\\s*(?:([a-zA-Z%]+)\\s*)?$")
private val POSTER_HASH_PREFIX = "wz-svg-poster-v1".toByteArray(Charsets.UTF_8)
private val NO_STORE_HEADERS = mapOf("Cache-Control" to "no-store")
private val EMPTY_BYTES = ByteArray(0)
private val NO_CACHE_CONTROL = CacheControl.Builder().noCache().noStore().build()
private val svgSaxFactory = ThreadLocal.withInitial {
  SAXParserFactory.newInstance().apply { isNamespaceAware = true }
}

internal fun validateDecodedSvgSize(bytes: ByteArray) {
  if (bytes.isEmpty()) throw SvgPosterException("svg_invalid_input", "SVG 内容为空。")
  if (bytes.size > MAX_SVG_BYTES) throw SvgPosterException("svg_too_large", "SVG 超过 1 MiB 解码上限。")
}

internal fun validateSvgCacheKey(cacheKey: String) {
  if (
    cacheKey.isBlank() ||
    cacheKey.length > MAX_SVG_CACHE_KEY_CHARS ||
    cacheKey.any { it.code < 0x20 || it.code == 0x7f }
  ) throw SvgPosterException("svg_invalid_cache_key", "SVG 缓存标识无效。")
}

private fun validateBase64Envelope(value: String) {
  val maxEncodedLength = ((MAX_SVG_BYTES + 2) / 3) * 4
  if (value.isEmpty() || value.length > maxEncodedLength || value.length % 4 == 1) {
    throw SvgPosterException("svg_invalid_input", "SVG Base64 输入无效。")
  }
  var padding = 0
  for (index in value.indices) {
    val char = value[index]
    when {
      char in 'A'..'Z' || char in 'a'..'z' || char in '0'..'9' || char == '+' || char == '/' ->
        if (padding != 0) throw SvgPosterException("svg_invalid_input", "SVG Base64 输入无效。")
      char == '=' -> {
        padding += 1
        if (padding > 2 || index < value.length - 2 || value.length % 4 != 0) {
          throw SvgPosterException("svg_invalid_input", "SVG Base64 输入无效。")
        }
      }
      else -> throw SvgPosterException("svg_invalid_input", "SVG Base64 输入无效。")
    }
  }
}

private fun decodeSvgBase64(svgBase64: String): ByteArray {
  validateBase64Envelope(svgBase64)
  return try {
    Base64.decode(svgBase64, Base64.NO_WRAP)
  } catch (error: IllegalArgumentException) {
    throw SvgPosterException("svg_invalid_input", "SVG Base64 输入无效。", error)
  }
}

private fun decodeSvgText(bytes: ByteArray): String {
  validateDecodedSvgSize(bytes)
  return try {
    Charsets.UTF_8.newDecoder()
      .onMalformedInput(CodingErrorAction.REPORT)
      .onUnmappableCharacter(CodingErrorAction.REPORT)
      .decode(ByteBuffer.wrap(bytes))
      .toString()
  } catch (error: Exception) {
    throw SvgPosterException("svg_invalid_input", "SVG 不是有效的 UTF-8 文本。", error)
  }
}

private fun validatedSvgRootAttributes(svg: String): SvgRootAttributes {
  if (svg.contains("<!DOCTYPE", ignoreCase = true) || svg.contains("<!ENTITY", ignoreCase = true)) {
    throw SvgPosterException("svg_invalid_input", "SVG 不允许 DTD 或实体声明。")
  }
  var rootName: String? = null
  var rootUri: String? = null
  var rootAttributes: SvgRootAttributes? = null
  try {
    svgSaxFactory.get()!!.newSAXParser().parse(
      InputSource(StringReader(svg.removePrefix("\uFEFF"))),
      object : DefaultHandler() {
        override fun resolveEntity(publicId: String?, systemId: String?): InputSource =
          throw SAXException("external entity blocked")

        override fun startElement(uri: String?, localName: String?, qName: String?, attributes: Attributes) {
          if (rootAttributes != null) return
          rootName = localName?.takeIf { it.isNotEmpty() } ?: qName
          rootUri = uri
          rootAttributes = SvgRootAttributes(
            height = attributes.getValue("height"),
            viewBox = attributes.getValue("viewBox"),
            width = attributes.getValue("width")
          )
        }
      }
    )
  } catch (error: Exception) {
    throw SvgPosterException("svg_invalid_input", "SVG XML 结构无效。", error)
  }
  val attributes = rootAttributes
  if (
    attributes == null ||
    !rootName.equals("svg", ignoreCase = true) ||
    (!rootUri.isNullOrEmpty() && rootUri != "http://www.w3.org/2000/svg")
  ) throw SvgPosterException("svg_invalid_input", "SVG 根元素无效。")
  return attributes
}

internal fun validateSvgDocument(svg: String) {
  validatedSvgRootAttributes(svg)
}

internal fun isValidSvgDocument(bytes: ByteArray): Boolean = try {
  validateSvgDocument(decodeSvgText(bytes))
  true
} catch (_: SvgPosterException) {
  false
}

private fun positiveFinite(value: Double?): Double? = value?.takeIf { it.isFinite() && it > 0.0 }

private fun parseViewBox(value: String?): Pair<Double, Double>? {
  val values = value?.split(SVG_VIEWBOX_SPLIT)?.mapNotNull(String::toDoubleOrNull) ?: return null
  if (values.size != 4) return null
  val width = positiveFinite(values[2]) ?: return null
  val height = positiveFinite(values[3]) ?: return null
  return width to height
}

private fun parseSvgLength(value: String?): Double? {
  val match = value?.let(SVG_LENGTH_PATTERN::matchEntire) ?: return null
  val number = positiveFinite(match.groupValues[1].toDoubleOrNull()) ?: return null
  val pixels = when (match.groupValues[2].lowercase(Locale.US)) {
    "", "px" -> number
    "in" -> number * 96.0
    "cm" -> number * 96.0 / 2.54
    "mm" -> number * 96.0 / 25.4
    "q" -> number * 96.0 / 101.6
    "pt" -> number * 96.0 / 72.0
    "pc" -> number * 16.0
    else -> return null
  }
  return positiveFinite(pixels)
}

internal fun computeSvgPosterDimensions(screenWidthPx: Int, svg: String): PosterDimensions =
  computeSvgPosterDimensions(screenWidthPx, svgDocumentDimensions(svg))

internal fun svgDocumentDimensions(svg: String): SvgDocumentDimensions? =
  svgDocumentDimensions(validatedSvgRootAttributes(svg))

private fun svgDocumentDimensions(attributes: SvgRootAttributes): SvgDocumentDimensions? {
  val explicitWidth = parseSvgLength(attributes.width)
  val explicitHeight = parseSvgLength(attributes.height)
  val viewBox = parseViewBox(attributes.viewBox)
  val intrinsic = when {
    explicitWidth != null && explicitHeight != null -> explicitWidth to explicitHeight
    explicitWidth != null && viewBox != null ->
      explicitWidth to (explicitWidth * viewBox.second / viewBox.first)
    explicitHeight != null && viewBox != null ->
      (explicitHeight * viewBox.first / viewBox.second) to explicitHeight
    viewBox != null -> viewBox
    else -> return null
  }
  val width = positiveFinite(intrinsic.first) ?: return null
  val height = positiveFinite(intrinsic.second) ?: return null
  return SvgDocumentDimensions(width, height)
}

private fun computeSvgPosterDimensions(
  screenWidthPx: Int,
  documentDimensions: SvgDocumentDimensions?
): PosterDimensions {
  val intrinsic = documentDimensions ?: SvgDocumentDimensions(300.0, 150.0)
  val ratio = (intrinsic.height / intrinsic.width)
    .coerceIn(1.0 / MAX_POSTER_EDGE.toDouble(), MAX_POSTER_EDGE.toDouble())
  var width = screenWidthPx.coerceIn(1, MAX_POSTER_EDGE).toDouble()
  var height = width * ratio
  val scale = minOf(
    1.0,
    MAX_POSTER_EDGE.toDouble() / max(width, height),
    sqrt(MAX_POSTER_PIXELS.toDouble() / (width * height))
  )
  width *= scale
  height *= scale
  var outputWidth = width.roundToInt().coerceIn(1, MAX_POSTER_EDGE)
  var outputHeight = height.roundToInt().coerceIn(1, MAX_POSTER_EDGE)
  val roundedPixels = outputWidth.toLong() * outputHeight.toLong()
  if (roundedPixels > MAX_POSTER_PIXELS) {
    val correction = sqrt(MAX_POSTER_PIXELS.toDouble() / roundedPixels.toDouble())
    outputWidth = (outputWidth * correction).toInt().coerceAtLeast(1)
    outputHeight = (outputHeight * correction).toInt().coerceAtLeast(1)
  }
  return PosterDimensions(outputWidth, outputHeight)
}

internal fun buildSvgPosterHtml(svgBase64: String, width: Int, height: Int): String {
  validateBase64Envelope(svgBase64)
  return formatSvgPosterHtml(svgBase64, width, height)
}

private fun formatSvgPosterHtml(svgBase64: String, width: Int, height: Int): String {
  require(width in 1..MAX_POSTER_EDGE && height in 1..MAX_POSTER_EDGE)
  require(width.toLong() * height.toLong() <= MAX_POSTER_PIXELS)
  return """<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="$SVG_POSTER_CSP">
  <meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
  <style>${com.wz.reader.platform.BuildConfig.SVG_POSTER_CSS}</style>
</head>
<body><img alt="" width="$width" height="$height" src="data:image/svg+xml;base64,$svgBase64"></body>
</html>"""
}

internal fun svgPosterCacheEntriesToEvict(
  entries: List<SvgPosterCacheEntry>,
  protectedName: String?,
  maxFiles: Int = MAX_POSTER_CACHE_FILES,
  maxBytes: Long = MAX_POSTER_CACHE_BYTES
): Set<String> {
  require(maxFiles >= 0 && maxBytes >= 0)
  var keptFiles = 0
  var keptBytes = 0L
  for (entry in entries) {
    if (entry.name == protectedName) {
      keptFiles += 1
      keptBytes += entry.size.coerceAtLeast(0L)
    }
  }
  val evictions = linkedSetOf<String>()
  entries
    .asSequence()
    .filter { it.name != protectedName }
    .sortedWith(compareByDescending<SvgPosterCacheEntry> { it.lastModified }.thenBy { it.name })
    .forEach { entry ->
      val size = entry.size.coerceAtLeast(0L)
      if (keptFiles < maxFiles && keptBytes + size <= maxBytes) {
        keptFiles += 1
        keptBytes += size
      } else {
        evictions.add(entry.name)
      }
    }
  return evictions
}

internal fun sha256PosterFileName(
  cacheKey: String,
  svgBytes: ByteArray,
  dimensions: PosterDimensions
): String {
  val digest = MessageDigest.getInstance("SHA-256")
  digest.update(POSTER_HASH_PREFIX)
  digest.update(cacheKey.toByteArray(Charsets.UTF_8))
  digest.update(0.toByte())
  digest.update(svgBytes)
  val w = dimensions.width
  val h = dimensions.height
  digest.update(byteArrayOf(
    (w ushr 24).toByte(), (w ushr 16).toByte(), (w ushr 8).toByte(), w.toByte(),
    (h ushr 24).toByte(), (h ushr 16).toByte(), (h ushr 8).toByte(), h.toByte()
  ))
  return digest.digest().toHexString() + ".png"
}

internal fun validCachedPosterBounds(width: Int, height: Int, expected: PosterDimensions): Boolean =
  width == expected.width && height == expected.height &&
    width in 1..MAX_POSTER_EDGE && height in 1..MAX_POSTER_EDGE &&
    width.toLong() * height.toLong() <= MAX_POSTER_PIXELS

private fun validCachedPoster(file: File, expected: PosterDimensions): Boolean {
  if (!file.isFile || file.length() !in 1L..MAX_POSTER_CACHE_BYTES) return false
  val options = BitmapFactory.Options().apply { inJustDecodeBounds = true }
  BitmapFactory.decodeFile(file.absolutePath, options)
  return options.outMimeType.equals("image/png", ignoreCase = true) &&
    validCachedPosterBounds(options.outWidth, options.outHeight, expected)
}

private fun pruneSvgPosterCache(cacheDir: File, protectedName: String?) {
  val files = cacheDir.listFiles() ?: return
  val posters = ArrayList<File>()
  val sizes = LongArray(files.size)
  var available = MAX_POSTER_CACHE_BYTES
  for (file in files) {
    when {
      file.name.endsWith(".tmp") && file.isFile -> file.delete()
      file.name.endsWith(".png") && file.isFile -> {
        val size = file.length()
        sizes[posters.size] = size
        posters.add(file)
        if (available >= 0) available -= size
      }
    }
  }
  if (posters.size <= MAX_POSTER_CACHE_FILES && available >= 0) return

  val entries = posters.mapIndexed { index, file ->
    SvgPosterCacheEntry(file.name, sizes[index], file.lastModified())
  }
  val evictions = svgPosterCacheEntriesToEvict(entries, protectedName)
  for (file in posters) if (file.name in evictions) file.delete()
}

internal fun findCachedSvgPoster(outputFile: File, valid: (File) -> Boolean): Boolean {
  val cacheDir = requireNotNull(outputFile.parentFile)
  val hit = valid(outputFile)
  if (hit) outputFile.setLastModified(System.currentTimeMillis())
  pruneSvgPosterCache(cacheDir, outputFile.name.takeIf { hit })
  return hit
}

private fun preparePoster(request: RenderRequest): PreparedPoster {
  request.cacheKey?.let(::validateSvgCacheKey)
  val bytes = decodeSvgBase64(request.svgBase64)
  val attributes = validatedSvgRootAttributes(decodeSvgText(bytes))
  val screenWidthPx = request.context.resources.displayMetrics.widthPixels
  val intrinsic = svgDocumentDimensions(attributes)
  val dimensions = computeSvgPosterDimensions(screenWidthPx, intrinsic)
  val documentDimensions = intrinsic
    ?: SvgDocumentDimensions(dimensions.width.toDouble(), dimensions.height.toDouble())
  val outputFile = request.cacheKey?.let { key ->
    val cacheDir = File(request.context.cacheDir, POSTER_CACHE_DIR)
    if (!cacheDir.exists() && !cacheDir.mkdirs()) {
      throw SvgPosterException("svg_cache_failed", "无法创建 SVG 海报缓存目录。")
    }
    if (!cacheDir.isDirectory) {
      throw SvgPosterException("svg_cache_failed", "SVG 海报缓存路径无效。")
    }
    val file = File(cacheDir, sha256PosterFileName(key, bytes, dimensions))
    if (findCachedSvgPoster(file) { validCachedPoster(it, dimensions) }) {
      return PreparedPoster(dimensions, documentDimensions, file, "", true)
    }
    if (file.exists()) file.delete()
    file
  }
  val html = formatSvgPosterHtml(Base64.encodeToString(bytes, Base64.NO_WRAP), dimensions.width, dimensions.height)
  return PreparedPoster(dimensions, documentDimensions, outputFile, html, false)
}

internal fun drawSvgPosterBitmap(dimensions: PosterDimensions, draw: (Bitmap) -> Unit): Bitmap {
  val bitmap = Bitmap.createBitmap(dimensions.width, dimensions.height, Bitmap.Config.ARGB_8888)
  try {
    return bitmap.also(draw)
  } catch (error: Throwable) {
    bitmap.recycle()
    throw error
  }
}

/** The serial writer may have renamed one file whose success the main thread has not accepted yet. */
internal class SvgPosterPublication {
  private val pending = AtomicReference<File?>(null)

  fun wrote(file: File) {
    check(pending.compareAndSet(null, file))
  }

  fun accept(file: File) {
    check(pending.compareAndSet(file, null))
  }

  fun discardUnaccepted(): Boolean {
    val file = pending.get() ?: return true
    return try {
      if (!file.delete() && file.exists()) return false
      pending.compareAndSet(file, null)
    } catch (_: SecurityException) {
      false
    } catch (_: OutOfMemoryError) {
      false
    }
  }
}

private class InlinePosterPng : ByteArrayOutputStream() {
  fun dataUri() = "data:image/png;base64," + Base64.encodeToString(buf, 0, count, Base64.NO_WRAP)
}

internal fun encodeSvgPosterPng(bitmap: Bitmap, output: OutputStream) {
  if (!bitmap.compress(Bitmap.CompressFormat.PNG, 100, output)) {
    throw SvgPosterException("svg_render_failed", "SVG 海报 PNG 编码失败。")
  }
}

private fun writePosterBitmap(
  request: RenderRequest,
  bitmap: Bitmap,
  outputFile: File,
  publication: SvgPosterPublication,
  encodePng: (Bitmap, OutputStream) -> Unit
): Boolean {
  val tempFile = File(outputFile.parentFile, ".${outputFile.nameWithoutExtension}.tmp")
  if (tempFile.exists()) tempFile.delete()
  try {
    FileOutputStream(tempFile).use { output ->
      encodePng(bitmap, output)
      if (!request.canEncode) return false
      output.flush()
      output.fd.sync()
    }
    if (!request.canEncode) return false
    Os.rename(tempFile.absolutePath, outputFile.absolutePath)
    publication.wrote(outputFile)
    pruneSvgPosterCache(checkNotNull(outputFile.parentFile), outputFile.name)
    return true
  } finally {
    tempFile.delete()
  }
}

internal fun boundedSvgBytes(source: BufferedSource, maxBytes: Int = MAX_SVG_BYTES): ByteArray? {
  val buffer = Buffer()
  var total = 0L
  while (total <= maxBytes.toLong()) {
    val read = source.read(buffer, min(8192L, maxBytes.toLong() + 1L - total))
    if (read == -1L) return buffer.readByteArray()
    total += read
  }
  return null
}

internal fun isSvgResponseContentType(value: String?): Boolean {
  val mime = value?.substringBefore(';')?.trim()?.lowercase(Locale.US)
  return mime == "image/svg+xml" || mime == "application/svg+xml"
}

private object SvgDocumentFetcherRuntime {
  private val mainHandler = Handler(Looper.getMainLooper())

  fun fetch(
    calls: Call.Factory, url: String, headers: ReadableMap, timeoutMs: Double,
    promise: Promise, job: CompletableJob, avatar: Boolean = false
  ) {
    val parsed = Uri.parse(url)
    if (parsed.scheme != "http" && parsed.scheme != "https") {
      if (job.complete()) promise.reject("svg_invalid_url", "SVG 地址无效。")
      return
    }
    val request = try {
      Request.Builder()
        .url(url)
        .cacheControl(NO_CACHE_CONTROL)
        .tag(ImageRequestPurpose::class.java, ImageRequestPurpose.SVG_PROBE)
        .apply {
          val iterator = headers.keySetIterator()
          while (iterator.hasNextKey()) {
            val name = iterator.nextKey()
            headers.getString(name)?.let { header(name, it) }
          }
        }
        .build()
    } catch (error: Exception) {
      if (job.complete()) promise.reject("svg_invalid_request", "SVG 请求无效。", error)
      return
    }
    val call = calls.newCall(request)
    val maxBytes = if (avatar) MAX_AVATAR_SVG_BYTES else MAX_SVG_BYTES
    call.timeout().timeout(boundedSvgFetchTimeoutMs(timeoutMs), TimeUnit.MILLISECONDS)
    job.invokeOnCompletion { cause -> if (cause != null) call.cancel() }
    if (!job.isActive) return
    fun resolveOnMain(value: Any?) { mainHandler.post { if (job.complete()) promise.resolve(value) } }
    fun rejectFetch(error: IOException) {
      mainHandler.post {
        if (!job.complete()) return@post
        if (error.isNetworkTimeout()) promise.reject("svg_fetch_timeout", "SVG 读取超时。", error)
        else promise.reject("svg_fetch_failed", "SVG 读取失败。", error)
      }
    }
    call.enqueue(object : Callback {
      override fun onFailure(call: Call, error: IOException) = rejectFetch(error)

      override fun onResponse(call: Call, response: Response) {
        response.use {
          if (!job.isActive) return
          val contentType = response.header("Content-Type")
          val unspecified = avatar && (
            contentType.isNullOrBlank() || contentType.substringBefore(';').trim().equals("application/octet-stream", true)
          )
          val body = response.body
          if (!response.isSuccessful || (!isSvgResponseContentType(contentType) && !unspecified) ||
            body == null || body.contentLength() > maxBytes
          ) return resolveOnMain(null)
          val bytes = try {
            boundedSvgBytes(body.source(), maxBytes)
          } catch (error: IOException) {
            return rejectFetch(error)
          } ?: return resolveOnMain(null)
          if (!job.isActive) return
          resolveOnMain(Arguments.createMap().apply {
            putString("base64", Base64.encodeToString(bytes, Base64.NO_WRAP))
            putBoolean("noStore", response.cacheControl.noStore)
          })
        }
      }
    })
  }
}

private sealed class SvgRendererLease(val view: WebView) {
  class Configuring(view: WebView) : SvgRendererLease(view)
  class Ready(view: WebView) : SvgRendererLease(view)
  class Clearing(view: WebView, val timeout: Runnable) : SvgRendererLease(view)
}

private val svgPosterRenderer by lazy {
  SvgPosterRenderer(Executors.newSingleThreadExecutor { runnable ->
    Thread(runnable, "wz-svg-poster").apply { isDaemon = true }
  })
}

/** Cache preparation, encoding and rollback share one serial executor. */
internal class SvgPosterRenderer(
  private val workExecutor: Executor,
  private val createWebView: (Context) -> WebView = { WebView(it) },
  private val encodePng: (Bitmap, OutputStream) -> Unit = ::encodeSvgPosterPng
) {
  private val mainHandler = Handler(Looper.getMainLooper())
  private val publication = SvgPosterPublication()
  private val ids = AtomicLong(1L)
  private val admittedRequests = AtomicInteger(0)
  private val queue = ArrayDeque<RenderRequest>()
  private var active: RenderRequest? = null
  private var rendererLease: SvgRendererLease? = null
  private val webView: WebView? get() = rendererLease?.view
  private val webViewCreations = AtomicInteger(0)
  private val webViewDestructions = AtomicInteger(0)

  fun webViewCreationCount(): Int = webViewCreations.get()

  fun webViewDestructionCount(): Int = webViewDestructions.get()

  fun hasRetainedWebView(): Boolean {
    check(Looper.myLooper() == Looper.getMainLooper())
    return webView != null
  }

  fun enqueue(
    context: Context, svgBase64: String, cacheKey: String?, timeoutMs: Long,
    promise: Promise, job: CompletableJob = Job()
  ) {
    if (!tryAdmit()) {
      if (job.complete()) promise.reject("svg_queue_full", "SVG 海报渲染队列已满。")
      return
    }
    val request = RenderRequest(
      ids.getAndIncrement(), context, svgBase64, cacheKey,
      timeoutMs.coerceIn(1L, TOTAL_RENDER_TIMEOUT_MS), promise, job
    )
    job.invokeOnCompletion { cause ->
      if (cause != null) mainHandler.post { settle(request, success = false) {} }
    }
    mainHandler.post {
      if (!job.isActive) return@post
      val remainingMs = request.deadlineUptimeMs - SystemClock.uptimeMillis()
      if (remainingMs <= 0L) return@post timeout(request)
      val timeout = Runnable { timeout(request) }
      request.totalTimeout = timeout
      mainHandler.postDelayed(timeout, remainingMs)
      request.queued()
      queue.addLast(request)
      startNext()
    }
  }

  private fun tryAdmit(): Boolean {
    while (true) {
      val current = admittedRequests.get()
      if (current >= MAX_RENDER_REQUESTS) return false
      if (admittedRequests.compareAndSet(current, current + 1)) return true
    }
  }

  private fun startNext() {
    check(Looper.myLooper() == Looper.getMainLooper())
    if (active != null || rendererLease is SvgRendererLease.Clearing) return
    val request = queue.pollFirst() ?: return
    if (!request.job.isActive) return settle(request, success = false) {}
    request.prepare()
    active = request
    submitRequestWork(request, "svg_render_failed", "SVG 海报准备失败。") {
      // The immediate rollback may have been rejected. Never reuse that file as a cache hit.
      if (request.cacheKey != null && !publication.discardUnaccepted()) {
        throw SvgPosterException("svg_cache_failed", "无法清理未确认的 SVG 海报缓存。")
      }
      val prepared = preparePoster(request)
      mainHandler.post {
        if (active !== request || !request.job.isActive) return@post
        if (prepared.cacheHit) {
          succeed(request, prepared, Uri.fromFile(checkNotNull(prepared.outputFile)).toString())
        } else {
          loadPoster(request, prepared)
        }
      }
    }
  }

  private fun submitRequestWork(
    request: RenderRequest,
    fallbackCode: String,
    fallbackMessage: String,
    cleanup: (() -> Unit)? = null,
    work: () -> Unit
  ) {
    val task = FutureTask {
      try {
        work()
      } catch (error: OutOfMemoryError) {
        mainHandler.post { fail(request, "svg_render_oom", "SVG 海报渲染内存不足。", error) }
      } catch (error: SvgPosterException) {
        mainHandler.post { fail(request, error.code, error.message ?: fallbackMessage, error) }
      } catch (error: Exception) {
        mainHandler.post { fail(request, fallbackCode, error.message ?: fallbackMessage, error) }
      }
    }
    val cancellation = request.job.invokeOnCompletion { cause -> if (cause != null) task.cancel(true) }
    val accepted = submit {
      try {
        task.run()
      } finally {
        cancellation.dispose()
        cleanup?.invoke()
      }
    }
    if (!accepted) {
      cancellation.dispose()
      cleanup?.invoke()
      fail(request, "svg_render_failed", "SVG 海报处理线程不可用。", null)
    }
  }

  private fun submit(task: Runnable): Boolean = try {
    workExecutor.execute(task)
    true
  } catch (_: RejectedExecutionException) {
    false
  } catch (_: SecurityException) {
    false
  } catch (_: OutOfMemoryError) {
    false
  }

  @SuppressLint("SetJavaScriptEnabled")
  private fun rendererWebView(context: Context): WebView {
    (rendererLease as? SvgRendererLease.Ready)?.let { return it.view }
    check(rendererLease == null)
    check(Looper.myLooper() == Looper.getMainLooper())
    val created = createWebView(context.applicationContext)
    rendererLease = SvgRendererLease.Configuring(created)
    webViewCreations.incrementAndGet()
    created.setBackgroundColor(Color.TRANSPARENT)
    created.setLayerType(View.LAYER_TYPE_SOFTWARE, null)
    created.isFocusable = false
    created.isFocusableInTouchMode = false
    created.isLongClickable = false
    created.setDownloadListener { _, _, _, _, _ -> Unit }
    created.settings.apply {
      javaScriptEnabled = false
      javaScriptCanOpenWindowsAutomatically = false
      allowFileAccess = false
      allowContentAccess = false
      blockNetworkLoads = true
      blockNetworkImage = true
      loadsImagesAutomatically = true
      domStorageEnabled = false
      setGeolocationEnabled(false)
      setSupportMultipleWindows(false)
      builtInZoomControls = false
      displayZoomControls = false
      loadWithOverviewMode = false
      useWideViewPort = false
      mediaPlaybackRequiresUserGesture = true
      cacheMode = WebSettings.LOAD_NO_CACHE
      mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
    }
    CookieManager.getInstance().setAcceptThirdPartyCookies(created, false)
    created.webViewClient = object : WebViewClient() {
      override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean = true

      override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
        if (request.url.scheme.equals("data", ignoreCase = true)) null else blockedWebResource()

      override fun onPageFinished(view: WebView, url: String) {
        val lease = rendererLease
        if (lease is SvgRendererLease.Clearing && lease.view === view && url == "about:blank" && view.url == "about:blank") {
          mainHandler.removeCallbacks(lease.timeout)
          rendererLease = SvgRendererLease.Ready(view)
          startNext()
          return
        }
        pageFinished(view, url)
      }

      override fun onReceivedError(
        view: WebView,
        request: WebResourceRequest,
        error: WebResourceError
      ) {
        if (webView !== view) return
        val current = active ?: return
        if (isCurrentSvgPageError(current.expectedPageUrl, request.url.toString(), request.isForMainFrame)) {
          fail(current, "svg_page_failed", "Chromium 无法加载 SVG 海报页面。", null)
        }
      }

      override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
        if (!destroyRenderer(view)) return true
        val current = active
        if (current?.expectedPageUrl != null) fail(current, "svg_renderer_gone", "Chromium SVG 渲染进程已退出。", null)
        else startNext()
        return true
      }
    }
    rendererLease = SvgRendererLease.Ready(created)
    return created
  }

  private fun blockedWebResource(): WebResourceResponse = WebResourceResponse(
    "text/plain", "UTF-8", 403, "Blocked", NO_STORE_HEADERS, ByteArrayInputStream(EMPTY_BYTES)
  )

  private fun loadPoster(request: RenderRequest, prepared: PreparedPoster) {
    try {
      val view = rendererWebView(request.context)
      val widthSpec = View.MeasureSpec.makeMeasureSpec(prepared.dimensions.width, View.MeasureSpec.EXACTLY)
      val heightSpec = View.MeasureSpec.makeMeasureSpec(prepared.dimensions.height, View.MeasureSpec.EXACTLY)
      view.measure(widthSpec, heightSpec)
      view.layout(0, 0, prepared.dimensions.width, prepared.dimensions.height)
      view.scrollTo(0, 0)
      val pageUrl = "https://svg-renderer.invalid/render/" + request.id + "/"
      if (!request.load(prepared, pageUrl)) return
      view.loadDataWithBaseURL(pageUrl, prepared.html, "text/html", "UTF-8", pageUrl)
    } catch (error: OutOfMemoryError) {
      fail(request, "svg_render_oom", "SVG 海报渲染内存不足。", error)
    } catch (error: Exception) {
      fail(request, "svg_render_failed", error.message ?: "Chromium SVG 渲染启动失败。", error)
    }
  }

  private fun pageFinished(view: WebView, url: String) {
    val request = active ?: return
    if (webView !== view || !request.awaitVisual(url)) return
    val visualTimeout = Runnable {
      fail(request, "svg_visual_timeout", "Chromium SVG 稳定帧等待超时。", null)
    }
    request.visualTimeout = visualTimeout
    mainHandler.postDelayed(visualTimeout, VISUAL_STATE_CALLBACK_TIMEOUT_MS)
    try {
      view.postVisualStateCallback(request.id, object : WebView.VisualStateCallback() {
        override fun onComplete(requestId: Long) {
          if (requestId != request.id || active !== request || webView !== view || !request.visualReady()) {
            return
          }
          request.visualTimeout?.let(mainHandler::removeCallbacks)
          val stableCapture = Runnable { capturePoster(request, view) }
          request.visualTimeout = stableCapture
          mainHandler.postDelayed(stableCapture, VISUAL_SETTLE_DELAY_MS)
        }
      })
    } catch (error: Exception) {
      fail(request, "svg_render_failed", error.message ?: "Chromium SVG 稳定帧请求失败。", error)
    }
  }

  private fun capturePoster(request: RenderRequest, view: WebView) {
    if (active !== request || webView !== view) return
    val prepared = request.capture() ?: return
    android.os.Trace.beginSection("WZ.Svg.Poster.Capture")
    val bitmap = try {
      drawSvgPosterBitmap(prepared.dimensions) { target ->
        val canvas = Canvas(target)
        android.os.Trace.beginSection("WZ.Svg.Poster.Draw")
        try {
          view.draw(canvas)
        } finally {
          android.os.Trace.endSection()
        }
      }
    } catch (error: OutOfMemoryError) {
      fail(request, "svg_render_oom", "SVG 海报渲染内存不足。", error)
      return
    } catch (error: Exception) {
      fail(request, "svg_render_failed", error.message ?: "SVG 海报取帧失败。", error)
      return
    } finally {
      android.os.Trace.endSection()
    }
    if (!request.beginEncoding()) {
      bitmap.recycle()
      return
    }
    submitRequestWork(request, "svg_cache_failed", "SVG 海报写入失败。", cleanup = bitmap::recycle) {
      if (!request.canEncode) return@submitRequestWork
      val uri = prepared.outputFile?.let { file ->
        if (!writePosterBitmap(request, bitmap, file, publication, encodePng)) return@submitRequestWork
        Uri.fromFile(file).toString()
      } ?: InlinePosterPng().use { png ->
        encodePng(bitmap, png)
        if (!request.canEncode) return@submitRequestWork
        png.dataUri()
      }
      mainHandler.post { succeed(request, prepared, uri) }
    }
  }

  private fun timeout(request: RenderRequest) =
    fail(request, "svg_render_timeout", "SVG 海报渲染总超时。", null)

  private fun succeed(request: RenderRequest, prepared: PreparedPoster, uri: String) {
    if (request.expired) return timeout(request)
    settle(request, success = true) {
      request.promise.resolve(Arguments.createMap().apply {
        putString("uri", uri)
        putDouble("documentWidth", prepared.documentDimensions.width)
        putDouble("documentHeight", prepared.documentDimensions.height)
        putInt("width", prepared.dimensions.width)
        putInt("height", prepared.dimensions.height)
      })
    }
  }

  private fun fail(request: RenderRequest, code: String, message: String, error: Throwable?) {
    settle(request, success = false) {
      if (error == null) request.promise.reject(code, message)
      else request.promise.reject(code, message, error)
    }
  }

  private inline fun settle(request: RenderRequest, success: Boolean, notify: () -> Unit) {
    check(Looper.myLooper() == Looper.getMainLooper())
    val file = request.encodingFile
    if (!request.settle()) return
    val completed = request.job.complete()
    request.totalTimeout?.let(mainHandler::removeCallbacks)
    request.visualTimeout?.let(mainHandler::removeCallbacks)
    request.totalTimeout = null
    request.visualTimeout = null
    val wasActive = active === request
    if (wasActive) active = null else queue.remove(request)
    admittedRequests.decrementAndGet()
    if (file != null) {
      // A timeout can race rename or its receipt. Roll back on the serial worker before the next lookup.
      if (success && completed) publication.accept(file) else submit { publication.discardUnaccepted() }
    }
    if (wasActive && !completed) webView?.let(::destroyRenderer)
    else if (wasActive || (active == null && queue.isEmpty())) releaseRendererAfterSettle()
    if (completed) notify()
    startNext()
  }

  private fun releaseRendererAfterSettle() {
    val view = webView ?: return
    if (rendererLease is SvgRendererLease.Configuring || queue.isEmpty()) {
      destroyRenderer(view)
      return
    }
    try {
      view.stopLoading()
      // A subsequent loadDataWithBaseURL can be treated as a reload while the previous
      // data URL is still committed. Await this navigation before reusing the renderer.
      val timeout = object : Runnable {
        override fun run() {
          if ((rendererLease as? SvgRendererLease.Clearing)?.timeout !== this) return
          destroyRenderer(view)
          startNext()
        }
      }
      rendererLease = SvgRendererLease.Clearing(view, timeout)
      mainHandler.postDelayed(timeout, VISUAL_STATE_CALLBACK_TIMEOUT_MS)
      view.loadUrl("about:blank")
    } catch (_: Exception) {
      destroyRenderer(view)
    }
  }

  private fun destroyRenderer(view: WebView): Boolean {
    if (webView !== view) return false
    (rendererLease as? SvgRendererLease.Clearing)?.timeout?.let(mainHandler::removeCallbacks)
    rendererLease = null
    try {
      view.destroy()
      webViewDestructions.incrementAndGet()
    } catch (_: Exception) {
    }
    return true
  }
}

internal fun svgPosterWebViewCreationCount(): Int = svgPosterRenderer.webViewCreationCount()
internal fun svgPosterWebViewDestructionCount(): Int = svgPosterRenderer.webViewDestructionCount()
internal fun hasRetainedSvgPosterWebView(): Boolean = svgPosterRenderer.hasRetainedWebView()

internal fun enqueueSvgPosterForTest(
  context: Context,
  svgBase64: String,
  cacheKey: String?,
  promise: Promise,
  timeoutMs: Long = TOTAL_RENDER_TIMEOUT_MS
) = svgPosterRenderer.enqueue(context.applicationContext, svgBase64, cacheKey, timeoutMs, promise)

internal fun awaitSvgFrame(view: WebView, tag: Int, lifetime: Job, promise: Promise) {
  val handler = Handler(Looper.getMainLooper())
  val pending = Job(lifetime)
  val timeout = Runnable { pending.cancel() }
  val listener = object : View.OnAttachStateChangeListener {
    override fun onViewAttachedToWindow(v: View) = Unit
    override fun onViewDetachedFromWindow(v: View) = pending.cancel()
  }
  view.addOnAttachStateChangeListener(listener)
  handler.postDelayed(timeout, VISUAL_STATE_CALLBACK_TIMEOUT_MS)
  pending.invokeOnCompletion { cause ->
    val finish = Runnable {
      handler.removeCallbacks(timeout)
      view.removeOnAttachStateChangeListener(listener)
      promise.resolve(cause == null && lifetime.isActive && view.isAttachedToWindow)
    }
    if (Looper.myLooper() == handler.looper) finish.run() else handler.post(finish)
  }
  if (!pending.isActive) return
  try {
    view.settings.offscreenPreRaster = true
    // Chromium may deliver this after detach. The completed job no longer
    // holds the listener, promise or WebView.
    view.postVisualStateCallback(tag.toLong(), object : WebView.VisualStateCallback() {
      override fun onComplete(requestId: Long) {
        if (requestId == tag.toLong()) pending.complete() else pending.cancel()
      }
    })
  } catch (_: RuntimeException) {
    pending.cancel()
  }
}

class SvgRendererModule internal constructor(
  private val reactContext: ReactApplicationContext,
  private val calls: Call.Factory = NetworkProxyRuntime.imageCallFactory,
  private val renderer: SvgPosterRenderer = svgPosterRenderer
) : ReactContextBaseJavaModule(reactContext) {
  private val lifetime = Job()
  private val requests = ConcurrentHashMap<String, CompletableJob>()

  override fun getName(): String = "SvgRendererModule"

  // The DOM load message can precede Chromium's first composited frame. The
  // message target is the React Native WebView wrapper, never a document URL.
  @ReactMethod
  fun waitForAnimationFrame(target: Double, promise: Promise) {
    reactContext.runOnUiQueueThread {
      val tag = target.toInt()
      val view = runCatching {
        val wrapper = UIManagerHelper.getUIManagerForReactTag(reactContext, tag)?.resolveView(tag) as? ViewGroup
        wrapper?.getChildAt(0) as? WebView
      }.getOrNull()
      if (view == null || !view.isAttachedToWindow || !lifetime.isActive) {
        promise.resolve(false)
        return@runOnUiQueueThread
      }
      awaitSvgFrame(view, tag, lifetime, promise)
    }
  }

  override fun invalidate() {
    lifetime.cancel()
    super.invalidate()
  }

  private fun start(id: String, promise: Promise, run: (CompletableJob) -> Unit) {
    val job = Job(lifetime)
    if (requests.putIfAbsent(id, job) != null) {
      job.cancel()
      promise.reject("svg_duplicate_request", "SVG 请求编号重复。")
      return
    }
    job.invokeOnCompletion { cause ->
      requests.remove(id, job)
      if (cause != null) promise.reject("svg_cancelled", "SVG 请求已取消。")
    }
    if (!job.isActive) return
    try {
      run(job)
    } catch (error: Exception) {
      if (job.complete()) promise.reject("svg_request_failed", "SVG 请求启动失败。", error)
    }
  }

  @ReactMethod
  fun cancelSvgRequest(id: String) {
    requests[id]?.cancel()
  }

  @ReactMethod
  fun fetchSvgDocument(url: String, headers: ReadableMap, timeoutMs: Double, id: String, promise: Promise) =
    start(id, promise) { SvgDocumentFetcherRuntime.fetch(calls, url, headers, timeoutMs, promise, it) }

  @ReactMethod
  fun fetchAvatarSvgDocument(url: String, headers: ReadableMap, timeoutMs: Double, id: String, promise: Promise) =
    start(id, promise) { SvgDocumentFetcherRuntime.fetch(calls, url, headers, timeoutMs, promise, it, avatar = true) }

  @ReactMethod
  fun renderPoster(svgBase64: String, cacheKey: String?, timeoutMs: Double, id: String, promise: Promise) =
    start(id, promise) { renderer.enqueue(reactContext.applicationContext, svgBase64, cacheKey, timeoutMs.toLong(), promise, it) }
}

class SvgRendererPackage : BaseReactPackage() {
  override fun getModule(name: String, reactContext: ReactApplicationContext): NativeModule? =
    if (name == "SvgRendererModule") SvgRendererModule(reactContext) else null

  override fun getReactModuleInfoProvider(): ReactModuleInfoProvider = ReactModuleInfoProvider {
    mapOf(
      "SvgRendererModule" to ReactModuleInfo(
        "SvgRendererModule", SvgRendererModule::class.java.name, false, false, false, false
      )
    )
  }
}
