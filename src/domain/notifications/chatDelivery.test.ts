import { expect, it } from 'vitest';
import {
  chatDeliveryStateSchema,
  decideChatDelivery,
  planChatDelivery,
  prepareChatDelivery,
  type ChatDeliveryState,
  type ChatHistoryMessage
} from './chatDelivery';
import type { NotificationDeliveryRow } from './models';

const baseline: ChatDeliveryState = {
  version: 4,
  window: { kind: 'complete' },
  channels: {},
  threads: {},
  pending: []
};
const notice: NotificationDeliveryRow = {
  id: '551',
  source: 'linuxdo',
  kind: 'chat',
  actor: { name: '' },
  unread: true,
  chatChannelId: '71',
  chatMessageId: '101',
  createdAt: '2026-12-04T08:00:10.000Z'
};

function chatScan(notifications: NotificationDeliveryRow[], status?: ChatHistoryMessage['status'], muted = false) {
  return prepareChatDelivery({
    window: baseline.window,
    notifications,
    directory: {
      channels: [
        {
          channelId: '71',
          muted,
          isRead: status === 'read',
          threadActivity: false,
          readThrough: status === 'read' ? 101 : 100,
          unreadCount: status === 'unread' ? 1 : 0
        }
      ],
      unreadThreads: []
    },
    channels: status ? new Map([['71', { coverage: 'complete', messages: [{ id: 101, status }] }]]) : new Map(),
    tails: new Map(),
    confirmations: new Map()
  });
}

it.each(['unread', 'read', 'self', 'deleted', undefined] as const)(
  'merges conflicting notices independently of order with concrete history %s',
  (status) => {
    const rows = [notice, { ...notice, id: '552', unread: false, createdAt: '2026-12-04T08:00:09.000Z' }];
    const first = decideChatDelivery(baseline, chatScan(rows, status), new Set());
    expect(decideChatDelivery(baseline, chatScan(rows.toReversed(), status), new Set())).toEqual(first);
    expect(first.rows.map((r) => [r.id, r.createdAt])).toEqual(
      status === 'unread' ? [['chat-message:101', notice.createdAt]] : []
    );
    expect(first.settled.has('chat-message:101')).toBe(!!status);
    expect(first.state?.pending).toHaveLength(status ? 0 : 1);
    const retry = decideChatDelivery(first.state, chatScan([], 'unread'), first.settled);
    expect(retry.rows).toHaveLength(status ? 0 : 1);
  }
);

it('requires unread progress for a conflicted thread even after the author and timestamp have been checked', () => {
  const thread = { ...notice, chatTargetKind: 'thread' as const, chatThreadId: '7' };
  const scan = chatScan([thread, { ...thread, id: '552', unread: false }]);
  const checked = new Map([
    [101, { status: 'confirmed' as const, order: [101], createdAtMs: Date.parse(notice.createdAt!) }]
  ]);
  const result = decideChatDelivery(baseline, { ...scan, confirmations: checked }, new Set());
  expect(result.settled.size).toBe(0);
  const retry = decideChatDelivery(
    chatDeliveryStateSchema.parse(result.state),
    { ...chatScan([]), confirmations: checked },
    new Set()
  );
  expect(retry.rows).toHaveLength(0);
  expect(retry.state?.pending).toHaveLength(1);
});

it('does not infer delivery from an unlocated ID, a muted channel or an unrelated channel cursor', () => {
  const missing = chatScan([{ ...notice, chatChannelId: undefined }]);
  const muted = chatScan([notice], undefined, true);
  for (const scan of [missing, muted]) {
    const result = decideChatDelivery(baseline, scan, new Set());
    expect(result.rows).toEqual([]);
    expect(result.settled.size).toBe(0);
  }
  const thread = { ...notice, chatTargetKind: 'thread' as const, chatThreadId: '7' };
  const { directory } = chatScan([], 'read');
  const result = decideChatDelivery(baseline, { ...chatScan([thread]), directory }, new Set());
  expect(result.rows.map(({ id }) => id)).toEqual(['chat-message:101']);
});

it('accepts zero timestamps but rejects missing or malformed pending message baselines', () => {
  const acceptsRule = (rule: unknown) =>
    chatDeliveryStateSchema.safeParse({
      version: 4,
      window: { kind: 'complete' },
      channels: {},
      threads: {},
      pending: [
        {
          target: { kind: 'channel', channelId: '71', messageId: 1 },
          rule
        }
      ]
    }).success;
  const kind = 'after-baseline';
  expect(acceptsRule({ kind })).toBe(false);
  expect(acceptsRule({ kind, anchor: { orderedIds: [] }, cutoffSecond: 0 })).toBe(false);
  expect(acceptsRule({ kind, anchor: { orderedIds: [], latestCreatedAtMs: 0 } })).toBe(true);
  expect(acceptsRule({ kind, anchor: { orderedIds: [1] } })).toBe(true);
  expect(acceptsRule({ kind, cutoffSecond: 0 })).toBe(true);
});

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
    directory: {
      channels: ['71', '72'].map((channelId) => ({ channelId, muted: false, isRead: false, threadActivity: true })),
      unreadThreads: []
    },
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
  const first = planChatDelivery(previous, scan, new Set());
  const decision = first.finish();
  expect(decision.rows.map(({ id }) => id)).toEqual(['chat-message:101']);
  expect(first.toConfirm[0]).toBe(first.work[1]!.target);
  const retry = planChatDelivery({ ...previous, pending: first.work }, scan, new Set());
  expect(retry.work).toEqual(first.work);
  expect(retry.toConfirm[0]).toBe(first.toConfirm[0]);

  first.work[0]!.target.messageId = 999;
  first.toConfirm[0]!.messageId = 998;
  const repeated = planChatDelivery(previous, scan, new Set());
  expect(repeated.finish().rows).toEqual(decision.rows);
  expect(repeated.toConfirm.map(({ messageId }) => messageId)).toEqual([102]);
});
