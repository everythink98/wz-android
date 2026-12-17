package com.wz.reader

import android.graphics.Bitmap
import android.graphics.ImageFormat
import android.media.Image
import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaCodecList
import android.media.MediaFormat
import android.os.Build
import android.os.SystemClock

internal data class StickerAnimation(val frames: List<Bitmap>, val frameMs: Int)

private const val VP9 = MediaFormat.MIMETYPE_VIDEO_VP9

// Decode the two independent streams in one software codec. Each starts with a keyframe.
// No decoder, buffers or surface need to stay alive while the small animation loops.
internal fun decodeSticker(sticker: WebmSticker, active: () -> Boolean): StickerAnimation {
  val (size, frameMs, packets) = sticker
  val info = MediaCodecList(MediaCodecList.REGULAR_CODECS).codecInfos.first {
    !it.isEncoder && it.supportedTypes.contains(VP9) &&
      if (Build.VERSION.SDK_INT >= 29) it.isSoftwareOnly else it.name.startsWith("OMX.google.")
  }
  val format = MediaFormat.createVideoFormat(VP9, size, size).apply {
    setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatYUV420Flexible)
  }
  val masks = ArrayList<ByteArray>(packets.size)
  val frames = ArrayList<Bitmap>(packets.size)
  val pixels = IntArray(size * size)
  val codec = MediaCodec.createByCodecName(info.name)
  try {
    codec.configure(format, null, null, 0)
    codec.start()
    val total = packets.size * 2
    val buffer = MediaCodec.BufferInfo()
    val deadline = SystemClock.elapsedRealtime() + 3000L
    var sent = 0
    var received = 0
    while (received < total) {
      check(active() && SystemClock.elapsedRealtime() < deadline)
      if (sent <= total) {
        val slot = codec.dequeueInputBuffer(0)
        if (slot >= 0) {
          if (sent == total) {
            codec.queueInputBuffer(slot, 0, 0, sent * 1000L, MediaCodec.BUFFER_FLAG_END_OF_STREAM)
          } else {
            val packet = if (sent < packets.size) packets[sent].alpha else packets[sent - packets.size].color
            val length = packet.remaining()
            checkNotNull(codec.getInputBuffer(slot)).put(packet.duplicate())
            codec.queueInputBuffer(slot, 0, length, sent * 1000L, 0)
          }
          sent++
        }
      }
      val slot = codec.dequeueOutputBuffer(buffer, if (sent - received < 4 && sent < total) 500 else 5000)
      if (slot < 0) continue
      try {
        check(buffer.size > 0 && buffer.presentationTimeUs == received * 1000L)
        checkNotNull(codec.getOutputImage(slot)).use { image ->
          check(image.format == ImageFormat.YUV_420_888 && image.cropRect.run {
            left == 0 && top == 0 && width() == size && height() == size
          })
          if (received < packets.size) {
            masks.add(image.planes[0].unpack(size))
          } else {
            val chroma = (size + 1) / 2
            val planes = image.planes
            stickerPixels(size, masks[frames.size], planes[0].unpack(size), planes[1].unpack(chroma),
              planes[2].unpack(chroma), pixels)
            frames.add(Bitmap.createBitmap(pixels, size, size, Bitmap.Config.ARGB_8888))
          }
        }
      } finally {
        codec.releaseOutputBuffer(slot, false)
      }
      received++
    }
  } finally {
    codec.release()
  }
  return StickerAnimation(frames, frameMs)
}

private fun Image.Plane.unpack(size: Int): ByteArray {
  val src = buffer
  val stride = rowStride
  val step = pixelStride
  check(step in 1..2 && stride >= (size - 1) * step + 1)
  val result = ByteArray(size * size)
  val row = if (step == 1) null else ByteArray((size - 1) * step + 1)
  for (y in 0 until size) {
    src.position(y * stride)
    if (row == null) {
      src.get(result, y * size, size)
    } else {
      src.get(row)
      for (x in 0 until size) result[y * size + x] = row[x * step]
    }
  }
  return result
}

// The alpha stream's Y samples are coverage, not studio-range brightness.
// Bitmap.createBitmap takes straight ARGB and performs premultiplication itself.
internal fun stickerPixels(size: Int, mask: ByteArray, y: ByteArray, u: ByteArray, v: ByteArray, pixels: IntArray) {
  val chroma = (size + 1) / 2
  for (row in 0 until size) {
    for (column in 0 until size) {
      val p = row * size + column
      val c = row / 2 * chroma + column / 2
      val luma = 298 * ((y[p].toInt() and 255) - 16) + 128
      val blue = (u[c].toInt() and 255) - 128
      val red = (v[c].toInt() and 255) - 128
      val r = ((luma + 409 * red) shr 8).coerceIn(0, 255)
      val g = ((luma - 100 * blue - 208 * red) shr 8).coerceIn(0, 255)
      val b = ((luma + 516 * blue) shr 8).coerceIn(0, 255)
      pixels[p] = (mask[p].toInt() shl 24) or (r shl 16) or (g shl 8) or b
    }
  }
}
