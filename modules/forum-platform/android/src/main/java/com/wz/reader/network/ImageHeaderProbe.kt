package com.wz.reader

import com.facebook.imageutils.JfifUtil
import com.facebook.imageutils.WebpUtil
import okio.Buffer
import okio.ByteString.Companion.decodeHex
import okio.ByteString.Companion.encodeUtf8

// Read only bytes already delivered to Glide/Fresco. Never wait for a prefix, seek,
// or consume the decoder's buffer. Bound large JPEG EXIF/ICC segments and leave
// sizes beyond this prefix to the decoder.
private const val MAX_PREFIX = 128L * 1024
private val PNG = "89504e470d0a1a0a0000000d49484452".decodeHex()
private val GIF87 = "GIF87a".encodeUtf8()
private val GIF89 = "GIF89a".encodeUtf8()
private val RIFF = "RIFF".encodeUtf8()
private val JPEG = "ffd8".decodeHex()

internal class ImageHeaderProbe(private val report: (Int, Int) -> Unit) {
  private val prefix = Buffer()
  private var jpegOffset = 2L
  private var needed = 10L

  fun onRead(sink: Buffer, count: Long) {
    if (needed == 0L) return
    try {
      sink.copyTo(prefix, sink.size - count, minOf(count, MAX_PREFIX - prefix.size))
      if (prefix.size < needed) return
      needed = 0
      val size = when {
        prefix.rangeEquals(0, JPEG) -> jpegSize()
        prefix.rangeEquals(0, GIF87) || prefix.rangeEquals(0, GIF89) -> {
          prefix.skip(6)
          (prefix.readShortLe().toInt() and 0xffff) to (prefix.readShortLe().toInt() and 0xffff)
        }
        prefix.rangeEquals(0, RIFF) -> {
          if (prefix.size < 30) {
            needed = 30
            return
          }
          // Fresco expects full four-byte reads. Okio can end a read at any segment boundary.
          WebpUtil.getSize(prefix.readByteArray(30).inputStream())
        }
        prefix.size < 24 -> {
          needed = 24
          return
        }
        prefix.rangeEquals(0, PNG) -> {
          prefix.skip(16)
          prefix.readInt() to prefix.readInt()
        }
        else -> null
      }
      if (size == null && needed in 1..MAX_PREFIX) return
      if (size != null && size.first in 1..65535 && size.second in 1..65535) report(size.first, size.second)
    } catch (_: Exception) {
      // A malformed prefix or a tearing-down bridge must not fail the image load.
    }
    needed = 0
    prefix.clear()
  }

  private fun byte(offset: Long) = prefix[offset].toInt() and 0xff
  private fun short(offset: Long) = (byte(offset) shl 8) or byte(offset + 1)

  private fun jpegSize(): Pair<Int, Int>? {
    while (jpegOffset + 4 <= prefix.size) {
      if (byte(jpegOffset) != 0xff) return null
      val marker = byte(jpegOffset + 1)
      if (marker == 0xff) {
        jpegOffset++
        continue
      }
      if (marker == 0xda || marker == 0xd9) return null
      val length = short(jpegOffset + 2)
      if (length < 2) return null
      // Baseline, extended sequential and progressive Start Of Frame.
      if (marker in 0xc0..0xc2) {
        if (length < 8) return null
        needed = jpegOffset + 9
        if (prefix.size < needed) return null
        val height = short(jpegOffset + 5)
        val width = short(jpegOffset + 7)
        return if (JfifUtil.getOrientation(prefix.readByteArray(needed)) in 5..8) height to width else width to height
      }
      jpegOffset += 2 + length
    }
    needed = jpegOffset + 4
    return null
  }
}
