import { ActivityIndicator } from 'react-native-paper';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Pressable, StyleSheet, Text, View, type StyleProp, type ViewStyle } from 'react-native';
import { useEvent } from 'expo';
import { VideoView, createVideoPlayer, type VideoPlayer } from 'expo-video';
import type { MediaReferrerPolicy } from '@/domain/forum/mediaReferrer';
import type { ForumMediaRequestContext } from '@/platform/media/mediaRequestContext';
import { forumMediaPlayerSourceFromUrl } from '@/platform/media/imageRequestSource';
import { playerLoadDiagnosticAttempt } from '@/platform/media/mediaPlaybackDiagnostics';
import {
  MediaPlaybackSession,
  type MediaPlaybackHandle,
  useMediaPlaybackSession
} from '@/platform/media/mediaPlaybackSession';
import {
  releaseReadNetworkRuntimeGeneration,
  retainReadNetworkRuntimeGeneration
} from '@/platform/network/networkProxy';
import {
  currentReadNetworkRuntimeGeneration,
  getReadNetworkRuntimeSnapshot,
  useReadNetworkRuntimeSnapshot,
  type ReadNetworkRuntimeSnapshot
} from '@/platform/network/readNetworkRuntime';
import { readerRadii, type ReaderTheme } from '@/ui/theme/tokens';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';

const VIDEO_TIME_UPDATE_INTERVAL_SECONDS = 1;
const VIDEO_BUTTON_OPTIONS = { showSettings: true, showBottomBar: true };
const VIDEO_FULLSCREEN_OPTIONS = { enable: true };
const DEFAULT_VIDEO_ASPECT_RATIO = 16 / 9;
const MIN_VIDEO_ASPECT_RATIO = 1 / 2;

function videoAspectRatio(size: { height?: number; width?: number } | null | undefined) {
  const width = Number(size?.width);
  const height = Number(size?.height);
  return width > 0 && height > 0 && Number.isFinite(width) && Number.isFinite(height)
    ? Math.max(MIN_VIDEO_ASPECT_RATIO, width / height)
    : DEFAULT_VIDEO_ASPECT_RATIO;
}

export type ForumContentMediaAdmission = {
  admitted: boolean;
  attemptId: string;
  failure: 'error' | 'timeout' | null;
  progress: (value: number) => void;
  retry: () => void;
  settle: (outcome: 'displayed' | 'error') => void;
};

const UNMANAGED_MEDIA_ADMISSION: ForumContentMediaAdmission = {
  admitted: true,
  attemptId: 'unmanaged',
  failure: null,
  progress: () => undefined,
  retry: () => undefined,
  settle: () => undefined
};

export type ForumContentMediaSource = {
  mediaContext: ForumMediaRequestContext;
  nodeSeekMediaUserAgent?: string;
  referrerPolicy?: MediaReferrerPolicy;
  src: string;
};

export type ForumContentMediaProps = ForumContentMediaSource & {
  boundarySpacing?: StyleProp<ViewStyle>;
  theme: ReaderTheme;
};

type ForumContentVideoProps = ForumContentMediaProps & {
  contentType?: 'hls';
  admission?: ForumContentMediaAdmission;
  poster?: ReactNode;
};

type ForumMediaPlayerSource = Awaited<ReturnType<typeof forumMediaPlayerSourceFromUrl>>;

type VideoRuntimeLeaseSnapshot =
  | { owner: VideoRuntimeLease; status: 'acquiring' | 'failed' }
  | { owner: VideoRuntimeLease; status: 'retained'; source: ForumMediaPlayerSource };

/** The runtime retain survives row recycling until its native fullscreen player is disposed. */
class VideoRuntimeLease {
  private phase: 'acquiring' | 'resolving' | 'retained' | 'failed' | 'retired' = 'acquiring';
  private players = 0;
  private readonly diagnostic: ReturnType<typeof playerLoadDiagnosticAttempt>;

  constructor(
    readonly key: string,
    readonly generation: number,
    private profile: ForumContentMediaSource & { contentType?: 'hls' },
    private admission: ForumContentMediaAdmission,
    private publish: (snapshot: VideoRuntimeLeaseSnapshot) => void,
    private retryGeneration: (generation: number) => void
  ) {
    this.diagnostic = playerLoadDiagnosticAttempt(profile.src, 'video', generation);
  }

  async start() {
    this.diagnostic.stage('runtime-lease');
    this.publish({ owner: this, status: 'acquiring' });
    try {
      const lease = await retainReadNetworkRuntimeGeneration(this.generation);
      if (!lease?.retained) {
        if (this.phase === 'retired') return;
        const currentGeneration = lease?.generation ?? getReadNetworkRuntimeSnapshot().generation;
        if (
          Number.isSafeInteger(currentGeneration) &&
          currentGeneration >= 0 &&
          currentGeneration !== this.generation
        ) {
          this.retryGeneration(currentGeneration);
        } else {
          this.failed();
        }
        return;
      }
      if (this.phase === 'retired') {
        this.release();
        return;
      }
      this.phase = 'resolving';
      const source = await forumMediaPlayerSourceFromUrl(this.profile.src, {
        kind: 'video',
        contentType: this.profile.contentType,
        mediaContext: this.profile.mediaContext,
        nodeSeekUserAgent: this.profile.nodeSeekMediaUserAgent,
        referrerPolicy: this.profile.referrerPolicy,
        runtimeGeneration: this.generation
      });
      if (this.isRetired()) return;
      this.phase = 'retained';
      this.diagnostic.stage('player-replace');
      this.publish({ owner: this, status: 'retained', source });
    } catch (error) {
      this.failed(error);
    }
  }

  isRetired() {
    return this.phase === 'retired';
  }

  retainPlayer() {
    this.players += 1;
    return () => {
      this.players -= 1;
      if (!this.players && this.isRetired()) this.release();
    };
  }

  status(status: string, error?: unknown) {
    if (this.phase !== 'retained') return false;
    if (status === 'readyToPlay') {
      this.diagnostic.ready();
      this.admission.settle('displayed');
    } else if (status === 'error') {
      this.diagnostic.failed(error);
      this.admission.settle('error');
    }
    return true;
  }

  private failed(error?: unknown) {
    if (this.isRetired()) return;
    this.finish('failed');
    this.diagnostic.failed(error);
    this.publish({ owner: this, status: 'failed' });
    this.admission.settle('error');
  }

  retire() {
    if (this.isRetired()) return;
    this.finish('retired');
    this.diagnostic.canceled();
  }

  private finish(phase: 'failed' | 'retired') {
    const held = this.phase === 'resolving' || this.phase === 'retained';
    this.phase = phase;
    if (held && !this.players) this.release();
  }

  private release() {
    void releaseReadNetworkRuntimeGeneration(this.generation).catch(() => undefined);
  }
}

export function ForumContentVideo({ admission = UNMANAGED_MEDIA_ADMISSION, ...props }: ForumContentVideoProps) {
  return admission.attemptId === 'unmanaged' ? (
    <UnmanagedForumContentVideo admission={admission} {...props} />
  ) : (
    <ForumContentVideoRuntime admission={admission} runtimeSnapshot={null} {...props} />
  );
}

function UnmanagedForumContentVideo({
  admission,
  ...props
}: ForumContentVideoProps & { admission: ForumContentMediaAdmission }) {
  const runtimeSnapshot = useReadNetworkRuntimeSnapshot();
  return <ForumContentVideoRuntime admission={admission} runtimeSnapshot={runtimeSnapshot} {...props} />;
}

function ForumContentVideoRuntime({
  admission,
  contentType,
  boundarySpacing,
  mediaContext,
  nodeSeekMediaUserAgent,
  poster,
  referrerPolicy,
  runtimeSnapshot,
  src,
  theme
}: ForumContentVideoProps & {
  admission: ForumContentMediaAdmission;
  runtimeSnapshot: ReadNetworkRuntimeSnapshot | null;
}) {
  const retryRuntimeGeneration =
    runtimeSnapshot && mediaContext.contentSource ? currentReadNetworkRuntimeGeneration(mediaContext.contentSource) : 0;
  const [playerGeneration, setPlayerGeneration] = useState(() => getReadNetworkRuntimeSnapshot().generation);
  const [playerStatus, setPlayerStatus] = useState('idle');
  const [runtimeLease, setRuntimeLease] = useState<VideoRuntimeLeaseSnapshot | null>(null);
  const leaseKey = JSON.stringify([
    admission.attemptId,
    playerGeneration,
    mediaContext,
    nodeSeekMediaUserAgent,
    referrerPolicy,
    src,
    contentType
  ]);
  const request = useCommittedRef({ mediaContext, nodeSeekMediaUserAgent, referrerPolicy, src, contentType });
  const pendingRetryGeneration = useRef(0);
  const acquiredAttempt = useRef(admission.attemptId);
  const hasBeenReady = useRef(false);
  const currentLease = runtimeLease?.owner.key === leaseKey ? runtimeLease : null;
  const renderingLease = currentLease?.status === 'retained' ? currentLease.owner : null;
  const [videoPresentation, setVideoPresentation] = useState<{
    owner: VideoRuntimeLease;
    aspectRatio: number;
    hasFrame: boolean;
  } | null>(null);
  const handlePresentation = useCallback(
    (aspectRatio: number, hasFrame: boolean) => {
      if (renderingLease && !renderingLease.isRetired()) {
        setVideoPresentation((current) =>
          current?.owner === renderingLease && current.aspectRatio === aspectRatio && current.hasFrame === hasFrame
            ? current
            : { owner: renderingLease, aspectRatio, hasFrame }
        );
      }
    },
    [renderingLease]
  );

  useEffect(() => {
    if (retryRuntimeGeneration > playerGeneration) {
      pendingRetryGeneration.current = Math.max(pendingRetryGeneration.current, retryRuntimeGeneration);
    }
    if (pendingRetryGeneration.current <= playerGeneration) return;
    if (
      playerStatus === 'error' ||
      (!hasBeenReady.current && (playerStatus === 'idle' || playerStatus === 'loading'))
    ) {
      pendingRetryGeneration.current = 0;
      setPlayerStatus('idle');
      setPlayerGeneration(runtimeSnapshot?.generation ?? playerGeneration);
    }
  }, [playerGeneration, playerStatus, retryRuntimeGeneration, runtimeSnapshot?.generation]);

  useEffect(() => {
    if (!admission.admitted) {
      setRuntimeLease(null);
      return undefined;
    }
    if (acquiredAttempt.current !== admission.attemptId) {
      acquiredAttempt.current = admission.attemptId;
      hasBeenReady.current = false;
      const generation = getReadNetworkRuntimeSnapshot().generation;
      if (generation !== playerGeneration) {
        setPlayerGeneration(generation);
        return undefined;
      }
    }
    const owner = new VideoRuntimeLease(
      leaseKey,
      playerGeneration,
      request.current,
      admission,
      setRuntimeLease,
      setPlayerGeneration
    );
    setPlayerStatus('idle');
    void owner.start();
    return () => owner.retire();
  }, [admission.admitted, admission.attemptId, admission.settle, leaseKey, playerGeneration, request]);

  useEffect(() => {
    if (
      runtimeSnapshot &&
      runtimeLease?.owner.generation === playerGeneration &&
      runtimeLease.status === 'failed' &&
      runtimeSnapshot.generation > playerGeneration
    ) {
      setPlayerGeneration(runtimeSnapshot.generation);
    }
  }, [playerGeneration, runtimeLease, runtimeSnapshot]);

  const handleStatusChange = useCallback(
    (status: string, error?: unknown) => {
      const nextStatus = status || 'idle';
      if (!renderingLease?.status(nextStatus, error)) return;
      setPlayerStatus(nextStatus);
      if (nextStatus === 'readyToPlay') hasBeenReady.current = true;
    },
    [renderingLease]
  );

  const presentation = videoPresentation?.owner === renderingLease ? videoPresentation : null;
  const showVideo = admission.admitted && currentLease?.status === 'retained';
  const hasFrame = showVideo && presentation?.hasFrame === true;
  const failed = currentLease?.status === 'failed' || (showVideo && playerStatus === 'error');
  const loading =
    admission.admitted &&
    !failed &&
    (!showVideo || playerStatus === 'idle' || playerStatus === 'loading' || (!hasFrame && playerStatus !== 'ended'));
  return (
    <View
      style={[
        styles.frame,
        {
          aspectRatio: presentation?.aspectRatio ?? DEFAULT_VIDEO_ASPECT_RATIO,
          borderColor: theme.line,
          backgroundColor: theme.surface2
        },
        boundarySpacing
      ]}
      testID="forum-content-video-frame"
    >
      {!hasFrame && poster ? (
        <View pointerEvents="none" style={StyleSheet.absoluteFill}>
          {poster}
        </View>
      ) : null}
      {showVideo && (
        <ForumContentVideoPlayer
          key={leaseKey}
          mediaContext={mediaContext}
          source={currentLease.source}
          src={src}
          onProgress={admission.progress}
          lease={currentLease.owner}
          onStatusChange={handleStatusChange}
          onPresentation={handlePresentation}
        />
      )}
      {!admission.admitted && admission.failure ? (
        <Pressable
          accessibilityLabel="视频加载失败，点按重试"
          accessibilityRole="button"
          style={styles.videoState}
          onPress={admission.retry}
        >
          <Text style={{ color: theme.muted }}>视频加载失败，点按重试</Text>
        </Pressable>
      ) : loading || failed ? (
        <View pointerEvents="none" style={styles.videoState}>
          {failed ? (
            <Text style={{ color: theme.muted }}>视频加载失败</Text>
          ) : (
            <ActivityIndicator color={theme.primary} />
          )}
        </View>
      ) : null}
    </View>
  );
}

type ForumContentVideoPlayerProps = Pick<ForumContentVideoProps, 'mediaContext' | 'src'> & {
  onProgress: (value: number) => void;
  onPresentation: (aspectRatio: number, hasFrame: boolean) => void;
  lease: VideoRuntimeLease;
  onStatusChange: (status: string, error?: unknown) => void;
  source: ForumMediaPlayerSource;
};

type InlinePlayerResource = {
  lease: VideoRuntimeLease;
  player: VideoPlayer;
  setPlaybackHandle: (handle: MediaPlaybackHandle) => void;
};

function ForumContentVideoPlayer({ lease, ...props }: ForumContentVideoPlayerProps) {
  const [resource, setResource] = useState<InlinePlayerResource | null>(null);
  useEffect(() => {
    const player = createVideoPlayer(null);
    player.timeUpdateEventInterval = VIDEO_TIME_UPDATE_INTERVAL_SECONDS;
    const releaseLease = lease.retainPlayer();
    let playbackHandle: MediaPlaybackHandle | undefined;
    setResource({
      lease,
      player,
      setPlaybackHandle: (handle) => {
        playbackHandle = handle;
      }
    });
    return () => {
      const release = () => {
        try {
          player.release();
        } finally {
          releaseLease();
        }
      };
      if (playbackHandle) {
        playbackHandle.afterDispose(release);
        playbackHandle.detach(() => undefined);
      } else {
        release();
      }
    };
  }, [lease]);
  // Replacing the lease unmounts the old binding before the next player can receive events.
  return resource?.lease === lease ? <BoundVideoPlayer {...props} resource={resource} /> : null;
}

function BoundVideoPlayer({
  mediaContext,
  onProgress,
  onPresentation,
  onStatusChange,
  resource,
  source,
  src
}: Omit<ForumContentVideoPlayerProps, 'lease'> & { resource: InlinePlayerResource }) {
  const { player } = resource;
  const statusCallback = useCommittedRef(onStatusChange);
  const [ended, setEnded] = useState(false);
  const [phase, setPhase] = useState<'waiting-for-surface' | 'waiting-for-frame' | 'rendered'>('waiting-for-surface');
  const onVideoSurfaceReady = useCallback(() => {
    setPhase((current) => (current === 'waiting-for-surface' ? 'waiting-for-frame' : current));
  }, []);
  const onFirstFrameRender = useCallback(() => {
    setPhase((current) => (current === 'waiting-for-frame' ? 'rendered' : current));
  }, []);
  // Fabric can measure a row before Media3 has a display surface. Loading then can corrupt later frames.
  const surfaceReady = phase !== 'waiting-for-surface';
  useEffect(() => {
    if (!surfaceReady) return;
    let active = true;
    void player.replaceAsync(source).catch((error) => {
      if (active) statusCallback.current('error', error);
    });
    return () => {
      active = false;
    };
  }, [surfaceReady, player, source, statusCallback]);
  const routePlayback = useMediaPlaybackSession();
  const [fallbackPlayback] = useState(() => new MediaPlaybackSession());
  const playback = routePlayback || fallbackPlayback;
  const mediaIdentity = JSON.stringify([mediaContext.sessionIdentity, src, source.headers?.Referer || 'none']);
  useLayoutEffect(() => {
    const handle = playback.attach(player, mediaIdentity, 'video', {
      onTimeout: () => statusCallback.current('error', new Error('Video buffering timed out'))
    });
    resource.setPlaybackHandle(handle);
    return () => {
      handle.detach(() => undefined);
    };
  }, [mediaIdentity, playback, player, resource, statusCallback]);
  const progressCallback = useCommittedRef(onProgress);
  useEffect(() => {
    let lastBufferedPosition = 0;
    const timeSubscription = player.addListener('timeUpdate', ({ bufferedPosition }) => {
      if (!Number.isFinite(bufferedPosition) || bufferedPosition <= lastBufferedPosition) return;
      lastBufferedPosition = bufferedPosition;
      progressCallback.current(bufferedPosition);
    });
    const endSubscription = player.addListener('playToEnd', () => {
      if (player.duration > 0) setEnded(true);
    });
    const playingSubscription = player.addListener('playingChange', ({ isPlaying }) => {
      if (isPlaying) setEnded(false);
    });
    return () => {
      timeSubscription.remove();
      endSubscription.remove();
      playingSubscription.remove();
    };
  }, [player, progressCallback]);
  const statusEvent = useEvent(player, 'statusChange', { status: player.status });
  const status = statusEvent.status === 'idle' && ended ? 'ended' : statusEvent.status;
  const videoTrack = useEvent(player, 'videoTrackChange', { videoTrack: player.videoTrack }).videoTrack;
  useEffect(() => onStatusChange(status || 'idle', statusEvent.error), [onStatusChange, status, statusEvent.error]);
  const aspectRatio = videoAspectRatio(videoTrack?.size);
  const hasReadyFrame = phase === 'rendered';
  useLayoutEffect(() => onPresentation(aspectRatio, hasReadyFrame), [aspectRatio, hasReadyFrame, onPresentation]);
  return (
    <VideoView
      onVideoSurfaceReady={onVideoSurfaceReady}
      contentFit="contain"
      buttonOptions={VIDEO_BUTTON_OPTIONS}
      fullscreenOptions={VIDEO_FULLSCREEN_OPTIONS}
      nativeControls
      onFirstFrameRender={onFirstFrameRender}
      player={player}
      style={styles.video}
      surfaceType="textureView"
      useExoShutter={false}
    />
  );
}

const styles = StyleSheet.create({
  frame: {
    alignSelf: 'stretch',
    aspectRatio: DEFAULT_VIDEO_ASPECT_RATIO,
    borderRadius: readerRadii.content,
    borderWidth: StyleSheet.hairlineWidth,
    marginBottom: 12,
    marginTop: 8,
    overflow: 'hidden'
  },
  video: {
    flex: 1
  },
  videoState: {
    ...StyleSheet.absoluteFill,
    alignItems: 'center',
    justifyContent: 'center'
  }
});
