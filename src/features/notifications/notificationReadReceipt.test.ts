import { describe, expect, it } from 'vitest';
import { createNotificationReadReceipt } from './notificationReadReceipt';

describe('private-topic read receipt', () => {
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
