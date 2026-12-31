package com.wz.reader

import android.content.Context
import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.util.UnstableApi
import androidx.media3.common.util.Util
import androidx.media3.datasource.DataSink
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DataSpec
import androidx.media3.datasource.DefaultDataSource
import androidx.media3.datasource.HttpDataSource
import androidx.media3.datasource.cache.Cache
import androidx.media3.datasource.cache.CacheDataSink
import androidx.media3.datasource.cache.CacheDataSource
import androidx.media3.exoplayer.dash.DashMediaSource
import androidx.media3.exoplayer.dash.DefaultDashChunkSource
import androidx.media3.exoplayer.hls.HlsDataSourceFactory
import androidx.media3.exoplayer.hls.HlsMediaSource
import androidx.media3.exoplayer.source.MediaSource
import expo.modules.video.buildMediaSourceFactory
import expo.modules.video.buildOkHttpDataSourceFactory
import expo.modules.video.cache.CachePolicy
import expo.modules.video.enums.ContentType
import expo.modules.video.managers.VideoManager
import expo.modules.video.records.VideoSource
import java.io.FileNotFoundException
import java.nio.ByteBuffer
import java.security.MessageDigest
import okhttp3.Call
import okhttp3.OkHttpClient

@OptIn(UnstableApi::class)
class ForumVideoSources(private val clientForGeneration: (Long) -> OkHttpClient?) {
  fun createMediaSource(context: Context, source: VideoSource): MediaSource? {
    val data = dataSources(context, source) ?: return null
    val item = source.toMediaItem(context)
    val factory = buildMediaSourceFactory(
      context, data, fallbackOnTransportError = source.useCaching,
      customFactory = (data as? CachedMedia)?.adaptiveFactory(item)
    )
    return if (source.contentType == ContentType.HLS && factory is HlsMediaSource.Factory) {
      DeclaredHlsMediaSource(item, factory, data)
    } else {
      factory.createMediaSource(item)
    }
  }

  fun dataSources(context: Context, source: VideoSource): DataSource.Factory? {
    val headers = source.headers ?: return null
    val marker = headers.entries.firstOrNull { it.key.equals(FORUM_MEDIA_GENERATION_HEADER, true) } ?: return null
    val generation = marker.value.toLongOrNull()
    val requestHeaders = headers.filterKeys { !it.equals(FORUM_MEDIA_GENERATION_HEADER, true) }
    val upstream = if (source.uri?.scheme?.startsWith("http") == true) {
      // Resolve only on an actual read. A retained player still owns its generation after rotation.
      // Once retired, only cache hits remain valid. Media3 retries ordinary IOExceptions on
      // live playlists, so report a missing source for this permanently unavailable generation.
      val calls = Call.Factory { request ->
        generation?.let(clientForGeneration)?.newCall(request) ?: throw FileNotFoundException("媒体来源的网络代次已失效")
      }
      buildOkHttpDataSourceFactory(context, calls, requestHeaders)
    } else {
      DefaultDataSource.Factory(context)
    }
    if (!source.useCaching) return upstream
    return CachedMedia(upstream, source.contentType, requestHeaders)
  }
}

@OptIn(UnstableApi::class)
private class CachedMedia(
  private val upstream: DataSource.Factory,
  private val type: ContentType,
  headers: Map<String, String>
) : DataSource.Factory, HlsDataSourceFactory {
  private val cache = VideoManager.cache.instance
  private val sinks = CacheDataSink.Factory().setCache(cache)
  private val variant = headers.map { it.key.lowercase() to it.value }.sortedBy { it.first }

  // DASH accepts separate factories. HLS supplies the role for each request, including keys.
  fun adaptiveFactory(item: MediaItem): MediaSource.Factory? {
    val local = item.localConfiguration ?: return null
    return when (Util.inferContentTypeForUriAndMimeType(local.uri, local.mimeType)) {
      C.CONTENT_TYPE_HLS -> HlsMediaSource.Factory(this as HlsDataSourceFactory)
      C.CONTENT_TYPE_DASH -> DashMediaSource.Factory(DefaultDashChunkSource.Factory(this), upstream)
      else -> null
    }
  }

  override fun createDataSource(dataType: Int): DataSource =
    if (dataType == C.DATA_TYPE_MEDIA) createDataSource() else upstream.createDataSource()

  override fun createDataSource(): DataSource {
    val source = upstream.createDataSource()
    return CacheDataSource.Factory()
      .setCache(cache)
      .setFlags(CacheDataSource.FLAG_IGNORE_CACHE_ON_ERROR)
      .setCacheKeyFactory { spec -> cacheKey(spec.uri.toString()) }
      .setUpstreamDataSourceFactory { source }
      .setCacheWriteDataSinkFactory {
        val sink = sinks.createDataSink()
        if (source is HttpDataSource) ResponseCacheSink(cache, source, sink) else sink
      }
      .createDataSource()
  }

  // Keep the existing on-disk representation identity, independent of transport rotation.
  private fun cacheKey(resource: String): String {
    val digest = MessageDigest.getInstance("SHA-256")
    fun field(value: String) {
      val bytes = value.toByteArray(Charsets.UTF_8)
      digest.update(ByteBuffer.allocate(4).putInt(bytes.size).array())
      digest.update(bytes)
    }
    field("wz-media-v1")
    field(resource)
    field(type.value)
    for ((name, value) in variant) {
      field(name)
      field(value)
    }
    return digest.digest().joinToString("") { "%02x".format(it.toInt() and 0xff) }
  }
}

// Media3 opens the upstream first, so even redirected and intercepted responses are final here.
@OptIn(UnstableApi::class)
private class ResponseCacheSink(
  private val cache: Cache,
  private val upstream: HttpDataSource,
  private val sink: DataSink
) : DataSink {
  private var active: DataSink? = null

  override fun open(dataSpec: DataSpec) {
    val response = upstream.responseHeaders
    val mime = response.entries.firstOrNull { it.key.equals("Content-Type", true) }
      ?.value?.lastOrNull()?.substringBefore(';')?.trim()
    val headers = response.mapValues { (_, values) -> values.joinToString(",") }
    if (mime.equals("text/html", true) || !CachePolicy.evaluate(headers, upstream.responseCode).isCacheable) {
      dataSpec.key?.let(cache::removeResource)
      return
    }
    active = sink
    sink.open(dataSpec)
  }

  override fun write(buffer: ByteArray, offset: Int, length: Int) {
    active?.write(buffer, offset, length)
  }

  override fun close() {
    val current = active
    active = null
    current?.close()
  }
}
