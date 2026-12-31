import { createDiscourseReadingClock } from '../../tests/helpers/discourseReadingClock';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { createDiscourseReadingRuntime, type ReadingBatch } from './discourseReadingRuntime';
import { discourseReadingQueryKey, discourseVisitedQueryOptions } from '@/platform/query/discourseReading';
import { readingResumeAnchor, type DiscourseReadingState } from '@/domain/forum/discourseReading';
import type { LinuxDoReadingRecovery } from '@/domain/session/sessionContracts';
import type { ReadingAnchor } from '@/domain/forum/models';

function setup(settled?: Promise<unknown>[], getReadingOrigin?: () => object | null) {
  vi.useFakeTimers();
  const { now, advance } = createDiscourseReadingClock();
  let identity = 'alice';
  const queryClient = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
  const send = vi.fn<Parameters<typeof createDiscourseReadingRuntime>[0]['send']>(async () => undefined);
  const verify = vi.fn<(recovery: LinuxDoReadingRecovery) => void>();
  const runtime = createDiscourseReadingRuntime({
    queryClient,
    scope: () => identity,
    send,
    onVerificationRequired: verify,
    getReadingOrigin,
    now
  });
  onTestFinished(async () => {
    runtime.dispose();
    if (settled) await Promise.all(settled);
    queryClient.clear();
    vi.useRealTimers();
  });
  function start(topic = '1', floors = [1], anchor?: ReadingAnchor) {
    const session = runtime.begin(topic);
    session.visible(floors, anchor);
    session.active(true);
    return session;
  }
  return {
    runtime,
    start,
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
      onVerificationRequired: () => undefined,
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
      vi.useRealTimers();
    }
  });
  it('keeps an ended reading session retired when a scope callback ends activation', async () => {
    vi.useFakeTimers();
    const { now, advance } = createDiscourseReadingClock();
    const queryClient = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
    let endOnScope: (() => void) | undefined;
    let sends = 0;
    const runtime = createDiscourseReadingRuntime({
      onVerificationRequired: () => undefined,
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
      vi.useRealTimers();
    }
  });
  it('serializes multi-topic backlogs and discards expired or replaced-account work across repeated slow sends', async () => {
    const settled: Promise<unknown>[] = [];
    const { start, runtime, send, advance, switchAccount } = setup(settled);
    let nextSlow: ReturnType<typeof Promise.withResolvers<void>> | undefined;
    let active = 0;
    let peakActive = 0;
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
    for (let round = 0; round < 3; round++) {
      const slow = Promise.withResolvers<void>();
      nextSlow = slow;
      const before = send.mock.calls.length;
      for (let topicIndex = 0; topicIndex < 8; topicIndex++) {
        const session = start(`pressure-${round}-${topicIndex}`, [1, 2]);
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
        const fresh = start('fresh-account');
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
  });

  it('honors Retry-After once and cancels the verification wait when backgrounded', async () => {
    const { start, runtime, send, verify, advance } = setup();
    send.mockRejectedValueOnce({ reason: 'cloudflare', retryAfterMs: 12000 });
    start();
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
    start('2', [4]);
    await advance(1000);
    const current = verify.mock.calls.at(-1)![0];
    expect(current).not.toBe(recovery);
    expect(current.isCurrent()).toBe(true);
    expect(recovery.isCurrent()).toBe(false);
    expect(await recovery.resume()).toBe('stale');
    expect(send).toHaveBeenCalledTimes(3);
    expect(await current.resume()).toBe('completed');
    expect(send).toHaveBeenCalledTimes(4);
  });

  it('retires a retained topic while waiting to resume and honors the account cooldown for the next one', async () => {
    const { start, send, verify, advance, runtime } = setup();
    send.mockRejectedValueOnce({ reason: 'cloudflare', retryAfterMs: 5000 });
    const retained = start();
    await advance(1000);
    const recovery = verify.mock.calls[0][0];
    const pending = recovery.resume();
    retained.active(false);
    start('2');
    expect(await pending).toBe('stale');
    expect(recovery.isCurrent()).toBe(false);
    await advance(4000);
    expect(runtime.state()['2'].readPosts[1]).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    await advance(1000);
    expect(send.mock.calls.map(([batch]) => batch.topicId)).toEqual(['1', '2']);
    expect(await recovery.resume()).toBe('stale');
  });

  it('keeps a challenge through the handoff between the list and preview of the same visit', async () => {
    const { start, send, verify, advance } = setup();
    const pending = Promise.withResolvers<void>();
    send.mockReturnValueOnce(pending.promise);
    const list = start();
    await advance(1000);
    list.active(false);
    const preview = start('1', [2]);
    pending.reject({ reason: 'cloudflare' });
    await advance(1);
    const recovery = verify.mock.calls[0][0];
    preview.end();
    list.active(true);
    expect(recovery.isCurrent()).toBe(true);
    expect(await recovery.resume()).toBe('completed');
    expect(send.mock.calls.map(([batch]) => batch.timings)).toEqual([{ 1: 1000 }, { 1: 1000 }]);
  });

  it.each([false, true])('keeps local position after closing verification (blocked again: %s)', async (again) => {
    const { runtime, start, send, verify, advance } = setup();
    send.mockRejectedValue({ reason: 'cloudflare', status: 403 });
    const visit = start('1', [11]);
    await advance(1000);
    const request = verify.mock.calls[0][0];
    runtime.foreground(false);
    if (again) expect(await request.resume()).toBe('verification-required');
    request.cancel();
    visit.visible([22], { floor: 22, rowKey: 'reply-22', offset: 18 });
    await advance(4000);
    const current = () => runtime.state()['1'];
    expect(readingResumeAnchor(current())).toEqual({ floor: 11 });
    runtime.foreground(true);
    await advance(1000);
    expect(readingResumeAnchor(current())).toEqual({ floor: 22, rowKey: 'reply-22', offset: 18 });
    const earlier = runtime.startRequest();
    visit.visible([15]);
    await advance(120000);
    runtime.observe([{ topicId: '1', lastReadPostNumber: 12 }], earlier);
    expect(readingResumeAnchor(current())).toEqual({ floor: 15 });
    expect(current().readPosts[22]).toBeUndefined();
    expect(current().highestKnown).toBe(11);
    expect(send).toHaveBeenCalledTimes(again ? 2 : 1);
    expect(verify).toHaveBeenCalledTimes(1);
    runtime.capturePausedVerification()!();
    visit.visible([33]);
    await advance(1000);
    expect(send.mock.calls.at(-1)![0].timings).toEqual({ 33: 1000 });
  });

  it('keeps the same visit paused across preview samplers and waits for the next published route', async () => {
    let route: object | null = {};
    const { runtime, start, send, verify, advance } = setup(undefined, () => route);
    send.mockRejectedValueOnce({ reason: 'cloudflare' });
    const first = start();
    await advance(1000);
    verify.mock.calls[0][0].cancel();
    first.active(false);
    const preview = start('1', [2]);
    await advance(62000);
    preview.end();
    first.active(true);
    await advance(2000);
    expect(send).toHaveBeenCalledTimes(1);
    first.end();
    route = null;
    start('1', [3]);
    await advance(2000);
    expect(send).toHaveBeenCalledTimes(1);
    route = {};
    runtime.sessionChanged();
    await advance(1000);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('pauses immediately for verification and replays only the rejected increment', async () => {
    const { start, runtime, send, verify, advance } = setup();
    send.mockRejectedValueOnce({ reason: 'cloudflare', status: 403 });
    const session = start();
    await advance(1000);
    const original = structuredClone(send.mock.calls[0][0]);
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
  });

  it('waits for another explicit verification after the replay is challenged again', async () => {
    const { start, send, verify, advance } = setup();
    send.mockRejectedValue({ reason: 'cloudflare', status: 429 });
    start();
    await advance(1000);
    const recovery = verify.mock.calls[0][0];
    expect(await recovery.resume()).toBe('verification-required');
    await advance(10000);
    expect(send).toHaveBeenCalledTimes(2);
    expect(verify).toHaveBeenCalledTimes(1);
  });

  it('never replays an ambiguous failure after verification', async () => {
    const { start, send, verify, advance } = setup();
    send.mockRejectedValueOnce({ reason: 'cloudflare' }).mockRejectedValueOnce(new Error('timeout'));
    start();
    await advance(1000);
    expect(await verify.mock.calls[0][0].resume()).toBe('failed');
    await advance(10000);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('keeps an already posted recovery retired if the app backgrounds before its receipt', async () => {
    const { start, runtime, advance, send, verify } = setup();
    const receipt = Promise.withResolvers<void>();
    send.mockRejectedValueOnce({ reason: 'cloudflare' }).mockImplementationOnce((_, __, ___, context) => {
      context.beforePost();
      return receipt.promise;
    });
    start();
    await advance(1000);
    const recovery = verify.mock.calls[0][0];
    const posted = recovery.resume();
    runtime.setAppActive(false);
    receipt.reject(new Error('receipt lost'));
    await posted;
    runtime.setAppActive(true);
    expect(await recovery.resume()).toBe('stale');
    expect(send).toHaveBeenCalledTimes(2);
  });
  it('shares badges across anchor updates without reading 9999 unrelated topics', async () => {
    const { start, runtime, queryClient, advance } = setup();
    const key = discourseReadingQueryKey('alice');
    let unrelatedReads = 0;
    const snapshot: DiscourseReadingState = Object.fromEntries(
      Array.from({ length: 10000 }, (_, index) => {
        const topicId = String(index + 1);
        return [
          topicId,
          {
            server: { topicId, lastReadPostNumber: 1, highestPostNumber: 2 },
            get visited() {
              if (index) unrelatedReads++;
              return true;
            },
            highestKnown: 1,
            localVersion: 0,
            requestSequence: 0,
            anchor: { floor: 1, offset: 0 },
            readPosts: { 1: true }
          }
        ] as const;
      })
    );
    queryClient.setQueryData(key, snapshot);
    const app = new QueryObserver(queryClient, discourseVisitedQueryOptions('alice'));
    const feed = new QueryObserver(queryClient, discourseVisitedQueryOptions('alice'));
    const stopApp = app.subscribe(() => undefined);
    const stopFeed = feed.subscribe(() => undefined);
    try {
      const initial = app.getCurrentResult().data!;
      expect(feed.getCurrentResult().data).toBe(initial);
      expect(initial.visited.has('1')).toBe(true);
      expect(initial.hasNewReplies.has('1')).toBe(true);
      expect(unrelatedReads).toBe(9999);
      unrelatedReads = 0;
      const session = start('1', [1], { floor: 1, offset: 20 });
      await advance(1000);
      expect(runtime.state()['1'].anchor?.offset).toBe(20);
      expect(snapshot['1'].anchor?.offset).toBe(0);
      expect(app.getCurrentResult().data).toBe(initial);
      expect(feed.getCurrentResult().data).toBe(initial);
      session.visible([2]);
      await advance(1000);
      const updated = app.getCurrentResult().data!;
      expect(updated.visited).toBe(initial.visited);
      expect(updated.hasNewReplies.has('1')).toBe(false);
      expect(initial.hasNewReplies.has('1')).toBe(true);
      expect(feed.getCurrentResult().data).toBe(updated);
      expect(unrelatedReads).toBe(0);
    } finally {
      stopFeed();
      stopApp();
    }
  });

  it('rebuilds badges for external query writes and isolates a replacement account', () => {
    const { runtime, queryClient, switchAccount } = setup();
    const key = discourseReadingQueryKey('alice');
    runtime.observe([{ topicId: '1', lastReadPostNumber: 1 }], runtime.startRequest());
    const observer = new QueryObserver(queryClient, discourseVisitedQueryOptions('alice'));
    const stop = observer.subscribe(() => undefined);
    try {
      const initial = observer.getCurrentResult().data!;
      const entry = runtime.state()['1'];
      queryClient.setQueryData(key, { '1': { ...entry, anchor: { floor: 1, offset: 10 } } });
      expect(observer.getCurrentResult().data).toBe(initial);
      queryClient.setQueryData(key, { '2': { ...entry, server: { ...entry.server, topicId: '2' } } });
      expect([...observer.getCurrentResult().data!.visited]).toEqual(['2']);
      switchAccount();
      observer.setOptions(discourseVisitedQueryOptions('bob'));
      expect(observer.getCurrentResult().data).toBeUndefined();
      runtime.observe([{ topicId: '1', lastReadPostNumber: 0 }], runtime.startRequest());
      expect(observer.getCurrentResult().data).toEqual({ visited: new Set(), hasNewReplies: new Set() });
      expect(initial.visited.has('1')).toBe(true);
    } finally {
      stop();
    }
  });

  it('preserves unsent reading against a rollback, then accepts a fresh confirmed rollback', async () => {
    const { start, runtime, advance } = setup();
    runtime.observe([{ topicId: '1', lastReadPostNumber: 100, highestPostNumber: 200 }], runtime.startRequest());
    const session = start('1', [40]);
    await advance(2000);
    runtime.observe([{ topicId: '1', lastReadPostNumber: null }], runtime.startRequest());
    expect(readingResumeAnchor(runtime.state()['1'])).toEqual({ floor: 40 });
    session.end();
    await advance(1000);
    runtime.observe([{ topicId: '1', lastReadPostNumber: null }], runtime.startRequest());
    expect(readingResumeAnchor(runtime.state()['1'])).toBeUndefined();
    expect(runtime.state()['1'].visited).toBe(true);
  });

  it('keeps the visible resume position after the floor timing cap without sending excess time', async () => {
    const { start, runtime, send, advance } = setup();
    const session = start();
    const resume = () => readingResumeAnchor(runtime.state()['1']);
    for (let minute = 0; minute < 6; minute++) {
      session.interact();
      await advance(60000);
    }
    const lower = { floor: 1, rowKey: 'opening', offset: 361 };
    session.visible([1], lower);
    await advance(1000);
    expect(resume()).toEqual(lower);
    session.visible([1, 2], lower);
    await advance(1000);
    expect(resume()).toEqual(lower);
    session.visible([2]);
    await advance(1000);
    expect(resume()).toEqual({ floor: 2 });
    session.visible([1], lower);
    await advance(500);
    expect(resume()).toEqual({ floor: 2 });
    await advance(500);
    expect(resume()).toEqual(lower);
    session.end();
    await advance(1);
    const sent = send.mock.calls.map(([batch]) => batch);
    expect(sent.reduce((sum, batch) => sum + (batch.timings[1] || 0), 0)).toBe(360000);
    expect(sent.reduce((sum, batch) => sum + (batch.timings[2] || 0), 0)).toBe(2000);
    expect(sent.reduce((sum, batch) => sum + batch.topicTime, 0)).toBe(362000);
  });

  it('bounds safe retries by Retry-After and batch age while preserving local reading', async () => {
    const { start, runtime, send, advance } = setup();
    send.mockRejectedValue(Object.assign(new Error('rate limited'), { safeToRetry: true, retryAfterMs: 120000 }));
    const session = start();
    await advance(1000);
    session.end();
    await advance(130000);
    expect(send).toHaveBeenCalledTimes(1);
    expect(runtime.state()['1'].readPosts[1]).toBe(true);
    expect(runtime.state()['1'].visited).toBe(false);
  });

  it('holds every account batch during Retry-After and clears the cooldown when switching accounts', async () => {
    const { start, runtime, send, advance, switchAccount } = setup();
    send.mockRejectedValueOnce(Object.assign(new Error('rate limited'), { safeToRetry: true, retryAfterMs: 60000 }));
    const session = start();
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
    start('2');
    await advance(1000);
    expect(send).toHaveBeenCalledTimes(before + 1);
    expect(send.mock.calls.at(-1)?.[1]).toBe('bob');
  });

  it('keeps the last viewport after acknowledgement and ignores an older response', async () => {
    const { start, runtime, advance } = setup();
    runtime.observe([{ topicId: '1', lastReadPostNumber: 100, highestPostNumber: 200 }], runtime.startRequest());
    const old = runtime.startRequest();
    const session = start('1', [40], { floor: 40, rowKey: 'reply:40', offset: 12 });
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
  });

  it('ignores a successful late receipt when another account reads the same topic', async () => {
    const { start, runtime, send, advance, switchAccount } = setup();
    const pending = Promise.withResolvers<void>();
    send.mockReturnValueOnce(pending.promise);
    start('1', [40]);
    await advance(1000);
    expect(send).toHaveBeenCalledTimes(1);
    switchAccount();
    runtime.observe([{ topicId: '1', lastReadPostNumber: 2 }], runtime.startRequest());
    pending.resolve();
    await advance(1);
    expect(runtime.state()['1'].server.lastReadPostNumber).toBe(2);
  });

  it('counts visible floors once and retains new time collected during an in-flight batch', async () => {
    const { start, runtime, send, advance } = setup();
    const pending = Promise.withResolvers<void>();
    send.mockReturnValueOnce(pending.promise);
    const session = start('1', [1, 1, 100], { floor: 100 });
    await advance(1000);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toMatchObject({ topicTime: 1000, timings: { 1: 1000, 100: 1000 } });
    await advance(10000);
    pending.resolve();
    await advance(1000);
    session.end();
    await advance(1000);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][0]).toMatchObject({ topicTime: 11000, timings: { 1: 11000, 100: 11000 } });
    expect(runtime.state()['1'].readPosts[50]).toBeUndefined();
  });

  it('does not count brief visibility, background time, or a previous account', async () => {
    const { start, runtime, send, advance, switchAccount } = setup();
    const session = start();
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
  });

  it('does not retry an ambiguous failure and never exceeds the server batch ceiling', async () => {
    const { start, runtime, send, advance } = setup();
    send.mockRejectedValueOnce(new Error('response lost'));
    const session = start();
    await advance(65000);
    session.end();
    await advance(1000);
    expect(send.mock.calls.every(([batch]) => batch.topicTime <= 60000 && batch.timings[1] <= 60000)).toBe(true);
    expect(send.mock.calls.filter(([batch]) => batch.topicTime === 1000)).toHaveLength(1);
    expect(runtime.state()['1'].visited).toBe(true);
  });
});
