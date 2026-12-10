import { beforeEach, describe, expect, it, vi } from 'vitest';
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
  saveNotificationState,
  setGlobalNotificationIntent,
  setSourceNotificationIntent
} from '@/platform/notifications/notificationStore';
import { notificationWorkerSystem } from '@/platform/notifications/notificationSystem';
import { setDiagnosticWriter } from '@/platform/diagnostics/diagnostics';
import { linuxDoNotificationAdapter } from '@/sources/discourseNotifications';
import {
  runNotificationBackgroundWorker,
  type NotificationWorkerDependencies
} from '@/platform/notifications/notificationWorker';
import type { ChatDeliveryState } from '@/domain/notifications/chatDelivery';
import type { ForumNotification, NotificationPage } from '@/domain/notifications/models';
import type { Fetcher } from '@/platform/network/request';

beforeEach(() => {
  vi.resetAllMocks();
  native.storage.clear();
  native.write.mockImplementation(async (key, value) => {
    native.storage.set(key, value);
  });
});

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
  }[]
) =>
  Response.json({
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
const chatPage = (messages: (ReturnType<typeof chatMessage> & { thread_id?: number })[], more = false) =>
  Response.json({ messages, meta: { can_load_more_past: more } });
const forumNotifications = (
  ...notifications: { id: number; notification_type: number; data?: object; created_at?: string }[]
) => Response.json({ notifications, total_rows_notifications: notifications.length });

it('skips inbox requests when the Android message channel is disabled for an otherwise enabled account', async () => {
  await seedChatDelivery();
  native.getChannel.mockResolvedValueOnce({ importance: 2 });
  const fetcher = vi.fn<Fetcher>();
  expect(await runChatDelivery(fetcher)).toMatchObject({ status: 'success', delivered: 0, failedSources: 0 });
  expect(fetcher).not.toHaveBeenCalled();
  expect(native.present).not.toHaveBeenCalled();
});

it.each(['old', 'deleted'] as const)(
  'rechecks the %s thread message after the notice disappears and native presentation fails',
  async (outcome) => {
    await seedChatDelivery();
    const confirmed: string[] = [];
    let poll = 0;
    const threadNotice = {
      id: 551,
      notification_type: 40,
      created_at: nextChatTime,
      data: { chat_channel_id: 71, chat_thread_id: 7, chat_message_id: 100 }
    };
    const reply = { id: 552, notification_type: 2, created_at: nextChatTime };
    const fetcher: Fetcher = async (input) => {
      const url = new URL(input);
      if (url.pathname === '/notifications') {
        const notifications = poll === 0 ? [] : poll === 1 ? [reply, threadNotice] : [reply];
        return Response.json(
          { notifications, total_rows_notifications: notifications.length },
          { headers: { Date: 'Fri, 04 Dec 2026 08:00:00 GMT' } }
        );
      }
      if (url.pathname === '/chat/api/me/channels') {
        return chatDirectory([{ id: 71, head: 90, unread: 0, mentions: poll < 2 ? 1 : 0 }]);
      }
      expect(url.pathname).toBe('/chat/api/channels/71/threads/7/messages');
      confirmed.push(url.searchParams.get('target_message_id') ?? '');
      if (poll === 1) return new Response('{}', { status: 503 });
      return Response.json({
        messages: [
          {
            ...chatMessage(100, 71),
            thread_id: 7,
            ...(outcome === 'deleted' ? { deleted_at: nextChatTime } : {})
          }
        ]
      });
    };

    expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 0, failedSources: 0 });
    poll = 1;
    native.present.mockRejectedValueOnce(new Error('native unavailable'));
    expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 0, failedSources: 1 });
    expect(confirmed).toEqual(['100']);
    expect((await readChatLedger()).deliveredIds).toEqual([]);
    poll = 2;
    expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 1, failedSources: 0 });
    expect(confirmed).toEqual(['100', '100']);
    expect((await readChatLedger()).deliveredIds).toEqual(expect.arrayContaining(['552', 'chat-message:100']));
    expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 0, failedSources: 0 });
    expect(confirmed).toHaveLength(2);
  }
);

it.each(['page limit', 'page failure'])(
  'leaves equal-time messages unprocessed without an anchor after %s',
  async (scenario) => {
    await seedChatDelivery();
    let head = 100;
    const fetcher: Fetcher = async (input) => {
      const url = new URL(input);
      if (url.pathname === '/notifications') return forumNotifications();
      if (url.pathname === '/chat/api/me/channels') return chatDirectory([{ id: 71, head, unread: 101 }]);
      expect(url.pathname).toBe('/chat/api/channels/71/messages');
      const anchor = Number(url.searchParams.get('target_message_id'));
      if (head === 191 && anchor && scenario === 'page failure') return new Response('{}', { status: 503 });
      const last = anchor ? anchor - 1 : head;
      return chatPage(
        Array.from({ length: 30 }, (_, index) => chatMessage(last - 29 + index, 71)),
        true
      );
    };

    expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 0, failedSources: 0 });
    head = 191;
    expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 0, failedSources: 0 });
    expect((await readChatLedger()).deliveredIds).not.toContain('chat-message:191');
    head = 101;
    expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 1, failedSources: 0 });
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
    const fetcher: Fetcher = async (input) => {
      const url = new URL(input);
      if (url.pathname === '/notifications') {
        const notifications =
          baseline || isMain
            ? []
            : [
                {
                  id: 551,
                  notification_type: 40,
                  created_at: later,
                  data: { chat_channel_id: 71, chat_thread_id: 7, chat_message_id: 103 }
                }
              ];
        return Response.json(
          { notifications, total_rows_notifications: notifications.length },
          { headers: { Date: 'Fri, 04 Dec 2026 10:00:01 GMT' } }
        );
      }
      if (url.pathname === '/chat/api/me/channels') {
        const directory = await chatDirectory([
          {
            id: 71,
            head: 105,
            headCreatedAt: earlier,
            unread: isMain ? 1 : 0,
            mentions: isMain ? 0 : 1
          }
        ]).json();
        return Response.json(
          baseline && tracked ? { ...directory, unread_thread_overview: { 71: { 7: earlier } } } : directory
        );
      }
      const cursor = url.searchParams.get('target_message_id');
      if (isMain) {
        expect(url.pathname).toBe('/chat/api/channels/71/messages');
        const id = cursor === '105' ? 104 : cursor === '104' ? 102 : 105;
        return baseline
          ? chatPage([chatMessage(id, 71, earlier)], true)
          : chatPage([chatMessage(105, 71, earlier), chatMessage(103, 71, later)]);
      }
      expect(url.pathname).toBe('/chat/api/channels/71/threads/7/messages');
      if (!baseline) confirmed.push(cursor ?? '');
      return Response.json({
        messages: [{ ...chatMessage(baseline ? 105 : 103, 71, baseline ? earlier : later), thread_id: 7 }],
        meta: { can_load_more_future: false }
      });
    };
    expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 0, failedSources: 0 });
    baseline = false;
    expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 1, failedSources: 0 });
    expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 0, failedSources: 0 });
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
    const thread = {
      id: 552,
      notification_type: 40,
      created_at: chatTime,
      data: { chat_channel_id: 71, chat_thread_id: 7, chat_message_id: 100 }
    };
    let poll = 0;
    const directoryRead = vi.fn(() => chatDirectory([]));
    const fetcher: Fetcher = async (input) => {
      const url = new URL(input);
      if (url.pathname === '/chat/api/me/channels') return directoryRead();
      expect(url.pathname).toBe('/notifications');
      if (poll > 0) return forumNotifications(reply, thread);
      const first = Number(url.searchParams.get('offset')) === 0;
      return Response.json(
        {
          notifications: first
            ? [reply, ...older]
            : [thread, { id: 553, notification_type: 5, created_at: nextChatTime }],
          total_rows_notifications: 61
        },
        first ? {} : { headers: { Date: 'Fri, 04 Dec 2026 08:00:01 GMT' } }
      );
    };
    expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 1, failedSources: 0 });
    expect((await readChatLedger()).deliveredIds).toEqual(['551']);
    expect((await readChatLedger()).chat).toBeUndefined();
    expect(directoryRead).not.toHaveBeenCalled();
    poll++;
    expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 0, failedSources: 0 });
    expect((await readChatLedger()).deliveredIds).toContain('chat-message:100');
    expect(directoryRead).toHaveBeenCalledTimes(1);
  }
);

it.each([95, 90, 'missing'] as const)(
  'resolves a retained channel target using the zero-unread directory marker %s',
  async (readThrough) => {
    const anchor = { orderedIds: [90], latestCreatedAtMs: Date.parse(chatTime) };
    await seedChatDelivery({
      chat: chatBaseline({
        channels: { 71: { phase: 'observed', anchor, bounded: true, threadActivity: false } },
        pending: [
          {
            target: { kind: 'channel', channelId: '71', messageId: 95 },
            rule: { kind: 'after-baseline', anchor },
            seenInChannel: true
          }
        ]
      })
    });
    const historyRead = vi.fn(() => chatPage([chatMessage(90, 71), chatMessage(95, 71, nextChatTime)]));
    const fetcher: Fetcher = async (input) => {
      const url = new URL(input);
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
    };
    const original = await readChatLedger();
    expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: readThrough === 90 ? 1 : 0, failedSources: 0 });
    expect(historyRead).toHaveBeenCalledTimes(readThrough === 90 ? 1 : 0);
    const saved = await readChatLedger();
    if (readThrough === 'missing') {
      expect(saved.chat).toEqual(original.chat);
      expect(saved.deliveredIds).toEqual(original.deliveredIds);
    } else {
      expect(saved.chat?.pending).toEqual([]);
      expect(saved.deliveredIds).toContain('chat-message:95');
    }
  }
);

it.each([90, 95])(
  'uses channel history for a pending broadcast with zero unread and read marker %s',
  async (marker) => {
    await seedChatDelivery({
      chat: chatBaseline({
        channels: {
          71: {
            phase: 'observed',
            bounded: true,
            threadActivity: false,
            anchor: { orderedIds: [90], latestCreatedAtMs: Date.parse(chatTime) }
          }
        }
      })
    });
    const broadcast = { ...chatMessage(95, 71), thread_id: 7 };
    let retry = false;
    const channelReads = vi.fn();
    const threadReads = vi.fn();
    const fetcher: Fetcher = async (input) => {
      const url = new URL(input);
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
    };
    expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 0, failedSources: 0 });
    expect((await readChatLedger()).chat?.pending).toHaveLength(1);
    expect(channelReads).toHaveBeenCalledTimes(2);
    const exactReads = threadReads.mock.calls.length;
    retry = true;
    expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: marker === 90 ? 1 : 0, failedSources: 0 });
    expect(channelReads).toHaveBeenCalledTimes(marker === 90 ? 3 : 2);
    expect(threadReads).toHaveBeenCalledTimes(exactReads);
    const ledger = await readChatLedger();
    expect(ledger.chat?.pending).toEqual([]);
    expect(ledger.deliveredIds).toContain('chat-message:95');
  }
);

it.each(['sourceAllowed', 'privateAccessAllowed'] as const)(
  'rechecks %s inside a queued silent commit',
  async (guard) => {
    await seedChatDelivery({ chat: chatBaseline({ channels: { 72: { phase: 'pending' } } }) });
    const original = await readChatLedger();
    const blocked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    native.write.mockImplementationOnce(async (key, value) => {
      blocked.resolve();
      await release.promise;
      native.storage.set(key, value);
    });
    const holder = recordNotificationSnapshot('nodeseek', 'nodeseek:7', 1, chatTime);
    await blocked.promise;
    const queued = Promise.withResolvers<void>();
    const record = vi.fn<typeof notificationWorkerStore.record>((...args) => {
      queued.resolve();
      return notificationWorkerStore.record(...args);
    });
    let allowed = true;
    const fetcher: Fetcher = async (input) => {
      const { pathname } = new URL(input);
      if (pathname === '/notifications') return forumNotifications();
      if (pathname === '/chat/api/me/channels') return chatDirectory([{ id: 72, head: 940, unread: 1 }]);
      expect(pathname).toBe('/chat/api/channels/72/messages');
      return chatPage([chatMessage(940, 72)]);
    };
    const poll = runChatDelivery(fetcher, { [guard]: () => allowed, store: { ...notificationWorkerStore, record } });
    await queued.promise;
    allowed = false;
    release.resolve();
    await holder;
    expect(await poll).toMatchObject({ delivered: 0, failedSources: 0 });
    expect(await readChatLedger()).toEqual(original);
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
  const fetcher: Fetcher = async (input) => {
    const { pathname } = new URL(input);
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
  };
  expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 0 });
  expect(history).not.toHaveBeenCalled();
  directoryIncomplete = false;
  expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 0 });
  expect((await readChatLedger()).deliveredIds).toContain('chat-message:940');
  expect(native.present).not.toHaveBeenCalled();
});

it('uses the thread chronology of a broadcast reply even without an inbox notice', async () => {
  await seedChatDelivery({
    chat: chatBaseline({
      threads: { '71:7': { phase: 'observed', anchor: { orderedIds: [105] } } }
    })
  });
  const confirmed: string[] = [];
  let head = 105;
  const fetcher: Fetcher = async (input) => {
    const url = new URL(input);
    if (url.pathname === '/notifications') return forumNotifications();
    if (url.pathname === '/chat/api/me/channels') return chatDirectory([{ id: 71, head, unread: 1 }]);
    if (url.pathname === '/chat/api/channels/71/messages') {
      const broadcast = { ...chatMessage(head, 71, null), thread_id: 7 };
      return chatPage([broadcast]);
    }
    expect(url.pathname).toBe('/chat/api/channels/71/threads/7/messages');
    confirmed.push(url.searchParams.get('target_message_id') ?? '');
    return Response.json({ messages: [105, 106].map((id) => ({ ...chatMessage(id, 71, null), thread_id: 7 })) });
  };
  expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 0 });
  expect(confirmed).toEqual([]);
  head = 106;
  expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 1 });
  expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 0 });
  expect(confirmed).toEqual(['106']);
  expect(native.present).toHaveBeenCalledTimes(1);
});

it.each(['history', 'duplicate notices', 'overlapping pages', 'incomplete thread', 'older reply'] as const)(
  'settles a saved channel message using its newly identified thread (%s)',
  async (scenario) => {
    const oldReply = scenario === 'older reply';
    const threadPending = scenario === 'incomplete thread';
    const noticeProvidesThread = scenario === 'duplicate notices' || scenario === 'overlapping pages';
    await seedChatDelivery({
      chat: chatBaseline({
        channels: {
          71: {
            phase: 'observed',
            bounded: true,
            threadActivity: false,
            anchor: { orderedIds: [90], latestCreatedAtMs: Date.parse(chatTime) }
          }
        },
        threads: {
          '71:7': threadPending
            ? { phase: 'pending' }
            : {
                phase: 'observed',
                anchor: { orderedIds: [105], latestCreatedAtMs: Date.parse('2026-12-04T08:00:02Z') }
              }
        }
      })
    });
    let poll = 0;
    const fetcher: Fetcher = async (input) => {
      const url = new URL(input);
      if (url.pathname === '/notifications') {
        if (poll !== 1 || !noticeProvidesThread) return forumNotifications();
        const data = { chat_channel_id: 71, chat_message_id: 106 };
        if (scenario === 'overlapping pages') {
          const row = url.searchParams.get('offset') === '1' ? { ...data, chat_thread_id: 7 } : data;
          return Response.json({
            notifications: [{ id: 551, notification_type: 29, data: row }],
            total_rows_notifications: 2
          });
        }
        return forumNotifications(
          { id: 551, notification_type: 40, data: { ...data, chat_thread_id: 7 } },
          { id: 552, notification_type: 29, data }
        );
      }
      if (url.pathname === '/chat/api/me/channels') {
        const directory = chatDirectory([{ id: 71, head: 106, unread: Number(poll < 2) }]);
        return threadPending && poll >= 2
          ? Response.json({ ...(await directory.json()), unread_thread_overview: { 71: { 7: null } } })
          : directory;
      }
      if (url.pathname === '/chat/api/channels/71/messages') {
        if (poll === 0) return chatPage([chatMessage(106, 71, null)]);
        if (poll === 1 && !noticeProvidesThread) {
          return chatPage([{ ...chatMessage(106, 71, oldReply ? nextChatTime : null), thread_id: 7 }]);
        }
        return chatPage([]);
      }
      expect(url.pathname).toBe('/chat/api/channels/71/threads/7/messages');
      if (url.searchParams.has('fetch_from_last_message')) {
        return Response.json({ messages: [chatMessage(105, 71, null)], meta: { can_load_more_future: false } });
      }
      expect(url.searchParams.get('target_message_id')).toBe('106');
      if (poll === 1) return new Response('{}', { status: 503 });
      return chatPage([105, 106].map((id) => ({ ...chatMessage(id, 71, null), thread_id: 7 })));
    };
    expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 0 });
    poll++;
    expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 0 });
    poll++;
    expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: oldReply ? 0 : 1 });
    expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 0 });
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
    await seedChatDelivery({
      chat: chatBaseline({
        channels: threadLearnedLater
          ? { 71: { phase: 'observed', bounded: true, threadActivity: false, anchor: { orderedIds: [90] } } }
          : {},
        threads: { '71:7': { phase: 'observed', anchor: { orderedIds: [105] } } }
      })
    });
    let retry = false;
    const fetcher: Fetcher = async (input) => {
      const url = new URL(input);
      if (url.pathname === '/notifications') {
        if (retry && !threadLearnedLater) return forumNotifications();
        const data = { chat_channel_id: 71, chat_message_id: 106 };
        return !retry && threadLearnedLater
          ? forumNotifications({ id: 551, notification_type: 29, data })
          : forumNotifications({ id: 552, notification_type: 40, data: { ...data, chat_thread_id: 7 } });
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
      return chatPage([105, 106].map((id) => ({ ...chatMessage(id, 71, null), thread_id: 7 })));
    };
    expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 0 });
    retry = true;
    expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: broadcast ? 0 : 1 });
    expect((await readChatLedger()).deliveredIds).toContain('chat-message:106');
    expect((await readChatLedger()).chat?.pending).toEqual([]);
  }
);

it('keeps an old thread reply quiet when an unrelated native digest fails', async () => {
  await seedChatDelivery({
    chat: chatBaseline({
      channels: { 71: { phase: 'observed', bounded: true, threadActivity: false, anchor: { orderedIds: [90] } } },
      threads: { '71:7': { phase: 'observed', anchor: { orderedIds: [105, 106] } } }
    })
  });
  let poll = 0;
  const data = { chat_channel_id: 71, chat_message_id: 106 };
  const reply = { id: 550, notification_type: 2 };
  const fetcher: Fetcher = async (input) => {
    const { pathname } = new URL(input);
    if (pathname === '/notifications') {
      if (poll === 0) return forumNotifications({ id: 551, notification_type: 29, data });
      if (poll === 1) {
        return forumNotifications(reply, { id: 552, notification_type: 40, data: { ...data, chat_thread_id: 7 } });
      }
      return forumNotifications(reply);
    }
    if (pathname === '/chat/api/me/channels') return chatDirectory([{ id: 71, head: 106, unread: 2 }]);
    expect(pathname).toBe('/chat/api/channels/71/messages');
    return poll === 0
      ? new Response('{}', { status: 503 })
      : chatPage([90, 106].map((id) => chatMessage(id, 71, null)));
  };
  expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 0 });
  poll++;
  native.present.mockRejectedValueOnce(new Error('native unavailable'));
  expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 0, failedSources: 1 });
  expect((await readChatLedger()).deliveredIds).toEqual([]);
  poll++;
  expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 1, failedSources: 0 });
  expect((await readChatLedger()).deliveredIds).toEqual(expect.arrayContaining(['550', 'chat-message:106']));
});

it('uses newly verified channel order for a waiting untracked broadcast', async () => {
  const latest = '2026-12-04T08:00:02Z';
  await seedChatDelivery({
    chat: chatBaseline({
      window: { kind: 'complete', firstPageTimeMs: Date.parse(chatTime) },
      channels: {
        71: {
          phase: 'observed',
          bounded: true,
          threadActivity: false,
          anchor: { orderedIds: [105], latestCreatedAtMs: Date.parse(latest) }
        }
      }
    }),
    deliveredIds: ['chat-message:105']
  });
  let retry = false;
  const fetcher: Fetcher = async (input) => {
    const { pathname } = new URL(input);
    if (pathname === '/notifications')
      return forumNotifications({
        id: 551,
        notification_type: 40,
        data: { chat_channel_id: 71, chat_thread_id: 7, chat_message_id: 106 }
      });
    if (pathname === '/chat/api/me/channels') return chatDirectory([{ id: 71, head: 105, unread: 2 }]);
    if (retry && pathname === '/chat/api/channels/71/messages') {
      return chatPage([{ ...chatMessage(106, 71, nextChatTime), thread_id: 7 }, chatMessage(105, 71, latest)]);
    }
    return new Response('{}', { status: 503 });
  };
  expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 0 });
  retry = true;
  expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 0, failedSources: 0 });
  expect((await readChatLedger()).deliveredIds).toContain('chat-message:106');
  expect(native.present).not.toHaveBeenCalled();
});

it('applies the truncated baseline cutoff to untracked broadcast replies', async () => {
  await seedChatDelivery({
    chat: chatBaseline({ window: { kind: 'truncated', firstPageTimeMs: Date.parse(nextChatTime) } })
  });
  const fetcher: Fetcher = async (input) => {
    const { pathname } = new URL(input);
    if (pathname === '/notifications') return forumNotifications();
    if (pathname === '/chat/api/me/channels') return chatDirectory([{ id: 71, head: 106, unread: 1 }]);
    expect(pathname).toBe('/chat/api/channels/71/messages');
    return chatPage([{ ...chatMessage(106, 71), thread_id: 7 }]);
  };
  expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 0, failedSources: 0 });
  expect((await readChatLedger()).deliveredIds).toContain('chat-message:106');
});

it('uses the previous anchors to settle old notices in the same round a long thread finishes', async () => {
  const idsFrom = (from: number) => Array.from({ length: 90 }, (_, i) => from + i);
  await seedChatDelivery({
    chat: chatBaseline({
      threads: { '71:7': { phase: 'pending', cursor: 190, anchor: { orderedIds: idsFrom(101) } } }
    })
  });
  const requests: number[] = [];
  const fetcher: Fetcher = async (input) => {
    const url = new URL(input);
    if (url.pathname === '/notifications')
      return forumNotifications({
        id: 551,
        notification_type: 40,
        data: { chat_channel_id: 71, chat_thread_id: 7, chat_message_id: 104 }
      });
    if (url.pathname === '/chat/api/me/channels') {
      return Response.json({
        ...(await chatDirectory([{ id: 71, head: 280, unread: 0, mentions: 1 }]).json()),
        unread_thread_overview: { 71: { 7: null } }
      });
    }
    expect(url.pathname).toBe('/chat/api/channels/71/threads/7/messages');
    const cursor = Number(url.searchParams.get('target_message_id'));
    requests.push(cursor);
    if (cursor === 104) return new Response('{}', { status: 404 });
    return Response.json({
      messages: Array.from({ length: 30 }, (_, index) => ({
        ...chatMessage(cursor + index + 1, 71, null),
        thread_id: 7
      })),
      meta: { can_load_more_future: cursor < 250 }
    });
  };
  expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 0 });
  expect(requests).toEqual([190, 220, 250]);
  const ledger = await readChatLedger();
  expect(ledger.chat?.threads['71:7']).toMatchObject({ phase: 'observed', anchor: { orderedIds: idsFrom(191) } });
  expect(ledger.chat?.pending).toEqual([]);
  expect(ledger.deliveredIds).toContain('chat-message:104');
});

it('keeps a repeatedly observed chat ID within the bounded delivery ledger', async () => {
  await seedChatDelivery({ chat: chatBaseline() });
  let poll = 0;
  const fetcher: Fetcher = async (input) => {
    const { pathname } = new URL(input);
    if (pathname === '/notifications')
      return poll > 0 && poll < 5
        ? forumNotifications(...Array.from({ length: 50 }, (_, i) => ({ id: poll * 1000 + i, notification_type: 2 })))
        : forumNotifications();
    if (pathname === '/chat/api/me/channels') return chatDirectory([{ id: 71, head: 106, unread: 1 }]);
    expect(pathname).toBe('/chat/api/channels/71/messages');
    return chatPage([chatMessage(106, 71)]);
  };
  expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 1 });
  for (poll = 1; poll <= 4; poll++) expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 50 });
  expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 0 });
  expect(native.present).toHaveBeenCalledTimes(5);
  const { deliveredIds } = await readChatLedger();
  expect(deliveredIds).toHaveLength(200);
  expect(deliveredIds).toContain('chat-message:106');
});

it('keeps an observed delivery ID even when its message falls outside the new candidate budget', async () => {
  const newer = Array.from({ length: 60 }, (_, i) => chatMessage(200 + i, 72, nextChatTime));
  const deliveredIds = [
    ...newer.map(({ id }) => `chat-message:${id}`),
    ...Array.from({ length: 139 }, (_, i) => String(500 + i)),
    'chat-message:106'
  ];
  await seedChatDelivery({ chat: chatBaseline(), deliveredIds });
  let retry = false;
  const fetcher: Fetcher = async (input) => {
    const url = new URL(input);
    if (url.pathname === '/notifications') return forumNotifications({ id: 800, notification_type: 2 });
    if (url.pathname === '/chat/api/me/channels') {
      return chatDirectory([
        { id: 71, head: 106, unread: 1 },
        { id: 72, head: 259, unread: retry ? 0 : 60, headCreatedAt: nextChatTime, readThrough: retry ? 259 : 0 }
      ]);
    }
    if (url.pathname === '/chat/api/channels/71/messages') return chatPage([chatMessage(106, 71)]);
    expect(url.pathname).toBe('/chat/api/channels/72/messages');
    return url.searchParams.has('target_message_id') ? chatPage(newer.slice(0, 30)) : chatPage(newer.slice(30), true);
  };
  expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 1, failedSources: 0 });
  retry = true;
  expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 0, failedSources: 0 });
  expect((await readChatLedger()).deliveredIds).toHaveLength(200);
});

function runChatDelivery(
  fetcher: Fetcher,
  options: Partial<
    Pick<
      NotificationWorkerDependencies,
      'deadlineMs' | 'flow' | 'foregroundRows' | 'store' | 'sourceAllowed' | 'privateAccessAllowed'
    >
  > = {}
) {
  return runNotificationBackgroundWorker({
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

it.each([29, 32, 33, 31])('keeps type %i with an unusable chat message ID out of delivery', async (type) => {
  await seedChatDelivery();
  const events = captureDiagnosticEvents();
  try {
    const fetcher: Fetcher = async (input) => {
      const { pathname } = new URL(input);
      if (pathname === '/chat/api/me/channels') return chatDirectory([]);
      expect(pathname).toBe('/notifications');
      return forumNotifications({
        id: 551,
        notification_type: type,
        data: { ...(type === 31 ? { chat_channel_id: 71 } : {}), chat_message_id: '9007199254740992' }
      });
    };

    expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 0, failedSources: 0 });
    expect(native.present).not.toHaveBeenCalled();
    expect((await readChatLedger()).deliveredIds).not.toContain('551');
    const partial = events.some(
      (event) =>
        event.operation === 'notification-delivery' &&
        event.outcome === 'partial' &&
        event.reason === 'invalid_response'
    );
    expect(partial).toBe(type !== 31);
  } finally {
    setDiagnosticWriter(null);
  }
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
    const fetcher = async (input: string) => {
      const url = new URL(input);
      switch (url.pathname) {
        case '/notifications':
          return forumNotifications({ id: 550, notification_type: 2 });
        case '/chat/api/me/channels':
          return chatDirectory([{ id: 71, head: oldest + 30, unread: 31 }]);
        case '/chat/api/channels/71/messages':
          return url.searchParams.get('target_message_id') === String(oldest + 1)
            ? chatPage([chatMessage(oldest, 71), chatMessage(oldest + 1, 71)])
            : chatPage(
                Array.from({ length: 30 }, (_, index) => chatMessage(oldest + 1 + index, 71)),
                true
              );
        default:
          throw new Error(`Unexpected fixture request ${url.pathname}`);
      }
    };

    expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 1, failedSources: 0 });
    expect(native.present.mock.calls[0]).toContain('站内消息发表了回复');
    expect(await readChatLedger()).toMatchObject({
      chat: { version: 4, window: { kind: 'complete' } },
      deliveredIds: expect.arrayContaining(['550', 'chat-message:39'])
    });
    expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 0, failedSources: 0 });
    oldest = 70;
    expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 31, failedSources: 0 });
    expect((await readChatLedger()).deliveredIds).toContain('chat-message:70');
  }
);

it.each(['HTTP Date', 'response body', 'invalid HTTP Date'])(
  'anchors a [59 + 2] truncated baseline to the %s and absorbs its omitted thread reply',
  async (clock) => {
    await seedChatDelivery();
    const baselineTime = '2026-12-04T08:02:00.000Z';
    const oldReplyTime = '2026-12-04T08:01:31.000Z';
    const replyNotice = (id: number) => ({
      id,
      notification_type: 40,
      data: { chat_channel_id: 71, chat_thread_id: 7, chat_message_id: id },
      created_at: id === 101 ? oldReplyTime : '2026-12-04T08:03:00.000Z'
    });
    const olderNotifications = Array.from({ length: 60 }, (_, index) => ({
      id: index + 1,
      notification_type: 5,
      created_at: index === 0 && clock !== 'HTTP Date' ? baselineTime : '2026-12-04T08:01:45.000Z'
    }));
    const confirmations: string[] = [];
    const baselineOffsets: number[] = [];
    let poll = 0;
    const fetcher: Fetcher = async (input) => {
      const url = new URL(input);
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
          return Response.json(
            {
              notifications:
                offset === 0 ? olderNotifications.slice(0, 59) : [olderNotifications[59], replyNotice(101)],
              total_rows_notifications: 61
            },
            clock === 'response body'
              ? {}
              : {
                  headers: {
                    Date:
                      clock === 'invalid HTTP Date'
                        ? '2040'
                        : offset === 0
                          ? 'Fri, 04 Dec 2026 08:02:00 GMT'
                          : 'Fri, 04 Dec 2026 08:04:00 GMT'
                  }
                }
          );
        }
        const notifications = poll === 1 ? [replyNotice(101)] : [replyNotice(103), replyNotice(102)];
        return Response.json(
          { notifications, total_rows_notifications: notifications.length },
          { headers: { Date: 'Fri, 04 Dec 2026 08:04:00 GMT' } }
        );
      }
      expect(url.pathname).toBe('/chat/api/channels/71/threads/7/messages');
      const messageId = url.searchParams.get('target_message_id')!;
      confirmations.push(messageId);
      const createdAt =
        messageId === '101'
          ? oldReplyTime
          : messageId === '102'
            ? '2026-12-04T08:02:00.900Z'
            : '2026-12-04T08:02:01.000Z';
      return Response.json({ messages: [{ ...chatMessage(Number(messageId), 71, createdAt), thread_id: 7 }] });
    };

    expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 0, failedSources: 0 });
    expect(baselineOffsets).toEqual([0, 59]);
    expect((await readChatLedger()).deliveredIds).not.toContain('chat-message:101');
    poll = 1;
    expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 0, failedSources: 0 });
    expect(confirmations).toEqual(['101']);
    expect((await readChatLedger()).deliveredIds).toContain('chat-message:101');
    expect(native.present).not.toHaveBeenCalled();
    poll = 2;
    expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 1, failedSources: 0 });
    expect(confirmations).toEqual(['101', '103', '102']);
    expect(native.present).toHaveBeenCalledTimes(1);
    expect(await readChatLedger()).toMatchObject({
      chat: { window: { kind: 'truncated', firstPageTimeMs: Date.parse(baselineTime) } },
      deliveredIds: expect.arrayContaining(['chat-message:102', 'chat-message:103'])
    });

    expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 0, failedSources: 0 });
    expect(confirmations).toEqual(['101', '103', '102']);
  }
);

it('absorbs a delayed thread notification after the baseline finds the reply beyond an overwritten head', async () => {
  await seedChatDelivery();
  let delayedNotice = false;
  let channelRead = false;
  const threadRequests: Record<string, string>[] = [];
  const fetcher: Fetcher = async (input) => {
    const url = new URL(input);
    if (url.pathname === '/notifications') {
      return delayedNotice
        ? forumNotifications({
            id: 550,
            notification_type: 40,
            data: { chat_channel_id: 71, chat_thread_id: 7, chat_message_id: 102 },
            created_at: '2026-12-04T10:00:05Z'
          })
        : forumNotifications();
    }
    if (url.pathname === '/chat/api/me/channels')
      return Response.json({
        direct_message_channels: [{ id: 71, last_message: { id: 90 }, current_user_membership: {} }],
        public_channels: [],
        tracking: { channel_tracking: { 71: { unread_count: 0, watched_threads_unread_count: channelRead ? 0 : 1 } } },
        unread_thread_overview: channelRead ? {} : { 71: { 7: '2026-12-04T10:00:00.900Z' } }
      });

    expect(url.pathname).toBe('/chat/api/channels/71/threads/7/messages');
    threadRequests.push(Object.fromEntries(url.searchParams));
    const first = url.searchParams.has('fetch_from_last_message');
    return Response.json({
      messages: [
        { ...chatMessage(first ? 101 : 102, 71, first ? '2026-12-04T10:00:00Z' : '2026-12-04T10:00:01Z'), thread_id: 7 }
      ],
      meta: { can_load_more_future: first }
    });
  };

  expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 0, failedSources: 0 });
  expect(threadRequests).toEqual([
    { fetch_from_last_message: 'true', direction: 'future', page_size: '30' },
    { target_message_id: '101', direction: 'future', page_size: '30' }
  ]);
  const boundary = {
    phase: 'observed',
    anchor: { orderedIds: [101, 102], latestCreatedAtMs: Date.parse('2026-12-04T10:00:01Z') }
  };
  expect(await readChatLedger()).toMatchObject({ chat: { threads: { '71:7': boundary } } });
  channelRead = true;
  expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 0, failedSources: 0 });
  expect((await readChatLedger()).chat?.channels).toEqual({});
  delayedNotice = true;
  expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 0, failedSources: 0 });
  expect(await readChatLedger()).toMatchObject({
    chat: { threads: { '71:7': boundary } },
    deliveredIds: ['chat-message:102']
  });
  expect(threadRequests).toHaveLength(2);
  expect(native.present).not.toHaveBeenCalled();
});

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
  const fetcher = async (input: string) => {
    const { pathname, searchParams } = new URL(input);
    if (pathname === '/notifications')
      return threadNotices
        ? forumNotifications(
            ...[1201, 1202].map((id) => ({
              id: id + 10000,
              notification_type: 40,
              created_at: nextChatTime,
              data: { chat_channel_id: 61, chat_thread_id: 7, chat_message_id: id }
            }))
          )
        : forumNotifications();
    if (pathname === '/chat/api/me/channels')
      return Response.json({
        ...(await chatDirectory(channels).json()),
        unread_thread_overview: { 61: { 7: chatTime } }
      });
    if (pathname === '/chat/api/channels/61/threads/7/messages') {
      const target = searchParams.get('target_message_id');
      if (target) confirmations.push(target);
      return Response.json({
        messages: [
          {
            ...chatMessage(target ? Number(target) : 1201, 61, target === '1202' ? nextChatTime : chatTime),
            thread_id: 7
          }
        ],
        meta: { can_load_more_future: false }
      });
    }
    const channel = channels.find(({ id }) => pathname === `/chat/api/channels/${id}/messages`);
    if (!channel) throw new Error(`Unexpected fixture request ${pathname}`);
    const messages = [chatMessage(channel.head, channel.id)];
    if (laterMessage && channel === lastChannel) messages.push(chatMessage(1001, 61, nextChatTime));
    return chatPage(messages);
  };

  expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 0, failedSources: 0 });
  expect((await readChatLedger()).chat).toMatchObject({
    channels: { 61: { phase: 'pending' } },
    threads: { '61:7': { phase: 'observed', anchor: { orderedIds: [1201] } } }
  });
  threadNotices = true;
  expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 1, failedSources: 0 });
  expect(confirmations).toEqual(['1202']);
  expect((await readChatLedger()).chat?.channels['61']).toEqual({ phase: 'pending' });
  channels[0]!.unread = 0;
  expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 0, failedSources: 0 });
  expect(await readChatLedger()).toMatchObject({
    chat: { channels: { 61: { phase: 'observed' } } },
    deliveredIds: expect.arrayContaining(['chat-message:940'])
  });
  expect(native.present).toHaveBeenCalledTimes(1);
  laterMessage = true;
  lastChannel.unread = 2;
  expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 1, failedSources: 0 });
  expect(native.present).toHaveBeenCalledTimes(2);
  expect((await readChatLedger()).deliveredIds).toContain('chat-message:1001');
});

it('preserves a row-capped boundary for muted and mention-only channels', async () => {
  await seedChatDelivery();
  const channel = { id: 71, head: 90, unread: 90, muted: false, mentions: 0 };
  const fetcher = async (input: string) => {
    const url = new URL(input);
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
    const target = Number(url.searchParams.get('target_message_id'));
    const start = target ? target - 30 : 61;
    return chatPage(
      Array.from({ length: 30 }, (_, index) => chatMessage(start + index, 71)),
      start > 1
    );
  };

  expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 0, failedSources: 0 });
  const saved = await readChatLedger();
  expect(saved.chat?.channels).toEqual({
    71: {
      phase: 'observed',
      bounded: true,
      threadActivity: false,
      anchor: {
        latestCreatedAtMs: Date.parse(chatTime),
        orderedIds: Array.from({ length: 90 }, (_, index) => index + 1)
      }
    }
  });
  expect(saved.deliveredIds).toHaveLength(60);
  expect(saved.deliveredIds.at(-1)).toBe('chat-message:31');
  channel.muted = true;
  channel.unread = 0;
  expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 0, failedSources: 0 });
  expect((await readChatLedger()).chat?.channels).toEqual(saved.chat?.channels);
  expect((await readChatLedger()).deliveredIds).not.toContain('chat-message:91');
  channel.muted = false;
  channel.mentions = 1;
  expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 0, failedSources: 0 });
  expect((await readChatLedger()).chat?.channels).toEqual(saved.chat?.channels);
  channel.mentions = 0;
  expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 0, failedSources: 0 });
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
    const note = (id: number, thread: number, created_at: string) => ({
      id: id + 10000,
      notification_type: 40,
      created_at,
      data: { chat_channel_id: 71, chat_thread_id: thread, chat_message_id: id }
    });
    const fetcher: Fetcher = async (input) => {
      const url = new URL(input);
      if (url.pathname === '/notifications') {
        if (poll) return forumNotifications(note(1190, 8, laterReply), note(1201, 7, siblingTail));
        return Response.json(
          {
            notifications: url.searchParams.has('offset') ? older.slice(59) : older.slice(0, 59),
            total_rows_notifications: 61
          },
          { headers: { Date: cutoffDate } }
        );
      }
      if (url.pathname === '/chat/api/me/channels') {
        const channel =
          observation === 'channel head'
            ? { id: 71, head: 1202, unread: 0, headCreatedAt: siblingTail }
            : { id: 71, head: 90, unread: 0 };
        return Response.json({
          ...(await chatDirectory([channel]).json()),
          unread_thread_overview: { 71: { 7: siblingTail } }
        });
      }
      if (url.pathname === '/chat/api/channels/71/threads/7/messages')
        return Response.json({
          messages: [{ ...chatMessage(1201, 71, siblingTail), thread_id: 7 }],
          meta: { can_load_more_future: false }
        });
      expect(url.pathname).toBe('/chat/api/channels/71/threads/8/messages');
      const id = Number(url.searchParams.get('target_message_id'));
      confirmed.push(id);
      return Response.json({ messages: [{ ...chatMessage(id, 71, laterReply), thread_id: 8 }] });
    };
    expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 0, failedSources: 0 });
    poll++;
    expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 1, failedSources: 0 });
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
    const fetcher: Fetcher = async (input) => {
      const url = new URL(input);
      if (url.pathname === '/notifications') {
        return poll === 0 || poll === 2
          ? forumNotifications()
          : forumNotifications({
              id: poll === 1 ? 551 : 552,
              notification_type: 40,
              created_at: poll === 1 ? nextChatTime : newTime,
              data: { chat_channel_id: 71, chat_thread_id: 7, chat_message_id: poll === 1 ? 104 : 105 }
            });
      }
      if (url.pathname === '/chat/api/me/channels') {
        return Response.json({
          ...(await chatDirectory([{ id: 71, head: 90, unread: 0, mentions: 1 }]).json()),
          unread_thread_overview: { 71: poll === 1 ? { 8: chatTime } : { 7: chatTime, 8: chatTime } }
        });
      }
      if (url.pathname === '/chat/api/channels/71/threads/8/messages') {
        return Response.json({
          messages: [{ ...chatMessage(201, 71), thread_id: 8 }],
          meta: { can_load_more_future: false }
        });
      }
      expect(url.pathname).toBe('/chat/api/channels/71/threads/7/messages');
      const cursor = url.searchParams.get('target_message_id');
      seen.push(cursor ?? 'tail');
      if (scenario === 'page failure' && poll === 0 && cursor) return new Response('{}', { status: 503 });
      if (scenario === 'deleted cursor' && poll === 2 && cursor === '103') {
        return new Response('{}', { status: 404 });
      }
      const messageId = poll === 0 ? (cursor ? Number(cursor) + 1 : 101) : poll < 3 ? 104 : 105;
      return Response.json({
        messages: [
          { ...chatMessage(messageId, 71, poll === 0 ? chatTime : poll < 3 ? nextChatTime : newTime), thread_id: 7 }
        ],
        meta: { can_load_more_future: poll === 0 }
      });
    };
    const prior = scenario === 'page failure' ? ['tail', '101'] : ['tail', '101', '102'];
    const cursor = scenario === 'page failure' ? 101 : 103;
    expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 0, failedSources: 0 });
    expect(seen).toEqual(prior);
    expect((await readChatLedger()).chat?.threads).toMatchObject({
      '71:7': { phase: 'pending', cursor },
      '71:8': { phase: 'observed', anchor: { orderedIds: [201] } }
    });
    poll++;
    expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 0, failedSources: 0 });
    expect(seen).toEqual(prior);
    expect((await readChatLedger()).chat?.threads['71:7']).toMatchObject({ phase: 'pending', cursor });
    expect((await readChatLedger()).deliveredIds).not.toContain('chat-message:104');
    expect((await readChatLedger()).chat?.pending).toMatchObject([{ target: { messageId: 104 } }]);
    poll++;
    expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 0, failedSources: 0 });
    const resumed = [...prior, String(cursor), ...(scenario === 'deleted cursor' ? ['tail'] : [])];
    expect(seen).toEqual(resumed);
    expect((await readChatLedger()).chat?.threads['71:7']).toMatchObject({
      phase: 'observed',
      anchor: { orderedIds: scenario === 'page failure' ? [101, 104] : [101, 102, 103, 104] }
    });
    expect((await readChatLedger()).deliveredIds).toContain('chat-message:104');
    expect((await readChatLedger()).chat?.pending).toEqual([]);
    poll++;
    expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 1, failedSources: 0 });
    expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 0, failedSources: 0 });
    expect(seen).toEqual([...resumed, '105']);
    expect(native.present).toHaveBeenCalledTimes(1);
  }
);

it('retains a reply while its incomplete thread has no anchor', async () => {
  await seedChatDelivery();
  const targets: string[] = [];
  let poll = 0;
  const fetcher: Fetcher = async (input) => {
    const url = new URL(input);
    if (url.pathname === '/notifications') {
      return poll !== 1
        ? forumNotifications()
        : forumNotifications({
            id: 551,
            notification_type: 40,
            created_at: nextChatTime,
            data: { chat_channel_id: 71, chat_thread_id: 7, chat_message_id: 104 }
          });
    }
    if (url.pathname === '/chat/api/me/channels') {
      return Response.json({
        ...(await chatDirectory([{ id: 71, head: 90, unread: 0, mentions: 1 }]).json()),
        unread_thread_overview: poll === 1 ? {} : { 71: { 7: null } }
      });
    }
    expect(url.pathname).toBe('/chat/api/channels/71/threads/7/messages');
    const target = url.searchParams.get('target_message_id');
    targets.push(target ?? 'tail');
    if (poll === 0) return new Response('{}', { status: 503 });
    return Response.json({
      messages: [{ ...chatMessage(target ? 104 : 103, 71, target ? nextChatTime : chatTime), thread_id: 7 }],
      meta: { can_load_more_future: false }
    });
  };
  expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 0 });
  expect((await readChatLedger()).chat?.threads['71:7']).toEqual({ phase: 'pending' });
  poll++;
  expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 0 });
  expect((await readChatLedger()).chat?.pending).toMatchObject([{ target: { messageId: 104 } }]);
  poll++;
  expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 1 });
  expect((await readChatLedger()).chat?.pending).toEqual([]);
  expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 0 });
  expect(targets).toEqual(['tail', 'tail', '104']);
});

it.each(['new', 'already waiting', 'later tail includes the reply', 'proved by channel history'] as const)(
  'retries a confirmed thread reply after native failure (%s)',
  async (scenario) => {
    const target = { kind: 'thread', channelId: '71', threadId: '7', messageId: 106 } as const;
    await seedChatDelivery({
      chat: chatBaseline({
        threads: { '71:7': { phase: 'pending' } },
        pending: scenario === 'already waiting' ? [{ target, rule: { kind: 'await-thread-tail' } }] : []
      })
    });
    let poll = 0;
    const tailIncludesReply = scenario === 'later tail includes the reply';
    const provedByHistory = scenario === 'proved by channel history';
    const requests: string[] = [];
    const fetcher: Fetcher = async (input) => {
      const url = new URL(input);
      if (url.pathname === '/notifications') {
        return poll > 0 || provedByHistory
          ? forumNotifications()
          : forumNotifications({
              id: 551,
              notification_type: 40,
              data: { chat_channel_id: 71, chat_thread_id: 7, chat_message_id: 106 }
            });
      }
      if (url.pathname === '/chat/api/me/channels') {
        return Response.json({
          ...(await chatDirectory([
            { id: 71, head: provedByHistory ? 106 : 90, unread: provedByHistory ? 1 : 0, mentions: 1 }
          ]).json()),
          unread_thread_overview:
            poll === 0 || (poll === 1 && (tailIncludesReply || provedByHistory)) ? { 71: { 7: null } } : {}
        });
      }
      if (provedByHistory && url.pathname === '/chat/api/channels/71/messages') {
        return poll === 1
          ? new Response('{}', { status: 503 })
          : chatPage([{ ...chatMessage(106, 71, nextChatTime), thread_id: 7 }]);
      }
      expect(url.pathname).toBe('/chat/api/channels/71/threads/7/messages');
      const id = url.searchParams.get('target_message_id');
      requests.push(id ?? 'tail');
      if (id && poll === 1 && tailIncludesReply) return new Response('{}', { status: 503 });
      return Response.json({
        messages: (id || poll === 1 ? [105, 106] : [105]).map((messageId) => ({
          ...chatMessage(messageId, 71, provedByHistory ? (messageId === 105 ? chatTime : nextChatTime) : null),
          thread_id: 7
        })),
        meta: { can_load_more_future: false }
      });
    };
    native.present.mockRejectedValueOnce(new Error('native unavailable'));
    expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 0, failedSources: 1 });
    expect((await readChatLedger()).deliveredIds).not.toContain('chat-message:106');
    poll++;
    if (tailIncludesReply) {
      expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 0, failedSources: 0 });
      poll++;
    }
    expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 1, failedSources: 0 });
    expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 0, failedSources: 0 });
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
  await seedChatDelivery({
    chat: chatBaseline({
      threads: {
        '71:7': { phase: 'pending', cursor: 90, anchor: { orderedIds: Array.from({ length: 90 }, (_, i) => i + 1) } },
        '71:8': { phase: 'observed', anchor: { orderedIds: [201] } }
      }
    })
  });
  const targets: string[] = [];
  let allowResume = false;
  const fetcher: Fetcher = async (input) => {
    const url = new URL(input);
    if (url.pathname === '/notifications') return forumNotifications();
    if (url.pathname === '/chat/api/me/channels') {
      return Response.json({
        ...(await chatDirectory([{ id: 71, head: 100, unread: 0, mentions: 1 }]).json()),
        unread_thread_overview: { 71: { 7: null } }
      });
    }
    expect(url.pathname).toBe('/chat/api/channels/71/threads/7/messages');
    const target = url.searchParams.get('target_message_id');
    targets.push(target ?? 'tail');
    if (target === '90') return new Response('{}', { status: 404 });
    if (target === '1' && !allowResume) return new Response('{}', { status: 503 });
    const messages =
      target === null
        ? [chatMessage(91, 71, '2026-12-04T07:59:58Z'), chatMessage(92, 71, '2026-12-04T07:59:59Z'), chatMessage(1, 71)]
        : [chatMessage(2, 71, nextChatTime)];
    return Response.json({
      messages: messages.map((message) => ({ ...message, thread_id: 7 })),
      meta: { can_load_more_future: target === null }
    });
  };
  expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 0 });
  expect(targets).toEqual(['90', 'tail', '1']);
  expect((await readChatLedger()).chat?.threads).toMatchObject({
    '71:7': { phase: 'pending', cursor: 1 },
    '71:8': { phase: 'observed', anchor: { orderedIds: [201] } }
  });
  allowResume = true;
  expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 0 });
  expect(targets).toEqual(['90', 'tail', '1', '1']);
  expect((await readChatLedger()).chat?.threads['71:7']?.phase).toBe('observed');
});

it.each([false, true])(
  'confirms only unseen thread messages with an observed anchor (deleted: %s)',
  async (includeDeleted) => {
    await seedChatDelivery({
      chat: chatBaseline({
        window: { kind: 'truncated', firstPageTimeMs: Date.parse(chatTime) },
        channels: { 71: { phase: 'observed', anchor: { orderedIds: [90] }, bounded: false, threadActivity: false } },
        threads: { '71:7': { phase: 'observed', anchor: { orderedIds: [89] } } }
      })
    });
    const confirmed: number[] = [];
    const notices = includeDeleted ? [89, 100, 102] : [89, 102];
    const deleted = { ...chatMessage(100, 71, nextChatTime), thread_id: 7, deleted_at: nextChatTime };
    const fetcher: Fetcher = async (input) => {
      const url = new URL(input);
      if (url.pathname === '/notifications')
        return forumNotifications(
          ...notices.map((id) => ({
            id: id + 10000,
            notification_type: 40,
            created_at: nextChatTime,
            data: { chat_channel_id: 71, chat_thread_id: 7, chat_message_id: id }
          }))
        );
      if (url.pathname === '/chat/api/me/channels') return chatDirectory([{ id: 71, head: 100, unread: 1 }]);
      if (url.pathname === '/chat/api/channels/71/messages')
        return chatPage(includeDeleted ? [chatMessage(90, 71), deleted] : [chatMessage(90, 71)]);
      expect(url.pathname).toBe('/chat/api/channels/71/threads/7/messages');
      const id = Number(url.searchParams.get('target_message_id'));
      confirmed.push(id);
      return Response.json({
        messages: [
          { ...chatMessage(89, 71), thread_id: 7 },
          id === 100 ? deleted : { ...chatMessage(id, 71, nextChatTime), thread_id: 7 }
        ]
      });
    };
    expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 1, failedSources: 0 });
    expect(confirmed).toEqual(includeDeleted ? [100, 102] : [102]);
    expect((await readChatLedger()).deliveredIds).toEqual(
      expect.arrayContaining(['chat-message:89', 'chat-message:102'])
    );
  }
);

it('delivers after a surviving main-stream anchor when the baseline has no oldest timestamp', async () => {
  await seedChatDelivery();
  const channel = { id: 71, head: 90, unread: 70 };
  let steady = false;
  const history = (first: number, last: number) =>
    Array.from({ length: last - first + 1 }, (_, index) => {
      const id = first + index;
      return {
        ...chatMessage(id, 71, id === 91 ? nextChatTime : chatTime),
        ...(id === 21 || id === 91 ? { created_at: null } : {})
      };
    });
  const fetcher: Fetcher = async (input) => {
    const url = new URL(input);
    if (url.pathname === '/notifications') return forumNotifications();
    if (url.pathname === '/chat/api/me/channels') return chatDirectory([channel]);
    expect(url.pathname).toBe('/chat/api/channels/71/messages');
    switch (url.searchParams.get('target_message_id')) {
      case '68':
        return chatPage(history(45, 68), true);
      case '45':
        return chatPage(history(21, 45));
      default:
        return chatPage(history(68, steady ? 91 : 90), true);
    }
  };
  expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 0, failedSources: 0 });
  expect((await readChatLedger()).chat?.channels[71]).toMatchObject({ phase: 'observed', bounded: true });
  steady = true;
  expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 1, failedSources: 0 });
  expect(await runChatDelivery(fetcher)).toMatchObject({ delivered: 0, failedSources: 0 });
});

it.each(['fast channel scan', 'consecutive slow channel scans', 'foreground rows'] as const)(
  'confirms and delivers a non-inline thread message with %s',
  async (scenario) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      const slow = scenario === 'consecutive slow channel scans';
      const boundary = {
        phase: 'observed' as const,
        bounded: true,
        threadActivity: false,
        anchor: { orderedIds: [90], latestCreatedAtMs: Date.parse(chatTime) }
      };
      await seedChatDelivery({
        chat: chatBaseline({
          window: { kind: 'complete', firstPageTimeMs: Date.parse(chatTime) },
          channels: { 71: boundary }
        })
      });
      let messageId = 91;
      const channelAborted = vi.fn();
      const threadStarted = vi.fn();
      const fetcher: Fetcher = async (input, init) => {
        const url = new URL(input);
        if (url.pathname === '/notifications')
          return forumNotifications({
            id: messageId,
            notification_type: 40,
            data: { chat_channel_id: 71, chat_thread_id: 7, chat_message_id: messageId },
            created_at: chatTime
          });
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
        expect(url.pathname).toBe('/chat/api/channels/71/threads/7/messages');
        expect(url.searchParams.get('target_message_id')).toBe(String(messageId));
        threadStarted(performance.now());
        if (slow) await new Promise<void>((resolve) => setTimeout(resolve, 1500));
        return Response.json({ messages: [{ ...chatMessage(messageId, 71, nextChatTime), thread_id: 7 }] });
      };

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
                foregroundRows: () => [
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
              }
            : {})
        });
        await vi.advanceTimersByTimeAsync(slow ? 11_500 : 0);
        if (!record.mock.calls.length) await vi.advanceTimersByTimeAsync(11_000);
        expect(await round).toMatchObject({ delivered: 1, failedSources: 0 });
        expect(threadStarted).toHaveBeenLastCalledWith(started + (slow ? 10_000 : 0));
        expect(commitAt).toHaveBeenLastCalledWith(started + (slow ? 11_500 : 0));
        if (slow) {
          expect(channelAborted).toHaveBeenLastCalledWith(started + 10_000);
          expect(record.mock.calls[0]?.[3].chat?.channels.size).toBe(0);
        }
        expect((await readChatLedger()).chat?.channels).toEqual({ 71: boundary });
        expect((await readChatLedger()).deliveredIds).toContain(`chat-message:${id}`);
      }
      expect(native.present).toHaveBeenCalledTimes(slow ? 2 : 1);
    } finally {
      vi.useRealTimers();
    }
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
    const source = 'linuxdo';
    const identityKey = 'linuxdo:alice';
    const state = defaultNotificationState();
    state.globalEnabled = true;
    state.sources[source] = {
      ...state.sources[source],
      intentEnabled: true,
      identityKey,
      baselineReady: true,
      deliveredIds: ['550']
    };
    await saveNotificationState(state);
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
    const fetcher = vi.fn(async (input: string) => {
      const path = new URL(input).pathname;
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
        return Response.json({ messages, meta: { can_load_more_past: false } });
      }
      expect(path).toBe('/notifications');
      return Response.json({ notifications, total_rows_notifications: notifications.length });
    });
    const run = (flow: 'foreground' | 'background') => runChatDelivery(fetcher, { flow });

    expect(await run('foreground')).toMatchObject({ delivered: 0, failedSources: 0 });
    expect((await loadNotificationState()).sources[source].chat).toBeUndefined();
    validTracking = true;
    expect(await run('foreground')).toMatchObject({ delivered: 0, failedSources: 0 });
    expect((await loadNotificationState()).sources[source].chat).toMatchObject({ version: 4 });
    expect(native.present).not.toHaveBeenCalled();
    expect((await loadNotificationState()).sources[source].deliveredIds).toEqual(
      expect.arrayContaining(['550', 'chat-message:101'])
    );

    messages = [...messages, message(102, 9), message(103, 7)];
    notifications.push(chatNotice(551, 29, 102));
    expect(await run('background')).toMatchObject({ delivered: 1, failedSources: 0 });
    expect(native.present).toHaveBeenCalledTimes(1);
    expect(native.present.mock.calls[0]).toEqual(expect.arrayContaining(['有新聊天消息']));
    expect(native.present.mock.calls[0]?.join(' ')).not.toContain('Private conversation text');
    expect(await run('foreground')).toMatchObject({ delivered: 0, failedSources: 0 });
    expect(native.present).toHaveBeenCalledTimes(1);
    expect((await loadNotificationState()).sources[source].deliveredIds).not.toContain('chat-message:103');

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
    try {
      const source = 'linuxdo';
      const identityKey = 'linuxdo:alice';
      const initial = defaultNotificationState();
      initial.globalEnabled = true;
      initial.sources[source] = { ...initial.sources[source], identityKey, intentEnabled: true, baselineReady: true };
      await saveNotificationState(initial);
      const ordinary: ForumNotification = {
        source,
        id: '1',
        kind: 'reply',
        actor: { name: 'bob' },
        title: 'Reply',
        createdAt: null,
        unread: true,
        target: { type: 'information' }
      };
      const pageStarted = Promise.withResolvers<void>();
      const pendingPage = Promise.withResolvers<void>();
      const chatStarted = Promise.withResolvers<void>();
      const readDirectory = vi.fn<typeof linuxDoNotificationAdapter.chatDelivery.readDirectory>((_access) => {
        chatStarted.resolve();
        return new Promise<never>(() => {});
      });
      const record = vi.fn(notificationWorkerStore.record);
      const round = runNotificationBackgroundWorker({
        sources: [source],
        sourceAllowed: () => true,
        network: {
          restoreProxy: async () => undefined,
          probeAccess: async () => ({ identityKey, userId: 'alice' }),
          listPage: async () => {
            pageStarted.resolve();
            if (scenario === 'reserve already reached') await pendingPage.promise;
            return { items: [ordinary], hasMore: false, cursor: null, quality: 'complete' };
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
        expect(record).not.toHaveBeenCalled();
        expect(native.present).not.toHaveBeenCalled();
        expect(await loadNotificationState()).toEqual(beforeDelivery);
      } else {
        expect(await round).toMatchObject({ status: 'success', delivered: 1 });
        expect(native.present).toHaveBeenCalledTimes(1);
        expect(record).toHaveBeenCalledTimes(1);
        expect(record.mock.calls[0]?.[3].chat?.directory).toBeUndefined();
        const committed = (await loadNotificationState()).sources[source];
        expect(committed.chat).toBeUndefined();
        expect(committed.deliveredIds).toEqual(['1']);
      }
      if (scenario === 'reserve already reached') expect(readDirectory).not.toHaveBeenCalled();
      else expect(readDirectory.mock.calls[0]?.[0].signal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  }
);

describe('notification delivery settlement', () => {
  const item = (id: string): ForumNotification => ({
    source: 'nodeseek',
    id,
    kind: 'reply',
    actor: { name: '甲' },
    title: '回复',
    createdAt: null,
    unread: true,
    target: { type: 'information' }
  });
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
        sources: ['nodeseek'],
        sourceAllowed: () => true,
        network: {
          restoreProxy: async () => undefined,
          probeAccess: async () => ({ identityKey: 'nodeseek:7', userId: '7' }),
          listPage
        },
        store: notificationWorkerStore,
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
      pages[0] = { items: [item('old')], cursor: null, hasMore: false, quality: 'complete' };
      await worker.run();
      expect(worker.presentDigest).not.toHaveBeenCalled();
      pages[0].items.push(item('new'));
      expect(await worker.run()).toMatchObject({ delivered: 1, failedSources: 0 });
      expect(worker.presentDigest).toHaveBeenCalledTimes(1);
    }
  );

  it('rejects the entire source scan if a later page is partial', async () => {
    const worker = await delivery(
      [
        { items: [item('a')], cursor: '1', hasMore: true, quality: 'complete' },
        { items: [item('b')], cursor: null, hasMore: false, quality: 'partial' }
      ],
      true
    );
    expect(await worker.run()).toMatchObject({ failedSources: 1, delivered: 0 });
    expect((await loadNotificationState()).sources.nodeseek.deliveredIds).toEqual([]);
    expect(worker.presentDigest).not.toHaveBeenCalled();
  });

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
    expect(native.write).not.toHaveBeenCalled();
    expect(worker.presentDigest).not.toHaveBeenCalled();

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

  it('deduplicates overlapping pages before computing the digest and delivered count', async () => {
    const worker = await delivery(
      [
        { items: [item('a')], cursor: '1', hasMore: true, quality: 'complete' },
        { items: [item('a'), item('b')], cursor: null, hasMore: false, quality: 'complete' }
      ],
      true
    );
    expect(await worker.run()).toMatchObject({ delivered: 2 });
    expect(worker.presentDigest.mock.calls[0][1].body).toContain('另有 1 条');
    expect((await loadNotificationState()).sources.nodeseek.deliveredIds.sort()).toEqual(['a', 'b']);
  });

  it('keeps the raw scan budget when every row repeats an earlier identity', async () => {
    const worker = await delivery(
      [
        { items: Array.from({ length: 30 }, () => item('a')), cursor: '1', hasMore: true, quality: 'complete' },
        { items: Array.from({ length: 30 }, () => item('a')), cursor: '2', hasMore: true, quality: 'complete' }
      ],
      true
    );
    expect(await worker.run()).toMatchObject({ delivered: 1 });
    expect(worker.listPage).toHaveBeenCalledTimes(2);
  });

  it('accepts a legitimate empty page as a complete initial baseline', async () => {
    const worker = await delivery([{ items: [], cursor: null, hasMore: false, quality: 'complete' }]);
    expect(await worker.run()).toMatchObject({ failedSources: 0 });
    expect((await loadNotificationState()).sources.nodeseek.baselineReady).toBe(true);
  });

  it.each(['global switch', 'source switch', 'content source cleanup', 'identity round trip'] as const)(
    'requires a fresh quiet baseline when a scan crosses a %s',
    async (change) => {
      const identityKey = 'nodeseek:7';
      const state = defaultNotificationState();
      state.globalEnabled = true;
      state.hasOptedIn = true;
      state.sources.nodeseek = { intentEnabled: true, identityKey, baselineReady: true, deliveredIds: ['before'] };
      await saveNotificationState(state);
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<NotificationPage>();
      const page = (id: string): NotificationPage => ({
        items: [item(id)],
        cursor: null,
        hasMore: false,
        quality: 'complete'
      });
      const run = (listPage: () => Promise<NotificationPage>) =>
        runNotificationBackgroundWorker({
          sources: ['nodeseek'],
          sourceAllowed: async () => true,
          network: {
            restoreProxy: async () => undefined,
            probeAccess: async () => ({ identityKey, userId: '7' }),
            listPage
          },
          store: notificationWorkerStore,
          system: notificationWorkerSystem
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
      const identityKey = 'nodeseek:7';
      const state = defaultNotificationState();
      state.globalEnabled = true;
      state.hasOptedIn = true;
      state.sources.nodeseek = { intentEnabled: true, identityKey, baselineReady: true, deliveredIds: ['old'] };
      await saveNotificationState(state);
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
        sources: ['nodeseek'],
        sourceAllowed: async () => true,
        privateAccessAllowed: async () => {
          if (channelReady && !reopen) await pause();
          return true;
        },
        network: {
          restoreProxy: async () => undefined,
          probeAccess: async () => ({ identityKey, userId: '7' }),
          listPage: async () => ({ quality: 'complete', cursor: null, hasMore: false, items: [item('new')] })
        },
        store: notificationWorkerStore,
        system: notificationWorkerSystem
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
    { total: 80, scanned: 60, unread: true },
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
      const result = await runNotificationBackgroundWorker({
        sources: ['nodeseek'],
        sourceAllowed: () => true,
        network: {
          restoreProxy: async () => undefined,
          probeAccess: async () => ({ identityKey, userId: '7' }),
          listPage: async () => ({
            quality: 'complete' as const,
            items: Array.from({ length: scanned }, (_, index) => ({
              source: 'nodeseek' as const,
              id: String(index),
              kind: 'reply' as const,
              actor: { name: '甲' },
              title: '回复',
              createdAt: null,
              unread,
              target: { type: 'information' as const }
            })),
            cursor: scanned === 60 ? 'next' : null,
            hasMore: scanned === 60
          })
        },
        store: notificationWorkerStore,
        system: notificationWorkerSystem
      });
      expect(result.status).toBe('success');
      expect((await loadNotificationState()).sources.nodeseek.unreadCount).toBe(total);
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
      sources: ['nodeseek'],
      sourceAllowed: () => true,
      privateAccessAllowed: () => accountCurrent,
      deadlineMs: 10,
      captureDeliverySettlement: (settlement) => {
        settlements.push(settlement);
      },
      network: {
        restoreProxy: async () => undefined,
        probeAccess: async () => ({ identityKey, userId: stage }),
        listPage: async () => ({
          quality: 'complete' as const,
          items: [
            {
              source: 'nodeseek',
              id: 'new',
              kind: 'reply',
              actor: { name: '甲' },
              title: '新回复',
              createdAt: null,
              unread: true,
              target: { type: 'information' }
            }
          ],
          cursor: null,
          hasMore: false
        })
      },
      store: notificationWorkerStore,
      system: notificationWorkerSystem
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
      vi.useRealTimers();
    }
  });
});
