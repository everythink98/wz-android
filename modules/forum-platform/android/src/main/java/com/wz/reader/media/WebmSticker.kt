package com.wz.reader

import java.nio.ByteBuffer

internal const val MAX_STICKER_BYTES = 256 * 1024
internal data class StickerPacket(val color: ByteBuffer, val alpha: ByteBuffer)
internal data class WebmSticker(val size: Int, val frameMs: Int, val packets: List<StickerPacket>)

// Only the single-track, constant-rate transparent WebM used by NodeSeek's small stickers.
// Unknown layouts go to Chromium. Never allocate based on an unchecked EBML size.
internal fun parseWebmSticker(bytes: ByteArray): WebmSticker {
  require(bytes.size in 1..MAX_STICKER_BYTES)
  val root = ByteBuffer.wrap(bytes).elements()
  require(root.singleBody(0x1A45DFA3).elements().singleBody(0x4282).ascii() == "webm")
  val segment = root.singleBody(0x18538067).elements()
  require(segment.singleBody(0x1549A966).elements().uint(0x2AD7B1) == 1_000_000)
  val track = segment.singleBody(0x1654AE6B).elements().singleBody(0xAE).elements()
  require(track.uint(0xD7) == 1 && track.uint(0x83) == 1 && track.singleBody(0x86).ascii() == "V_VP9")
  require(track.none { it.id == 0x6D80 }) // No compression or encryption.
  val video = track.singleBody(0xE0).elements()
  val size = video.uint(0xB0)
  require(size in 1..128 && video.uint(0xBA) == size && video.uint(0x53C0) == 1)
  val frameNs = track.uint(0x23E383)
  require(frameNs in 16_000_000..100_000_000 && frameNs % 1_000_000 == 0)
  val frameMs = frameNs / 1_000_000
  val cluster = segment.singleBody(0x1F43B675).elements()
  require(cluster.uint(0xE7) == 0 && cluster.none { it.id == 0xA3 })
  val groups = cluster.filter { it.id == 0xA0 }
  require(groups.size in 2..100 && groups.size * size * size <= 1_000_000)
  val packets = groups.mapIndexed { index, group ->
    val fields = group.body.elements()
    val block = fields.singleBody(0xA1)
    require(block.get() == 0x81.toByte() && block.short.toInt() == index * frameMs && block.get().toInt() == 0)
    // WebM stores the alpha plane as an additional VP9 bitstream with BlockAddID 1.
    val extra = fields.singleBody(0x75A1).elements().singleBody(0xA6).elements()
    require(extra.uint(0xEE) == 1)
    StickerPacket(block.slice(), extra.singleBody(0xA5)).also {
      checkPacket(it.color, size, index == 0)
      checkPacket(it.alpha, size, index == 0)
    }
  }
  return WebmSticker(size, frameMs, packets)
}

private fun checkPacket(packet: ByteBuffer, size: Int, first: Boolean) {
  // VP9 profile 0, displayed frames. Check the coded size before passing a keyframe to the decoder.
  if (!first && packet.get(0) == 0x86.toByte()) return
  require(packet.getInt(0) == 0x82498342.toInt())
  val dimensions = packet.getInt(4)
  require((dimensions ushr 12 and 0xffff) + 1 == size)
  require(((dimensions and 0xfff) shl 4 or (packet.get(8).toInt() and 0xff ushr 4)) + 1 == size)
}

private class Element(val id: Int, val body: ByteBuffer)

private fun ByteBuffer.elements(): List<Element> = buildList {
  while (hasRemaining()) {
    require(size < 128)
    val id = vint(true)
    val length = vint(false)
    require(length in 0..remaining())
    add(Element(id, slice().apply { limit(length) }))
    position(position() + length)
  }
}

private fun ByteBuffer.vint(id: Boolean): Int {
  val first = get().toInt() and 0xff
  val more = Integer.numberOfLeadingZeros(first) - 24
  require(more in 0..(if (id) 3 else 7))
  var value = if (id) first else first xor (0x80 ushr more)
  repeat(more) {
    if (!id) require(value <= MAX_STICKER_BYTES)
    value = (value shl 8) or (get().toInt() and 0xff)
  }
  return value
}

private fun List<Element>.singleBody(id: Int) = single { it.id == id }.body
private fun List<Element>.uint(id: Int): Int {
  val bytes = singleBody(id)
  require(bytes.remaining() in 1..4)
  var value = 0
  while (bytes.hasRemaining()) value = (value shl 8) or (bytes.get().toInt() and 0xff)
  return value
}

private fun ByteBuffer.ascii(): String {
  require(remaining() <= 8)
  return String(array(), arrayOffset() + position(), remaining(), Charsets.US_ASCII)
}
