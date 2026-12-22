import { afterEach, describe, expect, it, vi } from 'vitest';
import type { VideoPlayer } from 'expo-video';
import { MediaPlaybackSession } from './mediaPlaybackSession';
import { expectCalledOnce, expectNoCalls } from '../../../tests/unit/checks';

vi.mock('./mediaPlaybackDiagnostics', () => ({ recordMediaBudgetTimeout: vi.fn() }));

function nativePlayer(status = 'readyToPlay') {
  const listeners = new Map<string, Set<(event: Record<string, unknown>) => void>>();
  const player = {
    currentTime: 0,
    duration: 90,
    status,
    pause: vi.fn(),
    addListener: (name: string, listener: (event: Record<string, unknown>) => void) => {
      const callbacks = listeners.get(name) || new Set();
      callbacks.add(listener);
      listeners.set(name, callbacks);
      return { remove: () => callbacks.delete(listener) };
    }
  };
  // The external native boundary; production coordination is not mocked.
  return {
    player: player as unknown as VideoPlayer,
    listeners,
    emit: (name: string, event: Record<string, unknown>) => {
      for (const listener of listeners.get(name) || []) listener(event);
    }
  };
}

afterEach(() => vi.useRealTimers());

describe('route media playback', () => {
  it('pauses an offscreen row before recycling and rejects late playback without touching a visible sibling', () => {
    const session = new MediaPlaybackSession();
    const first = nativePlayer();
    const second = nativePlayer();
    const onIntent = vi.fn();
    session.updateGate(true, true, ['a', 'b']);
    session.attach(first.player, 'a', 'video', { rowKey: 'a', onIntent, onTimeout: vi.fn() });
    session.attach(second.player, 'b', 'video', { rowKey: 'b', onTimeout: vi.fn() });
    first.emit('playingChange', { isPlaying: true });
    session.updateGate(true, true, ['b']);
    expect(first.player.pause).toHaveBeenCalledOnce();
    second.emit('playingChange', { isPlaying: true });
    vi.mocked(second.player.pause).mockClear();
    first.emit('playingChange', { isPlaying: true });
    session.updateGate(true, true, ['a', 'b']);
    expect(second.player.pause).not.toHaveBeenCalled();
    expect(onIntent.mock.calls).toEqual([[true], [false]]);
    session.dispose();
  });

  it('renews a video on replay and evicts the older sibling after the three visible rows recycle', () => {
    const session = new MediaPlaybackSession();
    const rows = ['a', 'b', 'c'].map((id) => {
      const native = nativePlayer();
      const handle = session.attach(native.player, id, 'video', { onTimeout: vi.fn() });
      return { play: () => native.emit('playingChange', { isPlaying: true }), handle, release: vi.fn() };
    });
    const [a, b, c] = rows;
    a.play();
    b.play();
    a.play();
    c.play();
    for (const row of rows) row.handle.detach(row.release);
    expect(b.release).toHaveBeenCalledOnce();
    expectNoCalls({ a: a.release, c: c.release });
    session.dispose();
    expectCalledOnce({ a: a.release, b: b.release, c: c.release });
  });

  it('starts the loading budget when fullscreen opens over an inactive route', () => {
    vi.useFakeTimers();
    const session = new MediaPlaybackSession();
    session.updateGate(false);
    const native = nativePlayer('loading');
    const onTimeout = vi.fn();
    session.attach(native.player, 'opening-fullscreen', 'video', { onTimeout });
    vi.advanceTimersByTime(40_000);
    expect(onTimeout).not.toHaveBeenCalled();
    native.emit('fullscreenChange', { fullscreen: true, active: true });
    vi.advanceTimersByTime(30_000);
    expect(onTimeout).toHaveBeenCalledOnce();
    session.dispose();
  });

  it('pauses playback when fullscreen closes onto an inactive route', () => {
    const session = new MediaPlaybackSession();
    const native = nativePlayer();
    session.attach(native.player, 'closing-fullscreen', 'video', { onTimeout: vi.fn() });
    native.emit('fullscreenChange', { fullscreen: true, active: true });
    native.emit('playWhenReadyChange', { playWhenReady: true });
    session.updateGate(false);
    expect(native.player.pause).not.toHaveBeenCalled();
    native.emit('fullscreenChange', { fullscreen: false });
    expect(native.player.pause).toHaveBeenCalledOnce();
    session.dispose();
  });

  it('counts only active loading time for a handle attached while the route is closed', () => {
    vi.useFakeTimers();
    const session = new MediaPlaybackSession();
    session.updateGate(false);
    const onTimeout = vi.fn();
    const native = nativePlayer('loading');
    session.attach(native.player, 'gate-audio', 'audio', { onTimeout });
    vi.advanceTimersByTime(40_000);
    expect(onTimeout).not.toHaveBeenCalled();
    session.updateGate(true);
    vi.advanceTimersByTime(11_000);
    session.updateGate(false);
    vi.advanceTimersByTime(60_000);
    session.updateGate(true);
    vi.advanceTimersByTime(18_999);
    expect(onTimeout).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onTimeout).toHaveBeenCalledOnce();
    session.dispose();
  });
  it('restores a recycled video position after source preparation and leaves later seeks alone', () => {
    const session = new MediaPlaybackSession();
    session.remember('video', 23);
    const abandoned = nativePlayer('idle');
    const abandonedHandle = session.attach(abandoned.player, 'video', 'video', { onTimeout: vi.fn() });
    abandoned.emit('timeUpdate', { currentTime: 0, bufferedPosition: 0 });
    abandonedHandle.dispose();
    expect(session.position('video')).toBe(23);
    const native = nativePlayer('idle');
    session.attach(native.player, 'video', 'video', { onTimeout: vi.fn() });
    expect(native.player.currentTime).toBe(0);
    native.emit('statusChange', { status: 'readyToPlay' });
    expect(native.player.currentTime).toBe(23);
    native.player.currentTime = 5;
    native.emit('statusChange', { status: 'loading' });
    native.emit('statusChange', { status: 'readyToPlay' });
    expect(native.player.currentTime).toBe(5);
    session.dispose();
  });

  it('keeps the native fullscreen activity playing across the host pause but pauses when fullscreen backgrounds', () => {
    const session = new MediaPlaybackSession();
    const native = nativePlayer();
    session.attach(native.player, 'video', 'video', { onTimeout: vi.fn() });
    native.emit('fullscreenChange', { fullscreen: true, active: true });
    native.emit('playWhenReadyChange', { playWhenReady: true });
    session.updateGate(false);
    expect(native.player.pause).not.toHaveBeenCalled();
    native.emit('fullscreenChange', { fullscreen: true, active: false });
    expect(native.player.pause).toHaveBeenCalledTimes(1);
    native.emit('fullscreenChange', { fullscreen: true, active: true });
    session.updateGate(true);
    expect(native.player.pause).toHaveBeenCalledTimes(1);
    session.dispose();
  });
  it('renews only actual buffer progress after a backwards seek and terminates a later stall', () => {
    vi.useFakeTimers();
    const session = new MediaPlaybackSession();
    const native = nativePlayer();
    const onTimeout = vi.fn();
    const handle = session.attach(native.player, 'video', 'video', { onTimeout });
    handle.intent(true);
    handle.progress(70);
    native.emit('positionDiscontinuity', { currentTime: 5 });
    handle.status('loading');
    handle.progress(5);
    vi.advanceTimersByTime(20_000);
    handle.progress(9);
    vi.advanceTimersByTime(20_000);
    expect(onTimeout).not.toHaveBeenCalled();
    handle.progress(9);
    vi.advanceTimersByTime(10_001);
    expect(onTimeout).toHaveBeenCalledTimes(1);
    expect(native.player.pause).toHaveBeenCalled();
    session.dispose();
  });

  it.each(['audio', 'video'] as const)('renews the %s deadline only on a new high-water mark', (kind) => {
    vi.useFakeTimers();
    const positions = [0, 5, 10];
    for (const first of positions) {
      for (const second of positions) {
        for (const third of positions) {
          const session = new MediaPlaybackSession();
          const native = nativePlayer('loading');
          const onTimeout = vi.fn();
          session.attach(native.player, 'stalled', kind, { onTimeout });
          const samples = [first, second, third];
          for (const [index, bufferedPosition] of samples.entries()) {
            if (index > 0) vi.advanceTimersByTime(10_000);
            native.emit('timeUpdate', { bufferedPosition, currentTime: 0 });
          }
          const lastAdvance = samples.findIndex((value) => value === Math.max(...samples));
          vi.advanceTimersByTime(10_000 * lastAdvance + 9_999);
          expect(onTimeout, samples.join(' → ')).not.toHaveBeenCalled();
          vi.advanceTimersByTime(1);
          expect(onTimeout, samples.join(' → ')).toHaveBeenCalledTimes(1);
          session.dispose();
        }
      }
    }
  });

  it('rejects playback from an inactive route and ignores old callbacks after disposal', () => {
    vi.useFakeTimers();
    const session = new MediaPlaybackSession();
    const native = nativePlayer();
    const onTimeout = vi.fn();
    const handle = session.attach(native.player, 'video', 'video', { onTimeout });
    const staleTime = [...native.listeners.get('timeUpdate')!][0];
    session.updateGate(false);
    native.emit('playWhenReadyChange', { playWhenReady: true });
    expect(native.player.pause).toHaveBeenCalled();
    native.player.currentTime = 12;
    handle.dispose();
    staleTime({ currentTime: 70, bufferedPosition: 90 });
    expect(session.position('video')).toBe(12);
    vi.advanceTimersByTime(60_000);
    expect(onTimeout).not.toHaveBeenCalled();
    session.dispose();
  });
  it('owns each preparation budget across route pause, cancellation and single timeout settlement', () => {
    vi.useFakeTimers();
    const session = new MediaPlaybackSession();
    session.updateGate(false);
    const canceled = vi.fn();
    const completed = vi.fn();
    const cancel = session.prepare('canceled', 'audio', canceled);
    session.prepare('remaining', 'video', completed);
    vi.advanceTimersByTime(60_000);
    expectNoCalls({ canceled, completed });
    session.updateGate(true);
    vi.advanceTimersByTime(29_000);
    cancel();
    cancel();
    session.updateGate(false);
    vi.advanceTimersByTime(60_000);
    expect(completed).not.toHaveBeenCalled();
    session.updateGate(true);
    vi.advanceTimersByTime(30_001);
    expect(canceled).not.toHaveBeenCalled();
    expect(completed).toHaveBeenCalledTimes(1);
    session.updateGate(false);
    session.updateGate(true);
    vi.advanceTimersByTime(60_000);
    expect(completed).toHaveBeenCalledTimes(1);
    session.dispose();
  });

  it.each(['currentTime', 'pause'])('finishes all detachments when the released player throws on %s', (operation) => {
    vi.useFakeTimers();
    const session = new MediaPlaybackSession();
    const first = nativePlayer();
    const handle = session.attach(first.player, 'first', 'video', { onTimeout: vi.fn() });
    if (operation === 'currentTime')
      Object.defineProperty(first.player, 'currentTime', {
        get() {
          throw new Error('released');
        }
      });
    else
      vi.mocked(first.player.pause).mockImplementation(() => {
        throw new Error('released');
      });
    const firstDone = vi.fn();
    first.emit('fullscreenChange', { fullscreen: true });
    handle.detach(firstDone);
    const second = nativePlayer('idle');
    const secondDone = vi.fn();
    const other = session.attach(second.player, 'second', 'video', { onTimeout: vi.fn() });
    second.emit('fullscreenChange', { fullscreen: true });
    other.detach(secondDone);
    expectNoCalls({ firstDone, secondDone });
    session.dispose();
    session.dispose();
    first.emit('fullscreenChange', { fullscreen: false });
    expectCalledOnce({ firstDone, secondDone });
    expect([...first.listeners.values()].every((listeners) => !listeners.size)).toBe(true);
    expect([...second.listeners.values()].every((listeners) => !listeners.size)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
