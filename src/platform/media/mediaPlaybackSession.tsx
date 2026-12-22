import { createContext, useContext } from 'react';
import type { VideoPlayer } from 'expo-video';
import { recordDiagnosticError } from '@/platform/diagnostics/diagnostics';
import { recordMediaBudgetTimeout } from './mediaPlaybackDiagnostics';

const NO_PROGRESS_TIMEOUT_MS = 30_000;
const RECENT_VIDEO_LIMIT = 2;

type PlaybackCallbacks = {
  rowKey?: string;
  onIntent?: (playing: boolean) => void;
  onTimeout: () => void;
};

/** Owns playback permission and remembered positions for one reading route. */
export class MediaPlaybackSession {
  private handles = new Set<MediaPlaybackHandle>();
  private positions = new Map<string, number>();
  private videoRates = new Map<string, number>();
  // Insertion order follows actual playback, never admission, buffering or scrolling.
  private recentVideos = new Set<MediaPlaybackHandle>();
  private visibleRows?: ReadonlySet<string>;
  private active = true;
  private allowFullscreen = true;
  private preparations = new Set<(active: boolean) => void>();

  prepare(id: string, kind: 'audio' | 'video', onTimeout: () => void) {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const cancel = () => {
      update(false);
      this.preparations.delete(update);
    };
    const update = (active: boolean) => {
      if (!active) {
        if (timer !== null) clearTimeout(timer);
        timer = null;
      } else if (timer === null) {
        timer = setTimeout(() => {
          cancel();
          recordMediaBudgetTimeout(id, kind, NO_PROGRESS_TIMEOUT_MS);
          onTimeout();
        }, NO_PROGRESS_TIMEOUT_MS);
      }
    };
    this.preparations.add(update);
    update(this.active);
    return cancel;
  }

  attach(player: VideoPlayer, id: string, kind: 'audio' | 'video', callbacks: PlaybackCallbacks) {
    const handle = new MediaPlaybackHandle(this, player, id, kind, callbacks);
    this.handles.add(handle);
    return handle;
  }

  claim(handle: MediaPlaybackHandle) {
    if (!this.allows(handle)) return false;
    for (const other of this.handles) if (other !== handle) other.pause();
    return true;
  }

  playedVideo(handle: MediaPlaybackHandle) {
    this.recentVideos.delete(handle);
    this.recentVideos.add(handle);
    if (this.recentVideos.size <= RECENT_VIDEO_LIMIT) return;
    const oldest = this.recentVideos.values().next().value!;
    this.recentVideos.delete(oldest);
    oldest.releaseIfIdle();
  }

  retains(handle: MediaPlaybackHandle) {
    return this.recentVideos.has(handle);
  }

  reattachVideo(id: string, callbacks: PlaybackCallbacks) {
    for (const handle of this.recentVideos) {
      const binding = handle.reattach(id, callbacks);
      if (binding) return binding;
    }
    return null;
  }

  rememberVideoRate(id: string, rate: number) {
    if (Number.isFinite(rate) && rate > 0) this.videoRates.set(id, rate);
  }

  videoRate(id: string) {
    return this.videoRates.get(id);
  }

  allows(handle: MediaPlaybackHandle) {
    if (handle.isFullscreenActive()) return this.active || this.allowFullscreen;
    return this.active && handle.canPlayInline(this.visibleRows);
  }

  updateGate(active: boolean, allowFullscreen = true, visibleRows?: readonly string[]) {
    const gateChanged = this.active !== active || this.allowFullscreen !== allowFullscreen;
    const previous = this.visibleRows;
    this.active = active;
    this.allowFullscreen = allowFullscreen;
    this.visibleRows = visibleRows && new Set(visibleRows);
    if (gateChanged) for (const update of this.preparations) update(active);
    for (const handle of this.handles) {
      if (gateChanged || handle.canPlayInline(previous) !== handle.canPlayInline(this.visibleRows)) {
        handle.routeGateChanged();
      }
    }
  }

  position(id: string) {
    return this.positions.get(id) || 0;
  }

  remember(id: string, position: number) {
    if (Number.isFinite(position) && position >= 0) this.positions.set(id, position);
  }

  remove(handle: MediaPlaybackHandle) {
    this.handles.delete(handle);
    this.recentVideos.delete(handle);
  }

  dispose() {
    this.active = false;
    for (const handle of [...this.handles]) handle.dispose();
    this.positions.clear();
    this.videoRates.clear();
    for (const update of this.preparations) update(false);
    this.preparations.clear();
  }
}

type PlaybackLifetime =
  { phase: 'attached' } | { phase: 'detached'; releasePlayer: () => void } | { phase: 'disposed' };
type FirstReadiness = { phase: 'waiting'; initialPosition: number } | { phase: 'confirmed' };
type PlaybackIntent = 'idle' | 'playing' | 'suspended';
type BufferingState = 'loading' | 'not-loading' | 'failed';
type FullscreenPresentation = { phase: 'inline' } | { phase: 'fullscreen'; active: boolean };

/** A retained player outlives its row. Only the current attachment receives UI callbacks. */
export class MediaPlaybackHandle {
  private lifetime: PlaybackLifetime = { phase: 'attached' };
  private readiness: FirstReadiness;
  private playIntent: PlaybackIntent = 'idle';
  private buffering: BufferingState = 'loading';
  private presentation: FullscreenPresentation = { phase: 'inline' };
  private ended = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private deadline = 0;
  private remainingMs = NO_PROGRESS_TIMEOUT_MS;
  private lastBufferedPosition: number | null = null;
  private subscriptions: { remove: () => void }[];

  constructor(
    private session: MediaPlaybackSession,
    private player: VideoPlayer,
    private id: string,
    private kind: 'audio' | 'video',
    private callbacks: PlaybackCallbacks | null
  ) {
    this.readiness = { phase: 'waiting', initialPosition: kind === 'video' ? session.position(id) : 0 };
    this.subscriptions = [
      player.addListener('fullscreenChange', ({ fullscreen, active = fullscreen }) => {
        this.presentation = fullscreen ? { phase: 'fullscreen', active } : { phase: 'inline' };
        if (!fullscreen && this.lifetime.phase === 'detached') this.parkOrRelease();
        else if (fullscreen && !active) this.pause();
        else this.routeGateChanged();
      }),
      player.addListener('playWhenReadyChange', ({ playWhenReady }) => this.intent(playWhenReady)),
      player.addListener('playingChange', ({ isPlaying }) => {
        if (!isPlaying || this.lifetime.phase === 'disposed') return;
        this.intent(true);
        if (kind === 'video' && this.playIntent === 'playing') {
          this.ended = false;
          this.session.playedVideo(this);
        }
      }),
      player.addListener('statusChange', ({ status }) => this.status(status)),
      player.addListener('positionDiscontinuity', () => this.seek()),
      player.addListener('timeUpdate', ({ currentTime, bufferedPosition }) => {
        if (this.lifetime.phase === 'disposed') return;
        if (this.readiness.phase === 'confirmed') this.session.remember(id, currentTime);
        this.progress(bufferedPosition);
      }),
      player.addListener('playToEnd', () => {
        if (this.lifetime.phase === 'disposed' || player.duration <= 0) return;
        this.ended = true;
        this.session.remember(id, player.duration);
        if (this.buffering !== 'failed') this.buffering = 'not-loading';
        this.intent(false);
      })
    ];
    this.status(player.status);
  }

  private commitIntent(next: PlaybackIntent) {
    const playing = this.playIntent === 'playing';
    this.playIntent = next;
    if (playing !== (next === 'playing')) this.callbacks?.onIntent?.(next === 'playing');
  }

  intent(playing: boolean) {
    if (this.lifetime.phase === 'disposed') return;
    if (playing && (this.buffering === 'failed' || !this.session.claim(this))) {
      this.pause();
      return;
    }
    this.commitIntent(playing ? 'playing' : this.playIntent === 'suspended' ? 'suspended' : 'idle');
    this.schedule();
  }

  isFullscreenActive() {
    return this.presentation.phase === 'fullscreen' && this.presentation.active;
  }

  get hasEnded() {
    return this.ended;
  }

  canPlayInline(visibleRows?: ReadonlySet<string>) {
    const row = this.callbacks?.rowKey;
    return (
      this.lifetime.phase === 'attached' &&
      this.presentation.phase === 'inline' &&
      (!row || !visibleRows || visibleRows.has(row))
    );
  }

  routeGateChanged() {
    if (this.lifetime.phase === 'disposed') return;
    if (!this.session.allows(this)) {
      this.clearTimer(false);
      if (this.playIntent === 'playing') this.commitIntent('idle');
      this.player.pause();
    } else {
      this.schedule();
    }
  }

  pause() {
    if (this.lifetime.phase === 'disposed') return;
    this.commitIntent('suspended');
    this.schedule();
    this.player.pause();
    this.clearTimer();
  }

  status(status: string) {
    if (this.lifetime.phase === 'disposed' || this.buffering === 'failed') return;
    this.buffering =
      status === 'error' ? 'failed' : status === 'loading' || status === 'idle' ? 'loading' : 'not-loading';
    if (status === 'error' && this.lifetime.phase === 'detached' && this.presentation.phase === 'inline') {
      this.dispose();
      return;
    }
    if (status === 'readyToPlay' && this.readiness.phase === 'waiting') {
      const position = this.readiness.initialPosition;
      this.readiness = { phase: 'confirmed' };
      const rate = this.kind === 'video' && this.session.videoRate(this.id);
      if (rate) this.player.playbackRate = rate;
      if (position > 0) this.player.currentTime = position;
    }
    this.schedule();
  }

  seek() {
    if (this.lifetime.phase === 'disposed') return;
    this.lastBufferedPosition = null;
    this.clearTimer();
    this.schedule();
  }

  progress(bufferedPosition: number) {
    if (this.lifetime.phase === 'disposed' || !Number.isFinite(bufferedPosition) || bufferedPosition < 0) return;
    if (this.lastBufferedPosition !== null && bufferedPosition <= this.lastBufferedPosition) return;
    const advanced = this.lastBufferedPosition !== null;
    this.lastBufferedPosition = bufferedPosition;
    if (advanced) {
      this.clearTimer();
      this.schedule();
    }
  }

  dispose() {
    if (this.lifetime.phase === 'disposed') return;
    const releasePlayer = this.lifetime.phase === 'detached' ? this.lifetime.releasePlayer : null;
    this.lifetime = { phase: 'disposed' };
    this.clearTimer();
    this.session.remove(this);
    this.commitIntent('suspended');
    // An externally released Expo player can reject native reads, pause and listener removal independently.
    const release = (action: () => void) => {
      try {
        action();
      } catch (error) {
        recordDiagnosticError('media', 'player-error', error, { mediaKind: this.kind });
      }
    };
    if (this.readiness.phase === 'confirmed') release(() => this.session.remember(this.id, this.player.currentTime));
    if (this.kind === 'video' && this.readiness.phase === 'confirmed')
      release(() => this.session.rememberVideoRate(this.id, this.player.playbackRate));
    release(() => this.player.pause());
    for (const subscription of this.subscriptions) release(() => subscription.remove());
    if (releasePlayer) release(releasePlayer);
  }

  detach(releasePlayer: () => void) {
    if (this.lifetime.phase === 'disposed') {
      releasePlayer();
      return;
    }
    this.lifetime = { phase: 'detached', releasePlayer };
    this.callbacks = null;
    if (this.presentation.phase === 'inline') this.parkOrRelease();
  }

  private parkOrRelease() {
    if (!this.session.retains(this) || this.buffering === 'failed') {
      this.dispose();
      return;
    }
    this.pause();
    this.player.timeUpdateEventInterval = 0;
  }

  releaseIfIdle() {
    if (this.lifetime.phase === 'detached' && this.presentation.phase === 'inline') this.dispose();
  }

  reattach(id: string, callbacks: PlaybackCallbacks) {
    if (this.id !== id || this.lifetime.phase !== 'detached' || this.presentation.phase !== 'inline') return null;
    const { releasePlayer } = this.lifetime;
    this.lifetime = { phase: 'attached' };
    this.callbacks = callbacks;
    return { handle: this, player: this.player, releasePlayer };
  }

  private clearTimer(resetBudget = true) {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      if (!resetBudget) this.remainingMs = Math.max(0, this.deadline - performance.now());
    }
    this.timer = null;
    if (resetBudget) this.remainingMs = NO_PROGRESS_TIMEOUT_MS;
  }

  private schedule() {
    if (!this.session.allows(this)) {
      this.clearTimer(false);
      return;
    }
    if (
      this.playIntent === 'suspended' ||
      this.buffering !== 'loading' ||
      (this.readiness.phase === 'confirmed' && this.playIntent !== 'playing')
    ) {
      this.clearTimer();
      return;
    }
    if (this.timer !== null) return;
    this.deadline = performance.now() + this.remainingMs;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.buffering = 'failed';
      this.pause();
      recordMediaBudgetTimeout(this.id, this.kind, NO_PROGRESS_TIMEOUT_MS);
      this.callbacks?.onTimeout();
    }, this.remainingMs);
  }
}

export const MediaPlaybackSessionContext = createContext<MediaPlaybackSession | null>(null);
export function useMediaPlaybackSession() {
  return useContext(MediaPlaybackSessionContext);
}
