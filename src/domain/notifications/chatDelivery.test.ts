import { expect, it } from 'vitest';
import { decideChatDelivery, prepareChatDelivery, type ChatDeliveryState } from './chatDelivery';

it('keeps edits to an empty directory result out of the previous baseline', () => {
  const previous: ChatDeliveryState = {
    version: 4,
    window: { kind: 'complete' },
    channels: { 71: { phase: 'pending' } },
    threads: { '71:7': { phase: 'pending' } },
    pending: []
  };
  const scan = prepareChatDelivery({
    window: previous.window,
    notifications: [],
    directory: { channels: [], unreadThreads: [] },
    channels: new Map(),
    tails: new Map(),
    confirmations: new Map()
  });
  const next = decideChatDelivery(previous, scan, new Set()).state!;
  delete next.channels['71'];
  delete next.threads['71:7'];
  expect(previous.channels['71']).toEqual({ phase: 'pending' });
  expect(previous.threads['71:7']).toEqual({ phase: 'pending' });
});

it('isolates new targets between decisions and reuses pending targets for confirmation', () => {
  const previous: ChatDeliveryState = {
    version: 4,
    window: { kind: 'complete', firstPageTimeMs: 1000 },
    channels: { 72: { phase: 'observed', bounded: true, threadActivity: true } },
    threads: {},
    pending: []
  };
  const scan = prepareChatDelivery({
    window: previous.window,
    notifications: ['71', '72'].map((chatChannelId, index) => ({
      source: 'linuxdo',
      kind: 'chat',
      actor: { name: '' },
      unread: true,
      createdAt: null,
      id: String(index),
      chatTargetKind: 'thread',
      chatChannelId,
      chatThreadId: '7',
      chatMessageId: String(101 + index)
    })),
    channels: new Map(),
    tails: new Map(),
    confirmations: new Map()
  });
  const first = decideChatDelivery(previous, scan, new Set());
  expect(first.rows.map(({ id }) => id)).toEqual(['chat-message:101']);
  expect(first.toConfirm[0]).toBe(first.work[1]!.target);
  const retry = decideChatDelivery({ ...previous, pending: first.work }, scan, new Set());
  expect(retry.work).toEqual([]);
  expect(retry.toConfirm[0]).toBe(first.toConfirm[0]);

  first.work[0]!.target.messageId = 999;
  first.toConfirm[0]!.messageId = 998;
  const repeated = decideChatDelivery(previous, scan, new Set());
  expect(repeated.rows).toEqual(first.rows);
  expect(repeated.toConfirm.map(({ messageId }) => messageId)).toEqual([102]);
});
