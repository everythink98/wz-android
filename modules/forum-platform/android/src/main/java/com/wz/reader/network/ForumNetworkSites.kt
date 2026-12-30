package com.wz.reader

import com.wz.reader.platform.BuildConfig
import java.util.Locale

// Public site recognition and exact grants are deliberately separate.
internal class ForumNetworkSites(rows: Array<Array<String>>) {
  class Site(row: Array<String>) {
    val id = row[0]
    val host = row[1]
    val domain = row[2]
    val session = row[3].toBooleanStrict()
    val origin = "https://$host"
    val verification = permitted(row[4]).mapTo(mutableSetOf()) { "https://$it" }
    val cookies = permitted(row[5])

    private fun permitted(extra: String) =
      if (session) setOf(host) + extra.split(',').filter(String::isNotEmpty) else emptySet()
  }

  private val entries = rows.map(::Site)
  private val byId = entries.associateBy { it.id }
  val sources = byId.keys
  private fun readSite(source: String) = requireNotNull(byId[source]) { "不支持的论坛读取通道" }
  fun readDomain(source: String) = readSite(source).domain
  fun readOrigin(source: String) = readSite(source).origin
  fun identify(host: String): String? = entries.singleOrNull {
    host.equals(it.domain, true) || host.endsWith("." + it.domain, true)
  }?.id
  fun login(origin: String) = entries.singleOrNull { it.session && it.origin == origin }?.id
  fun allowsDocument(origins: Set<String>) = origins.isNotEmpty() &&
    entries.any { it.session && it.verification.containsAll(origins) }
  fun cookieOwner(host: String?) = host?.lowercase(Locale.ROOT)?.let { name ->
    entries.singleOrNull { name in it.cookies }?.id
  }
  fun session(source: String) = requireNotNull(byId[source]?.takeIf { it.session }) { "不支持的 Cookie 来源" }
}

internal val forumSites = ForumNetworkSites(BuildConfig.FORUM_NETWORK_SITES)
