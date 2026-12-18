package com.wz.reader

import android.webkit.CookieManager
import com.facebook.react.modules.network.CookieJarContainer
import java.io.IOException
import java.net.CookieHandler
import java.net.URI
import java.util.Locale
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import okhttp3.CacheControl
import okhttp3.Cookie
import okhttp3.CookieJar
import okhttp3.HttpUrl
import okhttp3.Interceptor
import okhttp3.JavaNetCookieJar
import okhttp3.Response

internal const val FORUM_MEDIA_SOURCE_HEADER = "X-WZ-Forum-Media-Source"
internal const val FORUM_MEDIA_IDENTITY_HEADER = "X-WZ-Forum-Media-Identity"
internal const val FORUM_MEDIA_KIND_HEADER = "X-WZ-Forum-Media-Kind"
internal const val FORUM_MEDIA_GENERATION_HEADER = "X-WZ-Read-Network-Generation"
internal val NO_STORE_CACHE_CONTROL: CacheControl = CacheControl.Builder().noStore().build()

private class MediaRequestCookiePolicy(credentialSource: String?) {
  private sealed interface Access {
    class Granted(val source: String) : Access
    data object Denied : Access
  }
  private var access: Access = credentialSource?.let { Access.Granted(it) } ?: Access.Denied

  fun allows(source: String?): Boolean {
    val current = access
    if (source == null || current !is Access.Granted || source != current.source) {
      access = Access.Denied
      return false
    }
    return true
  }
}

private object MediaRequestCookieContext {
  private val current = ThreadLocal<MediaRequestCookiePolicy?>()

  fun current(): MediaRequestCookiePolicy? = current.get()

  fun <T> withPolicy(policy: MediaRequestCookiePolicy, block: () -> T): T {
    val previous = current.get()
    current.set(policy)
    return try {
      block()
    } finally {
      if (previous == null) current.remove() else current.set(previous)
    }
  }
}

internal class ForumMediaRequestInterceptor(
  private val sourceForUrl: (HttpUrl) -> String? = ::managedCookieSource,
  private val defaultUserAgent: () -> String = { NetworkProxyRuntime.readDefaultMediaUserAgent() },
  private val cookieResponses: ManagedCookieResponses = LinuxDoCookieResponses.store
) : Interceptor {
  override fun intercept(chain: Interceptor.Chain): Response {
    val request = chain.request()
    val source = request.header(FORUM_MEDIA_SOURCE_HEADER)
      ?: return chain.proceed(
        if (
          request.header(FORUM_MEDIA_IDENTITY_HEADER) == null &&
          request.header(FORUM_MEDIA_REFERRER_POLICY_HEADER) == null &&
          request.header(FORUM_MEDIA_KIND_HEADER) == null &&
          request.header(FORUM_MEDIA_GENERATION_HEADER) == null
        ) request else request.newBuilder()
          .removeHeader(FORUM_MEDIA_IDENTITY_HEADER)
          .removeHeader(FORUM_MEDIA_REFERRER_POLICY_HEADER)
          .removeHeader(FORUM_MEDIA_KIND_HEADER)
          .removeHeader(FORUM_MEDIA_GENERATION_HEADER)
          .build()
      )
    val kind = request.header(FORUM_MEDIA_KIND_HEADER)?.takeIf { value -> value == "video" }
    val firstTargetSource = sourceForUrl(request.url)
    if (source == "linuxdo" && firstTargetSource == source &&
      !isPublicLinuxDoMedia(request.url.encodedPath) && cookieResponses.isMediaRechecking()
    ) throw java.io.InterruptedIOException("Forum media is paused during account verification")
    val policy = MediaRequestCookiePolicy(source.takeIf { it == firstTargetSource })
    val referrer = request.header("Referer")?.let { ForumMediaReferrer(it, request.header(FORUM_MEDIA_REFERRER_POLICY_HEADER)) }
    val sanitized = request.newBuilder()
      .removeHeader(FORUM_MEDIA_SOURCE_HEADER)
      .removeHeader(FORUM_MEDIA_IDENTITY_HEADER)
      .removeHeader(FORUM_MEDIA_KIND_HEADER)
      .removeHeader(FORUM_MEDIA_GENERATION_HEADER)
      .removeHeader(FORUM_MEDIA_REFERRER_POLICY_HEADER)
      .removeHeader("Referer")
      .removeHeader("Cookie")
      .apply {
        if (request.header("User-Agent").isNullOrBlank()) {
          val userAgent = try {
            defaultUserAgent()
          } catch (error: Exception) {
            throw IOException("默认浏览器身份读取失败", error)
          }
          header("User-Agent", userAgent)
        }
      }
      .tag(ForumMediaRequestTag::class.java, ForumMediaRequestTag(source, kind))
      .tag(ForumMediaReferrer::class.java, referrer)
      .cacheControl(NO_STORE_CACHE_CONTROL)
      .build()
    val response = MediaRequestCookieContext.withPolicy(policy) {
      chain.proceed(sanitized)
    }
    return if (kind == "video") response.forPlayerCache() else response
  }
}

internal data class ForumMediaRequestTag(
  val source: String,
  val kind: String? = null
)

internal class ReadOnlyWebViewCookieHandler(
  private val responses: ManagedCookieResponses = LinuxDoCookieResponses.store,
  private val sourceForUri: (URI) -> String? = ::managedCookieSource,
  private val cookieReader: (String) -> String? = { CookieManager.getInstance().getCookie(it) }
) : CookieHandler() {
  override fun get(uri: URI, headers: Map<String, List<String>>): Map<String, List<String>> {
    val cookieHeader = readCookieHeader(uri)
    return if (cookieHeader.isNullOrBlank()) emptyMap() else mapOf("Cookie" to listOf(cookieHeader))
  }

  override fun put(uri: URI, headers: Map<String, List<String>>) = Unit

  fun readCookieHeader(url: String): String? = readCookieHeader(URI(url))

  private fun readCookieHeader(uri: URI): String? {
    val mediaPolicy = MediaRequestCookieContext.current()
    val source = sourceForUri(uri)
    if (mediaPolicy != null && !mediaPolicy.allows(source)) {
      responses.observed(uri.toString(), null, null)
      return null
    }
    if (source == null) {
      responses.observed(uri.toString(), null, null)
      return null
    }
    val linuxDoMedia = mediaPolicy != null && source == "linuxdo"
    val publicMedia = linuxDoMedia && isPublicLinuxDoMedia(uri.rawPath)
    if (linuxDoMedia && !publicMedia && responses.isMediaRechecking()) {
      responses.observed(uri.toString(), null, null)
      return null
    }
    return try {
      val header = cookieReader(uri.toString())
      responses.observed(uri.toString(), source.takeIf { mediaPolicy == null }, header)
      if (publicMedia) cfClearanceCookieHeader(header) else header
    } catch (error: Exception) {
      responses.observed(uri.toString(), null, null)
      if (mediaPolicy == null) throw error else null
    }
  }
}

private fun isPublicLinuxDoMedia(path: String?): Boolean =
  path != null && (path.startsWith("/user_avatar/") ||
    path.startsWith("/letter_avatar_proxy/") || path.startsWith("/images/emoji/"))

internal class ReadOnlyCookieJarContainer(
  private val delegate: CookieJar
) : CookieJarContainer {
  override fun setCookieJar(cookieJar: CookieJar) = Unit

  override fun removeCookieJar() = Unit

  override fun saveFromResponse(url: HttpUrl, cookies: List<Cookie>) =
    delegate.saveFromResponse(url, cookies)

  override fun loadForRequest(url: HttpUrl): List<Cookie> =
    delegate.loadForRequest(url)
}

internal fun managedCookieSourceForHost(host: String?): String? {
  val normalizedHost = host?.lowercase(Locale.US) ?: return null
  return when {
    normalizedHost == "nodeseek.com" || normalizedHost.endsWith(".nodeseek.com") -> "nodeseek"
    normalizedHost == "linux.do" || normalizedHost.endsWith(".linux.do") -> "linuxdo"
    normalizedHost == "yaohuo.me" || normalizedHost.endsWith(".yaohuo.me") -> "yaohuo"
    else -> null
  }
}

private fun managedCookieSource(uri: URI): String? =
  if (uri.scheme.equals("https", ignoreCase = true) && uri.rawUserInfo == null) {
    managedCookieSourceForHost(uri.host)
  } else {
    null
  }

internal fun managedCookieSource(url: HttpUrl): String? =
  if (url.isHttps && url.encodedUsername.isEmpty() && url.encodedPassword.isEmpty()) {
    managedCookieSourceForHost(url.host)
  } else {
    null
  }

internal val YAOHUO_SESSION_COOKIE_NAMES = listOf("sidyaohuo", "sidwww")

internal fun hasActiveYaohuoLoginCookie(cookieHeader: String?): Boolean =
  cookieHeader.orEmpty()
    .split(";")
    .any { part ->
      val entry = part.trim().split("=", limit = 2)
      entry.size == 2 &&
        entry[0].lowercase() in YAOHUO_SESSION_COOKIE_NAMES &&
        entry[1].trim().let { it.isNotEmpty() && it != "-2" }
    }

internal data class ManagedLoginCookieClearPlan(
  val namesByUrl: Map<String, List<String>>,
  val expirations: List<Pair<String, String>>
) {
  val urls get() = namesByUrl.keys
}

internal fun managedLoginCookieClearPlan(source: String): ManagedLoginCookieClearPlan {
  val specification = when (source) {
    "nodeseek" -> Triple(
      listOf("https://www.nodeseek.com/", "https://nodeseek.com/"),
      listOf("nodeseek.com"),
      listOf("session", "connect.sid", "sid")
    )
    "linuxdo" -> Triple(
      listOf("https://linux.do/", "https://www.linux.do/", "https://connect.linux.do/"),
      listOf("linux.do", "connect.linux.do"),
      listOf("_t", "_forum_session", "auth.session-token")
    )
    "yaohuo" -> Triple(
      listOf("https://www.yaohuo.me/", "https://yaohuo.me/"),
      listOf("yaohuo.me", "www.yaohuo.me"),
      YAOHUO_SESSION_COOKIE_NAMES + listOf("ASP.NET_SessionId", "GUID")
    )
    else -> throw IllegalArgumentException("不支持的 Cookie 来源")
  }
  val (urls, domains, names) = specification
  val namesByUrl = urls.associateWith { names }.toMutableMap()
  if (source == "linuxdo") namesByUrl["https://credit.linux.do/"] = listOf("linux_do_credit_session_id")
  val expirations = buildList {
    for ((url, loginNames) in namesByUrl) {
      val host = URI(url).host
      val matchingDomains = if (host == "credit.linux.do") listOf(host, "linux.do")
        else domains.filter { domain -> host == domain || host.endsWith(".$domain") }
      for (name in loginNames) {
        val expired = "$name=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=0"
        add(url to expired)
        matchingDomains.forEach { domain -> add(url to "$expired; Domain=$domain") }
      }
    }
  }
  return ManagedLoginCookieClearPlan(namesByUrl, expirations)
}

internal object ManagedForumCookies {
  private val cookieHandler = ReadOnlyWebViewCookieHandler()
  val jar = ReadOnlyCookieJarContainer(JavaNetCookieJar(cookieHandler))

  fun readHeader(url: String): String? =
    cookieHandler.readCookieHeader(url)

  fun supports(url: String): Boolean = try {
    managedCookieSource(URI(url)) != null
  } catch (_: Exception) {
    false
  }

  fun clearLoginCookies(source: String, diagnostics: Map<String, Any> = emptyMap()): Boolean {
    if (source == "linuxdo") LinuxDoCookieResponses.store.setBarrier(true, "explicit-clear", diagnostics)
    val plan = managedLoginCookieClearPlan(source)
    val cookieManager = CookieManager.getInstance()
    val completion = CountDownLatch(plan.expirations.size)
    val callbackFailure = AtomicReference<Throwable?>(null)
    val posted = mainLooperHandler.post {
      for ((url, value) in plan.expirations) {
        try {
          cookieManager.setCookie(url, value) { _ ->
            completion.countDown()
          }
        } catch (error: Throwable) {
          callbackFailure.compareAndSet(null, error)
          completion.countDown()
        }
      }
    }
    if (!posted || !completion.await(5, TimeUnit.SECONDS)) {
      throw IllegalStateException("等待 Cookie 删除完成超时")
    }
    callbackFailure.get()?.let { error ->
      throw IllegalStateException("Cookie 删除回调失败", error)
    }
    cookieManager.flush()
    return plan.namesByUrl.all { (url, loginNames) ->
      val currentHeader = cookieManager.getCookie(url)
      if (source == "yaohuo") {
        return@all !hasActiveYaohuoLoginCookie(currentHeader)
      }
      val currentNames = currentHeader.orEmpty()
        .split(";")
        .mapNotNull { part ->
          val separator = part.indexOf("=")
          if (separator <= 0) null else part.substring(0, separator).trim()
        }
        .toSet()
      loginNames.none { currentNames.contains(it) }
    }
  }
}
