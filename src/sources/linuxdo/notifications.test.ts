import { formFields } from '../../../tests/helpers/formFields';
import { jsonResponse } from '../../../tests/helpers/jsonResponse';
import { describe, expect, it, vi } from 'vitest';

import { planChatReads, type ChatChannelHistory, type ChatThreadTail } from '@/domain/notifications/chatDelivery';
import type { NotificationAdapterAccess } from '@/sources/notificationAdapter';
import { linuxDoNotificationAdapter } from './notifications';
import { sourceDiagnosticSummary } from '@/platform/diagnostics/sourceDiagnosticSummary';
import { informationNotification } from '../../../tests/helpers/notificationFixtures';

const adapter = linuxDoNotificationAdapter;
const reader = adapter.chatDelivery;

function aliceAccess<T extends Record<string, unknown>>(fetcher: NotificationAdapterAccess['fetcher'], extra?: T) {
  return { identityKey: 'linuxdo:alice', userId: 'alice', fetcher, ...extra };
}

function user7Access<T extends Record<string, unknown>>(fetcher: NotificationAdapterAccess['fetcher'], extra?: T) {
  return { identityKey: 'linuxdo:7', userId: '7', fetcher, ...extra };
}

function listWithNotifications(
  notifications: unknown[],
  extra?: Omit<Parameters<typeof adapter.listPage>[0], 'identityKey' | 'userId' | 'fetcher'> & {
    total?: number;
    useAlice?: boolean;
  }
) {
  const { total, useAlice, ...rest } = extra ?? {};
  const payload = { notifications, ...(total !== undefined ? { total_rows_notifications: total } : {}) };
  const base = useAlice ? aliceAccess : user7Access;
  return adapter.listPage(base(async () => jsonResponse(payload), rest));
}

function privateMessageItem(overrides: Record<string, unknown> = {}) {
  return {
    source: 'linuxdo' as const,
    id: 'private-topic:201',
    kind: 'private-message' as const,
    actor: { name: 'Bob' },
    title: '私信',
    createdAt: null as string | null,
    unread: false,
    target: { type: 'private-conversation' as const, conversationId: '201' },
    ...overrides
  };
}

function privateTopicResponse(posts: Record<string, unknown>[], extra: Record<string, unknown> = {}) {
  return jsonResponse({
    id: 201,
    title: '私信主题',
    archetype: 'private_message',
    created_at: '2026-08-03T10:00:00Z',
    posts_count: posts.length,
    ...extra,
    post_stream: { stream: posts.map((post) => post.id), posts }
  });
}

function privateExchange(sender: string, first: string, reply: string, name?: string) {
  return [
    { id: 100, post_number: 1, username: sender, name, cooked: first, created_at: '2026-08-03T10:00:00Z' },
    { id: 101, post_number: 2, username: 'alice', name, cooked: reply, created_at: '2026-08-03T10:01:00Z' }
  ];
}

function aliceInbox(payload: Record<string, unknown>, categoryId = 'messages') {
  return adapter.listPage(user7Access(async () => jsonResponse(payload), { categoryId, username: 'alice' }));
}

function chatMessages(messages: unknown[], more = false) {
  return jsonResponse({ messages, meta: { can_load_more_past: more } });
}

function chatFetcher(messages: unknown[], unread_count: number) {
  return vi.fn(async (input: string) =>
    new URL(input).pathname === '/chat/api/me/channels'
      ? chatDirectoryResponse([{ id: 71, current_user_membership: { last_read_message_id: 11 } }], {
          tracking: { channel_tracking: { 71: { unread_count } } }
        })
      : chatMessages(messages)
  );
}

function chatDirectoryResponse(direct_message_channels: unknown[], extra: Record<string, unknown> = {}) {
  return jsonResponse({ direct_message_channels, public_channels: [], ...extra });
}

async function readChannelHistory(access: NotificationAdapterAccess) {
  const directory = await reader.readDirectory(access);
  const { channels } = planChatReads(undefined, directory);
  expect(channels).toHaveLength(1);
  const observed: ChatChannelHistory[] = [];
  await reader.readChannel(channels[0]!, access, (history) => observed.push(history));
  return observed.at(-1)!;
}

const chatConversation = {
  source: 'linuxdo',
  id: 'chat-channel:71',
  kind: 'chat',
  actor: { name: 'Bob' },
  title: 'Bob',
  createdAt: null,
  unread: true,
  target: { type: 'chat-channel', channelType: 'direct', channelId: '71' }
} as const;

function chatDeliveryAccess(channel: Record<string, unknown>, messages: unknown[]) {
  const fetcher = vi.fn(async (input: string) => {
    const path = new URL(input).pathname;
    if (path === '/chat/api/me/channels') {
      return chatDirectoryResponse([{ id: 1, current_user_membership: { last_read_message_id: 0 }, ...channel }], {
        tracking: { channel_tracking: { 1: { unread_count: 1 } } }
      });
    }
    expect(path).toBe('/chat/api/channels/1/messages');
    return chatMessages(messages);
  });
  return aliceAccess(fetcher);
}

describe('Discourse notifications', () => {
  it.each([
    ['Fri, 04 Dec 2026 08:02:00 GMT', '2026-12-04T08:02:00Z'],
    ['Friday, 04-Dec-26 08:02:00 GMT', '2026-12-04T08:02:00Z'],
    ['Fri Dec  4 08:02:00 2026', '2026-12-04T08:02:00Z'],
    ['Friday, 04-Dec-76 08:02:00 GMT', '2076-12-04T08:02:00Z'],
    ['Saturday, 04-Dec-76 08:02:01 GMT', '1976-12-04T08:02:01Z'],
    ['Sat, 31 Dec 2016 23:59:60 GMT', '2016-12-31T23:59:59.999Z'],
    ['Mon, 04 Dec 2026 08:02:00 GMT', null],
    ['Sun, 29 Feb 2026 08:02:00 GMT', null],
    ['Sat, 31 Dec 2016 22:59:60 GMT', null],
    ['Fri, 04 Dec 2026 08:02:00 +0800', null],
    ['2040', null],
    ['invalid', null],
    [null, null]
  ])('only observes a valid notification response Date (%s)', async (date, expected) => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-04T08:02:00Z'));
    try {
      const page = await adapter.listPage(
        aliceAccess(async () =>
          Response.json({ notifications: [], total_rows_notifications: 0 }, date ? { headers: { Date: date } } : {})
        )
      );

      expect(page.responseDateMs).toBe(expected ? Date.parse(expected) : undefined);
    } finally {
      now.mockRestore();
    }
  });

  it.each(['{', '[]', '{}', '{"direct_message_channels":[],"public_channels":[]}'])(
    'rejects malformed chat responses even with a valid Date (%s)',
    async (body) => {
      await expect(
        reader.readDirectory(
          aliceAccess(async () => new Response(body, { headers: { Date: 'Fri, 04 Dec 2026 08:02:00 GMT' } }))
        )
      ).rejects.toThrow();
    }
  );

  it('distinguishes a failed response from an empty chat directory by HTTP status', async () => {
    const body = { direct_message_channels: [], public_channels: [], tracking: { channel_tracking: {} } };
    const read = (status: number) =>
      reader.readDirectory(
        aliceAccess(async () => jsonResponse(body, { status, headers: { Date: 'Fri, 04 Dec 2026 08:02:00 GMT' } }))
      );
    await expect(read(200)).resolves.toMatchObject({ channels: [], unreadThreads: [] });
    await expect(read(500)).rejects.toMatchObject({ status: 500 });
  });

  it.each([
    { notifications: [{ id: 1, notification_type: 2 }, {}], total_rows_notifications: 2 },
    { notifications: [], total_rows_notifications: 1 }
  ])('withholds the Date on incomplete notification pages (%o)', async (body) => {
    const page = await adapter.listPage(
      aliceAccess(async () => Response.json(body, { headers: { Date: 'Fri, 04 Dec 2026 08:02:00 GMT' } }))
    );
    expect(page).toMatchObject({ quality: 'partial' });
    expect(page).not.toHaveProperty('responseDateMs');
  });

  it('prefers plain notification titles and decodes only the HTML fallback and preview', async () => {
    const excerpt = '<script>var x = "<!--";</script><p>visible &copy; &amp;copy;</p><!-- real comment -->';
    const { items } = await listWithNotifications([
      { id: 1, title: 'Literal &copy; &#128;', data: { excerpt }, fancy_title: 'Ignored' },
      { id: 2, data: { topic_title: 'Real <title>' }, fancy_title: 'Old &amp; stale' },
      { id: 3, fancy_title: '<p>Linux<em>DO</em></p><p>Boards &amp;copy;</p>' },
      { id: 4, fancy_title: '<img class="emoji" alt="&hearts; &amp;hearts;" src="/heart.png">' },
      { id: 5, fancy_title: 'x<y <!-- comment --><b>keep</b><img data-分类="x" src=/emoji?v=1 alt=":smile:">' }
    ]);

    expect(items.map((item) => item.title)).toEqual([
      'Literal &copy; &#128;',
      'Real <title>',
      'LinuxDO Boards &copy;',
      '♥ &hearts;',
      'x<y keep:smile:'
    ]);
    expect(items[0]?.preview).toBe('visible © &copy;');
  });

  it('advances by the server offset after inaccessible rows and stops at the actual total', async () => {
    const read = (offset: number) =>
      adapter.listPage(
        user7Access(
          async () =>
            jsonResponse({
              notifications: [{ id: 1 }, { id: 2 }],
              total_rows_notifications: 5,
              load_more_notifications: `/notifications?offset=${offset + 3}&limit=3`
            }),
          { limit: 3, cursor: offset ? String(offset) : undefined }
        )
      );
    const page = await read(0);
    expect(page.cursor).toBe('3');
    expect((await read(3)).hasMore).toBe(false);
  });

  function conversationHistory(count: number, streamId: (id: number) => string | number = (id) => id) {
    let size = count;
    let failPosts = false;
    let missingAnchor: string | undefined;
    let incompletePosts = false;
    const posts = () =>
      Array.from({ length: size }, (_, index) => ({
        id: 1000 + index,
        post_number: index + 1,
        username: index % 2 ? 'alice' : 'bob',
        cooked: `<p>消息 ${index + 1}</p>`,
        created_at: new Date(Date.UTC(2026, 9, 1, 0, index)).toISOString()
      }));
    const fetcher = vi.fn(async (input: string) => {
      const url = new URL(input);
      const all = posts().filter((post) => String(post.id) !== missingAnchor);
      if (url.pathname === '/t/201/posts.json') {
        if (failPosts) throw new Error('历史读取失败');
        const ids = url.searchParams.getAll('post_ids[]');
        const found = all.filter((post) => ids.includes(String(post.id)));
        return jsonResponse({ post_stream: { posts: incompletePosts ? found.slice(1) : found } });
      }
      if (url.pathname !== '/t/201.json') throw new Error(`Unexpected request ${url.pathname}`);
      return jsonResponse({
        id: 201,
        title: '长私信',
        slug: 'private-topic',
        archetype: 'private_message',
        posts_count: size,
        created_at: '2026-10-01T00:00:00Z',
        post_stream: { stream: all.map((post) => streamId(post.id)), posts: all.slice(0, 20) }
      });
    });
    const item = privateMessageItem({ id: 'pm:201', actor: { id: 'bob', name: 'Bob' }, title: '长私信' });
    const access = user7Access(fetcher, { username: 'alice' });
    return {
      fetcher,
      load: () => adapter.loadDetail(item, access),
      earlier: (cursor: string) => adapter.loadEarlierMessages(item, cursor, access),
      setSize(value: number) {
        size = value;
      },
      failPosts(value: boolean) {
        failPosts = value;
      },
      removeAnchor(value: string) {
        missingAnchor = value;
      },
      incompletePosts() {
        incompletePosts = true;
      }
    };
  }

  it('opens a thousand-message conversation with only the latest thirty messages and a bounded request count', async () => {
    const owner = conversationHistory(1001);
    const detail = await owner.load();
    expect(detail.messages?.map((message) => message.id)).toEqual(
      Array.from({ length: 30 }, (_, index) => String(1971 + index))
    );
    expect(detail.messageHistory).toEqual({ olderCursor: '1971' });
    expect(owner.fetcher).toHaveBeenCalledTimes(2);
    expect(detail.messages?.[0]?.mine).toBe(true);
    expect(detail.messages?.at(-1)?.mine).toBe(false);
  });

  it.each(['1001', '01000', 0, 2.5, Number.MAX_SAFE_INTEGER + 1])(
    'rejects duplicate or noncanonical history ID %s outside the requested window',
    async (first) => {
      const owner = conversationHistory(65, (id) => (id === 1000 ? first : id));
      await expect(owner.load()).rejects.toThrow('私信历史列表不完整');
      expect(owner.fetcher).toHaveBeenCalledTimes(1);
    }
  );

  it('loads one earlier batch from its stable post anchor even when newer messages arrive', async () => {
    const owner = conversationHistory(65);
    const detail = await owner.load();
    expect(detail.messageHistory?.olderCursor).toBe('1035');
    owner.setSize(85);
    owner.fetcher.mockClear();
    const earlier = await owner.earlier('1035');
    expect(earlier.messages.map((message) => message.id)).toEqual(
      Array.from({ length: 30 }, (_, index) => String(1005 + index))
    );
    expect(earlier.olderCursor).toBe('1005');
    expect(owner.fetcher).toHaveBeenCalledTimes(2);
    owner.fetcher.mockClear();
    const first = await owner.earlier('1005');
    expect(first.messages.map((message) => message.id)).toEqual(['1000', '1001', '1002', '1003', '1004']);
    expect(first.olderCursor).toBeNull();
    expect(owner.fetcher).toHaveBeenCalledTimes(1);
    expect(detail.messages?.[0]?.id).toBe('1035');
  });

  it('keeps an earlier-message cursor retryable after transport failure without mutating the shown window', async () => {
    const owner = conversationHistory(65);
    const detail = await owner.load();
    owner.failPosts(true);
    await expect(owner.earlier('1035')).rejects.toThrow('历史读取失败');
    expect(detail.messages).toHaveLength(30);
    expect(detail.messageHistory?.olderCursor).toBe('1035');
    owner.failPosts(false);
    await expect(owner.earlier('1035')).resolves.toMatchObject({
      olderCursor: '1005'
    });
  });

  it.each(['empty', 'removed'] as const)(
    'fails explicitly for an %s history stream instead of declaring history complete',
    async (kind) => {
      const owner = conversationHistory(kind === 'empty' ? 0 : 65);
      if (kind === 'removed') owner.removeAnchor('1035');
      await expect(owner.earlier('1035')).rejects.toThrow(/历史|游标/);
      expect(owner.fetcher).toHaveBeenCalledTimes(1);
    }
  );

  it('rejects an incomplete history response without advancing its stable cursor', async () => {
    const owner = conversationHistory(65);
    owner.incompletePosts();
    await expect(owner.earlier('1035')).rejects.toThrow('私信历史内容不完整');
    expect(owner.fetcher).toHaveBeenCalledTimes(2);
  });

  it.each(['', '0', '-1', '4wrong', '9007199254740992'])(
    'rejects invalid history cursor %s before transport',
    async (cursor) => {
      const owner = conversationHistory(65);
      await expect(owner.earlier(cursor)).rejects.toThrow('游标');
      expect(owner.fetcher).not.toHaveBeenCalled();
    }
  );
  it('uses only authoritative actor usernames for profile targets while retaining display labels', async () => {
    const page = await listWithNotifications(
      [
        { id: 1, data: { display_username: '显示名' } },
        { id: 2, acting_user_name: '显示名', data: { username: 'actual_username' } },
        { id: 3, acting_user_name: '只有昵称', data: {} }
      ],
      { total: 3 }
    );
    expect(page.items.map((item) => item.actor)).toEqual([
      { name: '显示名' },
      { name: '显示名', id: 'actual_username' },
      { name: '只有昵称' }
    ]);
  });
  it('reports optional category-discovery degradation while keeping its existing fallback categories', async () => {
    const categories = await adapter.getCategories(
      user7Access(async () => {
        throw new Error('network unavailable');
      })
    );
    expect(categories.some((category) => category.id === 'chat')).toBe(true);
    expect(sourceDiagnosticSummary(categories)).toMatchObject({ partialErrorCount: 1, hasDegradation: true });
  });
  it('does not classify malformed rows as a normal unread filter', async () => {
    const page = await listWithNotifications([null], { total: 1, unreadOnly: true });
    expect(page.items).toEqual([]);
    expect(sourceDiagnosticSummary(page)).toMatchObject({
      candidateCount: 1,
      droppedCount: 1,
      filteredCount: 0,
      isParseEmpty: true,
      isExpectedEmpty: false
    });
  });
  it('exposes the current Discourse menu categories and advertised Chat support', async () => {
    const fetcher = vi.fn(async (_input: string) =>
      jsonResponse({
        notification_types: { mentioned: 1, replied: 2, liked: 5, private_message: 6, chat_message: 30 }
      })
    );

    const categories = await adapter.getCategories(user7Access(fetcher, { username: 'alice' }));
    expect(fetcher.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(['/site.json']);
    expect(sourceDiagnosticSummary(categories)).toMatchObject({ partialErrorCount: 0, hasDegradation: false });
    expect(categories).toEqual([
      { id: 'all', label: '所有通知' },
      { id: 'replies', label: '回复' },
      { id: 'likes', label: '赞' },
      { id: 'messages', label: '个人信息' },
      { id: 'chat', label: '聊天通知' },
      { id: 'chat-conversations', label: '聊天室' },
      { id: 'other', label: '其他通知' }
    ]);
  });

  it('omits chat categories when the site advertises only replies', async () => {
    const categories = await adapter.getCategories(
      user7Access(async () => jsonResponse({ notification_types: { replied: 2 } }))
    );
    expect(categories.map(({ id }) => id)).toEqual(['all', 'replies', 'likes', 'messages', 'other']);
  });

  it('loads chat conversations from the directory even when there are no chat notifications', async () => {
    const fetcher = vi.fn(async (input: string) => {
      expect(new URL(input).pathname).toBe('/chat/api/me/channels');
      return jsonResponse({
        direct_message_channels: [
          {
            id: 71,
            slug: null,
            title: 'Bob',
            chatable: { group: false, users: [{ username: 'bob', avatar_template: '/avatar/{size}/1.png' }] },
            last_message: { created_at: '2026-12-03T08:20:00Z', excerpt: '今天聊过的私聊' }
          }
        ],
        public_channels: [{ id: 72, slug: 'general', unicode_title: '讨论区' }],
        tracking: {
          channel_tracking: { 71: { unread_count: 0 }, 72: { mention_count: 1, unread_count: 0 } },
          thread_tracking: {}
        }
      });
    });
    const options = user7Access(fetcher, { categoryId: 'chat-conversations' });
    const page = await adapter.listPage(options);

    expect(page).toMatchObject({
      quality: 'complete',
      cursor: null,
      hasMore: false,
      items: [
        {
          id: 'chat-channel:71',
          title: 'Bob',
          preview: '今天聊过的私聊',
          createdAt: '2026-12-03T08:20:00.000Z',
          unread: false,
          target: { type: 'chat-channel', channelType: 'direct', channelId: '71' }
        },
        {
          id: 'chat-channel:72',
          title: '讨论区',
          unread: true,
          target: { type: 'chat-channel', channelType: 'public', channelId: '72' }
        }
      ]
    });
    const unreadPage = await adapter.listPage({ ...options, unreadOnly: true });
    expect(unreadPage.quality).toBe('complete');
    expect(unreadPage.items.map((item) => item.id)).toEqual(['chat-channel:72']);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each([
    { channels: [], quality: 'complete', ids: [] },
    { channels: [{ id: 71 }, null], quality: 'partial', ids: ['chat-channel:71'] },
    { channels: [{ id: 'invalid' }], quality: 'invalid', ids: [] }
  ])('reports $quality for the corresponding chat directory rows', async ({ channels, quality, ids }) => {
    const page = await adapter.listPage(
      user7Access(async () => chatDirectoryResponse(channels), { categoryId: 'chat-conversations' })
    );
    expect(page.quality).toBe(quality);
    expect(page.items.map((item) => item.id)).toEqual(ids);
  });

  it('filters chat notifications at the source before paginating', async () => {
    const fetcher = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/site.json') {
        return jsonResponse({ notification_types: { replied: 2, chat_mention: 29, chat_message: 30 } });
      }
      expect(url.pathname).toBe('/notifications');
      expect(url.searchParams.get('filter_by_types')).toBe('chat_mention,chat_message');
      expect(url.searchParams.get('offset')).toBe('30');
      return jsonResponse({ notifications: [{ id: 1, notification_type: 30, read: true, data: {} }] });
    });

    const page = await adapter.listPage(user7Access(fetcher, { categoryId: 'chat', cursor: '30' }));
    expect(page.items.map((item) => item.id)).toEqual(['1']);
  });

  it('adds direct chat conversations to the first page of linux.do All Notifications', async () => {
    const beforeCreatedAt = '2026-12-07T08:09:10.123456Z';
    const beforeId = '9007199254740993';
    const fetcher = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/chat/api/me/channels') {
        return jsonResponse({
          direct_message_channels: [{ id: 71, title: 'Bob' }],
          public_channels: [{ id: 72, title: '公共频道' }]
        });
      }
      expect(url.pathname).toBe('/notifications');
      expect(url.searchParams.has('offset')).toBe(false);
      if (url.searchParams.has('before_id')) {
        expect(url.searchParams.get('before_id')).toBe(beforeId);
        expect(url.searchParams.get('before_created_at')).toBe(beforeCreatedAt);
        return jsonResponse({ notifications: [{ id: 43, notification_type: 2, read: true, data: {} }] });
      }
      const next = new URLSearchParams({ username: 'alice', before_created_at: beforeCreatedAt, before_id: beforeId });
      return jsonResponse({
        notifications: [{ id: 42, notification_type: 2, read: true, data: {} }],
        load_more_notifications: `/notifications?${next}`
      });
    });
    const access = { categoryId: 'all', identityKey: 'linuxdo:alice', userId: '7', username: 'alice', fetcher };
    const first = await adapter.listPage(access);
    expect(first).toMatchObject({ cursor: expect.any(String), hasMore: true, quality: 'complete' });
    expect(first.items.map((item) => item.id)).toEqual(['42', 'chat-channel:71']);
    const second = await adapter.listPage({ ...access, cursor: first.cursor });
    expect(second.items.map((item) => item.id)).toEqual(['43']);
    expect(second).toMatchObject({ cursor: null, hasMore: false, quality: 'complete' });
    expect(fetcher.mock.calls.filter(([url]) => new URL(url).pathname === '/chat/api/me/channels')).toHaveLength(1);
  });

  it('keeps All Notifications available when the chat directory cannot be read', async () => {
    const fetcher = async (input: string) =>
      new URL(input).pathname === '/chat/api/me/channels'
        ? jsonResponse({ errors: ['unavailable'] }, { status: 503 })
        : jsonResponse({ notifications: [{ id: 42, notification_type: 2, read: true, data: {} }] });

    const page = await adapter.listPage(user7Access(fetcher, { categoryId: 'all' }));
    expect(page.items.map((item) => item.id)).toEqual(['42']);
    expect(page).toMatchObject({ quality: 'complete', historyNotice: expect.stringContaining('私聊') });
  });

  it.each([
    'https://other.example/notifications?before_created_at=2026-12-07T08%3A09%3A10Z&before_id=5',
    '/notifications?before_id=5',
    '/notifications?before_created_at=2026-12-07T08%3A09%3A10Z&before_id=5'
  ])('marks unusable continuation %s as incomplete', async (link) => {
    const cursor = 'before_created_at=2026-12-07T08%3A09%3A10Z&before_id=5';
    const page = await adapter.listPage(
      aliceAccess(
        async () =>
          jsonResponse(
            { notifications: [{ id: 4 }], load_more_notifications: link },
            { headers: { Date: 'Fri, 04 Dec 2026 08:02:00 GMT' } }
          ),
        { cursor }
      )
    );

    expect(page).toMatchObject({ items: [{ id: '4' }], cursor: null, hasMore: false, quality: 'partial' });
    expect(page).not.toHaveProperty('responseDateMs');
  });

  it('loads native chat messages and follows the oldest message id for history', async () => {
    const fetcher = vi.fn(async (input: string, init?: RequestInit) => {
      const url = new URL(input);
      expect(url.pathname).toBe('/chat/api/channels/71/messages');
      expect(init?.method ?? 'GET').toBe('GET');
      expect(url.searchParams.get('page_size')).toBe('30');
      if (url.searchParams.has('target_message_id')) {
        expect(url.searchParams.get('target_message_id')).toBe('12');
        expect(url.searchParams.get('direction')).toBe('past');
        return chatMessages([{ id: 9, chat_channel_id: 71, message: '更早的聊天' }]);
      }
      return chatMessages(
        [
          {
            id: 12,
            chat_channel_id: 71,
            user: { id: 9, username: 'bob', name: 'Bob' },
            cooked: '<p>来自 Bob 的<strong>消息</strong></p>',
            created_at: '2026-12-04T08:00:00Z'
          },
          { id: 15, chat_channel_id: 71, user: { id: 7, username: 'alice' }, message: '自己的消息' },
          { id: 16, chat_channel_id: 71, deleted_at: '2026-12-04T08:06:00Z', message: '原站已删除的正文' },
          {
            id: 17,
            chat_channel_id: 71,
            uploads: [
              {
                url: '/uploads/default/chat-photo.png',
                original_filename: '会话图片.png',
                extension: 'png',
                width: 480,
                height: 320
              }
            ]
          }
        ],
        true
      );
    });
    const access = aliceAccess(fetcher, { username: 'alice' });
    const detail = await adapter.loadDetail(chatConversation, access);
    expect(detail).toMatchObject({
      title: 'Bob',
      reply: { format: 'plain-text' },
      messageHistory: { olderCursor: '12' },
      messages: [
        {
          id: '12',
          author: 'Bob',
          contentHtml: expect.stringContaining('<strong>消息</strong>'),
          mine: false,
          createdAt: '2026-12-04T08:00:00.000Z'
        },
        { id: '15', author: 'alice', contentText: '自己的消息', mine: true },
        { id: '16', contentText: '消息已删除' },
        { id: '17', contentHtml: expect.stringContaining('https://linux.do/uploads/default/chat-photo.png') }
      ]
    });
    const earlier = await adapter.loadEarlierMessages(chatConversation, '12', access);
    expect(earlier).toMatchObject({ messages: [{ id: '9', contentText: '更早的聊天' }], olderCursor: null });
  });

  it.each([
    [{ id: '9007199254740992' }, '聊天消息标识不正确'],
    [{ chat_channel_id: true }, '其他会话的消息']
  ])('rejects malformed chat detail message fields %o', async (fields, error) => {
    const fetcher = vi.fn(async () =>
      chatMessages([{ id: 12, chat_channel_id: 71, user: { username: 'bob' }, ...fields }])
    );

    await expect(adapter.loadDetail(chatConversation, aliceAccess(fetcher))).rejects.toThrow(error);
  });

  it.each(['alice', '12345'])('uses the LinuxDo username %s to classify and filter chat senders', async (username) => {
    const messages = [
      { id: 12, user: { id: 12345, username: 'other' }, message: 'Incoming' },
      { id: 13, user: { id: 7, username: username.toUpperCase() }, message: 'Mine' },
      { id: 14, user: { username: 'bob' }, message: 'Username only' }
    ];
    const fetcher = chatFetcher(messages, 3);
    const access = { identityKey: `linuxdo:${username}`, userId: username, username, fetcher };
    const detail = await adapter.loadDetail(chatConversation, access);
    expect(detail.messages?.map(({ id, mine }) => [id, mine])).toEqual([
      ['12', false],
      ['13', true],
      ['14', false]
    ]);
    const history = await readChannelHistory(access);
    expect(history.messages).toMatchObject([
      { id: 12, status: 'unread' },
      { id: 13, status: 'self' },
      { id: 14, status: 'unread' }
    ]);
  });

  function pagedChatAccess(
    pages: Record<string, { messages: Record<string, unknown>[]; more: boolean }>,
    unread = 31,
    readThrough = 10
  ) {
    const fetcher = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/chat/api/me/channels')
        return jsonResponse({
          direct_message_channels: [{ id: 1, current_user_membership: { last_read_message_id: readThrough } }],
          public_channels: [
            { id: 2, current_user_membership: { muted: true } },
            { id: 3, current_user_membership: { muted: false } }
          ],
          tracking: { channel_tracking: { 1: { unread_count: unread } } }
        });
      expect(url.pathname).toBe('/chat/api/channels/1/messages');
      const target = url.searchParams.get('target_message_id');
      if (target) expect(url.searchParams.get('direction')).toBe('past');
      const { messages, more } = pages[target ?? 'latest'];
      return chatMessages(messages, more);
    });
    return aliceAccess(fetcher);
  }

  const pagedMessage = (id: number, username = 'bob', created_at = '2026-12-04T08:00:00Z') => ({
    id,
    created_at,
    user: { username }
  });

  it('retains mention-only, watched-thread-only and overview-only channels in chat delivery', async () => {
    const newestReply = '2026-12-04T08:00:12Z';
    const fetcher = vi.fn(async (input: string) => {
      expect(new URL(input).pathname).toBe('/chat/api/me/channels');
      return jsonResponse({
        direct_message_channels: [],
        public_channels: Array.from({ length: 5 }, (_, index) => ({
          id: index + 1,
          current_user_membership: { last_read_message_id: null }
        })),
        tracking: {
          channel_tracking: {
            1: { unread_count: 0, mention_count: 1 },
            2: { unread_count: 0, watched_threads_unread_count: 1 },
            3: { unread_count: 0 },
            4: { unread_count: 0 },
            5: { unread_count: 0 }
          }
        },
        unread_thread_overview: {
          3: { 7: '2026-12-04T08:00:11Z' },
          4: [{ thread_id: 8, last_reply_created_at: newestReply }],
          5: []
        }
      });
    });
    const access = aliceAccess(fetcher);

    const directory = await reader.readDirectory(access);
    expect(directory.channels.filter(({ isRead }) => isRead).map(({ channelId }) => channelId)).toEqual(['5']);
    expect(directory.channels.filter(({ threadActivity }) => threadActivity).map(({ channelId }) => channelId)).toEqual(
      ['1', '2', '3', '4']
    );
    expect(directory.unreadThreads).toEqual([
      { channelId: '3', threadId: '7', lastReplyCreatedAtMs: Date.parse('2026-12-04T08:00:11Z') },
      { channelId: '4', threadId: '8', lastReplyCreatedAtMs: Date.parse(newestReply) }
    ]);
    expect(directory.responseDateMs).toBeUndefined();
    expect(fetcher).toHaveBeenCalledTimes(1);
    const page = await adapter.listPage({ ...access, categoryId: 'chat-conversations', unreadOnly: true });
    expect(page.items.map((item) => item.id)).toEqual([
      'chat-channel:1',
      'chat-channel:2',
      'chat-channel:3',
      'chat-channel:4'
    ]);
  });

  it.each([
    { unread_thread_overview: [] },
    { unread_thread_overview: { 1: true } },
    { unread_thread_overview: { '01': { 7: null } } },
    { unread_thread_overview: { 1: { 9007199254740992: null } } },
    { unread_thread_overview: { 1: [{ thread_id: '07' }] } }
  ])('rejects malformed thread overview $unread_thread_overview for delivery', async ({ unread_thread_overview }) => {
    await expect(
      reader.readDirectory(
        aliceAccess(async () =>
          chatDirectoryResponse([{ id: 1, current_user_membership: {} }], {
            tracking: { channel_tracking: { 1: { unread_count: 0 } } },
            unread_thread_overview
          })
        )
      )
    ).rejects.toMatchObject({ reason: 'invalid_response' });
  });

  it('marks malformed thread tracking partial only on reads that depend on unread counts', async () => {
    const access = aliceAccess(async (input: string) =>
      new URL(input).pathname === '/session/current.json'
        ? jsonResponse({ current_user: { username: 'alice', grouped_unread_notifications: {} } })
        : chatDirectoryResponse([{ id: 1, current_user_membership: {} }], {
            tracking: { channel_tracking: { 1: { unread_count: 0 } } },
            unread_thread_overview: { 1: { '07': null } }
          })
    );
    await expect(adapter.listPage({ ...access, categoryId: 'chat-conversations' })).resolves.toMatchObject({
      quality: 'complete',
      items: [{ id: 'chat-channel:1' }]
    });
    await expect(
      adapter.listPage({ ...access, categoryId: 'chat-conversations', unreadOnly: true })
    ).resolves.toMatchObject({ quality: 'partial' });
    await expect(adapter.readUnreadSnapshot(access)).rejects.toMatchObject({ reason: 'invalid_response' });
  });

  it('paginates chat delivery until it has 31 other-user unreads, even when a page already crosses the read watermark', async () => {
    const newest = Array.from({ length: 30 }, (_, index) => pagedMessage(41 + index, index === 29 ? 'alice' : 'bob'));
    const access = pagedChatAccess({
      latest: {
        messages: [...newest.slice(0, -2), { ...newest[28], deleted_at: '2026-12-04' }, newest[29]],
        more: true
      },
      41: {
        messages: [pagedMessage(21), pagedMessage(22), pagedMessage(23, 'alice'), pagedMessage(10), newest[0]],
        more: true
      },
      21: { messages: [pagedMessage(5), pagedMessage(19), pagedMessage(21)], more: false }
    });

    const history = await readChannelHistory(access);
    expect(history.coverage).toBe('complete');
    expect(history.messages.filter(({ status }) => status === 'unread').map(({ id }) => id)).toEqual([
      19,
      21,
      22,
      ...Array.from({ length: 28 }, (_, index) => 41 + index)
    ]);
    expect(access.fetcher).toHaveBeenCalledTimes(4);
  });

  it('stops after three chat pages and keeps the server order, including own, read and deleted anchors', async () => {
    const deleted = { ...pagedMessage(30), deleted_at: '2026-12-04' };
    const access = pagedChatAccess({
      latest: { messages: [deleted, pagedMessage(41)], more: true },
      30: { messages: [pagedMessage(20, 'alice'), pagedMessage(21), deleted], more: true },
      20: { messages: [pagedMessage(10), pagedMessage(90), pagedMessage(20, 'alice')], more: true }
    });

    const history = await readChannelHistory(access);
    expect(access.fetcher).toHaveBeenCalledTimes(4);
    expect(history.coverage).toBe('bounded');
    expect(history.messages).toMatchObject([
      { id: 10, status: 'read' },
      { id: 90, status: 'unread' },
      { id: 20, status: 'self' },
      { id: 21, status: 'unread' },
      { id: 30, status: 'deleted' },
      { id: 41, status: 'unread' }
    ]);
  });

  function threadDeliveryAccess(
    unreadThreadOverview: unknown,
    readThreadPage: (url: URL) => Response,
    directoryDate?: string
  ) {
    const fetcher = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname !== '/chat/api/me/channels') return readThreadPage(url);
      return Response.json(
        {
          direct_message_channels: [
            { id: 1, current_user_membership: { muted: false } },
            { id: 2, current_user_membership: { muted: true } }
          ],
          public_channels: [],
          tracking: { channel_tracking: { 1: { unread_count: 0 }, 2: { unread_count: 0 } } },
          unread_thread_overview: unreadThreadOverview
        },
        directoryDate ? { headers: { Date: directoryDate } } : {}
      );
    });
    return { identityKey: 'linuxdo:alice', userId: 'alice', fetcher };
  }

  it('scans the thread tail forward using server order and retains the observed IDs and time', async () => {
    const seenQueries: Record<string, string>[] = [];
    const access = threadDeliveryAccess(
      { 1: { 7: '2026-12-04T10:00:00.900Z' } },
      (url) => {
        expect(url.pathname).toBe('/chat/api/channels/1/threads/7/messages');
        seenQueries.push(Object.fromEntries(url.searchParams));
        const target = url.searchParams.get('target_message_id');
        return Response.json(
          {
            messages: (target
              ? [{ id: 103, created_at: '2026-12-04T10:00:02.000Z' }]
              : [
                  { id: 101, created_at: '2026-12-04T10:00:00.900Z' },
                  { id: 105, created_at: '2026-12-04T10:00:00.950Z' },
                  { id: 102, created_at: '2026-12-04T10:00:01.100Z' }
                ]
            ).map((message) => ({ ...message, chat_channel_id: 1, thread_id: 7 })),
            meta: { can_load_more_future: !target }
          },
          target ? { headers: { Date: 'Fri, 04 Dec 2026 10:00:03 GMT' } } : {}
        );
      },
      'Fri, 04 Dec 2026 10:00:00 GMT'
    );

    const directory = await reader.readDirectory(access);
    const observed: ChatThreadTail[] = [];
    await reader.readThreadTail(directory.unreadThreads[0]!, access, (result) => observed.push(result));
    expect(seenQueries).toEqual([
      { fetch_from_last_message: 'true', direction: 'future', page_size: '30' },
      { target_message_id: '102', direction: 'future', page_size: '30' }
    ]);
    expect(observed.at(-1)).toEqual({
      progress: { kind: 'complete' },
      anchor: { orderedIds: [101, 105, 102, 103], latestCreatedAtMs: Date.parse('2026-12-04T10:00:02Z') }
    });
    expect(directory.responseDateMs).toBe(Date.parse('2026-12-04T10:00:00Z'));
  });

  it('records overflow after sixty thread tails or three pages and retries only pending unmuted threads', async () => {
    const overview = Object.fromEntries(Array.from({ length: 61 }, (_, index) => [index + 1, null]));
    const access = threadDeliveryAccess({ 1: overview, 2: { 1: null } }, (url) => {
      expect(url.pathname).toMatch(/^\/chat\/api\/channels\/1\/threads\/\d+\/messages$/);
      const threadId = Number(url.pathname.split('/')[6]);
      const target = Number(url.searchParams.get('target_message_id'));
      return jsonResponse({
        messages: [{ id: target ? target + 1 : threadId, chat_channel_id: 1, thread_id: threadId }],
        meta: { can_load_more_future: threadId === 1 }
      });
    });

    const directory = await reader.readDirectory(access);
    const requests = planChatReads(undefined, directory);
    expect(requests.threads.map(({ threadId }) => threadId)).toEqual(
      Array.from({ length: 60 }, (_, index) => String(index + 1))
    );
    const observed: ChatThreadTail[] = [];
    await reader.readThreadTail(requests.threads[0]!, access, (tail) => observed.push(tail));
    expect(access.fetcher).toHaveBeenCalledTimes(4);
    expect(observed.at(-1)).toMatchObject({ progress: { kind: 'continue', cursor: 3 } });

    const advanced = planChatReads(
      {
        version: 4,
        window: { kind: 'complete' },
        channels: {},
        pending: [],
        threads: { '1:61': { phase: 'pending' }, '1:62': { phase: 'pending' }, '2:1': { phase: 'pending' } }
      },
      directory
    );
    expect(advanced.threads).toMatchObject([{ channelId: '1', threadId: '61' }]);
    await reader.readThreadTail(advanced.threads[0]!, access, (tail) => observed.push(tail));
    expect(observed.at(-1)).toMatchObject({ progress: { kind: 'complete' }, anchor: { orderedIds: [61] } });
  });

  it.each([
    { meta: { can_load_more_future: false } },
    { messages: [], meta: {} },
    { messages: [{ id: 7, thread_id: 8 }], meta: { can_load_more_future: false } },
    { messages: [{ id: '9007199254740992' }], meta: { can_load_more_future: false } },
    { messages: [{ id: 1 }], meta: { can_load_more_future: true } }
  ])('rejects an invalid or stuck baseline thread tail %o', async (page) => {
    const access = threadDeliveryAccess({ 1: { 7: null } }, () => jsonResponse(page));
    await expect(reader.readThreadTail({ channelId: '1', threadId: '7' }, access, vi.fn())).rejects.toMatchObject({
      reason: 'invalid_response'
    });
  });

  it('rejects a chat delivery page that only echoes the cursor while claiming more history', async () => {
    const access = pagedChatAccess({
      latest: { messages: [pagedMessage(41)], more: true },
      41: { messages: [pagedMessage(41)], more: true }
    });

    await expect(readChannelHistory(access)).rejects.toMatchObject({ reason: 'invalid_response' });
  });

  it.each([
    [
      { id: 91, user: { username: 'Bob' } },
      { status: 'confirmed', createdAtMs: Date.parse('2026-12-04T08:00:00Z'), order: [91] }
    ],
    [{ id: 91, user: { username: ' ALICE ' } }, { status: 'skip' }],
    [{ id: 91, deleted_at: '2026-12-04' }, { status: 'skip' }],
    [{ id: 92, user: { username: 'bob' } }, '聊天讨论串消息标识不正确'],
    [{ id: 91, chat_channel_id: true }, '聊天讨论串消息标识不正确'],
    [{ id: 91, thread_id: 8 }, '聊天讨论串消息标识不正确'],
    [{ id: 91 }, '聊天消息缺少发送者']
  ])('validates a thread confirmation response %o', async (message, expected) => {
    const fetcher = vi.fn(async (input: string, init?: RequestInit) => {
      const url = new URL(input);
      expect(init?.method ?? 'GET').toBe('GET');
      expect(url.pathname).toBe('/chat/api/channels/1/threads/7/messages');
      expect([...url.searchParams]).toEqual([['target_message_id', '91']]);
      return jsonResponse({
        messages: [{ chat_channel_id: 1, thread_id: 7, created_at: '2026-12-04T08:00:00Z', ...message }]
      });
    });
    const confirmation = reader.confirmThread(
      { kind: 'thread', channelId: '1', threadId: '7', messageId: 91 },
      aliceAccess(fetcher)
    );

    if (typeof expected === 'string') await expect(confirmation).rejects.toMatchObject({ reason: 'invalid_response' });
    else await expect(confirmation).resolves.toEqual(expected);
  });

  it.each([
    ['boolean channel ID', { id: true }],
    ['padded channel ID', { id: '01' }],
    ['boolean watermark', { current_user_membership: { last_read_message_id: true } }],
    ['padded watermark', { current_user_membership: { last_read_message_id: '01' } }],
    ['boolean head ID', { last_message: { id: true } }],
    ['padded head ID', { last_message: { id: '01' } }],
    ['zero head ID', { last_message: { id: 0 } }],
    ['alphabetic head ID', { last_message: { id: 'abc' } }],
    ['non-object last message', { last_message: 'bad' }]
  ])('rejects %s before reading chat delivery messages', async (_name, channel) => {
    const access = chatDeliveryAccess(channel, [{ id: 2, user: { username: 'bob' } }]);

    await expect(reader.readDirectory(access)).rejects.toMatchObject({ reason: 'invalid_response' });
    expect(access.fetcher).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['boolean message ID', { id: true }],
    ['padded message ID', { id: '01' }],
    ['noncanonical message channel ID', { chat_channel_id: true }],
    ['mismatched message channel ID', { chat_channel_id: '2' }]
  ])('rejects %s during chat delivery', async (_name, message) => {
    const access = chatDeliveryAccess({}, [{ id: 10, user: { username: 'bob' }, ...message }]);

    await expect(readChannelHistory(access)).rejects.toMatchObject({ reason: 'invalid_response' });
  });

  it.each([
    { head: null, watermark: 9, messageId: 10, unread: [10] },
    { head: { id: null }, watermark: '9', messageId: '10', unread: [10] },
    { head: undefined, watermark: null, messageId: 10, unread: [9, 10] },
    { head: { id: 10 }, watermark: 0, messageId: 10, unread: [9, 10] },
    { head: { id: '10' }, watermark: '0', messageId: '10', unread: [9, 10] }
  ])('compares chat delivery IDs numerically with head $head and watermark $watermark', async (scenario) => {
    const access = chatDeliveryAccess(
      { id: '1', last_message: scenario.head, current_user_membership: { last_read_message_id: scenario.watermark } },
      [
        { id: '9', chat_channel_id: 1, user: { username: 'bob' } },
        { id: scenario.messageId, chat_channel_id: '1', user: { username: 'bob' } }
      ]
    );

    const history = await readChannelHistory(access);
    expect(history.messages.filter(({ status }) => status === 'unread').map(({ id }) => id)).toEqual(scenario.unread);
  });

  it.each([
    { sender: { id: 7 }, current: 'alice', author: '发送者未知' },
    { sender: { id: 7, name: 'Alice' }, current: 'alice', author: 'Alice' },
    { sender: { id: 7, username: 'bob' }, current: ' ', author: 'bob' }
  ])(
    'leaves chat attribution unknown without both usernames ($sender, $current)',
    async ({ sender, current, author }) => {
      const fetcher = chatFetcher([{ id: 12, user: sender, message: 'Message' }], 1);
      const access = { identityKey: 'linuxdo:alice', userId: current, fetcher };
      const detail = await adapter.loadDetail(chatConversation, access);
      expect(detail.messages?.[0]).not.toHaveProperty('mine');
      expect(detail.messages?.[0]?.author).toBe(author);
      await expect(readChannelHistory(access)).rejects.toMatchObject({ reason: 'invalid_response' });
    }
  );

  it.each([
    { response: { success: 'OK', message_id: 18 }, expected: 'confirmed' },
    { response: { success: 'OK' }, expected: 'unconfirmed' },
    { response: { message_id: 18 }, expected: 'unconfirmed' },
    { response: { success: true, message_id: 18, errors: ['upstream timeout'] }, expected: 'unconfirmed' },
    { response: { success: false, message_id: 18 }, expected: 'unconfirmed' },
    { response: { success: true, message_id: '1e2' }, expected: 'unconfirmed' },
    { response: { success: false, errors: ['禁止发送'] }, expected: 'rejected' }
  ])(
    'sends a single native chat reply and treats the receipt $response as $expected (NOTIFY-02)',
    async ({ response, expected }) => {
      const fetcher = vi.fn(async (input: string, init?: RequestInit) => {
        const path = new URL(input).pathname;
        if (path === '/session/csrf') return jsonResponse({ csrf: 'csrf-token' });
        expect(path).toBe('/chat/71');
        expect(init?.method).toBe('POST');
        expect(new Headers(init?.headers).get('content-type')).toBe('application/x-www-form-urlencoded');
        expect(formFields(init?.body)).toEqual({ message: '收到，谢谢！' });
        return jsonResponse(response);
      });
      const result = adapter.replyToConversation(chatConversation, '收到，谢谢！', user7Access(fetcher));
      if (expected === 'rejected') {
        await expect(result).rejects.toMatchObject({ message: '禁止发送', serverRejected: true });
      } else {
        await expect(result).resolves.toMatchObject({ kind: expected });
      }
      expect(fetcher).toHaveBeenCalledTimes(2);
    }
  );

  it.each([
    [{ success: 'OK' }, true],
    [{ success: 'OK', failed: 'FAILED' }, false]
  ] as const)(
    'marks a chat read up to the last message only with a consistent receipt: %j',
    async (receipt, confirmed) => {
      const fetcher = vi.fn(async (input: string, init?: RequestInit) => {
        const path = new URL(input).pathname;
        if (path === '/session/csrf') return jsonResponse({ csrf: 'csrf-token' });
        expect(path).toBe('/chat/api/channels/71/read');
        expect(init?.method).toBe('PUT');
        expect(JSON.parse(String(init?.body))).toEqual({ message_id: '18' });
        return jsonResponse(receipt);
      });
      const detail = {
        notification: chatConversation,
        title: 'Bob',
        messages: [{ id: '18', author: 'Bob', createdAt: null }]
      };
      await expect(adapter.markRead(chatConversation, detail, user7Access(fetcher))).resolves.toMatchObject({
        confirmed
      });
    }
  );

  it.each(['anchored', 'empty', 'deleted anchor'] as const)(
    'opens a single chat notification with %s history and marks the notification ID read',
    async (history) => {
      const requests: string[] = [];
      const fetcher = vi.fn(async (input: string, init?: RequestInit) => {
        const url = new URL(input);
        if (url.pathname === '/notifications')
          return jsonResponse({
            notifications: [
              { id: 551, notification_type: 30, read: false, data: { chat_channel_id: 71, chat_message_id: 102 } },
              { id: 552, notification_type: 30, read: false, data: { chat_channel_id: true, chat_message_id: '1/2' } }
            ]
          });
        if (url.pathname === '/session/csrf') return jsonResponse({ csrf: 'fixture' });
        if (url.pathname === '/notifications/mark-read') {
          expect(init?.method).toBe('PUT');
          expect(init?.body).toBe('id=551');
          requests.push('mark-read');
          return jsonResponse({ success: 'OK' });
        }
        expect(url.pathname).toBe('/chat/api/channels/71/messages');
        const anchor = url.searchParams.get('target_message_id');
        const direction = url.searchParams.get('direction');
        requests.push(direction || anchor || 'latest');
        if (history === 'deleted anchor' && anchor) return Response.json({ errors: ['Not found'] }, { status: 404 });
        if (history !== 'anchored') return chatMessages([]);
        if (direction === 'future') {
          expect(anchor).toBe('103');
          return jsonResponse({
            messages: [{ id: 104, message: 'Later' }],
            meta: { can_load_more_past: null, can_load_more_future: false }
          });
        }
        expect(anchor).toBe('102');
        return jsonResponse({
          messages: [{ id: 101 }, { id: 102, message: 'Target' }, { id: 103 }],
          meta: { can_load_more_past: true, can_load_more_future: true }
        });
      });
      const access = aliceAccess(fetcher, { username: 'alice' });
      const page = await adapter.listPage(access);
      const [item, invalid] = page.items;
      expect(item?.target).toEqual({ type: 'chat-channel', channelId: '71' });
      expect(item).toMatchObject({ remoteReadId: '551', chatMessageId: '102' });
      expect(invalid?.target).toEqual({ type: 'information' });
      expect(invalid?.chatMessageId).toBeUndefined();
      const detail = await adapter.loadDetail(item!, access);
      if (history === 'anchored') {
        expect(detail).toMatchObject({
          messageAnchorId: '102',
          messageHistory: { olderCursor: '101', newerCursor: '103' }
        });
        await expect(adapter.loadLaterMessages(item!, '103', access)).resolves.toMatchObject({
          messages: [{ id: '104', contentText: 'Later' }],
          newerCursor: null
        });
      } else {
        expect(detail.messages).toEqual([]);
        expect(detail.messageAnchorId).toBeUndefined();
      }
      await expect(adapter.markRead(item!, detail, access)).resolves.toEqual({ confirmed: true });
      expect(requests).toEqual([
        '102',
        ...(history === 'anchored' ? ['future'] : history === 'deleted anchor' ? ['latest'] : []),
        'mark-read'
      ]);
    }
  );

  it.each([29, 30, 31, 33])('keeps a null chat thread ID on the regular target for type %i', async (type) => {
    const page = await listWithNotifications(
      [
        {
          id: 551,
          notification_type: type,
          ...(type === 33 ? { topic_id: 201, post_number: 4 } : {}),
          data: { chat_channel_id: 71, chat_message_id: 102, chat_thread_id: null }
        }
      ],
      { useAlice: true }
    );

    expect(page.items).toMatchObject([
      {
        target:
          type === 33
            ? { type: 'topic-post', topicId: '201', postNumber: 4 }
            : { type: 'chat-channel', channelId: '71' }
      }
    ]);
  });

  it.each([
    { type: 29, thread: { chat_thread_id: 82 }, threadId: '82' },
    ...['', 0, -1, 'abc', [], {}, false, true].map((threadId) => ({
      type: 30,
      thread: { chat_thread_id: threadId },
      threadId: undefined
    })),
    { type: 40, thread: {}, threadId: undefined },
    { type: 40, thread: { chat_thread_id: null }, threadId: undefined }
  ])('lists chat thread type $type ($thread) read-only', async ({ type, thread, threadId }) => {
    const fetcher = vi.fn(async (input: string) => {
      expect(new URL(input).pathname).toBe('/notifications');
      return jsonResponse({
        notifications: [
          {
            id: 551,
            title: 'Topic in a thread',
            notification_type: type,
            read: false,
            data: { chat_channel_id: 71, chat_message_id: 102, excerpt: 'Thread preview', ...thread }
          }
        ]
      });
    });
    const access = aliceAccess(fetcher);
    const page = await adapter.listPage(access);
    expect(page.quality).toBe('complete');
    expect(page.items).toHaveLength(1);
    const item = page.items[0]!;
    expect(item).toMatchObject({ remoteReadId: '551', chatMessageId: '102', unread: true });
    expect(item.target).toEqual({ type: 'chat-thread', channelId: '71', ...(threadId ? { threadId } : {}) });
    const detail = await adapter.loadDetail(item, access);
    expect(detail).toEqual({ notification: item, title: item.title, contentText: 'Thread preview' });
    await expect(adapter.loadEarlierMessages(item, '102', access)).rejects.toThrow();
    await expect(adapter.loadLaterMessages(item, '102', access)).rejects.toThrow();
    await expect(adapter.replyToConversation(item, 'reply', access)).resolves.toMatchObject({
      kind: 'unconfirmed' as const
    });
    await expect(adapter.markRead(item, detail, access)).resolves.toEqual({ confirmed: false });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each([
    { direction: 'past', messages: [] },
    { direction: 'past', messages: [{ id: 102 }] },
    { direction: 'future', messages: [] },
    { direction: 'future', messages: [{ id: 102 }] }
  ] as const)(
    'ends $direction pagination at $messages with only the opposite direction remaining',
    async ({ direction, messages }) => {
      const fetcher = vi.fn(async (input: string) => {
        const url = new URL(input);
        expect(url.searchParams.get('direction')).toBe(direction);
        expect(url.searchParams.get('target_message_id')).toBe('102');
        return jsonResponse({
          messages,
          meta: { can_load_more_past: direction === 'future', can_load_more_future: direction === 'past' }
        });
      });
      const access = aliceAccess(fetcher);
      const load = direction === 'past' ? adapter.loadEarlierMessages : adapter.loadLaterMessages;
      const cursor = direction === 'past' ? 'olderCursor' : 'newerCursor';
      await expect(load(chatConversation, '102', access)).resolves.toEqual({ messages: [], [cursor]: null });
      fetcher.mockResolvedValueOnce(
        jsonResponse({ messages, meta: { can_load_more_past: true, can_load_more_future: true } })
      );
      await expect(load(chatConversation, '102', access)).rejects.toThrow('聊天记录分页未前进');
    }
  );

  it('paginates the original Discourse type grouping beyond the recent menu window', async () => {
    const fetcher = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/site.json') {
        return jsonResponse({ notification_types: { mentioned: 1, replied: 2, liked: 5 } });
      }
      if (url.searchParams.get('offset') === '2') {
        return jsonResponse({
          notifications: [{ id: 3, notification_type: 2, read: false, data: {} }],
          total_rows_notifications: 3
        });
      }
      return jsonResponse({
        notifications: [
          { id: 1, notification_type: 5, read: false, data: {} },
          { id: 2, notification_type: 5, read: false, data: {} }
        ],
        total_rows_notifications: 3
      });
    });

    const base = user7Access(fetcher, { categoryId: 'replies', limit: 2, username: 'alice' });
    const firstPage = await adapter.listPage(base);
    const secondPage = await adapter.listPage({ ...base, cursor: firstPage.cursor });

    const notificationUrls = fetcher.mock.calls
      .map(([input]) => new URL(String(input)))
      .filter((url) => url.pathname === '/notifications');
    expect(notificationUrls[0]?.searchParams.has('offset')).toBe(false);
    expect(notificationUrls[0]?.searchParams.has('filter')).toBe(false);
    expect(notificationUrls[0]?.searchParams.get('filter_by_types')).toBe('mentioned,replied');
    expect(notificationUrls[0]?.searchParams.has('recent')).toBe(false);
    expect(firstPage).toMatchObject({ quality: 'complete' as const, items: [], cursor: '2', hasMore: true });
    expect(sourceDiagnosticSummary(firstPage)).toMatchObject({
      filteredCount: 2,
      isExpectedEmpty: true,
      isParseEmpty: false
    });
    expect(secondPage.items.map((item) => item.id)).toEqual(['3']);
  });

  it('distinguishes invalid rows from unread and category filters in the same page', async () => {
    const page = await adapter.listPage(
      user7Access(
        async (input: string) =>
          new URL(input).pathname === '/site.json'
            ? jsonResponse({ notification_types: { replied: 2, liked: 5 } })
            : jsonResponse({
                notifications: [
                  { notification_type: 5, read: true },
                  { id: 1, notification_type: 2, read: true },
                  { id: 2, notification_type: 5, read: false },
                  { id: 3, notification_type: '2', read: false, topic_id: 7, post_number: 8 }
                ]
              }),
        { categoryId: 'replies', unreadOnly: true }
      )
    );
    expect(page.quality).toBe('partial');
    expect(page.items).toMatchObject([{ id: '3', target: { topicId: '7', postNumber: 8 } }]);
    expect(sourceDiagnosticSummary(page)).toMatchObject({ candidateCount: 4, validCount: 3, filteredCount: 2 });
  });

  it('derives Other from the notification types advertised by the server', async () => {
    const fetcher = vi.fn(async (input: string) =>
      new URL(input).pathname === '/site.json'
        ? jsonResponse({
            notification_types: {
              mentioned: 1,
              liked: 5,
              private_message: 6,
              bookmark_reminder: 24,
              event_invitation: 28,
              chat_message: 30,
              badge_granted: 12,
              future_notice: 99
            }
          })
        : jsonResponse({ notifications: [] })
    );

    await adapter.listPage(user7Access(fetcher, { categoryId: 'other', username: 'alice' }));

    const notificationUrl = new URL(String(fetcher.mock.calls.at(-1)?.[0]));
    expect(notificationUrl.pathname).toBe('/notifications');
    expect(notificationUrl.searchParams.has('offset')).toBe(false);
    expect(notificationUrl.searchParams.get('filter_by_types')).toBe(
      'bookmark_reminder,event_invitation,badge_granted,future_notice'
    );
  });

  it('maps the Discourse private-message menu to conversation rows', async () => {
    const fetcher = vi.fn(async (_input: string) =>
      jsonResponse({
        read_notifications: [],
        unread_notifications: [
          {
            id: 8315,
            notification_type: 6,
            read: false,
            created_at: '2026-08-03T10:01:00Z',
            topic_id: 202,
            fancy_title: '未读私信',
            acting_user_name: 'Carol',
            data: {}
          }
        ],
        topics: [
          {
            id: 201,
            slug: 'secret-topic',
            title: '私信主题',
            bumped_at: '2026-08-03T10:00:00Z',
            last_poster_username: 'bob',
            unread: 1,
            unread_posts: 2,
            participants: [{ user_id: 9 }]
          }
        ],
        users: [{ id: 9, username: 'bob', name: 'Bob', avatar_template: '/user_avatar/linux.do/bob/{size}/1.png' }]
      })
    );

    const page = await adapter.listPage(user7Access(fetcher, { categoryId: 'messages', limit: 30, username: 'alice' }));

    const url = new URL(fetcher.mock.calls[0]?.[0] || '');
    expect(url.pathname).toBe('/u/alice/user-menu-private-messages');
    expect(url.search).toBe('');
    expect(page).toMatchObject({
      hasMore: false,
      cursor: null,
      historyNotice: '此分类仅展示原站菜单提供的近期私信，不含全部历史会话。'
    });
    expect(page.items).toEqual([
      expect.objectContaining({
        id: 'private-notification:8315',
        kind: 'private-message',
        actor: expect.objectContaining({ name: 'Carol' }),
        unread: true,
        target: { type: 'private-conversation', conversationId: '202' }
      }),
      expect.objectContaining({
        id: 'private-topic:201',
        kind: 'private-message',
        actor: expect.objectContaining({ id: 'bob', name: 'Bob' }),
        unread: true,
        target: { type: 'private-conversation', conversationId: '201' }
      })
    ]);
  });

  it('uses last_poster display name and avatar on user-menu-private-messages topics when users/participants are absent (#17)', async () => {
    const page = await aliceInbox({
      read_notifications: [],
      unread_notifications: [],
      topics: [
        {
          id: 201,
          title: '私信主题',
          bumped_at: '2026-08-03T10:00:00Z',
          unread_posts: 2,
          last_poster: {
            id: 9,
            username: 'bob',
            name: 'Bob',
            avatar_template: '/user_avatar/linux.do/bob/{size}/1.png'
          }
        },
        {
          id: 202,
          title: '自己回复的私信',
          bumped_at: '2026-08-03T10:05:00Z',
          unread_posts: 0,
          last_poster: {
            id: 7,
            username: 'Alice',
            name: '本人',
            avatar_template: '/user_avatar/linux.do/alice/{size}/1.png'
          }
        }
      ]
    });

    expect(page.quality).toBe('complete');
    expect(page.items).toMatchObject([
      {
        kind: 'private-message',
        title: '私信主题',
        unread: true,
        actor: { id: 'bob', name: 'Bob', avatarUrl: 'https://linux.do/user_avatar/linux.do/bob/96/1.png' },
        target: { type: 'private-conversation', conversationId: '201' }
      },
      {
        kind: 'private-message',
        title: '自己回复的私信',
        unread: false,
        actor: { name: '本人', avatarUrl: 'https://linux.do/user_avatar/linux.do/alice/96/1.png' },
        target: { type: 'private-conversation', conversationId: '202' }
      }
    ]);
    expect(page.items[1]?.actor.id).toBeUndefined();
  });

  it.each([
    { scenario: 'one known peer', peerIds: [9], lastPoster: 'Alice', expectedId: 'bob' },
    { scenario: 'two known peers', peerIds: [9, 10], lastPoster: 'bob', expectedId: undefined },
    { scenario: 'an unresolved peer', peerIds: [9, 99], lastPoster: 'bob', expectedId: undefined }
  ])(
    'retains the private conversation and identifies its contact only when certain ($scenario)',
    async ({ peerIds, lastPoster, expectedId }) => {
      const participants = [7, ...peerIds].map((id) => ({ user_id: id }));
      const page = await aliceInbox({
        read_notifications: [],
        unread_notifications: [],
        topics: [{ id: 201, title: '私信主题', last_poster_username: lastPoster, participants }],
        users: [
          { id: 7, username: 'Alice', name: '本人' },
          { id: 9, username: 'bob', display_username: 'Bob' },
          { id: 10, username: 'carol', name: 'Carol' }
        ]
      });
      expect(page.quality).toBe('complete');
      expect(page.items).toMatchObject([
        {
          id: 'private-topic:201',
          kind: 'private-message',
          actor: { name: expectedId ? 'Bob' : '私信会话' },
          target: { type: 'private-conversation', conversationId: '201' }
        }
      ]);
      expect(page.items[0]!.actor.id).toBe(expectedId);
    }
  );

  it.each(['all', 'messages'])(
    'does not expose the current account as the private notification contact in %s',
    async (categoryId) => {
      const notifications = [
        { id: 31, notification_type: 6, topic_id: 201, acting_user_name: 'Alice', data: { username: 'Alice' } },
        { id: 32, notification_type: 6, topic_id: 202, acting_user_name: 'Bob', data: { username: 'bob' } }
      ];
      const page = await aliceInbox(
        categoryId === 'messages'
          ? { topics: [], users: [], unread_notifications: notifications, read_notifications: [] }
          : { notifications, total_rows_notifications: 2 },
        categoryId
      );
      expect(page.items.map(({ actor }) => actor.id)).toEqual([undefined, 'bob']);
      expect(page.items.map(({ target }) => target)).toEqual([
        { type: 'private-conversation', conversationId: '201' },
        { type: 'private-conversation', conversationId: '202' }
      ]);
    }
  );

  it('opens a private-message notification as the same conversation from All and Personal Info', async () => {
    const notification = {
      id: 8315,
      notification_type: 6,
      read: true,
      created_at: '2026-08-03T10:01:00Z',
      topic_id: 202,
      post_number: 2,
      fancy_title: '与 discobot 的私信',
      acting_user_name: 'discobot',
      data: {}
    };
    const fetcher = vi.fn(async (input: string) => {
      const path = new URL(input).pathname;
      if (path === '/notifications')
        return jsonResponse({ notifications: [notification], total_rows_notifications: 1 });
      if (path === '/u/alice/user-menu-private-messages') {
        return jsonResponse({ read_notifications: [notification], unread_notifications: [], topics: [], users: [] });
      }
      if (path === '/t/202.json') {
        return privateTopicResponse(privateExchange('discobot', '<p>欢迎私信</p>', '<p>谢谢</p>'), {
          id: 202,
          title: '与 discobot 的私信',
          slug: 'discobot-message',
          details: { can_create_post: true },
          bumped_at: '2026-08-03T10:01:00Z'
        });
      }
      throw new Error(`Unexpected Discourse path: ${path}`);
    });
    const access = user7Access(fetcher, { username: 'alice' });

    const allItem = (await adapter.listPage({ ...access, categoryId: 'all' })).items[0]!;
    const personalItem = (await adapter.listPage({ ...access, categoryId: 'messages' })).items[0]!;

    expect(allItem.kind).toBe('private-message');
    expect(personalItem.kind).toBe('private-message');
    expect(allItem.target).toEqual(personalItem.target);
    await expect(adapter.loadDetail(allItem, access)).resolves.toMatchObject({
      reply: { format: 'markdown' },
      messages: [
        expect.objectContaining({ author: 'discobot', contentHtml: '<p>欢迎私信</p>' }),
        expect.objectContaining({ author: 'alice', contentHtml: '<p>谢谢</p>' })
      ]
    });
  });

  it('preserves an authentication failure from the Discourse notifications endpoint', async () => {
    const fetcher = vi.fn(async () => jsonResponse({ errors: ['You need to log in'] }, { status: 401 }));

    await expect(adapter.listPage(aliceAccess(fetcher))).rejects.toMatchObject({
      message: 'You need to log in',
      status: 401
    });
  });

  it('rejects malformed Discourse notification JSON instead of returning an empty page', async () => {
    const fetcher = vi.fn(
      async () => new Response('{not-json', { status: 200, headers: { 'content-type': 'application/json' } })
    );

    await expect(adapter.listPage(aliceAccess(fetcher))).rejects.toThrow('linux.do 返回内容格式不正确');
  });

  it('rejects a structurally invalid Discourse notification payload instead of treating it as empty', async () => {
    const fetcher = vi.fn(async () => jsonResponse({ total_rows_notifications: 0 }));

    await expect(adapter.listPage(aliceAccess(fetcher))).rejects.toThrow('linux.do 消息返回内容格式不正确');
  });

  it('maps known kinds, preserves unknown kinds, and uses an opaque offset cursor', async () => {
    const fetcher = vi.fn(async (_input: string, _init?: RequestInit) =>
      jsonResponse({
        total_rows_notifications: 8,
        notifications: [
          {
            id: 31,
            notification_type: 1,
            read: false,
            created_at: '2026-08-02T10:00:00Z',
            topic_id: 201,
            post_number: 4,
            slug: 'hello',
            fancy_title: '官方标题',
            acting_user_name: 'Alice',
            acting_user_avatar_template: '/user_avatar/linux.do/alice/{size}/1_2.png',
            data: {}
          },
          {
            id: 32,
            notification_type: 6,
            read: true,
            created_at: 'invalid',
            topic_id: 202,
            post_number: 2,
            data: { display_username: 'bob', topic_title: '私信主题' }
          },
          {
            id: 33,
            notification_type: 999,
            read: false,
            data: { display_username: 'system', message: '新类型' }
          }
        ]
      })
    );

    const page = await adapter.listPage(aliceAccess(fetcher, { limit: 3 }));

    expect(page).toMatchObject({ hasMore: true, cursor: '3' });
    expect(page.items).toEqual([
      expect.objectContaining({ id: '31', kind: 'mention', unread: true, createdAt: '2026-08-02T10:00:00.000Z' }),
      expect.objectContaining({ id: '32', kind: 'private-message', unread: false, createdAt: null }),
      expect.objectContaining({ id: '33', kind: 'other', unread: true })
    ]);
    expect(page.items[0]).toMatchObject({
      title: '官方标题',
      actor: { name: 'Alice', avatarUrl: 'https://linux.do/user_avatar/linux.do/alice/96/1_2.png' },
      target: { type: 'topic-post', topicId: '201', postNumber: 4 }
    });
    expect(new URL(fetcher.mock.calls[0]?.[0] || '').searchParams.has('offset')).toBe(false);
    expect(new URL(fetcher.mock.calls[0]?.[0] || '').searchParams.get('limit')).toBe('3');
  });

  it('marks one or all rows with linux.do cookie-authenticated PUT semantics', async () => {
    const item = informationNotification({
      source: 'linuxdo',
      id: '31',
      kind: 'mention',
      actor: { name: 'alice' },
      title: '主题',
      unread: true,
      remoteReadId: '31'
    });
    const detail = { notification: item, title: item.title };
    const linuxFetcher = vi.fn(async (url: string, _init?: RequestInit) =>
      new URL(url).pathname === '/session/csrf' ? jsonResponse({ csrf: 'token' }) : jsonResponse({ success: true })
    );
    const access = aliceAccess(linuxFetcher);

    await adapter.markRead(item, detail, access);
    await adapter.markAllRead(access);

    const linuxWrites = linuxFetcher.mock.calls.filter(([, init]) => init?.method === 'PUT');
    expect(linuxWrites.map(([url, init]) => [new URL(url).pathname, init?.body])).toEqual([
      ['/notifications/mark-read', 'id=31'],
      ['/notifications/mark-read', undefined]
    ]);
  });

  it.each([
    [{}, false],
    [{ success: true }, true]
  ] as const)('uses the actual private notification receipt %j', async (receipt, confirmed) => {
    const fetcher = vi.fn(async (url: string, _init?: RequestInit) => {
      const path = new URL(url).pathname;
      if (path === '/notifications')
        return jsonResponse({
          notifications: [{ id: 8315, notification_type: 6, read: false, topic_id: 201, data: { topic_title: '私信' } }]
        });
      return jsonResponse(path === '/session/csrf' ? { csrf: 'test' } : receipt);
    });
    const access = aliceAccess(fetcher);
    const [item] = (await adapter.listPage(access)).items;
    expect(item?.target.type).toBe('private-conversation');
    await expect(adapter.markRead(item!, { notification: item!, title: item!.title }, access)).resolves.toMatchObject({
      confirmed
    });
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'PUT').map(([, init]) => init?.body)).toEqual([
      'id=8315'
    ]);
  });

  it.each([
    [{ success: true }, true],
    [{ success: 'OK' }, true],
    [{ success: false }, false],
    [{ success: false, errors: ['could not save'] }, false],
    [{ success: true, failed: 'FAILED' }, false],
    [{ success: 'OK', failed: false }, false],
    [{ success: 'OK', errors: ['could not save'] }, false],
    [{}, false]
  ] as const)('requires a successful server receipt for single and bulk mark-read: %j', async (receipt, confirmed) => {
    const access = aliceAccess(async (url: string) =>
      jsonResponse(new URL(url).pathname === '/session/csrf' ? { csrf: 'test' } : receipt)
    );
    const item = informationNotification({
      source: 'linuxdo',
      id: '31',
      kind: 'mention',
      actor: { name: 'Alice' },
      title: 'Topic',
      unread: true
    });
    await expect(adapter.markRead(item, { notification: item, title: item.title }, access)).resolves.toMatchObject({
      confirmed
    });
    await expect(adapter.markAllRead(access)).resolves.toMatchObject({ confirmed });
  });

  it('reads grouped unread counts independently of notification history', async () => {
    const fetcher = vi.fn(async (input: string) => {
      expect(new URL(input).pathname).toBe('/session/current.json');
      return jsonResponse({ current_user: { id: 7, username: 'alice', grouped_unread_notifications: { 2: 3, 6: 1 } } });
    });

    await expect(
      adapter.readUnreadSnapshot({ fetcher, identityKey: 'linuxdo:alice', userId: '7', username: 'alice' })
    ).resolves.toMatchObject({ total: 4 });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('rejects an unread count from a different logged-in account', async () => {
    await expect(
      adapter.readUnreadSnapshot(
        aliceAccess(async () =>
          jsonResponse({ current_user: { username: 'bob', grouped_unread_notifications: { 2: 3 } } })
        )
      )
    ).rejects.toMatchObject({ reason: 'account-recheck-required' });
  });

  it('only shares a validated chat directory with an eligible delivery round', async () => {
    let marker: number | string = 10;
    const fetcher = vi.fn(async (input: string) =>
      new URL(input).pathname === '/session/current.json'
        ? jsonResponse({ current_user: { username: 'alice', grouped_unread_notifications: {} } })
        : chatDirectoryResponse([{ id: 71, current_user_membership: { last_read_message_id: marker } }], {
            tracking: { channel_tracking: { 71: { unread_count: 1 } } }
          })
    );
    const access = aliceAccess(fetcher);
    await expect(adapter.readUnreadSnapshot(access)).resolves.not.toHaveProperty('deliveryChatDirectory');
    const eligible = { ...access, includeDeliveryRows: true };
    await expect(adapter.readUnreadSnapshot(eligible)).resolves.toMatchObject({
      total: 1,
      deliveryChatDirectory: { channels: [{ channelId: '71', readThrough: 10, unreadCount: 1 }] }
    });
    marker = 'invalid';
    const snapshot = await adapter.readUnreadSnapshot(eligible);
    expect(snapshot.total).toBe(1);
    expect(snapshot).not.toHaveProperty('deliveryChatDirectory');
    expect(fetcher).toHaveBeenCalledTimes(6);
  });

  it('keeps the badge on for unread chats when ordinary notifications are empty', async () => {
    let hasUnread = true;
    const fetcher = vi.fn(async (input: string) => {
      if (new URL(input).pathname === '/session/current.json') {
        return jsonResponse({ current_user: { username: '7', grouped_unread_notifications: {} } });
      }
      expect(new URL(input).pathname).toBe('/chat/api/me/channels');
      return jsonResponse({
        direct_message_channels: [{ id: 71 }],
        public_channels: [{ id: 72 }, { id: 73 }],
        tracking: { channel_tracking: { 71: { unread_count: hasUnread ? 2 : 0 } } },
        unread_thread_overview: hasUnread ? { 72: { 91: '2026-12-04T05:00:00Z' } } : {}
      });
    });
    const access = user7Access(fetcher);

    await expect(adapter.readUnreadSnapshot(access)).resolves.toMatchObject({ total: 2 });
    hasUnread = false;
    await expect(adapter.readUnreadSnapshot(access)).resolves.toMatchObject({ total: 0 });
  });

  it.each([
    { channelTracking: undefined },
    { channelTracking: [] },
    { channelTracking: { 71: [] } },
    { channelTracking: { 71: { unread_count: '1' } } },
    { channelTracking: { 71: { unread_count: 1, mention_count: -1 } } },
    { channelTracking: { 71: { unread_count: Number.MAX_SAFE_INTEGER + 1 } } }
  ])(
    'does not trust $channelTracking tracking even when a thread makes the badge nonempty',
    async ({ channelTracking }) => {
      const fetcher = vi.fn(async (input: string) =>
        new URL(input).pathname === '/session/current.json'
          ? jsonResponse({ current_user: { username: 'alice', grouped_unread_notifications: {} } })
          : chatDirectoryResponse([{ id: 71 }], {
              tracking: { channel_tracking: channelTracking },
              unread_thread_overview: { 71: { 91: '2026-12-04T05:00:00Z' } }
            })
      );
      const access = aliceAccess(fetcher, { username: 'alice' });
      await expect(adapter.readUnreadSnapshot(access)).rejects.toMatchObject({ retryable: true });
      await expect(reader.readDirectory(access)).rejects.toMatchObject({ retryable: true });
      await expect(
        adapter.listPage({ ...access, categoryId: 'chat-conversations', unreadOnly: true })
      ).resolves.toMatchObject({ quality: 'partial' });
      await expect(adapter.listPage({ ...access, categoryId: 'chat-conversations' })).resolves.toMatchObject({
        quality: 'complete',
        items: [{ id: 'chat-channel:71' }]
      });
    }
  );

  it.each(['071', 'abc'])('rejects non-canonical channel tracking key %s for unread and delivery', async (key) => {
    const fetcher = vi.fn(async (input: string) => {
      const path = new URL(input).pathname;
      if (path === '/session/current.json')
        return jsonResponse({ current_user: { username: 'alice', grouped_unread_notifications: {} } });
      expect(path).toBe('/chat/api/me/channels');
      return chatDirectoryResponse([{ id: 71 }], { tracking: { channel_tracking: { [key]: { unread_count: 1 } } } });
    });
    const access = aliceAccess(fetcher);

    await expect(
      Promise.allSettled([adapter.readUnreadSnapshot(access), reader.readDirectory(access)])
    ).resolves.toMatchObject([
      { status: 'rejected', reason: { retryable: true } },
      { status: 'rejected', reason: { retryable: true } }
    ]);
    await expect(
      adapter.listPage({ ...access, categoryId: 'chat-conversations', unreadOnly: true })
    ).resolves.toMatchObject({ quality: 'partial' });
  });

  it('accepts a sparse channel tracking map for unread filtering and delivery', async () => {
    const fetcher = vi.fn(async (input: string) => {
      const path = new URL(input).pathname;
      if (path === '/chat/api/me/channels') {
        return chatDirectoryResponse([{ id: 71, current_user_membership: { last_read_message_id: 11 } }, { id: 72 }], {
          tracking: { channel_tracking: { 71: { unread_count: 1 } } }
        });
      }
      expect(path).toBe('/chat/api/channels/71/messages');
      return chatMessages([{ id: 12, user: { username: 'bob' } }]);
    });
    const access = aliceAccess(fetcher);
    await expect(readChannelHistory(access)).resolves.toMatchObject({ messages: [{ id: 12, status: 'unread' }] });
    await expect(
      adapter.listPage({ ...access, categoryId: 'chat-conversations', unreadOnly: true })
    ).resolves.toMatchObject({ quality: 'complete', items: [{ id: 'chat-channel:71' }] });
  });

  it('matches the current Discourse notification type contract', async () => {
    const page = await listWithNotifications(
      [9, 19, 27, 29, 999].map((notification_type, index) => ({
        id: index + 1,
        notification_type,
        read: false,
        data: {}
      })),
      { useAlice: true }
    );

    expect(page.items.map((item) => item.kind)).toEqual(['system', 'reaction', 'system', 'mention', 'other']);
  });

  it('keeps a topic-only notification out of exact post lookup', async () => {
    const fetcher = vi.fn(async (_input: string) =>
      jsonResponse({
        notifications: [
          {
            id: 18,
            notification_type: 18,
            read: false,
            topic_id: 201,
            slug: 'topic-reminder',
            fancy_title: '主题提醒',
            data: { description: '这是主题级通知，不对应某一条回复。' }
          }
        ]
      })
    );
    const access = aliceAccess(fetcher);

    const page = await adapter.listPage(access);
    const item = page.items[0]!;

    const requestCount = fetcher.mock.calls.length;
    await expect(adapter.loadDetail(item, access)).resolves.toMatchObject({
      title: '主题提醒',
      contentText: '这是主题级通知，不对应某一条回复。',
      topic: { source: 'linuxdo', id: '201', url: 'https://linux.do/t/topic-reminder/201' }
    });
    expect(item.target).toEqual({ type: 'topic', topicId: '201', url: 'https://linux.do/t/topic-reminder/201' });
    expect(fetcher).toHaveBeenCalledTimes(requestCount);
  });

  it.each(['typo', 'constructor'])(
    'rejects an unknown notification category before discovery: %s',
    async (categoryId) => {
      const fetcher = vi.fn(async () => jsonResponse({ notification_types: {} }));
      await expect(adapter.listPage(aliceAccess(fetcher, { categoryId }))).rejects.toThrow('linux.do 消息分类不正确');
      expect(fetcher).not.toHaveBeenCalled();
    }
  );
  describe.each([
    { post_number: true, floor: undefined },
    { post_number: [2], floor: undefined },
    { post_number: '2e0', floor: undefined },
    { post_number: '2', floor: 2 }
  ])('Discourse post_number $post_number', ({ post_number, floor }) => {
    it('only fetches a floor when the notification identifies a valid one', async () => {
      const page = await listWithNotifications([{ id: 31, notification_type: 2, topic_id: 201, post_number }]);
      const paths: string[] = [];
      const detail = await adapter.loadDetail(
        page.items[0]!,
        user7Access(async (url) => {
          paths.push(new URL(url).pathname);
          return jsonResponse({
            id: 201,
            post_stream: { stream: [100], posts: [{ id: 100, topic_id: 201, post_number: 2, cooked: '<p>body</p>' }] }
          });
        })
      );
      expect(paths).toEqual(floor ? ['/t/201/2.json'] : []);
      expect(detail.contentHtml).toBe(floor ? '<p>body</p>' : undefined);
    });

    it('keeps private message content without inventing a floor for read receipts', async () => {
      const [first, second] = privateExchange('bob', '<p>first</p>', '<p>second</p>');
      const detail = await adapter.loadDetail(
        privateMessageItem(),
        user7Access(async () => privateTopicResponse([first!, { ...second, post_number }]))
      );
      expect(detail.messages?.[1]?.contentHtml).toContain('second');
      expect(detail.messages?.[1]?.postNumber).toBe(floor);
    });
  });

  const exactNotification = {
    source: 'linuxdo' as const,
    id: '31',
    kind: 'reply' as const,
    actor: { name: 'alice' },
    title: '主题一',
    createdAt: '2026-08-02T10:00:00.000Z',
    unread: true,
    target: {
      type: 'topic-post' as const,
      topicId: '201',
      postId: '777',
      postNumber: 4,
      url: 'https://linux.do/t/hello/201/4'
    }
  };
  it.each([
    { id: 778, topic_id: 201 },
    { id: 777, topic_id: 202 },
    { id: [777], topic_id: 201 },
    { id: 777, topic_id: [201] },
    { id: 777, topic_id: undefined },
    { id: undefined, topic_id: 201 }
  ])('blocks a notification post without the requested identity: %j', async (identity) => {
    const fetcher = vi.fn(async () => jsonResponse({ ...identity, post_number: 4, cooked: '<p>other post</p>' }));
    await expect(adapter.loadDetail(exactNotification, aliceAccess(fetcher))).rejects.toThrow('帖子与站内消息不匹配');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('loads the exact Discourse post for read-only detail', async () => {
    const fetcher = vi.fn(async (_input: string, _init?: RequestInit) =>
      jsonResponse({
        id: 777,
        topic_id: 201,
        post_number: 5,
        username: 'alice',
        display_username: '山月',
        cooked:
          '<p>准确正文</p><div class="policy" data-accept="已阅读" data-revoke="取消确认">我已知晓此更新内容</div>',
        policy_accepted: false,
        policy_revoked: false,
        policy_can_accept: true,
        policy_can_revoke: false,
        created_at: '2026-08-02T10:00:00Z'
      })
    );
    const detail = await adapter.loadDetail(exactNotification, aliceAccess(fetcher));

    expect(detail).toMatchObject({
      title: '主题一',
      policy: { postId: '777', accepted: false, canAccept: true, acceptLabel: '已阅读' }
    });
    expect(detail.contentHtml).toContain('<p>准确正文</p>');
    expect(detail.topic).toMatchObject({
      source: 'linuxdo',
      id: '201',
      author: '山月',
      url: 'https://linux.do/t/hello/201/4'
    });
    expect(new URL(fetcher.mock.calls[0]?.[0] || '').pathname).toBe('/posts/777.json');
  });

  it('rejects a converted private topic before displaying its public posts or sending a reply', async () => {
    const fetcher = vi.fn(async (_input: string, _init?: RequestInit) =>
      privateTopicResponse([{ id: 100, post_number: 1, username: 'alice', cooked: '<p>正文</p>' }], {
        title: '公开主题',
        archetype: 'regular',
        details: { can_create_post: true }
      })
    );
    const item = privateMessageItem({ actor: { name: 'Alice' }, title: '旧私信', unread: true });
    const access = user7Access(fetcher, { username: 'alice' });
    await expect(adapter.loadDetail(item, access)).rejects.toThrow('已转为公开主题');
    await expect(adapter.replyToConversation(item, '草稿', access)).rejects.toThrow('已转为公开主题');
    expect(fetcher.mock.calls.every(([, init]) => (init?.method || 'GET') === 'GET')).toBe(true);
  });

  it.each([
    { before: [2], after: '2', writes: 1, expected: 2 },
    { before: 1, after: '2e0', writes: 1, expected: 1 },
    { before: true, after: [2], writes: 1, expected: undefined },
    { before: null, after: undefined, writes: 1, expected: 0 },
    { before: '2', after: undefined, writes: 0, expected: 2 }
  ])(
    'checks private read progress before and after a timing write ($before to $after)',
    async ({ before, after, writes, expected }) => {
      const item = privateMessageItem({ unread: true });
      let sent = 0;
      const access = user7Access(async (input, init) => {
        if (new URL(input).pathname === '/session/csrf') return jsonResponse({ csrf: 'fixture' });
        if (init?.method === 'POST') {
          sent++;
          return new Response(null, { status: 204 });
        }
        return privateTopicResponse(privateExchange('bob', '<p>first</p>', '<p>second</p>'), {
          last_read_post_number: sent ? after : before,
          highest_post_number: 2
        });
      });
      const detail = await adapter.loadDetail(item, access);
      const reconcileProgress = vi.fn((floor: number) => floor);
      const result = await adapter.markRead(item, detail, access, {
        topicTime: 1524,
        timings: { 2: 1524 },
        reconcileProgress
      });
      expect(sent).toBe(writes);
      expect(result.confirmed).toBe(expected === 2);
      expect(result.privateLastReadPostNumber).toBe(expected);
      expect(reconcileProgress).toHaveBeenCalledWith(detail.privateLastReadPostNumber ?? 0);
    }
  );

  it('confirms only the visible section of a private topic after submitting its real post timings', async () => {
    const item = privateMessageItem({ actor: { name: 'Alice' }, unread: true });
    let lastRead = 1;
    const fetcher = vi.fn(async (input: string, init?: RequestInit) => {
      const path = new URL(input).pathname;
      if (path === '/session/csrf') return jsonResponse({ csrf: 'fixture' });
      if (path === '/topics/timings') {
        expect(init?.method).toBe('POST');
        expect(formFields(init?.body)).toEqual({
          topic_id: '201',
          topic_time: '1524',
          'timings[2]': '1524'
        });
        lastRead = 2;
        return new Response(null, { status: 204 });
      }
      expect(path).toBe('/t/201.json');
      return privateTopicResponse(
        [801, 820, 973].map((id, index) => ({
          id,
          post_number: index + 1,
          username: 'alice',
          cooked: '<p>一条消息</p>'
        })),
        { title: '私信', details: {}, last_read_post_number: lastRead, highest_post_number: 3 }
      );
    });
    const access = user7Access(fetcher);
    const detail = await adapter.loadDetail(item, access);
    expect(detail.messages?.[1]).toMatchObject({ id: '820', postNumber: 2 });
    expect(detail.reply?.disabledReason).toBeTruthy();
    await expect(adapter.replyToConversation(item, '保留草稿', access)).rejects.toThrow('没有此主题的回复权限');
    await expect(adapter.markRead(item, detail, access, { topicTime: 1524, timings: { 2: 1524 } })).resolves.toEqual({
      confirmed: true,
      privateLastReadPostNumber: 2,
      remainingUnread: true
    });
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
    expect(new URL(fetcher.mock.calls.at(-1)![0]).pathname).toBe('/t/201.json');
  });

  it('loads a Discourse private topic as an ordered replyable conversation', async () => {
    const fetcher = vi.fn(async (_input: string, _init?: RequestInit) =>
      privateTopicResponse(privateExchange('bob', '<p>第一条</p>', '<p>第二条</p>', '同名用户'), {
        slug: 'secret-topic',
        details: { can_create_post: true },
        bumped_at: '2026-08-03T10:01:00Z'
      })
    );
    const item = privateMessageItem({
      actor: { id: '9', name: 'Bob' },
      title: '私信主题',
      createdAt: '2026-08-03T10:01:00.000Z',
      unread: true
    });
    const access = user7Access(fetcher, { username: 'alice' });

    const detail = await adapter.loadDetail(item, access);

    expect(detail.reply).toEqual({ format: 'markdown' });
    expect(detail.messages).toEqual([
      expect.objectContaining({ id: '100', author: '同名用户', mine: false, contentHtml: '<p>第一条</p>' }),
      expect.objectContaining({ id: '101', author: '同名用户', mine: true, contentHtml: '<p>第二条</p>' })
    ]);
    const detailUrl = new URL(fetcher.mock.calls[0]?.[0] || '');
    expect(detailUrl.pathname).toBe('/t/201.json');
    expect(detailUrl.searchParams.has('track_visit')).toBe(false);
    expect(detailUrl.searchParams.has('forceLoad')).toBe(false);
    expect(detail.topic).toMatchObject({ isPrivateMessage: true });
    expect(new Headers(fetcher.mock.calls[0]?.[1]?.headers).has('Discourse-Track-View')).toBe(false);
    await expect(adapter.markRead(item, detail, access)).resolves.toEqual({
      confirmed: false,
      message: '需要先阅读可见的私信楼层'
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
    const ownActorDetail = await adapter.loadDetail({ ...item, actor: { id: 'Alice', name: '本人' } }, access);
    expect(ownActorDetail.notification.actor.id).toBeUndefined();
  });

  const closed = { post_type: 3, action_code: 'closed.enabled' };
  const poll = {
    name: 'day',
    title: 'Pick the day',
    options: [
      { id: 'a', html: 'Friday' },
      { id: 'b', html: 'Sunday' }
    ]
  };
  it.each([
    ['deleted', '', { user_deleted: true }],
    ['action', '', closed],
    ['empty-action-markup', '<p><br></p>', closed],
    ['poll', '<div class="poll" data-poll-name="day"></div>', { polls: [poll] }],
    ['math', '<div class="math">x + 1</div>', {}],
    ['blank', '', {}]
  ] as const)('handles a %s conversation row without losing required content', async (kind, cooked, fields) => {
    const access = aliceAccess(
      async () =>
        privateTopicResponse(
          [
            { id: 100, post_number: 1, username: 'bob', cooked: '<p>你好</p>' },
            { id: 101, post_number: 2, username: 'system', cooked, ...fields }
          ],
          { title: '私信' }
        ),
      { username: 'alice' }
    );
    const detail = adapter.loadDetail(privateMessageItem(), access);
    if (kind === 'blank') {
      await expect(detail).rejects.toThrow('私信历史内容不完整');
      return;
    }
    const { messages } = await detail;
    expect(messages).toHaveLength(kind === 'deleted' ? 1 : 2);
    expect(messages?.[0]?.contentHtml).toContain('你好');
    if (kind === 'poll') expect(messages?.[1]?.contentHtml).toMatch(/Pick the day[\s\S]*Friday[\s\S]*Sunday/);
    else if (kind === 'math') expect(messages?.[1]?.contentHtml).toContain('x + 1');
    else if (kind !== 'deleted') expect(messages?.[1]?.contentText).toBe('关闭了会话');
  });

  it('replies to a linux.do private topic with the original Markdown post request', async () => {
    const fetcher = vi.fn(async (input: string, _init?: RequestInit) =>
      new URL(input).pathname === '/t/201.json'
        ? jsonResponse({ id: 201, archetype: 'private_message', details: { can_create_post: true } })
        : new URL(input).pathname === '/session/csrf'
          ? jsonResponse({ csrf: 'token' })
          : jsonResponse({ id: 102, post_number: 3 })
    );
    const item = privateMessageItem({ title: '私信主题' });
    const access = user7Access(fetcher, { username: 'alice' });

    await expect(adapter.replyToConversation(item, '    **收到**  \n', access)).resolves.toMatchObject({
      kind: 'confirmed',
      postId: 102
    });

    const writes = fetcher.mock.calls.filter(([, init]) => init?.method === 'POST');
    expect(writes).toHaveLength(1);
    expect(writes[0][0]).toBe('https://linux.do/posts.json');
    expect(formFields(writes[0][1]?.body)).toEqual({ topic_id: '201', raw: '    **收到**  \n' });
    const calls = fetcher.mock.calls.length;
    await expect(adapter.replyToConversation(item, '\t\n', access)).rejects.toThrow('请输入回复内容');
    expect(fetcher).toHaveBeenCalledTimes(calls);
  });

  it('keeps topic-post placeholder replyCount undefined (#19) and maps boost_raw / live_invitation (P3-LD-3)', async () => {
    const listPage = await adapter.listPage(
      user7Access(
        async (input: string) =>
          new URL(input).pathname === '/chat/api/me/channels'
            ? chatDirectoryResponse([], { tracking: { channel_tracking: {} } })
            : jsonResponse({
                notifications: [
                  {
                    id: 5001,
                    notification_type: 43,
                    read: false,
                    created_at: '2026-12-07T08:00:00Z',
                    topic_id: 300,
                    post_number: 2,
                    data: { display_username: 'bob', boost_raw: '冲冲冲 <3 :rocket:', topic_title: '加电主题' }
                  },
                  {
                    id: 5002,
                    notification_type: 1000,
                    read: false,
                    created_at: '2026-12-07T08:01:00Z',
                    data: { title: '直播邀请' }
                  }
                ]
              }),
        { categoryId: 'all', username: 'alice' }
      )
    );
    expect(listPage.items[0]).toMatchObject({ kind: 'system', actor: { name: 'bob' }, preview: '冲冲冲 <3 :rocket:' });
    expect(listPage.items[1]).toMatchObject({ kind: 'system', title: '直播邀请' });

    const detail = await adapter.loadDetail(
      listPage.items[0]!,
      user7Access(
        async () =>
          jsonResponse({
            id: 300,
            post_stream: {
              posts: [
                { id: 901, post_number: 2, username: 'bob', cooked: '<p>正文</p>', created_at: '2026-12-07T08:00:00Z' }
              ]
            }
          }),
        { username: 'alice' }
      )
    );
    expect(detail.topic?.isSummaryPlaceholder).toBe(true);
    expect(detail.topic?.replyCount).toBeUndefined();
  });
});
