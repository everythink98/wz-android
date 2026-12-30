package com.wz.reader

internal const val DOH_SAMPLE_ROUNDS = 3
internal const val DOH_CONFIRMATION_LIMIT = 3
internal const val DOH_SITE_FAILURE_LIMIT = 3
internal data class DohSample(val addressMs: Int?, val echMs: Int?)
internal data class DohScore(val index: Int, val successes: Int, val ms: Int)
internal data class DohRoles(val addresses: List<DohScore>, val ech: List<DohScore>)
internal data class DohPair(val address: DohScore, val ech: DohScore)
internal data class DohSiteResult(val code: Int, val ms: Int)

internal fun DohPair.profile(services: List<EncryptedDnsProfile>): EncryptedDnsProfile {
  val main = services[address.index]
  val config = services[ech.index]
  return EncryptedDnsProfile(main.endpoint, config.endpoint, main.seeds, config.seeds)
}

private fun List<Int>.medianMs(): Int {
  val times = sorted()
  return ((times[size / 2].toLong() + times[(size - 1) / 2] + 1) / 2).toInt()
}

internal fun rankDohServices(samples: List<List<DohSample>>): DohRoles {
  fun scores(metric: (DohSample) -> Int?) = samples.mapIndexedNotNull { index, rounds ->
    val times = rounds.mapNotNull(metric)
    if (rounds.size != DOH_SAMPLE_ROUNDS || times.size <= DOH_SAMPLE_ROUNDS / 2) null
    else DohScore(index, times.size, times.medianMs())
  }.sortedWith(compareByDescending<DohScore> { it.successes }.thenBy { it.ms })
  return DohRoles(scores { it.addressMs }, scores { it.echMs })
}

private data class SiteScore(val normal: Set<Int>, val usable: Int, val slowestMs: Int, val medianMs: Int) {
  val complete get() = usable == forumSites.sources.size
}

private fun List<DohSiteResult?>.siteScore(): SiteScore? {
  if (size != forumSites.sources.size) return null
  val replies = filterNotNull()
  // A restricted homepage still establishes reachability. Throttling, client
  // errors and gateway errors must never make a candidate look faster.
  val usable = replies.filter { it.code in 200..399 || it.code == 401 || it.code == 403 }
  if (replies.size < 2 || usable.isEmpty()) return null
  // NodeSeek routinely replies 403 to an anonymous homepage probe. It
  // confirms connectivity but says nothing about access to the page body.
  val normal = indices.filterTo(mutableSetOf()) { index ->
    val code = this[index]?.code ?: 0
    code in 200..399 || (code == 403 && DohSiteProbe.sources[index] == "nodeseek")
  }
  return SiteScore(normal, usable.size, usable.maxOf { it.ms }, usable.map { it.ms }.medianMs())
}

// Only prefer a new route if it improves access or reduces waiting without a
// regression at the slowest site. A tie is not a reason to change settings.
internal fun compareDohSites(candidate: List<DohSiteResult?>, current: List<DohSiteResult?>): String {
  val next = candidate.siteScore()?.takeIf { it.complete } ?: return "keep"
  if (current.size != candidate.size) return "keep"
  val previous = current.siteScore() ?: return "coverage"
  if (!previous.complete || next.normal.size > previous.normal.size) return "coverage"
  if (!next.normal.containsAll(previous.normal)) return "keep"
  return if (next.medianMs < previous.medianMs && next.slowestMs <= previous.slowestMs ||
    next.medianMs == previous.medianMs && next.slowestMs < previous.slowestMs) "latency" else "keep"
}

internal fun bestAddressControl(eligible: List<DohScore>, rows: List<List<DohSiteResult?>>): DohScore? =
  eligible.mapNotNull { service -> rows[service.index].siteScore()?.let { service to it } }
    .minWithOrNull(compareByDescending<Pair<DohScore, SiteScore>> { it.second.usable }
      .thenByDescending { it.second.normal.size }
      .thenBy { it.second.slowestMs }.thenBy { it.second.medianMs })?.first

private class Candidate(
  val pair: DohPair, sites: SiteScore, ech: SiteScore? = null, val historyPenalty: Int = 0, echAcceptedMs: Int = 0
) {
  // The two control routes can disagree. Only the final pair test measures their joint result.
  val shared = ech?.let { sites.normal.intersect(it.normal).size } ?: 0
  val normal = sites.normal.size + (ech?.normal?.size ?: 0)
  val coverage = sites.usable + (ech?.usable ?: 0)
  val slowestMs = maxOf(sites.slowestMs, ech?.slowestMs ?: 0)
  val elapsedMs = sites.medianMs.toLong() + (ech?.medianMs ?: 0) + echAcceptedMs
}

private val byQuality = compareByDescending<Candidate> { it.coverage }
  .thenByDescending { it.shared }
  .thenByDescending { it.normal }
  .thenByDescending { it.pair.address.successes + it.pair.ech.successes }
  .thenBy { it.historyPenalty }
  .thenBy { it.slowestMs }
  .thenBy { it.elapsedMs }

// Both measurements are indexed by the original service list, not the sorted roles.
internal fun rankDohPairs(
  roles: DohRoles,
  addressSites: List<List<DohSiteResult?>>,
  echAcceptedMs: List<Int?>,
  echSites: List<List<DohSiteResult?>>,
  siteFailures: (DohPair) -> Int? = { null },
  controls: Map<DohPair, List<DohSiteResult?>> = emptyMap(),
  attempted: Set<DohPair> = emptySet()
): List<DohPair> {
  val remaining = DOH_CONFIRMATION_LIMIT - attempted.size
  if (remaining <= 0) return emptyList()
  val echCoverage = echSites.map { it.siteScore() }
  val ranked = roles.addresses.flatMap { address ->
    val sites = addressSites.getOrNull(address.index)?.siteScore() ?: return@flatMap emptyList()
    roles.ech.mapNotNull { ech ->
      val acceptedMs = echAcceptedMs.getOrNull(ech.index) ?: return@mapNotNull null
      val configSites = echCoverage.getOrNull(ech.index) ?: return@mapNotNull null
      val pair = DohPair(address, ech)
      if (pair in attempted) return@mapNotNull null
      val failures = siteFailures(pair)
      // A known clean run wins ties. No history ranks above any measured loss.
      if (failures != null && failures >= DOH_SITE_FAILURE_LIMIT) null
      else Candidate(pair, sites, configSites, failures?.let { if (it == 0) -1 else it } ?: 0, acceptedMs)
    }
  }.sortedWith(byQuality.thenBy { it.pair.address.ms.toLong() + it.pair.ech.ms }
    .thenBy { it.pair.address.index }.thenBy { it.pair.ech.index })
    .map { it.pair }

  // Preserve one exact control that worked, even if a different partner
  // made one of its roles look bad. It still needs a fresh confirmation.
  val eligible = controls.keys.filterNot { it in attempted }
  val proven = chooseDohPair(eligible, eligible.map { controls[it] }, siteFailures)
  // If all controls missed a site, reserve a slot for an untested cross.
  val anchor = proven ?: ranked.firstOrNull { it !in controls }
  val ordered = (listOfNotNull(anchor) + ranked).distinct()
  val first = ordered.firstOrNull() ?: return emptyList()
  // A fast address and fast ECH may have been timed with slower partners.
  // Give their cross a fresh test, without displacing the proven control.
  val selected = mutableSetOf(first)
  val independent = DohPair(roles.addresses.first(), roles.ech.first())
  if (independent in ranked) selected.add(independent)
  if (selected.all { it.address == first.address }) ordered.firstOrNull { it.address != first.address }?.let(selected::add)
  if (selected.all { it.ech == first.ech }) ordered.firstOrNull { it.ech != first.ech }?.let(selected::add)
  for (pair in ordered) {
    if (selected.size >= remaining) break
    selected.add(pair)
  }
  return ordered.filter { it in selected }.take(remaining)
}

// A partial control can unlock a working cross, but can never be published.
internal fun alternativeEchControl(pairs: List<DohPair>, rows: Map<DohPair, List<DohSiteResult?>>): DohScore? =
  pairs.mapNotNull { pair -> rows[pair]?.siteScore()?.let { Candidate(pair, it) } }
    .minWithOrNull(byQuality)?.pair?.ech

internal fun chooseDohPair(
  preordered: List<DohPair>, verifiedSites: List<List<DohSiteResult?>?>,
  siteFailures: (DohPair) -> Int? = { null }
): DohPair? {
  if (verifiedSites.size != preordered.size) return null
  return preordered.mapIndexedNotNull { index, pair ->
    if ((siteFailures(pair) ?: 0) >= DOH_SITE_FAILURE_LIMIT) return@mapIndexedNotNull null
    verifiedSites[index]?.siteScore()?.takeIf { it.complete }?.let { Candidate(pair, it) }
  }.minWithOrNull(byQuality)?.pair
}
