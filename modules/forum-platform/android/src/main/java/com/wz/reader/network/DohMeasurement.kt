package com.wz.reader

import java.io.IOException
import java.net.Proxy
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.runInterruptible
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull
import okhttp3.OkHttpClient

// Only explicit, completed four-site tests count. Keep no site names, response
// bodies or credentials. Network and route are captured before any requests.
internal class DohSiteChecks(private val now: () -> Long) {
  data class Check(val id: String, val network: Long, val generation: Long, val profile: EncryptedDnsProfile)
  private data class Result(val failures: Int, val expires: Long)
  private var pending: Check? = null
  private var network: Long? = null
  private val recent = mutableMapOf<EncryptedDnsProfile, Result>()

  @Synchronized fun changeNetwork(next: Long?) {
    if (network == next) return
    pending = null
    recent.clear()
    network = next
  }

  @Synchronized fun begin(check: Check?) {
    if (check != null) changeNetwork(check.network)
    pending = check
  }

  @Synchronized fun finish(check: Check?, failures: Int) {
    if (check == null || pending != check || failures !in 0..forumSites.sources.size) return
    pending = null
    val time = now()
    recent.values.removeAll { it.expires <= time }
    recent[check.profile] = Result(failures, time + TimeUnit.MINUTES.toMillis(5))
  }

  // A late reader from the old network must not take ownership of the new one.
  @Synchronized fun failures(current: Long, profile: EncryptedDnsProfile): Int? {
    if (current != network) return null
    return recent[profile]?.takeIf { it.expires > now() }?.failures
  }
}

internal data class DohRecommendation(
  val pair: DohPair,
  val sites: Map<String, DohSiteResult>,
  val currentSites: Map<String, DohSiteResult?>,
  val decision: String
) {
  val connectedSites get() = sites.size
}

private suspend fun <T, R> List<T>.inBatches(limit: Int, measure: suspend (T) -> R): List<R> = coroutineScope {
  val slots = Semaphore(limit)
  map { async { slots.withPermit { measure(it) } } }.awaitAll()
}

// Compare one variable at a time. The trace confirms ECH only for the diagnostic
// origin. A forum may legitimately have no ECH record, or reply with a challenge.
internal suspend fun evaluateDohPairs(
  samples: List<List<DohSample>>,
  failures: (DohPair) -> Int?,
  confirm: suspend (DohPair) -> Int?,
  sites: suspend (DohPair) -> List<DohSiteResult?>,
  verifySites: suspend (DohPair) -> List<DohSiteResult?> = sites,
  currentSites: suspend () -> List<DohSiteResult?> = { emptyList() }
): DohRecommendation? {
  val roles = rankDohServices(samples)
  if (roles.ech.isEmpty() || roles.addresses.isEmpty()) return null

  // Spread the initial handshakes across both roles. A quick address lookup
  // alone cannot tell us which route can actually reach the diagnostic origin.
  val traces = mutableMapOf<DohPair, Int?>()
  suspend fun checkTraces(pairs: List<DohPair>) {
    val untested = pairs.filterNot(traces::containsKey)
    traces.putAll(untested.inBatches(3) { it to confirm(it) })
  }
  val width = maxOf(roles.addresses.size, roles.ech.size)
  fun paired(offset: Int) = List(width) { i ->
    DohPair(roles.addresses[i % roles.addresses.size], roles.ech[(i + offset) % roles.ech.size])
  }
  val initial = paired(0)
  val crossed = paired(1)
  checkTraces(initial)
  if (traces.values.none { it != null }) checkTraces(crossed)

  // Compare all qualified address services on the four sites *before*
  // fixing the address used to compare ECH. Reuse only identical control pairs.
  val rows = mutableMapOf<DohPair, List<DohSiteResult?>>()
  suspend fun testControls(pairs: List<DohPair>) {
    checkTraces(pairs)
    val untested = pairs.filter { traces[it] != null && it !in rows }
    rows.putAll(untested.inBatches(2) { it to sites(it) })
  }
  val first = traces.keys.filter { traces[it] != null }
    .minByOrNull { if ((failures(it) ?: 0) >= DOH_SITE_FAILURE_LIMIT) 1 else 0 }?.ech ?: return null

  // One failed address and a different failed config can hide a good cross.
  // Try a second partner for each role without scanning the whole product.
  suspend fun alternative(): DohScore? {
    for (wave in listOf(initial, crossed)) {
      val other = wave.filter { it.ech != first }
      testControls(other)
      alternativeEchControl(other, rows)?.let { return it }
    }
    return null
  }
  // A partial control can make the shortlist yet fail fresh verification.
  // A second control may use only the unspent slots, never the same pair.
  val attempted = mutableSetOf<DohPair>()
  for (attempt in 0..1) {
    if (attempted.size == DOH_CONFIRMATION_LIMIT) break
    val config = if (attempt == 0) first else alternative() ?: return null
    val addresses = roles.addresses.map { DohPair(it, config) }
    testControls(addresses)
    val addressRows = addresses.associate { it.address.index to rows[it].orEmpty() }
    val addressSites = samples.indices.map { addressRows[it].orEmpty() }
    val address = bestAddressControl(roles.addresses, addressSites) ?: continue
    val configs = roles.ech.map { DohPair(address, it) }
    testControls(configs)
    val accepted = configs.associate { it.ech.index to traces[it] }
    val echRows = configs.associate { it.ech.index to rows[it].orEmpty() }
    val choices = rankDohPairs(roles, addressSites, samples.indices.map { accepted[it] },
      samples.indices.map { echRows[it].orEmpty() }, failures, rows, attempted)
    if (choices.isEmpty()) continue
    // Recheck each complete combination on fresh connections. Do not publish the
    // first successful result while a more reliable combination remains untested.
    attempted.addAll(choices)
    val (verified, current) = coroutineScope {
      val baseline = async { currentSites() }
      val candidates = choices.inBatches(2) { pair -> if (confirm(pair) == null) null else verifySites(pair) }
      candidates to baseline.await()
    }
    // A manual check can finish while fresh connections are being measured.
    val winner = chooseDohPair(choices, verified, failures) ?: continue
    val replies = checkNotNull(verified[choices.indexOf(winner)])
    // Only the fresh confirmation belongs to the displayed pair. JS and the
    // Android site catalog are allowed to enumerate the four sites differently.
    val sources = DohSiteProbe.sources
    return DohRecommendation(winner, sources.zip(replies.requireNoNulls()).toMap(),
      sources.zip(current).toMap(), compareDohSites(replies, current))
  }
  return null
}

internal class DohNetworkChanged : IOException()

// A completed round can return null when no pair qualifies. Keep expiration distinct.
internal suspend fun measureDohRound(measure: suspend () -> DohRecommendation?): DohRecommendation? =
  withTimeout(90_000) { measure() }

internal class DohMeasurement(
  val id: String,
  private val network: Long,
  private val siteChecks: DohSiteChecks,
  private val currentNetwork: () -> Long?
) {
  private val job = Job()
  private val pending = ConcurrentHashMap.newKeySet<() -> Unit>()
  var skipped = false
    private set

  fun cancel() {
    job.cancel()
    pending.forEach { it() }
  }

  fun onNetworkChanged() {
    if (currentNetwork() != network) cancel()
  }

  fun ensureCurrent() {
    if (currentNetwork() != network) throw DohNetworkChanged()
    job.ensureActive()
  }

  private suspend fun <T> withResolver(
    profile: EncryptedDnsProfile, phase: DohProbePhase = DohProbePhase.CONTROL, measure: suspend (DohResolver) -> T
  ): T {
    ensureCurrent()
    val client = OkHttpClient.Builder().proxy(Proxy.NO_PROXY)
      .followRedirects(false).callTimeout(phase.querySeconds, TimeUnit.SECONDS).build()
    val dns = DohResolver(profile, client, network = { ensureCurrent(); network })
    val close = dns::close
    pending.add(close)
    try {
      ensureCurrent()
      return measure(dns)
    } finally {
      pending.remove(close)
      dns.close()
    }
  }

  private suspend fun timeQuery(query: () -> Boolean): Int? = withTimeoutOrNull(2_000) {
    runInterruptible {
      val start = System.nanoTime()
      val success = try { query() } catch (_: IOException) { false }
      val elapsed = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - start)
      ensureCurrent()
      if (success) elapsed.toInt() else null
    }
  }

  private suspend fun sample(service: EncryptedDnsProfile) = withResolver(service) { dns ->
    val host = dohMeasurementTarget.host
    coroutineScope {
      val address = async { timeQuery { dns.measureAddresses(host).isNotEmpty() } }
      val ech = async { timeQuery { dns.echConfig(host) != null } }
      DohSample(address.await(), ech.await())
    }
  }

  private suspend fun confirm(profile: EncryptedDnsProfile): Int? = withResolver(profile) { dns ->
    var cancel: (() -> Unit)? = null
    try {
      runInterruptible {
        val start = System.nanoTime()
        val ok = confirmDohPair(dns, { call ->
          cancel = call::cancel
          pending.add(requireNotNull(cancel))
          ensureCurrent()
        }, ::ensureCurrent)
        if (ok) TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - start).toInt() else null
      }
    } catch (_: IOException) {
      ensureCurrent()
      null
    } finally {
      cancel?.let(pending::remove)
    }
  }

  private suspend fun sites(profile: EncryptedDnsProfile?, phase: DohProbePhase) =
    if (profile == null) probeSites(null, phase) else withResolver(profile, phase) { probeSites(it, phase) }

  private suspend fun probeSites(dns: DohResolver?, phase: DohProbePhase) =
    NetworkProxyRuntime.siteProbe(dns, ::ensureCurrent, phase).use { probe ->
      val close = probe::close
      pending.add(close)
      try {
        ensureCurrent()
        coroutineScope {
          DohSiteProbe.sources.map { source ->
            async {
              try { runInterruptible { probe.check(source) } }
              catch (_: IOException) { ensureCurrent(); null }
            }
          }.awaitAll()
        }
      } finally {
        pending.remove(close)
      }
    }

  suspend fun run(
    services: List<EncryptedDnsProfile>, active: EncryptedDnsProfile? = null
  ): DohRecommendation? = withContext(job + Dispatchers.IO) {
    ensureCurrent()
    measureDohRound {
      val results = List(services.size) { mutableListOf<DohSample>() }
      repeat(DOH_SAMPLE_ROUNDS) {
        services.indices.toList().inBatches(5) { i -> results[i].add(sample(services[i])) }
      }
      ensureCurrent()
      evaluateDohPairs(results, { pair ->
        siteChecks.failures(network, pair.profile(services))?.also { if (it >= DOH_SITE_FAILURE_LIMIT) skipped = true }
      }, confirm = { confirm(it.profile(services)) },
        sites = { sites(it.profile(services), DohProbePhase.CONTROL) },
        verifySites = { sites(it.profile(services), DohProbePhase.CONFIRMATION) },
        currentSites = { sites(active, DohProbePhase.CONFIRMATION) })
    }.also { ensureCurrent() }
  }
}
