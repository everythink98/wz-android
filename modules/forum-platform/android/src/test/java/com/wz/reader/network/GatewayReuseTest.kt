package com.wz.reader

import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import org.junit.Assert.*
import org.junit.Test

class GatewayReuseTest : DohTestFixture() {
  @Test fun onlyAnExpensiveIdleConnectionJustifiesOptionalTime() {
    val near = DohQueries.AddressTiming.Measured(72, 66)
    val unknown = DohQueries.AddressTiming.Unobserved
    assertEquals(0L, GatewayReuse.waitMs(unknown, 10_000) { 0 })
    assertEquals(40L, GatewayReuse.waitMs(unknown, 10_000) { 105 })
    val skipped = { error("No pool lookup needed") }
    val boundary = DohQueries.AddressTiming.Measured(35, 105)
    assertEquals(0L, GatewayReuse.waitMs(boundary, 6200, skipped))
    assertEquals(0L, GatewayReuse.waitMs(boundary, 6201) { 79 })
    assertEquals(40L, GatewayReuse.waitMs(boundary, 6201) { 80 })
    assertEquals(0L, GatewayReuse.waitMs(DohQueries.AddressTiming.Measured(34, 105), 6201, skipped))
    assertEquals(0L, GatewayReuse.waitMs(DohQueries.AddressTiming.Measured(35, 106), 6201, skipped))
    assertEquals(0L, GatewayReuse.waitMs(near, 6_000, skipped))
    assertEquals(0L, GatewayReuse.waitMs(DohQueries.AddressTiming.Measured(15, 2), 10_000, skipped))
    assertEquals(0L, GatewayReuse.waitMs(DohQueries.AddressTiming.Measured(240, 215), 10_000, skipped))
    assertEquals(0L, GatewayReuse.waitMs(near, 10_000) { 0 })
    assertEquals(0L, GatewayReuse.waitMs(near, 10_000) { 20 })
    assertEquals(40L, GatewayReuse.waitMs(near, 10_000) { 105 })
    // A cold DoH connection delays both answers. A subsequent positive cache
    // hit can also make the whole query duration relevant instead of the gap.
    assertEquals(40L, GatewayReuse.waitMs(DohQueries.AddressTiming.Measured(175, 60), 10_000) { 105 })
    assertEquals(40L, GatewayReuse.waitMs(DohQueries.AddressTiming.Measured(73, 5), 10_000) { 105 })
  }

  @Test fun aFastDisconnectStillCannotStandInForAnEmptyAnswer() {
    val attempts = CountDownLatch(2)
    val dns = resolver { q ->
      when (q[q.size - 3].toInt()) {
        DohMessage.AAAA -> {
          attempts.countDown()
          throw java.net.SocketTimeoutException()
        }
        DohMessage.A -> {
          attempts.reached()
          answerFor(q)
        }
        else -> answerFor(q, ech = true)
      }
    }
    try {
      val lookup = dns.gatewayLookup(System.nanoTime() + TimeUnit.SECONDS.toNanos(4))
      val answer = dns.resolve(host, lookup = lookup)
      assertEquals("93.90.80.2", answer.available().single().hostAddress)
      assertSame(DohResolver.Supplement.Unavailable, answer.pending?.get(2, TimeUnit.SECONDS))
    } finally { dns.close() }
  }

  @Test fun onlyAVerifiedEmptyAnswerCanSettleTheSingleFamily() {
    for (fail in listOf(false, true)) {
      val release = CountDownLatch(1)
      val dns = resolver { q ->
        if (q[q.size - 3].toInt() == DohMessage.AAAA) {
          release.reached()
          if (fail) throw java.io.IOException("broken answer")
        }
        answerFor(q)
      }
      try {
        val lookup = dns.gatewayLookup(System.nanoTime() + TimeUnit.SECONDS.toNanos(4))
        val answer = dns.resolve(host, lookup = lookup)
        val late = requireNotNull(answer.pending)
        assertFalse(late.isDone)
        release.countDown()
        val result = late.get(2, TimeUnit.SECONDS)
        if (fail) assertSame(DohResolver.Supplement.Unavailable, result)
        else assertTrue((result as DohResolver.Supplement.Answer).addresses.isEmpty())
        assertEquals(answer.addresses, answer.available())
      } finally {
        release.countDown()
        dns.close()
      }
    }
  }
}
