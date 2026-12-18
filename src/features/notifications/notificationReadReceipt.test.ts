import { describe, expect, it, vi } from 'vitest';
import { QueryClient } from '@tanstack/react-query';
import { forumWriteReceiptKeys } from '@/platform/query/serverState';
import { createNotificationReadReceipt } from './notificationReadReceipt';

const key = forumWriteReceiptKeys.notificationRead('nodeseek', {
  identityKey: 'nodeseek:7',
  sessionEpoch: 0,
  targetKey: 'conversation:9'
});
const receiptForView = (client = new QueryClient()) => createNotificationReadReceipt(client, key);

it('only schedules newly arrived private message IDs after a dispatched receipt is canceled', () => {
  const client = new QueryClient();
  const owner = receiptForView(client);
  const receipt = receiptForView(client);
  const first = owner.begin()!;
  owner.select(first, ['10'], false);
  first.dispatch.mayHaveSent = true;
  receipt.cancel();
  expect(owner.owns(first)).toBe(true);
  owner.cancel();
  expect(receipt.canMarkAutomatically(['10'])).toBe(false);
  expect(receipt.canMarkAutomatically(['10', '11'])).toBe(true);
  const next = receipt.begin()!;
  expect(receipt.select(next, ['10', '11'], false)).toEqual(['11']);
  receipt.completed(next, { confirmed: true }, ['10', '11']);
  expect(receipt.phase).toBe('retryable');
  expect(receipt.select(receipt.begin()!, ['10', '11'], true)).toEqual(['10']);
});

it('does not restore a cleared session receipt when the earlier view settles or cancels', () => {
  const client = new QueryClient();
  const owner = receiptForView(client);
  const attempt = owner.begin()!;
  attempt.dispatch.mayHaveSent = true;
  client.clear();
  owner.completed(attempt, { confirmed: true });
  owner.cancel();
  expect(receiptForView(client).phase).toBe('idle');
  expect(client.getQueryData(key)).toBeUndefined();
});

describe('private-topic read receipt', () => {
  it.each([
    { result: 'lost', sent: true, confirmed: false, time: 1050 },
    { result: 'unconfirmed', sent: true, confirmed: false, time: 1050 },
    { result: 'confirmed', sent: true, confirmed: true, time: 1050 },
    { result: 'preflight failed', sent: false, confirmed: false, time: 2050 },
    { result: 'already read on preflight', sent: false, confirmed: true, time: 2050 }
  ])('accounts for only the dispatched time after a $result response', ({ result, sent, confirmed, time }) => {
    const receipt = receiptForView();
    receipt.observePrivatePosts([2], 0);
    const attempt = receipt.begin(receipt.privateTopicTimings(1, 1000))!;
    attempt.dispatch.mayHaveSent = sent;
    receipt.observePrivatePosts([3], 1050);
    if (result === 'lost' || result === 'preflight failed') receipt.failed(attempt);
    else receipt.completed(attempt, { confirmed });
    expect(receipt.phase).toBe(confirmed ? 'confirmed' : 'retryable');
    expect(receipt.privateTopicTimings(2, 2050)).toEqual({ topicTime: time, timings: { 3: 1000 } });
  });

  it.each([false, true])('keeps new dwell intact after canceling a private read (dispatched %s)', (sent) => {
    const receipt = receiptForView();
    receipt.observePrivatePosts([2], 0);
    const attempt = receipt.begin(receipt.privateTopicTimings(1, 1000))!;
    attempt.dispatch.mayHaveSent = sent;
    receipt.cancel();
    expect(receipt.phase).toBe(sent ? 'retryable' : 'idle');
    receipt.observePrivatePosts([2], 2000);
    expect(receipt.privateTopicTimings(1, 3000)).toEqual({ topicTime: 1000, timings: { 2: 1000 } });
  });

  it.each(['failed', 'canceled', 'unconfirmed'] as const)(
    'keeps newer server progress if the old private write is %s',
    (outcome) => {
      const client = new QueryClient();
      const first = receiptForView(client);
      const other = receiptForView(client);
      first.observePrivatePosts([2], 0);
      const request = first.begin(first.privateTopicTimings(1, 1000))!;
      request.dispatch.mayHaveSent = true;
      other.schedulePrivateRead(3, vi.fn());
      if (outcome === 'failed') first.failed(request);
      else if (outcome === 'canceled') first.cancel();
      else first.completed(request, { confirmed: false });
      expect(other.phase).toBe('confirmed');
      other.observePrivatePosts([2, 3, 4], 0);
      expect(other.privateTopicTimings(1, 1000)?.timings).toEqual({ 4: 1000 });
    }
  );

  it('schedules fresh higher floors without automatically replaying the lost timing', () => {
    vi.useFakeTimers();
    const receipt = receiptForView();
    const ready = vi.fn();
    try {
      receipt.observePrivatePosts([2], performance.now());
      vi.advanceTimersByTime(1000);
      const first = receipt.begin(receipt.privateTopicTimings(1, performance.now()))!;
      receipt.failed(first);
      receipt.observePrivatePosts([2, 3], performance.now());
      receipt.schedulePrivateRead(1, ready);
      vi.advanceTimersByTime(1000);
      expect(ready).toHaveBeenCalledTimes(1);
      expect(ready.mock.calls[0]?.[0].timings).toEqual({ 3: 1000 });
    } finally {
      receipt.cancel();
      vi.useRealTimers();
    }
  });

  it('shares confirmed floors across mounts without sharing unfinished viewport time', () => {
    const client = new QueryClient();
    const first = receiptForView(client);
    first.observePrivatePosts([2], 0);
    const request = first.begin(first.privateTopicTimings(1, 1000))!;
    first.completed(request, { confirmed: true });
    first.observePrivatePosts([3], 1000);
    first.observePrivatePosts([], 1700);
    first.cancel();
    const next = receiptForView(client);
    next.observePrivatePosts([2, 3], 2000);
    expect(next.privateTopicTimings(1, 2500)).toBeUndefined();
    expect(next.privateTopicTimings(1, 3000)).toEqual({ topicTime: 1000, timings: { 3: 1000 } });
  });

  it.each([4000, 4999, 5001, 7965])('counts only new dwell for manual retry after refocus at %i ms', (at) => {
    vi.useFakeTimers();
    const receipt = receiptForView();
    const automatic = vi.fn();
    try {
      receipt.observePrivatePosts([2], performance.now());
      vi.advanceTimersByTime(1000);
      const first = receipt.begin(receipt.privateTopicTimings(1, performance.now()))!;
      receipt.failed(first);
      receipt.cancel();
      vi.advanceTimersByTime(at - performance.now());
      receipt.observePrivatePosts([2], performance.now());
      receipt.schedulePrivateRead(1, automatic);
      vi.advanceTimersByTime(999);
      expect(receipt.privateTopicTimings(1, performance.now())).toBeUndefined();
      vi.advanceTimersByTime(1);
      expect(receipt.privateTopicTimings(1, performance.now())).toEqual({ topicTime: 1000, timings: { 2: 1000 } });
      expect(automatic).not.toHaveBeenCalled();
    } finally {
      receipt.cancel();
      vi.useRealTimers();
    }
  });

  it('excludes time while reading is unavailable and resumes from the last visible dwell', () => {
    vi.useFakeTimers();
    const receipt = receiptForView();
    const ready = vi.fn();
    try {
      receipt.observePrivatePosts([2], performance.now());
      receipt.schedulePrivateRead(1, ready);
      vi.advanceTimersByTime(400);
      receipt.stopPrivateReading();
      vi.advanceTimersByTime(3000);
      receipt.schedulePrivateRead(1, ready);
      expect(ready).not.toHaveBeenCalled();
      receipt.observePrivatePosts([2], performance.now());
      receipt.schedulePrivateRead(1, ready);
      vi.advanceTimersByTime(599);
      expect(ready).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(ready).toHaveBeenCalledTimes(1);
    } finally {
      receipt.cancel();
      vi.useRealTimers();
    }
  });

  it('sleeps until an unread floor is due and has no wakeup when hidden, pending or already read', () => {
    vi.useFakeTimers();
    const receipt = receiptForView();
    const ready = vi.fn();
    const see = (floors: number[]) => {
      receipt.observePrivatePosts(floors, performance.now());
      receipt.schedulePrivateRead(1, ready);
    };
    try {
      see([1]);
      expect(vi.getTimerCount()).toBe(0);
      see([2]);
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(400);
      see([]);
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(3000);
      see([2]);
      vi.advanceTimersByTime(599);
      expect(ready).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(ready).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
      const attempt = receipt.begin(receipt.privateTopicTimings(1))!;
      see([3]);
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(1200);
      receipt.completed(attempt, { confirmed: true, remainingUnread: true });
      expect(ready).toHaveBeenCalledTimes(2);
      const next = receipt.begin(receipt.privateTopicTimings(1))!;
      receipt.failed(next);
      see([3]);
      expect(vi.getTimerCount()).toBe(0);
      expect(ready).toHaveBeenCalledTimes(2);
    } finally {
      receipt.cancel();
      vi.useRealTimers();
    }
  });

  it('records dwell only on visible unread floors of the current visit', () => {
    const receipt = receiptForView();
    receipt.observePrivatePosts([5], 100);
    receipt.observePrivatePosts([], 900);
    receipt.observePrivatePosts([6, 7], 1100);
    receipt.observePrivatePosts([7], 1850);
    expect(receipt.privateTopicTimings(5)).toBeUndefined();
    receipt.observePrivatePosts([], 2400);

    expect(receipt.privateTopicTimings(5)).toEqual({ topicTime: 2100, timings: { 7: 1300 } });
    expect(receipt.privateTopicTimings(7)).toBeUndefined();
    receipt.cancel();
    expect(receipt.privateTopicTimings(5)).toBeUndefined();
  });

  it('continues after a confirmed partial receipt without reporting the earlier floor or time again', () => {
    const receipt = receiptForView();
    receipt.observePrivatePosts([2], 0);
    receipt.observePrivatePosts([2, 3], 600);
    receipt.observePrivatePosts([3], 1100);
    const first = receipt.privateTopicTimings(1);
    expect(first).toEqual({ topicTime: 1100, timings: { 2: 1100 } });
    const attempt = receipt.begin(first)!;
    attempt.dispatch.mayHaveSent = true;
    receipt.observePrivatePosts([3], 1700);
    receipt.completed(attempt, { confirmed: true, remainingUnread: true });
    expect(receipt.phase).toBe('confirmed');
    expect(receipt.privateTopicTimings(1)).toEqual({ topicTime: 600, timings: { 3: 600 } });
    const next = receipt.begin(receipt.privateTopicTimings(1))!;
    receipt.failed(next);
    expect(receipt.phase).toBe('retryable');
  });
});
