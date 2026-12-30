import { createContext, useContext } from 'react';
import type { VideoPlayer } from 'expo-video';
import { recordDiagnosticError } from '@/platform/diagnostics/diagnostics';
import { recordMediaBudgetTimeout } from './mediaPlaybackDiagnostics';

type Kind = 'video' | 'audio';
type Hooks = { rowKey?: string; onTimeout: () => void; onIntent?: (playing: boolean) => void };
type Pending = { onPlayCanceled: () => void };
type Release = () => void;
const STALL_MS = 30_000;
export function tryPlayerCleanup(mediaKind: Kind, action: Release) {
  try {
    action();
  } catch (error) {
    recordDiagnosticError('media', 'player-error', error, { mediaKind });
  }
}

// Preparation starts over after suspension. Once a player exists only newly buffered data renews its allowance.
class Budget {
  private remaining = STALL_MS;
  private timer?: ReturnType<typeof setTimeout>;
  private started = 0;
  constructor(private expired: Release) {}
  update(running: boolean, restart = false) {
    if (this.timer && (!running || restart)) {
      clearTimeout(this.timer);
      this.timer = undefined;
      this.remaining -= Math.max(0, performance.now() - this.started);
    }
    if (restart) this.remaining = STALL_MS;
    if (!running || this.timer) return;
    this.started = performance.now();
    this.timer = setTimeout(
      () => {
        this.timer = undefined;
        this.expired();
      },
      Math.max(0, this.remaining)
    );
  }
}

export class MediaPlaybackSession {
  private active = true;
  private allowFullscreen = true;
  private rows?: Set<string>;
  private current?: MediaPlaybackHandle | Pending;
  private players = new Set<MediaPlaybackHandle>();
  private recent = new Set<MediaPlaybackHandle>();
  private preparing = new Set<Budget>();
  private progress = new Map<string, { position: number; rate?: number }>();
  private closed = false;

  private replace(next?: MediaPlaybackHandle | Pending) {
    if (this.current === next) return;
    const previous = this.current;
    this.current = next;
    if (previous instanceof MediaPlaybackHandle) previous.pause();
    else previous?.onPlayCanceled();
  }
  deferPlay(request: Pending) {
    if (!this.active || this.closed) return false;
    this.replace(request);
    return this.current === request;
  }
  takePendingPlay(request: Pending) {
    if (request !== this.current) return false;
    this.current = undefined;
    return true;
  }
  prepare(id: string, kind: Kind, onTimeout: Release) {
    const budget = new Budget(() => {
      if (!this.preparing.delete(budget)) return;
      recordMediaBudgetTimeout(id, kind, STALL_MS);
      onTimeout();
    });
    if (!this.closed) {
      this.preparing.add(budget);
      budget.update(this.active);
    }
    return () => {
      this.preparing.delete(budget);
      budget.update(false);
    };
  }
  attach(player: VideoPlayer, id: string, kind: Kind, hooks: Hooks) {
    const handle = new MediaPlaybackHandle(this, player, id, kind, hooks);
    if (!this.closed) this.players.add(handle);
    else handle.dispose();
    return handle;
  }
  claim(handle: MediaPlaybackHandle) {
    if (this.closed || !this.players.has(handle) || !this.allows(handle)) return false;
    this.replace(handle);
    return this.current === handle;
  }
  relinquish(handle: MediaPlaybackHandle) {
    if (this.current === handle) this.current = undefined;
  }
  playedVideo(handle: MediaPlaybackHandle) {
    this.recent.delete(handle);
    this.recent.add(handle);
    if (this.recent.size > 2) this.discardVideo(this.recent.values().next().value!);
  }
  discardVideo(handle: MediaPlaybackHandle) {
    this.recent.delete(handle);
    handle.releaseIfIdle();
  }
  retains(handle: MediaPlaybackHandle) {
    return this.recent.has(handle);
  }
  reattachVideo(id: string, hooks: Hooks) {
    for (const handle of this.recent) {
      const binding = handle.reattach(id, hooks);
      if (binding) return binding;
    }
    return null;
  }
  rememberVideoRate(id: string, rate: number) {
    if (!this.closed && Number.isFinite(rate) && rate > 0) this.progress.set(id, { rate, position: this.position(id) });
  }
  videoRate(id: string) {
    return this.progress.get(id)?.rate;
  }
  position(id: string) {
    return this.progress.get(id)?.position ?? 0;
  }
  remember(id: string, position: number) {
    if (!this.closed && Number.isFinite(position) && position >= 0)
      this.progress.set(id, { position, rate: this.videoRate(id) });
  }
  allows(handle: MediaPlaybackHandle) {
    return (
      !this.closed &&
      (handle.fullscreen === undefined
        ? this.active && handle.canPlayInline(this.rows)
        : this.allowFullscreen && handle.fullscreen)
    );
  }
  updateGate(active: boolean, allowFullscreen = true, visibleRows?: readonly string[]) {
    if (this.closed) return;
    const changed = active !== this.active;
    this.active = active;
    this.allowFullscreen = allowFullscreen;
    this.rows = visibleRows ? new Set(visibleRows) : undefined;
    if (!active && !(this.current instanceof MediaPlaybackHandle)) this.replace();
    if (changed) for (const budget of this.preparing) budget.update(active, true);
    for (const handle of this.players) handle.routeGateChanged();
  }
  remove(handle: MediaPlaybackHandle) {
    this.relinquish(handle);
    this.players.delete(handle);
    this.recent.delete(handle);
  }
  dispose() {
    if (this.closed) return;
    this.closed = true;
    if (!(this.current instanceof MediaPlaybackHandle)) this.replace();
    for (const timer of this.preparing) timer.update(false);
    this.preparing.clear();
    for (const handle of this.players) handle.dispose();
    this.progress.clear();
  }
}

type Binding = { hooks: Hooks } | { release: Release };
export class MediaPlaybackHandle {
  // null awaits component cleanup after route teardown, undefined has already released the player.
  private binding: Binding | null | undefined;
  private subscriptions: { remove: Release }[] = [];
  private loading = false;
  private requested = false;
  private prepared = false;
  private buffered = 0;
  private readonly budget: Budget;
  fullscreen?: boolean;
  hasEnded = false;
  constructor(
    private session: MediaPlaybackSession,
    private player: VideoPlayer,
    private id: string,
    private kind: Kind,
    hooks: Hooks
  ) {
    this.binding = { hooks };
    this.budget = new Budget(() => {
      if (!this.binding) return;
      this.status('error');
      this.pause();
      recordMediaBudgetTimeout(id, kind, STALL_MS);
      this.hooks?.onTimeout();
    });
    this.subscriptions = [
      player.addListener('statusChange', ({ status }) => this.status(status)),
      player.addListener('playWhenReadyChange', ({ playWhenReady }) => this.intent(playWhenReady)),
      player.addListener('playingChange', ({ isPlaying }) => {
        if (!isPlaying) return;
        this.intent(true);
        if (this.requested && kind === 'video') session.playedVideo(this);
      }),
      player.addListener('timeUpdate', ({ bufferedPosition, currentTime }) => {
        if (!this.binding) return;
        this.progress(bufferedPosition);
        if (kind === 'video' && this.prepared) session.remember(id, currentTime);
      }),
      player.addListener('positionDiscontinuity', () => this.seek()),
      player.addListener('playToEnd', () => {
        // Android reports an end when preparing an empty player before the first source is ready.
        if (!this.binding || !this.prepared) return;
        this.hasEnded = true;
        this.intent(false);
        if (kind === 'video') session.remember(id, 0);
      }),
      player.addListener('fullscreenChange', ({ fullscreen, active }) => {
        if (!this.binding) return;
        this.fullscreen = fullscreen ? (active ?? true) : undefined;
        this.routeGateChanged();
        this.releaseIfIdle();
      })
    ];
    this.status(player.status);
  }
  private get hooks() {
    return this.binding && 'hooks' in this.binding ? this.binding.hooks : undefined;
  }
  private update(reset = false) {
    this.budget.update(
      !!this.binding && this.loading && (!this.prepared || this.requested) && this.session.allows(this),
      reset
    );
  }
  intent(playing: boolean) {
    if (!this.binding) return;
    if (playing && !this.session.claim(this)) {
      this.pause();
      return;
    }
    if (!playing) this.session.relinquish(this);
    if (playing) this.hasEnded = false;
    if (this.requested === playing) return;
    this.requested = playing;
    this.update();
    this.hooks?.onIntent?.(playing);
  }
  canPlayInline(rows?: ReadonlySet<string>) {
    const hooks = this.hooks;
    return !!hooks && (this.kind === 'audio' || !hooks.rowKey || !rows || rows.has(hooks.rowKey));
  }
  routeGateChanged() {
    if (this.requested && !this.session.allows(this)) this.pause();
    this.update();
  }
  pause() {
    this.intent(false);
    tryPlayerCleanup(this.kind, () => this.player.pause());
  }
  private status(status: VideoPlayer['status']) {
    if (!this.binding) return;
    this.loading = status === 'loading';
    if (status === 'readyToPlay' && !this.prepared) {
      this.prepared = true;
      if (this.kind === 'video') {
        const position = this.session.position(this.id);
        if (position > 0) this.player.currentTime = position;
        const rate = this.session.videoRate(this.id);
        if (rate) this.player.playbackRate = rate;
      }
    }
    this.update(!this.loading);
    if (this.kind === 'video' && status === 'error') this.session.discardVideo(this);
  }
  seek() {
    this.buffered = 0;
  }
  progress(bufferedPosition: number) {
    if (!Number.isFinite(bufferedPosition) || bufferedPosition <= this.buffered) return;
    this.buffered = bufferedPosition;
    this.update(true);
  }
  detach(release: Release) {
    if (this.binding === null) {
      this.binding = undefined;
      tryPlayerCleanup(this.kind, release);
      return;
    }
    if (!this.binding || 'release' in this.binding) return;
    this.binding = { release };
    this.routeGateChanged();
    this.releaseIfIdle();
  }
  releaseIfIdle() {
    if (this.binding && 'release' in this.binding && this.fullscreen === undefined && !this.session.retains(this))
      this.dispose();
  }
  reattach(id: string, hooks: Hooks) {
    if (!this.binding || !('release' in this.binding) || this.id !== id || this.kind !== 'video') return null;
    const releasePlayer = this.binding.release;
    this.binding = { hooks };
    this.routeGateChanged();
    return { handle: this, player: this.player, releasePlayer };
  }
  dispose() {
    const binding = this.binding;
    if (!binding) return;
    this.binding = 'release' in binding ? undefined : null;
    this.requested = false;
    this.session.remove(this);
    this.budget.update(false);
    for (const listener of this.subscriptions) tryPlayerCleanup(this.kind, () => listener.remove());
    this.subscriptions = [];
    if (this.prepared && this.kind === 'video') {
      tryPlayerCleanup(this.kind, () => this.session.remember(this.id, this.hasEnded ? 0 : this.player.currentTime));
      tryPlayerCleanup(this.kind, () => this.session.rememberVideoRate(this.id, this.player.playbackRate));
    }
    tryPlayerCleanup(this.kind, () => this.player.pause());
    if ('release' in binding) tryPlayerCleanup(this.kind, binding.release);
  }
}

export const MediaPlaybackSessionContext = createContext<MediaPlaybackSession | null>(null);
export function useMediaPlaybackSession() {
  const session = useContext(MediaPlaybackSessionContext);
  if (!session) throw new Error('MediaPlaybackSessionContext.Provider is required');
  return session;
}
