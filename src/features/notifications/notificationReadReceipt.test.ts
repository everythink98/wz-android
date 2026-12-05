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
});
