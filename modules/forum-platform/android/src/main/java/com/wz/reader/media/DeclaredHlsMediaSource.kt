package com.wz.reader

import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MimeTypes
import androidx.media3.common.ParserException
import androidx.media3.common.Timeline
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.TransferListener
import androidx.media3.exoplayer.hls.HlsMediaSource
import androidx.media3.exoplayer.hls.playlist.DefaultHlsPlaylistParserFactory
import androidx.media3.exoplayer.hls.playlist.HlsPlaylist
import androidx.media3.exoplayer.hls.playlist.HlsPlaylistParserFactory
import androidx.media3.exoplayer.source.CompositeMediaSource
import androidx.media3.exoplayer.source.MediaPeriod
import androidx.media3.exoplayer.source.MediaSource
import androidx.media3.exoplayer.source.ProgressiveMediaSource
import androidx.media3.exoplayer.upstream.Allocator
import androidx.media3.exoplayer.upstream.ParsingLoadable
import androidx.media3.extractor.DefaultExtractorInput
import androidx.media3.extractor.mp4.Sniffer
import okio.ByteString.Companion.encodeUtf8
import okio.buffer
import okio.source

// Only the initial parser can select a different container. Variant playlists, refreshes,
// keys and segments stay with the HLS implementation.
@OptIn(UnstableApi::class)
private class Mp4InsteadOfPlaylist : ParserException("Expected HLS, received MP4", null, true, C.DATA_TYPE_MANIFEST)

@OptIn(UnstableApi::class)
private object InitialPlaylistParser : HlsPlaylistParserFactory by DefaultHlsPlaylistParserFactory() {
  private val fileType = "ftyp".encodeUtf8()

  override fun createPlaylistParser(): ParsingLoadable.Parser<HlsPlaylist> {
    val parser = DefaultHlsPlaylistParserFactory().createPlaylistParser()
    return ParsingLoadable.Parser { uri, stream ->
      val body = stream.source().buffer()
      if (body.rangeEquals(4, fileType)) {
        val probe = body.peek()
        val input = DefaultExtractorInput(probe::read, 0, C.LENGTH_UNSET.toLong())
        if (Sniffer.sniffUnfragmented(input, false) == null) throw Mp4InsteadOfPlaylist()
      }
      parser.parse(uri, body.inputStream())
    }
  }
}

@OptIn(UnstableApi::class)
internal class DeclaredHlsMediaSource(
  private val item: MediaItem,
  factory: HlsMediaSource.Factory,
  private val dataSources: DataSource.Factory
) : CompositeMediaSource<Unit>() {
  private val hls = factory.setPlaylistParserFactory(InitialPlaylistParser).createMediaSource(item)
  private var active: MediaSource = hls

  override fun getMediaItem() = item

  override fun prepareSourceInternal(mediaTransferListener: TransferListener?) {
    super.prepareSourceInternal(mediaTransferListener)
    active = hls
    prepareChildSource(Unit, active)
  }

  // This happens on the playback thread before any timeline or period has been published.
  override fun maybeThrowSourceInfoRefreshError() {
    try {
      super.maybeThrowSourceInfoRefreshError()
    } catch (_: Mp4InsteadOfPlaylist) {
      releaseChildSource(Unit)
      active = ProgressiveMediaSource.Factory(dataSources)
        .createMediaSource(item.buildUpon().setMimeType(MimeTypes.VIDEO_MP4).build())
      prepareChildSource(Unit, active)
    }
  }

  override fun onChildSourceInfoRefreshed(id: Unit, source: MediaSource, timeline: Timeline) =
    refreshSourceInfo(timeline)

  override fun createPeriod(id: MediaSource.MediaPeriodId, allocator: Allocator, startPositionUs: Long) =
    active.createPeriod(id, allocator, startPositionUs)

  override fun releasePeriod(mediaPeriod: MediaPeriod) = active.releasePeriod(mediaPeriod)
}
