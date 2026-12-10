package com.wz.reader

import android.webkit.CookieManager
import okhttp3.CacheControl
import okhttp3.HttpUrl
import okhttp3.Interceptor
import okhttp3.Request
import okhttp3.Response

internal const val FORUM_READ_SOURCE_HEADER = "X-WZ-Forum-Read-Source"
internal const val FORUM_READ_CANCEL_CLASS_HEADER = "X-WZ-Forum-Read-Cancel-Class"
internal const val FORUM_READ_COOKIE_POLICY_HEADER = "X-WZ-Forum-Read-Cookie-Policy"

internal data class ForumReadRequestTag(
  val source: String,
  val cancelClass: String
)

internal class ForumReadClearancePolicy(source: String?, origin: HttpUrl) {
  private sealed class Access(val source: String?, val origin: HttpUrl) {
    class Bound(source: String?, origin: HttpUrl) : Access(source, origin)
    class Downgraded(source: String?, origin: HttpUrl) : Access(source, origin)
  }
  private var access: Access = Access.Bound(source, origin)
  val allowsCookies: Boolean get() = access is Access.Bound

  fun observe(request: Request, sourceForUrl: (HttpUrl) -> String?) {
    val current = access
    val url = request.url
    if (current.source == null || sourceForUrl(url) != current.source ||
      url.scheme != current.origin.scheme || url.host != current.origin.host || url.port != current.origin.port ||
      (request.method != "GET" && request.method != "HEAD")) {
      access = Access.Downgraded(current.source, current.origin)
    }
  }
}

private class YaohuoHistoryRedirect(var location: String? = null)

private fun isYaohuoHistoryRead(request: Request): Boolean =
  request.header("Accept") == "application/json" && when (request.url.toString()) {
    "https://www.yaohuo.me/bbs/messagelist_del.aspx?action=csrftoken" -> request.method == "GET"
    "https://www.yaohuo.me/bbs/messagelist_view.aspx" -> request.method == "POST"
    else -> false
  }

// RN's XHR transport ignores fetch.redirect. Hide Location during OkHttp's follow-up
// decision, then return the original header to the history adapter.
internal object HoldYaohuoHistoryRedirect : Interceptor {
  override fun intercept(chain: Interceptor.Chain): Response {
    val request = chain.request()
    val response = chain.proceed(request)
    val redirect = request.tag(YaohuoHistoryRedirect::class.java) ?: return response
    if (!response.isRedirect) return response
    redirect.location = response.header("Location") ?: return response
    return response.newBuilder().removeHeader("Location").build()
  }
}

internal class ForumReadRequestInterceptor : Interceptor {
  override fun intercept(chain: Interceptor.Chain): okhttp3.Response {
    val request = chain.request()
    val source = request.header(FORUM_READ_SOURCE_HEADER)
    val cancelClass = request.header(FORUM_READ_CANCEL_CLASS_HEADER)
    val cookiePolicy = request.header(FORUM_READ_COOKIE_POLICY_HEADER)
    val historyRedirect = if (isYaohuoHistoryRead(request)) YaohuoHistoryRedirect() else null
    if (source == null && cancelClass == null && cookiePolicy == null && historyRedirect == null) return chain.proceed(request)
    val sanitized = request.newBuilder()
      .removeHeader(FORUM_READ_SOURCE_HEADER)
      .removeHeader(FORUM_READ_CANCEL_CLASS_HEADER)
      .removeHeader(FORUM_READ_COOKIE_POLICY_HEADER)
      .apply {
        if (historyRedirect != null) tag(YaohuoHistoryRedirect::class.java, historyRedirect)
        if (cookiePolicy != null) {
          removeHeader("Cookie")
          tag(ForumReadClearancePolicy::class.java, ForumReadClearancePolicy(
            source.takeIf { cookiePolicy == "clearance-only" && (it == "linuxdo" || it == "nodeseek") },
            request.url
          ))
          cacheControl(CacheControl.Builder().noStore().build())
        }
        if (
          source != null &&
          (cancelClass == "content" || cancelClass == "health" || cancelClass == "retained")
        ) {
          tag(ForumReadRequestTag::class.java, ForumReadRequestTag(source, cancelClass))
        }
      }
      .build()
    val response = chain.proceed(sanitized)
    return historyRedirect?.location?.let { response.newBuilder().header("Location", it).build() } ?: response
  }
}

// Runs after OkHttp's cookie jar on every redirect, including RN credentials: omit.
internal class ForumReadClearanceInterceptor(
  private val sourceForUrl: (HttpUrl) -> String? = ::managedCookieSource,
  private val cookieReader: (String) -> String? = { CookieManager.getInstance().getCookie(it) },
  private val responses: ManagedCookieResponses = LinuxDoCookieResponses.store
) : Interceptor {
  override fun intercept(chain: Interceptor.Chain): Response {
    val request = chain.request()
    val policy = request.tag(ForumReadClearancePolicy::class.java) ?: return chain.proceed(request)
    val url = request.url
    policy.observe(request, sourceForUrl)
    val sanitized = request.newBuilder().removeHeader("Cookie")
    if (policy.allowsCookies) {
      val clearance = cfClearanceValues(cookieReader(url.toString())).filter { it.isNotBlank() }
      if (clearance.isNotEmpty()) {
        sanitized.header("Cookie", clearance.joinToString("; ") { "cf_clearance=$it" })
      }
    }
    // Clearance-only reads never own authenticated response-cookie writes or fallback.
    responses.observed(url.toString(), null, null)
    return chain.proceed(sanitized.build())
  }
}

private fun forumMediaRequestSource(request: Request): String? =
  request.header(FORUM_MEDIA_SOURCE_HEADER) ?: request.tag(ForumMediaRequestTag::class.java)?.source

internal fun isForumReadChannelRequest(source: String, request: Request): Boolean {
  val readTag = request.tag(ForumReadRequestTag::class.java)
  val readSource = request.header(FORUM_READ_SOURCE_HEADER) ?: readTag?.source
  val readCancelClass = request.header(FORUM_READ_CANCEL_CLASS_HEADER) ?: readTag?.cancelClass
  val explicitlyOwned =
    (readSource == source && readCancelClass == "content") ||
      (readSource == null && forumMediaRequestSource(request) == source)
  return (request.method == "GET" || request.method == "HEAD") &&
    explicitlyOwned && request.tag(ImageRequestPurpose::class.java) != ImageRequestPurpose.IMAGE_SAVE
}

internal fun isRetainedVideoReadRequest(request: okhttp3.Request): Boolean =
  (request.header(FORUM_MEDIA_KIND_HEADER)
    ?: request.tag(ForumMediaRequestTag::class.java)?.kind) == "video"
