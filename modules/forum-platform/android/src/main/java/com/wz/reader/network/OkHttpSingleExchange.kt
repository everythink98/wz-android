package com.wz.reader

import okhttp3.OkHttpClient

// OkHttp can follow a 503 with Retry-After: 0 even when connection retries are off.
// Reuse the upload guard so the caller sees the original status and headers.
internal object OkHttpSingleExchange {
  fun install(builder: OkHttpClient.Builder): OkHttpClient.Builder = builder.apply {
    retryOnConnectionFailure(false)
    // newBuilder() can already contain the conditional upload pair.
    interceptors().removeAll { it is SingleShotUploadInterceptor }
    networkInterceptors().removeAll { it is SingleShotUploadNetworkGuard }
    addInterceptor(SingleShotUploadInterceptor(alwaysOn = true))
    addNetworkInterceptor(SingleShotUploadNetworkGuard())
  }
}
