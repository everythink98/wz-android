import { ActivityIndicator } from 'react-native-paper';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type Dispatch,
  type ReactNode,
  type SetStateAction
} from 'react';
import { Pressable, StyleSheet, Text, View, type StyleProp, type ViewStyle } from 'react-native';
import { useEvent } from 'expo';
import { VideoView, createVideoPlayer, type VideoPlayer } from 'expo-video';
import type { MediaReferrerPolicy } from '@/domain/forum/mediaReferrer';
import type { ForumMediaRequestContext } from '@/platform/media/mediaRequestContext';
import {
  forumMediaPlayerSourceFromUrl,
  imageRequestHeadersForUrl,
  mediaReferrerIdentity
} from '@/platform/media/imageRequestSource';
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
  rowKey?: string;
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
      player: VideoPlayer;
      source: ForumMediaPlayerSource | null;
      playerStatus: string;
      reachedReady: boolean;
    };

type VideoBinding = { player: VideoPlayer; handle: MediaPlaybackHandle; releasePlayer: () => void };
type VideoLeaseState =
  { phase: 'acquiring' | 'resolving' | 'failed' | 'retired' } | ({ phase: 'attached' } & VideoBinding);

function releaseGeneration(generation: number) {
  void releaseReadNetworkRuntimeGeneration(generation).catch(() => undefined);
}

// A parked player keeps its original network generation without retaining the row's React callbacks.
function releaseVideo(player: VideoPlayer, generation: number) {
  return () => {
    try {
      player.release();
    } finally {
      releaseGeneration(generation);
    }
  };
}

class VideoRuntimeLease {
  private state: VideoLeaseState = { phase: 'acquiring' };
  private readonly id: string;
  private readonly diagnostic: ReturnType<typeof playerLoadDiagnosticAttempt>;

  constructor(
    readonly key: string,
    private generation: number,
    private profile: ForumContentMediaSource,
    private admission: ForumContentMediaAdmission,
    private session: MediaPlaybackSession,
    private publish: Dispatch<SetStateAction<VideoRuntimeLeaseSnapshot | null>>,
    private retryGeneration: (generation: number) => void
  ) {
    const { mediaContext, src, contentType, nodeSeekMediaUserAgent, referrerPolicy } = profile;
    const headers = imageRequestHeadersForUrl(src, {
      mediaContext,
      nodeSeekUserAgent: nodeSeekMediaUserAgent,
      referrerPolicy
    });
    this.id = JSON.stringify([
      mediaContext.sessionIdentity,
      mediaContext.contentSource,
      mediaContext.readLane,
      admission.rowKey,
      src,
      contentType ?? 'auto',
      mediaReferrerIdentity(headers)
    ]);
    this.diagnostic = playerLoadDiagnosticAttempt(src, 'video', generation);
  }

  private callbacks() {
    return {
      rowKey: this.admission.rowKey,
      onTimeout: () => this.status('error', new Error('Video buffering timed out'))
    };
  }

  async start() {
    try {
      const retained = this.session.reattachVideo(this.id, this.callbacks());
      if (retained) {
        this.attach(retained, null);
        return;
      }
      this.diagnostic.stage('runtime-lease');
      this.publish({ owner: this, status: 'acquiring' });
      const lease = await retainReadNetworkRuntimeGeneration(this.generation);
      if (this.isRetired()) {
        if (lease?.retained) releaseGeneration(this.generation);
        return;
      }
      if (!lease?.retained) {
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
      this.state = { phase: 'resolving' };
      const source = await forumMediaPlayerSourceFromUrl(this.profile.src, {
        kind: 'video',
        contentType: this.profile.contentType,
        mediaContext: this.profile.mediaContext,
        nodeSeekUserAgent: this.profile.nodeSeekMediaUserAgent,
        referrerPolicy: this.profile.referrerPolicy,
        runtimeGeneration: this.generation
      });
      if (this.isRetired()) return;
      this.diagnostic.stage('player-replace');
      const player = createVideoPlayer(null);
      const handle = this.session.attach(player, this.id, 'video', this.callbacks());
      this.attach({ player, handle, releasePlayer: releaseVideo(player, this.generation) }, source);
    } catch (error) {
      this.failed(error);
    }
  }

  private attach(binding: VideoBinding, source: ForumMediaPlayerSource | null) {
    this.state = { phase: 'attached', ...binding };
    const { player } = binding;
    if (source) player.preservesPitch = true;
    player.timeUpdateEventInterval = VIDEO_TIME_UPDATE_INTERVAL_SECONDS;
    this.publish({
      owner: this,
      status: 'retained',
      player,
      source,
      playerStatus: player.status,
      reachedReady: source === null
    });
  }

  bind(session: MediaPlaybackSession) {
    if (session === this.session) return;
    this.session = session;
    if (this.state.phase === 'attached') {
      const { player, handle } = this.state;
      handle.dispose();
      this.state = { ...this.state, handle: session.attach(player, this.id, 'video', this.callbacks()) };
    }
  }

  isRetired() {
    return this.state.phase === 'retired';
  }

  get hasEnded() {
    return this.state.phase === 'attached' && this.state.handle.hasEnded;
  }

  status(status: string, error?: unknown) {
    if (this.state.phase !== 'attached') return;
    if (status === 'readyToPlay' || status === 'ended') {
      this.diagnostic.ready();
      this.admission.settle('displayed');
    } else if (status === 'error') {
      this.diagnostic.failed(error);
      this.admission.settle('error');
    }
    this.publish((current) =>
      current?.status === 'retained' && current.owner === this && current.playerStatus !== status
        ? { ...current, playerStatus: status, reachedReady: current.reachedReady || status === 'readyToPlay' }
        : current
    );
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
    const previous = this.state;
    this.state = { phase };
    if (previous.phase === 'resolving') releaseGeneration(this.generation);
    if (previous.phase === 'attached') previous.handle.detach(previous.releasePlayer);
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
  const routePlayback = useMediaPlaybackSession();
  const [fallbackPlayback] = useState(() => new MediaPlaybackSession());
  const playback = routePlayback || fallbackPlayback;
  const currentPlayback = useCommittedRef(playback);
  useEffect(() => {
    fallbackPlayback.updateGate(true);
    return () => fallbackPlayback.dispose();
  }, [fallbackPlayback]);
  const leaseKey = JSON.stringify([
    admission.attemptId,
    admission.rowKey,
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
  const leaseOwner = currentLease?.owner;
  useLayoutEffect(() => leaseOwner?.bind(playback), [leaseOwner, playback]);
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
      currentPlayback.current,
      setRuntimeLease,
      setPlayerGeneration
    );
    void owner.start();
    return () => owner.retire();
  }, [admission.admitted, admission.attemptId, admission.settle, currentPlayback, leaseKey, playerGeneration, request]);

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
        <BoundVideoPlayer
          key={leaseKey}
          lease={currentLease.owner}
          player={currentLease.player}
          source={currentLease.source}
          onProgress={admission.progress}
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

function BoundVideoPlayer({
  lease,
  player,
  source,
  onProgress,
  onPresentation
}: {
  lease: VideoRuntimeLease;
  player: VideoPlayer;
  source: ForumMediaPlayerSource | null;
  onProgress: (value: number) => void;
  onPresentation: (aspectRatio: number, hasFrame: boolean) => void;
}) {
  const resumed = source === null;
  const [phase, setPhase] = useState<'waiting-for-surface' | 'waiting-for-frame' | 'rendered'>('waiting-for-surface');
  const onVideoSurfaceReady = useCallback(() => {
    setPhase((current) => (current === 'waiting-for-surface' ? 'waiting-for-frame' : current));
  }, []);
  const onFirstFrameRender = useCallback(() => {
    setPhase((current) => (resumed || current === 'waiting-for-frame' ? 'rendered' : current));
  }, [resumed]);
  // Fabric can measure a row before Media3 has a display surface. Loading then can corrupt later frames.
  const surfaceReady = phase !== 'waiting-for-surface';
  useEffect(() => {
    if (!surfaceReady || !source) return;
    let active = true;
    void player.replaceAsync(source).catch((error) => {
      if (active) lease.status('error', error);
    });
    return () => {
      active = false;
    };
  }, [surfaceReady, player, source, lease]);
  const progressCallback = useCommittedRef(onProgress);
  useEffect(() => {
    let lastBufferedPosition = 0;
    const timeSubscription = player.addListener('timeUpdate', ({ bufferedPosition }) => {
      if (!Number.isFinite(bufferedPosition) || bufferedPosition <= lastBufferedPosition) return;
      lastBufferedPosition = bufferedPosition;
      progressCallback.current(bufferedPosition);
    });
    return () => timeSubscription.remove();
  }, [player, progressCallback]);
  const statusEvent = useEvent(player, 'statusChange', { status: player.status });
  // Android sends playToEnd before reporting idle. The session keeps that distinction across views.
  const status = statusEvent.status === 'idle' && lease.hasEnded ? 'ended' : statusEvent.status;
  const videoTrack = useEvent(player, 'videoTrackChange', { videoTrack: player.videoTrack }).videoTrack;
  useEffect(() => lease.status(status || 'idle', statusEvent.error), [lease, status, statusEvent.error]);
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
