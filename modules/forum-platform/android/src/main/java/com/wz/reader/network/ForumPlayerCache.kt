package com.wz.reader

import okhttp3.Response

// A sign-in page returned with HTTP 200 must not replace a file or a segment.
internal fun Response.forPlayerCache(): Response {
  val mime = header("Content-Type")?.substringBefore(';')?.trim()
  if (!mime.equals("text/html", ignoreCase = true)) return this
  return newBuilder().header("Cache-Control", NO_STORE_CACHE_CONTROL.toString()).build()
}
