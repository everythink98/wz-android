package com.wz.reader

import android.graphics.Bitmap
import android.graphics.Color
import android.net.Uri
import android.view.View
import android.widget.ScrollView
import expo.modules.image.records.SourceMap
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.ByteArrayOutputStream
import java.io.DataOutputStream
import java.io.File
import java.io.IOException
import java.io.OutputStream
import java.util.zip.CRC32
import java.util.zip.Deflater
import kotlin.math.ceil
import kotlin.math.min

internal const val TOPIC_SHARE_STRIP_HEIGHT = 256
private const val PIXEL_BATCH_ROWS = 8
internal const val TOPIC_SHARE_IMAGE_WIDTH = 1440

// PNG uses one zlib stream across all IDAT chunks, so no full image is retained.
internal class TopicSharePngWriter(output: OutputStream, private val width: Int, private val height: Int) : AutoCloseable {
  private val output = DataOutputStream(output)
  // PNG Up filtering removes repeated scanline bytes without changing pixels.
  private val row = ByteArray(1 + width.also { require(it in 1..TOPIC_SHARE_IMAGE_WIDTH && height > 0) { "分享图片尺寸无效。" } } * 4).apply { this[0] = 2 }
  private val previousPixels = IntArray(width)
  private val deflater = Deflater()
  private val compressed = ByteArray(32 * 1024)
  private val crc = CRC32()
  private var rows = 0

  init {
    try {
      this.output.write(PNG_SIGNATURE)
      val header = ByteArrayOutputStream(13)
      DataOutputStream(header).use {
        it.writeInt(width)
        it.writeInt(height)
        it.write(PNG_RGBA_HEADER_TAIL)
      }
      chunk(CHUNK_IHDR, header.toByteArray(), 13)
    } catch (error: Throwable) {
      deflater.end()
      throw error
    }
  }

  private fun chunk(typeBytes: ByteArray, bytes: ByteArray, count: Int) {
    output.writeInt(count)
    output.write(typeBytes)
    output.write(bytes, 0, count)
    crc.reset()
    crc.update(typeBytes)
    crc.update(bytes, 0, count)
    output.writeInt(crc.value.toInt())
  }

  fun row(pixels: IntArray, start: Int = 0) {
    check(rows < height && start >= 0 && start <= pixels.size - width) { "分享图片像素行无效。" }
    for (x in 0 until width) {
      val pixel = pixels[start + x]
      val previous = previousPixels[x]
      val offset = 1 + x * 4
      row[offset] = ((pixel ushr 16) - (previous ushr 16)).toByte()
      row[offset + 1] = ((pixel ushr 8) - (previous ushr 8)).toByte()
      row[offset + 2] = (pixel - previous).toByte()
      row[offset + 3] = ((pixel ushr 24) - (previous ushr 24)).toByte()
      previousPixels[x] = pixel
    }
    deflater.setInput(row)
    while (!deflater.needsInput()) {
      val count = deflater.deflate(compressed)
      if (count > 0) chunk(CHUNK_IDAT, compressed, count)
    }
    rows++
  }

  fun finish() {
    check(rows == height) { "分享图片正文尚未完整绘制。" }
    deflater.finish()
    while (!deflater.finished()) {
      val count = deflater.deflate(compressed)
      check(count > 0) { "分享图片编码失败。" }
      chunk(CHUNK_IDAT, compressed, count)
    }
    chunk(CHUNK_IEND, EMPTY_CHUNK_BYTES, 0)
    output.flush()
  }

  override fun close() { deflater.end() }

  private companion object {
    val PNG_SIGNATURE = byteArrayOf(-119, 80, 78, 71, 13, 10, 26, 10)
    val PNG_RGBA_HEADER_TAIL = byteArrayOf(8, 6, 0, 0, 0)
    val CHUNK_IHDR = "IHDR".toByteArray(Charsets.US_ASCII)
    val CHUNK_IDAT = "IDAT".toByteArray(Charsets.US_ASCII)
    val CHUNK_IEND = "IEND".toByteArray(Charsets.US_ASCII)
    val EMPTY_CHUNK_BYTES = ByteArray(0)
  }
}

internal suspend fun writeTopicShareCapture(
  directory: File,
  width: Int,
  height: Int,
  checkActive: () -> Unit,
  openOutput: (File) -> OutputStream = { it.outputStream().buffered() },
  render: suspend (TopicSharePngWriter) -> Unit
): File = writeTemporaryImage(directory, "capture-", checkActive) { partial ->
  openOutput(partial).use { output ->
    TopicSharePngWriter(output, width, height).use { writer ->
      render(writer)
      checkActive()
      writer.finish()
    }
  }
  "png"
}

internal data class TopicShareCaptureResult(val file: File, val width: Int, val height: Int)

internal suspend fun captureTopicShareContent(
  scrollView: ScrollView,
  directory: File,
  checkActive: () -> Unit,
  createBitmap: (Int, Int) -> Bitmap = { width, height -> Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888) },
  openOutput: (File) -> OutputStream = { it.outputStream().buffered() }
): TopicShareCaptureResult {
  val content = withContext(Dispatchers.Main) {
    checkActive()
    check(scrollView.isAttachedToWindow && scrollView.childCount == 1) { "分享图片预览已关闭。" }
    scrollView.getChildAt(0)
  }
  val sourceSize = withContext(Dispatchers.Main) {
    check(content.width > 0 && content.height > 0) { "分享图片正文尚未排版完成。" }
    intArrayOf(content.width, content.height, scrollView.width, scrollView.height)
  }
  val width = TOPIC_SHARE_IMAGE_WIDTH
  val scale = width.toDouble() / sourceSize[0]
  val height = ceil(sourceSize[1] * scale).toInt()
  val pixels = IntArray(width * PIXEL_BATCH_ROWS)
  val bitmap = createBitmap(width, min(height, TOPIC_SHARE_STRIP_HEIGHT))
  val canvas = ShareStripCanvas(bitmap)
  try {
    val file = writeTopicShareCapture(directory, width, height, checkActive, openOutput) { writer ->
      var top = 0
      while (top < height) {
        checkActive()
        val rows = min(bitmap.height, height - top)
        canvas.render(checkActive) {
          withContext(Dispatchers.Main) {
            checkActive()
            check(scrollView.isAttachedToWindow && content.isAttachedToWindow && scrollView.getChildAt(0) === content &&
              content.width == sourceSize[0] && content.height == sourceSize[1] &&
              scrollView.width == sourceSize[2] && scrollView.height == sourceSize[3]) {
              "分享图片正文已变化，请重试。"
            }
            bitmap.eraseColor(Color.WHITE)
            val checkpoint = canvas.save()
            canvas.translate(0f, -top.toFloat())
            canvas.scale(scale.toFloat(), scale.toFloat())
            content.draw(canvas)
            canvas.restoreToCount(checkpoint)
          }
        }
        for (y in 0 until rows step PIXEL_BATCH_ROWS) {
          checkActive()
          val count = min(PIXEL_BATCH_ROWS, rows - y)
          bitmap.getPixels(pixels, 0, width, 0, y, width, count)
          repeat(count) { row ->
            checkActive()
            writer.row(pixels, row * width)
          }
        }
        top += rows
      }
    }
    return TopicShareCaptureResult(file, width, height)
  } finally {
    canvas.close()
    bitmap.recycle()
  }
}

class TopicShareCaptureModule : Module() {
  private val captures = TemporaryImageOperationRegistry("分享图片生成已结束。")
  private val imageLoads = ShareImageLoads()

  override fun definition() = ModuleDefinition {
    Name("TopicShareCapture")
    Function("createImageLoad") { imageLoads.create() }
    Function("cancelImageLoad") { id: String -> imageLoads.cancel(id) }
    AsyncFunction("loadImage") Coroutine { id: String, source: SourceMap, maxWidth: Int, maxHeight: Int, packOriginal: Boolean ->
      imageLoads.load(id) {
        loadShareImage(requireNotNull(appContext.reactContext), source, maxWidth, maxHeight, packOriginal)
      }
    }
    Function("createCapture") { captures.create() }
    Function("cancelCapture") { id: String -> captures.cancel(id) }
    Function("releaseCapture") { id: String -> captures.release(id) }
    OnDestroy {
      imageLoads.close()
      captures.releaseAll()
    }
    AsyncFunction("capture") Coroutine { id: String, tag: Int ->
      val state = captures.require(id)
      state.start()
      val directory = File(requireNotNull(appContext.reactContext).cacheDir, "topic-share-captures")
      captures.runIo(state = state, started = true) { checkActive ->
        val scrollView = withContext(Dispatchers.Main) {
          checkActive()
          appContext.findView<View>(tag) as? ScrollView ?: throw IOException("分享图片预览不可用。")
        }
        val result = captureTopicShareContent(scrollView, directory, checkActive)
        result.file to mapOf("uri" to Uri.fromFile(result.file).toString(), "width" to result.width, "height" to result.height)
      }
    }
  }
}
