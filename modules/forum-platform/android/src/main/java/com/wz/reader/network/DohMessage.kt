package com.wz.reader

import java.io.IOException
import java.net.InetAddress
import java.net.UnknownHostException
import java.util.Locale
import okio.Buffer

// RFC 8484 uses a zero transaction ID. Validate the question and only use its answer chain.
internal object DohMessage {
  const val A = 1
  const val AAAA = 28
  val addressTypes = listOf(A, AAAA)
  const val HTTPS = 65
  private const val NS = 2
  private const val CNAME = 5
  private const val SOA = 6
  private const val OPT = 41
  private const val NXDOMAIN = 3
  private val dnssecMetadata = setOf(24, 25, 30, 46, 47) // SIG, KEY, NXT, RRSIG, NSEC
  private const val MANDATORY = 0
  private const val ALPN = 1
  private const val NO_DEFAULT_ALPN = 2
  private const val PORT = 3
  private const val IPV4_HINT = 4
  private const val ECH = 5
  private const val IPV6_HINT = 6

  class NameNotFound : UnknownHostException("加密 DNS 返回域名不存在（NXDOMAIN）")

  data class Answer(
    val addresses: List<InetAddress>,
    val ech: ByteArray?,
    val alias: String?,
    val ttl: Long,
    val owner: String
  )

  fun query(host: String, type: Int): ByteArray {
    val packet = Buffer().writeShort(0).writeShort(0x0100).writeShort(1).writeInt(0).writeShort(0)
    checkDns(host.length in 1..253)
    for (label in host.split('.')) {
      checkDns(label.length in 1..63 && label.all { it.code in 33..126 })
      packet.writeByte(label.length).writeUtf8(label)
    }
    return packet.writeByte(0).writeShort(type).writeShort(1).readByteArray()
  }

  fun decode(bytes: ByteArray, host: String, type: Int, port: Int = 443): Answer {
    val input = Reader(bytes)
    checkDns(input.short() == 0)
    val flags = input.short()
    val rcode = flags and 0x0f
    checkDns(flags and 0xfa00 == 0x8000 && (rcode == 0 || rcode == NXDOMAIN) && input.short() == 1)
    val count = input.short()
    val authorities = input.short()
    val additional = input.short()
    checkDns(input.name() == host && input.short() == type && input.short() == 1)

    // Read the entire envelope before interpreting an empty answer or following aliases.
    val records = mutableMapOf<String, MutableList<Record>>()
    repeat(count) {
      val record = input.record()
      if (record.recordClass == 1) records.getOrPut(record.name) { mutableListOf() }.add(record)
    }
    val emptySuccess = count == 0 && rcode == 0
    val negative = input.authorities(host, authorities, emptySuccess)
    repeat(additional) { input.record() }
    checkDns(input.position == bytes.size)
    if (emptySuccess) return Answer(emptyList(), null, null, negative, host)

    val seen = mutableSetOf<String>()
    var owner = host
    var ttl = Int.MAX_VALUE.toLong()
    while (seen.add(owner)) {
      val set = records[owner].orEmpty()
      val cnames = set.filter { it.type == CNAME }
      if (cnames.isNotEmpty()) {
        // A CNAME owner may also carry DNSSEC metadata, never other ordinary data.
        checkDns(set.all { it.type == CNAME || it.type in dnssecMetadata })
        val targets = cnames.map { record ->
          ttl = minOf(ttl, record.ttl)
          val data = Reader(bytes, record.start)
          data.name().also { checkDns(it.isNotEmpty() && data.position == record.end) }
        }.distinct()
        checkDns(targets.size == 1)
        owner = targets.single()
        continue
      }
      // RFC 2308 §2.1: NXDOMAIN may follow a CNAME chain, but never a positive answer.
      if (rcode == NXDOMAIN) {
        checkDns(set.all { it.type in dnssecMetadata })
        throw NameNotFound()
      }
      val answers = set.filter { it.type == type }
      if (answers.isEmpty()) {
        checkDns(owner != host)
        return Answer(emptyList(), null, owner, ttl, owner)
      }
      if (type != HTTPS) {
        val addresses = answers.map {
          checkDns(it.end - it.start == if (type == A) 4 else 16)
          ttl = minOf(ttl, it.ttl)
          InetAddress.getByAddress(bytes.copyOfRange(it.start, it.end))
        }
        return Answer(addresses, null, null, ttl, owner)
      }

      // AliasMode supersedes every ServiceMode record at this owner, regardless of order.
      val alias = answers.firstOrNull { it.priority(bytes) == 0 }
      if (alias != null) {
        val data = Reader(bytes, alias.start + 2)
        owner = data.name(compression = false)
        checkDns(owner.isNotEmpty() && data.position <= alias.end)
        ttl = minOf(ttl, alias.ttl)
        continue
      }
      // ServiceMode selects the address target and ECH together. It does not start another HTTPS query.
      val selected = selectService(bytes, owner, answers, port)
      return Answer(emptyList(), selected?.ech, null, minOf(ttl, answers.minOf { it.ttl }), selected?.target ?: owner)
    }
    throw IOException("DoH 别名循环")
  }

  private fun selectService(bytes: ByteArray, owner: String, services: List<Record>, port: Int): Service? {
    var advertisedEch = false
    var selected: Service? = null
    var priority = Int.MAX_VALUE
    for (record in services) {
      val rank = record.priority(bytes)
      val params = Reader(bytes, record.start + 2)
      val service = params.service(record.end, port, owner)
      checkDns(params.position == record.end)
      if (service.ech != null) {
        advertisedEch = true
        if (service.compatible && rank < priority) {
          priority = rank
          selected = service
        }
      }
    }
    checkDns(!advertisedEch || selected != null)
    return selected
  }

  private fun checkDns(valid: Boolean) {
    if (!valid) throw IOException("DoH 响应无效")
  }

  private data class Record(
    val name: String, val type: Int, val recordClass: Int, val ttl: Long, val start: Int, val end: Int
  ) {
    fun priority(bytes: ByteArray): Int {
      checkDns(end - start >= 3)
      return Reader(bytes, start).short()
    }
  }
  private data class Service(val target: String, val ech: ByteArray?, val compatible: Boolean)

  private class Reader(private val bytes: ByteArray, start: Int = 0) {
    var position = start
      private set
    private fun byte(): Int {
      checkDns(position < bytes.size)
      return bytes[position++].toInt() and 255
    }
    fun short() = (byte() shl 8) or byte()
    fun ttl(): Long {
      val value = (short().toLong() shl 16) or short().toLong()
      return if (value > Int.MAX_VALUE) 0 else value
    }

    fun service(end: Int, port: Int, owner: String): Service {
      val target = name(compression = false).ifEmpty { owner }
      var lastKey = -1
      var ech: ByteArray? = null
      var compatible = true
      var hasAlpn = false
      var hasTcpAlpn = false
      val required = mutableSetOf<Int>()
      while (position < end) {
        val key = short()
        val size = short()
        checkDns(key > lastKey && position + size <= end)
        lastKey = key
        required.remove(key)
        when (key) {
          MANDATORY -> {
            checkDns(size > 0 && size % 2 == 0)
            var previous = MANDATORY
            repeat(size / 2) {
              val value = short()
              checkDns(value > previous)
              previous = value
              required.add(value)
              if (value != ALPN && value != NO_DEFAULT_ALPN && value != ECH && value != PORT) compatible = false
            }
          }
          ALPN -> {
            checkDns(size > 0)
            val limit = position + size
            while (position < limit) {
              val length = byte()
              checkDns(length > 0 && position + length <= limit)
              val protocol = String(bytes, position, length, Charsets.US_ASCII)
              if (protocol == "h2" || protocol == "http/1.1") hasTcpAlpn = true
              skip(length)
            }
            hasAlpn = true
          }
          NO_DEFAULT_ALPN -> {
            checkDns(size == 0 && hasAlpn)
            // RFC 9460 §§7.1.2, 9: HTTPS includes http/1.1 by default unless this key is present.
            if (!hasTcpAlpn) compatible = false
          }
          IPV4_HINT, IPV6_HINT -> {
            val width = if (key == IPV4_HINT) 4 else 16
            checkDns(size > 0 && size % width == 0)
            skip(size)
          }
          PORT -> {
            checkDns(size == 2)
            if (short() != port) compatible = false
          }
          ECH -> {
            checkDns(size > 2)
            ech = take(size).also { checkDns(Reader(it).short() == size - 2) }
          }
          else -> skip(size)
        }
      }
      checkDns(required.isEmpty())
      return Service(target, ech, compatible)
    }

    fun record(): Record {
      val owner = name()
      val kind = short()
      val recordClass = short()
      // OPT stores the extended response code and EDNS version in the high TTL bytes.
      val lifetime = if (kind == OPT) {
        checkDns(owner.isEmpty() && short() == 0)
        skip(2)
        0L
      } else ttl()
      val size = short()
      val start = position
      skip(size)
      return Record(owner, kind, recordClass, lifetime, start, position)
    }

    fun authorities(host: String, count: Int, empty: Boolean): Long {
      var hasNs = false
      var negative: Long? = null
      repeat(count) {
        val record = record()
        if (record.recordClass != 1) return@repeat
        if (record.type == NS) hasNs = true
        val zone = record.name
        if (record.type == SOA && (zone.isEmpty() || host == zone || host.endsWith(".$zone"))) {
          val data = Reader(bytes, record.start)
          data.name()
          data.name(mailbox = true)
          data.skip(16) // serial, refresh, retry, expire
          negative = minOf(negative ?: Long.MAX_VALUE, record.ttl, data.ttl())
          checkDns(data.position == record.end)
        }
      }
      // NS without a matching SOA is a referral, not proof of NODATA.
      checkDns(!empty || !hasNs || negative != null)
      return negative ?: 0L
    }

    fun skip(length: Int) {
      checkDns(length >= 0 && position + length <= bytes.size)
      position += length
    }
    fun take(length: Int): ByteArray {
      val start = position
      skip(length)
      return bytes.copyOfRange(start, position)
    }

    fun name(compression: Boolean = true, mailbox: Boolean = false): String {
      var resume = -1
      var limit = position
      val result = StringBuilder()
      while (true) {
        val length = byte()
        if (length == 0) break
        if (length >= 192) {
          checkDns(compression)
          val target = ((length and 63) shl 8) or byte()
          checkDns(target in 12 until limit)
          if (resume < 0) resume = position
          position = target
          limit = target
          continue
        }
        checkDns(length <= 63)
        // SOA RNAME encodes the mailbox local part as one opaque DNS label (RFC 1035 §8).
        val localPart = mailbox && result.isEmpty()
        if (result.isNotEmpty()) result.append('.')
        repeat(length) {
          val ch = byte()
          checkDns(localPart || ch in 33..126 && ch != 46)
          result.append(ch.toChar())
        }
        checkDns(result.length <= 253)
      }
      if (resume >= 0) position = resume
      return result.toString().lowercase(Locale.US)
    }
  }
}
