package com.wz.reader

import java.net.ProtocolException
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import okhttp3.Interceptor
import okhttp3.MediaType
import okhttp3.RequestBody
import okhttp3.Response
import okio.BufferedSink

internal const val UPLOAD_SINGLE_SHOT_HEADER = "X-WZ-Upload-Single-Shot"

private class SingleShotUploadState {
  val networkAttempts = AtomicInteger(0)
  @Volatile var heldLocations: List<String> = emptyList()
  // null leaves headers untouched. An empty list restores a 408 with no Retry-After.
  @Volatile var heldRetryAfter: List<String>? = null
}

internal class OneShotRequestBody(
  private val delegate: RequestBody
) : RequestBody() {
  private val written = AtomicBoolean(false)

  override fun contentType(): MediaType? = delegate.contentType()

  override fun contentLength(): Long = delegate.contentLength()

  override fun isDuplex(): Boolean = delegate.isDuplex()

  override fun isOneShot(): Boolean = true

  override fun writeTo(sink: BufferedSink) {
    if (!written.compareAndSet(false, true)) {
      throw ProtocolException("Single-shot upload body cannot be written more than once")
    }
    delegate.writeTo(sink)
  }
}

internal class SingleShotUploadInterceptor(private val alwaysOn: Boolean = false) : Interceptor {
  override fun intercept(chain: Interceptor.Chain): Response {
    val request = chain.request()
    val headerValues = request.headers(UPLOAD_SINGLE_SHOT_HEADER)
    if (!alwaysOn && headerValues.isEmpty()) return chain.proceed(request)
    val sanitizedBuilder = request.newBuilder().removeHeader(UPLOAD_SINGLE_SHOT_HEADER)
    val marker = headerValues.singleOrNull()
    val readMs = marker?.takeIf { it.startsWith("1;read-ms=") }
      ?.substringAfter('=')?.toIntOrNull()?.takeIf { it > 0 }
    if (!alwaysOn && marker != "1" && readMs == null) {
      return chain.proceed(sanitizedBuilder.tag(SingleShotUploadState::class.java, null).build())
    }
    val state = SingleShotUploadState()
    sanitizedBuilder.tag(SingleShotUploadState::class.java, state)
    request.body?.let { body ->
      sanitizedBuilder.method(
        request.method,
        if (body is OneShotRequestBody || (alwaysOn && body.isOneShot())) body else OneShotRequestBody(body)
      )
    }
    // React Native leaves the read timeout unset. Keep any shorter caller limit.
    val next = if (readMs != null && chain.readTimeoutMillis() == 0)
      chain.withReadTimeout(readMs, TimeUnit.MILLISECONDS) else chain
    val response = next.proceed(sanitizedBuilder.build())
    return restoreHeldHeaders(response, state)
  }

  private fun restoreHeldHeaders(response: Response, state: SingleShotUploadState): Response {
    val heldLocations = state.heldLocations
    val heldRetryAfter = state.heldRetryAfter
    if (heldLocations.isEmpty() && heldRetryAfter == null) return response
    val builder = response.newBuilder()
    if (heldLocations.isNotEmpty()) {
      builder.removeHeader("Location")
      heldLocations.forEach { value -> builder.addHeader("Location", value) }
    }
    if (heldRetryAfter != null) {
      builder.removeHeader("Retry-After")
      heldRetryAfter.forEach { value -> builder.addHeader("Retry-After", value) }
    }
    return builder.build()
  }
}

internal class SingleShotUploadNetworkGuard : Interceptor {
  override fun intercept(chain: Interceptor.Chain): Response {
    val request = chain.request()
    val state = request.tag(SingleShotUploadState::class.java) ?: return chain.proceed(request)
    if (state.networkAttempts.incrementAndGet() > 1) {
      throw ProtocolException("Single-shot upload cannot be retried")
    }
    val response = chain.proceed(request)
    if (response.isRedirect) {
      val locations = response.headers("Location")
      if (locations.isNotEmpty()) {
        state.heldLocations = locations
        return response.newBuilder().removeHeader("Location").build()
      }
      return response
    }
    if (response.code == 503) {
      val retryAfters = response.headers("Retry-After")
      if (retryAfters.isNotEmpty()) {
        state.heldRetryAfter = retryAfters
        return response.newBuilder().removeHeader("Retry-After").build()
      }
      return response
    }
    if (response.code == 408) {
      state.heldRetryAfter = response.headers("Retry-After")
      return response.newBuilder().header("Retry-After", "1").build()
    }
    return response
  }
}
