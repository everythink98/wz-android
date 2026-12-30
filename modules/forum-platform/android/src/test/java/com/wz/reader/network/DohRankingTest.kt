package com.wz.reader

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class DohRankingTest {
  private val normal = DohSiteResult(200, 100)
  private val challenge = DohSiteResult(403, 5)
  private val serverError = DohSiteResult(502, 1)
  private val connected = List(4) { normal }
  private val allConnected = List(3) { connected }
  private val errors = List(4) { serverError }
  private val services = listOf(DohSample(1, 10), DohSample(200, 11), DohSample(300, 12))
  private fun roles(services: List<DohSample>) = rankDohServices(services.map { sample -> List(3) { sample } })

  @Test fun oneFastProviderCannotOccupyEveryConfirmationForEitherRole() {
    val cases = listOf(
      services,
      listOf(DohSample(1, 10), DohSample(2, 200), DohSample(3, 300))
    )
    for (rows in cases) {
      val choices = rankDohPairs(roles(rows), allConnected, List(3) { 50 }, allConnected)
      assertEquals(3, choices.distinct().size)
      assertEquals(0, choices.first().address.index)
      assertEquals(0, choices.first().ech.index)
      assertTrue(choices.any { it.address.index != 0 })
      assertTrue(choices.any { it.ech.index != 0 })
    }
  }

  @Test fun aWorkingAddressAndAnAcceptedEchCanComeFromDifferentProviders() {
    val addressSites = listOf(listOf(normal, null, null, null), connected, errors)
    val pairs = rankDohPairs(roles(services), addressSites, listOf(null, null, 40), allConnected)
    assertEquals(1, pairs.single().address.index)
    assertEquals(2, pairs.single().ech.index)
    assertTrue(rankDohPairs(roles(services), addressSites, List(3) { null }, allConnected).isEmpty())
  }

  @Test fun siteCoverageAndRealHandshakeTimeCanReverseAQueryOnlyRanking() {
    val sites = listOf(listOf(normal, normal, challenge, null), connected, connected)
    val accepted = listOf(800, 100, 600)
    val pair = rankDohPairs(roles(services), sites, accepted, allConnected).first()
    assertEquals(1, pair.address.index)
    assertEquals(1, pair.ech.index)
    val faster = listOf(90, 20, 30, 10).map { DohSiteResult(200, it) }
    val reversed = rankDohPairs(roles(services), sites.take(2) + listOf(faster), accepted, allConnected).first()
    assertEquals(2, reversed.address.index)
  }

  @Test fun echCoverageMattersAndComplementarySitesStillGetAChanceToConfirm() {
    val left = listOf(normal, normal, null, null)
    val right = listOf(null, null, normal, normal)
    val addresses = listOf(left, errors, emptyList())
    val configs = listOf(errors, right, left)
    val choices = rankDohPairs(roles(services), addresses, listOf(10, 20, 90), configs)
    assertEquals(listOf(2, 1), choices.map { it.ech.index })
    assertEquals(choices[1], chooseDohPair(choices, listOf(left, connected)))
  }

  @Test fun incompleteOrUnconfirmedPairsAndOnlyGatewayErrorsCannotWin() {
    val pairs = rankDohPairs(roles(services), allConnected, List(3) { 50 }, allConnected)
    assertNull(chooseDohPair(pairs, listOf(null, connected.take(3), errors)))
    assertNull(chooseDohPair(pairs, listOf(null, connected)))
    assertNull(chooseDohPair(pairs, listOf(null, listOf(normal, null, null, null), null)))
    val twoReplies = listOf(challenge, challenge, null, null)
    assertNull(chooseDohPair(pairs, listOf(errors, twoReplies, null)))
  }

  @Test fun finalConfirmationRequiresEverySiteAndPenalizesTheSlowestSite() {
    val pairs = rankDohPairs(roles(services), allConnected, List(3) { 50 }, allConnected)
    val restricted = listOf(challenge, challenge, normal, normal)
    for (bad in listOf(null, serverError, DohSiteResult(429, 1), DohSiteResult(408, 10))) {
      val missing = listOf(normal, normal, normal, bad)
      assertNull(chooseDohPair(pairs, List(3) { missing }))
      assertEquals(pairs[1], chooseDohPair(pairs, listOf(missing, restricted, null)))
    }
    val slow = List(4) { DohSiteResult(200, if (it == 3) 4900 else 10) }
    assertEquals(pairs[1], chooseDohPair(pairs, listOf(slow, connected, null)))
  }

  @Test fun anAnonymousNodeSeek403IsANormalConnectionOnlyForThatSite() {
    val pairs = rankDohPairs(roles(services), allConnected, List(3) { 50 }, allConnected)
    fun quick(restricted: String) = DohSiteProbe.sources.map { source ->
      DohSiteResult(if (source == restricted) 403 else 200, 40)
    }
    assertEquals(pairs[1], chooseDohPair(pairs, listOf(connected, quick("nodeseek"), null)))
    assertEquals(pairs[0], chooseDohPair(pairs, listOf(connected, quick("linuxdo"), null)))
  }

  @Test fun confirmationRanksActualResponsesThenLatencyAndPreservesTies() {
    val pairs = rankDohPairs(roles(services), allConnected, List(3) { 50 }, allConnected)
    val redirected = List(4) { DohSiteResult(302, 30) }
    assertEquals(pairs[2], chooseDohPair(pairs, listOf(List(4) { challenge }, connected, redirected)))
    assertEquals(pairs[1], chooseDohPair(pairs, listOf(listOf(normal, normal, normal, null), connected, connected)))
    assertEquals(pairs[0], chooseDohPair(pairs, List(3) { connected }))
  }
}
