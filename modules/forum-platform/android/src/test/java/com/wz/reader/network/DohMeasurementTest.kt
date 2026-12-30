package com.wz.reader

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.runTest
import okhttp3.HttpUrl.Companion.toHttpUrl
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class DohMeasurementTest {
  private val first = EncryptedDnsProfile("https://first.example/dns-query".toHttpUrl(), listOf("1.1.1.1"))
  private val second = EncryptedDnsProfile("https://second.example/dns-query".toHttpUrl(), listOf("8.8.8.8"))
  private val samples = listOf(List(3) { DohSample(10, 10) }, List(3) { DohSample(20, 20) })
  private val connected = List(4) { DohSiteResult(200, 100) }

  @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
  @Test fun theWholeRoundDeadlineDiffersFromNoEligiblePairAndNeverPublishesPartialResults() = runTest {
    assertNull(measureDohRound { evaluateDohPairs(samples, { null }, { null }, { error("no ECH") }) })
    val finished = mutableListOf<Long>()
    val outcome = runCatching {
      measureDohRound {
        delay(69_500)
        evaluateDohPairs(samples, { null }, { 10 }, { connected }, verifySites = {
          delay(13_000)
          finished.add(testScheduler.currentTime)
          connected
        })
      }
    }
    assertEquals(90_000L, testScheduler.currentTime)
    assertEquals(listOf(82_500L, 82_500L), finished)
    assertTrue("An unfinished round must report a timeout, got $outcome", outcome.exceptionOrNull() is TimeoutCancellationException)
    delay(5_500)
    assertEquals(2, finished.size)
  }

  @Test fun comparedWithFreshCurrentSitesOnlyClearImprovementsDisplaceTheActiveRoute() = runBlocking {
    val current = DohSiteProbe.sources.map { DohSiteResult(if (it == "nodeseek") 403 else 200, 100) }
    var comparisons = 0
    val slower = connected.map { it.copy(ms = 800) }
    val result = requireNotNull(evaluateDohPairs(samples, { null }, { 10 }, { connected },
      verifySites = { slower }, currentSites = { comparisons++; current }))
    assertEquals(1, comparisons)
    assertEquals(DohSiteProbe.sources.zip(current).toMap(), result.currentSites)
    assertEquals("keep", result.decision)
    assertEquals("keep", compareDohSites(connected, current))
    assertEquals("latency", compareDohSites(current, slower))
    assertEquals("keep", compareDohSites(current.dropLast(1) + DohSiteResult(200, 900), slower))
    assertEquals("coverage", compareDohSites(slower, current.dropLast(1) + listOf(null)))
    val restricted = DohSiteProbe.sources.map { DohSiteResult(if (it == "linuxdo") 403 else 200, 10) }
    assertEquals("keep", compareDohSites(restricted, current))
    assertEquals("coverage", compareDohSites(current, restricted))
  }

  @Test fun independentlyFastQueriesGetARealSiteTestEvenWhenTheControlsFavorAnotherPair() = runBlocking {
    val rows = listOf(DohSample(3, 30), DohSample(20, 20), DohSample(30, 3)).map { row -> List(3) { row } }
    val quick = DohSiteProbe.sources.mapIndexed { index, source ->
      DohSiteResult(if (source == "nodeseek") 403 else 200, 30 + index)
    }
    val fresh = mutableListOf<Pair<Int, Int>>()
    val result = evaluateDohPairs(rows, { null }, { 50 },
      sites = { pair ->
        val times = listOf(100, 10, 20)
        List(4) { DohSiteResult(200, times[pair.address.index] + times[2 - pair.ech.index]) }
      },
      verifySites = { pair ->
        fresh.add(pair.address.index to pair.ech.index)
        if (pair.address.index == 0 && pair.ech.index == 2) quick else connected
      })
    assertTrue(fresh.size <= 3)
    assertTrue(0 to 2 in fresh)
    assertEquals(0, result?.pair?.address?.index)
    assertEquals(2, result?.pair?.ech?.index)
    assertEquals(DohSiteProbe.sources.zip(quick).toMap(), result?.sites)
  }

  @Test fun provenFourSiteControlSurvivesTheShortlistAndIsRetested() = runBlocking {
    val providers = (1..4).map { n -> List(3) { DohSample(n, if (n == 1) n else null) } }
    val visits = IntArray(4)
    val result = evaluateDohPairs(providers, { null }, { 20 }, { pair ->
      val index = pair.address.index
      visits[index]++
      if (index == 3) connected.take(2) + List(2) { DohSiteResult(403, 800) }
      else connected.take(3) + null
    })
    assertEquals(3, result?.pair?.address?.index)
    assertEquals(2, visits[3])
    assertTrue(visits.sum() <= providers.size + 3)
  }

  @Test fun partialControlCanExploreButCanNeverBeRecommended() = runBlocking {
    val partial = connected.take(3) + null
    assertNull(evaluateDohPairs(samples, { null }, { 10 }, { partial }))
    val result = evaluateDohPairs(samples, { null }, { 10 }, {
      if (it.address.index == 1 && it.ech.index == 1) connected else partial
    })
    assertEquals(1, result?.pair?.address?.index)
    assertEquals(1, result?.pair?.ech?.index)
  }

  @Test fun aPartialFirstPairMustNotHideASecondPairThatReachesAllFourSites() = runBlocking {
    for (reachable in listOf(1, 3)) {
      // Both providers work with their own ECH service. Only the second reaches every forum.
      fun replies(pair: DohPair) = List(4) { index ->
        if (pair.address.index == 1 || index < reachable) DohSiteResult(200, 100) else null
      }
      val verified = mutableListOf<DohPair>()
      val result = evaluateDohPairs(samples, { null },
        confirm = { if (it.address.index == it.ech.index) 10 else null },
        sites = { replies(it) },
        verifySites = { verified.add(it); replies(it) },
        currentSites = { List(4) { null } })

      val context = "First pair reached $reachable/4 sites, fresh checks: $verified"
      assertEquals(context, 1 to 1, result?.pair?.let { it.address.index to it.ech.index })
      assertTrue(context, result != null && result.pair in verified && verified.size <= 3)
      assertEquals(context, verified.distinct(), verified)
    }
  }

  @Test fun manualFailuresArrivingDuringConfirmationExcludeOnlyTheAffectedFinalist() = runBlocking {
    val recent = DohSiteChecks { 0L }
    val check = DohSiteChecks.Check("slow", 11L, 1L, first)
    recent.begin(check)
    val services = listOf(first, second)
    val rows = listOf(samples.first(), List(3) { DohSample(20, null) })
    val result = evaluateDohPairs(rows, { recent.failures(11L, it.profile(services)) },
      confirm = { 10 }, sites = { connected },
      verifySites = { pair ->
        if (pair.address.index == 0) {
          recent.finish(check, 3)
          connected
        } else connected.map { it.copy(ms = 200) }
      })
    assertEquals(1, result?.pair?.address?.index)
  }

  @Test fun aLateReadFromThePreviousNetworkCannotClearNewManualEvidence() {
    val recent = DohSiteChecks { 0L }
    val check = DohSiteChecks.Check("current", 12L, 1L, first)
    recent.begin(check)
    recent.finish(check, 3)
    assertNull(recent.failures(11L, first))
    assertEquals(3, recent.failures(12L, first))
  }

  @Test fun recommendationRequiresFreshEvidenceEvenForTheOnlyCompleteControl() = runBlocking {
    val checks = mutableListOf<DohPair>()
    val result = evaluateDohPairs(samples, { null }, { 20 }, sites = { connected },
      verifySites = { pair ->
        checks.add(pair)
        connected.take(3) + DohSiteResult(502, 1)
      })
    assertNull(result)
    assertEquals(3, checks.distinct().size)
    assertEquals(3, checks.size)
  }

  @Test fun oneFailureNeverGivesAnAdvantageOverAnUntestedPair() {
    val best = withEqualConnections(samples) { pair ->
      if (pair.address.index == 0) 1 else null
    }.first()
    assertEquals(1, best.address.index)
  }

  private fun withEqualConnections(
    samples: List<List<DohSample>>, siteFailures: (DohPair) -> Int? = { null }
  ) = rankDohPairs(
    rankDohServices(samples),
    List(samples.size) { connected },
    List(samples.size) { 100 },
    List(samples.size) { connected },
    siteFailures
  )

  @Test fun fastDiagnosticsCannotRecommendTheSameRecentlyUnreachablePair() {
    val services = listOf(first, second)
    val samples = listOf(List(3) { DohSample(144, 86) }, List(3) { DohSample(172, 90) })
    val unreachable = setOf(first)
    val recent = DohSiteChecks { 0L }
    val check = DohSiteChecks.Check("first", 11L, 1L, first)
    recent.begin(check)
    recent.finish(check, 3)
    val candidates = withEqualConnections(samples) { recent.failures(11L, it.profile(services)) }
    assertTrue(candidates.none { it.profile(services) in unreachable })
    assertEquals(3, candidates.size)
  }

  @Test fun manualEvidenceMustMatchTheRouteAndExpiresOnRecoveryTimeoutOrNetworkChange() {
    var time = 1L
    val recent = DohSiteChecks { time }
    val check = DohSiteChecks.Check("first", 11L, 1L, first)
    fun record(failures: Int) {
      recent.begin(check)
      recent.finish(check, failures)
    }
    recent.begin(check)
    recent.finish(check.copy(generation = 2L), 3)
    recent.finish(check.copy(id = "stale"), 3)
    assertNull(recent.failures(11L, first))
    record(4)
    assertEquals(4, recent.failures(11L, first))
    record(0)
    assertEquals(0, recent.failures(11L, first))
    val rows = listOf(List(3) { DohSample(28, 30) }, List(3) { DohSample(1, 2) })
    val services = listOf(first, second)
    val ranked = withEqualConnections(rows) { recent.failures(11L, it.profile(services)) }
    assertEquals(first, ranked.first().profile(services))
    record(3)
    time += 300_000L
    assertNull(recent.failures(11L, first))
    record(3)
    recent.changeNetwork(12L)
    assertNull(recent.failures(12L, first))
    assertNull(recent.failures(11L, first))
  }

  @Test fun ranksBothRolesIndependentlyAndKeepsTheirOwnBootstrap() {
    val pair = withEqualConnections(listOf(
      listOf(DohSample(22, 2), DohSample(26, 4), DohSample(300, null)),
      listOf(DohSample(2, 15), DohSample(null, 17), DohSample(1, 25))
    )).first()
    assertEquals(DohScore(0, 3, 26), pair.address)
    assertEquals(DohScore(1, 3, 17), pair.ech)
    assertEquals(EncryptedDnsProfile(first.endpoint, second.endpoint, first.seeds, second.seeds),
      pair.profile(listOf(first, second)))
  }

  @Test fun twoSuccessesCanQualifyButAOneOffOrEmptyEchCannot() {
    val sample = listOf(DohSample(10, null), DohSample(26, 11), DohSample(null, 16))
    val pair = withEqualConnections(listOf(sample)).single()
    assertEquals(DohScore(0, 2, 18), pair.address)
    assertEquals(DohScore(0, 2, 14), pair.ech)
    assertEquals(first, pair.profile(listOf(first)))
    for (bad in listOf(DohSample(2, null), DohSample(null, 2))) {
      assertTrue(withEqualConnections(listOf(listOf(DohSample(1, 1), bad, bad))).isEmpty())
    }
  }

  @Test fun comparesMedianAcrossReliableProvidersAndBoundsTheConfirmationWork() {
    val rows = listOf(100, 40, 80, 60).map { ms ->
      listOf(DohSample(ms, 150 - ms), DohSample(1, 2), DohSample(400, 900))
    }
    val choices = withEqualConnections(rows)
    assertEquals(3, choices.size)
    assertEquals(3, choices.distinct().size)
    assertEquals(1, choices.first().address.index)
    assertEquals(0, choices.first().ech.index)
    assertEquals(0, withEqualConnections(List(2) { rows[1] }).first().ech.index)
  }

  @Test fun compareBothRolesThenChooseByTheNewConnectionsOfEachPair() = runBlocking {
    val traces = mutableSetOf<Pair<Int, Int>>()
    val visits = mutableMapOf<Pair<Int, Int>, Int>()
    val partial = listOf(connected.first(), connected.first(), null, null)
    val result = evaluateDohPairs(samples + listOf(List(3) { DohSample(null, 30) }), { null },
      confirm = { pair ->
        traces.add(pair.address.index to pair.ech.index)
        if (pair.ech.index == 0) null else 50
      },
      sites = { pair ->
        check(pair.ech.index != 0) { "A DNS answer did not establish ECH" }
        val route = pair.address.index to pair.ech.index
        val previous = visits[route] ?: 0
        visits[route] = previous + 1
        // The fastest initial route loses two sites during fresh confirmation.
        if (pair.ech.index == 2 || (pair.address.index == 0 && previous > 0)) partial else connected
      })
    assertTrue(traces.containsAll(listOf(0 to 0, 0 to 1, 0 to 2)))
    assertTrue(visits.keys.containsAll(listOf(0 to 1, 0 to 2, 1 to 1)))
    assertEquals(1, result?.pair?.address?.index)
    assertEquals(1, result?.pair?.ech?.index)
    assertEquals(4, result?.connectedSites)
  }

  @Test fun anUnusableAddressControlDoesNotDisqualifyEveryEchProvider() = runBlocking {
    val result = evaluateDohPairs(samples, { null },
      confirm = { if (it.address.index == 0) null else 50 },
      sites = { if (it.address.index == 0) List(4) { null } else connected })
    assertEquals(1, result?.pair?.address?.index)
  }

  @Test fun aWorkingAddressOutsideTheFastestTwoStillQualifiesAsAControl() = runBlocking {
    val rows = listOf(DohSample(10, 10), DohSample(20, null), DohSample(30, null)).map { row -> List(3) { row } }
    val result = evaluateDohPairs(rows, { null },
      confirm = { if (it.address.index == 2) 50 else null },
      sites = { if (it.address.index == 2) connected else List(4) { null } })
    assertEquals(2, result?.pair?.address?.index)
    assertEquals(0, result?.pair?.ech?.index)
  }

  @Test fun workingTracesDoNotHideAnAddressWithBetterForumCoverage() = runBlocking {
    val rows = (1..6).map { ms -> List(3) { DohSample(ms, ms) } }
    val visits = mutableListOf<Pair<Int, Int>>()
    val result = evaluateDohPairs(rows, { null }, confirm = { 100 }, sites = { pair ->
      visits.add(pair.address.index to pair.ech.index)
      if (pair.address.index == 3) connected else listOf(null, null, null, connected.first())
    })
    assertEquals(3, result?.pair?.address?.index)
    assertEquals(4, result?.connectedSites)
    val selected = requireNotNull(result).pair
    assertTrue(rows.indices.all { it to 0 in visits && 3 to it in visits })
    assertEquals(2, visits.count { it == (selected.address.index to selected.ech.index) })
    assertTrue(visits.size <= 2 * rows.size - 1 + 3)
  }

  @Test fun aWorkingEchServiceOutsideTheFastestTwoCanUnlockForumConnections() = runBlocking {
    val rows = (1..4).map { ms -> List(3) { DohSample(ms, ms) } }
    val result = evaluateDohPairs(rows, { null }, confirm = { 70 },
      sites = { if (it.ech.index == 3) connected else listOf(connected.first(), null, null, null) })
    assertEquals(3, result?.pair?.ech?.index)
    assertEquals(4, result?.connectedSites)
  }

  @Test fun failuresOnOppositeSidesDoNotHideTheOnlyWorkingCrossedRoute() = runBlocking {
    val result = evaluateDohPairs(samples, { null }, confirm = { 70 },
      sites = { if (it.address.index == 0 && it.ech.index == 1) connected else List(4) { null } })
    assertEquals(0, result?.pair?.address?.index)
    assertEquals(1, result?.pair?.ech?.index)
    assertEquals(4, result?.connectedSites)
  }

  @Test fun anInvalidInitialPairingCanBeCrossedWithoutTryingEveryCombination() = runBlocking {
    val result = evaluateDohPairs(samples, { null },
      confirm = { if (it.address.index != it.ech.index) 50 else null },
      sites = { connected })
    assertTrue(result != null && result.pair.address.index != result.pair.ech.index)
  }

  @Test fun historyDeprioritizesAnUnreachableInitialControl() = runBlocking {
    val result = evaluateDohPairs(samples,
      failures = { if (it.ech.index == 0) 3 else null },
      confirm = { if (it.address.index == it.ech.index) 50 else null },
      sites = {
        assertEquals(1, it.ech.index)
        connected
      })
    assertEquals(1, result?.pair?.ech?.index)
    assertEquals(1, result?.pair?.address?.index)
  }

  @Test fun aSecondControlCanFindAnEligiblePairWhenHistoryExcludesTheFirstSet() = runBlocking {
    val connectedRoutes = mutableListOf<Pair<Int, Int>>()
    val result = evaluateDohPairs(samples,
      failures = { if (it.address.index == 1 && it.ech.index == 0) 3 else null },
      confirm = { 50 },
      sites = {
        if (it.address.index == it.ech.index) List(4) { null }
        else {
          connectedRoutes.add(it.address.index to it.ech.index)
          connected
        }
      })
    assertEquals(listOf(1 to 0, 0 to 1, 0 to 1), connectedRoutes)
    assertEquals(1, result?.pair?.ech?.index)
    assertEquals(0, result?.pair?.address?.index)
  }

  @Test fun missingReceiptsAndCancellationNeverPublishTheControlPair() {
    runBlocking {
      assertNull(evaluateDohPairs(samples, { null }, { null }, { error("No accepted ECH") }))
      var accepted = true
      assertNull(evaluateDohPairs(samples.take(1), { null },
        confirm = { if (accepted) 50 else null },
        sites = { accepted = false; connected }))
    }
    assertThrows(CancellationException::class.java) {
      runBlocking { evaluateDohPairs(samples, { null }, { 50 }, { throw CancellationException() }) }
    }
  }

  @Test fun staleOrCancelledMeasurementsStopBeforeOpeningAConnection() {
    val evidence = DohSiteChecks { 0L }
    val changed = DohMeasurement("old", 11L, evidence) { 12L }
    val cancelled = DohMeasurement("stopped", 11L, evidence) { 11L }
    try {
      assertThrows(DohNetworkChanged::class.java) { runBlocking { changed.run(listOf(first)) } }
      cancelled.cancel()
      assertThrows(CancellationException::class.java) { runBlocking { cancelled.run(listOf(second)) } }
    } finally {
      changed.cancel()
      cancelled.cancel()
    }
  }
}
