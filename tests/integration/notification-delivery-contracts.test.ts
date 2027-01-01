import { unexpectedFetch } from '../helpers/unexpectedFetch';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { captureDiagnosticEvents } from '../helpers/diagnosticEvents';

const native = vi.hoisted(() => ({
  storage: new Map<string, string>(),
  write: vi.fn(async (_key: string, _value: string) => undefined),
  channel: vi.fn(async () => undefined),
  getChannel: vi.fn<() => Promise<{ importance: number } | null>>(async () => null),
  present: vi.fn(async (identifier: string) => identifier),
  dismiss: vi.fn(async (_identifier: string) => undefined)
}));

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: async (key: string) => native.storage.get(key) ?? null,
    setItem: native.write
  }
}));
vi.mock('react-native', () => ({
  Platform: { OS: 'android' },
  NativeModules: { NotificationDigestModule: { present: native.present, dismiss: native.dismiss } }
}));
vi.mock('expo-background-task', () => ({}));
vi.mock('expo-task-manager', () => ({}));
vi.mock('expo-notifications', () => ({
  AndroidImportance: { DEFAULT: 5, NONE: 2 },
  AndroidNotificationVisibility: { PRIVATE: 'private' },
  getPermissionsAsync: async () => ({ granted: true }),
  getNotificationChannelAsync: native.getChannel,
  setNotificationChannelAsync: native.channel
}));

import {
  clearNotificationSourceForContentDisable,
  defaultNotificationState,
  loadNotificationState,
  notificationWorkerStore,
  NOTIFICATION_STORAGE_KEY,
  recordNotificationSnapshot,
  resetNotificationSourceIdentity,
  setGlobalNotificationIntent,
  setSourceNotificationIntent
} from '@/platform/notifications/notificationStore';
import { saveNotificationState, recordScan } from '../helpers/notificationState';
import { notificationWorkerSystem } from '@/platform/notifications/notificationSystem';
import { setDiagnosticWriter } from '@/platform/diagnostics/diagnostics';
import { linuxDoNotificationAdapter } from '@/sources/linuxdo/notifications';
import { yaohuoNotificationAdapter } from '@/sources/yaohuo/notifications';
import {
  runNotificationBackgroundWorker,
  type NotificationWorkerDependencies
} from '@/platform/notifications/notificationWorker';
import type { ChatDeliveryState } from '@/domain/notifications/chatDelivery';
import type { ForumNotification, NotificationPage } from '@/domain/notifications/models';
import type { Fetcher } from '@/platform/network/request';
import { informationNotification, completeNotificationPage } from '../helpers/notificationFixtures';
import { expectCalledOnce, expectNoCalls } from '../unit/checks';

beforeEach(() => {
  vi.resetAllMocks();
  native.storage.clear();
  native.write.mockImplementation(async (key, value) => {
    native.storage.set(key, value);
  });
});

afterEach(() => {
  if (vi.isFakeTimers()) vi.useRealTimers();
  setDiagnosticWriter(null);
});

function chatFetcher(reply: (url: URL, init?: RequestInit) => Response | Promise<Response>): Fetcher {
  // The worker catches transport errors. A broken fixture must still fail its own test.
  const errors: unknown[] = [];
  onTestFinished(() => {
    if (errors.length) throw errors[0];
  });
  return async (input, init) => {
    try {
      return await reply(new URL(input), init);
    } catch (error) {
      errors.push(error);
      throw error;
    }
  };
}

const chatSource = 'linuxdo';
const chatIdentity = 'linuxdo:alice';
const chatTime = '2026-12-04T08:00:00.000Z';
const nextChatTime = '2026-12-04T08:00:01.000Z';

async function seedChatDelivery(
  previous: Partial<ReturnType<typeof defaultNotificationState>['sources']['linuxdo']> = {}
) {
  const state = defaultNotificationState();
  state.globalEnabled = true;
  state.sources[chatSource] = {
    ...state.sources[chatSource],
    identityKey: chatIdentity,
    intentEnabled: true,
    baselineReady: true,
    ...previous
  };
  await saveNotificationState(state);
}

const chatBaseline = (fields: Partial<ChatDeliveryState> = {}): ChatDeliveryState => ({
  version: 4,
  window: { kind: 'complete' },
  channels: {},
  threads: {},
  pending: [],
  ...fields
});
function seedChatBaseline(fields: Partial<ChatDeliveryState> = {}) {
  return seedChatDelivery({ chat: chatBaseline(fields) });
}

const readChatLedger = async () => (await loadNotificationState()).sources[chatSource];
const chatMessage = (id: number, channelId: number, created_at: string | null = chatTime) => ({
  id,
  chat_channel_id: channelId,
  user: { username: 'bob' },
  created_at
});
const chatDirectory = (
  channels: {
    id: number;
    head: number;
    unread: number;
    mentions?: number;
    muted?: boolean;
    headCreatedAt?: string;
    readThrough?: number;
  }[],
  unread_thread_overview?: Record<number, Record<number, string | null>>
) =>
  Response.json({
    unread_thread_overview,
    direct_message_channels: channels.map(({ id, head, muted, headCreatedAt, readThrough = 0 }) => ({
      id,
      last_message: { id: head, created_at: headCreatedAt },
      current_user_membership: { last_read_message_id: readThrough, muted }
    })),
    public_channels: [],
    tracking: {
      channel_tracking: Object.fromEntries(
        channels.map(({ id, unread, mentions }) => [id, { unread_count: unread, mention_count: mentions }])
      )
    }
  });
const threadMessage = (id: number, createdAt: string | null = chatTime, threadId = 7, channelId = 71) => ({
  ...chatMessage(id, channelId, createdAt),
  thread_id: threadId
});

type ChatMessage = ReturnType<typeof chatMessage> & { thread_id?: number };
const threadPage = (messages: ChatMessage[], more = false) =>
  Response.json({ messages, meta: { can_load_more_future: more } });
const chatPage = (messages: ChatMessage[], more = false) =>
  Response.json({ messages, meta: { can_load_more_past: more } });
const targetMessageId = (url: URL) => url.searchParams.get('target_message_id');

function threadTarget(url: URL) {
  expect(url.pathname).toBe('/chat/api/channels/71/threads/7/messages');
  return targetMessageId(url);
}

function threadNotification(id: number, messageId: number, created_at?: string, threadId = 7, channelId = 71) {
  return {
    id,
    notification_type: 40,
    created_at,
    data: { chat_channel_id: channelId, chat_thread_id: threadId, chat_message_id: messageId }
  };
}

type ChatNotice = { id: number; notification_type: number; data?: object; created_at?: string };
function noticePage(
  notifications: ChatNotice[],
  { total = notifications.length, date }: { total?: number; date?: string } = {}
) {
  return Response.json(
    { notifications, total_rows_notifications: total },
    date === undefined ? {} : { headers: { Date: date } }
  );
}
const forumNotifications = (...notifications: ChatNotice[]) => noticePage(notifications);

function notificationsPage(url: URL, rows: ChatNotice[]) {
  const offset = Number(url.searchParams.get('offset'));
  const limit = Number(url.searchParams.get('limit'));
  return noticePage(rows.slice(offset, offset + limit), {
    total: rows.length,
    date: new Date(Date.parse(chatTime) - 1000).toUTCString()
  });
}

const idsFrom = (from: number, length = 90) => Array.from({ length }, (_, i) => from + i);
const observedChannel = (id: number, time?: string) => ({
  phase: 'observed' as const,
  bounded: true,
  threadActivity: false,
  anchor: { orderedIds: [id], ...(time ? { latestCreatedAtMs: Date.parse(time) } : {}) }
});

it('absorbs deleted channel and thread messages despite matching unread notices', async () => {
  await seedChatBaseline();
  const deleted = [chatMessage(100, 71), threadMessage(101)].map((message) => ({
    ...message,
    deleted_at: nextChatTime
  }));
  const fetcher = chatFetcher(({ pathname }) => {
    if (pathname === '/notifications')
      return forumNotifications(
        { id: 550, notification_type: 29, data: { chat_channel_id: 71, chat_message_id: 100 } },
        threadNotification(551, 101)
      );
    if (pathname === '/chat/api/me/channels') return chatDirectory([{ id: 71, head: 101, unread: 2 }]);
    expect(pathname).toBe('/chat/api/channels/71/messages');
    return chatPage(deleted);
  });
  expectDelivery(await runChatDelivery(fetcher), 0);
  expect(native.present).not.toHaveBeenCalled();
  expect((await readChatLedger()).deliveredIds).toEqual(
    expect.arrayContaining(['chat-message:100', 'chat-message:101'])
  );
});

it.each([true, false])('defers only chat delivery while the directory is unavailable (muted=%s)', async (muted) => {
  await seedChatDelivery();
  let poll = 0;
  const fetcher = chatFetcher(({ pathname }) => {
    if (pathname === '/notifications') {
      if (!poll) return forumNotifications();
      const reply = { id: 552, notification_type: 2, created_at: nextChatTime };
      return poll === 1
        ? forumNotifications(reply, threadNotification(551, 101, nextChatTime))
        : forumNotifications(reply);
    }
    expect(pathname).toBe('/chat/api/me/channels');
    if (poll === 1) return new Response('{}', { status: 503 });
    return chatDirectory([{ id: 71, head: 90, unread: 0, muted }]);
  });
  expectDelivery(await runChatDelivery(fetcher), 0);
  const lastSuccessAt = (await readChatLedger()).backgroundCheck?.at;
  expect(lastSuccessAt).toBeDefined();
  poll = 1;
  expectDelivery(await runChatDelivery(fetcher), 1);
  expect(await readChatLedger()).toMatchObject({
    deliveredIds: ['552'],
    backgroundCheck: { outcome: 'chat-incomplete', lastSuccessAt }
  });
  poll = 2;
  expectDelivery(await runChatDelivery(fetcher), muted ? 0 : 1);
  expect((await readChatLedger()).backgroundCheck?.outcome).toBe('success');
  expectDelivery(await runChatDelivery(fetcher), 0);
  expect(native.present).toHaveBeenCalledTimes(muted ? 1 : 2);
});

it.each(['read while muted', 'conflict while muted', 'deleted'] as const)(
  'keeps deferred channel and thread notices quiet after they disappear (%s)',
  async (evidence) => {
    await seedChatBaseline();
    const notices = [
      { id: 550, notification_type: 29, data: { chat_channel_id: 71, chat_message_id: 100 } },
      threadNotification(551, 101)
    ];
    const deleted = [chatMessage(100, 71), threadMessage(101)].map((message) => ({
      ...message,
      deleted_at: nextChatTime
    }));
    let poll = 1;
    const fetcher = chatFetcher(({ pathname }) => {
      const muted = poll === 2 && evidence !== 'deleted';
      if (pathname === '/notifications') {
        if (poll === 3) return forumNotifications();
        if (!muted) return noticePage(notices);
        const read = notices.map((notice) => ({ ...notice, id: notice.id + 2, read: true }));
        return noticePage(evidence === 'read while muted' ? read : [...read, ...notices]);
      }
      if (pathname === '/chat/api/me/channels') {
        if (poll === 1) return new Response('{}', { status: 503 });
        return chatDirectory([{ id: 71, head: 101, unread: poll === 2 ? 2 : 0, muted }]);
      }
      expect(muted).toBe(false);
      expect(pathname).toBe('/chat/api/channels/71/messages');
      return chatPage(poll === 2 ? deleted : []);
    });
    expectDelivery(await runChatDelivery(fetcher), 0);
    expect((await readChatLedger()).chat?.pending).toHaveLength(2);
    poll = 2;
    expectDelivery(await runChatDelivery(fetcher), 0);
    poll = 3;
    expectDelivery(await runChatDelivery(fetcher), 0);
    expect(native.present).not.toHaveBeenCalled();
    expect((await readChatLedger()).chat?.pending).toHaveLength(evidence === 'conflict while muted' ? 2 : 0);
  }
);

it.each(['old', 'deleted'] as const)(
  'rechecks the %s thread message after the notice disappears and native presentation fails',
  async (outcome) => {
    await seedChatDelivery();
    const confirmed: string[] = [];
    let poll = 0;
    const threadNotice = threadNotification(551, 100, nextChatTime);
    const reply = { id: 552, notification_type: 2, created_at: nextChatTime };
    const fetcher = chatFetcher((url) => {
      if (url.pathname === '/notifications') {
        const notifications = poll === 0 ? [] : poll === 1 ? [reply, threadNotice] : [reply];
        return noticePage(notifications, { date: 'Fri, 04 Dec 2026 08:00:00 GMT' });
      }
      if (url.pathname === '/chat/api/me/channels') {
        return chatDirectory([{ id: 71, head: 90, unread: 0, mentions: poll < 2 ? 1 : 0 }]);
      }
      confirmed.push(threadTarget(url) ?? '');
      if (poll === 1) return new Response('{}', { status: 503 });
      const message = threadMessage(100);
      return Response.json({ messages: [outcome === 'deleted' ? { ...message, deleted_at: nextChatTime } : message] });
    });

    expectDelivery(await runChatDelivery(fetcher), 0);
    poll = 1;
    native.present.mockRejectedValueOnce(new Error('native unavailable'));
    expectDelivery(await runChatDelivery(fetcher), 0, 1);
    expect(confirmed).toEqual(['100']);
    expect((await readChatLedger()).deliveredIds).toEqual([]);
    poll = 2;
    expectDelivery(await runChatDelivery(fetcher), 1);
    expect(confirmed).toEqual(['100', '100']);
    expect((await readChatLedger()).deliveredIds).toEqual(expect.arrayContaining(['552', 'chat-message:100']));
    expectDelivery(await runChatDelivery(fetcher), 0);
    expect(confirmed).toHaveLength(2);
  }
);

it.each(['page limit', 'page failure'])(
  'leaves equal-time messages unprocessed without an anchor after %s',
  async (scenario) => {
    await seedChatDelivery();
    let head = 100;
    const fetcher = chatFetcher((url) => {
      if (url.pathname === '/notifications') return forumNotifications();
      if (url.pathname === '/chat/api/me/channels') return chatDirectory([{ id: 71, head, unread: 101 }]);
      expect(url.pathname).toBe('/chat/api/channels/71/messages');
      const anchor = Number(targetMessageId(url));
      if (head === 191 && anchor && scenario === 'page failure') return new Response('{}', { status: 503 });
      const last = anchor ? anchor - 1 : head;
      return chatPage(
        idsFrom(last - 29, 30).map((id) => chatMessage(id, 71)),
        true
      );
    });

    expectDelivery(await runChatDelivery(fetcher), 0);
    head = 191;
    expectDelivery(await runChatDelivery(fetcher), 0);
    expect((await readChatLedger()).deliveredIds).not.toContain('chat-message:191');
    head = 101;
    expectDelivery(await runChatDelivery(fetcher), 1);
    expect(native.present).toHaveBeenCalledTimes(1);
  }
);

it.each(['main stream', 'completed thread', 'untracked thread'] as const)(
  'delivers a smaller message ID with a later creation time in the %s',
  async (path) => {
    await seedChatDelivery();
    const isMain = path === 'main stream';
    const tracked = path === 'completed thread';
    const earlier = '2026-12-04T10:00:00.950Z';
    const later = '2026-12-04T10:00:02.000Z';
    const confirmed: string[] = [];
    let baseline = true;
    const fetcher = chatFetcher((url) => {
      if (url.pathname === '/notifications') {
        const notifications = baseline || isMain ? [] : [threadNotification(551, 103, later)];
        return noticePage(notifications, { date: 'Fri, 04 Dec 2026 10:00:01 GMT' });
      }
      if (url.pathname === '/chat/api/me/channels') {
        return chatDirectory(
          [{ id: 71, head: 105, headCreatedAt: earlier, unread: isMain ? 1 : 0, mentions: isMain ? 0 : 1 }],
          baseline && tracked ? { 71: { 7: earlier } } : undefined
        );
      }
      const cursor = targetMessageId(url);
      if (isMain) {
        expect(url.pathname).toBe('/chat/api/channels/71/messages');
        const id = cursor === '105' ? 104 : cursor === '104' ? 102 : 105;
        return baseline
          ? chatPage([chatMessage(id, 71, earlier)], true)
          : chatPage([chatMessage(105, 71, earlier), chatMessage(103, 71, later)]);
      }
      expect(url.pathname).toBe('/chat/api/channels/71/threads/7/messages');
      if (!baseline) confirmed.push(cursor ?? '');
      return threadPage([threadMessage(baseline ? 105 : 103, baseline ? earlier : later)]);
    });
    expectDelivery(await runChatDelivery(fetcher), 0);
    baseline = false;
    expectDelivery(await runChatDelivery(fetcher), 1);
    expectDelivery(await runChatDelivery(fetcher), 0);
    expect(confirmed).toEqual(isMain ? [] : ['103']);
    expect(native.present).toHaveBeenCalledTimes(1);
  }
);

it.each([undefined, '2040', '2040-02-30T08:00:00Z'])(
  'continues ordinary delivery while the truncated first window has no trusted date (%s)',
  async (created_at) => {
    await seedChatDelivery();
    const reply = { id: 551, notification_type: 2, created_at };
    const older = Array.from({ length: 58 }, (_, index) => ({ id: index + 1, notification_type: 5 }));
    const thread = threadNotification(552, 100, chatTime);
    let poll = 0;
    const directoryRead = vi.fn(() => chatDirectory([]));
    const fetcher = chatFetcher((url) => {
      if (url.pathname === '/chat/api/me/channels') return directoryRead();
      expect(url.pathname).toBe('/notifications');
      if (poll > 0) return forumNotifications(reply, thread);
      const first = Number(url.searchParams.get('offset')) === 0;
      return noticePage(
        first ? [reply, ...older] : [thread, { id: 553, notification_type: 5, created_at: nextChatTime }],
        { total: 61, date: first ? undefined : 'Fri, 04 Dec 2026 08:00:01 GMT' }
      );
    });
    expectDelivery(await runChatDelivery(fetcher), 1);
    expect((await readChatLedger()).deliveredIds).toEqual(['551']);
    expect((await readChatLedger()).chat).toBeUndefined();
    expect(directoryRead).not.toHaveBeenCalled();
    poll++;
    expectDelivery(await runChatDelivery(fetcher), 0);
    expect((await readChatLedger()).deliveredIds).toContain('chat-message:100');
    expect(directoryRead).toHaveBeenCalledTimes(1);
  }
);

it.each([95, 90, 'missing'] as const)(
  'resolves a retained channel target using the zero-unread directory marker %s',
  async (readThrough) => {
    const channel = observedChannel(90, chatTime);
    await seedChatBaseline({
      channels: { 71: channel },
      pending: [
        {
          target: { kind: 'channel', channelId: '71', messageId: 95 },
          rule: { kind: 'after-baseline', anchor: channel.anchor },
          seenInChannel: true
        }
      ]
    });
    const historyRead = vi.fn(() => chatPage([chatMessage(90, 71), chatMessage(95, 71, nextChatTime)]));
    const fetcher = chatFetcher((url) => {
      if (url.pathname === '/notifications') return forumNotifications();
      if (url.pathname === '/chat/api/me/channels') {
        if (readThrough === 'missing') {
          return Response.json({
            direct_message_channels: [{ id: 71, last_message: { id: 95 } }],
            public_channels: [],
            tracking: { channel_tracking: { 71: { unread_count: 0 } } }
          });
        }
        return chatDirectory([{ id: 71, head: 95, unread: 0, readThrough }]);
      }
      expect(url.pathname).toBe('/chat/api/channels/71/messages');
      return historyRead();
    });
    const original = await readChatLedger();
    expectDelivery(await runChatDelivery(fetcher), readThrough === 90 ? 1 : 0);
    expect(historyRead).toHaveBeenCalledTimes(readThrough === 90 ? 1 : 0);
    const saved = await readChatLedger();
    if (readThrough === 'missing') {
      expect(saved.chat?.pending.map((row) => row.target)).toEqual(original.chat?.pending.map((row) => row.target));
      expect(saved.deliveredIds).toEqual(original.deliveredIds);
      readThrough = 90;
      expectDelivery(await runChatDelivery(fetcher), 1);
      expectDelivery(await runChatDelivery(fetcher), 0);
    } else {
      expect(saved.chat?.pending).toEqual([]);
      expect(saved.deliveredIds).toContain('chat-message:95');
    }
  }
);

it.each([90, 95])(
  'uses channel history for a pending broadcast with zero unread and read marker %s',
  async (marker) => {
    await seedChatBaseline({ channels: { 71: observedChannel(90, chatTime) } });
    const broadcast = threadMessage(95);
    let retry = false;
    const channelReads = vi.fn();
    const threadReads = vi.fn();
    const fetcher = chatFetcher((url) => {
      if (url.pathname === '/notifications') return forumNotifications();
      if (url.pathname === '/chat/api/me/channels') {
        return chatDirectory([{ id: 71, head: 95, unread: retry ? 0 : 1, readThrough: retry ? marker : 0 }]);
      }
      if (url.pathname === '/chat/api/channels/71/messages') {
        channelReads();
        if (retry) return chatPage([chatMessage(90, 71), broadcast]);
        return url.searchParams.has('target_message_id')
          ? new Response('{}', { status: 503 })
          : chatPage([broadcast], true);
      }
      expect(url.pathname).toBe('/chat/api/channels/71/threads/7/messages');
      threadReads();
      return chatPage([broadcast]);
    });
    expectDelivery(await runChatDelivery(fetcher), 0);
    expect((await readChatLedger()).chat?.pending).toHaveLength(1);
    expect(channelReads).toHaveBeenCalledTimes(2);
    const exactReads = threadReads.mock.calls.length;
    retry = true;
    expectDelivery(await runChatDelivery(fetcher), marker === 90 ? 1 : 0);
    expect(channelReads).toHaveBeenCalledTimes(marker === 90 ? 3 : 2);
    expect(threadReads).toHaveBeenCalledTimes(exactReads);
    const ledger = await readChatLedger();
    expect(ledger.chat?.pending).toEqual([]);
    expect(ledger.deliveredIds).toContain('chat-message:95');
  }
);

it.each([
  ['tracking', true],
  ['tracking', false],
  ['membership', true]
] as const)('finishes a silent first scan after missing %s returns (already pending: %s)', async (missing, pending) => {
  await seedChatDelivery(pending ? { chat: chatBaseline({ channels: { 72: { phase: 'pending' } } }) } : {});
  let directoryIncomplete = true;
  const history = vi.fn(() => chatPage([chatMessage(940, 72)]));
  const fetcher = chatFetcher(({ pathname }) => {
    if (pathname === '/notifications') return forumNotifications();
    if (pathname === '/chat/api/me/channels') {
      if (!directoryIncomplete) return chatDirectory([{ id: 72, head: 940, unread: 1 }]);
      return Response.json({
        direct_message_channels: [
          {
            id: 72,
            last_message: { id: 940 },
            ...(missing === 'tracking' ? { current_user_membership: { last_read_message_id: 0 } } : {})
          }
        ],
        public_channels: [],
        tracking: { channel_tracking: missing === 'membership' ? { 72: { unread_count: 0 } } : {} }
      });
    }
    expect(pathname).toBe('/chat/api/channels/72/messages');
    return history();
  });
  expectDelivery(await runChatDelivery(fetcher), 0);
  expect(history).not.toHaveBeenCalled();
  directoryIncomplete = false;
  expectDelivery(await runChatDelivery(fetcher), 0);
  expect((await readChatLedger()).deliveredIds).toContain('chat-message:940');
  expect(native.present).not.toHaveBeenCalled();
});

it.each(['history', 'duplicate notices', 'overlapping pages', 'incomplete thread', 'older reply'] as const)(
  'settles a saved channel message using its newly identified thread (%s)',
  async (scenario) => {
    const oldReply = scenario === 'older reply';
    const threadPending = scenario === 'incomplete thread';
    const noticeProvidesThread = scenario === 'duplicate notices' || scenario === 'overlapping pages';
    await seedChatBaseline({
      channels: {
        71: observedChannel(90, chatTime)
      },
      threads: {
        '71:7': threadPending
          ? { phase: 'pending' }
          : {
              phase: 'observed',
              anchor: { orderedIds: [105], latestCreatedAtMs: Date.parse('2026-12-04T08:00:02Z') }
            }
      }
    });
    let poll = 0;
    const fetcher = chatFetcher((url) => {
      if (url.pathname === '/notifications') {
        if (poll !== 1 || !noticeProvidesThread) return forumNotifications();
        const data = { chat_channel_id: 71, chat_message_id: 106 };
        if (scenario === 'overlapping pages') {
          const row = url.searchParams.get('offset') === '1' ? { ...data, chat_thread_id: 7 } : data;
          return noticePage([{ id: 551, notification_type: 29, data: row }], { total: 2 });
        }
        return forumNotifications(threadNotification(551, 106), { id: 552, notification_type: 29, data });
      }
      if (url.pathname === '/chat/api/me/channels') {
        return chatDirectory(
          [{ id: 71, head: 106, unread: Number(poll < 2) }],
          threadPending && poll >= 2 ? { 71: { 7: null } } : undefined
        );
      }
      if (url.pathname === '/chat/api/channels/71/messages') {
        if (poll === 0) return chatPage([chatMessage(106, 71, null)]);
        if (poll === 1 && !noticeProvidesThread) {
          return chatPage([threadMessage(106, oldReply ? nextChatTime : null)]);
        }
        return chatPage([]);
      }
      expect(url.pathname).toBe('/chat/api/channels/71/threads/7/messages');
      if (url.searchParams.has('fetch_from_last_message')) {
        return threadPage([chatMessage(105, 71, null)]);
      }
      expect(targetMessageId(url)).toBe('106');
      if (poll === 1) return new Response('{}', { status: 503 });
      return chatPage([105, 106].map((id) => threadMessage(id, null)));
    });
    expectDelivery(await runChatDelivery(fetcher), 0);
    poll++;
    expectDelivery(await runChatDelivery(fetcher), 0);
    poll++;
    expectDelivery(await runChatDelivery(fetcher), oldReply ? 0 : 1);
    expectDelivery(await runChatDelivery(fetcher), 0);
    expect((await readChatLedger()).chat?.pending).toEqual([]);
  }
);

it.each([
  [true, false, false],
  [false, false, false],
  [true, true, false],
  [false, true, false],
  [false, true, true]
] as const)(
  'uses the channel read marker only for a verified broadcast (broadcast: %s, thread learned later: %s, early read marker: %s)',
  async (broadcast, threadLearnedLater, earlyReadMarker) => {
    await seedChatBaseline({
      channels: threadLearnedLater ? { 71: observedChannel(90) } : {},
      threads: { '71:7': { phase: 'observed', anchor: { orderedIds: [105] } } }
    });
    let retry = false;
    const fetcher = chatFetcher((url) => {
      if (url.pathname === '/notifications') {
        if (retry && !threadLearnedLater) return forumNotifications();
        const data = { chat_channel_id: 71, chat_message_id: 106 };
        return !retry && threadLearnedLater
          ? forumNotifications({ id: 551, notification_type: 29, data })
          : forumNotifications(threadNotification(552, 106));
      }
      if (url.pathname === '/chat/api/me/channels') {
        return chatDirectory([
          { id: 71, head: 106, unread: !retry && broadcast ? 1 : 0, readThrough: retry || earlyReadMarker ? 106 : 0 }
        ]);
      }
      if (url.pathname === '/chat/api/channels/71/messages') {
        if (!broadcast) return chatPage([]);
        const row = chatMessage(106, 71, null);
        return chatPage(threadLearnedLater ? [row] : [{ ...row, thread_id: 7 }]);
      }
      expect(url.pathname).toBe('/chat/api/channels/71/threads/7/messages');
      if (!retry) return new Response('{}', { status: 503 });
      return chatPage([105, 106].map((id) => threadMessage(id, null)));
    });
    expectDelivery(await runChatDelivery(fetcher), 0);
    retry = true;
    expectDelivery(await runChatDelivery(fetcher), broadcast ? 0 : 1);
    expect((await readChatLedger()).deliveredIds).toContain('chat-message:106');
    expect((await readChatLedger()).chat?.pending).toEqual([]);
  }
);

it('keeps an old thread reply quiet when an unrelated native digest fails', async () => {
  await seedChatBaseline({
    channels: { 71: observedChannel(90) },
    threads: { '71:7': { phase: 'observed', anchor: { orderedIds: [105, 106] } } }
  });
  let poll = 0;
  const data = { chat_channel_id: 71, chat_message_id: 106 };
  const reply = { id: 550, notification_type: 2 };
  const fetcher = chatFetcher(({ pathname }) => {
    if (pathname === '/notifications') {
      if (poll === 0) return forumNotifications({ id: 551, notification_type: 29, data });
      if (poll === 1) {
        return forumNotifications(reply, threadNotification(552, 106));
      }
      return forumNotifications(reply);
    }
    if (pathname === '/chat/api/me/channels') return chatDirectory([{ id: 71, head: 106, unread: 2 }]);
    expect(pathname).toBe('/chat/api/channels/71/messages');
    return poll === 0
      ? new Response('{}', { status: 503 })
      : chatPage([90, 106].map((id) => chatMessage(id, 71, null)));
  });
  expectDelivery(await runChatDelivery(fetcher), 0);
  poll++;
  native.present.mockRejectedValueOnce(new Error('native unavailable'));
  expectDelivery(await runChatDelivery(fetcher), 0, 1);
  expect((await readChatLedger()).deliveredIds).toEqual([]);
  poll++;
  expectDelivery(await runChatDelivery(fetcher), 1);
  expect((await readChatLedger()).deliveredIds).toEqual(expect.arrayContaining(['550', 'chat-message:106']));
});

it('uses the previous anchors to settle old notices in the same round a long thread finishes', async () => {
  await seedChatBaseline({
    threads: { '71:7': { phase: 'pending', cursor: 190, anchor: { orderedIds: idsFrom(101) } } }
  });
  const requests: number[] = [];
  const fetcher = chatFetcher((url) => {
    if (url.pathname === '/notifications') return forumNotifications(threadNotification(551, 104));
    if (url.pathname === '/chat/api/me/channels') {
      return chatDirectory([{ id: 71, head: 280, unread: 0, mentions: 1 }], { 71: { 7: null } });
    }
    const cursor = Number(threadTarget(url));
    requests.push(cursor);
    if (cursor === 104) return new Response('{}', { status: 404 });
    return threadPage(
      idsFrom(cursor + 1, 30).map((id) => threadMessage(id, null)),
      cursor < 250
    );
  });
  expectDelivery(await runChatDelivery(fetcher), 0);
  expect(requests).toEqual([190, 220, 250]);
  const ledger = await readChatLedger();
  expect(ledger.chat?.threads['71:7']).toMatchObject({ phase: 'observed', anchor: { orderedIds: idsFrom(191) } });
  expect(ledger.chat?.pending).toEqual([]);
  expect(ledger.deliveredIds).toContain('chat-message:104');
});

it.each([
  [140, 60],
  [141, 60],
  [200, 1]
])(
  'does not replay any of %i ordinary replies after reading %i channel messages (NOTIFY-03)',
  async (replyCount, chatCount) => {
    await seedChatDelivery({ baselineReady: false });
    const replies = idsFrom(1, replyCount).map((id) => ({ id, notification_type: 2 }));
    let unread: number | undefined;
    const fetcher = chatFetcher((url) => {
      if (url.pathname === '/notifications') return notificationsPage(url, replies);
      if (url.pathname === '/chat/api/me/channels')
        return chatDirectory(
          unread === undefined ? [] : [{ id: 71, head: chatCount, unread, readThrough: chatCount - unread }]
        );
      expect(url.pathname).toBe('/chat/api/channels/71/messages');
      const end = Number(targetMessageId(url) || chatCount + 1);
      const start = Math.max(1, end - 30);
      return chatPage(
        idsFrom(start, end - start).map((id) => chatMessage(id, 71)),
        start > 1
      );
    });
    expectDelivery(await runChatDelivery(fetcher), 0);
    unread = chatCount;
    expectDelivery(await runChatDelivery(fetcher), chatCount);
    unread = 0;
    expectDelivery(await runChatDelivery(fetcher), 0);
    expect(native.present).toHaveBeenCalledOnce();
  }
);

it.each([40, 37])(
  'shares the first 200 Yaohuo inbox positions across worker and foreground (%i per page)',
  async (size) => {
    const identityKey = 'yaohuo:7';
    const state = defaultNotificationState();
    state.globalEnabled = true;
    state.sources.yaohuo = { ...state.sources.yaohuo, intentEnabled: true, identityKey };
    await saveNotificationState(state);
    const messages = idsFrom(1, 203);
    messages[1] = 1; // Repeated read rows still occupy inbox positions.
    const unread = (id: number) => id === 17 || id >= 199;
    const requestedPages: number[] = [];
    const fetcher: Fetcher = async (url) => {
      const page = Number(new URL(url).searchParams.get('page'));
      requestedPages.push(page);
      const rows = messages
        .slice((page - 1) * size, page * size)
        .map(
          (id) =>
            `<a class="msglist-row${unread(id) ? ' is-unread' : ''}" href="/bbs/messagelist_view.aspx?id=${id}">` +
            `<span class="msglist-from">${id === 199 ? '系统' : '张三'}</span></a>`
        );
      return new Response(
        `<div class="msglist-rows">${rows.join('')}</div><div class="showpage">${page}/${Math.ceil(messages.length / size)} 页</div>`
      );
    };
    const access = { fetcher, identityKey, userId: '7' };
    const poll = async (flow: 'foreground' | 'background') => {
      const snapshot =
        flow === 'foreground'
          ? await yaohuoNotificationAdapter.readUnreadSnapshot({
              ...access,
              includeDeliveryRows: true
            })
          : undefined;
      if (snapshot) expect(snapshot).toMatchObject({ total: messages.filter(unread).length });
      const result = await runNotificationBackgroundWorker({
        flow,
        sources: ['yaohuo'],
        candidateCurrent: () => true,
        sourceAllowed: () => true,
        foregroundSnapshot: () => snapshot,
        network: {
          restoreProxy: async () => undefined,
          probeAccess: async () => access,
          listPage: (_source, current, _signal, cursor, limit) =>
            yaohuoNotificationAdapter.listPage({ ...current, cursor, limit })
        },
        store: notificationWorkerStore,
        system: notificationWorkerSystem
      });
      const positions = flow === 'background' ? 200 : messages.length;
      expect(requestedPages.splice(0)).toEqual(idsFrom(1, Math.ceil(positions / size)));
      return result;
    };
    expectDelivery(await poll('background'), 0);
    expect((await loadNotificationState()).sources.yaohuo.deliveredIds).toEqual(['17', '200']);
    expectDelivery(await poll('foreground'), 0);
    messages.unshift(204);
    expectDelivery(await poll('foreground'), 1);
    expectDelivery(await poll('background'), 0);
    expect(native.present).toHaveBeenCalledOnce();
  }
);

it('keeps chat receipts during an outage when ordinary unread rows fill the ledger (NOTIFY-03)', async () => {
  await seedChatBaseline();
  const replies = Array.from({ length: 200 }, (_, i) => ({ id: 1000 + i, notification_type: 2, read: false }));
  let offline = false;
  const fetcher = chatFetcher((url) => {
    if (url.pathname === '/notifications') return notificationsPage(url, replies);
    if (url.pathname === '/chat/api/me/channels')
      return offline ? new Response('{}', { status: 503 }) : chatDirectory([{ id: 71, head: 101, unread: 1 }]);
    expect(url.pathname).toBe('/chat/api/channels/71/messages');
    return chatPage([chatMessage(101, 71)]);
  });
  for (const count of [61, 60, 60, 20, 0]) expectDelivery(await runChatDelivery(fetcher), count);
  const full = (await readChatLedger()).deliveredIds;
  expect(full).toHaveLength(201);
  expect(full).toContain('chat-message:101');
  expect(full).toContain('1199');
  offline = true;
  expectDelivery(await runChatDelivery(fetcher), 0);
  expect((await readChatLedger()).deliveredIds).toEqual(full);
  offline = false;
  expectDelivery(await runChatDelivery(fetcher), 0);
  replies[0]!.read = true;
  expectDelivery(await runChatDelivery(fetcher), 0);
});

describe('chat receipt window (NOTIFY-03)', () => {
  function poll(
    count: number,
    replyCount = 0,
    { order = [], readThrough = [] }: { order?: number[]; readThrough?: number[] } = {}
  ) {
    const replies = idsFrom(800, replyCount).map((id) => ({ id, notification_type: 2 }));
    const ids = idsFrom(1, count);
    const groups = [ids.slice(0, 65), ids.slice(65, 130), ids.slice(130)].map((group, index) =>
      group.map((id) => chatMessage(id, index + 1, new Date(Date.parse(chatTime) + id * 1000).toISOString()))
    );
    const gates = order.map(() => Promise.withResolvers<void>());
    gates[0]?.resolve();
    return runChatDelivery(
      chatFetcher(async (url) => {
        if (url.pathname === '/notifications') return notificationsPage(url, replies);
        if (url.pathname === '/chat/api/me/channels')
          return chatDirectory(
            groups.map((rows, index) => {
              const through = readThrough[index] ?? 0;
              return {
                id: index + 1,
                unread: rows.filter((row) => row.id > through).length,
                readThrough: through,
                head: rows.at(-1)?.id ?? 1
              };
            })
          );
        const channel = Number(url.pathname.split('/')[4]);
        const rows = groups[channel - 1]!;
        const cursor = targetMessageId(url);
        // With all three channels full, the second request proves the worker has observed that channel.
        if (order.length) {
          const index = order.indexOf(channel);
          if (!cursor) await gates[index]!.promise;
          else gates[index + 1]?.resolve();
        }
        const end = cursor ? rows.findIndex((row) => row.id === Number(cursor)) : rows.length;
        const start = Math.max(0, end - 30);
        return chatPage(rows.slice(start, end), start > 0);
      })
    );
  }

  it('keeps the full chat window across a new reply and reordered channel responses', async () => {
    await seedChatDelivery({ baselineReady: false });
    expectDelivery(await poll(0), 0);
    for (const count of [60, 120, 180]) expectDelivery(await poll(count), 60);
    expectDelivery(await poll(200), 20);
    expect((await readChatLedger()).deliveredIds).toHaveLength(200);
    expectDelivery(await poll(200, 1), 1);
    for (const order of [
      [1, 2, 3],
      [3, 2, 1],
      [1, 2, 3]
    ])
      expectDelivery(await poll(200, 1, { order }), 0);
    for (const delivered of [60, 60, 60, 19, 0]) expectDelivery(await poll(200, 200), delivered);
    // A previously delivered message outside the latest 60 becomes the last unread item.
    expectDelivery(await poll(1, 200), 0);
    expectDelivery(await poll(200, 200), 0);
    expectDelivery(await poll(201, 200), 1);
    expectDelivery(await poll(201, 200), 0);
    const rotated = (await readChatLedger()).deliveredIds;
    expect(rotated).toHaveLength(400);
    expect(rotated).toEqual(expect.arrayContaining(['800', '999', 'chat-message:201']));

    await seedChatDelivery({ baselineReady: false });
    expectDelivery(await poll(200, 1), 0);
    expectDelivery(await poll(200, 1, { order: [3, 2, 1] }), 0);
  });

  it.each([
    { count: 200, read: 0 },
    { count: 201, read: 0 },
    { count: 201, read: 1 }
  ])(
    'delivers each eligible message once across batches ($count in history, $read already read)',
    async ({ count, read }) => {
      // The second channel is scanned before the first. Its old receipts must not displace unread messages there.
      const prior = idsFrom(66, read);
      await seedChatDelivery({ chat: chatBaseline(), deliveredIds: prior.map((id) => 'chat-message:' + id) });
      const readThrough = [0, prior.at(-1) ?? 0, 0];
      for (const delivered of [60, 60, 60, 20, 0, 0]) expectDelivery(await poll(count, 0, { readThrough }), delivered);
      expect(native.present).toHaveBeenCalledTimes(4);
      const ledger = await readChatLedger();
      expect(ledger.deliveredIds).toHaveLength(200);
      if (read) expect(ledger.deliveredIds).toContain('chat-message:1');
      expect(ledger.backgroundCheck?.outcome).toBe(count - read > 200 ? 'chat-incomplete' : 'success');
    }
  );
});

it.each([
  { kind: 'notice', rounds: [60, 0, 31, 0] },
  { kind: 'broadcast', rounds: [60, 60, 1, 0] },
  ...[20, 21, 60].map((extra) => ({ kind: 'channels', extra, rounds: [60, 60, 60, extra, 0, 0] }))
])('delivers each outstanding history ID once across rolling $kind windows ($rounds)', async (scenario) => {
  await seedChatBaseline();
  const { kind, rounds } = scenario;
  const extra = 'extra' in scenario ? scenario.extra : 0;
  const a = idsFrom(1, extra ? 90 : 61);
  const b = extra ? idsFrom(101) : [];
  const seen = new Set<string>();
  const counts = [];
  for (let step = 0; step < rounds.length; step++) {
    const notice = step === 1 && kind === 'notice';
    if (notice) native.present.mockRejectedValueOnce(new Error('native unavailable'));
    if (step === (kind === 'notice' ? 2 : 1))
      a.push(...idsFrom(extra ? 201 : 62, extra || (kind === 'notice' ? 30 : 60)));
    const record = vi.fn(notificationWorkerStore.record);
    const result = await runChatDelivery(
      chatFetcher((url) => {
        if (url.pathname === '/notifications')
          return notice
            ? forumNotifications({
                id: 900,
                notification_type: 29,
                created_at: chatTime,
                data: { chat_channel_id: 71, chat_message_id: 1 }
              })
            : forumNotifications();
        if (url.pathname === '/chat/api/me/channels')
          return chatDirectory(
            [a, b].filter((ids) => ids.length).map((ids, i) => ({ id: 71 + i, head: ids.at(-1)!, unread: ids.length }))
          );
        if (url.pathname.includes('/threads/')) return threadPage([threadMessage(1)]);
        const channel = Number(url.pathname.split('/')[4]);
        const ids = channel === 71 ? a : b;
        const cursor = targetMessageId(url);
        const end = cursor ? ids.indexOf(Number(cursor)) : ids.length;
        const start = Math.max(0, end - 30);
        return chatPage(
          ids
            .slice(start, end)
            .map((id) => (kind === 'broadcast' && id === 1 ? threadMessage(1) : chatMessage(id, channel))),
          start > 0
        );
      }),
      { store: { ...notificationWorkerStore, record } }
    );
    counts.push(result.delivered);
    const state = await readChatLedger();
    expect(state.deliveredIds.length).toBeLessThanOrEqual(200);
    const ids = record.mock.calls[0]?.[2].newIds ?? [];
    expect(ids).toHaveLength(result.delivered);
    for (const id of ids) {
      expect(seen.has(id)).toBe(false);
      seen.add(id);
    }
  }
  expect(counts).toEqual(rounds);
  expect(seen).toEqual(new Set([...a, ...b].map((id) => 'chat-message:' + id)));
  expect((await readChatLedger()).chat?.pending).toEqual([]);
});

function rollingChannel(channel: { head: number; readThrough: number; muted: boolean }) {
  return chatFetcher((url) => {
    const { head, readThrough } = channel;
    if (url.pathname === '/notifications') return forumNotifications();
    if (url.pathname === '/chat/api/me/channels')
      return chatDirectory([{ id: 71, ...channel, unread: head - readThrough }]);
    expect(url.pathname).toBe('/chat/api/channels/71/messages');
    const end = Number(targetMessageId(url) || head + 1);
    const start = Math.max(1, end - 30);
    return chatPage(
      idsFrom(start, end - start).map((id) => chatMessage(id, 71)),
      start > 1
    );
  });
}

it.each([1, 31])('keeps unsent history across %i new arrivals between batches (NOTIFY-03)', async (added) => {
  await seedChatBaseline();
  const channel = { head: 90, readThrough: 0, muted: false };
  const fetcher = rollingChannel(channel);
  expectDelivery(await runChatDelivery(fetcher), 60);
  expect((await readChatLedger()).backgroundCheck?.outcome).toBe('chat-incomplete');
  channel.head += added;
  expectDelivery(await runChatDelivery(fetcher, { flow: 'foreground' }), Math.min(60, 30 + added));
  expectDelivery(await runChatDelivery(fetcher), Math.max(0, added - 30));
  expectDelivery(await runChatDelivery(fetcher), 0);
  const ledger = await readChatLedger();
  expect(new Set(ledger.deliveredIds)).toEqual(new Set(idsFrom(1, channel.head).map((id) => 'chat-message:' + id)));
  expect(ledger.chat?.pending).toEqual([]);
  expect(ledger.backgroundCheck?.outcome).toBe('success');
});

it('rechecks mute and read progress before retrying rolled-off history after native failure (NOTIFY-03)', async () => {
  await seedChatBaseline();
  const channel = { head: 90, readThrough: 0, muted: false };
  const fetcher = rollingChannel(channel);
  native.present.mockRejectedValueOnce(new Error('native unavailable'));
  expectDelivery(await runChatDelivery(fetcher), 0, 1);
  expect((await readChatLedger()).deliveredIds).toEqual([]);
  channel.muted = true;
  channel.head = 121;
  expectDelivery(await runChatDelivery(fetcher), 0);
  expect(native.present).toHaveBeenCalledOnce();
  channel.muted = false;
  channel.readThrough = 15;
  for (const count of [60, 46, 0]) expectDelivery(await runChatDelivery(fetcher), count);
  expect((await readChatLedger()).chat?.pending).toEqual([]);
});

it('withdraws the staged digest if a concurrent poll settles its message as read (NOTIFY-03)', async () => {
  await seedChatBaseline();
  const fetcher = rollingChannel({ head: 1, readThrough: 0, muted: false });
  native.present.mockImplementationOnce(async (identifier) => {
    await recordScan(chatSource, { identityKey: chatIdentity, deliveryGeneration: 0 }, [], {
      lastSuccessAt: chatTime,
      chat: {
        window: { kind: 'complete' },
        notifications: [],
        directory: {
          channels: [
            { channelId: '71', readThrough: 1, unreadCount: 0, isRead: true, muted: false, threadActivity: false }
          ],
          unreadThreads: []
        },
        channels: new Map(),
        tails: new Map(),
        confirmations: new Map()
      }
    });
    return identifier;
  });
  expectDelivery(await runChatDelivery(fetcher), 0);
  expect(native.dismiss).toHaveBeenCalledWith(native.present.mock.calls[0]![0]);
  expect((await readChatLedger()).deliveredIds).toEqual(['chat-message:1']);
  expectDelivery(await runChatDelivery(fetcher), 0);
  expect(native.present).toHaveBeenCalledOnce();
});

it.each([true, false])(
  'keeps a new channel visible beside 200 unresolved thread messages (notice=%s, NOTIFY-03)',
  async (withNotice) => {
    const groups = [65, 65, 70].map((count, i) => ({
      id: i + 1,
      ids: idsFrom(100 * (i + 1), count),
      thread: i + 7
    }));
    await seedChatBaseline({
      threads: Object.fromEntries(groups.map(({ id, thread }) => [id + ':' + thread, { phase: 'pending' }]))
    });
    const fresh = { id: 4, head: 900, unread: 1 };
    const notice = { id: 990, notification_type: 29, data: { chat_channel_id: 4, chat_message_id: 900 } };
    let arrived = false;
    const fetcher = chatFetcher((url) => {
      if (url.pathname === '/notifications')
        return arrived && withNotice ? forumNotifications(notice) : forumNotifications();
      if (url.pathname === '/chat/api/me/channels') {
        const channels = groups.map(({ id, ids }) => ({ id, head: ids.at(-1)!, unread: ids.length }));
        if (arrived) channels.push(fresh);
        return chatDirectory(
          channels,
          Object.fromEntries(groups.map(({ id, thread }) => [id, { [thread]: chatTime }]))
        );
      }
      if (url.pathname.includes('/threads/')) return new Response('{}', { status: 503 });
      if (url.pathname === '/chat/api/channels/4/messages')
        return chatPage([chatMessage(900, 4, withNotice ? nextChatTime : chatTime)]);
      const { id, ids, thread } = groups[Number(url.pathname.split('/')[4]) - 1]!;
      const end = targetMessageId(url) ? ids.indexOf(Number(targetMessageId(url))) : ids.length;
      return chatPage(
        ids.slice(Math.max(0, end - 30), end).map((n) => threadMessage(n, chatTime, thread, id)),
        end > 30
      );
    });
    expectDelivery(await runChatDelivery(fetcher), 0);
    expect((await readChatLedger()).chat?.pending).toHaveLength(200);
    arrived = true;
    expectDelivery(await runChatDelivery(fetcher, { flow: 'foreground' }), 1);
    expectDelivery(await runChatDelivery(fetcher), 0);
    const ledger = await readChatLedger();
    expect(ledger.chat?.pending).toHaveLength(200);
    expect(ledger.deliveredIds).toEqual(['chat-message:900']);
    expect(ledger.backgroundCheck?.outcome).toBe('chat-incomplete');
    expect(native.present).toHaveBeenCalledOnce();
  }
);

it.each([59, 60, 200])(
  'delivers another channel once while %i chat messages remain unresolved (NOTIFY-03)',
  async (size) => {
    const ids = idsFrom(91, size);
    const channel = { ...observedChannel(90), anchor: { orderedIds: idsFrom(1) } };
    // Without overlap or a timestamp on the old anchor, these messages must wait.
    // The largest case represents older pending batches no longer in this scan.
    const archived = size === 200;
    await seedChatBaseline({
      channels: { 71: channel },
      pending: archived
        ? ids.map((messageId) => ({
            target: { kind: 'channel', channelId: '71', messageId },
            rule: { kind: 'after-baseline', anchor: channel.anchor },
            seenInChannel: true
          }))
        : []
    });
    const fresh = { id: 72, head: 300, unread: 1 };
    const fetcher = chatFetcher((url) => {
      if (url.pathname === '/notifications') return forumNotifications();
      if (url.pathname === '/chat/api/me/channels')
        return chatDirectory(archived ? [fresh] : [{ id: 71, head: ids.at(-1)!, unread: size }, fresh]);
      if (url.pathname === '/chat/api/channels/72/messages') return chatPage([chatMessage(300, 72)]);
      expect(url.pathname).toBe('/chat/api/channels/71/messages');
      const cursor = targetMessageId(url);
      const page = cursor ? ids.slice(0, ids.indexOf(Number(cursor))) : ids.slice(-30);
      return chatPage(
        page.map((id) => chatMessage(id, 71, nextChatTime)),
        !cursor
      );
    });
    for (let round = 0; round < 4; round++) expect((await runChatDelivery(fetcher)).failedSources).toBe(0);
    const ledger = await readChatLedger();
    expect(ledger.chat?.pending.map(({ target }) => target.messageId).sort((a, b) => a - b)).toEqual(ids);
    // A missing timestamp must not copy the 90-id boundary into every pending item.
    expect(JSON.stringify(ledger.chat).length).toBeLessThan(size * 200);
    expect(ledger.deliveredIds).toEqual(['chat-message:300']);
    expect(native.present).toHaveBeenCalledOnce();
  }
);

function expectDelivery(result: Awaited<ReturnType<typeof runChatDelivery>>, delivered: number, failedSources = 0) {
  expect(result).toMatchObject({ status: 'success', delivered, failedSources });
}

function runChatDelivery(
  fetcher: Fetcher,
  options: Partial<
    Pick<
      NotificationWorkerDependencies,
      'deadlineMs' | 'flow' | 'foregroundSnapshot' | 'store' | 'sourceAllowed' | 'candidateCurrent'
    >
  > = {}
) {
  return runNotificationBackgroundWorker({
    candidateCurrent: () => true,
    sources: [chatSource],
    sourceAllowed: () => true,
    network: {
      restoreProxy: async () => undefined,
      probeAccess: async () => ({ identityKey: chatIdentity, userId: 'alice', username: 'alice', fetcher }),
      listPage: (_source, access, _signal, cursor, limit) =>
        linuxDoNotificationAdapter.listPage({ ...access, cursor, limit })
    },
    chat: {
      reader: linuxDoNotificationAdapter.chatDelivery,
      remember: notificationWorkerStore.rememberChatDeliveryWork
    },
    store: notificationWorkerStore,
    system: notificationWorkerSystem,
    ...options
  });
}

it.each([
  ['channel', '2026-12-04T08:00:20Z', undefined, '有新聊天消息'],
  ['channel', null, undefined, '站内消息发表了回复'],
  ['channel', '2026-12-04T08:00:10Z', undefined, '站内消息发表了回复'],
  ['channel', '2026-12-04T08:00:20Z', chatTime, '站内消息发表了回复'],
  ['channel', '2026-12-04T08:00:20Z', 'invalid', '有新聊天消息'],
  ['thread', '2026-12-04T08:00:20Z', undefined, '有新聊天消息']
] as const)(
  'orders one chat and one forum reply by verified times, then deduplicates (%s, history=%s, notification=%s)',
  async (target, historyTime, notificationTime, first) => {
    const thread = target === 'thread';
    await seedChatBaseline(
      thread
        ? {
            threads: {
              '71:7': {
                phase: 'observed',
                anchor: {
                  orderedIds: [100],
                  latestCreatedAtMs: Date.parse(chatTime)
                }
              }
            }
          }
        : {}
    );
    const fetcher = chatFetcher(({ pathname }) => {
      if (pathname === '/notifications') {
        const reply = { id: 550, notification_type: 2, created_at: '2026-12-04T08:00:10Z' };
        if (thread) return forumNotifications(reply, threadNotification(551, 101));
        if (!notificationTime) return forumNotifications(reply);
        return forumNotifications(reply, {
          id: 551,
          notification_type: 29,
          created_at: notificationTime,
          data: { chat_channel_id: 71, chat_message_id: 101 }
        });
      }
      if (pathname === '/chat/api/me/channels') return chatDirectory([{ id: 71, head: 101, unread: thread ? 0 : 1 }]);
      if (thread) {
        expect(pathname).toBe('/chat/api/channels/71/threads/7/messages');
        return threadPage([threadMessage(101, historyTime)]);
      }
      expect(pathname).toBe('/chat/api/channels/71/messages');
      return chatPage([chatMessage(101, 71, historyTime)]);
    });
    expectDelivery(await runChatDelivery(fetcher), 2);
    expect(native.present.mock.calls[0]).toContain(first + '，另有 1 条新互动');
    expect((await readChatLedger()).deliveredIds).toEqual(expect.arrayContaining(['550', 'chat-message:101']));
    expectDelivery(await runChatDelivery(fetcher), 0);
    expect(native.present).toHaveBeenCalledTimes(1);
  }
);

it.each([29, 32, 33, 31])('keeps type %i with an unusable chat message ID out of delivery', async (type) => {
  await seedChatDelivery();
  const events = captureDiagnosticEvents();
  const fetcher = chatFetcher(({ pathname }) => {
    if (pathname === '/chat/api/me/channels') return chatDirectory([]);
    expect(pathname).toBe('/notifications');
    return forumNotifications({
      id: 551,
      notification_type: type,
      data: { ...(type === 31 ? { chat_channel_id: 71 } : {}), chat_message_id: '9007199254740992' }
    });
  });

  expectDelivery(await runChatDelivery(fetcher), 0);
  expect(native.present).not.toHaveBeenCalled();
  expect((await readChatLedger()).deliveredIds).not.toContain('551');
  const partial = events.some(
    (event) =>
      event.operation === 'notification-delivery' && event.outcome === 'partial' && event.reason === 'invalid_response'
  );
  expect(partial).toBe(type !== 31);
});

it.each([undefined, 2, 3] as const)(
  'silently upgrades chat baseline version %s through page two while delivering a forum reply',
  async (chatBaselineVersion) => {
    await seedChatDelivery({ deliveredIds: ['549'] });
    const old = JSON.parse(native.storage.get(NOTIFICATION_STORAGE_KEY)!);
    Object.assign(old.sources.linuxdo, {
      chatBaselineReady: true,
      chatBaselineVersion,
      chatChannelBaselineBoundary: { 71: { maxId: 1000, threadCutoffCreatedAtMs: Date.parse(nextChatTime) } }
    });
    native.storage.set(NOTIFICATION_STORAGE_KEY, JSON.stringify(old));
    let oldest = 39;
    const fetcher = chatFetcher((url) => {
      switch (url.pathname) {
        case '/notifications':
          return forumNotifications({ id: 550, notification_type: 2 });
        case '/chat/api/me/channels':
          return chatDirectory([{ id: 71, head: oldest + 30, unread: 31 }]);
        case '/chat/api/channels/71/messages':
          return targetMessageId(url) === String(oldest + 1)
            ? chatPage([chatMessage(oldest, 71), chatMessage(oldest + 1, 71)])
            : chatPage(
                Array.from({ length: 30 }, (_, index) => chatMessage(oldest + 1 + index, 71)),
                true
              );
        default:
          throw new Error(`Unexpected fixture request ${url.pathname}`);
      }
    });

    expectDelivery(await runChatDelivery(fetcher), 1);
    expect(native.present.mock.calls[0]).toContain('站内消息发表了回复');
    expect(await readChatLedger()).toMatchObject({
      chat: { version: 4, window: { kind: 'complete' } },
      deliveredIds: expect.arrayContaining(['550', 'chat-message:39'])
    });
    expectDelivery(await runChatDelivery(fetcher), 0);
    oldest = 70;
    expectDelivery(await runChatDelivery(fetcher), 31);
    expect((await readChatLedger()).deliveredIds).toContain('chat-message:70');
  }
);

it.each(['HTTP Date', 'response body', 'invalid HTTP Date'])(
  'anchors a [59 + 2] truncated baseline to the %s and absorbs its omitted thread reply',
  async (clock) => {
    await seedChatDelivery();
    const baselineTime = '2026-12-04T08:02:00.000Z';
    const oldReplyTime = '2026-12-04T08:01:31.000Z';
    const replyNotice = (id: number) =>
      threadNotification(id, id, id === 101 ? oldReplyTime : '2026-12-04T08:03:00.000Z');
    const olderNotifications = Array.from({ length: 60 }, (_, index) => ({
      id: index + 1,
      notification_type: 5,
      created_at: index === 0 && clock !== 'HTTP Date' ? baselineTime : '2026-12-04T08:01:45.000Z'
    }));
    const confirmations: string[] = [];
    const baselineOffsets: number[] = [];
    let poll = 0;
    const fetcher = chatFetcher(async (url) => {
      if (url.pathname === '/chat/api/me/channels') {
        const directory = chatDirectory([{ id: 71, head: 90, unread: 0 }]);
        if (clock !== 'response body') return directory;
        return Response.json({
          ...(await directory.json()),
          public_channels: [{ id: 72, last_message: { id: 120, created_at: '2026-12-04T08:04:00Z' } }]
        });
      }
      if (url.pathname === '/notifications') {
        if (poll === 0) {
          const offset = Number(url.searchParams.get('offset'));
          baselineOffsets.push(offset);
          const date =
            clock === 'response body'
              ? undefined
              : clock === 'invalid HTTP Date'
                ? '2040'
                : offset === 0
                  ? 'Fri, 04 Dec 2026 08:02:00 GMT'
                  : 'Fri, 04 Dec 2026 08:04:00 GMT';
          return noticePage(
            offset === 0 ? olderNotifications.slice(0, 59) : [olderNotifications[59], replyNotice(101)],
            { total: 61, date }
          );
        }
        const notifications = poll === 1 ? [replyNotice(101)] : [replyNotice(103), replyNotice(102)];
        return noticePage(notifications, { date: 'Fri, 04 Dec 2026 08:04:00 GMT' });
      }
      const messageId = threadTarget(url)!;
      confirmations.push(messageId);
      const createdAt =
        messageId === '101'
          ? oldReplyTime
          : messageId === '102'
            ? '2026-12-04T08:02:00.900Z'
            : '2026-12-04T08:02:01.000Z';
      return Response.json({ messages: [threadMessage(Number(messageId), createdAt)] });
    });

    expectDelivery(await runChatDelivery(fetcher), 0);
    expect(baselineOffsets).toEqual([0, 59]);
    expect((await readChatLedger()).deliveredIds).not.toContain('chat-message:101');
    poll = 1;
    expectDelivery(await runChatDelivery(fetcher), 0);
    expect(confirmations).toEqual(['101']);
    expect((await readChatLedger()).deliveredIds).toContain('chat-message:101');
    expect(native.present).not.toHaveBeenCalled();
    poll = 2;
    const record = vi.fn(notificationWorkerStore.record);
    expectDelivery(await runChatDelivery(fetcher, { store: { ...notificationWorkerStore, record } }), 1);
    expect(record.mock.calls[0]?.[2].newIds).toEqual(['chat-message:103']);
    expect(confirmations).toEqual(['101', '103', '102']);
    expect(native.present).toHaveBeenCalledTimes(1);
    expect(await readChatLedger()).toMatchObject({
      chat: { window: { kind: 'truncated', firstPageTimeMs: Date.parse(baselineTime) } },
      deliveredIds: expect.arrayContaining(['chat-message:102', 'chat-message:103'])
    });

    expectDelivery(await runChatDelivery(fetcher), 0);
    expect(confirmations).toEqual(['101', '103', '102']);
  }
);

it('delivers a verified thread reply while the 61st channel waits for its first main-stream scan', async () => {
  await seedChatDelivery();
  const channels = Array.from({ length: 61 }, (_, index) => ({
    id: index + 1,
    head: 1000 - index,
    unread: 1,
    mentions: index === 60 ? 1 : 0
  }));
  const lastChannel = channels[60]!;
  let laterMessage = false;
  let threadNotices = false;
  const confirmations: string[] = [];
  const fetcher = chatFetcher(({ pathname, searchParams }) => {
    if (pathname === '/notifications')
      return threadNotices
        ? forumNotifications(...[1201, 1202].map((id) => threadNotification(id + 10000, id, nextChatTime, 7, 61)))
        : forumNotifications();
    if (pathname === '/chat/api/me/channels') return chatDirectory(channels, { 61: { 7: chatTime } });
    if (pathname === '/chat/api/channels/61/threads/7/messages') {
      const target = searchParams.get('target_message_id');
      if (target) confirmations.push(target);
      return threadPage([
        threadMessage(target ? Number(target) : 1201, target === '1202' ? nextChatTime : chatTime, 7, 61)
      ]);
    }
    const channel = channels.find(({ id }) => pathname === `/chat/api/channels/${id}/messages`);
    if (!channel) throw new Error(`Unexpected fixture request ${pathname}`);
    const messages = [chatMessage(channel.head, channel.id)];
    if (laterMessage && channel === lastChannel) messages.push(chatMessage(1001, 61, nextChatTime));
    return chatPage(messages);
  });

  expectDelivery(await runChatDelivery(fetcher), 0);
  expect((await readChatLedger()).chat).toMatchObject({
    channels: { 61: { phase: 'pending' } },
    threads: { '61:7': { phase: 'observed', anchor: { orderedIds: [1201] } } }
  });
  threadNotices = true;
  expectDelivery(await runChatDelivery(fetcher), 1);
  expect(confirmations).toEqual(['1202']);
  expect((await readChatLedger()).chat?.channels['61']).toEqual({ phase: 'pending' });
  channels[0]!.unread = 0;
  expectDelivery(await runChatDelivery(fetcher), 0);
  expect(await readChatLedger()).toMatchObject({
    chat: { channels: { 61: { phase: 'observed' } } },
    deliveredIds: expect.arrayContaining(['chat-message:940'])
  });
  expect(native.present).toHaveBeenCalledTimes(1);
  laterMessage = true;
  lastChannel.unread = 2;
  expectDelivery(await runChatDelivery(fetcher), 1);
  expect(native.present).toHaveBeenCalledTimes(2);
  expect((await readChatLedger()).deliveredIds).toContain('chat-message:1001');
});

it('preserves a row-capped boundary for muted and mention-only channels', async () => {
  await seedChatDelivery();
  const channel = { id: 71, head: 90, unread: 90, muted: false, mentions: 0 };
  const fetcher = chatFetcher((url) => {
    if (url.pathname === '/notifications') {
      return channel.muted
        ? forumNotifications({
            id: 550,
            notification_type: 29,
            data: { chat_channel_id: 71, chat_message_id: 91 },
            created_at: nextChatTime
          })
        : forumNotifications();
    }
    if (url.pathname === '/chat/api/me/channels') return chatDirectory([channel]);
    expect(url.pathname).toBe('/chat/api/channels/71/messages');
    const target = Number(targetMessageId(url));
    const start = target ? target - 30 : 61;
    return chatPage(
      idsFrom(start, 30).map((id) => chatMessage(id, 71)),
      start > 1
    );
  });

  expectDelivery(await runChatDelivery(fetcher), 0);
  const saved = await readChatLedger();
  expect(saved.chat?.channels).toEqual({
    71: {
      phase: 'observed',
      bounded: true,
      threadActivity: false,
      anchor: {
        latestCreatedAtMs: Date.parse(chatTime),
        orderedIds: idsFrom(1)
      }
    }
  });
  expect(saved.deliveredIds).toHaveLength(60);
  expect(saved.deliveredIds.at(-1)).toBe('chat-message:31');
  channel.muted = true;
  channel.unread = 0;
  expectDelivery(await runChatDelivery(fetcher), 0);
  expect((await readChatLedger()).chat?.channels).toEqual(saved.chat?.channels);
  expect((await readChatLedger()).deliveredIds).not.toContain('chat-message:91');
  channel.muted = false;
  channel.mentions = 1;
  expectDelivery(await runChatDelivery(fetcher), 0);
  expect((await readChatLedger()).chat?.channels).toEqual(saved.chat?.channels);
  channel.mentions = 0;
  expectDelivery(await runChatDelivery(fetcher), 0);
  expect((await readChatLedger()).chat?.channels).toEqual({});
  expect(native.present).not.toHaveBeenCalled();
});

it.each(['sibling thread tail', 'channel head'])(
  'uses first-page time for an untracked thread when the %s is newer',
  async (observation) => {
    await seedChatDelivery();
    const cutoffDate = 'Fri, 04 Dec 2026 08:00:00 GMT';
    const older = Array.from({ length: 61 }, (_, index) => ({
      id: index + 1,
      notification_type: 5,
      created_at: chatTime
    }));
    const laterReply = '2026-12-04T08:00:02Z';
    const siblingTail = '2026-12-04T08:00:05Z';
    let poll = 0;
    const confirmed: number[] = [];
    const note = (id: number, thread: number, created_at: string) =>
      threadNotification(id + 10000, id, created_at, thread);
    const fetcher = chatFetcher((url) => {
      if (url.pathname === '/notifications') {
        if (poll) return forumNotifications(note(1190, 8, laterReply), note(1201, 7, siblingTail));
        return noticePage(url.searchParams.has('offset') ? older.slice(59) : older.slice(0, 59), {
          total: 61,
          date: cutoffDate
        });
      }
      if (url.pathname === '/chat/api/me/channels') {
        const channel =
          observation === 'channel head'
            ? { id: 71, head: 1202, unread: 0, headCreatedAt: siblingTail }
            : { id: 71, head: 90, unread: 0 };
        return chatDirectory([channel], { 71: { 7: siblingTail } });
      }
      if (url.pathname === '/chat/api/channels/71/threads/7/messages')
        return threadPage([threadMessage(1201, siblingTail)]);
      expect(url.pathname).toBe('/chat/api/channels/71/threads/8/messages');
      const id = Number(targetMessageId(url));
      confirmed.push(id);
      return Response.json({ messages: [threadMessage(id, laterReply, 8)] });
    });
    expectDelivery(await runChatDelivery(fetcher), 0);
    poll++;
    expectDelivery(await runChatDelivery(fetcher), 1);
    expect(confirmed).toEqual([1190]);
    expect((await readChatLedger()).deliveredIds).toEqual(
      expect.arrayContaining(['chat-message:1190', 'chat-message:1201'])
    );
  }
);

it.each(['page limit', 'page failure', 'deleted cursor'] as const)(
  'resumes thread work after a directory omission and %s',
  async (scenario) => {
    await seedChatDelivery();
    let poll = 0;
    const newTime = '2026-12-04T08:00:02Z';
    const seen: string[] = [];
    const fetcher = chatFetcher((url) => {
      if (url.pathname === '/notifications') {
        return poll === 0 || poll === 2
          ? forumNotifications()
          : forumNotifications(
              threadNotification(poll === 1 ? 551 : 552, poll === 1 ? 104 : 105, poll === 1 ? nextChatTime : newTime)
            );
      }
      if (url.pathname === '/chat/api/me/channels') {
        return chatDirectory([{ id: 71, head: 90, unread: 0, mentions: 1 }], {
          71: poll === 1 ? { 8: chatTime } : { 7: chatTime, 8: chatTime }
        });
      }
      if (url.pathname === '/chat/api/channels/71/threads/8/messages') {
        return threadPage([threadMessage(201, chatTime, 8)]);
      }
      const cursor = threadTarget(url);
      seen.push(cursor ?? 'tail');
      if (scenario === 'page failure' && poll === 0 && cursor) return new Response('{}', { status: 503 });
      if (scenario === 'deleted cursor' && poll === 2 && cursor === '103') {
        return new Response('{}', { status: 404 });
      }
      const messageId = poll === 0 ? (cursor ? Number(cursor) + 1 : 101) : poll < 3 ? 104 : 105;
      return threadPage(
        [threadMessage(messageId, poll === 0 ? chatTime : poll < 3 ? nextChatTime : newTime)],
        poll === 0
      );
    });
    const prior = scenario === 'page failure' ? ['tail', '101'] : ['tail', '101', '102'];
    const cursor = scenario === 'page failure' ? 101 : 103;
    expectDelivery(await runChatDelivery(fetcher), 0);
    expect(seen).toEqual(prior);
    expect((await readChatLedger()).chat?.threads).toMatchObject({
      '71:7': { phase: 'pending', cursor },
      '71:8': { phase: 'observed', anchor: { orderedIds: [201] } }
    });
    poll++;
    expectDelivery(await runChatDelivery(fetcher), 0);
    expect(seen).toEqual(prior);
    expect((await readChatLedger()).chat?.threads['71:7']).toMatchObject({ phase: 'pending', cursor });
    expect((await readChatLedger()).deliveredIds).not.toContain('chat-message:104');
    expect((await readChatLedger()).chat?.pending).toMatchObject([{ target: { messageId: 104 } }]);
    poll++;
    expectDelivery(await runChatDelivery(fetcher), 0);
    const resumed = [...prior, String(cursor), ...(scenario === 'deleted cursor' ? ['tail'] : [])];
    expect(seen).toEqual(resumed);
    expect((await readChatLedger()).chat?.threads['71:7']).toMatchObject({
      phase: 'observed',
      anchor: { orderedIds: scenario === 'page failure' ? [101, 104] : [101, 102, 103, 104] }
    });
    expect((await readChatLedger()).deliveredIds).toContain('chat-message:104');
    expect((await readChatLedger()).chat?.pending).toEqual([]);
    poll++;
    expectDelivery(await runChatDelivery(fetcher), 1);
    expectDelivery(await runChatDelivery(fetcher), 0);
    expect(seen).toEqual([...resumed, '105']);
    expect(native.present).toHaveBeenCalledTimes(1);
  }
);

it.each(['new', 'already waiting', 'later tail includes the reply', 'proved by channel history'] as const)(
  'retries a confirmed thread reply after native failure (%s)',
  async (scenario) => {
    const target = { kind: 'thread', channelId: '71', threadId: '7', messageId: 106 } as const;
    await seedChatBaseline({
      threads: { '71:7': { phase: 'pending' } },
      pending: scenario === 'already waiting' ? [{ target, rule: { kind: 'await-thread-tail' } }] : []
    });
    let poll = 0;
    const tailIncludesReply = scenario === 'later tail includes the reply';
    const provedByHistory = scenario === 'proved by channel history';
    const requests: string[] = [];
    const fetcher = chatFetcher((url) => {
      if (url.pathname === '/notifications') {
        return poll > 0 || provedByHistory ? forumNotifications() : forumNotifications(threadNotification(551, 106));
      }
      if (url.pathname === '/chat/api/me/channels') {
        return chatDirectory(
          [{ id: 71, head: provedByHistory ? 106 : 90, unread: provedByHistory ? 1 : 0, mentions: 1 }],
          poll === 0 || (poll === 1 && (tailIncludesReply || provedByHistory)) ? { 71: { 7: null } } : {}
        );
      }
      if (provedByHistory && url.pathname === '/chat/api/channels/71/messages') {
        return poll === 1 ? new Response('{}', { status: 503 }) : chatPage([threadMessage(106, nextChatTime)]);
      }
      const id = threadTarget(url);
      requests.push(id ?? 'tail');
      if (id && poll === 1 && tailIncludesReply) return new Response('{}', { status: 503 });
      return threadPage(
        (id || poll === 1 ? [105, 106] : [105]).map((messageId) =>
          threadMessage(messageId, provedByHistory ? (messageId === 105 ? chatTime : nextChatTime) : null)
        )
      );
    });
    native.present.mockRejectedValueOnce(new Error('native unavailable'));
    expectDelivery(await runChatDelivery(fetcher), 0, 1);
    expect((await readChatLedger()).deliveredIds).not.toContain('chat-message:106');
    poll++;
    if (tailIncludesReply) {
      expectDelivery(await runChatDelivery(fetcher), 0);
      poll++;
    }
    expectDelivery(await runChatDelivery(fetcher), 1);
    expectDelivery(await runChatDelivery(fetcher), 0);
    const expectedRequests = provedByHistory
      ? ['tail', 'tail', '106']
      : tailIncludesReply
        ? ['tail', '106', 'tail', '106', '106']
        : ['tail', '106', '106'];
    expect(requests).toEqual(expectedRequests);
    expect((await readChatLedger()).chat?.pending).toEqual([]);
  }
);

it('preserves a resumed thread cursor that was previously observed outside the anchor window', async () => {
  await seedChatBaseline({
    threads: {
      '71:7': { phase: 'pending', cursor: 90, anchor: { orderedIds: idsFrom(1) } },
      '71:8': { phase: 'observed', anchor: { orderedIds: [201] } }
    }
  });
  const targets: string[] = [];
  let allowResume = false;
  const fetcher = chatFetcher((url) => {
    if (url.pathname === '/notifications') return forumNotifications();
    if (url.pathname === '/chat/api/me/channels') {
      return chatDirectory([{ id: 71, head: 100, unread: 0, mentions: 1 }], { 71: { 7: null } });
    }
    const target = threadTarget(url);
    targets.push(target ?? 'tail');
    if (target === '90') return new Response('{}', { status: 404 });
    if (target === '1' && !allowResume) return new Response('{}', { status: 503 });
    const messages =
      target === null
        ? [chatMessage(91, 71, '2026-12-04T07:59:58Z'), chatMessage(92, 71, '2026-12-04T07:59:59Z'), chatMessage(1, 71)]
        : [chatMessage(2, 71, nextChatTime)];
    return threadPage(
      messages.map((message) => ({ ...message, thread_id: 7 })),
      target === null
    );
  });
  expectDelivery(await runChatDelivery(fetcher), 0);
  expect(targets).toEqual(['90', 'tail', '1']);
  expect((await readChatLedger()).chat?.threads).toMatchObject({
    '71:7': { phase: 'pending', cursor: 1 },
    '71:8': { phase: 'observed', anchor: { orderedIds: [201] } }
  });
  allowResume = true;
  expectDelivery(await runChatDelivery(fetcher), 0);
  expect(targets).toEqual(['90', 'tail', '1', '1']);
  expect((await readChatLedger()).chat?.threads['71:7']?.phase).toBe('observed');
});

it('delivers after a surviving main-stream anchor when the baseline has no oldest timestamp', async () => {
  await seedChatDelivery();
  const channel = { id: 71, head: 90, unread: 70 };
  let steady = false;
  const history = (first: number, last: number) =>
    Array.from({ length: last - first + 1 }, (_, index) => {
      const id = first + index;
      return chatMessage(id, 71, id === 21 || id === 91 ? null : chatTime);
    });
  const fetcher = chatFetcher((url) => {
    if (url.pathname === '/notifications') return forumNotifications();
    if (url.pathname === '/chat/api/me/channels') return chatDirectory([channel]);
    expect(url.pathname).toBe('/chat/api/channels/71/messages');
    switch (targetMessageId(url)) {
      case '68':
        return chatPage(history(45, 68), true);
      case '45':
        return chatPage(history(21, 45));
      default:
        return chatPage(history(68, steady ? 91 : 90), true);
    }
  });
  expectDelivery(await runChatDelivery(fetcher), 0);
  expect((await readChatLedger()).chat?.channels[71]).toMatchObject({ phase: 'observed', bounded: true });
  steady = true;
  expectDelivery(await runChatDelivery(fetcher), 1);
  expectDelivery(await runChatDelivery(fetcher), 0);
});

it.each(['fast channel scan', 'consecutive slow channel scans', 'foreground rows'] as const)(
  'confirms and delivers a non-inline thread message with %s',
  async (scenario) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const slow = scenario === 'consecutive slow channel scans';
    const boundary = observedChannel(90, chatTime);
    await seedChatBaseline({
      window: { kind: 'complete', firstPageTimeMs: Date.parse(chatTime) },
      channels: { 71: boundary }
    });
    let messageId = 91;
    const channelAborted = vi.fn();
    const threadStarted = vi.fn();
    const fetcher = chatFetcher(async (url, init) => {
      if (url.pathname === '/notifications') {
        expect(scenario).not.toBe('foreground rows');
        return forumNotifications(threadNotification(messageId, messageId, chatTime));
      }
      if (url.pathname === '/chat/api/me/channels') return chatDirectory([{ id: 71, head: 90, unread: 1 }]);
      if (url.pathname === '/chat/api/channels/71/messages') {
        if (slow) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 11_500);
            init?.signal?.addEventListener(
              'abort',
              () => {
                clearTimeout(timer);
                channelAborted(performance.now());
                resolve();
              },
              { once: true }
            );
          });
        }
        return chatPage([chatMessage(90, 71)]);
      }
      expect(threadTarget(url)).toBe(String(messageId));
      threadStarted(performance.now());
      if (slow) await new Promise<void>((resolve) => setTimeout(resolve, 1500));
      return Response.json({ messages: [threadMessage(messageId, nextChatTime)] });
    });

    for (const id of slow ? [91, 92] : [91]) {
      messageId = id;
      const started = performance.now();
      const commitAt = vi.fn();
      const record = vi.fn<typeof notificationWorkerStore.record>((...args) => {
        commitAt(performance.now());
        return notificationWorkerStore.record(...args);
      });
      const round = runChatDelivery(fetcher, {
        deadlineMs: 22_000,
        store: { ...notificationWorkerStore, record },
        ...(scenario === 'foreground rows'
          ? {
              flow: 'foreground',
              foregroundSnapshot: () => ({
                deliveryRows: [
                  {
                    source: chatSource,
                    id: String(id),
                    kind: 'chat',
                    unread: true,
                    actor: { name: '' },
                    createdAt: chatTime,
                    chatMessageId: String(id),
                    chatChannelId: '71',
                    chatThreadId: '7',
                    chatTargetKind: 'thread'
                  }
                ]
              })
            }
          : {})
      });
      await vi.advanceTimersByTimeAsync(slow ? 11_500 : 0);
      if (!record.mock.calls.length) await vi.advanceTimersByTimeAsync(11_000);
      expectDelivery(await round, 1);
      expect(threadStarted).toHaveBeenLastCalledWith(started + (slow ? 10_000 : 0));
      expect(commitAt).toHaveBeenLastCalledWith(started + (slow ? 11_500 : 0));
      if (slow) {
        expect(channelAborted).toHaveBeenLastCalledWith(started + 10_000);
      }
      expect((await readChatLedger()).chat?.channels).toEqual({ 71: boundary });
      expect((await readChatLedger()).deliveredIds).toContain(`chat-message:${id}`);
    }
    expect(native.present).toHaveBeenCalledTimes(slow ? 2 : 1);
  }
);

it.each([
  { label: 'missing tracking', invalidTracking: undefined },
  { label: 'array instead of tracking', invalidTracking: [] },
  {
    label: 'misformatted thread ID',
    invalidTracking: { 71: { unread_count: 1 } },
    invalidOverview: { 71: { '07': null } }
  }
])(
  'leaves chat baseline uninitialized with $label and delivers each new incoming message once',
  async ({ invalidTracking, invalidOverview }) => {
    await seedChatDelivery({ deliveredIds: ['550'] });
    const message = (id: number, userId: number) => ({
      id,
      chat_channel_id: 71,
      user: { id: userId, username: userId === 7 ? 'Alice' : 'bob' },
      created_at: '2026-12-04T06:00:00Z',
      message: 'Private conversation text'
    });
    let messages = [message(100, 9), message(101, 9)];
    let validTracking = false;
    const chatNotice = (id: number, type: number, messageId: number) => ({
      id,
      notification_type: type,
      read: false,
      created_at: '2026-12-04T06:00:00Z',
      data: { chat_channel_id: 71, chat_message_id: messageId }
    });
    const notifications: ReturnType<typeof chatNotice>[] = [];
    const fetcher = chatFetcher(({ pathname: path }) => {
      if (path === '/chat/api/me/channels') {
        return Response.json({
          direct_message_channels: [
            { id: 71, last_message: messages.at(-1), current_user_membership: { last_read_message_id: 100 } }
          ],
          public_channels: [],
          tracking: {
            channel_tracking: validTracking ? { 71: { unread_count: messages.length - 1 } } : invalidTracking
          },
          unread_thread_overview: validTracking ? undefined : invalidOverview
        });
      }
      if (path === '/chat/api/channels/71/messages') {
        return chatPage(messages);
      }
      expect(path).toBe('/notifications');
      return noticePage(notifications);
    });
    const run = (flow: 'foreground' | 'background') => runChatDelivery(fetcher, { flow });

    expect(await run('foreground')).toMatchObject({ delivered: 0, failedSources: 0 });
    expect((await readChatLedger()).chat).toBeUndefined();
    validTracking = true;
    expect(await run('foreground')).toMatchObject({ delivered: 0, failedSources: 0 });
    expect((await readChatLedger()).chat).toMatchObject({ version: 4 });
    expect(native.present).not.toHaveBeenCalled();
    expect((await readChatLedger()).deliveredIds).toEqual(expect.arrayContaining(['550', 'chat-message:101']));

    messages = [...messages, message(102, 9), message(103, 7)];
    notifications.push(chatNotice(551, 29, 102));
    expect(await run('background')).toMatchObject({ delivered: 1, failedSources: 0 });
    expect(native.present).toHaveBeenCalledTimes(1);
    expect(native.present.mock.calls[0]).toEqual(expect.arrayContaining(['有新聊天消息']));
    expect(native.present.mock.calls[0]?.join(' ')).not.toContain('Private conversation text');
    expect(await run('foreground')).toMatchObject({ delivered: 0, failedSources: 0 });
    expect(native.present).toHaveBeenCalledTimes(1);
    expect((await readChatLedger()).deliveredIds).not.toContain('chat-message:103');

    notifications.push(chatNotice(552, 40, 104));
    expect(await run('foreground')).toMatchObject({ delivered: 1, failedSources: 0 });
    expect(native.present).toHaveBeenCalledTimes(2);
    notifications.push(chatNotice(553, 40, 103));
    expect(await run('background')).toMatchObject({ delivered: 0, failedSources: 0 });
    expect(native.present).toHaveBeenCalledTimes(2);
  }
);

it.each(['chat times out', 'account switches', 'reserve already reached'] as const)(
  'protects ordinary notification delivery when %s',
  async (scenario) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const source = chatSource;
    const identityKey = chatIdentity;
    await seedChatDelivery();
    const ordinary: ForumNotification = informationNotification({
      source,
      id: '1',
      actor: { name: 'bob' },
      title: 'Reply',
      unread: true
    });
    const pageStarted = Promise.withResolvers<void>();
    const pendingPage = Promise.withResolvers<void>();
    const chatStarted = Promise.withResolvers<void>();
    const readDirectory = vi.fn<typeof linuxDoNotificationAdapter.chatDelivery.readDirectory>((_access) => {
      chatStarted.resolve();
      return new Promise<never>(() => {});
    });
    const record = vi.fn(notificationWorkerStore.record);
    const round = runNotificationBackgroundWorker({
      candidateCurrent: () => true,
      sources: [source],
      sourceAllowed: () => true,
      network: {
        restoreProxy: async () => undefined,
        probeAccess: async () => ({ fetcher: unexpectedFetch, identityKey, userId: 'alice' }),
        listPage: async () => {
          pageStarted.resolve();
          if (scenario === 'reserve already reached') await pendingPage.promise;
          return completeNotificationPage([ordinary]);
        }
      },
      chat: {
        reader: { ...linuxDoNotificationAdapter.chatDelivery, readDirectory },
        remember: notificationWorkerStore.rememberChatDeliveryWork
      },
      store: { ...notificationWorkerStore, record },
      system: notificationWorkerSystem
    });
    await pageStarted.promise;
    if (scenario === 'reserve already reached') {
      await vi.advanceTimersByTimeAsync(45_000);
      pendingPage.resolve();
    } else {
      await chatStarted.promise;
    }
    if (scenario === 'account switches') await resetNotificationSourceIdentity(source, 'linuxdo:bob');
    const beforeDelivery = await loadNotificationState();
    await vi.advanceTimersByTimeAsync(50_000);
    if (scenario === 'account switches') {
      expect(await round).toMatchObject({ status: 'success', delivered: 0 });
      expectNoCalls({ record, present: native.present });
      expect(await loadNotificationState()).toEqual(beforeDelivery);
    } else {
      expect(await round).toMatchObject({ status: 'success', delivered: 1 });
      expectCalledOnce({ present: native.present, record });
      const committed = (await loadNotificationState()).sources[source];
      expect(committed.chat).toBeUndefined();
      expect(committed.deliveredIds).toEqual(['1']);
      expect(committed.backgroundCheck).toEqual({ at: expect.any(String), outcome: 'chat-incomplete' });
    }
    if (scenario === 'reserve already reached') expect(readDirectory).not.toHaveBeenCalled();
    else expect(readDirectory.mock.calls[0]?.[0].signal?.aborted).toBe(true);
  }
);

describe('notification delivery settlement', () => {
  const item = (id: string, unread = true, title = '回复'): ForumNotification =>
    informationNotification({ source: 'nodeseek', id, actor: { name: '甲' }, title, unread });

  function nodeSeekWorker(
    listPage: NotificationWorkerDependencies['network']['listPage'],
    userId = '7'
  ): NotificationWorkerDependencies {
    return {
      candidateCurrent: () => true,
      sources: ['nodeseek'],
      sourceAllowed: () => true,
      network: {
        restoreProxy: async () => undefined,
        probeAccess: async () => ({ fetcher: unexpectedFetch, identityKey: `nodeseek:${userId}`, userId }),
        listPage
      },
      store: notificationWorkerStore,
      system: notificationWorkerSystem
    };
  }

  async function seedDeliveryBeforeSwitch(previous: string) {
    const identityKey = 'nodeseek:7';
    const state = defaultNotificationState();
    state.globalEnabled = true;
    state.hasOptedIn = true;
    state.sources.nodeseek = { intentEnabled: true, identityKey, baselineReady: true, deliveredIds: [previous] };
    await saveNotificationState(state);
    return identityKey;
  }
  async function delivery(pages: NotificationPage[], baselineReady = false) {
    const state = defaultNotificationState();
    state.globalEnabled = true;
    state.sources.nodeseek = {
      ...state.sources.nodeseek,
      intentEnabled: true,
      identityKey: 'nodeseek:7',
      baselineReady
    };
    await saveNotificationState(state);
    const presentDigest = vi.fn(async (_source, _digest, identifier) => identifier);
    const listPage = vi.fn(async (_source, _access, _signal, cursor?: string | null) => pages[Number(cursor) || 0]);
    const run = () =>
      runNotificationBackgroundWorker({
        ...nodeSeekWorker(listPage),
        system: {
          permissionGranted: async () => true,
          reconcileDigests: async () => undefined,
          presentDigest,
          dismissDigest: async () => undefined
        }
      });
    return { run, presentDigest, listPage };
  }

  it.each(['invalid', 'partial'] as const)(
    'keeps the initial baseline untouched after a %s scan, then quietly accepts the first complete scan',
    async (quality) => {
      const pages: NotificationPage[] = [
        { items: quality === 'partial' ? [item('old')] : [], cursor: null, hasMore: false, quality }
      ];
      const worker = await delivery(pages);
      expect(await worker.run()).toMatchObject({ failedSources: 1, delivered: 0 });
      expect((await loadNotificationState()).sources.nodeseek).toMatchObject({
        baselineReady: false,
        deliveredIds: []
      });
      expect((await loadNotificationState()).sources.nodeseek.lastSuccessAt).toBeUndefined();
      pages[0] = completeNotificationPage([item('old')]);
      await worker.run();
      expect(worker.presentDigest).not.toHaveBeenCalled();
      pages[0].items.push(item('new'));
      expect(await worker.run()).toMatchObject({ delivered: 1, failedSources: 0 });
      expect(worker.presentDigest).toHaveBeenCalledTimes(1);
    }
  );

  it('keeps a legacy private-message baseline through a partial scan and silently replaces it only after a complete scan', async () => {
    const message = (id: string): ForumNotification => ({
      ...item(id),
      kind: 'private-message',
      target: { type: 'private-conversation', conversationId: '9' }
    });
    const pages: NotificationPage[] = [
      { items: [message('message:101'), item('reply-to-me:50')], cursor: null, hasMore: false, quality: 'partial' }
    ];
    const worker = await delivery(pages, true);
    const initial = await loadNotificationState();
    initial.hasOptedIn = true;
    initial.sources.nodeseek = {
      ...initial.sources.nodeseek,
      deliveredIds: ['message:fallback:legacy', 'reply-to-me:50'],
      unreadCount: 3,
      notificationIdentifier: 'previous-digest',
      lastSuccessAt: '2026-09-18T00:00:00.000Z'
    };
    initial.sources.linuxdo = {
      intentEnabled: true,
      identityKey: 'linuxdo:8',
      baselineReady: true,
      deliveredIds: ['202'],
      unreadCount: 1
    };
    const previous = await saveNotificationState(initial);
    native.write.mockClear();

    expect(await worker.run()).toMatchObject({ failedSources: 1, delivered: 0 });
    expect(await loadNotificationState()).toEqual(previous);
    expectNoCalls({ write: native.write, presentDigest: worker.presentDigest });

    pages[0].quality = 'complete';
    expect(await worker.run()).toMatchObject({ failedSources: 0, delivered: 0 });
    expect(worker.presentDigest).not.toHaveBeenCalled();
    const rebuilt = await loadNotificationState();
    expect(rebuilt).toMatchObject({ globalEnabled: true, hasOptedIn: true });
    expect(rebuilt.sources.nodeseek).toMatchObject({
      intentEnabled: true,
      identityKey: 'nodeseek:7',
      baselineReady: true,
      deliveredIds: ['message:101', 'reply-to-me:50'],
      unreadCount: 3,
      notificationIdentifier: 'previous-digest'
    });
    expect(rebuilt.sources.linuxdo).toEqual(previous.sources.linuxdo);
    expect(rebuilt.sources.yaohuo).toEqual(previous.sources.yaohuo);

    pages[0].items[0] = message('message:102');
    expect(await worker.run()).toMatchObject({ failedSources: 0, delivered: 1 });
    expect(await worker.run()).toMatchObject({ failedSources: 0, delivered: 0 });
    expect(worker.presentDigest).toHaveBeenCalledTimes(1);
    expect((await loadNotificationState()).sources.nodeseek.deliveredIds).toEqual([
      'message:102',
      'reply-to-me:50',
      'message:101'
    ]);
  });

  it('keeps the raw scan budget when every row repeats an earlier identity', async () => {
    const worker = await delivery(
      Array.from({ length: 4 }, (_, page) =>
        completeNotificationPage(
          Array.from({ length: 50 }, () => item('a')),
          String(page + 1)
        )
      ),
      true
    );
    expect(await worker.run()).toMatchObject({ delivered: 1 });
    expect(worker.listPage).toHaveBeenCalledTimes(4);
    expect(await worker.run()).toMatchObject({ delivered: 0 });
    expect(worker.presentDigest).toHaveBeenCalledOnce();
  });

  it.each(['global switch', 'source switch', 'content source cleanup', 'identity round trip'] as const)(
    'requires a fresh quiet baseline when a scan crosses a %s',
    async (change) => {
      const identityKey = await seedDeliveryBeforeSwitch('before');
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<NotificationPage>();
      const page = (id: string): NotificationPage => completeNotificationPage([item(id)]);
      const run = (listPage: () => Promise<NotificationPage>) =>
        runNotificationBackgroundWorker({
          ...nodeSeekWorker(listPage),
          sourceAllowed: async () => true
        });
      const oldRound = run(() => {
        entered.resolve();
        return release.promise;
      });
      try {
        await entered.promise;
        if (change === 'content source cleanup') {
          await clearNotificationSourceForContentDisable('nodeseek', { identityKey, deliveryGeneration: 0 });
        } else if (change === 'identity round trip') {
          await resetNotificationSourceIdentity('nodeseek', 'nodeseek:8');
          await resetNotificationSourceIdentity('nodeseek', identityKey);
        } else {
          const setIntent =
            change === 'global switch'
              ? setGlobalNotificationIntent
              : (enabled: boolean) => setSourceNotificationIntent('nodeseek', enabled);
          await setIntent(false);
          await setIntent(true);
        }
      } finally {
        release.resolve(page('before'));
      }
      await expect(oldRound).resolves.toMatchObject({ delivered: 0, failedSources: 0 });
      const afterOldRound = (await loadNotificationState()).sources.nodeseek;
      await expect(run(async () => page('while-paused'))).resolves.toMatchObject({ delivered: 0, failedSources: 0 });
      expect(afterOldRound).toMatchObject({ baselineReady: false, deliveredIds: [] });
      expect(native.present).not.toHaveBeenCalled();
      expect((await loadNotificationState()).sources.nodeseek).toMatchObject({
        baselineReady: true,
        deliveredIds: ['while-paused']
      });
      await expect(run(async () => page('after-baseline'))).resolves.toMatchObject({ delivered: 1, failedSources: 0 });
      expect(native.present).toHaveBeenCalledOnce();
    }
  );

  it.each(['closing during the final account check', 'reopening during channel preparation'] as const)(
    'does not present an obsolete digest after %s',
    async (scenario) => {
      await seedDeliveryBeforeSwitch('old');
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const pause = async () => {
        entered.resolve();
        await release.promise;
      };
      let channelReady = false;
      const reopen = scenario === 'reopening during channel preparation';
      native.channel.mockImplementation(async () => {
        if (reopen) await pause();
        channelReady = true;
      });
      const running = runNotificationBackgroundWorker({
        ...nodeSeekWorker(async () => completeNotificationPage([item('new')])),
        sourceAllowed: async () => true,
        candidateCurrent: async () => {
          if (channelReady && !reopen) await pause();
          return true;
        }
      });
      try {
        await entered.promise;
        await setGlobalNotificationIntent(false);
        if (reopen) await setGlobalNotificationIntent(true);
        const latest = await loadNotificationState();
        expect(latest.globalEnabled).toBe(reopen);
        expect(latest.sources.nodeseek.baselineReady).toBe(false);
      } finally {
        release.resolve();
      }
      await expect(running).resolves.toMatchObject({ delivered: 0, failedSources: 0 });
      expect(native.present).not.toHaveBeenCalled();
      expect((await loadNotificationState()).sources.nodeseek).toMatchObject({
        baselineReady: false,
        deliveredIds: []
      });
    }
  );

  it.each([
    { total: 280, scanned: 200, unread: true },
    { total: 1, scanned: 20, unread: false }
  ])(
    'preserves authoritative unread total $total after scanning $scanned items',
    async ({ total, scanned, unread }) => {
      const identityKey = 'nodeseek:7';
      const state = defaultNotificationState();
      state.globalEnabled = true;
      state.sources.nodeseek = { ...state.sources.nodeseek, intentEnabled: true, identityKey };
      await saveNotificationState(state);
      await recordNotificationSnapshot('nodeseek', identityKey, total, '2026-09-16T00:00:00.000Z');
      const rows = Array.from({ length: scanned }, (_, index) => item(String(index), unread));
      const listPage = vi.fn(async () => completeNotificationPage(rows, scanned === 200 ? 'next' : null));
      const result = await runNotificationBackgroundWorker(nodeSeekWorker(listPage));
      expectDelivery(result, 0);
      expect(listPage).toHaveBeenCalledOnce();
      expect((await loadNotificationState()).sources.nodeseek).toMatchObject({
        baselineReady: true,
        unreadCount: total
      });
    }
  );

  it.each([
    'reconciliation',
    'failed reconciliation',
    'channel creation',
    'channel creation with stale account',
    'native presentation',
    'previous digest dismissal',
    'baseline write'
  ])('protects the identity lane and native delivery through delayed %s', async (stage) => {
    vi.useFakeTimers();
    const identityKey = `nodeseek:${stage}`;
    const base = `wz-message-nodeseek-${encodeURIComponent(identityKey)}`;
    const staged = `${base}-a`;
    const previous = stage === 'baseline write' ? undefined : `${base}-b`;
    const state = defaultNotificationState();
    state.globalEnabled = true;
    state.sources.nodeseek = {
      intentEnabled: true,
      identityKey,
      baselineReady: stage !== 'baseline write',
      deliveredIds: ['old'],
      notificationIdentifier: previous
    };
    await saveNotificationState(state);
    const visible = new Set(previous ? [previous] : []);
    const events: string[] = [];
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const cleanupEntered = Promise.withResolvers<void>();
    const releaseCleanup = Promise.withResolvers<void>();
    const latePresentation = stage === 'native presentation';
    const preparingChannel = stage === 'channel creation' || stage === 'channel creation with stale account';
    const block = async () => {
      entered.resolve();
      await release.promise;
    };
    native.channel.mockImplementation(async () => {
      if (preparingChannel) await block();
    });
    native.present.mockImplementation(async (identifier) => {
      if (stage === 'native presentation') await block();
      visible.add(identifier);
      events.push(`present:${identifier}`);
      return identifier;
    });
    native.dismiss.mockImplementation(async (identifier) => {
      if (stage === 'failed reconciliation' && identifier === base) throw new Error('native cancel failed');
      if (
        (stage === 'reconciliation' && identifier === base) ||
        (stage === 'failed reconciliation' && identifier === staged) ||
        (stage === 'previous digest dismissal' && identifier === previous)
      ) {
        await block();
      }
      if (latePresentation && identifier === staged && visible.has(staged)) {
        cleanupEntered.resolve();
        await releaseCleanup.promise;
      }
      visible.delete(identifier);
      events.push(`dismiss:${identifier}`);
    });
    if (stage === 'baseline write') {
      native.write.mockImplementation(async (key, value) => {
        await block();
        native.storage.set(key, value);
      });
    }
    const settlements: Promise<void>[] = [];
    let drained = false;
    let accountCurrent = true;
    const dependencies: NotificationWorkerDependencies = {
      ...nodeSeekWorker(async () => completeNotificationPage([item('new', true, '新回复')]), stage),
      candidateCurrent: () => accountCurrent,
      deadlineMs: 10,
      captureDeliverySettlement: (settlement) => {
        settlements.push(settlement);
      }
    };
    const first = runNotificationBackgroundWorker(dependencies);
    let second: ReturnType<typeof runNotificationBackgroundWorker> | undefined;
    try {
      await entered.promise;
      if (stage === 'channel creation with stale account') {
        accountCurrent = false;
        release.resolve();
        await expect(first).resolves.toMatchObject({ status: 'success', delivered: 0, failedSources: 0 });
        expect(native.present).not.toHaveBeenCalled();
        expect(visible).toEqual(new Set([previous]));
        expect((await loadNotificationState()).sources.nodeseek).toEqual(state.sources.nodeseek);
        return;
      }
      const drain = settlements[0]!.then(() => {
        drained = true;
      });
      await vi.advanceTimersByTimeAsync(10);
      await expect(first).resolves.toMatchObject({ status: 'failed', reason: 'deadline' });
      expect(drained).toBe(false);
      const nativeCalls = native.dismiss.mock.calls.length;
      second = runNotificationBackgroundWorker(dependencies);
      await vi.advanceTimersByTimeAsync(10);
      await expect(second).resolves.toMatchObject({ status: 'failed', reason: 'deadline' });
      expect(native.dismiss).toHaveBeenCalledTimes(nativeCalls);

      release.resolve();
      if (latePresentation) {
        await cleanupEntered.promise;
        expect(drained).toBe(false);
        expect(visible.has(staged)).toBe(true);
        releaseCleanup.resolve();
      }
      await Promise.all([...settlements, drain]);
      const persisted = (await loadNotificationState()).sources.nodeseek;
      if (stage === 'previous digest dismissal') {
        expect(visible).toEqual(new Set([staged]));
        expect(persisted).toMatchObject({ notificationIdentifier: staged, deliveredIds: ['new', 'old'] });
      } else if (stage === 'baseline write') {
        expect(visible).toEqual(new Set());
        expect(persisted).toMatchObject({ baselineReady: true, deliveredIds: ['new'] });
      } else {
        expect(visible).toEqual(new Set([previous]));
        expect(persisted).toEqual(state.sources.nodeseek);
        if (latePresentation) expect(events.slice(-2)).toEqual([`present:${staged}`, `dismiss:${staged}`]);
      }
      if (stage === 'channel creation') expect(native.present).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      releaseCleanup.resolve();
      await vi.runAllTimersAsync();
      await Promise.all([first, second, ...settlements]);
    }
  });
});
