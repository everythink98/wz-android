import { createDiscourseReadingClock } from '../../../tests/helpers/discourseReadingClock';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QueryClient } from '@tanstack/react-query';
import { createDiscourseReadingRuntime, discourseReadingQueryKey, type ReadingBatch } from './discourseReadingRuntime';
import { readingResumeAnchor } from '@/domain/forum/discourseReading';
import type { LinuxDoReadingRecovery } from '@/domain/session/sessionContracts';

afterEach(() => vi.useRealTimers());

function setup() {
  vi.useFakeTimers();
  const { now, advance } = createDiscourseReadingClock();
  let identity = 'alice';
  const queryClient = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
  const send = vi.fn<(batch: ReadingBatch, scope: string, signal: AbortSignal) => Promise<void>>(async () => undefined);
  const verify = vi.fn<(recovery: LinuxDoReadingRecovery) => void>();
  const runtime = createDiscourseReadingRuntime({
    queryClient,
    scope: () => identity,
    send,
    onVerificationRequired: verify,
    now
  });
  return {
    runtime,
    queryClient,
    send,
    verify,
    advance,
    switchAccount: () => {
      identity = 'bob';
      runtime.sessionChanged();
    }
  };
}

describe('Discourse reading lifecycle', () => {
  it('delivers whole milliseconds while carrying a fractional clock across visibility events', async () => {
    vi.useFakeTimers();
    let time = 0;
    const delivered: ReadingBatch[] = [];
    const queryClient = new QueryClient();
    const runtime = createDiscourseReadingRuntime({
      queryClient,
      scope: () => 'alice',
      now: () => time,
      send: async (batch) => {
        delivered.push(batch);
      }
    });
    try {
      const session = runtime.begin('1');
      session.visible([1]);
      session.active(true);
      time = 1000.25;
      session.visible([1, 2]);
      time = 1000.75;
      session.visible([1]);
      time = 1001.25;
      session.end();
      time += 12_000;
      await vi.advanceTimersByTimeAsync(12_000);
      expect(delivered.map(({ topicTime, timings }) => [topicTime, timings[1]])).toEqual([
        [1000, 1000],
        [1, 1]
      ]);
    } finally {
      runtime.dispose();
      queryClient.clear();
    }
  });
  it('keeps an ended reading session retired when a scope callback ends activation', async () => {
    vi.useFakeTimers();
    const { now, advance } = createDiscourseReadingClock();
    const queryClient = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
    let endOnScope: (() => void) | undefined;
    let sends = 0;
    const runtime = createDiscourseReadingRuntime({
      queryClient,
      now,
      scope: () => {
        const end = endOnScope;
        endOnScope = undefined;
        end?.();
        return 'alice';
      },
      send: async () => {
        sends++;
      }
    });
    try {
      const session = runtime.begin('1');
      session.visible([1]);
      endOnScope = session.end;
      session.active(true);
      expect(vi.getTimerCount()).toBe(0);
      await advance(1000);
      expect(sends).toBe(0);
      expect(runtime.state()).toEqual({});
    } finally {
      runtime.dispose();
      vi.clearAllTimers();
      queryClient.clear();
    }
  });
  it('serializes multi-topic backlogs and discards expired or replaced-account work across repeated slow sends', async () => {
    const { runtime, send, advance, switchAccount, queryClient } = setup();
    let nextSlow: ReturnType<typeof Promise.withResolvers<void>> | undefined;
    let active = 0;
    let peakActive = 0;
    const settled: Promise<unknown>[] = [];
    send.mockImplementation((_batch, _identity, signal) => {
      const slow = nextSlow;
      nextSlow = undefined;
      active++;
      peakActive = Math.max(peakActive, active);
      const abort = () => slow?.reject(new Error('aborted'));
      signal.addEventListener('abort', abort, { once: true });
      const result = (slow?.promise || Promise.resolve()).finally(() => {
        active--;
        signal.removeEventListener('abort', abort);
      });
      settled.push(result.catch(() => undefined));
      return result;
    });
    try {
      for (let round = 0; round < 3; round++) {
        const slow = Promise.withResolvers<void>();
        nextSlow = slow;
        const before = send.mock.calls.length;
        for (let topicIndex = 0; topicIndex < 8; topicIndex++) {
          const session = runtime.begin(`pressure-${round}-${topicIndex}`);
          session.visible([1, 2]);
          session.active(true);
          await advance(topicIndex === 0 ? 65_000 : 1_000);
          session.end();
        }
        expect(send).toHaveBeenCalledTimes(before + 1);
        expect(active).toBe(1);
        expect(vi.getTimerCount()).toBe(0);

        if (round === 0) {
          slow.resolve();
          await advance(1_000);
          const delivered = send.mock.calls.slice(before).map(([batch]) => batch);
          expect(delivered).toHaveLength(10);
          expect(delivered.reduce((sum, batch) => sum + batch.topicTime, 0)).toBe(72_000);
          expect(Math.max(...delivered.map((batch) => batch.topicTime))).toBe(60_000);
          for (let index = 0; index < 8; index++)
            expect(runtime.state()[`pressure-${round}-${index}`].visited).toBe(true);
        } else if (round === 1) {
          runtime.foreground(false);
          await advance(101_000);
          slow.reject(new Error('response lost after an unknown POST outcome'));
          await advance(1_000);
          runtime.foreground(true);
          await advance(1_000);
          expect(send).toHaveBeenCalledTimes(before + 1);
          for (let index = 0; index < 8; index++) {
            expect(runtime.state()[`pressure-${round}-${index}`]).toMatchObject({
              visited: false,
              readPosts: { 1: true, 2: true }
            });
          }
        } else {
          switchAccount();
          await advance(1_000);
          expect(send.mock.calls.at(-1)?.[2].aborted).toBe(true);
          expect(send).toHaveBeenCalledTimes(before + 1);
          expect(runtime.state()).toEqual({});
          const fresh = runtime.begin('fresh-account');
          fresh.visible([1]);
          fresh.active(true);
          await advance(1_000);
          fresh.end();
          expect(send).toHaveBeenCalledTimes(before + 2);
          expect(send.mock.calls.at(-1)?.[1]).toBe('bob');
          expect(Object.keys(runtime.state())).toEqual(['fresh-account']);
          expect(runtime.state()['fresh-account'].visited).toBe(true);
        }
        expect(active).toBe(0);
        expect(peakActive).toBe(1);
        expect(vi.getTimerCount()).toBe(0);
      }
    } finally {
      runtime.dispose();
      await Promise.all(settled);
      queryClient.clear();
    }
  });

  it('honors Retry-After once and cancels the verification wait when backgrounded', async () => {
    const { runtime, send, verify, advance } = setup();
    send.mockRejectedValueOnce({ reason: 'cloudflare', retryAfterMs: 12000 });
    const session = runtime.begin('1');
    session.visible([1]);
    session.active(true);
    await advance(1000);
    const recovery = verify.mock.calls[0][0];
    const pending = recovery.resume();
    expect(await recovery.resume()).toBe('stale');
    await advance(5000);
    expect(send).toHaveBeenCalledTimes(1);
    runtime.setAppActive(false);
    expect(await pending).toBe('stale');
    runtime.setAppActive(true);
    const resumed = recovery.resume();
    await advance(7000);
    expect(await resumed).toBe('completed');
    expect(send).toHaveBeenCalledTimes(2);
    send.mockRejectedValueOnce({ reason: 'cloudflare', status: 403 });
    const next = runtime.begin('2');
    next.visible([4]);
    next.active(true);
    await advance(1000);
    const current = verify.mock.calls.at(-1)![0];
    expect(current).not.toBe(recovery);
    expect(current.isCurrent()).toBe(true);
    expect(recovery.isCurrent()).toBe(false);
    expect(await recovery.resume()).toBe('stale');
    expect(send).toHaveBeenCalledTimes(3);
    expect(await current.resume()).toBe('completed');
    expect(send).toHaveBeenCalledTimes(4);
    runtime.dispose();
  });

  it('pauses immediately for verification and replays only the rejected increment', async () => {
    const { runtime, send, verify, advance } = setup();
    send.mockRejectedValueOnce({ reason: 'cloudflare', status: 403 });
    const session = runtime.begin('1');
    session.visible([1]);
    session.active(true);
    await advance(1000);
    const original = send.mock.calls[0][0];
    expect(verify).toHaveBeenCalledTimes(1);
    session.visible([2]);
    await advance(10000);
    runtime.foreground(false);
    expect(send).toHaveBeenCalledTimes(1);
    expect(runtime.state()['1'].readPosts[2]).toBeUndefined();
    expect(runtime.state()['1'].server.lastReadPostNumber).toBeUndefined();
    expect(await verify.mock.calls[0][0].resume()).toBe('completed');
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][0]).toEqual(original);
    expect(runtime.state()['1'].server.lastReadPostNumber).toBe(1);
    runtime.foreground(true);
    await advance(1000);
    expect(runtime.state()['1'].readPosts[2]).toBe(true);
    runtime.dispose();
  });

  it('waits for another explicit verification after the replay is challenged again', async () => {
    const { runtime, send, verify, advance } = setup();
    send.mockRejectedValue({ reason: 'cloudflare', status: 429 });
    const session = runtime.begin('1');
    session.visible([1]);
    session.active(true);
    await advance(1000);
    const recovery = verify.mock.calls[0][0];
    expect(await recovery.resume()).toBe('verification-required');
    await advance(10000);
    expect(send).toHaveBeenCalledTimes(2);
    expect(verify).toHaveBeenCalledTimes(1);
    runtime.dispose();
  });

  it.each(['cancel', 'expire', 'identity', 'dispose', 'background'] as const)(
    'does not replay invalid or inactive reading: %s',
    async (reason) => {
      const { runtime, send, verify, advance, switchAccount } = setup();
      send.mockRejectedValueOnce({ reason: 'cloudflare' });
      const session = runtime.begin('1');
      session.visible([1]);
      session.active(true);
      await advance(1000);
      const recovery = verify.mock.calls[0][0];
      if (reason === 'cancel') recovery.cancel();
      if (reason === 'expire') await advance(100001);
      if (reason === 'identity') switchAccount();
      if (reason === 'dispose') runtime.dispose();
      if (reason === 'background') runtime.setAppActive(false);
      expect(await recovery.resume()).toBe('stale');
      expect(send).toHaveBeenCalledTimes(1);
      runtime.dispose();
    }
  );

  it('never replays an ambiguous failure after verification', async () => {
    const { runtime, send, verify, advance } = setup();
    send.mockRejectedValueOnce({ reason: 'cloudflare' }).mockRejectedValueOnce(new Error('timeout'));
    const session = runtime.begin('1');
    session.visible([1]);
    session.active(true);
    await advance(1000);
    expect(await verify.mock.calls[0][0].resume()).toBe('failed');
    await advance(10000);
    expect(send).toHaveBeenCalledTimes(2);
    runtime.dispose();
  });
  it('reuses the read-floor map until a new floor is read and preserves earlier snapshots', async () => {
    const { runtime, queryClient, send, advance } = setup();
    send.mockImplementationOnce(() => new Promise<void>(() => undefined));
    const ownKeys = vi.fn((target: Record<number, true>) => Reflect.ownKeys(target));
    const readPosts = new Proxy<Record<number, true>>(
      Object.freeze(Object.fromEntries(Array.from({ length: 10000 }, (_, index) => [index + 1, true as const]))),
      { ownKeys }
    );
    const original = {
      server: { topicId: '1', lastReadPostNumber: 10000, highestPostNumber: 10002 },
      visited: true,
      highestKnown: 10000,
      localVersion: 0,
      requestSequence: 0,
      anchor: { floor: 5000 },
      readPosts
    };
    queryClient.setQueryData(discourseReadingQueryKey('alice'), { '1': original });
    const session = runtime.begin('1');
    session.visible([5000], { floor: 5000 });
    session.active(true);
    ownKeys.mockClear();
    await advance(6000);
    expect(ownKeys).not.toHaveBeenCalled();
    expect(runtime.state()['1']).toBe(original);

    session.visible([5000], { floor: 5000, offset: 20 });
    await advance(1000);
    expect(ownKeys).not.toHaveBeenCalled();
    expect(runtime.state()['1'].readPosts).toBe(readPosts);
    expect(original.anchor).toEqual({ floor: 5000 });

    session.visible([10001, 10002], { floor: 10001 });
    await advance(1000);
    expect(runtime.state()['1'].readPosts).not.toBe(readPosts);
    expect(runtime.state()['1'].readPosts[10001]).toBe(true);
    expect(runtime.state()['1'].readPosts[10002]).toBe(true);
    expect(readPosts[10001]).toBeUndefined();
    expect(readPosts[10002]).toBeUndefined();
    runtime.dispose();
  });

  it('preserves unsent reading against a rollback, then accepts a fresh confirmed rollback', async () => {
    const { runtime, advance } = setup();
    runtime.observe([{ topicId: '1', lastReadPostNumber: 100, highestPostNumber: 200 }], runtime.startRequest());
    const session = runtime.begin('1');
    session.visible([40]);
    session.active(true);
    await advance(2000);
    runtime.observe([{ topicId: '1', lastReadPostNumber: null }], runtime.startRequest());
    expect(readingResumeAnchor(runtime.state()['1'])).toEqual({ floor: 40 });
    session.end();
    await advance(1000);
    runtime.observe([{ topicId: '1', lastReadPostNumber: null }], runtime.startRequest());
    expect(readingResumeAnchor(runtime.state()['1'])).toBeUndefined();
    expect(runtime.state()['1'].visited).toBe(true);
    runtime.dispose();
  });

  it('resumes from foreground without backfilling time and pauses after three minutes without interaction', async () => {
    const { runtime, send, advance } = setup();
    const session = runtime.begin('1');
    session.visible([1]);
    session.active(true);
    await advance(1000);
    runtime.foreground(false);
    await advance(120000);
    runtime.foreground(true);
    await advance(190000);
    session.active(false);
    await advance(1000);
    expect(send.mock.calls.reduce((sum, [batch]) => sum + batch.topicTime, 0)).toBe(180000);
    runtime.dispose();
  });

  it('bounds safe retries by Retry-After and batch age while preserving local reading', async () => {
    const { runtime, send, advance } = setup();
    send.mockRejectedValue(Object.assign(new Error('rate limited'), { safeToRetry: true, retryAfterMs: 120000 }));
    const session = runtime.begin('1');
    session.visible([1]);
    session.active(true);
    await advance(1000);
    session.end();
    await advance(130000);
    expect(send).toHaveBeenCalledTimes(1);
    expect(runtime.state()['1'].readPosts[1]).toBe(true);
    expect(runtime.state()['1'].visited).toBe(false);
    runtime.dispose();
  });

  it('holds every account batch during Retry-After and clears the cooldown when switching accounts', async () => {
    const { runtime, send, advance, switchAccount } = setup();
    send.mockRejectedValueOnce(Object.assign(new Error('rate limited'), { safeToRetry: true, retryAfterMs: 60000 }));
    const session = runtime.begin('1');
    session.visible([1]);
    session.active(true);
    await advance(1000);
    session.visible([2]);
    await advance(5000);
    expect(send).toHaveBeenCalledTimes(1);
    runtime.foreground(false);
    await advance(60000);
    expect(send).toHaveBeenCalledTimes(1);
    runtime.foreground(true);
    await advance(1000);
    expect(send.mock.calls.length).toBeGreaterThan(1);

    send.mockRejectedValueOnce(Object.assign(new Error('rate limited'), { safeToRetry: true, retryAfterMs: 60000 }));
    session.end();
    await advance(1000);
    switchAccount();
    const before = send.mock.calls.length;
    const next = runtime.begin('2');
    next.visible([1]);
    next.active(true);
    await advance(1000);
    expect(send).toHaveBeenCalledTimes(before + 1);
    expect(send.mock.calls.at(-1)?.[1]).toBe('bob');
    runtime.dispose();
  });

  it('keeps newer batches independent when an unsent failure has no Retry-After', async () => {
    const { runtime, send, advance } = setup();
    send.mockRejectedValueOnce(Object.assign(new Error('not sent'), { safeToRetry: true }));
    const first = runtime.begin('1');
    first.visible([1]);
    first.active(true);
    await advance(1000);
    first.end();
    const next = runtime.begin('2');
    next.visible([1]);
    next.active(true);
    await advance(1000);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][0].topicId).toBe('2');
    runtime.dispose();
  });

  it('keeps the last viewport after acknowledgement and ignores an older response', async () => {
    const { runtime, advance } = setup();
    runtime.observe([{ topicId: '1', lastReadPostNumber: 100, highestPostNumber: 200 }], runtime.startRequest());
    const old = runtime.startRequest();
    const session = runtime.begin('1');
    session.visible([40], { floor: 40, rowKey: 'reply:40', offset: 12 });
    session.active(true);
    await advance(2000);
    session.end();
    runtime.observe([{ topicId: '1', lastReadPostNumber: 20 }], old);
    expect(readingResumeAnchor(runtime.state()['1'])).toEqual({ floor: 40, rowKey: 'reply:40', offset: 12 });
    expect(runtime.state()['1'].server.lastReadPostNumber).toBe(100);
    runtime.observe([{ topicId: '1', lastReadPostNumber: 180 }], runtime.startRequest());
    expect(readingResumeAnchor(runtime.state()['1'])).toEqual({ floor: 181 });
    const newer = runtime.state()['1'];
    runtime.observe(
      [
        { topicId: '1', lastReadPostNumber: 20 },
        { topicId: '2', lastReadPostNumber: 7 }
      ],
      old
    );
    expect(runtime.state()['1']).toBe(newer);
    expect(runtime.state()['2'].server.lastReadPostNumber).toBe(7);
    runtime.dispose();
  });

  it('counts visible floors once and retains new time collected during an in-flight batch', async () => {
    const { runtime, send, advance } = setup();
    let complete!: () => void;
    send.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          complete = resolve;
        })
    );
    const session = runtime.begin('1');
    session.visible([1, 1, 100], { floor: 100 });
    session.active(true);
    await advance(1000);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toMatchObject({ topicTime: 1000, timings: { 1: 1000, 100: 1000 } });
    await advance(10000);
    complete();
    await advance(1000);
    session.end();
    await advance(1000);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][0]).toMatchObject({ topicTime: 11000, timings: { 1: 11000, 100: 11000 } });
    expect(runtime.state()['1'].readPosts[50]).toBeUndefined();
    runtime.dispose();
  });

  it('does not count brief visibility, background time, or a previous account', async () => {
    const { runtime, send, advance, switchAccount } = setup();
    const session = runtime.begin('1');
    session.visible([1]);
    session.active(true);
    await advance(500);
    session.visible([]);
    await advance(1000);
    expect(send).not.toHaveBeenCalled();
    session.visible([4]);
    await advance(1000);
    session.visible([5]);
    await advance(4000);
    expect(send).toHaveBeenCalledTimes(1);
    await advance(1000);
    expect(send).toHaveBeenCalledTimes(2);
    runtime.foreground(false);
    const before = send.mock.calls.length;
    await advance(10000);
    expect(send).toHaveBeenCalledTimes(before);
    switchAccount();
    runtime.foreground(true);
    await advance(2000);
    expect(runtime.state()).toEqual({});
    expect(send).toHaveBeenCalledTimes(before);
    runtime.dispose();
  });

  it('does not retry an ambiguous failure and never exceeds the server batch ceiling', async () => {
    const { runtime, send, advance } = setup();
    send.mockRejectedValueOnce(new Error('response lost'));
    const session = runtime.begin('1');
    session.visible([1]);
    session.active(true);
    await advance(65000);
    session.end();
    await advance(1000);
    expect(send.mock.calls.every(([batch]) => batch.topicTime <= 60000 && batch.timings[1] <= 60000)).toBe(true);
    expect(send.mock.calls.filter(([batch]) => batch.topicTime === 1000)).toHaveLength(1);
    expect(runtime.state()['1'].visited).toBe(true);
    runtime.dispose();
  });
});
