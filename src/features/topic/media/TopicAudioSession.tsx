import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
  useSyncExternalStore
} from 'react';
import {
  createVideoPlayer,
  type PlayingChangeEventPayload,
  type SourceLoadEventPayload,
  type StatusChangeEventPayload,
  type TimeUpdateEventPayload,
  type VideoPlayer
} from 'expo-video';
import type { ForumContentMediaSource } from '@/ui/content/ForumContentVideo';
import type { ForumContentMediaAdmission } from '@/ui/content/mediaAdmission';
import { forumMediaPlayerSourceFromUrl } from '@/platform/media/imageRequestSource';
import { playerLoadDiagnosticAttempt } from '@/platform/media/mediaPlaybackDiagnostics';
import {
  type MediaPlaybackSession,
  type MediaPlaybackHandle,
  tryPlayerCleanup,
  useMediaPlaybackSession
} from '@/platform/media/mediaPlaybackSession';
import {
  releaseReadNetworkRuntimeGeneration,
  retainReadNetworkRuntimeGeneration
} from '@/platform/network/networkProxy';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';

const AUDIO_TIME_UPDATE_INTERVAL_SECONDS = 1;

type AudioCard = Pick<ForumContentMediaSource['mediaContext'], 'contentSource' | 'sessionIdentity'> & { id: string };
type AudioSelection = {
  card: AudioCard;
  bindAudio: (release: () => void) => void;
  release?: () => void;
  onPlayCanceled: () => void;
  retry: boolean;
};

type TopicAudioSnapshot = Readonly<{
  bufferedPosition: number;
  duration: number;
  ended: boolean;
  playing: boolean;
  playWhenReady: boolean;
  position: number;
  status: 'error' | 'idle' | 'loading' | 'buffering' | 'ready';
}>;

type TopicAudioGate = { active: boolean; paused: boolean; runtimeGeneration: number };

const IDLE_AUDIO_SNAPSHOT: TopicAudioSnapshot = Object.freeze({
  bufferedPosition: 0,
  duration: 0,
  ended: false,
  playing: false,
  playWhenReady: false,
  position: 0,
  status: 'idle'
});

function safeMediaTime(value: number) {
  return Number.isFinite(value) ? Math.max(0, value) : 0;
}

function audioPosition(value: number, duration: number) {
  return Math.min(duration || Number.POSITIVE_INFINITY, safeMediaTime(value));
}

function changesSnapshot(current: TopicAudioSnapshot, patch: Partial<TopicAudioSnapshot>) {
  for (const field in patch) {
    const key = field as keyof TopicAudioSnapshot;
    if (current[key] !== patch[key]) return true;
  }
  return false;
}

type AudioLoadRun = {
  id: string;
  descriptor: ForumContentMediaSource;
  restorePosition: number;
  admission: ForumContentMediaAdmission | null;
  cancelPreparation: (() => void) | null;
  diagnostic: ReturnType<typeof playerLoadDiagnosticAttempt>;
};

type AudioSourceState =
  | { phase: 'idle' }
  | { phase: 'replacing'; run: AudioLoadRun }
  | { phase: 'active'; run: AudioLoadRun; handle: MediaPlaybackHandle }
  | { phase: 'failed'; run: AudioLoadRun; handle: MediaPlaybackHandle | null }
  | { phase: 'disposed' };

class TopicAudioSession {
  private sourceState: AudioSourceState = { phase: 'idle' };
  private canPlay: boolean;
  private visible = new Set<AudioCard>();
  private selection?: AudioSelection;
  private suspendedTrack?: string;
  private listeners = new Map<string, Set<() => void>>();
  private player: VideoPlayer | null = null;
  private playerSubscriptions: { remove: () => void }[] = [];
  private replaceQueue: Promise<void> = Promise.resolve();
  private retainedGeneration: number | null = null;
  private runtimeGeneration: number;
  private snapshots = new Map<string, TopicAudioSnapshot>();

  constructor(
    { active, paused, runtimeGeneration }: TopicAudioGate,
    private playback: MediaPlaybackSession,
    private onDetachedError?: (id: string) => void
  ) {
    this.canPlay = active && !paused;
    this.runtimeGeneration = runtimeGeneration;
  }

  private get currentRun() {
    return 'run' in this.sourceState ? this.sourceState.run : null;
  }

  private get prepared() {
    const run = this.currentRun;
    if (!run || this.sourceState.phase !== 'active') return false;
    const status = this.getSnapshot(run.id).status;
    return status === 'ready' || status === 'buffering';
  }

  private get playbackHandle() {
    return 'handle' in this.sourceState ? this.sourceState.handle : null;
  }

  private owns(run: AudioLoadRun) {
    return (
      (this.sourceState.phase === 'replacing' || this.sourceState.phase === 'active') && this.sourceState.run === run
    );
  }

  private finishPreparation(run: AudioLoadRun) {
    const cancel = run.cancelPreparation;
    run.cancelPreparation = null;
    cancel?.();
  }

  private retireSource() {
    if (this.sourceState.phase === 'disposed') return false;
    const owner = this.sourceState;
    const run = this.currentRun;
    this.playbackHandle?.dispose();
    if (run) {
      this.finishPreparation(run);
      run.diagnostic.canceled();
    }
    if (this.sourceState !== owner) return false;
    this.sourceState = { phase: 'idle' };
    if (run) {
      const { status, playWhenReady } = this.getSnapshot(run.id);
      this.updateSnapshot(run.id, {
        bufferedPosition: 0,
        ...(status === 'loading' || status === 'buffering'
          ? { playing: false, playWhenReady: !!this.selection && playWhenReady, status: 'idle' }
          : {})
      });
    }
    return true;
  }

  getSnapshot = (id: string) => this.snapshots.get(id) || IDLE_AUDIO_SNAPSHOT;

  subscribe = (id: string, listener: () => void) => {
    const listeners = this.listeners.get(id) || new Set<() => void>();
    listeners.add(listener);
    this.listeners.set(id, listeners);
    return () => {
      listeners.delete(listener);
      if (!listeners.size) this.listeners.delete(id);
    };
  };

  selectionFor(card: AudioCard) {
    return this.selection?.card === card ? this.selection : undefined;
  }

  mount(card: AudioCard) {
    if (this.isDisposed()) return;
    this.visible.add(card);
    const previous = this.currentRun?.descriptor.mediaContext;
    const changedAccount =
      previous && previous.contentSource === card.contentSource && previous.sessionIdentity !== card.sessionIdentity;
    const preferred = this.currentRun?.id ?? this.suspendedTrack;
    if (changedAccount || (!this.selection && (!preferred || preferred === card.id))) this.select(card);
    return () => {
      this.visible.delete(card);
      if (!this.selectionFor(card)) return;
      const copy = [...this.visible].find((other) => other.id === card.id);
      if (!this.canPlay) this.suspendedTrack = card.id;
      this.select(copy);
    };
  }

  private select(card?: AudioCard, retry = false) {
    const previous = this.selection;
    // Revoke the old attempt before publishing a new one, even for A → B → A in one commit.
    this.selection = undefined;
    previous?.release?.();
    const pending = previous && this.playback.takePendingPlay(previous);
    const run = this.currentRun;
    if (run && this.prepared && (!card || card.id === run.id)) {
      run.admission = null;
    } else if (run) {
      this.rememberActivePosition();
      this.retireSource();
    }
    if (pending) this.updateSnapshot(previous.card.id, { playWhenReady: false });
    if (card) {
      this.suspendedTrack = undefined;
      const selection: AudioSelection = {
        card,
        retry,
        bindAudio: (release) => {
          if (this.selection === selection) selection.release = release;
          else release();
        },
        onPlayCanceled: () => {
          if (this.selection === selection) this.updateSnapshot(card.id, { playWhenReady: false });
        }
      };
      this.selection = selection;
      if (pending && previous.card.id === card.id) this.play(card);
    }
    if (previous) this.notify(previous.card.id);
    if (card && card.id !== previous?.card.id) this.notify(card.id);
  }

  attach(selection: AudioSelection, descriptor: ForumContentMediaSource, admission: ForumContentMediaAdmission) {
    if (this.selection !== selection) return;
    const { id } = selection.card;
    const run = this.currentRun;
    if (admission.failure) {
      if (run?.admission?.attemptId === admission.attemptId) this.fail(run);
      else if (!run) this.updateSnapshot(id, { status: 'error' });
      if (selection.retry) {
        selection.retry = false;
        this.retry(selection.card, admission);
      }
      return;
    }
    if (!admission.admitted) {
      if (run?.admission?.attemptId === admission.attemptId && !this.prepared) this.retireSource();
      return;
    }
    if (run?.admission?.attemptId === admission.attemptId) return;
    if (run && this.prepared) {
      run.admission = admission;
      admission.settle('displayed');
    } else this.load(id, descriptor, admission);
  }

  updateGate({ active, paused, runtimeGeneration }: TopicAudioGate) {
    const wasEnabled = this.canPlay;
    this.canPlay = active && !paused;
    if (wasEnabled && !this.canPlay) this.pauseActive();
    this.runtimeGeneration = Math.max(this.runtimeGeneration, runtimeGeneration);
  }

  play(card: AudioCard) {
    if (!this.canPlay || !this.visible.has(card)) return;
    const { id } = card;
    const snapshot = this.getSnapshot(id);
    const state = this.sourceState;
    if (state.phase === 'active' && state.run.id === id && this.prepared && this.player) {
      state.handle.intent(true);
      if (snapshot.ended || (snapshot.duration > 0 && snapshot.position >= snapshot.duration)) {
        this.player.replay();
        this.updateSnapshot(id, { ended: false, position: 0 });
      } else {
        this.player.play();
      }
      this.updateSnapshot(id, { playWhenReady: true });
      return;
    }
    if (snapshot.status === 'error') return;
    if (!this.selectionFor(card)) this.select(card);
    const selected = this.selectionFor(card);
    if (selected) this.updateSnapshot(id, { playWhenReady: this.playback.deferPlay(selected) });
  }

  pause(id: string) {
    if (this.selection?.card.id !== id) return;
    this.pauseActive();
  }

  seek(id: string, position: number) {
    const snapshot = this.getSnapshot(id);
    const nextPosition = audioPosition(position, snapshot.duration);
    const state = this.sourceState;
    if (state.phase === 'active' && state.run.id === id && this.player) {
      state.handle.seek();
      this.player.currentTime = nextPosition;
    }
    this.updateSnapshot(id, { ended: false, position: nextPosition });
  }

  retry(card: AudioCard, admission: ForumContentMediaAdmission) {
    if (!this.canPlay || !this.visible.has(card)) return;
    if (!this.selectionFor(card)) this.select(card, true);
    else admission.retry();
  }

  dispose() {
    if (this.sourceState.phase === 'disposed') return;
    const run = this.currentRun;
    const handle = this.playbackHandle;
    this.sourceState = { phase: 'disposed' };
    this.selection?.release?.();
    if (this.selection) this.playback.takePendingPlay(this.selection);
    this.selection = undefined;
    if (run) {
      this.finishPreparation(run);
      run.diagnostic.canceled();
    }
    const player = this.player;
    const generation = this.retainedGeneration;
    try {
      handle?.dispose();
      for (const subscription of this.playerSubscriptions) tryPlayerCleanup('audio', () => subscription.remove());
      if (player) {
        if (!handle) tryPlayerCleanup('audio', () => player.pause());
        tryPlayerCleanup('audio', () => player.release());
      }
    } finally {
      this.playerSubscriptions = [];
      this.player = null;
      this.retainedGeneration = null;
      if (generation !== null) void releaseReadNetworkRuntimeGeneration(generation).catch(() => undefined);
      this.visible.clear();
      this.listeners.clear();
      this.snapshots.clear();
    }
  }

  isDisposed() {
    return this.sourceState.phase === 'disposed';
  }

  private load(id: string, descriptor: ForumContentMediaSource, admission: ForumContentMediaAdmission) {
    const { playWhenReady } = this.getSnapshot(id);
    this.rememberActivePosition();
    if (!this.retireSource()) return;
    const generation = this.runtimeGeneration;
    const snapshot = this.getSnapshot(id);
    const run: AudioLoadRun = {
      id,
      descriptor,
      restorePosition: snapshot.ended ? 0 : snapshot.position,
      admission,
      cancelPreparation: null,
      diagnostic: playerLoadDiagnosticAttempt(descriptor.src, 'audio', generation)
    };
    this.sourceState = { phase: 'replacing', run };
    run.cancelPreparation = this.playback.prepare(id, 'audio', () => this.fail(run));
    this.updateSnapshot(id, {
      ended: false,
      playing: false,
      playWhenReady,
      status: 'loading'
    });
    this.replaceQueue = this.replaceQueue.catch(() => undefined).then(() => this.replaceSource(run, generation));
  }

  private async replaceSource(run: AudioLoadRun, targetGeneration: number): Promise<void> {
    if (!this.owns(run)) return;
    let previousGeneration = this.retainedGeneration;
    if (previousGeneration !== targetGeneration) {
      run.diagnostic.stage('runtime-lease');
      const lease = await retainReadNetworkRuntimeGeneration(targetGeneration).catch(() => null);
      if (!this.owns(run)) {
        if (lease?.retained) void releaseReadNetworkRuntimeGeneration(targetGeneration).catch(() => undefined);
        return;
      }
      if (!lease?.retained) {
        const currentGeneration = lease?.generation;
        if (
          Number.isSafeInteger(currentGeneration) &&
          typeof currentGeneration === 'number' &&
          currentGeneration >= 0 &&
          currentGeneration !== targetGeneration
        ) {
          this.runtimeGeneration = Math.max(this.runtimeGeneration, currentGeneration);
          return this.replaceSource(run, currentGeneration);
        }
        this.fail(run);
        return;
      }
      this.retainedGeneration = targetGeneration;
    } else {
      previousGeneration = null;
    }
    try {
      const source = await forumMediaPlayerSourceFromUrl(run.descriptor.src, {
        kind: 'audio',
        contentType: run.descriptor.contentType,
        mediaContext: run.descriptor.mediaContext,
        nodeSeekUserAgent: run.descriptor.nodeSeekMediaUserAgent,
        referrerPolicy: run.descriptor.referrerPolicy,
        runtimeGeneration: targetGeneration
      });
      if (!this.owns(run)) return;
      run.diagnostic.stage('player-replace');
      const player = this.ensurePlayer();
      await player.replaceAsync(source);
      if (!this.owns(run)) return;
      player.currentTime = run.restorePosition;
      this.finishPreparation(run);
      const handle = this.playback.attach(player, run.id, 'audio', {
        onIntent: (playWhenReady) => {
          if (!this.owns(run)) return;
          if (!playWhenReady && this.selection) this.playback.takePendingPlay(this.selection);
          this.updateSnapshot(run.id, { playWhenReady });
        },
        onTimeout: () => this.fail(run)
      });
      this.sourceState = { phase: 'active', run, handle };
      this.applyStatus({ status: player.status });
    } catch (error) {
      this.fail(run, error);
    } finally {
      if (previousGeneration !== null) {
        void releaseReadNetworkRuntimeGeneration(previousGeneration).catch(() => undefined);
      }
    }
  }

  private ensurePlayer() {
    if (this.player) return this.player;
    const player = createVideoPlayer(null);
    player.timeUpdateEventInterval = AUDIO_TIME_UPDATE_INTERVAL_SECONDS;
    player.staysActiveInBackground = false;
    this.playerSubscriptions = [
      player.addListener('statusChange', (event) => this.applyStatus(event)),
      player.addListener('playingChange', (event) => this.applyPlaying(event)),
      player.addListener('timeUpdate', (event) => this.applyTime(event)),
      player.addListener('sourceLoad', (event) => this.applySourceLoad(event)),
      player.addListener('playToEnd', () => this.applyPlayToEnd())
    ];
    this.player = player;
    return player;
  }

  private applyStatus({ status, error }: Pick<StatusChangeEventPayload, 'status' | 'error'>) {
    const state = this.sourceState;
    if (state.phase !== 'active') return;
    const { run } = state;
    const id = run.id;
    if (status === 'error') {
      this.fail(run, error);
      return;
    }
    if (status !== 'readyToPlay') {
      const snapshot = this.getSnapshot(id);
      if (
        status === 'idle' &&
        snapshot.status === 'ready' &&
        snapshot.duration > 0 &&
        snapshot.position >= snapshot.duration
      ) {
        return;
      }
      this.updateSnapshot(id, { status: this.prepared ? 'buffering' : 'loading' });
      return;
    }
    const player = this.player;
    const duration = safeMediaTime(player?.duration || this.getSnapshot(id).duration);
    const position = audioPosition(player?.currentTime || 0, duration);
    this.updateSnapshot(id, { duration, position, status: 'ready' });
    run.diagnostic.ready();
    run.admission?.settle('displayed');
    if (this.selection && this.playback.takePendingPlay(this.selection) && this.canPlay && player) {
      state.handle.intent(true);
      player.play();
      this.updateSnapshot(id, { playWhenReady: true });
    }
  }

  private applyPlaying({ isPlaying }: PlayingChangeEventPayload) {
    if (this.sourceState.phase === 'active') this.updateSnapshot(this.sourceState.run.id, { playing: isPlaying });
  }

  private applyTime({ bufferedPosition, currentTime }: TimeUpdateEventPayload) {
    if (this.sourceState.phase !== 'active') return;
    const id = this.sourceState.run.id;
    const snapshot = this.getSnapshot(id);
    const position = audioPosition(currentTime, snapshot.duration);
    this.updateSnapshot(id, { position, bufferedPosition: safeMediaTime(bufferedPosition) });
    if (Number.isFinite(bufferedPosition) && bufferedPosition >= 0) {
      this.sourceState.run.admission?.progress(bufferedPosition);
    }
  }

  private applySourceLoad({ duration }: Pick<SourceLoadEventPayload, 'duration'>) {
    if (this.sourceState.phase === 'active') {
      this.updateSnapshot(this.sourceState.run.id, { duration: safeMediaTime(duration) });
    }
  }

  private applyPlayToEnd() {
    if (this.sourceState.phase !== 'active') return;
    const id = this.sourceState.run.id;
    const duration = this.getSnapshot(id).duration;
    this.updateSnapshot(id, { ended: true, playing: false, playWhenReady: false, position: duration });
  }

  private pauseActive() {
    if (this.selection) this.playback.takePendingPlay(this.selection);
    const handle = this.playbackHandle;
    if (handle) handle.pause();
    else tryPlayerCleanup('audio', () => this.player?.pause());
    const id = this.selection?.card.id ?? this.currentRun?.id;
    if (id) this.updateSnapshot(id, { playing: false, playWhenReady: false });
  }

  private rememberActivePosition() {
    const state = this.sourceState;
    if (!('handle' in state) || !state.handle || !this.player) return;
    const id = state.run.id;
    const duration = safeMediaTime(this.player.duration || this.getSnapshot(id).duration);
    const position = audioPosition(this.player.currentTime, duration);
    this.updateSnapshot(id, { duration, playing: false, playWhenReady: false, position });
  }

  private fail(run: AudioLoadRun, error?: unknown) {
    if (!this.owns(run)) return;
    const id = run.id;
    const handle = this.playbackHandle;
    this.finishPreparation(run);
    run.diagnostic.failed(error);
    if (this.selection) this.playback.takePendingPlay(this.selection);
    this.sourceState = { phase: 'failed', run, handle };
    handle?.pause();
    if (run.admission) run.admission.settle('error');
    else this.onDetachedError?.(id);
    this.updateSnapshot(id, { playing: false, playWhenReady: false, status: 'error' });
  }

  private updateSnapshot(id: string, patch: Partial<TopicAudioSnapshot>) {
    const current = this.getSnapshot(id);
    if (!changesSnapshot(current, patch)) return;
    this.snapshots.set(id, Object.freeze({ ...current, ...patch }));
    this.notify(id);
  }

  private notify(id: string) {
    for (const listener of this.listeners.get(id) || []) listener();
  }
}

const TopicAudioSessionContext = createContext<TopicAudioSession | null>(null);

export function TopicAudioSessionProvider({
  active,
  children,
  onDetachedError,
  paused,
  runtimeGeneration
}: TopicAudioGate & { children: ReactNode; onDetachedError?: (id: string) => void }) {
  const playback = useMediaPlaybackSession();
  const createSession = useLatestCallback(
    () => new TopicAudioSession({ active, paused, runtimeGeneration }, playback, onDetachedError)
  );
  const [session, setSession] = useState(createSession);
  useLayoutEffect(() => {
    if (session.isDisposed()) {
      setSession(createSession());
      return;
    }
    return () => session.dispose();
  }, [createSession, playback, session]);
  useLayoutEffect(() => {
    session.updateGate({ active, paused, runtimeGeneration });
  }, [active, paused, runtimeGeneration, session]);
  return <TopicAudioSessionContext.Provider value={session}>{children}</TopicAudioSessionContext.Provider>;
}

export function useTopicAudioSelection(
  id: string,
  { contentSource, sessionIdentity }: ForumContentMediaSource['mediaContext'],
  visible: boolean
) {
  const session = useContext(TopicAudioSessionContext);
  if (!session) throw new Error('TopicAudioSessionProvider is required');
  const card = useMemo(() => ({ id, contentSource, sessionIdentity }), [contentSource, id, sessionIdentity]);
  useLayoutEffect(() => (visible ? session.mount(card) : undefined), [card, session, visible]);
  const subscribe = useCallback((listener: () => void) => session.subscribe(id, listener), [id, session]);
  const getSelection = useCallback(() => session.selectionFor(card), [card, session]);
  const selection = useSyncExternalStore(subscribe, getSelection, getSelection);
  const getSnapshot = useCallback(() => session.getSnapshot(id), [id, session]);
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return { card, selection, session, snapshot };
}

export function useTopicAudioControl({
  admission,
  audio: { card, selection, session, snapshot },
  contentType,
  mediaContext,
  nodeSeekMediaUserAgent,
  referrerPolicy,
  src
}: ForumContentMediaSource & {
  admission: ForumContentMediaAdmission;
  audio: ReturnType<typeof useTopicAudioSelection>;
}) {
  useEffect(() => {
    if (selection)
      session.attach(selection, { contentType, mediaContext, nodeSeekMediaUserAgent, referrerPolicy, src }, admission);
  }, [admission, contentType, mediaContext, nodeSeekMediaUserAgent, referrerPolicy, selection, session, src]);
  return useMemo(
    () => ({
      ...snapshot,
      onPause: () => session.pause(card.id),
      onPlay: () => session.play(card),
      onRetry: admission.canRetry ? () => session.retry(card, admission) : undefined,
      onSeek: (position: number) => session.seek(card.id, position)
    }),
    [admission, card, session, snapshot]
  );
}
