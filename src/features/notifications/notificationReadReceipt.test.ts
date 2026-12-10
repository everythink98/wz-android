import { describe, expect, it, vi } from 'vitest';
import { createNotificationReadReceipt } from './notificationReadReceipt';

describe('private-topic read receipt', () => {
  it('excludes time while reading is unavailable and resumes from the last visible dwell', () => {
    vi.useFakeTimers();
    const receipt = createNotificationReadReceipt();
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
    const receipt = createNotificationReadReceipt();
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
      receipt.completed(attempt, true, undefined, true);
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
    const receipt = createNotificationReadReceipt();
    receipt.observePrivatePosts([5], 100);
    receipt.observePrivatePosts([], 900);
    receipt.observePrivatePosts([6, 7], 1100);
    receipt.observePrivatePosts([7], 1850);
    expect(receipt.privateTopicTimings(5)).toBeUndefined();
    receipt.observePrivatePosts([], 2400);

    expect(receipt.privateTopicTimings(5)).toEqual({ topicTime: 2100, timings: { 7: 1300 } });
    expect(receipt.privateTopicTimings(7)).toBeUndefined();
    receipt.cancel();
    receipt.beginVisit();
    expect(receipt.privateTopicTimings(5)).toBeUndefined();
  });

  it('continues after a confirmed partial receipt without reporting the earlier floor or time again', () => {
    const receipt = createNotificationReadReceipt();
    receipt.observePrivatePosts([2], 0);
    receipt.observePrivatePosts([2, 3], 600);
    receipt.observePrivatePosts([3], 1100);
    const first = receipt.privateTopicTimings(1);
    expect(first).toEqual({ topicTime: 1100, timings: { 2: 1100 } });
    const attempt = receipt.begin(first)!;
    receipt.observePrivatePosts([3], 1700);
    receipt.completed(attempt, true, undefined, true);
    expect(receipt.attemptedThisVisit).toBe(false);
    expect(receipt.privateTopicTimings(1)).toEqual({ topicTime: 600, timings: { 3: 600 } });
    const next = receipt.begin(receipt.privateTopicTimings(1))!;
    receipt.failed(next);
    expect(receipt.attemptedThisVisit).toBe(true);
  });
});
