package com.wz.reader

import android.net.Uri
import com.facebook.imageformat.DefaultImageFormatChecker
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import okhttp3.Call
import okhttp3.Request
import okhttp3.Response
import java.io.File
import java.io.IOException
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resumeWithException

internal data class DownloadedImage(val file: File, val contentType: String, val byteCount: Long)

private data class SavedImageFormat(val extension: String, val contentType: String)
private const val IMAGE_PREFIX_BYTES = 1024
private const val MAX_SAVED_RASTER_BYTES = 128L * 1024 * 1024
private val savedSvgFormat = SavedImageFormat("svg", "image/svg+xml")
private val svgRoot = Regex("""^<(?:[A-Za-z_][\w.-]*:)?svg(?=[\s/>])""")

private fun markupPrefix(header: ByteArray): String {
  var xml = header.toString(Charsets.UTF_8).removePrefix("\uFEFF").trimStart()
  while (xml.startsWith("<?") || xml.startsWith("<!--")) {
    val end = if (xml.startsWith("<!--")) "-->" else "?>"
    val index = xml.indexOf(end)
    if (index < 0) break
    xml = xml.substring(index + end.length).trimStart()
  }
  return xml
}

private fun savedImageFormat(prefix: ByteArray): SavedImageFormat? {
  val extension = DefaultImageFormatChecker().determineFormat(prefix, prefix.size).fileExtension
  return when (extension) {
    "jpeg" -> SavedImageFormat("jpg", "image/jpeg")
    "png", "gif", "bmp", "webp", "heif", "avif" -> SavedImageFormat(extension, "image/$extension")
    else -> if (svgRoot.containsMatchIn(markupPrefix(prefix))) savedSvgFormat else null
  }
}

private fun downloadImageFormat(response: Response): SavedImageFormat {
  val declared = response.header("Content-Type").orEmpty().substringBefore(';').trim().lowercase()
  val declaredSvg = isSvgResponseContentType(declared)
  val declaredImage = declared.startsWith("image/") || declaredSvg
  if (!declaredImage && declared.isNotEmpty() && declared != "application/octet-stream" && declared != "binary/octet-stream") {
    throw IOException("下载内容不是图片")
  }
  // Peek without consuming the original body or decoding an unbounded bitmap.
  val prefix = response.peekBody(IMAGE_PREFIX_BYTES.toLong()).use { it.bytes() }
  val detected = savedImageFormat(prefix)
  if (detected != null && detected != savedSvgFormat) return detected

  // A declared SVG can have a longer XML prolog. Both detection paths validate the entire document.
  val body = response.body
  if ((declaredSvg || detected == savedSvgFormat) && body != null && body.contentLength() <= MAX_SVG_BYTES) {
    val svg = body.source().peek().use(::boundedSvgBytes)
    if (svg != null && isValidSvgDocument(svg)) return savedSvgFormat
  }
  throw IOException("下载内容不是图片")
}

internal fun validateInlineImage(file: File, expectedExtension: String) {
  val header = ByteArray(IMAGE_PREFIX_BYTES)
  val length = file.inputStream().use { it.read(header) }
  if (length <= 0 || expectedExtension == "svg" || savedImageFormat(header.copyOf(length))?.extension != expectedExtension) {
    throw IOException("下载内容不是图片")
  }
}

internal fun streamImageDownload(
  call: Call,
  directory: File,
  openOutput: (File) -> java.io.OutputStream = { it.outputStream() },
  maxRasterBytes: Long = MAX_SAVED_RASTER_BYTES,
  checkActive: () -> Unit
): DownloadedImage {
  var byteCount = 0L
  lateinit var format: SavedImageFormat
  val file = writeTemporaryImage(directory, "image-", checkActive) { partial ->
    call.execute().use { response ->
      // 保存原图不发起分段请求。206 的长度只保证本段完整。
      if (!response.isSuccessful || response.code == 206) throw IOException("图片下载失败")
      val body = response.body ?: throw IOException("图片文件无效")
      checkActive()
      format = downloadImageFormat(response)
      val limit = if (format == savedSvgFormat) MAX_SVG_BYTES.toLong() else maxRasterBytes
      if (body.contentLength() > limit) throw IOException("图片文件过大")
      openOutput(partial).use { output ->
        body.byteStream().use { input ->
          val buffer = ByteArray(32 * 1024)
          while (true) {
            checkActive()
            val count = input.read(buffer)
            if (count == -1) break
            if (count > limit - byteCount) throw IOException("图片文件过大")
            output.write(buffer, 0, count)
            byteCount += count
          }
        }
        output.flush()
      }
      checkActive()
      if (byteCount == 0L || body.contentLength().let { it >= 0 && it != byteCount }) throw IOException("图片文件无效")
      format.extension
    }
  }
  return DownloadedImage(file, format.contentType, byteCount)
}

internal suspend fun downloadCancellableImage(call: Call, directory: File, checkActive: () -> Unit): DownloadedImage =
  suspendCancellableCoroutine { continuation ->
    continuation.invokeOnCancellation { call.cancel() }
    try {
      val result = streamImageDownload(call, directory, checkActive = checkActive)
      continuation.resume(result) { _, abandoned, _ -> abandoned.file.delete() }
    } catch (error: Exception) {
      continuation.resumeWithException(error)
    }
  }

class ImageDownloadModule : Module() {
  private val downloads = TemporaryImageOperationRegistry("图片下载已结束。")

  override fun definition() = ModuleDefinition {
    Name("ImageDownload")
    // Synchronous registration makes cancellation before the IO worker starts reliable.
    Function("createDownload") { downloads.create() }
    Function("cancelDownload") { id: String -> downloads.cancel(id) }
    Function("releaseDownload") { id: String -> downloads.release(id) }
    OnDestroy { downloads.releaseAll() }
    AsyncFunction("validateInlineImage") Coroutine { uri: String, extension: String ->
      withContext(Dispatchers.IO) {
        val parsed = Uri.parse(uri)
        val file = File(requireNotNull(parsed.path)).canonicalFile
        check(parsed.scheme == "file" && file.parentFile == appContext.cacheDirectory.canonicalFile) {
          "图片地址必须是本机临时文件。"
        }
        validateInlineImage(file, extension)
      }
    }
    AsyncFunction("download") Coroutine { id: String, url: String, headers: Map<String, String> ->
      val state = downloads.require(id)
      val directory = File(requireNotNull(appContext.reactContext).cacheDir, "image-saves")
      lateinit var call: Call
      downloads.runIo(
        state = state,
        prepare = {
          val request = Request.Builder().url(url).apply { headers.forEach { (name, value) -> header(name, value) } }
            .tag(ImageRequestPurpose::class.java, ImageRequestPurpose.IMAGE_SAVE).build()
          call = NetworkProxyRuntime.imageCallFactory.newCall(request)
          call.timeout().timeout(15, TimeUnit.SECONDS)
          call::cancel
        }
      ) { checkActive ->
        val result = downloadCancellableImage(call, directory, checkActive)
        result.file to mapOf("uri" to Uri.fromFile(result.file).toString(), "contentType" to result.contentType, "byteCount" to result.byteCount)
      }
    }
  }
}
