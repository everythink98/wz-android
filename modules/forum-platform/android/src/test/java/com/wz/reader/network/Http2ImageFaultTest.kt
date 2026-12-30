package com.wz.reader

import org.junit.Test

// Each class runs in its own JVM. The fixture replaces the process-wide network client.
class Http2ImageRecoveryTest {
  @Test
  fun staleHttp2ImagesRecoverOnNewConnectionAfterCancelAndReopen() =
    Http2ImageFaultFixture().use { it.assertRecoveryAfterReopen() }

  @Test
  fun blockedHttp2WriterCannotTrapCancellationOrConnectionRecovery() =
    Http2ImageFaultFixture(blockWrites = true).use { it.assertRecoveryAfterReopen() }

  @Test
  fun blockedTlsHttp2WriterClosesRawSocketBeforeTlsShutdown() =
    Http2ImageFaultFixture(blockWrites = true, tls = true).use { it.assertRecoveryAfterReopen() }

  @Test
  fun explicitHttp2DisconnectRecoversWithoutWaitingForHealthTimer() =
    Http2ImageFaultFixture().use { it.assertExplicitDisconnect() }
}

class Http2ImageSlowResponseTest {
  @Test
  fun healthyHttp2SlowHeadersAndContinuousBodyKeepTheirConnection() =
    Http2ImageFaultFixture().use { it.assertHealthySlowResponses() }
}

class Http2ImageLifetimeTest {
  @Test
  fun unavailableHttp2NetworkEndsWithoutUnboundedTransportRetries() =
    Http2ImageFaultFixture().use { it.assertOfflineTerminates() }

  @Test
  fun anUnownedImageMayRecoverWhileAnotherSourceIsRetiring() =
    Http2ImageFaultFixture().use { it.assertImageFinishesAfterRecovery(false) }

  @Test fun explicitlySavingAnImageContinuesThroughSameSiteReadRecovery() =
    Http2ImageFaultFixture().use { it.assertImageFinishesAfterRecovery(true) }
}
