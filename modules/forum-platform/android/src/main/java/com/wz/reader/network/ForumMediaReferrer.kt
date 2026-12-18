package com.wz.reader

import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.Interceptor
import okhttp3.Response

internal const val FORUM_MEDIA_REFERRER_POLICY_HEADER = "X-WZ-Forum-Media-Referrer-Policy"

// One OkHttp call owns one ceiling. A redirect back to the document's origin must
// never restore a path or query that a previous hop discarded.
internal class ForumMediaReferrer(value: String, private val policy: String?) {
  private var permitted = value.toHttpUrlOrNull()?.newBuilder()
    ?.username("")?.password("")?.fragment(null)?.build()

  fun forTarget(target: HttpUrl): String? {
    val source = permitted ?: return null
    val sameOrigin = source.scheme == target.scheme && source.host == target.host && source.port == target.port
    val downgrade = source.isHttps && !target.isHttps
    permitted = when (policy) {
      "no-referrer" -> null
      "same-origin" -> source.takeIf { sameOrigin }
      "origin" -> source.resolve("/")
      "strict-origin" -> if (downgrade) null else source.resolve("/")
      "origin-when-cross-origin" -> if (sameOrigin) source else source.resolve("/")
      "no-referrer-when-downgrade" -> source.takeUnless { downgrade }
      "unsafe-url" -> source
      // strict-origin-when-cross-origin is also the default for missing or invalid policies.
      else -> if (sameOrigin) source else if (downgrade) null else source.resolve("/")
    }
    return permitted?.toString()
  }
}

// Media3 also reuses manifest headers on independent requests for keys and segments.
internal object ForumMediaReferrerInterceptor : Interceptor {
  override fun intercept(chain: Interceptor.Chain): Response {
    val request = chain.request()
    val policy = request.tag(ForumMediaReferrer::class.java) ?: return chain.proceed(request)
    val next = request.newBuilder().removeHeader("Referer")
    policy.forTarget(request.url)?.let { next.header("Referer", it) }
    return chain.proceed(next.build())
  }
}
