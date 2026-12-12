package com.wz.reader

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.PorterDuff
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.system.Os
import android.util.Base64
import android.view.View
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
import java.util.concurrent.Executor
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.atomic.AtomicReference
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.TimeUnit
import javax.xml.parsers.DocumentBuilderFactory
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt
import kotlin.math.sqrt
import okhttp3.CacheControl
import okhttp3.Call
import okhttp3.Callback
import okhttp3.Request
import okhttp3.Response
import okio.Buffer
import okio.BufferedSource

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

private data class CanonicalSvg(
  val bytes: ByteArray,
  val base64: String,
  val rootAttributes: SvgRootAttributes
)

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
  val promise: Promise
) {
  val deadlineUptimeMs = SystemClock.uptimeMillis() + totalTimeoutMs
  // Only the main thread advances the request. The encoder reads its permission before publishing.
  @Volatile private var stage: SvgRenderStage = SvgRenderStage.Reserved
  private val page get() = stage as? SvgRenderStage.Page
  val expired: Boolean get() = SystemClock.uptimeMillis() >= deadlineUptimeMs
  val canEncode: Boolean get() = page?.phase == SvgPagePhase.ENCODING && !expired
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
    if (stage !== SvgRenderStage.Preparing) return false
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
    if (current.phase != from) return null
    stage = current.copy(phase = to)
    return current.prepared
  }

  fun settle(): Boolean {
    if (stage === SvgRenderStage.Settled) return false
    stage = SvgRenderStage.Settled
    return true
  }
}

internal fun validateDecodedSvgSize(bytes: ByteArray) {
  if (bytes.isEmpty()) {
    throw SvgPosterException("svg_invalid_input", "SVG 内容为空。")
  }
  if (bytes.size > MAX_SVG_BYTES) {
    throw SvgPosterException("svg_too_large", "SVG 超过 1 MiB 解码上限。")
  }
}

internal fun validateSvgCacheKey(cacheKey: String) {
  if (
    cacheKey.isBlank() ||
    cacheKey.length > MAX_SVG_CACHE_KEY_CHARS ||
    cacheKey.any { it.code < 0x20 || it.code == 0x7f }
  ) {
    throw SvgPosterException("svg_invalid_cache_key", "SVG 缓存标识无效。")
  }
}

private fun validateBase64Envelope(value: String) {
  val maxEncodedLength = ((MAX_SVG_BYTES + 2) / 3) * 4
  if (value.isEmpty() || value.length > maxEncodedLength || value.length % 4 == 1) {
    throw SvgPosterException("svg_invalid_input", "SVG Base64 输入无效。")
  }
  var padding = 0
  for (index in value.indices) {
    val char = value[index]
    val allowed = char in 'A'..'Z' || char in 'a'..'z' || char in '0'..'9' || char == '+' || char == '/'
    if (allowed) {
      if (padding != 0) {
        throw SvgPosterException("svg_invalid_input", "SVG Base64 输入无效。")
      }
    } else if (char == '=') {
      padding += 1
      if (padding > 2 || index < value.length - 2 || value.length % 4 != 0) {
        throw SvgPosterException("svg_invalid_input", "SVG Base64 输入无效。")
      }
    } else {
      throw SvgPosterException("svg_invalid_input", "SVG Base64 输入无效。")
    }
  }
}

private fun canonicalSvg(svgBase64: String): CanonicalSvg {
  validateBase64Envelope(svgBase64)
  val bytes = try {
    Base64.decode(svgBase64, Base64.NO_WRAP)
  } catch (error: IllegalArgumentException) {
    throw SvgPosterException("svg_invalid_input", "SVG Base64 输入无效。", error)
  }
  val rootAttributes = validatedSvgRootAttributes(decodeSvgText(bytes))
  return CanonicalSvg(bytes, Base64.encodeToString(bytes, Base64.NO_WRAP), rootAttributes)
}

private fun decodeSvgText(bytes: ByteArray): String {
  validateDecodedSvgSize(bytes)
  return try {
    Charsets.UTF_8
      .newDecoder()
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
  val document = try {
    DocumentBuilderFactory.newInstance().apply {
      isNamespaceAware = true
      isExpandEntityReferences = false
    }.newDocumentBuilder().apply {
      setEntityResolver { _, _ -> throw org.xml.sax.SAXException("external entity blocked") }
    }.parse(org.xml.sax.InputSource(StringReader(svg.removePrefix("\uFEFF"))))
  } catch (error: Exception) {
    throw SvgPosterException("svg_invalid_input", "SVG XML 结构无效。", error)
  }
  val root = document.documentElement
  val rootName = root?.localName ?: root?.nodeName
  if (!rootName.equals("svg", ignoreCase = true) ||
    (!root.namespaceURI.isNullOrEmpty() && root.namespaceURI != "http://www.w3.org/2000/svg")
  ) {
    throw SvgPosterException("svg_invalid_input", "SVG 根元素无效。")
  }
  return SvgRootAttributes(
    height = root.getAttribute("height").takeIf { root.hasAttribute("height") },
    viewBox = root.getAttribute("viewBox").takeIf { root.hasAttribute("viewBox") },
    width = root.getAttribute("width").takeIf { root.hasAttribute("width") }
  )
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

private fun positiveFinite(value: Double?): Double? =
  value?.takeIf { it.isFinite() && it > 0.0 }

private fun parseViewBox(value: String?): Pair<Double, Double>? {
  val values = value
    ?.split(Regex("[\\s,]+"))
    ?.filter { it.isNotEmpty() }
    ?.mapNotNull { it.toDoubleOrNull() }
    ?: return null
  if (values.size != 4) {
    return null
  }
  val width = positiveFinite(values[2]) ?: return null
  val height = positiveFinite(values[3]) ?: return null
  return width to height
}

private fun parseSvgLength(value: String?): Double? {
  val match = value?.let {
    Regex("^\\s*([+]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:[eE][+-]?\\d+)?)\\s*([a-zA-Z%]*)\\s*$")
      .matchEntire(it)
  } ?: return null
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
  computeSvgPosterDimensions(screenWidthPx, validatedSvgRootAttributes(svg))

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
  attributes: SvgRootAttributes
): PosterDimensions {
  val intrinsic = svgDocumentDimensions(attributes) ?: SvgDocumentDimensions(300.0, 150.0)
  val ratio = (intrinsic.height / intrinsic.width)
    .coerceIn(1.0 / MAX_POSTER_EDGE.toDouble(), MAX_POSTER_EDGE.toDouble())
  var width = screenWidthPx.coerceIn(1, MAX_POSTER_EDGE).toDouble()
  var height = width * ratio
  val pixelScale = sqrt(MAX_POSTER_PIXELS.toDouble() / (width * height))
  val scale = min(
    1.0,
    min(
      MAX_POSTER_EDGE.toDouble() / max(width, height),
      pixelScale
    )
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
  require(width in 1..MAX_POSTER_EDGE && height in 1..MAX_POSTER_EDGE)
  require(width.toLong() * height.toLong() <= MAX_POSTER_PIXELS)
  return """<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="$SVG_POSTER_CSP">
  <meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
  <style>html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:transparent}img{display:block;width:100%;height:100%;object-fit:contain}</style>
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
  val protectedEntries = entries.filter { it.name == protectedName }
  var keptFiles = protectedEntries.size
  var keptBytes = protectedEntries.sumOf { it.size.coerceAtLeast(0L) }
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
  val keyBytes = cacheKey.toByteArray(Charsets.UTF_8)
  val digest = MessageDigest.getInstance("SHA-256")
  digest.update("wz-svg-poster-v1".toByteArray(Charsets.UTF_8))
  digest.update(keyBytes)
  digest.update(byteArrayOf(0))
  digest.update(svgBytes)
  digest.update(ByteBuffer.allocate(8).putInt(dimensions.width).putInt(dimensions.height).array())
  return buildString(68) {
    val hex = "0123456789abcdef"
    for (byte in digest.digest()) {
      val value = byte.toInt() and 0xff
      append(hex[value ushr 4])
      append(hex[value and 0x0f])
    }
    append(".png")
  }
}

internal fun validCachedPosterBounds(
  width: Int,
  height: Int,
  expected: PosterDimensions
): Boolean =
  width == expected.width &&
    height == expected.height &&
    width in 1..MAX_POSTER_EDGE &&
    height in 1..MAX_POSTER_EDGE &&
    width.toLong() * height.toLong() <= MAX_POSTER_PIXELS

private fun validCachedPoster(file: File, expected: PosterDimensions): Boolean {
  if (!file.isFile || file.length() !in 1L..MAX_POSTER_CACHE_BYTES) return false
  val options = BitmapFactory.Options().apply { inJustDecodeBounds = true }
  BitmapFactory.decodeFile(file.absolutePath, options)
  return options.outMimeType.equals("image/png", ignoreCase = true) &&
    validCachedPosterBounds(options.outWidth, options.outHeight, expected)
}

private fun fitsSvgPosterBudget(sizes: LongArray): Boolean {
  if (sizes.size > MAX_POSTER_CACHE_FILES) return false
  var available = MAX_POSTER_CACHE_BYTES
  for (size in sizes) {
    if (size > available) return false
    available -= size
  }
  return true
}

private fun pruneSvgPosterCache(cacheDir: File, protectedName: String?) {
  val files = cacheDir.listFiles() ?: return
  for (file in files) {
    if (file.name.endsWith(".tmp") && file.isFile) file.delete()
  }
  val posters = files.filter { it.name.endsWith(".png") && it.isFile }
  val sizes = LongArray(posters.size) { posters[it].length() }
  if (fitsSvgPosterBudget(sizes)) return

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
  val svg = canonicalSvg(request.svgBase64)
  val dimensions = computeSvgPosterDimensions(
    request.context.resources.displayMetrics.widthPixels,
    svg.rootAttributes
  )
  val documentDimensions = svgDocumentDimensions(svg.rootAttributes)
    ?: SvgDocumentDimensions(dimensions.width.toDouble(), dimensions.height.toDouble())
  if (request.cacheKey == null) return PreparedPoster(
    dimensions, documentDimensions, null,
    buildSvgPosterHtml(svg.base64, dimensions.width, dimensions.height), false
  )
  val cacheDir = File(request.context.cacheDir, POSTER_CACHE_DIR)
  if (!cacheDir.exists() && !cacheDir.mkdirs()) {
    throw SvgPosterException("svg_cache_failed", "无法创建 SVG 海报缓存目录。")
  }
  if (!cacheDir.isDirectory) {
    throw SvgPosterException("svg_cache_failed", "SVG 海报缓存路径无效。")
  }
  val outputFile = File(cacheDir, sha256PosterFileName(request.cacheKey, svg.bytes, dimensions))
  if (findCachedSvgPoster(outputFile) { validCachedPoster(it, dimensions) }) {
    return PreparedPoster(dimensions, documentDimensions, outputFile, "", true)
  }
  if (outputFile.exists()) {
    outputFile.delete()
  }
  return PreparedPoster(
    dimensions,
    documentDimensions,
    outputFile,
    buildSvgPosterHtml(svg.base64, dimensions.width, dimensions.height),
    false
  )
}

internal fun drawSvgPosterBitmap(bitmap: Bitmap, draw: (Canvas) -> Unit): Bitmap {
  try {
    val canvas = Canvas(bitmap)
    canvas.drawColor(Color.TRANSPARENT, PorterDuff.Mode.CLEAR)
    draw(canvas)
    return bitmap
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
  val tempFile = File(outputFile.parentFile, "." + outputFile.nameWithoutExtension + ".tmp")
  if (tempFile.exists()) {
    tempFile.delete()
  }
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
    val read = source.read(
      buffer,
      min(8192L, maxBytes.toLong() + 1L - total)
    )
    if (read == -1L) {
      return buffer.readByteArray()
    }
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

  fun fetch(url: String, headers: ReadableMap, timeoutMs: Double, promise: Promise, avatar: Boolean = false) {
    val parsed = Uri.parse(url)
    if (parsed.scheme != "http" && parsed.scheme != "https") {
      promise.reject("svg_invalid_url", "SVG 地址无效。")
      return
    }
    val request = try {
      Request.Builder()
        .url(url)
        .cacheControl(CacheControl.Builder().noCache().noStore().build())
        .apply {
          val iterator = headers.keySetIterator()
          while (iterator.hasNextKey()) {
            val name = iterator.nextKey()
            headers.getString(name)?.let { value -> header(name, value) }
          }
        }
        .build()
    } catch (error: Exception) {
      promise.reject("svg_invalid_request", "SVG 请求无效。", error)
      return
    }
    val call = NetworkProxyRuntime.imageCallFactory.newCall(
      request.newBuilder().tag(ImageRequestPurpose::class.java, ImageRequestPurpose.SVG_PROBE).build()
    )
    val maxBytes = if (avatar) MAX_AVATAR_SVG_BYTES else MAX_SVG_BYTES
    call.timeout().timeout(boundedSvgFetchTimeoutMs(timeoutMs), TimeUnit.MILLISECONDS)
    call.enqueue(object : Callback {
      override fun onFailure(call: Call, error: IOException) {
        mainHandler.post { promise.reject("svg_fetch_failed", "SVG 读取失败。", error) }
      }

      override fun onResponse(call: Call, response: Response) {
        response.use {
          val contentType = response.header("Content-Type")
          val unspecified = avatar && (
            contentType.isNullOrBlank() || contentType.substringBefore(';').trim().equals("application/octet-stream", true)
          )
          if (!response.isSuccessful || (!isSvgResponseContentType(contentType) && !unspecified)) {
            mainHandler.post { promise.resolve(null) }
            return
          }
          val body = response.body ?: run {
            mainHandler.post { promise.resolve(null) }
            return
          }
          if (body.contentLength() > maxBytes) {
            mainHandler.post { promise.resolve(null) }
            return
          }
          val bytes = try {
            boundedSvgBytes(body.source(), maxBytes)
          } catch (error: IOException) {
            mainHandler.post { promise.reject("svg_fetch_failed", "SVG 读取失败。", error) }
            return
          }
          if (bytes == null) {
            mainHandler.post { promise.resolve(null) }
            return
          }
          val result = Arguments.createMap().apply {
            putString("base64", Base64.encodeToString(bytes, Base64.NO_WRAP))
            putBoolean("noStore", response.cacheControl.noStore)
          }
          mainHandler.post { promise.resolve(result) }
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
    context: Context,
    svgBase64: String,
    cacheKey: String?,
    timeoutMs: Long,
    promise: Promise
  ) {
    if (!tryAdmit()) {
      promise.reject("svg_queue_full", "SVG 海报渲染队列已满。")
      return
    }
    val request = RenderRequest(
      ids.getAndIncrement(),
      context,
      svgBase64,
      cacheKey,
      timeoutMs.coerceIn(1L, TOTAL_RENDER_TIMEOUT_MS),
      promise
    )
    mainHandler.post {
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
      if (current >= MAX_RENDER_REQUESTS) {
        return false
      }
      if (admittedRequests.compareAndSet(current, current + 1)) {
        return true
      }
    }
  }

  private fun startNext() {
    check(Looper.myLooper() == Looper.getMainLooper())
    if (active != null || rendererLease is SvgRendererLease.Clearing) return
    val request = queue.pollFirst() ?: return
    request.prepare()
    active = request
    val accepted = submit {
      try {
        // The immediate rollback may have been rejected. Never reuse that file as a cache hit.
        if (request.cacheKey != null && !publication.discardUnaccepted()) {
          throw SvgPosterException("svg_cache_failed", "无法清理未确认的 SVG 海报缓存。")
        }
        val prepared = preparePoster(request)
        mainHandler.post {
          if (active !== request) return@post
          if (prepared.cacheHit) {
            succeed(request, prepared, Uri.fromFile(checkNotNull(prepared.outputFile)).toString())
          } else {
            loadPoster(request, prepared)
          }
        }
      } catch (error: OutOfMemoryError) {
        mainHandler.post { fail(request, "svg_render_oom", "SVG 海报渲染内存不足。", error) }
      } catch (error: SvgPosterException) {
        mainHandler.post { fail(request, error.code, error.message ?: "SVG 海报准备失败。", error) }
      } catch (error: Exception) {
        mainHandler.post { fail(request, "svg_render_failed", error.message ?: "SVG 海报准备失败。", error) }
      }
    }
    if (!accepted) fail(request, "svg_render_failed", "SVG 海报处理线程不可用。", null)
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

      override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
        if (request.url.scheme.equals("data", ignoreCase = true)) {
          return null
        }
        return blockedWebResource()
      }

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
    "text/plain",
    "UTF-8",
    403,
    "Blocked",
    mapOf("Cache-Control" to "no-store"),
    ByteArrayInputStream(ByteArray(0))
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
      drawSvgPosterBitmap(
        Bitmap.createBitmap(
          prepared.dimensions.width,
          prepared.dimensions.height,
          Bitmap.Config.ARGB_8888
        )
      ) { canvas ->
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
    val accepted = submit {
      try {
        if (!request.canEncode) return@submit
        val uri = prepared.outputFile?.let { file ->
          if (!writePosterBitmap(request, bitmap, file, publication, encodePng)) return@submit
          Uri.fromFile(file).toString()
        } ?: ByteArrayOutputStream().use { bytes ->
          encodePng(bitmap, bytes)
          "data:image/png;base64," + Base64.encodeToString(bytes.toByteArray(), Base64.NO_WRAP)
        }
        mainHandler.post { succeed(request, prepared, uri) }
      } catch (error: OutOfMemoryError) {
        mainHandler.post { fail(request, "svg_render_oom", "SVG 海报渲染内存不足。", error) }
      } catch (error: SvgPosterException) {
        mainHandler.post { fail(request, error.code, error.message ?: "SVG 海报写入失败。", error) }
      } catch (error: Exception) {
        mainHandler.post { fail(request, "svg_cache_failed", error.message ?: "SVG 海报写入失败。", error) }
      } finally {
        bitmap.recycle()
      }
    }
    if (!accepted) {
      bitmap.recycle()
      fail(request, "svg_render_failed", "SVG 海报处理线程不可用。", null)
    }
  }

  private fun timeout(request: RenderRequest) =
    fail(request, "svg_render_timeout", "SVG 海报渲染总超时。", null)

  private fun succeed(request: RenderRequest, prepared: PreparedPoster, uri: String) {
    if (request.expired) return timeout(request)
    settle(request, success = true) {
      val result = Arguments.createMap()
      result.putString("uri", uri)
      result.putDouble("documentWidth", prepared.documentDimensions.width)
      result.putDouble("documentHeight", prepared.documentDimensions.height)
      result.putInt("width", prepared.dimensions.width)
      result.putInt("height", prepared.dimensions.height)
      request.promise.resolve(result)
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
    request.totalTimeout?.let(mainHandler::removeCallbacks)
    request.visualTimeout?.let(mainHandler::removeCallbacks)
    request.totalTimeout = null
    request.visualTimeout = null
    val wasActive = active === request
    if (wasActive) active = null else queue.remove(request)
    admittedRequests.decrementAndGet()
    if (file != null) {
      // A timeout can race rename or its receipt. Roll back on the serial worker before the next lookup.
      if (success) publication.accept(file) else submit { publication.discardUnaccepted() }
    }
    if (wasActive || (active == null && queue.isEmpty())) releaseRendererAfterSettle()
    notify()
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

internal fun svgPosterWebViewCreationCount(): Int =
  svgPosterRenderer.webViewCreationCount()

internal fun svgPosterWebViewDestructionCount(): Int =
  svgPosterRenderer.webViewDestructionCount()

internal fun hasRetainedSvgPosterWebView(): Boolean =
  svgPosterRenderer.hasRetainedWebView()

internal fun enqueueSvgPosterForTest(
  context: Context,
  svgBase64: String,
  cacheKey: String?,
  promise: Promise,
  timeoutMs: Long = TOTAL_RENDER_TIMEOUT_MS
) {
  svgPosterRenderer.enqueue(
    context.applicationContext,
    svgBase64,
    cacheKey,
    timeoutMs,
    promise
  )
}

class SvgRendererModule(
  private val reactContext: ReactApplicationContext
) : ReactContextBaseJavaModule(reactContext) {
  override fun getName(): String = "SvgRendererModule"

  @ReactMethod
  fun fetchSvgDocument(url: String, headers: ReadableMap, timeoutMs: Double, promise: Promise) {
    SvgDocumentFetcherRuntime.fetch(url, headers, timeoutMs, promise)
  }

  @ReactMethod
  fun fetchAvatarSvgDocument(url: String, headers: ReadableMap, timeoutMs: Double, promise: Promise) {
    SvgDocumentFetcherRuntime.fetch(url, headers, timeoutMs, promise, avatar = true)
  }

  @ReactMethod
  fun renderPoster(svgBase64: String, cacheKey: String?, timeoutMs: Double, promise: Promise) {
    svgPosterRenderer.enqueue(
      reactContext.applicationContext,
      svgBase64,
      cacheKey,
      timeoutMs.toLong(),
      promise
    )
  }
}

class SvgRendererPackage : BaseReactPackage() {
  override fun getModule(name: String, reactContext: ReactApplicationContext): NativeModule? =
    if (name == "SvgRendererModule") SvgRendererModule(reactContext) else null

  override fun getReactModuleInfoProvider(): ReactModuleInfoProvider = ReactModuleInfoProvider {
    mapOf(
      "SvgRendererModule" to ReactModuleInfo(
        "SvgRendererModule",
        SvgRendererModule::class.java.name,
        false,
        false,
        false,
        false,
      )
    )
  }
}
