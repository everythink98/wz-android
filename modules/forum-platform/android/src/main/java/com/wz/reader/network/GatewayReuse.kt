package com.wz.reader

// Use a small part of the existing deadline only for a known expensive idle
// connection. Preserve the native handshake recovery budget and never wait
// longer than half the measured setup cost.
internal object GatewayReuse {
  private const val RESERVE_MS = 6_200
  private const val EXTRA_MS = 40L
  // Skip samples well outside the usual 50 ms collection window and its
  // extension. Leave 15 ms slack in either direction for scheduling jitter.
  private const val JITTER_MS = 15L
  private const val MIN_DURATION_MS = DOH_ADDRESS_WAIT_MS - JITTER_MS
  private const val MAX_GAP_MS = DOH_ADDRESS_WAIT_MS + EXTRA_MS + JITTER_MS

  fun waitMs(timing: DohQueries.AddressTiming, remainingMs: Int, setupMs: () -> Int): Long {
    if (remainingMs <= RESERVE_MS) return 0
    if (timing is DohQueries.AddressTiming.Measured &&
      (timing.durationMs < MIN_DURATION_MS || timing.gapMs > MAX_GAP_MS)) return 0
    return if (setupMs() >= EXTRA_MS * 2) EXTRA_MS else 0
  }
}
