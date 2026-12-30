package com.wz.reader

import java.nio.ByteBuffer
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class WebmStickerTest {
  // A synthetic two-frame container with just enough of each VP9 header to verify demuxing.
  private fun data(vararg bytes: Int) = ByteArray(bytes.size) { bytes[it].toByte() }
  private fun element(tag: Int, value: ByteArray): ByteArray {
    val id = ByteBuffer.allocate(4).putInt(tag).array()
    require(value.size < 16383)
    return id.copyOfRange(id.indexOfFirst { it != 0.toByte() }, 4) +
      data(0x40 or (value.size shr 8), value.size) + value
  }

  private fun clip(
    alphaId: Int = 1, secondTime: Int = 42, side: Int = 100, frames: Int = 2, codedSide: Int = side
  ): ByteArray {
    val header = element(0x1A45DFA3, element(0x4282, "webm".toByteArray()))
    val info = element(0x1549A966, element(0x2AD7B1, data(15, 66, 64)))
    val video = element(0xE0, element(0xB0, data(side)) + element(0xBA, data(side)) + element(0x53C0, data(1)))
    val track = element(0xD7, data(1)) + element(0x83, data(1)) + element(0x86, "V_VP9".toByteArray()) +
      element(0x23E383, ByteBuffer.allocate(4).putInt(42_000_000).array()) + video
    val tracks = element(0x1654AE6B, element(0xAE, track))
    fun group(i: Int): ByteArray {
      val stamp = i * secondTime
      // VP9 stores each keyframe dimension minus one, starting four bits into the next byte.
      val n = codedSide - 1
      val prefix = if (i == 0) data(0x82, 0x49, 0x83, 0x42, 0, n shr 4, n shl 4, n shr 4, (n shl 4) or 6)
        else data(0x86)
      val color = element(0xA1, data(0x81, stamp shr 8, stamp, 0) + prefix + data(27))
      val alpha = element(0xA6, element(0xEE, data(alphaId)) + element(0xA5, prefix + data(72)))
      return element(0xA0, color + element(0x75A1, alpha))
    }
    val cluster = element(0x1F43B675, (0 until frames).fold(element(0xE7, data(0))) { bytes, i -> bytes + group(i) })
    return header + element(0x18538067, info + tracks + cluster)
  }

  @Test fun pairsColorAndTransparencyInPresentationOrder() {
    val sticker = parseWebmSticker(clip())
    assertEquals(100, sticker.size)
    assertEquals(42, sticker.frameMs)
    assertEquals(2, sticker.packets.size)
    val second = sticker.packets[1]
    assertEquals(ByteBuffer.wrap(data(0x86, 27)), second.color)
    assertEquals(ByteBuffer.wrap(data(0x86, 72)), second.alpha)
  }

  @Test fun declinesTruncatedClipsUnexpectedTracksAndUnboundedAllocations() {
    val valid = clip()
    for (bytes in listOf(valid.copyOf(valid.size - 1), clip(4), clip(secondTime = 41),
      clip(side = 99, codedSide = 100), data(0, 1))) {
      assertThrows(RuntimeException::class.java) { parseWebmSticker(bytes) }
    }
  }

  @Test fun boundsContainerSizeDimensionsFrameCountAndTotalPixelsIndependently() {
    fun padded(size: Int): ByteArray {
      val valid = clip()
      val length = size - valid.size - 4
      // A top-level EBML Void with a three-byte size leaves both packets intact.
      return valid + data(0xec, 0x20 or (length shr 16), length shr 8, length) + ByteArray(length)
    }
    assertEquals(2, parseWebmSticker(padded(256 * 1024)).packets.size)
    assertEquals(128, parseWebmSticker(clip(side = 128)).size)
    assertEquals(100, parseWebmSticker(clip(side = 64, frames = 100)).packets.size)
    assertEquals(100, parseWebmSticker(clip(side = 100, frames = 100)).packets.size)
    for (bytes in listOf(padded(256 * 1024 + 1), clip(side = 129), clip(side = 64, frames = 101),
      clip(side = 101, frames = 100))) {
      assertThrows(IllegalArgumentException::class.java) { parseWebmSticker(bytes) }
    }
  }

  @Test fun keepsFullRangeCoverageSeparateFromLimitedRangeLuma() {
    val pixels = IntArray(4)
    stickerPixels(2, data(0, 64, 128, 255), data(16, 235, 16, 235), data(128), data(128), pixels)
    assertArrayEquals(intArrayOf(0, 0x40ffffff, 0x80000000.toInt(), -1), pixels)
    stickerPixels(2, data(255, 255, 255, 255), data(81, 81, 81, 81), data(90), data(240), pixels)
    assertEquals(0xffff0000.toInt(), pixels[0])
  }
}
