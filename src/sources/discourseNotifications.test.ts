import { jsonResponse } from '../../tests/helpers/jsonResponse';
import { describe, expect, it, vi } from 'vitest';

import { planChatReads, type ChatChannelHistory, type ChatThreadTail } from '@/domain/notifications/chatDelivery';
import type { NotificationAdapterAccess } from './notificationAdapter';
import { linuxDoNotificationAdapter } from './discourseNotifications';
import { sourceDiagnosticSummary } from '@/platform/diagnostics/sourceDiagnosticSummary';

const reader = linuxDoNotificationAdapter.chatDelivery;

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
      return jsonResponse({
        direct_message_channels: [{ id: 1, current_user_membership: { last_read_message_id: 0 }, ...channel }],
        public_channels: [],
        tracking: { channel_tracking: { 1: { unread_count: 1 } } }
      });
    }
    expect(path).toBe('/chat/api/channels/1/messages');
    return jsonResponse({ messages, meta: { can_load_more_past: false } });
  });
  return { identityKey: 'linuxdo:alice', userId: 'alice', fetcher };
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
      const page = await linuxDoNotificationAdapter.listPage({
        identityKey: 'linuxdo:alice',
        userId: 'alice',
        fetcher: async () =>
          Response.json({ notifications: [], total_rows_notifications: 0 }, date ? { headers: { Date: date } } : {})
      });

      expect(page.responseDateMs).toBe(expected ? Date.parse(expected) : undefined);
    } finally {
      now.mockRestore();
    }
  });

  it.each([
    { body: '{', status: 200 },
    { body: '[]', status: 200 },
    { body: '{}', status: 200 },
    { body: '{"direct_message_channels":[],"public_channels":[]}', status: 200 },
    { body: '{}', status: 500 }
  ])('does not observe the Date of a rejected chat response ($status, $body)', async ({ body, status }) => {
    await expect(
      reader.readDirectory({
        identityKey: 'linuxdo:alice',
        userId: 'alice',
        fetcher: async () => new Response(body, { status, headers: { Date: 'Fri, 04 Dec 2026 08:02:00 GMT' } })
      })
    ).rejects.toThrow();
  });

  it.each([
    { notifications: [{ id: 1, notification_type: 2 }, {}], total_rows_notifications: 2 },
    { notifications: [], total_rows_notifications: 1 }
  ])('withholds the Date on incomplete notification pages (%o)', async (body) => {
    const page = await linuxDoNotificationAdapter.listPage({
      identityKey: 'linuxdo:alice',
      userId: 'alice',
      fetcher: async () => Response.json(body, { headers: { Date: 'Fri, 04 Dec 2026 08:02:00 GMT' } })
    });
    expect(page).toMatchObject({ quality: 'partial' });
    expect(page).not.toHaveProperty('responseDateMs');
  });

  it('preserves inline words and separates blocks in fallback notification titles', async () => {
    const page = await linuxDoNotificationAdapter.listPage({
      identityKey: 'linuxdo:7',
      userId: '7',
      fetcher: async () =>
        jsonResponse({
          notifications: [{ id: 42, fancy_title: '<p>Linux<em>DO</em></p><p>Boards &copycat;</p>' }],
          total_rows_notifications: 1
        })
    });

    expect(page.items.map((item) => item.title)).toEqual(['LinuxDO Boards &copycat;']);
  });

  it('preserves plain notification titles and reads the emoji labels of HTML-only titles', async () => {
    const page = await linuxDoNotificationAdapter.listPage({
      identityKey: 'linuxdo:7',
      userId: '7',
      fetcher: async () =>
        jsonResponse({
          notifications: [
            { id: 1, fancy_title: 'Old &amp; stale', data: { topic_title: 'Real <title>' } },
            { id: 2, fancy_title: 'A &amp; <i>B</i>' },
            { id: 3, fancy_title: '<img class="emoji" alt=":smile:" src="/smile.png">' }
          ],
          total_rows_notifications: 3
        })
    });
    expect(page.items.map((item) => item.title)).toEqual(['Real <title>', 'A & B', ':smile:']);
  });

  it('retains spaceless comparisons, comments, and emoji alt labels in HTML-only notification titles', async () => {
    const page = await linuxDoNotificationAdapter.listPage({
      identityKey: 'linuxdo:7',
      userId: '7',
      fetcher: async () =>
        jsonResponse({
          notifications: [
            { id: 1, fancy_title: "x<y, 'inline <b>keep</b>' <i>end</i>" },
            { id: 2, fancy_title: "x<y 'inline <b>keep</b>' <i>end</i>" },
            { id: 3, fancy_title: 'x<y <img class="emoji" alt=":smile:" src="/smile.png"> <i>end</i>' },
            { id: 4, fancy_title: 'x<y \'quote\' <img class="emoji" alt=":smile:" src="/smile.png">' },
            { id: 5, fancy_title: "<!-- don't --><b>keep</b>" },
            { id: 6, fancy_title: '<!-- a > b --><b>keep</b>' },
            { id: 7, fancy_title: '<img class="emoji" alt="1 > 0" src="/smile.png"> <a title="a > b">keep</a>' },
            { id: 8, fancy_title: '<!-- don\'t --><img class="emoji" alt=":smile:" src="/smile.png"><b>keep</b>' },
            { id: 9, fancy_title: '<a '.repeat(200) + '<img class="emoji" alt=":smile:" src="/smile.png"><b>keep</b>' }
          ],
          total_rows_notifications: 9
        })
    });
    expect(page.items.map((item) => item.title)).toEqual([
      "x<y, 'inline keep' end",
      "x<y 'inline keep' end",
      'x<y :smile: end',
      "x<y 'quote' :smile:",
      'keep',
      'keep',
      '1 > 0 keep',
      ':smile:keep',
      '<a '.repeat(200) + ':smile:keep'
    ]);
  });

  it('strips tags with Unicode or unquoted URL attributes and decodes image alt entities once in HTML-only titles', async () => {
    const page = await linuxDoNotificationAdapter.listPage({
      identityKey: 'linuxdo:7',
      userId: '7',
      fetcher: async () =>
        jsonResponse({
          notifications: [
            { id: 1, fancy_title: '<span data-分类="x">分类标题</span>' },
            { id: 2, fancy_title: '<div data-分类>标签标题</div>' },
            { id: 3, fancy_title: '<a href=/search?q=boards>boards</a>' },
            { id: 4, fancy_title: '<img class="emoji" alt="&hearts;" src="/heart.png">' },
            { id: 5, fancy_title: '<img class="emoji" alt="&amp;hearts;" src="/heart.png">' },
            {
              id: 6,
              fancy_title: '<img data-分类="x" src=/emoji?name=heart alt="&hearts;"> <span data-分类="1">标题</span>'
            },
            { id: 7, fancy_title: 'a<b && c>d <img alt="&hearts;" src="/heart.png">' },
            {
              id: 8,
              title: 'How to type &copy; in HTML',
              fancy_title: 'How to type &amp;copy; in HTML',
              data: { excerpt: '<script>var x = "<!--";</script><p>visible &copy; &amp;copy;</p><!-- real comment -->' }
            },
            { id: 9, fancy_title: '<script>var x = "<!--";</script><b>visible</b><!-- real comment -->' },
            {
              id: 10,
              fancy_title: '<style>/* <!-- */</style><img alt="&hearts;" src="/heart.png"><b>visible</b><!-- real -->'
            }
          ],
          total_rows_notifications: 10
        })
    });
    expect(page.items.map((item) => item.title)).toEqual([
      '分类标题',
      '标签标题',
      'boards',
      '♥',
      '&hearts;',
      '♥ 标题',
      'a<b && c>d ♥',
      'How to type &copy; in HTML',
      'visible',
      '♥visible'
    ]);
    expect(page.items[7]?.preview).toBe('visible © &copy;');
  });

  it('preserves plain notification titles verbatim and decodes fancy_title HTML entities once via entities@8.0.0', async () => {
    const page = await linuxDoNotificationAdapter.listPage({
      identityKey: 'linuxdo:7',
      userId: '7',
      fetcher: async () =>
        jsonResponse({
          notifications: [
            {
              id: 101,
              title: 'Literal &copy; &amp; &#128; &#x1F600',
              fancy_title: 'Ignored &copy;'
            },
            {
              id: 102,
              fancy_title:
                '&#128; &#0; &#x1F600 &Lt; &Gt; &unknownref; &amp;copy; <img class="emoji" alt="&amp;copy; &Lt;" src="/e.png">'
            }
          ],
          total_rows_notifications: 2
        })
    });
    expect(page.items.map((item) => item.title)).toEqual([
      'Literal &copy; &amp; &#128; &#x1F600',
      '€ \uFFFD 😀 ≪ ≫ &unknownref; &copy; &copy; ≪'
    ]);
  });

  it('advances by the server offset after inaccessible rows and stops at the actual total', async () => {
    const read = (offset: number) =>
      linuxDoNotificationAdapter.listPage({
        identityKey: 'linuxdo:7',
        userId: '7',
        limit: 3,
        cursor: offset ? String(offset) : undefined,
        fetcher: async () =>
          jsonResponse({
            notifications: [{ id: 1 }, { id: 2 }],
            total_rows_notifications: 5,
            load_more_notifications: `/notifications?offset=${offset + 3}&limit=3`
          })
      });
    const page = await read(0);
    expect(page.cursor).toBe('3');
    expect((await read(3)).hasMore).toBe(false);
  });

  function conversationHistory(count: number) {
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
        post_stream: { stream: all.map((post) => post.id), posts: all.slice(0, 20) }
      });
    });
    const item = {
      source: 'linuxdo' as const,
      id: 'pm:201',
      kind: 'private-message' as const,
      actor: { id: 'bob', name: 'Bob' },
      title: '长私信',
      createdAt: null,
      unread: false,
      target: { type: 'private-conversation' as const, conversationId: '201' }
    };
    return {
      item,
      fetcher,
      access: { fetcher, identityKey: 'linuxdo:7', userId: '7', username: 'alice' },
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
    const detail = await linuxDoNotificationAdapter.loadDetail(owner.item, owner.access);
    expect(detail.messages?.map((message) => message.id)).toEqual(
      Array.from({ length: 30 }, (_, index) => String(1971 + index))
    );
    expect(detail.messageHistory).toEqual({ olderCursor: '1971' });
    expect(owner.fetcher).toHaveBeenCalledTimes(2);
    expect(detail.messages?.[0]?.mine).toBe(true);
    expect(detail.messages?.at(-1)?.mine).toBe(false);
  });

  it('loads one earlier batch from its stable post anchor even when newer messages arrive', async () => {
    const owner = conversationHistory(65);
    const detail = await linuxDoNotificationAdapter.loadDetail(owner.item, owner.access);
    expect(detail.messageHistory?.olderCursor).toBe('1035');
    owner.setSize(85);
    owner.fetcher.mockClear();
    const earlier = await linuxDoNotificationAdapter.loadEarlierMessages(owner.item, '1035', owner.access);
    expect(earlier.messages.map((message) => message.id)).toEqual(
      Array.from({ length: 30 }, (_, index) => String(1005 + index))
    );
    expect(earlier.olderCursor).toBe('1005');
    expect(owner.fetcher).toHaveBeenCalledTimes(2);
    owner.fetcher.mockClear();
    const first = await linuxDoNotificationAdapter.loadEarlierMessages(owner.item, '1005', owner.access);
    expect(first.messages.map((message) => message.id)).toEqual(['1000', '1001', '1002', '1003', '1004']);
    expect(first.olderCursor).toBeNull();
    expect(owner.fetcher).toHaveBeenCalledTimes(1);
    expect(detail.messages?.[0]?.id).toBe('1035');
  });

  it('keeps an earlier-message cursor retryable after transport failure without mutating the shown window', async () => {
    const owner = conversationHistory(65);
    const detail = await linuxDoNotificationAdapter.loadDetail(owner.item, owner.access);
    owner.failPosts(true);
    await expect(linuxDoNotificationAdapter.loadEarlierMessages(owner.item, '1035', owner.access)).rejects.toThrow(
      '历史读取失败'
    );
    expect(detail.messages).toHaveLength(30);
    expect(detail.messageHistory?.olderCursor).toBe('1035');
    owner.failPosts(false);
    await expect(
      linuxDoNotificationAdapter.loadEarlierMessages(owner.item, '1035', owner.access)
    ).resolves.toMatchObject({ olderCursor: '1005' });
  });

  it.each(['empty', 'removed'] as const)(
    'fails explicitly for an %s history stream instead of declaring history complete',
    async (kind) => {
      const owner = conversationHistory(kind === 'empty' ? 0 : 65);
      if (kind === 'removed') owner.removeAnchor('1035');
      await expect(linuxDoNotificationAdapter.loadEarlierMessages(owner.item, '1035', owner.access)).rejects.toThrow(
        /历史|游标/
      );
      expect(owner.fetcher).toHaveBeenCalledTimes(1);
    }
  );

  it('rejects an incomplete history response without advancing its stable cursor', async () => {
    const owner = conversationHistory(65);
    owner.incompletePosts();
    await expect(linuxDoNotificationAdapter.loadEarlierMessages(owner.item, '1035', owner.access)).rejects.toThrow(
      '私信历史内容不完整'
    );
    expect(owner.fetcher).toHaveBeenCalledTimes(2);
  });

  it.each(['', '0', '-1', '4wrong', '9007199254740992'])(
    'rejects invalid history cursor %s before transport',
    async (cursor) => {
      const owner = conversationHistory(65);
      await expect(linuxDoNotificationAdapter.loadEarlierMessages(owner.item, cursor, owner.access)).rejects.toThrow(
        '游标'
      );
      expect(owner.fetcher).not.toHaveBeenCalled();
    }
  );
  it('uses only authoritative actor usernames for profile targets while retaining display labels', async () => {
    const page = await linuxDoNotificationAdapter.listPage({
      identityKey: 'linuxdo:7',
      userId: '7',
      fetcher: async () =>
        jsonResponse({
          notifications: [
            { id: 1, data: { display_username: '显示名' } },
            { id: 2, acting_user_name: '显示名', data: { username: 'actual_username' } },
            { id: 3, acting_user_name: '只有昵称', data: {} }
          ],
          total_rows_notifications: 3
        })
    });
    expect(page.items.map((item) => item.actor)).toEqual([
      { name: '显示名' },
      { name: '显示名', id: 'actual_username' },
      { name: '只有昵称' }
    ]);
  });
  it('reports optional category-discovery degradation while keeping its existing fallback categories', async () => {
    const categories = await linuxDoNotificationAdapter.getCategories({
      identityKey: 'linuxdo:7',
      userId: '7',
      fetcher: async () => {
        throw new Error('network unavailable');
      }
    });
    expect(categories.some((category) => category.id === 'chat')).toBe(true);
    expect(sourceDiagnosticSummary(categories)).toMatchObject({ partialErrorCount: 1, hasDegradation: true });
  });
  it('does not classify malformed rows as a normal unread filter', async () => {
    const page = await linuxDoNotificationAdapter.listPage({
      identityKey: 'linuxdo:7',
      userId: '7',
      unreadOnly: true,
      fetcher: async () => jsonResponse({ notifications: [null], total_rows_notifications: 1 })
    });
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
    const fetcher = vi.fn(async (input: string) => {
      expect(new URL(input).pathname).toBe('/site.json');
      return jsonResponse({
        notification_types: {
          mentioned: 1,
          replied: 2,
          liked: 5,
          private_message: 6,
          chat_message: 30
        }
      });
    });

    await expect(
      linuxDoNotificationAdapter.getCategories({
        fetcher,
        identityKey: 'linuxdo:7',
        userId: '7',
        username: 'alice'
      })
    ).resolves.toEqual([
      { id: 'all', label: '所有通知' },
      { id: 'replies', label: '回复' },
      { id: 'likes', label: '赞' },
      { id: 'messages', label: '个人信息' },
      { id: 'chat', label: '聊天通知' },
      { id: 'chat-conversations', label: '聊天室' },
      { id: 'other', label: '其他通知' }
    ]);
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
    const options = { categoryId: 'chat-conversations', identityKey: 'linuxdo:7', userId: '7', fetcher };
    const page = await linuxDoNotificationAdapter.listPage(options);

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
    const unreadPage = await linuxDoNotificationAdapter.listPage({ ...options, unreadOnly: true });
    expect(unreadPage.quality).toBe('complete');
    expect(unreadPage.items.map((item) => item.id)).toEqual(['chat-channel:72']);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('requires a chat directory response to declare its channel lists', async () => {
    await expect(
      linuxDoNotificationAdapter.listPage({
        categoryId: 'chat-conversations',
        identityKey: 'linuxdo:7',
        userId: '7',
        fetcher: async () => jsonResponse({ notifications: [] })
      })
    ).rejects.toThrow('linux.do 聊天室列表格式不正确');
  });

  it.each([
    { channels: [], quality: 'complete', ids: [] },
    { channels: [{ id: 71 }, null], quality: 'partial', ids: ['chat-channel:71'] },
    { channels: [{ id: 'invalid' }], quality: 'invalid', ids: [] }
  ])('reports $quality for the corresponding chat directory rows', async ({ channels, quality, ids }) => {
    const page = await linuxDoNotificationAdapter.listPage({
      categoryId: 'chat-conversations',
      identityKey: 'linuxdo:7',
      userId: '7',
      fetcher: async () => jsonResponse({ direct_message_channels: channels, public_channels: [] })
    });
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

    const page = await linuxDoNotificationAdapter.listPage({
      categoryId: 'chat',
      cursor: '30',
      identityKey: 'linuxdo:7',
      userId: '7',
      fetcher
    });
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
    const first = await linuxDoNotificationAdapter.listPage(access);
    expect(first).toMatchObject({ cursor: expect.any(String), hasMore: true, quality: 'complete' });
    expect(first.items.map((item) => item.id)).toEqual(['42', 'chat-channel:71']);
    const second = await linuxDoNotificationAdapter.listPage({ ...access, cursor: first.cursor });
    expect(second.items.map((item) => item.id)).toEqual(['43']);
    expect(second).toMatchObject({ cursor: null, hasMore: false, quality: 'complete' });
    expect(fetcher.mock.calls.filter(([url]) => new URL(url).pathname === '/chat/api/me/channels')).toHaveLength(1);
  });

  it('keeps All Notifications available when the chat directory cannot be read', async () => {
    const fetcher = async (input: string) =>
      new URL(input).pathname === '/chat/api/me/channels'
        ? new Response(JSON.stringify({ errors: ['unavailable'] }), { status: 503 })
        : jsonResponse({ notifications: [{ id: 42, notification_type: 2, read: true, data: {} }] });

    const page = await linuxDoNotificationAdapter.listPage({
      categoryId: 'all',
      identityKey: 'linuxdo:7',
      userId: '7',
      fetcher
    });
    expect(page.items.map((item) => item.id)).toEqual(['42']);
    expect(page).toMatchObject({ quality: 'complete', historyNotice: expect.stringContaining('私聊') });
  });

  it.each([
    'https://other.example/notifications?before_created_at=2026-12-07T08%3A09%3A10Z&before_id=5',
    '/notifications?before_id=5',
    '/notifications?before_created_at=2026-12-07T08%3A09%3A10Z&before_id=5'
  ])('marks unusable continuation %s as incomplete', async (link) => {
    const cursor = 'before_created_at=2026-12-07T08%3A09%3A10Z&before_id=5';
    const page = await linuxDoNotificationAdapter.listPage({
      identityKey: 'linuxdo:alice',
      userId: 'alice',
      cursor,
      fetcher: async () => jsonResponse({ notifications: [{ id: 4 }], load_more_notifications: link })
    });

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
        return jsonResponse({
          messages: [{ id: 9, chat_channel_id: 71, message: '更早的聊天' }],
          meta: { can_load_more_past: false }
        });
      }
      return jsonResponse({
        messages: [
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
        meta: { can_load_more_past: true }
      });
    });
    const access = { identityKey: 'linuxdo:alice', userId: 'alice', username: 'alice', fetcher };
    const detail = await linuxDoNotificationAdapter.loadDetail(chatConversation, access);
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
    const earlier = await linuxDoNotificationAdapter.loadEarlierMessages(chatConversation, '12', access);
    expect(earlier).toMatchObject({ messages: [{ id: '9', contentText: '更早的聊天' }], olderCursor: null });
  });

  it.each([
    [{ id: '9007199254740992' }, '聊天消息标识不正确'],
    [{ chat_channel_id: true }, '其他会话的消息']
  ])('rejects malformed chat detail message fields %o', async (fields, error) => {
    const fetcher = vi.fn(async () =>
      jsonResponse({
        messages: [{ id: 12, chat_channel_id: 71, user: { username: 'bob' }, ...fields }],
        meta: { can_load_more_past: false }
      })
    );

    await expect(
      linuxDoNotificationAdapter.loadDetail(chatConversation, {
        identityKey: 'linuxdo:alice',
        userId: 'alice',
        fetcher
      })
    ).rejects.toThrow(error);
  });

  it.each(['alice', '12345'])('uses the LinuxDo username %s to classify and filter chat senders', async (username) => {
    const messages = [
      { id: 12, user: { id: 12345, username: 'other' }, message: 'Incoming' },
      { id: 13, user: { id: 7, username: username.toUpperCase() }, message: 'Mine' },
      { id: 14, user: { username: 'bob' }, message: 'Username only' }
    ];
    const fetcher = vi.fn(async (input: string) =>
      new URL(input).pathname === '/chat/api/me/channels'
        ? jsonResponse({
            direct_message_channels: [{ id: 71, current_user_membership: { last_read_message_id: 11 } }],
            public_channels: [],
            tracking: { channel_tracking: { 71: { unread_count: 3 } } }
          })
        : jsonResponse({ messages, meta: { can_load_more_past: false } })
    );
    const access = { identityKey: `linuxdo:${username}`, userId: username, username, fetcher };
    const detail = await linuxDoNotificationAdapter.loadDetail(chatConversation, access);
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
      return jsonResponse({ messages, meta: { can_load_more_past: more } });
    });
    return { identityKey: 'linuxdo:alice', userId: 'alice', fetcher };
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
    const access = { identityKey: 'linuxdo:alice', userId: 'alice', fetcher };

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
    const page = await linuxDoNotificationAdapter.listPage({
      ...access,
      categoryId: 'chat-conversations',
      unreadOnly: true
    });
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
      reader.readDirectory({
        identityKey: 'linuxdo:alice',
        userId: 'alice',
        fetcher: async () =>
          jsonResponse({
            direct_message_channels: [{ id: 1, current_user_membership: {} }],
            public_channels: [],
            tracking: { channel_tracking: { 1: { unread_count: 0 } } },
            unread_thread_overview
          })
      })
    ).rejects.toMatchObject({ reason: 'invalid_response' });
  });

  it('marks malformed thread tracking partial only on reads that depend on unread counts', async () => {
    const access = {
      identityKey: 'linuxdo:alice',
      userId: 'alice',
      fetcher: async (input: string) =>
        new URL(input).pathname === '/session/current.json'
          ? jsonResponse({ current_user: { username: 'alice', grouped_unread_notifications: {} } })
          : jsonResponse({
              direct_message_channels: [{ id: 1, current_user_membership: {} }],
              public_channels: [],
              tracking: { channel_tracking: { 1: { unread_count: 0 } } },
              unread_thread_overview: { 1: { '07': null } }
            })
    };
    await expect(
      linuxDoNotificationAdapter.listPage({ ...access, categoryId: 'chat-conversations' })
    ).resolves.toMatchObject({ quality: 'complete', items: [{ id: 'chat-channel:1' }] });
    await expect(
      linuxDoNotificationAdapter.listPage({ ...access, categoryId: 'chat-conversations', unreadOnly: true })
    ).resolves.toMatchObject({ quality: 'partial' });
    await expect(linuxDoNotificationAdapter.readUnreadSnapshot(access)).rejects.toMatchObject({
      reason: 'invalid_response'
    });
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
      {
        identityKey: 'linuxdo:alice',
        userId: 'alice',
        fetcher
      }
    );

    if (typeof expected === 'string') await expect(confirmation).rejects.toMatchObject({ reason: 'invalid_response' });
    else await expect(confirmation).resolves.toEqual(expected);
  });

  it.each([
    ['boolean channel ID', { id: true }, '聊天室会话标识不正确'],
    ['padded channel ID', { id: '01' }, '聊天室会话标识不正确'],
    ['boolean watermark', { current_user_membership: { last_read_message_id: true } }, '聊天已读位置格式不正确'],
    ['padded watermark', { current_user_membership: { last_read_message_id: '01' } }, '聊天已读位置格式不正确'],
    ['boolean head ID', { last_message: { id: true } }, '聊天室最新消息标识不正确'],
    ['padded head ID', { last_message: { id: '01' } }, '聊天室最新消息标识不正确'],
    ['zero head ID', { last_message: { id: 0 } }, '聊天室最新消息标识不正确'],
    ['alphabetic head ID', { last_message: { id: 'abc' } }, '聊天室最新消息标识不正确'],
    ['non-object last message', { last_message: 'bad' }, '聊天室最新消息标识不正确']
  ])('rejects %s before reading chat delivery messages', async (_name, channel, _error) => {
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
      const fetcher = vi.fn(async (input: string) =>
        new URL(input).pathname === '/chat/api/me/channels'
          ? jsonResponse({
              direct_message_channels: [{ id: 71, current_user_membership: { last_read_message_id: 11 } }],
              public_channels: [],
              tracking: { channel_tracking: { 71: { unread_count: 1 } } }
            })
          : jsonResponse({
              messages: [{ id: 12, user: sender, message: 'Message' }],
              meta: { can_load_more_past: false }
            })
      );
      const access = { identityKey: 'linuxdo:alice', userId: current, fetcher };
      const detail = await linuxDoNotificationAdapter.loadDetail(chatConversation, access);
      expect(detail.messages?.[0]).not.toHaveProperty('mine');
      expect(detail.messages?.[0]?.author).toBe(author);
      await expect(readChannelHistory(access)).rejects.toMatchObject({ reason: 'invalid_response' });
    }
  );

  it.each([
    { response: { success: 'OK', message_id: 18 }, confirmed: true },
    { response: { success: 'OK' }, confirmed: false }
  ])(
    'sends a native chat reply and confirms it only with a message id ($confirmed)',
    async ({ response, confirmed }) => {
      const fetcher = vi.fn(async (input: string, init?: RequestInit) => {
        const path = new URL(input).pathname;
        if (path === '/session/csrf') return jsonResponse({ csrf: 'csrf-token' });
        expect(path).toBe('/chat/71');
        expect(init?.method).toBe('POST');
        expect(new Headers(init?.headers).get('content-type')).toBe('application/x-www-form-urlencoded');
        expect(Object.fromEntries(new URLSearchParams(String(init?.body)))).toEqual({ message: '收到，谢谢！' });
        return jsonResponse(response);
      });
      await expect(
        linuxDoNotificationAdapter.replyToConversation(chatConversation, '收到，谢谢！', {
          identityKey: 'linuxdo:7',
          userId: '7',
          fetcher
        })
      ).resolves.toMatchObject({ confirmed });
      expect(fetcher).toHaveBeenCalledTimes(2);
    }
  );

  it('marks a chat read up to the last message returned by that conversation', async () => {
    const fetcher = vi.fn(async (input: string, init?: RequestInit) => {
      const path = new URL(input).pathname;
      if (path === '/session/csrf') return jsonResponse({ csrf: 'csrf-token' });
      expect(path).toBe('/chat/api/channels/71/read');
      expect(init?.method).toBe('PUT');
      expect(JSON.parse(String(init?.body))).toEqual({ message_id: '18' });
      return jsonResponse({ success: 'OK' });
    });
    const detail = {
      notification: chatConversation,
      title: 'Bob',
      messages: [{ id: '18', author: 'Bob', createdAt: null }]
    };
    await expect(
      linuxDoNotificationAdapter.markRead(chatConversation, detail, {
        identityKey: 'linuxdo:7',
        userId: '7',
        fetcher
      })
    ).resolves.toEqual({ confirmed: true });
  });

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
        if (history !== 'anchored') return jsonResponse({ messages: [], meta: { can_load_more_past: false } });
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
      const access = { fetcher, identityKey: 'linuxdo:alice', userId: 'alice', username: 'alice' };
      const page = await linuxDoNotificationAdapter.listPage(access);
      const [item, invalid] = page.items;
      expect(item?.target).toEqual({ type: 'chat-channel', channelId: '71' });
      expect(item).toMatchObject({ remoteReadId: '551', chatMessageId: '102' });
      expect(invalid?.target).toEqual({ type: 'information' });
      expect(invalid?.chatMessageId).toBeUndefined();
      const detail = await linuxDoNotificationAdapter.loadDetail(item!, access);
      if (history === 'anchored') {
        expect(detail).toMatchObject({
          messageAnchorId: '102',
          messageHistory: { olderCursor: '101', newerCursor: '103' }
        });
        await expect(linuxDoNotificationAdapter.loadLaterMessages(item!, '103', access)).resolves.toMatchObject({
          messages: [{ id: '104', contentText: 'Later' }],
          newerCursor: null
        });
      } else {
        expect(detail.messages).toEqual([]);
        expect(detail.messageAnchorId).toBeUndefined();
      }
      await expect(linuxDoNotificationAdapter.markRead(item!, detail, access)).resolves.toEqual({ confirmed: true });
      expect(requests).toEqual([
        '102',
        ...(history === 'anchored' ? ['future'] : history === 'deleted anchor' ? ['latest'] : []),
        'mark-read'
      ]);
    }
  );

  it.each([29, 30, 31, 33])('keeps a null chat thread ID on the regular target for type %i', async (type) => {
    const fetcher = async () =>
      jsonResponse({
        notifications: [
          {
            id: 551,
            notification_type: type,
            ...(type === 33 ? { topic_id: 201, post_number: 4 } : {}),
            data: { chat_channel_id: 71, chat_message_id: 102, chat_thread_id: null }
          }
        ]
      });
    const page = await linuxDoNotificationAdapter.listPage({ fetcher, identityKey: 'linuxdo:alice', userId: 'alice' });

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
    const access = { identityKey: 'linuxdo:alice', userId: 'alice', fetcher };
    const page = await linuxDoNotificationAdapter.listPage(access);
    expect(page.quality).toBe('complete');
    expect(page.items).toHaveLength(1);
    const item = page.items[0]!;
    expect(item).toMatchObject({ remoteReadId: '551', chatMessageId: '102', unread: true });
    expect(item.target).toEqual({ type: 'chat-thread', channelId: '71', ...(threadId ? { threadId } : {}) });
    const detail = await linuxDoNotificationAdapter.loadDetail(item, access);
    expect(detail).toEqual({ notification: item, title: item.title, contentText: 'Thread preview' });
    await expect(linuxDoNotificationAdapter.loadEarlierMessages(item, '102', access)).rejects.toThrow();
    await expect(linuxDoNotificationAdapter.loadLaterMessages(item, '102', access)).rejects.toThrow();
    await expect(linuxDoNotificationAdapter.replyToConversation(item, 'reply', access)).resolves.toMatchObject({
      confirmed: false
    });
    await expect(linuxDoNotificationAdapter.markRead(item, detail, access)).resolves.toEqual({ confirmed: false });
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
      const access = { identityKey: 'linuxdo:alice', userId: 'alice', fetcher };
      const load =
        direction === 'past'
          ? linuxDoNotificationAdapter.loadEarlierMessages
          : linuxDoNotificationAdapter.loadLaterMessages;
      const cursor = direction === 'past' ? 'olderCursor' : 'newerCursor';
      await expect(load(chatConversation, '102', access)).resolves.toEqual({ messages: [], [cursor]: null });
      fetcher.mockResolvedValueOnce(
        jsonResponse({
          messages: [{ id: 102 }],
          meta: { can_load_more_past: true, can_load_more_future: true }
        })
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

    const firstPage = await linuxDoNotificationAdapter.listPage({
      categoryId: 'replies',
      fetcher,
      identityKey: 'linuxdo:7',
      limit: 2,
      userId: '7',
      username: 'alice'
    });
    const secondPage = await linuxDoNotificationAdapter.listPage({
      categoryId: 'replies',
      cursor: firstPage.cursor,
      fetcher,
      identityKey: 'linuxdo:7',
      limit: 2,
      userId: '7',
      username: 'alice'
    });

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
    const page = await linuxDoNotificationAdapter.listPage({
      categoryId: 'replies',
      identityKey: 'linuxdo:7',
      userId: '7',
      unreadOnly: true,
      fetcher: async (input: string) =>
        new URL(input).pathname === '/site.json'
          ? jsonResponse({ notification_types: { replied: 2, liked: 5 } })
          : jsonResponse({
              notifications: [
                { notification_type: 5, read: true },
                { id: 1, notification_type: 2, read: true },
                { id: 2, notification_type: 5, read: false },
                { id: 3, notification_type: '2', read: false, topic_id: 7, post_number: 8 }
              ]
            })
    });
    expect(page.quality).toBe('partial');
    expect(page.items).toMatchObject([{ id: '3', target: { topicId: '7', postNumber: 8 } }]);
    expect(sourceDiagnosticSummary(page)).toMatchObject({ candidateCount: 4, validCount: 3, filteredCount: 2 });
  });

  it('derives Other from the notification types advertised by the server', async () => {
    const fetcher = vi.fn(async (input: string) => {
      const path = new URL(input).pathname;
      if (path === '/site.json') {
        return jsonResponse({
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
        });
      }
      return jsonResponse({ notifications: [] });
    });

    await linuxDoNotificationAdapter.listPage({
      categoryId: 'other',
      fetcher,
      identityKey: 'linuxdo:7',
      userId: '7',
      username: 'alice'
    });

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

    const page = await linuxDoNotificationAdapter.listPage({
      categoryId: 'messages',
      fetcher,
      identityKey: 'linuxdo:7',
      limit: 30,
      userId: '7',
      username: 'alice'
    });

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
    const page = await linuxDoNotificationAdapter.listPage({
      categoryId: 'messages',
      identityKey: 'linuxdo:7',
      userId: '7',
      username: 'alice',
      fetcher: async () =>
        jsonResponse({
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
        })
    });

    expect(page.quality).toBe('complete');
    expect(page.items).toMatchObject([
      {
        kind: 'private-message',
        title: '私信主题',
        unread: true,
        actor: {
          id: 'bob',
          name: 'Bob',
          avatarUrl: 'https://linux.do/user_avatar/linux.do/bob/96/1.png'
        },
        target: { type: 'private-conversation', conversationId: '201' }
      },
      {
        kind: 'private-message',
        title: '自己回复的私信',
        unread: false,
        actor: {
          name: '本人',
          avatarUrl: 'https://linux.do/user_avatar/linux.do/alice/96/1.png'
        },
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
      const page = await linuxDoNotificationAdapter.listPage({
        categoryId: 'messages',
        identityKey: 'linuxdo:7',
        userId: '7',
        username: 'alice',
        fetcher: async () =>
          jsonResponse({
            read_notifications: [],
            unread_notifications: [],
            topics: [{ id: 201, title: '私信主题', last_poster_username: lastPoster, participants }],
            users: [
              { id: 7, username: 'Alice', name: '本人' },
              { id: 9, username: 'bob', display_username: 'Bob' },
              { id: 10, username: 'carol', name: 'Carol' }
            ]
          })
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
      const ownNotification = { id: 31, notification_type: 6, topic_id: 201, acting_user_name: 'Alice', data: {} };
      const page = await linuxDoNotificationAdapter.listPage({
        categoryId,
        identityKey: 'linuxdo:7',
        userId: '7',
        username: 'alice',
        fetcher: async () =>
          jsonResponse(
            categoryId === 'messages'
              ? { topics: [], users: [], unread_notifications: [ownNotification], read_notifications: [] }
              : { notifications: [ownNotification], total_rows_notifications: 1 }
          )
      });
      expect(page.items).toHaveLength(1);
      expect(page.items[0]?.actor.id).toBeUndefined();
      expect(page.items[0]?.target).toMatchObject({ type: 'private-conversation', conversationId: '201' });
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
      if (path === '/notifications') {
        return jsonResponse({ notifications: [notification], total_rows_notifications: 1 });
      }
      if (path === '/u/alice/user-menu-private-messages') {
        return jsonResponse({ read_notifications: [notification], unread_notifications: [], topics: [], users: [] });
      }
      if (path === '/t/202.json') {
        return jsonResponse({
          id: 202,
          title: '与 discobot 的私信',
          slug: 'discobot-message',
          archetype: 'private_message',
          details: { can_create_post: true },
          created_at: '2026-08-03T10:00:00Z',
          bumped_at: '2026-08-03T10:01:00Z',
          posts_count: 2,
          post_stream: {
            stream: [100, 101],
            posts: [
              {
                id: 100,
                post_number: 1,
                username: 'discobot',
                cooked: '<p>欢迎私信</p>',
                created_at: '2026-08-03T10:00:00Z'
              },
              {
                id: 101,
                post_number: 2,
                username: 'alice',
                cooked: '<p>谢谢</p>',
                created_at: '2026-08-03T10:01:00Z'
              }
            ]
          }
        });
      }
      throw new Error(`Unexpected Discourse path: ${path}`);
    });
    const access = { fetcher, identityKey: 'linuxdo:7', userId: '7', username: 'alice' };

    const allItem = (await linuxDoNotificationAdapter.listPage({ ...access, categoryId: 'all' })).items[0]!;
    const personalItem = (await linuxDoNotificationAdapter.listPage({ ...access, categoryId: 'messages' })).items[0]!;

    expect(allItem.kind).toBe('private-message');
    expect(personalItem.kind).toBe('private-message');
    expect(allItem.target).toEqual(personalItem.target);
    await expect(linuxDoNotificationAdapter.loadDetail(allItem, access)).resolves.toMatchObject({
      reply: { format: 'markdown' },
      messages: [
        expect.objectContaining({ author: 'discobot', contentHtml: '<p>欢迎私信</p>' }),
        expect.objectContaining({ author: 'alice', contentHtml: '<p>谢谢</p>' })
      ]
    });
  });

  it('preserves an authentication failure from the Discourse notifications endpoint', async () => {
    const fetcher = vi.fn(
      async () =>
        new Response(JSON.stringify({ errors: ['You need to log in'] }), {
          status: 401,
          headers: { 'content-type': 'application/json' }
        })
    );

    await expect(
      linuxDoNotificationAdapter.listPage({
        fetcher,
        identityKey: 'linuxdo:alice',
        userId: 'alice'
      })
    ).rejects.toMatchObject({ message: 'You need to log in', status: 401 });
  });

  it('rejects malformed Discourse notification JSON instead of returning an empty page', async () => {
    const fetcher = vi.fn(
      async () => new Response('{not-json', { status: 200, headers: { 'content-type': 'application/json' } })
    );

    await expect(
      linuxDoNotificationAdapter.listPage({
        fetcher,
        identityKey: 'linuxdo:alice',
        userId: 'alice'
      })
    ).rejects.toThrow('linux.do 返回内容格式不正确');
  });

  it('rejects a structurally invalid Discourse notification payload instead of treating it as empty', async () => {
    const fetcher = vi.fn(async () => jsonResponse({ total_rows_notifications: 0 }));

    await expect(
      linuxDoNotificationAdapter.listPage({
        fetcher,
        identityKey: 'linuxdo:alice',
        userId: 'alice'
      })
    ).rejects.toThrow('linux.do 消息返回内容格式不正确');
  });

  it('reads the official top-level notification serializer fields', async () => {
    const fetcher = vi.fn(async (_input: string) =>
      jsonResponse({
        notifications: [
          {
            id: 30,
            notification_type: 2,
            read: false,
            topic_id: 201,
            fancy_title: '官方标题',
            acting_user_name: 'Alice',
            acting_user_avatar_template: '/user_avatar/linux.do/alice/{size}/1_2.png',
            data: {}
          }
        ]
      })
    );

    const page = await linuxDoNotificationAdapter.listPage({
      fetcher,
      identityKey: 'linuxdo:alice',
      userId: 'alice'
    });

    expect(page.items[0]).toMatchObject({
      title: '官方标题',
      actor: {
        name: 'Alice',
        avatarUrl: 'https://linux.do/user_avatar/linux.do/alice/96/1_2.png'
      }
    });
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
            data: { display_username: 'alice', topic_title: '主题一' }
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

    const page = await linuxDoNotificationAdapter.listPage({
      fetcher,
      identityKey: 'linuxdo:alice',
      userId: 'alice',
      limit: 3
    });

    expect(page).toMatchObject({ hasMore: true, cursor: '3' });
    expect(page.items).toEqual([
      expect.objectContaining({ id: '31', kind: 'mention', unread: true, createdAt: '2026-08-02T10:00:00.000Z' }),
      expect.objectContaining({ id: '32', kind: 'private-message', unread: false, createdAt: null }),
      expect.objectContaining({ id: '33', kind: 'other', unread: true })
    ]);
    expect(page.items[0]?.target).toMatchObject({ type: 'topic-post', topicId: '201', postNumber: 4 });
    expect(new URL(fetcher.mock.calls[0]?.[0] || '').searchParams.has('offset')).toBe(false);
    expect(new URL(fetcher.mock.calls[0]?.[0] || '').searchParams.get('limit')).toBe('3');
  });

  it('marks one or all rows with linux.do cookie-authenticated PUT semantics', async () => {
    const item = {
      source: 'linuxdo' as const,
      id: '31',
      kind: 'mention' as const,
      actor: { name: 'alice' },
      title: '主题',
      createdAt: null,
      unread: true,
      target: { type: 'information' as const },
      remoteReadId: '31'
    };
    const detail = { notification: item, title: item.title };
    const linuxFetcher = vi.fn(async (url: string, _init?: RequestInit) =>
      new URL(url).pathname === '/session/csrf' ? jsonResponse({ csrf: 'token' }) : jsonResponse({ success: true })
    );

    await linuxDoNotificationAdapter.markRead(item, detail, {
      fetcher: linuxFetcher,
      identityKey: 'linuxdo:alice',
      userId: 'alice'
    });
    await linuxDoNotificationAdapter.markAllRead({
      fetcher: linuxFetcher,
      identityKey: 'linuxdo:alice',
      userId: 'alice'
    });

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
    const access = { fetcher, identityKey: 'linuxdo:alice', userId: 'alice' };
    const [item] = (await linuxDoNotificationAdapter.listPage(access)).items;
    expect(item?.target.type).toBe('private-conversation');
    await expect(
      linuxDoNotificationAdapter.markRead(item!, { notification: item!, title: item!.title }, access)
    ).resolves.toMatchObject({ confirmed });
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'PUT').map(([, init]) => init?.body)).toEqual([
      'id=8315'
    ]);
  });

  it.each([
    [{ success: true }, true],
    [{ success: 'OK' }, true],
    [{ success: false, errors: ['could not save'] }, false],
    [{ success: 'OK', errors: ['could not save'] }, false],
    [{}, false]
  ] as const)('requires a successful server receipt for single and bulk mark-read: %j', async (receipt, confirmed) => {
    const access = {
      fetcher: async (url: string) =>
        jsonResponse(new URL(url).pathname === '/session/csrf' ? { csrf: 'test' } : receipt),
      identityKey: 'linuxdo:alice',
      userId: 'alice'
    };
    const item = {
      source: 'linuxdo',
      id: '31',
      kind: 'mention',
      actor: { name: 'Alice' },
      title: 'Topic',
      createdAt: null,
      unread: true,
      target: { type: 'information' }
    } as const;
    await expect(
      linuxDoNotificationAdapter.markRead(item, { notification: item, title: item.title }, access)
    ).resolves.toMatchObject({ confirmed });
    await expect(linuxDoNotificationAdapter.markAllRead(access)).resolves.toMatchObject({ confirmed });
  });

  it('reads grouped unread counts independently of notification history', async () => {
    const fetcher = vi.fn(async (input: string) => {
      expect(new URL(input).pathname).toBe('/session/current.json');
      return jsonResponse({ current_user: { id: 7, username: 'alice', grouped_unread_notifications: { 2: 3, 6: 1 } } });
    });

    await expect(
      linuxDoNotificationAdapter.readUnreadSnapshot({
        fetcher,
        identityKey: 'linuxdo:alice',
        userId: '7',
        username: 'alice'
      })
    ).resolves.toMatchObject({ total: 4 });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('rejects an unread count from a different logged-in account', async () => {
    await expect(
      linuxDoNotificationAdapter.readUnreadSnapshot({
        fetcher: async () =>
          jsonResponse({ current_user: { username: 'bob', grouped_unread_notifications: { 2: 3 } } }),
        identityKey: 'linuxdo:alice',
        userId: 'alice'
      })
    ).rejects.toMatchObject({ reason: 'account-recheck-required' });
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
    const access = { fetcher, identityKey: 'linuxdo:7', userId: '7' };

    await expect(linuxDoNotificationAdapter.readUnreadSnapshot(access)).resolves.toMatchObject({ total: 2 });
    hasUnread = false;
    await expect(linuxDoNotificationAdapter.readUnreadSnapshot(access)).resolves.toMatchObject({ total: 0 });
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
          : jsonResponse({
              direct_message_channels: [{ id: 71 }],
              public_channels: [],
              tracking: { channel_tracking: channelTracking },
              unread_thread_overview: { 71: { 91: '2026-12-04T05:00:00Z' } }
            })
      );
      const access = { fetcher, identityKey: 'linuxdo:alice', userId: 'alice', username: 'alice' };
      await expect(linuxDoNotificationAdapter.readUnreadSnapshot(access)).rejects.toMatchObject({ retryable: true });
      await expect(reader.readDirectory(access)).rejects.toMatchObject({ retryable: true });
      await expect(
        linuxDoNotificationAdapter.listPage({ ...access, categoryId: 'chat-conversations', unreadOnly: true })
      ).resolves.toMatchObject({ quality: 'partial' });
      await expect(
        linuxDoNotificationAdapter.listPage({ ...access, categoryId: 'chat-conversations' })
      ).resolves.toMatchObject({ quality: 'complete', items: [{ id: 'chat-channel:71' }] });
    }
  );

  it.each(['071', 'abc'])('rejects non-canonical channel tracking key %s for unread and delivery', async (key) => {
    const fetcher = vi.fn(async (input: string) => {
      const path = new URL(input).pathname;
      if (path === '/session/current.json')
        return jsonResponse({ current_user: { username: 'alice', grouped_unread_notifications: {} } });
      expect(path).toBe('/chat/api/me/channels');
      return jsonResponse({
        direct_message_channels: [{ id: 71 }],
        public_channels: [],
        tracking: { channel_tracking: { [key]: { unread_count: 1 } } }
      });
    });
    const access = { fetcher, identityKey: 'linuxdo:alice', userId: 'alice' };

    await expect(
      Promise.allSettled([linuxDoNotificationAdapter.readUnreadSnapshot(access), reader.readDirectory(access)])
    ).resolves.toMatchObject([
      { status: 'rejected', reason: { retryable: true } },
      { status: 'rejected', reason: { retryable: true } }
    ]);
    await expect(
      linuxDoNotificationAdapter.listPage({ ...access, categoryId: 'chat-conversations', unreadOnly: true })
    ).resolves.toMatchObject({ quality: 'partial' });
  });

  it('accepts a sparse channel tracking map for unread filtering and delivery', async () => {
    const fetcher = vi.fn(async (input: string) => {
      const path = new URL(input).pathname;
      if (path === '/chat/api/me/channels') {
        return jsonResponse({
          direct_message_channels: [{ id: 71, current_user_membership: { last_read_message_id: 11 } }, { id: 72 }],
          public_channels: [],
          tracking: { channel_tracking: { 71: { unread_count: 1 } } }
        });
      }
      expect(path).toBe('/chat/api/channels/71/messages');
      return jsonResponse({ messages: [{ id: 12, user: { username: 'bob' } }], meta: { can_load_more_past: false } });
    });
    const access = { fetcher, identityKey: 'linuxdo:alice', userId: 'alice' };
    await expect(readChannelHistory(access)).resolves.toMatchObject({ messages: [{ id: 12, status: 'unread' }] });
    await expect(
      linuxDoNotificationAdapter.listPage({ ...access, categoryId: 'chat-conversations', unreadOnly: true })
    ).resolves.toMatchObject({ quality: 'complete', items: [{ id: 'chat-channel:71' }] });
  });

  it('matches the current Discourse notification type contract', async () => {
    const fetcher = vi.fn(async (_input: string) =>
      jsonResponse({
        notifications: [
          { id: 1, notification_type: 9, read: false, data: {} },
          { id: 2, notification_type: 19, read: false, data: {} },
          { id: 3, notification_type: 27, read: false, data: {} },
          { id: 4, notification_type: 29, read: false, data: {} },
          { id: 5, notification_type: 999, read: false, data: {} }
        ]
      })
    );

    const page = await linuxDoNotificationAdapter.listPage({
      fetcher,
      identityKey: 'linuxdo:alice',
      userId: 'alice'
    });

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
    const access = {
      fetcher,
      identityKey: 'linuxdo:alice',
      userId: 'alice'
    };

    const page = await linuxDoNotificationAdapter.listPage(access);
    const item = page.items[0]!;

    const requestCount = fetcher.mock.calls.length;
    await expect(linuxDoNotificationAdapter.loadDetail(item, access)).resolves.toMatchObject({
      title: '主题提醒',
      contentText: '这是主题级通知，不对应某一条回复。',
      topic: {
        source: 'linuxdo',
        id: '201',
        url: 'https://linux.do/t/topic-reminder/201'
      }
    });
    expect(item.target).toEqual({
      type: 'topic',
      topicId: '201',
      url: 'https://linux.do/t/topic-reminder/201'
    });
    expect(fetcher).toHaveBeenCalledTimes(requestCount);
  });

  it('loads the exact Discourse post for read-only detail', async () => {
    const fetcher = vi.fn(async (_input: string, _init?: RequestInit) =>
      jsonResponse({
        id: 777,
        topic_id: 201,
        post_number: 4,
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
    const item = {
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

    const detail = await linuxDoNotificationAdapter.loadDetail(item, {
      fetcher,
      identityKey: 'linuxdo:alice',
      userId: 'alice'
    });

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
      jsonResponse({
        id: 201,
        title: '公开主题',
        created_at: '2026-08-03T10:00:00Z',
        archetype: 'regular',
        details: { can_create_post: true },
        post_stream: { stream: [100], posts: [{ id: 100, post_number: 1, username: 'alice', cooked: '<p>正文</p>' }] }
      })
    );
    const item = {
      source: 'linuxdo' as const,
      id: 'private-topic:201',
      kind: 'private-message' as const,
      actor: { name: 'Alice' },
      title: '旧私信',
      createdAt: null,
      unread: true,
      target: { type: 'private-conversation' as const, conversationId: '201' }
    };
    const access = { fetcher, identityKey: 'linuxdo:7', userId: '7', username: 'alice' };
    await expect(linuxDoNotificationAdapter.loadDetail(item, access)).rejects.toThrow('已转为公开主题');
    await expect(linuxDoNotificationAdapter.replyToConversation(item, '草稿', access)).rejects.toThrow(
      '已转为公开主题'
    );
    expect(fetcher.mock.calls.every(([, init]) => (init?.method || 'GET') === 'GET')).toBe(true);
  });

  it('confirms only the visible section of a private topic after submitting its real post timings', async () => {
    const item = {
      source: 'linuxdo' as const,
      id: 'private-topic:201',
      kind: 'private-message' as const,
      actor: { name: 'Alice' },
      title: '私信',
      createdAt: null,
      unread: true,
      target: { type: 'private-conversation' as const, conversationId: '201' }
    };
    let lastRead = 1;
    const fetcher = vi.fn(async (input: string, init?: RequestInit) => {
      const path = new URL(input).pathname;
      if (path === '/session/csrf') return jsonResponse({ csrf: 'fixture' });
      if (path === '/topics/timings') {
        expect(init?.method).toBe('POST');
        expect(Object.fromEntries(new URLSearchParams(String(init?.body)))).toEqual({
          topic_id: '201',
          topic_time: '1524',
          'timings[2]': '1524'
        });
        lastRead = 2;
        return new Response(null, { status: 204 });
      }
      expect(path).toBe('/t/201.json');
      return jsonResponse({
        id: 201,
        title: '私信',
        archetype: 'private_message',
        details: {},
        created_at: '2026-08-03T10:00:00Z',
        last_read_post_number: lastRead,
        highest_post_number: 3,
        posts_count: 3,
        post_stream: {
          stream: [801, 820, 973],
          posts: [801, 820, 973].map((id, index) => ({
            id,
            post_number: index + 1,
            username: 'alice',
            cooked: '<p>一条消息</p>'
          }))
        }
      });
    });
    const access = { fetcher, identityKey: 'linuxdo:7', userId: '7' };
    const detail = await linuxDoNotificationAdapter.loadDetail(item, access);
    expect(detail.messages?.[1]).toMatchObject({ id: '820', postNumber: 2 });
    expect(detail.reply?.disabledReason).toBeTruthy();
    await expect(linuxDoNotificationAdapter.replyToConversation(item, '保留草稿', access)).rejects.toThrow(
      '没有此主题的回复权限'
    );
    await expect(
      linuxDoNotificationAdapter.markRead(item, detail, access, {
        topicTime: 1524,
        timings: { 2: 1524 }
      })
    ).resolves.toEqual({ confirmed: true, remainingUnread: true });
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
    expect(new URL(fetcher.mock.calls.at(-1)![0]).pathname).toBe('/t/201.json');
  });

  it('loads a Discourse private topic as an ordered replyable conversation', async () => {
    const fetcher = vi.fn(async (_input: string, _init?: RequestInit) =>
      jsonResponse({
        id: 201,
        title: '私信主题',
        slug: 'secret-topic',
        archetype: 'private_message',
        details: { can_create_post: true },
        created_at: '2026-08-03T10:00:00Z',
        bumped_at: '2026-08-03T10:01:00Z',
        posts_count: 2,
        post_stream: {
          stream: [100, 101],
          posts: [
            {
              id: 100,
              post_number: 1,
              username: 'bob',
              name: '同名用户',
              cooked: '<p>第一条</p>',
              created_at: '2026-08-03T10:00:00Z'
            },
            {
              id: 101,
              post_number: 2,
              username: 'alice',
              name: '同名用户',
              cooked: '<p>第二条</p>',
              created_at: '2026-08-03T10:01:00Z'
            }
          ]
        }
      })
    );
    const item = {
      source: 'linuxdo' as const,
      id: 'private-topic:201',
      kind: 'private-message' as const,
      actor: { id: '9', name: 'Bob' },
      title: '私信主题',
      createdAt: '2026-08-03T10:01:00.000Z',
      unread: true,
      target: { type: 'private-conversation' as const, conversationId: '201' }
    };

    const detail = await linuxDoNotificationAdapter.loadDetail(item, {
      fetcher,
      identityKey: 'linuxdo:7',
      userId: '7',
      username: 'alice'
    });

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
    await expect(
      linuxDoNotificationAdapter.markRead(item, detail, {
        fetcher,
        identityKey: 'linuxdo:7',
        userId: '7',
        username: 'alice'
      })
    ).resolves.toEqual({ confirmed: false, message: '需要先阅读可见的私信楼层' });
    expect(fetcher).toHaveBeenCalledTimes(1);
    const ownActorDetail = await linuxDoNotificationAdapter.loadDetail(
      { ...item, actor: { id: 'Alice', name: '本人' } },
      { fetcher, identityKey: 'linuxdo:7', userId: '7', username: 'alice' }
    );
    expect(ownActorDetail.notification.actor.id).toBeUndefined();
  });

  it.each(['deleted', 'action', 'empty-action-markup', 'poll', 'math', 'blank'] as const)(
    'handles a %s conversation row without losing required content',
    async (kind) => {
      const second = {
        id: 101,
        post_number: 2,
        username: 'system',
        cooked:
          kind === 'poll'
            ? '<div class="poll" data-poll-name="day"></div>'
            : kind === 'math'
              ? '<div class="math">x + 1</div>'
              : kind === 'empty-action-markup'
                ? '<p><br></p>'
                : '',
        ...(kind === 'poll'
          ? {
              polls: [
                {
                  name: 'day',
                  title: 'Pick the day',
                  options: [
                    { id: 'a', html: 'Friday' },
                    { id: 'b', html: 'Sunday' }
                  ]
                }
              ]
            }
          : {}),
        ...(kind === 'deleted'
          ? { user_deleted: true }
          : kind === 'action' || kind === 'empty-action-markup'
            ? { post_type: 3, action_code: 'closed.enabled' }
            : {})
      };
      const access = {
        userId: 'alice',
        username: 'alice',
        identityKey: 'linuxdo:alice',
        fetcher: async () =>
          jsonResponse({
            id: 201,
            title: '私信',
            archetype: 'private_message',
            created_at: '2026-08-03T10:00:00Z',
            posts_count: 2,
            post_stream: {
              stream: [100, 101],
              posts: [{ id: 100, post_number: 1, username: 'bob', cooked: '<p>你好</p>' }, second]
            }
          })
      };
      const item = {
        source: 'linuxdo' as const,
        id: 'private-topic:201',
        kind: 'private-message' as const,
        actor: { name: 'Bob' },
        title: '私信',
        createdAt: null,
        unread: false,
        target: { type: 'private-conversation' as const, conversationId: '201' }
      };
      const detail = linuxDoNotificationAdapter.loadDetail(item, access);
      if (kind === 'blank') await expect(detail).rejects.toThrow('私信历史内容不完整');
      else {
        const messages = (await detail).messages;
        expect(messages).toHaveLength(kind === 'deleted' ? 1 : 2);
        expect(messages?.[0]?.contentHtml).toContain('你好');
        if (kind === 'poll') expect(messages?.[1]?.contentHtml).toMatch(/Pick the day[\s\S]*Friday[\s\S]*Sunday/);
        else if (kind === 'math') expect(messages?.[1]?.contentHtml).toContain('x + 1');
        else if (kind !== 'deleted') expect(messages?.[1]?.contentText).toBe('关闭了会话');
      }
    }
  );

  it('replies to a linux.do private topic with the original Markdown post request', async () => {
    const fetcher = vi.fn(async (input: string, _init?: RequestInit) =>
      new URL(input).pathname === '/t/201.json'
        ? jsonResponse({ id: 201, archetype: 'private_message', details: { can_create_post: true } })
        : new URL(input).pathname === '/session/csrf'
          ? jsonResponse({ csrf: 'token' })
          : jsonResponse({ id: 102, post_number: 3 })
    );
    const item = {
      source: 'linuxdo' as const,
      id: 'private-topic:201',
      kind: 'private-message' as const,
      actor: { name: 'Bob' },
      title: '私信主题',
      createdAt: null,
      unread: false,
      target: { type: 'private-conversation' as const, conversationId: '201' }
    };

    await expect(
      linuxDoNotificationAdapter.replyToConversation(item, '    **收到**  \n', {
        fetcher,
        identityKey: 'linuxdo:7',
        userId: '7',
        username: 'alice'
      })
    ).resolves.toEqual({ confirmed: true });

    const [, init] = fetcher.mock.calls.find(([url]) => new URL(url).pathname === '/posts.json') || [];
    expect(init).toMatchObject({ method: 'POST', body: 'topic_id=201&raw=++++**%E6%94%B6%E5%88%B0**++%0A' });
    const calls = fetcher.mock.calls.length;
    await expect(
      linuxDoNotificationAdapter.replyToConversation(item, '\t\n', {
        fetcher,
        identityKey: 'linuxdo:7',
        userId: '7',
        username: 'alice'
      })
    ).rejects.toThrow('请输入回复内容');
    expect(fetcher).toHaveBeenCalledTimes(calls);
  });

  it('keeps topic-post placeholder replyCount undefined (#19) and maps boost_raw / live_invitation (P3-LD-3)', async () => {
    const listPage = await linuxDoNotificationAdapter.listPage({
      categoryId: 'all',
      identityKey: 'linuxdo:7',
      userId: '7',
      username: 'alice',
      fetcher: async (input: string) =>
        new URL(input).pathname === '/chat/api/me/channels'
          ? jsonResponse({ public_channels: [], direct_message_channels: [], tracking: { channel_tracking: {} } })
          : jsonResponse({
              notifications: [
                {
                  id: 5001,
                  notification_type: 43,
                  read: false,
                  created_at: '2026-12-07T08:00:00Z',
                  topic_id: 300,
                  post_number: 2,
                  data: {
                    display_username: 'bob',
                    boost_raw: '冲冲冲 <3 :rocket:',
                    topic_title: '加电主题'
                  }
                },
                {
                  id: 5002,
                  notification_type: 1000,
                  read: false,
                  created_at: '2026-12-07T08:01:00Z',
                  data: { title: '直播邀请' }
                }
              ]
            })
    });
    expect(listPage.items[0]).toMatchObject({
      kind: 'system',
      actor: { name: 'bob' },
      preview: '冲冲冲 <3 :rocket:'
    });
    expect(listPage.items[1]).toMatchObject({ kind: 'system', title: '直播邀请' });

    const detail = await linuxDoNotificationAdapter.loadDetail(listPage.items[0]!, {
      identityKey: 'linuxdo:7',
      userId: '7',
      username: 'alice',
      fetcher: async () =>
        jsonResponse({
          id: 300,
          post_stream: {
            posts: [
              { id: 901, post_number: 2, username: 'bob', cooked: '<p>正文</p>', created_at: '2026-12-07T08:00:00Z' }
            ]
          }
        })
    });
    expect(detail.topic?.isSummaryPlaceholder).toBe(true);
    expect(detail.topic?.replyCount).toBeUndefined();
  });
});
