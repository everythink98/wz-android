import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { QueryClient } from '@tanstack/react-query';
import { endForumWrites, forumWrites } from '@/forum/forumWrites';
import { createNotificationReadReceipt } from './notificationReadReceipt';

const receiptForView = (client = new QueryClient()) =>
  createNotificationReadReceipt(
    forumWrites(client, { source: 'nodeseek', identityKey: 'nodeseek:7', sessionEpoch: 0 }),
    'conversation:9'
  );

function timedReceipt() {
  vi.useFakeTimers();
  const receipt = receiptForView();
  onTestFinished(() => {
    receipt.cancel();
    vi.useRealTimers();
  });
  return receipt;
}

it('does not restore a cleared session receipt when the earlier view settles or cancels', () => {
  const client = new QueryClient();
  const owner = receiptForView(client);
  const attempt = owner.begin()!;
  attempt.dispatch.mayHaveSent = true;
  client.clear();
  expect(receiptForView(client).begin()).toBeNull();
  endForumWrites(client, 'nodeseek');
  owner.completed(attempt, { confirmed: true });
  owner.cancel();
  expect(receiptForView(client).phase).toBe('idle');
  expect(owner.begin()).toBeNull();
  expect(owner.canMarkAutomatically()).toBe(false);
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
    receipt.observePrivatePosts([2], 0.5);
    expect(receipt.privateTopicTimings(1, 1000.25)).toBeUndefined();
    const first = receipt.privateTopicTimings(1, 1001.25);
    expect(first).toEqual({ topicTime: 1000, timings: { 2: 1000 } });
    const attempt = receipt.begin(first)!;
    attempt.dispatch.mayHaveSent = sent;
    receipt.observePrivatePosts([3], 1050.75);
    if (result === 'lost' || result === 'preflight failed') receipt.failed(attempt);
    else receipt.completed(attempt, { confirmed });
    expect(receipt.phase).toBe(confirmed ? 'confirmed' : 'retryable');
    expect(receipt.privateTopicTimings(2, 2050.75)).toEqual({ topicTime: time, timings: { 3: 1000 } });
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

  it('excludes time while reading is unavailable and resumes from the last visible dwell', () => {
    const receipt = timedReceipt();
    const ready = vi.fn();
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
  });

  it('sleeps until an unread floor is due and has no wakeup when hidden, pending or already read', () => {
    const receipt = timedReceipt();
    const ready = vi.fn();
    const see = (floors: number[]) => {
      receipt.observePrivatePosts(floors, performance.now());
      receipt.schedulePrivateRead(1, ready);
    };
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

  it('waits for a whole unsent millisecond after a confirmed partial receipt on overlapping floors', () => {
    const receipt = timedReceipt();
    const start = performance.now();
    const ready = vi.fn();
    receipt.observePrivatePosts([2], start + 0.5);
    receipt.observePrivatePosts([2, 3], start + 1);
    const first = receipt.privateTopicTimings(1, start + 1000.75);
    expect(first).toEqual({ topicTime: 1000, timings: { 2: 1000 } });
    const attempt = receipt.begin(first)!;
    attempt.dispatch.mayHaveSent = true;
    vi.advanceTimersByTime(1001);
    receipt.observePrivatePosts([3], performance.now());
    receipt.schedulePrivateRead(1, ready);
    receipt.completed(attempt, { confirmed: true, remainingUnread: true });
    expect(receipt.phase).toBe('confirmed');
    expect(ready).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(ready).toHaveBeenCalledWith({ topicTime: 1, timings: { 3: 1 } });
    const next = receipt.begin(receipt.privateTopicTimings(1))!;
    receipt.failed(next);
    expect(receipt.phase).toBe('retryable');
  });
});
