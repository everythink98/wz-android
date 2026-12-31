package com.wz.reader

import android.net.Uri
import android.os.Handler
import android.os.HandlerThread
import androidx.media3.common.C
import androidx.media3.common.ParserException
import androidx.media3.common.Timeline
import androidx.media3.datasource.DataSourceInputStream
import androidx.media3.datasource.DataSpec
import androidx.media3.exoplayer.LoadingInfo
import androidx.media3.exoplayer.analytics.PlayerId
import androidx.media3.exoplayer.hls.HlsDataSourceFactory
import androidx.media3.exoplayer.hls.HlsManifest
import androidx.media3.exoplayer.hls.playlist.HlsMediaPlaylist
import androidx.media3.exoplayer.hls.playlist.HlsMultivariantPlaylist
import androidx.media3.exoplayer.hls.playlist.HlsPlaylistParser
import androidx.media3.exoplayer.source.MediaPeriod
import androidx.media3.exoplayer.source.MediaSource
import androidx.media3.exoplayer.trackselection.FixedTrackSelection
import androidx.media3.exoplayer.upstream.DefaultAllocator
import androidx.media3.exoplayer.upstream.ParsingLoadable
import expo.modules.video.VideoCache
import expo.modules.video.enums.ContentType
import expo.modules.video.managers.VideoManager
import expo.modules.video.mediaSourceProvider
import expo.modules.video.records.VideoSource
import java.io.IOException
import java.net.ProxySelector
import java.security.Security
import javax.net.ssl.TrustManagerFactory
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import okhttp3.Interceptor
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.asResponseBody
import okhttp3.ResponseBody.Companion.toResponseBody
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okio.Buffer
import okio.ByteString.Companion.decodeHex
import okio.ForwardingSource
import okio.buffer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.annotation.ConscryptMode

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], manifest = Config.NONE)
// OkHttp selects a JVM provider once per process. Its Conscrypt adapter assumes
// the default trust manager never changes, unlike the app's WebView startup.
@ConscryptMode(ConscryptMode.Mode.OFF)
@androidx.annotation.OptIn(androidx.media3.common.util.UnstableApi::class)
class ForumPlayerCacheTest {
  private val context = RuntimeEnvironment.getApplication()
  private val requests = mutableMapOf<String, Int>()
  private val firstError = mutableMapOf<String, String>()
  private val origin = "https://media.example.invalid/"
  private val videoAccept = "video/webm,video/mp4,video/*,*/*;q=0.8"
  private val audioAccept = "audio/mpeg,audio/*,*/*;q=0.8"
  private val hlsAccept = "application/vnd.apple.mpegurl,audio/mpegurl,application/x-mpegurl,$videoAccept"

  // Replace only the network hop. The player still uses Expo's real OkHttpDataSource and disk cache.
  private val server = Interceptor { chain ->
    val request = chain.request()
    val path = request.url.encodedPath
    val count = requests.getOrDefault(path, 0) + 1
    requests[path] = count
    val response = Response.Builder().request(request).protocol(Protocol.HTTP_1_1).code(200).message("OK")
    firstError.remove(path)?.let { mime ->
      val body = "<html>Sign in</html>"
      return@Interceptor response.header("Content-Type", mime).header("Content-Length", body.length.toString())
        .body(body.toResponseBody()).build()
    }
    if (path == "/stream") {
      // A transport stream can deliver its sync byte before the rest of the packet is available.
      val stream = object : ForwardingSource(Buffer().writeByte(0x47)) {
        override fun read(sink: Buffer, byteCount: Long): Long =
          super.read(sink, byteCount).also { check(it != -1L) { "Playback waited for the next packet" } }
      }
      return@Interceptor response.body(stream.buffer().asResponseBody()).build()
    }
    if (path == "/misdeclared.mp4") {
      // linux.do 3404994: the only <source> declares HLS, but the response starts with an MP4 file type box.
      val body = Buffer().writeInt(32).writeUtf8("ftypisom").writeInt(512).writeUtf8("isomiso2avc1mp41")
      return@Interceptor response.header("Content-Type", "video/mp4").header("Content-Length", body.size.toString())
        .body(body.readByteArray().toResponseBody()).build()
    }
    if (path == "/silent.aac") {
      // One second of AAC-LC silence in ADTS frames, stereo at 44.1 kHz.
      val frame = "fff1508001bffc211004608c1c".decodeHex()
      val body = Buffer().apply { repeat(43) { write(frame) } }
      return@Interceptor response.header("Content-Type", "audio/aac").header("Content-Length", body.size.toString())
        .body(body.readByteArray().toResponseBody()).build()
    }
    val text = when (path) {
      "/radio" -> "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=64000,CODECS=\"mp4a.40.2\"\nstation\n"
      "/station" -> "#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\nsilent.aac\n#EXT-X-ENDLIST\n"
      "/nested" -> "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=120000\nmisdeclared.mp4\n"
      "/master", "/master.m3u8" -> "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=120000\nvariant\n"
      "/alternate" -> "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=240000\nchild\n"
      "/live.mpd" -> """
        <MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="dynamic" minimumUpdatePeriod="PT30S"
             availabilityStartTime="2026-01-01T00:00:00Z" minBufferTime="PT1S">
          <Period start="PT0S">
            <AdaptationSet mimeType="text/vtt">
              <Representation id="captions" bandwidth="1000">
                <SegmentTemplate timescale="1" media="part-${'$'}Number${'$'}.vtt">
                  <SegmentTimeline><S t="0" d="10" r="${count - 1}"/></SegmentTimeline>
                </SegmentTemplate>
              </Representation>
            </AdaptationSet>
          </Period>
          <UTCTiming schemeIdUri="urn:mpeg:dash:utc:direct:2014" value="2026-01-01T00:00:30Z"/>
        </MPD>
      """.trimIndent()
      "/part-1.vtt" -> "WEBVTT\n\n00:00:00.000 --> 00:00:10.000\nTest captions\n\n"
      "/part", "/song.mp3", "/clip.mp4", "/private" -> "stable-$path"
      else -> {
        val prefix = if (path == "/variant") "\r\n  " else ""
        val parts = if (path == "/variant") listOf("part", "private") else List(count) { "part" }
        "${prefix}#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXT-X-MEDIA-SEQUENCE:$count\n" +
          parts.joinToString("") { "#EXTINF:10,\n$it\n" }
      }
    }
    response
      .header("Content-Type", when (path) {
        "/master" -> "application/vnd.apple.mpegurl"
        "/playlist.mp4" -> "video/mp4"
        else -> "application/octet-stream"
      })
      .header("Cache-Control", if (path == "/private") "no-store" else "public, max-age=3600")
      .header("Content-Length", text.length.toString())
      .body(text.toResponseBody()).build()
  }
  private val legacy = OkHttpClient.Builder().addInterceptor(server).build()
  private val current = OkHttpClient.Builder().addInterceptor(ForumMediaRequestInterceptor()).addInterceptor(server).build()
  private val sources = ForumVideoSources { generation ->
    when (generation) {
      8L -> legacy
      9L -> current
      else -> null
    }
  }

  @Before
  fun setup() {
    context.applicationInfo.nonLocalizedLabel = "Reader"
    VideoManager.cache = VideoCache(context)
    mediaSourceProvider = sources::createMediaSource
  }

  @After
  fun release() {
    mediaSourceProvider = null
    VideoManager.cache.release()
    legacy.dispatcher.executorService.shutdown()
    current.dispatcher.executorService.shutdown()
  }

  private fun source(path: String, type: ContentType, accept: String, generation: Int = 9) = VideoSource(
    uri = Uri.parse(origin + path),
    contentType = type,
    useCaching = true,
    headers = mapOf(
      "Accept" to accept,
      "User-Agent" to "reader",
      FORUM_MEDIA_IDENTITY_HEADER to if (generation == 8) "public:0" else "player-v2:public:0",
      FORUM_MEDIA_KIND_HEADER to "video",
      FORUM_MEDIA_SOURCE_HEADER to "anonymous",
      FORUM_MEDIA_GENERATION_HEADER to generation.toString()
    )
  )

  private fun file(source: VideoSource) = DataSourceInputStream(
    requireNotNull(sources.dataSources(context, source)).createDataSource(),
    DataSpec(requireNotNull(source.uri))
  )

  private fun hls(source: VideoSource, type: Int) =
    (sources.dataSources(context, source) as HlsDataSourceFactory).createDataSource(type)

  private fun segment(source: VideoSource, uri: Uri) =
    DataSourceInputStream(hls(source, C.DATA_TYPE_MEDIA), DataSpec(uri))

  private fun playlist(source: VideoSource, uri: Uri = requireNotNull(source.uri)) =
    ParsingLoadable.load(
      hls(source, C.DATA_TYPE_MANIFEST), HlsPlaylistParser(), uri, C.DATA_TYPE_MANIFEST
    )

  // Let Media3 choose and prepare the source exactly as it does for the player.
  private fun firstWindow(item: VideoSource, loadSegment: Boolean = false): Timeline.Window {
    val source = requireNotNull(item.toMediaSource(context))
    val window = CompletableFuture<Timeline.Window>()
    val thread = HandlerThread("Playback manifest").apply { start() }
    val handler = Handler(thread.looper)
    var period: MediaPeriod? = null
    val caller = MediaSource.MediaSourceCaller { _, timeline ->
      val current = timeline.getWindow(0, Timeline.Window())
      if (!loadSegment) {
        window.complete(current)
      } else if (period == null) {
        val id = MediaSource.MediaPeriodId(timeline.getUidOfPeriod(0))
        val first = source.createPeriod(id, DefaultAllocator(true, C.DEFAULT_BUFFER_SEGMENT_SIZE), 0L)
        period = first
        first.prepare(object : MediaPeriod.Callback {
          override fun onPrepared(mediaPeriod: MediaPeriod) {
            val track = FixedTrackSelection(mediaPeriod.trackGroups[0], 0)
            mediaPeriod.selectTracks(arrayOf(track), BooleanArray(1), arrayOfNulls(1), BooleanArray(1), 0L)
            mediaPeriod.continueLoading(LoadingInfo.Builder().setPlaybackPositionUs(0L).build())
          }

          override fun onContinueLoadingRequested(source: MediaPeriod) {
            // HLS can request loading before track selection. Both fixtures buffer from zero.
            if (source.bufferedPositionUs > 0L) window.complete(current)
          }
        }, 0L)
      }
    }
    try {
      handler.post { source.prepareSource(caller, null, PlayerId.UNSET) }
      // Like ExoPlayer, check for a failed manifest while waiting for the first timeline.
      val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10)
      while (true) {
        try {
          return window.get(50, TimeUnit.MILLISECONDS)
        } catch (timeout: TimeoutException) {
          if (System.nanoTime() >= deadline) throw timeout
          handler.post {
            if (!window.isDone) {
              try {
                source.maybeThrowSourceInfoRefreshError()
              } catch (error: java.io.IOException) {
                window.completeExceptionally(error)
              }
            }
          }
        }
      }
    } finally {
      handler.post {
        period?.let(source::releasePeriod)
        source.releaseSource(caller)
      }
      thread.quitSafely()
      thread.join(5000)
    }
  }

  private fun firstLiveSequence(item: VideoSource) =
    (firstWindow(item).manifest as HlsManifest).mediaPlaylist.mediaSequence

  @Test
  fun declaredHlsWithMp4BytesOpensAsAProgressiveVideo() {
    val item = source("misdeclared.mp4", ContentType.HLS, hlsAccept)
    val media = firstWindow(item).mediaItem.localConfiguration!!
    assertEquals(item.uri, media.uri)
    assertEquals("video/mp4", media.mimeType)
    assertEquals(1, requests["/misdeclared.mp4"])
  }

  @Test
  fun playlistBodyWinsOverMp4NameAndResponseTypeWithoutAnExtraRequest() {
    val item = source("playlist.mp4", ContentType.HLS, hlsAccept)
    assertEquals(1L, firstLiveSequence(item))
    assertEquals(2L, firstLiveSequence(item))
    assertEquals(2, requests["/playlist.mp4"])
  }

  @Test
  fun declaredHlsPreparesTheSelectedTrackAndCachesOnlyTheSegment() {
    val item = source("radio", ContentType.HLS, hlsAccept)
    repeat(2) {
      val playlist = (firstWindow(item, loadSegment = true).manifest as HlsManifest).mediaPlaylist
      assertEquals("silent.aac", playlist.segments.single().url)
    }
    assertEquals(mapOf("/radio" to 2, "/station" to 2, "/silent.aac" to 1), requests)
  }

  @Test
  fun invalidRootAndMp4InAChildPlaylistRemainManifestErrors() {
    firstError["/login.mp4"] = "video/mp4"
    for (path in listOf("login.mp4", "nested")) {
      val error = assertThrows(ExecutionException::class.java) {
        firstWindow(source(path, ContentType.HLS, hlsAccept))
      }
      assertTrue(error.cause is ParserException)
    }
    assertEquals(mapOf("/login.mp4" to 1, "/nested" to 1, "/misdeclared.mp4" to 1), requests)
  }

  @Test
  fun dynamicDashManifestRefreshesWhileItsFirstSegmentStaysCached() {
    val item = source("live.mpd?stream=1", ContentType.AUTO, videoAccept)
    val first = firstWindow(item, loadSegment = true)
    val second = firstWindow(item, loadSegment = true)
    assertTrue(first.isDynamic)
    assertEquals(1, requests["/part-1.vtt"])
    assertEquals(10_000L, first.durationMs)
    assertEquals(20_000L, second.durationMs)
    assertEquals(2, requests["/live.mpd"])
  }

  @Test
  fun liveChildBypassesBytesCachedForTheSameUriAsAFileOrSegment() {
    val ordinary = source("variant", ContentType.AUTO, videoAccept)
    val master = source("master.m3u8", ContentType.AUTO, videoAccept)
    val child = requireNotNull(ordinary.uri)
    val cached = file(ordinary).use { it.reader().readText() }
    assertTrue(cached.contains("#EXT-X-MEDIA-SEQUENCE:1"))
    assertEquals(cached, segment(master, child).use { it.reader().readText() })
    assertEquals(1, requests["/variant"])
    assertEquals(2L, firstLiveSequence(master))
    assertEquals(3L, firstLiveSequence(master))
    assertEquals(3, requests["/variant"])
  }

  @Test
  fun hlsKeyBypassesTheMediaCacheWithoutEvictingTheSegment() {
    val master = source("master", ContentType.HLS, hlsAccept)
    val part = Uri.parse(origin + "part")
    repeat(2) {
      assertEquals("stable-/part", segment(master, part).use { it.reader().readText() })
      DataSourceInputStream(hls(master, C.DATA_TYPE_DRM), DataSpec(part)).use { it.readBytes() }
    }
    assertEquals(3, requests["/part"])
  }

  @Test
  fun expoSourcesOutsideTheForumKeepTheirDefaultPlaylistCache() {
    MockWebServer().use { http ->
      for (sequence in 1..2) {
        http.enqueue(MockResponse().setHeader("Cache-Control", "public, max-age=3600").setBody(
          "#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXT-X-MEDIA-SEQUENCE:$sequence\n#EXTINF:10,\npart\n#EXT-X-ENDLIST\n"
        ))
      }
      val item = VideoSource(uri = Uri.parse(http.url("/public.m3u8").toString()), useCaching = true)
      repeat(2) { assertEquals(1L, firstLiveSequence(item)) }
      assertEquals(1, http.requestCount)
    }
  }

  @Test
  fun playlistRetriesRecoverFromUncacheableErrorsEvenWhenTheServerReturns200() {
    fun retry(item: VideoSource, uri: Uri = requireNotNull(item.uri), mime: String = "text/html; charset=utf-8") {
      val path = requireNotNull(uri.encodedPath)
      firstError[path] = mime
      assertThrows(ParserException::class.java) { playlist(item, uri) }
      for (sequence in 2L..3L) assertEquals(path, sequence, (playlist(item, uri) as HlsMediaPlaylist).mediaSequence)
      assertEquals(path, 3, requests[path])
    }
    retry(source("live.m3u8", ContentType.AUTO, videoAccept))
    retry(source("declared", ContentType.HLS, hlsAccept), mime = "application/octet-stream")
    for (masterPath in listOf("master", "alternate")) {
      val item = source(masterPath, ContentType.HLS, hlsAccept)
      val master = playlist(item) as HlsMultivariantPlaylist
      retry(item, master.variants.single().url, if (masterPath == "master") "text/html" else "application/octet-stream")
    }
  }

  @Test
  fun staleLoginPagesFromOlderCachePoliciesCannotBlockPlayback() {
    for (type in listOf(ContentType.AUTO, ContentType.HLS)) {
      val path = if (type == ContentType.AUTO) "old.m3u8" else "old"
      val accept = if (type == ContentType.AUTO) videoAccept else hlsAccept
      // Seed a stale login body using a cacheable MIME type. Explicit HTML is rejected at the sink.
      firstError["/$path"] = "application/octet-stream"
      val old = source(path, type, accept, generation = 8)
      repeat(2) { assertEquals("<html>Sign in</html>", file(old).use { it.reader().readText() }) }
      assertEquals(1, requests["/$path"])
      val current = source(path, type, accept)
      assertEquals(2L, (playlist(current) as HlsMediaPlaylist).mediaSequence)
    }
  }

  @Test
  fun htmlAtASegmentUriDoesNotReplaceItsMediaBytes() {
    val item = source("master", ContentType.HLS, hlsAccept)
    val part = Uri.parse(origin + "part")
    firstError["/part"] = "Text/HTML; charset=UTF-8"
    assertEquals("<html>Sign in</html>", segment(item, part).use { it.reader().readText() })
    repeat(2) { assertEquals("stable-/part", segment(item, part).use { it.reader().readText() }) }
    assertEquals(2, requests["/part"])
  }

  @Test
  fun automaticAndDeclaredHlsIgnoreLegacyBytesAndRefreshTheSameUri() {
    fun verify(path: String, oldType: ContentType, accept: String = videoAccept, declared: Boolean = false) {
      val old = source(path, oldType, accept, generation = 8)
      val item = if (declared) source(path, ContentType.HLS, hlsAccept) else source(path, ContentType.AUTO, accept)
      repeat(2) { assertTrue(path, file(old).use { it.reader().readText() }.contains("#EXT-X-MEDIA-SEQUENCE:1")) }
      for (expected in 2..3) {
        val fresh = (firstWindow(item).manifest as HlsManifest).mediaPlaylist
        assertEquals(path, expected.toLong(), fresh.mediaSequence)
        assertEquals(path, expected, fresh.segments.size)
      }
    }
    verify("channel.m3u8?radio=1", ContentType.PROGRESSIVE, audioAccept)
    verify("channel%2Em3u8?escaped=true", ContentType.PROGRESSIVE)
    verify("channel.ism/manifest(format=m3u8-aapl)", ContentType.PROGRESSIVE)
    verify("live.M3U8?video=1", ContentType.HLS)
    verify("live?declared=true", ContentType.HLS, declared = true)
  }

  @Test
  fun masterAndNestedPlaylistsRefreshWhileTheSameSegmentHitsDisk() {
    val item = source("master", ContentType.HLS, hlsAccept)
    repeat(2) { index ->
      val master = playlist(item) as HlsMultivariantPlaylist
      val child = playlist(item, master.variants.single().url) as HlsMediaPlaylist
      assertEquals(index + 1L, child.mediaSequence)
      for (chunk in child.segments) {
        val part = Uri.parse(origin + chunk.url)
        assertEquals("stable-/${chunk.url}", segment(item, part).use { it.reader().readText() })
      }
    }
    assertEquals(mapOf("/master" to 2, "/variant" to 2, "/part" to 1, "/private" to 2), requests)
  }

  @Test
  fun transportStreamCanStartAsSoonAsItsFirstByteArrives() {
    val item = source("master", ContentType.HLS, hlsAccept)
    segment(item, Uri.parse(origin + "stream")).use { assertEquals(0x47, it.read()) }
  }

  @Test
  fun installedVideoProviderFollowsRotationWithoutMovingAnOldPlayerToTheNewClient() {
    val selector = ProxySelector.getDefault()
    val algorithm = TrustManagerFactory.getDefaultAlgorithm()
    try {
      mediaSourceProvider = null
      NetworkProxyRuntime.install(context)
      MockWebServer().use { loopback ->
        fun playlist(sequence: Long) = MockResponse().setBody(
          "#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXT-X-MEDIA-SEQUENCE:$sequence\n#EXTINF:10,\npart.ts\n"
        )
        fun player() = source("live", ContentType.HLS, hlsAccept).apply {
          uri = Uri.parse(loopback.url("/live.m3u8").toString())
          headers = requireNotNull(headers) + (FORUM_MEDIA_GENERATION_HEADER to NetworkProxyRuntime.currentReadNetworkGeneration().toString())
        }
        val generation = NetworkProxyRuntime.currentReadNetworkGeneration()
        val first = player()
        loopback.enqueue(playlist(10))
        assertEquals(10L, firstLiveSequence(first))
        val request = requireNotNull(loopback.takeRequest(1, TimeUnit.SECONDS))
        assertEquals(null, request.getHeader(FORUM_MEDIA_GENERATION_HEADER))
        assertEquals(null, request.getHeader(FORUM_MEDIA_SOURCE_HEADER))
        NetworkProxyRuntime.recoverForumReadChannel("linuxdo")
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10)
        while (NetworkProxyRuntime.mediaClientForGeneration(generation) != null && System.nanoTime() < deadline) Thread.sleep(25)
        assertEquals(null, NetworkProxyRuntime.mediaClientForGeneration(generation))
        loopback.enqueue(playlist(11))
        val error = assertThrows(ExecutionException::class.java) { firstWindow(first) }
        assertTrue(error.cause is IOException)
        assertEquals(1, loopback.requestCount)
        assertEquals(11L, firstLiveSequence(player()))
        assertEquals(2, loopback.requestCount)
      }
    } finally {
      ProxySelector.setDefault(selector)
      Security.setProperty("ssl.TrustManagerFactory.algorithm", algorithm)
      Security.removeProvider("WzWebViewGateway")
    }
  }

  @Test
  fun retiredGenerationCanReplayCachedBytesButCannotBorrowTheCurrentRouteOnAMiss() {
    MockWebServer().use { fallback ->
      fallback.enqueue(MockResponse().setBody("wrong route"))
      fun item(generation: Int) = source("clip.mp4", ContentType.AUTO, videoAccept, generation).apply {
        uri = Uri.parse(fallback.url("/clip.mp4").toString())
      }
      val retired = item(10)
      assertThrows(IOException::class.java) { file(retired).use { it.readBytes() } }
      assertEquals(0, fallback.requestCount)
      assertEquals("stable-/clip.mp4", file(item(9)).use { it.reader().readText() })
      assertEquals("stable-/clip.mp4", file(retired).use { it.reader().readText() })
      assertEquals(mapOf("/clip.mp4" to 1), requests)
      assertEquals(0, fallback.requestCount)
    }
  }

  @Test
  fun anExpiredPlaylistOwnerStopsAfterOneLookup() {
    var lookups = 0
    mediaSourceProvider = ForumVideoSources {
      lookups++
      null
    }::createMediaSource
    val error = assertThrows(ExecutionException::class.java) {
      firstWindow(source("master", ContentType.HLS, hlsAccept))
    }
    assertTrue(error.cause is IOException)
    assertEquals(1, lookups)
    assertTrue(requests.isEmpty())
  }

  @Test
  fun ordinaryMediaIsReusedAndNoStoreIsRespected() {
    for (path in listOf("song.mp3", "clip.mp4", "private")) {
      val item = source(path, ContentType.AUTO, if (path == "song.mp3") audioAccept else videoAccept)
      repeat(2) {
        assertEquals("stable-/$path", file(item).use { it.reader().readText() })
      }
    }
    assertEquals(mapOf("/song.mp3" to 1, "/clip.mp4" to 1, "/private" to 2), requests)
  }
}
