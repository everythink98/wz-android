import { ActivityIndicator } from 'react-native-paper';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Pressable, StyleSheet, Text, View, type StyleProp, type ViewStyle } from 'react-native';
import { useEvent } from 'expo';
import { VideoView, createVideoPlayer, type VideoPlayer } from 'expo-video';
import type { MediaReferrerPolicy } from '@/domain/forum/mediaReferrer';
import type { ForumMediaRequestContext } from '@/platform/media/mediaRequestContext';
import { forumMediaPlayerSourceFromUrl, mediaReferrerIdentity } from '@/platform/media/imageRequestSource';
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
import { type ReaderTheme } from '@/ui/theme/tokens';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { DEFAULT_VIDEO_ASPECT_RATIO, videoStyles as styles } from './styles';

const VIDEO_TIME_UPDATE_INTERVAL_SECONDS = 1;
const VIDEO_BUTTON_OPTIONS = { showSettings: true, showBottomBar: true };
const VIDEO_FULLSCREEN_OPTIONS = { enable: true };
// Keep the reply's copy Pressable from intercepting MOVE and cancelling Android's native controls.
const claimVideoTouch = () => true;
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
  contentType?: 'hls';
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
  admission?: ForumContentMediaAdmission;
  poster?: ReactNode;
};

type ForumMediaPlayerSource = Awaited<ReturnType<typeof forumMediaPlayerSourceFromUrl>>;

type VideoRuntimeLeaseSnapshot =
  | { owner: VideoRuntimeLease; status: 'acquiring' | 'failed' }
  | {
      owner: VideoRuntimeLease;
      status: 'retained';
      source: ForumMediaPlayerSource;
      playerStatus: string;
      reachedReady: boolean;
    };

/** The runtime retain survives row recycling until its native fullscreen player is disposed. */
class VideoRuntimeLease {
  private phase: 'acquiring' | 'resolving' | 'retained' | 'failed' | 'retired' = 'acquiring';
  private players = 0;
  private readonly diagnostic: ReturnType<typeof playerLoadDiagnosticAttempt>;

  constructor(
    readonly key: string,
    readonly generation: number,
    private profile: ForumContentMediaSource,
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
      this.publish({ owner: this, status: 'retained', source, playerStatus: 'idle', reachedReady: false });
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
  const acquiredAttempt = useRef(admission.attemptId);
  const currentLease = runtimeLease?.owner.key === leaseKey ? runtimeLease : null;
  const retained = currentLease?.status === 'retained' ? currentLease : null;
  const renderingLease = retained?.owner;
  const playerStatus = retained?.playerStatus ?? 'idle';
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
    if (!admission.admitted) {
      setRuntimeLease(null);
      return undefined;
    }
    if (acquiredAttempt.current !== admission.attemptId) {
      acquiredAttempt.current = admission.attemptId;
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
    void owner.start();
    return () => owner.retire();
  }, [admission.admitted, admission.attemptId, admission.settle, leaseKey, playerGeneration, request]);

  useEffect(() => {
    if (!runtimeSnapshot || runtimeSnapshot.generation <= playerGeneration) return;
    // The network runtime already remembers each source's latest generation.
    // A healthy player keeps its retained generation, even while buffering.
    const retrySource =
      retryRuntimeGeneration > playerGeneration &&
      (playerStatus === 'error' ||
        (!retained?.reachedReady && (playerStatus === 'idle' || playerStatus === 'loading')));
    if (currentLease?.status === 'failed' || retrySource) setPlayerGeneration(runtimeSnapshot.generation);
  }, [
    currentLease?.status,
    playerGeneration,
    playerStatus,
    retained?.reachedReady,
    retryRuntimeGeneration,
    runtimeSnapshot
  ]);

  const handleStatusChange = useCallback(
    (status: string, error?: unknown) => {
      const nextStatus = status || 'idle';
      if (!renderingLease?.status(nextStatus, error)) return;
      setRuntimeLease((current) =>
        current?.status === 'retained' && current.owner === renderingLease && current.playerStatus !== nextStatus
          ? { ...current, playerStatus: nextStatus, reachedReady: current.reachedReady || nextStatus === 'readyToPlay' }
          : current
      );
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
  bind: (session: MediaPlaybackSession) => void;
};

function ForumContentVideoPlayer({ lease, mediaContext, src, ...props }: ForumContentVideoPlayerProps) {
  const [resource, setResource] = useState<InlinePlayerResource | null>(null);
  const routePlayback = useMediaPlaybackSession();
  const [fallbackPlayback] = useState(() => new MediaPlaybackSession());
  const playback = routePlayback || fallbackPlayback;
  const mediaIdentity = JSON.stringify([
    mediaContext.sessionIdentity,
    src,
    mediaReferrerIdentity(props.source.headers)
  ]);
  const status = useCommittedRef(props.onStatusChange);
  useEffect(() => {
    const player = createVideoPlayer(null);
    player.preservesPitch = true;
    player.timeUpdateEventInterval = VIDEO_TIME_UPDATE_INTERVAL_SECONDS;
    const releaseLease = lease.retainPlayer();
    let playbackHandle: MediaPlaybackHandle | undefined;
    setResource({
      lease,
      player,
      bind(session) {
        // A route can change without replacing the native player. Retire the
        // previous permissions and listeners before installing the next ones.
        playbackHandle?.dispose();
        playbackHandle = session.attach(player, mediaIdentity, 'video', {
          onTimeout: () => status.current('error', new Error('Video buffering timed out'))
        });
      }
    });
    const release = () => {
      try {
        player.release();
      } finally {
        releaseLease();
      }
    };
    return () => (playbackHandle ? playbackHandle.detach(release) : release());
  }, [lease, mediaIdentity, status]);
  useLayoutEffect(() => {
    if (resource?.lease === lease) resource.bind(playback);
  }, [lease, playback, resource]);
  // Replacing the lease unmounts the old binding before the next player can receive events.
  return resource?.lease === lease ? <BoundVideoPlayer {...props} player={resource.player} /> : null;
}

function BoundVideoPlayer({
  onProgress,
  onPresentation,
  onStatusChange,
  player,
  source
}: Omit<ForumContentVideoPlayerProps, 'lease' | 'mediaContext' | 'src'> & { player: VideoPlayer }) {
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
      onStartShouldSetResponder={claimVideoTouch}
      onFirstFrameRender={onFirstFrameRender}
      player={player}
      style={styles.video}
      surfaceType="textureView"
      useExoShutter={false}
    />
  );
}
