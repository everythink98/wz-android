import { jsonTextResponse, withResponseUrl } from '../../tests/helpers/jsonResponse';
import { describe, expect, it, vi } from 'vitest';

const { emptySecureStore } = await vi.hoisted(() => import('../../tests/helpers/storageMocks'));
vi.mock('expo-secure-store', emptySecureStore);

import { getUserDetails, getUserTopics, getUserReplies } from './sourceRead';
import type { UserDetails } from '@/domain/forum/models';
import type { Fetcher } from '@/platform/network/request';
import { sourceDiagnosticSummary } from '@/platform/diagnostics/sourceDiagnosticSummary';
import { expectExcludes } from '../../tests/unit/checks';
import { testForumUser } from '../../tests/helpers/topicFixtures';

const v2exProfile = (username = 'neo'): UserDetails => ({
  source: 'v2ex',
  id: username,
  username,
  url: `https://www.v2ex.com/member/${username}`
});

const yaohuoCursorUser: UserDetails = testForumUser('yaohuo', '7', '火友');

it.each([getUserTopics, getUserReplies])('rejects a foreign profile before dispatching %s', async (read) => {
  const fetcher = vi.fn(async () => new Response('unexpected'));
  await expect(read({ source: 'nodeseek', profile: v2exProfile(), fetcher })).rejects.toThrow('用户活动来源不匹配');
  expect(fetcher).not.toHaveBeenCalled();
});

function nodeSeekUserFetcher(discussions: readonly unknown[]) {
  return vi.fn(async (input: string, _init?: RequestInit) => {
    if (input.includes('nodeseek.com/api/account/getInfo/48872?readme=1')) {
      return jsonTextResponse({ success: true, detail: { member_name: '我是ikun', member_id: 48872 } });
    }
    if (input.includes('nodeseek.com/api/content/list-discussions?uid=48872&page=1')) {
      return jsonTextResponse({ success: true, discussions });
    }
    throw new Error(`unexpected ${input}`);
  });
}

async function withPreservedTz(run: () => Promise<void>) {
  const previousTz = process.env.TZ;
  try {
    await run();
  } finally {
    if (previousTz === undefined) delete process.env.TZ;
    else process.env.TZ = previousTz;
  }
}

it('keeps Yaohuo user reads on the document transport with typed ordinary HTTP errors', async () => {
  const fetcher = vi.fn(async (_url: string, init?: RequestInit) => {
    expect(new Headers(init?.headers).get('user-agent')).toBeTruthy();
    return new Response('站点暂时不可用', { status: 503 });
  });
  await expect(getUserDetails({ source: 'yaohuo', id: '7', fetcher })).rejects.toMatchObject({ status: 503 });
});
type UserFixtureOptions = Parameters<typeof getUserDetails>[0] & { cursor?: string | null };
async function readProfileTopics(options: UserFixtureOptions) {
  const profile = await getUserDetails(options);
  const topics = await getUserTopics({ ...options, profile });
  return { ...profile, topics: topics.items, nextTopicsCursor: topics.nextCursor };
}

it('keeps activity links and missing floor diagnostics consistent for LinuxDo replies', async () => {
  const profile = testForumUser('linuxdo', 'alice', 'alice');
  const user_actions = [2, '2', -2, true, 1.5, 'floor 2'].map((post_number, index) => ({
    title: 'Example',
    topic_id: 42,
    post_id: index + 1,
    post_number
  }));
  const page = await getUserReplies({
    source: 'linuxdo',
    profile,
    fetcher: async () => Response.json({ user_actions })
  });
  expect(page.items.map((reply) => reply.floor)).toEqual([2, 2, undefined, undefined, undefined, undefined]);
  for (const reply of page.items) expect(reply.url).toBe(reply.floor ? reply.topicUrl + '/2' : reply.topicUrl);
  expect(sourceDiagnosticSummary(page)).toMatchObject({ missingFloorCount: 4 });
});

it('loads the page advertised by a LinuxDo member topic list and stops at a repeated page', async () => {
  const profile: UserDetails = testForumUser('linuxdo', 'alice', 'alice');
  const pages: string[] = [];
  const fetcher = async (input: string) => {
    const url = new URL(input);
    expect(url.pathname).toBe('/topics/created-by/alice.json');
    const page = url.searchParams.get('page')!;
    pages.push(page);
    return Response.json({
      topic_list: {
        topics: [{ id: 40 + Number(page), title: 'Topic', slug: 'topic', posts_count: 1, created_at: '2026-01-01' }],
        more_topics_url: '/topics/created-by/alice?page=3'
      }
    });
  };
  const first = await getUserTopics({ source: 'linuxdo', profile, fetcher });
  expect(first).toMatchObject({ nextCursor: '3' });
  const last = await getUserTopics({ source: 'linuxdo', profile, cursor: first.nextCursor, fetcher });
  expect(last).toMatchObject({ items: [{ id: '43' }], nextCursor: null });
  expect(pages).toEqual(['0', '3']);
});

describe('Yaohuo activity scan resources', () => {
  const listUrl = 'https://www.yaohuo.me/bbs/book_list.aspx?action=search&siteid=1000&classid=0&key=7&type=pub';
  const row = (id: number) =>
    `<div class="listdata"><a href="/bbs-${id}.html?classid=177">主题 ${id}</a>/火友/阅1/2026-05-20 10:00</div>`;
  const profile = `<div class="content">昵称:火友<br/><a href="${listUrl}">贴子(1000)</a></div>`;

  it.each(['initial', 'cursor'] as const)(
    'keeps list reads within the %s activity budget and returns its continuation',
    async (mode) => {
      const fetcher = vi.fn(async (input: string) => {
        const url = new URL(input);
        if (url.pathname === '/bbs/userinfo.aspx') return new Response(profile);
        if (url.pathname !== '/bbs/book_list.aspx') throw new Error('Unexpected local fixture request ' + input);
        const page = Number(url.searchParams.get('page') || '1');
        return new Response(row(100 + page) + `<a href="${listUrl}&page=${page + 1}">下一页</a>`);
      });
      const result = await getUserTopics({
        source: 'yaohuo',
        profile: yaohuoCursorUser,
        fetcher,
        ...(mode === 'cursor' ? { cursor: listUrl + '&page=7' } : {})
      });
      const listCalls = fetcher.mock.calls.filter(([url]) => new URL(url).pathname === '/bbs/book_list.aspx');
      expect(listCalls).toHaveLength(mode === 'initial' ? 10 : 1);
      expect(result.items).toHaveLength(mode === 'initial' ? 10 : 1);
      expect(new URL(result.nextCursor!).searchParams.get('page')).toBe(mode === 'initial' ? '11' : '8');
    }
  );

  it('deduplicates repeated topics and stops when a resolved page returns to a visited continuation', async () => {
    const fetcher = vi.fn(async (input: string) => {
      if (new URL(input).pathname === '/bbs/userinfo.aspx') return new Response(profile);
      return withResponseUrl(new Response(row(101) + `<a href="${listUrl}&page=2">下一页</a>`), listUrl);
    });
    const result = await getUserTopics({ source: 'yaohuo', profile: yaohuoCursorUser, fetcher });
    expect(result.items.map((topic) => topic.id)).toEqual(['101']);
    expect(fetcher.mock.calls.filter(([url]) => new URL(url).pathname === '/bbs/book_list.aspx')).toHaveLength(2);
    expect(sourceDiagnosticSummary(result)).toMatchObject({ hasRepeatedCursor: true });
    expect(result.nextCursor).toBeNull();
  });

  it('ignores a different user’s topic paginator and preserves the current user’s topics', async () => {
    const unrelated = listUrl.replace('key=7', 'key=8') + '&page=2';
    const fetcher = vi.fn(async (input: string) => {
      if (new URL(input).pathname === '/bbs/userinfo.aspx') return new Response(profile);
      if (input === listUrl) return new Response(row(701) + `<a href="${unrelated}">下一页</a>`);
      if (input === unrelated) return new Response(row(801));
      throw new Error(`Unexpected fixture request: ${input}`);
    });

    const result = await getUserTopics({ source: 'yaohuo', profile: yaohuoCursorUser, fetcher });

    expect(fetcher.mock.calls.map(([url]) => url)).not.toContain(unrelated);
    expect(result).toMatchObject({ items: [{ id: '701' }], nextCursor: null });
  });

  it('rejects a reply page redirected to a different user', async () => {
    const cursor = 'https://www.yaohuo.me/bbs/book_re_my.aspx?action=class&touserid=7&page=2';
    const fetcher = vi.fn(async () =>
      withResponseUrl(
        new Response('<div>另一位火友 (8) #2 妖火回复内容。 2026-05-20 10:30 <a href="/bbs-66.html">查看</a></div>'),
        cursor.replace('touserid=7', 'touserid=8')
      )
    );

    await expect(getUserReplies({ source: 'yaohuo', profile: yaohuoCursorUser, cursor, fetcher })).rejects.toThrow(
      '妖火活动页与当前用户不匹配'
    );
  });

  it('ends a redirected user reply cursor without appending the previous page twice', async () => {
    const cursor = 'https://www.yaohuo.me/bbs/book_re_my.aspx?action=class&touserid=7&page=2';
    const fetcher = vi.fn(async () =>
      withResponseUrl(
        new Response(
          `<div>火友 (7) #2 妖火回复内容。 2026-05-20 10:30 <a href="/bbs-66.html">查看</a></div><a href="${cursor}">下一页</a>`
        ),
        cursor.replace('page=2', 'page=1')
      )
    );
    const result = await getUserReplies({ source: 'yaohuo', profile: yaohuoCursorUser, cursor, fetcher });
    expect(result).toMatchObject({ items: [], nextCursor: null });
    expect(sourceDiagnosticSummary(result)).toMatchObject({ hasRepeatedCursor: true });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      activity: '主题',
      label: '贴子(1)',
      invalidUrl: listUrl.replace('key=7', 'key=8'),
      validUrl: listUrl,
      read: getUserTopics
    },
    {
      activity: '回复',
      label: '回复(1)',
      invalidUrl: 'https://example.invalid/bbs/book_re_my.aspx?touserid=7',
      validUrl: '/bbs/book_re_my.aspx?touserid=7',
      read: getUserReplies
    }
  ])(
    'reads the matching Yaohuo $activity link following an invalid candidate',
    async ({ label, invalidUrl, validUrl, read }) => {
      const expected = new URL(validUrl, 'https://www.yaohuo.me').toString();
      const fetcher = vi.fn(async (input: string) => {
        if (input === expected) return new Response('<div>暂无记录</div>');
        expect(new URL(input).pathname).toBe('/bbs/userinfo.aspx');
        return new Response(
          `<div class="content">昵称:火友 <a href="${invalidUrl}">${label}</a> <a href="${validUrl}">${label}</a></div>`
        );
      });

      await expect(read({ source: 'yaohuo', profile: yaohuoCursorUser, fetcher })).resolves.toBeDefined();
      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(fetcher.mock.calls[1][0]).toBe(expected);
    }
  );

  it('advances the actual page when a mixed-case cursor only reports a total', async () => {
    const cursor = listUrl + '&PAGE=10';
    const fetcher = vi.fn(async (url: string) => {
      expect(url).toBe(cursor);
      return new Response(row(701) + '<input name="getTotal" value="500">');
    });

    const result = await getUserTopics({ source: 'yaohuo', profile: yaohuoCursorUser, cursor, fetcher });

    expect(result).toMatchObject({ items: [{ id: '701' }], nextCursor: listUrl + '&PAGE=11' });
  });
});

describe('source user read', () => {
  it.each([
    ['<content>Example &amp;copy; and &lt;Name&gt;</content>', 'Example &copy; and <Name>'],
    ['<content type="text">Example &amp;copy; and &lt;Name&gt;</content>', 'Example &copy; and <Name>'],
    ['<content>0</content>', '0'],
    ['<content type="text">0007</content>', '0007'],
    ['<content type="html">&lt;p&gt;Example &amp;copy;&lt;/p&gt;</content>', 'Example ©'],
    ['<content src="https://example.invalid/external"></content>', '']
  ])('honors the V2EX Atom content type for %s', async (content, excerpt) => {
    const fetcher = vi.fn(async (url: string) => {
      if (url.endsWith('/member/neo/topics')) throw new Error('HTML unavailable');
      if (url.endsWith('/feed/member/neo.xml')) {
        return new Response(
          '<feed xmlns="http://www.w3.org/2005/Atom"><entry><title>Example topic</title>' +
            '<link href="https://www.v2ex.com/t/123"/>' +
            content +
            '</entry></feed>'
        );
      }
      throw new Error('Unexpected fixture request: ' + url);
    });
    const result = await getUserTopics({ source: 'v2ex', profile: v2exProfile(), fetcher });

    expect(result.items).toMatchObject([{ id: '123', excerpt }]);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('attempts the V2EX Atom fallback only once when HTML fails and the feed is empty', async () => {
    const failure = new Error('HTML unavailable');
    const fetcher = vi.fn(async (url: string) => {
      if (url.endsWith('/member/neo/topics')) throw failure;
      if (url.endsWith('/feed/member/neo.xml')) return new Response('');
      throw new Error(`Unexpected fixture request: ${url}`);
    });
    const result = await getUserTopics({ source: 'v2ex', profile: v2exProfile(), fetcher });
    expect(result).toMatchObject({ items: [], nextCursor: null });
    expect(sourceDiagnosticSummary(result)).toMatchObject({ parserVariant: 'atom-user-topics', isExpectedEmpty: true });
    expect(fetcher.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
      '/member/neo/topics',
      '/feed/member/neo.xml'
    ]);
  });

  it('propagates a V2EX cursor-page failure without attempting an Atom fallback', async () => {
    const failure = new Error('next HTML page unavailable');
    const fetcher = vi.fn(async () => {
      throw failure;
    });
    await expect(getUserTopics({ source: 'v2ex', profile: v2exProfile(), cursor: '2', fetcher })).rejects.toBe(failure);
    expect(fetcher).toHaveBeenCalledExactlyOnceWith('https://www.v2ex.com/member/neo/topics?p=2', expect.anything());
  });

  it('retains an empty V2EX HTML page and its continuation when the optional Atom fallback fails', async () => {
    const fetcher = vi.fn(async (url: string) => {
      if (url.endsWith('/member/neo/topics'))
        return new Response('<div class="ps_container"><a href="/member/neo/topics?p=2">下一页</a></div>');
      if (url.endsWith('/feed/member/neo.xml')) throw new Error('optional feed unavailable');
      throw new Error(`Unexpected fixture request: ${url}`);
    });
    const result = await getUserTopics({ source: 'v2ex', profile: v2exProfile(), fetcher });
    expect(result).toMatchObject({ items: [], nextCursor: '2' });
    expect(sourceDiagnosticSummary(result)).toMatchObject({ parserVariant: 'html-user-topics', isExpectedEmpty: true });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each([8, 0, undefined])(
    'reads LinuxDo post_count as replies without subtracting topics (%s)',
    async (postCount) => {
      const profile = await getUserDetails({
        source: 'linuxdo',
        id: 'alice',
        fetcher: async () =>
          Response.json({
            user_summary: {
              can_see_summary_stats: true,
              can_see_user_actions: true,
              topic_count: 2,
              post_count: postCount,
              days_visited: 0,
              topics_entered: 14,
              posts_read_count: 70,
              time_read: 301,
              likes_given: 0,
              likes_received: 3
            }
          })
      });
      expect(profile).toMatchObject({
        topicCount: 2,
        daysVisited: 0,
        topicsEntered: 14,
        postsReadCount: 70,
        timeRead: 301,
        likesGiven: 0,
        likesReceived: 3
      });
      expect(profile.replyCount).toBe(postCount);
      expect(profile.postCount).toBeUndefined();
    }
  );
  it.each([false, true])(
    'reads the requested LinuxDo profile name when summary statistics omit its user (related users: %s)',
    async (withRelatedUsers) => {
      // Discourse UserSummarySerializer exposes summary stats; UserBadgeSerializer may sideload related users.
      const fetcher = vi.fn(async (input: string) => {
        if (input.endsWith('/u/alice/summary.json'))
          return Response.json({
            user_summary: { can_see_summary_stats: true, can_see_user_actions: true, topic_count: 2, post_count: 8 },
            topics: [],
            ...(withRelatedUsers
              ? { users: [{ id: 99, username: 'other', name: 'Other', avatar_template: '/other.png', trust_level: 4 }] }
              : {})
          });
        if (input.endsWith('/u/alice.json')) return Response.json({ user: { id: 7, username: 'alice', name: '青禾' } });
        if (input.includes('/topics/created-by/alice.json')) return Response.json({ topic_list: { topics: [] } });
        if (input.includes('/user_actions.json') && new URL(input).searchParams.get('username') === 'alice')
          return Response.json({ user_actions: [] });
        throw new Error(`Unexpected profile request: ${input}`);
      });
      const profile = await getUserDetails({ source: 'linuxdo', id: 'alice', username: 'alice', fetcher });
      expect(profile).toMatchObject({
        id: 'alice',
        username: 'alice',
        displayName: '青禾',
        url: 'https://linux.do/u/alice',
        topicCount: 2,
        replyCount: 8
      });
      expect(profile.avatar).toBeUndefined();
      expect(profile.levelLabel).toBeUndefined();
      expect(profile.postCount).toBeUndefined();
      expect(sourceDiagnosticSummary(profile)).toMatchObject({ validCount: 1, isParseEmpty: false });
      await getUserTopics({ source: 'linuxdo', profile, fetcher });
      await getUserReplies({ source: 'linuxdo', profile, fetcher });
      expect(fetcher).toHaveBeenCalledTimes(4);
    }
  );

  it('does not accept a missing LinuxDo summary as a parsed profile', async () => {
    const profile = await getUserDetails({ source: 'linuxdo', id: 'alice', fetcher: async () => Response.json({}) });
    expect(sourceDiagnosticSummary(profile)).toMatchObject({ validCount: 0, isParseEmpty: true });
  });

  it('requires a linux.do UID independently of whether the nickname is available', async () => {
    const fetcher = vi.fn(async (input: string) =>
      input.endsWith('/summary.json')
        ? Response.json({ user_summary: { user: { username: 'alice', name: '青禾' } } })
        : Response.json({ user: { id: 7, username: 'alice' } })
    );
    await expect(getUserDetails({ source: 'linuxdo', id: '7', username: 'alice', fetcher })).resolves.toMatchObject({
      linuxDoUserId: 7,
      displayName: '青禾'
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])(
    'keeps linux.do stats and the requested account when profile enrichment is unavailable or mismatched (%s)',
    async (unavailable) => {
      const fetcher = async (input: string) => {
        if (input.endsWith('/summary.json'))
          return Response.json({
            user_summary: { can_see_summary_stats: true, can_see_user_actions: true, post_count: 8 },
            users: [{ id: 42, username: 'other', name: '其他人' }]
          });
        if (unavailable) throw new Error('offline');
        return Response.json({ user: { id: 42, username: 'other', name: '其他人' } });
      };
      const profile = await getUserDetails({ source: 'linuxdo', id: '42', username: '42', fetcher });
      expect(profile).toMatchObject({ username: '42', displayName: '42', replyCount: 8 });
    }
  );

  it.each([
    ['2026-05-28T02:03:20Z', '2026-05-28T02:03:20.000Z'],
    ['2026-02-30T02:03:20Z', undefined],
    ['', undefined]
  ])('reads the V2EX activity date %s independently of title and body dates', async (when, expected) => {
    const read = async (title: string) => {
      const body = `<div class="dock_area">回复了 alice 创建的主题 › <a href="/t/123#reply5">${title}</a>
        <time datetime="${when}">2 分钟前</time></div><div class="reply_content">请留意 7 月 18 日的活动。</div>`;
      const page = await getUserReplies({
        source: 'v2ex',
        profile: v2exProfile(),
        fetcher: async () => new Response(body)
      });
      return page.items[0];
    };
    const reply = await read('5 月 20 日活动');
    expect(reply).toMatchObject({ displayTimeText: '2 分钟前', excerpt: '请留意 7 月 18 日的活动。' });
    expect(reply.createdAt).toBe(expected);
    const renamed = await read('<span title="2024-02-03 10:00:00 +08:00">6 月 23 日活动</span>');
    expect(renamed.id).toBe(reply.id);
    expect(renamed.createdAt).toBe(expected);
  });

  it('preserves each V2EX activity row without inventing floors from topic reply counts', async () => {
    const profile = v2exProfile();
    let currentReplyCount = 7;
    let prefix = '';
    const row = (content: string, shell = 'inner') => `
      <div class="dock_area"><div class="fr"><span class="fade">1 天前</span></div>
        回复了 alice 创建的主题 › 分享创造 › <a href="/t/123#reply${currentReplyCount}">主题</a>
      </div>
      <div class="${shell}"><div class="reply_content">${content}</div></div>`;
    // Origin member activity has repeated topic-count links and no reply entity ID, even for distinct rows.
    const fetcher = vi.fn(
      async (input: string) =>
        new Response(
          input.includes('?p=2')
            ? row('下一页', 'cell')
            : prefix + row('相同正文') + row('相同正文') + row('不同正文', 'cell')
        )
    );
    const read = (cursor?: string) => getUserReplies({ source: 'v2ex', profile, cursor, fetcher });
    const first = await read();
    const second = await read('2');
    const firstReplies = first.items || [];
    const secondReplies = second.items || [];
    expect(new Set([...firstReplies, ...secondReplies].map((reply) => reply.id)).size).toBe(4);
    expect(firstReplies.map((reply) => reply.excerpt)).toEqual(['相同正文', '相同正文', '不同正文']);
    expect(secondReplies.map((reply) => reply.excerpt)).toEqual(['下一页']);
    expect(firstReplies.every((reply) => reply.floor === undefined)).toBe(true);
    expect(
      firstReplies.every((reply) => reply.topicId === '123' && reply.topicUrl === 'https://www.v2ex.com/t/123')
    ).toBe(true);
    expect(firstReplies.every((reply) => reply.id.length < 100)).toBe(true);
    currentReplyCount = 9;
    prefix = row('新插入的不同正文');
    const refreshed = await read();
    const refreshedReplies = refreshed.items || [];
    expect(refreshedReplies.slice(1).map((reply) => reply.id)).toEqual(firstReplies.map((reply) => reply.id));
    expect(firstReplies.map((reply) => reply.id)).not.toContain(refreshedReplies[0]?.id);
  });

  it.each(['topics', 'replies'] as const)('follows only the current V2EX member %s paginator', async (lane) => {
    const profile = v2exProfile('user2026');
    const path = `${profile.url}/${lane}`;
    const fetcher = vi.fn(async (input: string) => {
      expect([path, `${path}?p=2`]).toContain(input);
      return new Response(`
        <div class="cell item"><a class="topic-link" href="/t/123">主题</a></div>
        <div class="dock_area">9 月 20 日回复了 alice 创建的主题 › <a href="/t/123#reply5">主题</a></div>
        <div class="reply_content"><a href="?p=99">正文引用</a></div>
        <div class="ps_container">
          <a href="?p=1">1</a>
          ${input === path ? `<a href="/member/user2026/${lane}?p=2">2</a>` : ''}
          <a href="https://example.org/manual?p=3">外站</a>
          <a href="/member/other/${lane}?p=4">另一用户</a>
          <a href="/member/user2026/${lane === 'topics' ? 'replies' : 'topics'}?p=5">另一活动</a>
          <a href="?p=6&p=7">重复参数</a>
          <a href="?p=8junk">非法页码</a>
        </div>
      `);
    });
    const read = (cursor?: string | null) =>
      lane === 'topics'
        ? getUserTopics({ source: 'v2ex', profile, cursor, fetcher })
        : getUserReplies({ source: 'v2ex', profile, cursor, fetcher });
    const first = await read();
    expect(first.nextCursor).toBe('2');
    const second = await read('2');
    expect(second.nextCursor).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  function readActivity(html: string) {
    return getUserReplies({ source: 'v2ex', profile: v2exProfile('alice'), fetcher: async () => new Response(html) });
  }

  function withActivityClock(run: () => Promise<void>) {
    return withPreservedTz(async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        await run();
      } finally {
        vi.useRealTimers();
      }
    });
  }

  it('keeps yearless V2EX activity stable across device timezones', async () =>
    withActivityClock(async () => {
      const html = [
        '<div class="dock_area">1 月 1 日回复了 bob 创建的主题 › 分享创造 › <a href="/t/201#reply3">新年主题</a></div>',
        '<div class="inner"><div class="reply_content">新年第一条</div></div>',
        '<div class="dock_area">12 月 31 日回复了 carol 创建的主题 › 问与答 › <a href="/t/200#reply9">跨年主题</a></div>',
        '<div class="cell"><div class="reply_content">去年最后一条</div></div>'
      ].join('');
      const idsByTimeZone: string[][] = [];
      vi.setSystemTime(new Date('2025-12-31T16:30:00Z'));
      for (const timeZone of ['Asia/Shanghai', 'UTC', 'America/Los_Angeles']) {
        process.env.TZ = timeZone;
        const replies = (await readActivity(html)).items;
        expect(
          replies.map((reply) => ({
            topicId: reply.topicId,
            createdAt: reply.createdAt,
            displayTimeText: reply.displayTimeText,
            excerpt: reply.excerpt
          })),
          `device TZ=${timeZone}`
        ).toEqual([
          { topicId: '201', createdAt: undefined, displayTimeText: '1 月 1 日', excerpt: '新年第一条' },
          { topicId: '200', createdAt: undefined, displayTimeText: '12 月 31 日', excerpt: '去年最后一条' }
        ]);
        idsByTimeZone.push(replies.map((reply) => reply.id));
      }
      expect(idsByTimeZone[1]).toEqual(idsByTimeZone[0]);
      expect(idsByTimeZone[2]).toEqual(idsByTimeZone[0]);
    }));

  it('keeps yearless activity dates unknown at month-end and during leap years', async () =>
    withActivityClock(async () => {
      const row = (dateLabel: string, topicId: number, body: string) =>
        `<div class="dock_area">${dateLabel}回复了 bob 创建的主题 › 分享创造 › <a href="/t/${topicId}#reply2">主题 ${topicId}</a></div>` +
        `<div class="inner"><div class="reply_content">${body}</div></div>`;
      const readAt = (iso: string, html: string) => {
        vi.setSystemTime(new Date(iso));
        return readActivity(html);
      };
      process.env.TZ = 'America/Los_Angeles';

      // Normal month-end across UTC+8 midnight (2026-06-01 00:30 UTC+8, still 2026-05-31 in Los Angeles).
      const monthEnd = await readAt(
        '2026-05-31T16:30:00Z',
        row('6 月 1 日', 301, '月初') + row('5 月 31 日', 302, '月末') + row('6 月 2 日', 303, '去年明日')
      );
      expect(monthEnd.items?.map((reply) => [reply.topicId, reply.createdAt])).toEqual([
        ['301', undefined],
        ['302', undefined],
        ['303', undefined]
      ]);

      // Leap day on 2024-02-29 00:30 UTC+8 (still 2024-02-28 in Los Angeles).
      const onLeapDay = await readAt(
        '2024-02-28T16:30:00Z',
        row('2 月 29 日', 401, '闰日') + row('3 月 1 日', 402, '去年三月')
      );
      expect(onLeapDay.items?.map((reply) => [reply.topicId, reply.createdAt])).toEqual([
        ['401', undefined],
        ['402', undefined]
      ]);

      // Reading in Jan 2025 sees previous leap year's Feb 29.
      const previousLeapDay = await readAt('2025-01-15T00:00:00Z', row('2 月 29 日', 403, '去年闰日'));
      expect(previousLeapDay.items.map(({ topicId, createdAt }) => [topicId, createdAt])).toEqual([['403', undefined]]);

      const january = await readAt('2026-01-03T12:00:00Z', row('12 月 28 日', 123, '回复'));
      expect(january.items.map(({ displayTimeText, createdAt }) => [displayTimeText, createdAt])).toEqual([
        ['12 月 28 日', undefined]
      ]);

      const invalidDates = await readAt(
        '2025-03-01T00:00:00Z',
        row('2 月 29 日', 501, '平年闰日') +
          row('2 月 30 日', 502, '二月三十') +
          row('4 月 31 日', 503, '四月三十一') +
          row('13 月 1 日', 504, '十三月') +
          row('0 月 10 日', 505, '零月') +
          row('1 月 0 日', 506, '零日') +
          row('3 天前', 507, '相对时间')
      );
      const invalidReplies = invalidDates.items || [];
      expect(invalidReplies.map((reply) => reply.topicId)).toEqual(['501', '502', '503', '504', '505', '506', '507']);
      expect(invalidReplies.every((reply) => reply.createdAt === undefined)).toBe(true);
      expect(new Set(invalidReplies.map((reply) => reply.id)).size).toBe(7);
    }));

  it('keeps identical V2EX activity rows distinct and stable across the year boundary', () =>
    withActivityClock(async () => {
      process.env.TZ = 'Asia/Shanghai';
      const row =
        '<div class="dock_area">1 月 1 日回复了 bob 创建的主题 › 分享创造 › <a href="/t/601#reply1">同页第一条</a></div>' +
        '<div class="inner"><div class="reply_content">相同内容</div></div>';
      const ids = async (time: string) => {
        vi.setSystemTime(new Date(time));
        const { items } = await readActivity(row + row);
        expect(items.map((reply) => reply.createdAt)).toEqual([undefined, undefined]);
        return items.map((reply) => reply.id);
      };
      const before = await ids('2025-12-31T15:59:59.999Z');
      expect(before[0]).not.toBe(before[1]);
      expect(await ids('2025-12-31T16:00:00.001Z')).toEqual(before);
    }));

  it('preserves same-text V2EX replies across pages and deduplicates a repeated reply with an original anchor', async () => {
    const profile = v2exProfile();
    const row = (date: string, anchor: string) =>
      `<div class="dock_area">${date}回复了 bob 创建的主题 › <a href="/t/601${anchor}">主题</a></div><div class="reply_content">相同内容</div>`;
    const pageOne =
      row('2026 年 12 月 5 日', '#reply10') +
      row('2 天前', '#r_701') +
      '<div class="ps_container"><a href="?p=2">2</a></div>';
    const pageTwo = row('2026 年 12 月 4 日', '#reply10') + row('2 天前', '?p=2#r_701') + row('2 天前', '#r_702');
    const fetcher = async (url: string) => new Response(new URL(url).searchParams.has('p') ? pageTwo : pageOne);
    const read = (cursor?: string) => getUserReplies({ source: 'v2ex', profile, cursor, fetcher });
    const first = await read();
    const second = await read(first.nextCursor ?? undefined);
    const firstIds = first.items?.map((reply) => reply.id) ?? [];
    const secondIds = second.items?.map((reply) => reply.id) ?? [];
    expect(first.nextCursor).toBe('2');
    expect(firstIds[0]).not.toBe(secondIds[0]);
    expect(firstIds[1]).toBe('601:reply:701');
    expect(secondIds.slice(1)).toEqual(['601:reply:701', '601:reply:702']);
    expect(new Set([...firstIds, ...secondIds]).size).toBe(4);
    expect((await read()).items?.map((reply) => reply.id)).toEqual(firstIds);
  });

  it('does not turn an authored V2EX reply link into a member activity cursor', async () => {
    const result = await getUserReplies({
      source: 'v2ex',
      profile: v2exProfile(),
      cursor: '2',
      fetcher: async () =>
        new Response(`
        <div class="dock_area">9 月 20 日回复了 alice 创建的主题 › <a href="/t/123#reply5">主题</a></div>
        <div class="reply_content"><a href="https://example.org/manual?p=99">参考文档</a></div>
      `)
    });
    expect(result.items).toHaveLength(1);
    expect(result).toMatchObject({ nextCursor: null });
  });

  const users = {
    nodeseek: { source: 'nodeseek', id: '48872', username: '我是ikun' },
    linuxdo: { source: 'linuxdo', id: 'alice', username: 'alice' },
    v2ex: { source: 'v2ex', id: 'neo', username: 'neo' },
    yaohuo: { source: 'yaohuo', id: '7', username: '火友' }
  } as const;
  const activityResponses: Record<string, object | string> = {
    'https://www.nodeseek.com/api/account/getInfo/48872?readme=1': {
      success: true,
      detail: { member_name: '我是ikun', member_id: 48872, rank: 6, avatar: '/avatar/48872.png' }
    },
    'https://www.nodeseek.com/api/content/list-discussions?page=1&uid=48872': {
      success: true,
      discussions: [{ post_id: 101, title: 'NodeSeek topic', rank: 0, tag_name: 'daily', tag_cn_text: '日常' }]
    },
    'https://www.nodeseek.com/api/content/list-comments?page=1&uid=48872': {
      success: true,
      comments: [{ post_id: 101, title: 'NodeSeek topic', floor_id: 2, text: 'Reply' }]
    },
    'https://linux.do/u/alice/summary.json': {
      user_summary: { user: { id: 7, username: 'alice', name: 'Alice' }, topic_count: 1, post_count: 8 },
      users: [{ id: 7, username: 'alice', trust_level: 2 }]
    },
    'https://linux.do/topics/created-by/alice.json?page=0&per_page=30': {
      topic_list: {
        topics: [
          { id: 42, title: 'linux topic', slug: 'linux-topic', created_at: '2026-05-20T00:00:00.000Z', posts_count: 1 }
        ]
      }
    },
    'https://linux.do/user_actions.json?filter=5&limit=31&offset=0&username=alice': {
      user_actions: [
        {
          excerpt: 'Reply',
          created_at: '2026-05-20T01:00:00.000Z',
          slug: 'linux-topic',
          topic_id: 42,
          post_number: 3,
          post_id: 1003,
          title: 'linux topic',
          category_id: 1
        }
      ]
    },
    'https://linux.do/site.json': { categories: [{ id: 1, name: '技术' }] },
    'https://www.v2ex.com/api/members/show.json?username=neo': {
      id: 9,
      username: 'neo',
      pro: 1,
      avatar_large: '//cdn.v2ex.com/avatar.png'
    },
    'https://www.v2ex.com/member/neo/topics':
      '<div class="cell item"><a class="topic-link" href="/t/121#reply0">V2EX topic</a><a class="node" href="/go/create">分享创造</a></div>',
    'https://www.v2ex.com/member/neo/replies':
      '<div class="dock_area">5 月 20 日回复了 alice 创建的主题 › 分享创造 › <a href="/t/121#reply4">V2EX topic</a></div>',
    'https://www.yaohuo.me/bbs/userinfo.aspx?siteid=1000&touserid=7':
      '<div class="content">昵称:火友<br/>1万妖晶2级等级7年注册时长<br/>发帖:3<br/>回帖:9 <a href="/bbs/book_re_my.aspx?action=class&siteid=1000&classid=0&touserid=7">回复(9)</a></div>' +
      '<div class="uinfo-topics"><div class="listdata"><a href="/bbs-66.html?classid=177">妖火主题</a>/火友/阅1/2026-05-20 10:30</div></div>',
    'https://www.yaohuo.me/bbs/book_re_my.aspx?action=class&classid=0&siteid=1000&touserid=7':
      '<div>火友 (7) #2 妖火回复内容。 2026-05-20 10:30 <a href="/bbs-66.html">查看</a></div>'
  };
  const activityFetcher: Fetcher = async (input) => {
    const request = new URL(input);
    request.searchParams.sort();
    const body = activityResponses[request.href];
    if (!body) throw new Error(`Unexpected activity request: ${input}`);
    return typeof body === 'string' ? new Response(body) : jsonTextResponse(body);
  };

  it.each([
    [users.nodeseek, 'Lv6', '101', 2, 'https://www.nodeseek.com/post-101-1'],
    [users.linuxdo, 'Lv2', '42', 3, 'https://linux.do/t/linux-topic/42/3'],
    [users.v2ex, 'Pro', '121', undefined, 'https://www.v2ex.com/t/121#reply4'],
    [users.yaohuo, '2级', '66', 2, 'https://www.yaohuo.me/bbs-66.html']
  ] as const)(
    'preserves author and target in %j activity and reports failed reads',
    async (user, levelLabel, topicId, floor, url) => {
      const { source, id, username } = user;
      const profile = await getUserDetails({ ...user, fetcher: activityFetcher });
      expect(profile).toMatchObject({ source, id, username, levelLabel });
      const options = { source, profile, fetcher: activityFetcher };
      const topics = await getUserTopics(options);
      const replies = await getUserReplies(options);
      const author = {
        source,
        authorId: id,
        author: source === 'linuxdo' ? 'Alice' : username,
        authorUrl: profile.url
      };
      expect(topics.items).toMatchObject([{ ...author, id: topicId }]);
      expect(replies.items).toMatchObject([{ ...author, topicId, url }]);
      expect(replies.items[0].floor).toBe(floor);
      if (source === 'linuxdo') expect(replies.items[0]).toMatchObject({ categoryId: '1', category: '技术' });
      expect(sourceDiagnosticSummary(replies)).toMatchObject({ partialErrorCount: 0 });

      const failed = async () => new Response('activity unavailable', { status: 503 });
      await expect(getUserReplies({ source, profile, fetcher: failed })).rejects.toThrow('HTTP 503');
    }
  );

  function linuxDoUserFetcher(topics: readonly unknown[], user: object = { id: 7, username: 'alice', name: 'Alice' }) {
    return (input: string) => {
      if (input.includes('linux.do/u/alice/summary.json')) return jsonTextResponse({ user_summary: { user }, topics });
      if (input.includes('linux.do/topics/created-by/alice.json?page=0&per_page=30')) {
        return jsonTextResponse({ topic_list: { topics } });
      }
      throw new Error(`unexpected ${input}`);
    };
  }

  it('keeps yaohuo user profile names out of activity text and reads the real post list', async () => {
    const fetcher = vi.fn(async (input: string) => {
      if (input === 'https://www.yaohuo.me/bbs/userinfo.aspx?touserid=36925&siteid=1000') {
        return new Response(`
          <div class="content">用户:369256小时前正在论坛查询标题:醒图7小时前<a href="/bbs/book_list_log.aspx?action=my&siteid=1000&classid=0&touserid=36925&page=2">查看更多动态</a>人气值4,443空间人气6今日人气留言板</div>
          <div class="content"><b>昵称:</b>李慕婉o<br/><a href="/bbs/book_list.aspx?action=search&siteid=1000&classid=0&key=36925&type=pub">贴子(1659)</a>.<a href="/bbs/book_re_my.aspx?action=class&siteid=1000&classid=0&touserid=36925">回复(222)</a></div>
        `);
      }
      if (input === 'https://www.yaohuo.me/bbs/book_list.aspx?action=search&siteid=1000&classid=0&key=36925&type=pub') {
        return new Response(`
          <div class="listdata"><a href="/bbs/book_view.aspx?siteid=1000&classid=201&id=1540797">Hypic醒图国际版 v8.7.0 免登录使用所有特权</a>/李慕婉o/阅1/2026-05-28 23:31</div>
          <div class="listdata"><a href="/bbs/book_view.aspx?siteid=1000&classid=201&id=1540798">第二个帖子</a>/李慕婉o/阅1/2026-05-28 23:32</div>
        `);
      }
      throw new Error(`unexpected ${input}`);
    });

    const profile = await readProfileTopics({ source: 'yaohuo', id: '36925', username: '李慕婉o', fetcher });

    expect(profile.displayName).toBe('李慕婉o');
    expect(profile.topicCount).toBe(1659);
    expect(profile.replyCount).toBe(222);
    expect(profile.topics[0]).toMatchObject({
      author: '李慕婉o'
    });
    expect(profile.topics.map((topic) => topic.id)).toEqual(['1540798', '1540797']);
    const calls = fetcher.mock.calls.map((call) => call[0]).join('\n');
    expect(calls).toContain(
      'https://www.yaohuo.me/bbs/book_list.aspx?action=search&siteid=1000&classid=0&key=36925&type=pub'
    );
    expect(calls).not.toContain('book_list_log.aspx');
  });

  it('reads yaohuo user topics from the current profile post link and keeps pagination', async () => {
    const postRows = (startId: number, titleOffset: number, datePrefix: string) =>
      Array.from({ length: 15 }, (_, index) => {
        const id = startId + index;
        const mm = String(index).padStart(2, '0');
        return `<li class="post-item" data-id="${id}"><a class="topic-link post-title" href="/bbs-${id}.html">妖火资源 ${titleOffset + index}</a>
          <div class="post-meta"><span class="post-stat"><span class="post-author">李慕婉o</span>
            <span class="post-count">/<a href="/bbs/book_re.aspx?siteid=1000&classid=201&id=${id}">0</a>回/1阅</span>
          </span><time class="post-time" title="2026-${datePrefix}:${mm}:00">${datePrefix}:${mm}</time></div>
        </li>`;
      }).join('');
    const firstRows = postRows(1540797, 0, '05-28 23');
    const secondRows = postRows(1540812, 15, '05-29 00');
    const fetcher = vi.fn(async (input: string) => {
      if (input === 'https://www.yaohuo.me/bbs/userinfo.aspx?touserid=36925&siteid=1000') {
        return new Response(`
          <div class="uinfo">
            <div class="username">李慕婉o</div>
            <a class="uinfo-stat posts" href="/bbs/book_list_search.aspx?action=search&key=36925&type=pub">
              <div class="label">帖子</div><div class="value">1659</div>
            </a>
            <a class="uinfo-stat replies" href="/bbs/book_re_my.aspx?action=class&siteid=1000&classid=0&touserid=36925">
              <div class="label">回复</div><div class="value">222</div>
            </a>
          </div>
          <div class="content">用户:369256小时前正在论坛查询标题:醒图7小时前<a href="/bbs/book_list_log.aspx?action=my&siteid=1000&classid=0&touserid=36925&page=2">查看更多动态</a></div>
        `);
      }
      if (input === 'https://www.yaohuo.me/bbs/book_list_search.aspx?action=search&key=36925&type=pub') {
        return new Response(`
          <div class="search-page post-page"><ul class="post-items">${firstRows}</ul></div>
          <a href="/bbs/book_list_search.aspx?action=search&siteid=1000&classid=0&type=pub&key=36925&getTotal=1659&page=2">下一页</a>
        `);
      }
      if (
        input ===
        'https://www.yaohuo.me/bbs/book_list_search.aspx?action=search&siteid=1000&classid=0&type=pub&key=36925&getTotal=1659&page=2'
      ) {
        return new Response(`
          <div class="search-page post-page"><ul class="post-items">${secondRows}</ul></div>
          <a href="/bbs/book_list_search.aspx?action=search&siteid=1000&classid=0&type=pub&key=36925&getTotal=1659&page=3">下一页</a>
        `);
      }
      throw new Error(`unexpected ${input}`);
    });

    const profile = await readProfileTopics({ source: 'yaohuo', id: '36925', username: '李慕婉o', fetcher });

    expect(profile.displayName).toBe('李慕婉o');
    expect(profile.topicCount).toBe(1659);
    expect(profile.replyCount).toBe(222);
    expect(profile.topics).toHaveLength(30);
    expect(profile.topics[0]).toMatchObject({ id: '1540826', author: '李慕婉o' });
    expect(profile).toMatchObject({
      nextTopicsCursor:
        'https://www.yaohuo.me/bbs/book_list_search.aspx?action=search&siteid=1000&classid=0&type=pub&key=36925&getTotal=1659&page=3'
    });
    const calls = fetcher.mock.calls.map((call) => call[0]).join('\n');
    expect(calls).toContain('https://www.yaohuo.me/bbs/book_list_search.aspx?action=search&key=36925&type=pub');
    expect(calls).not.toContain('book_list_log.aspx');
  });

  it.each([
    { counts: [14, 15, 15, 2], total: 46 },
    { counts: [20, 20], total: 40 },
    { counts: [20, 20], overlap: 5, total: 35 },
    { counts: [29, 1], total: 30 },
    { counts: [29, 30], total: 59 },
    { counts: [15, 15, 15, 2], total: 47 }
  ])('retains $total distinct Yaohuo user topics across pages of $counts', async ({ counts, total, overlap = 0 }) => {
    let nextId = 1000000;
    const pages = counts.map((count, index) => {
      if (index) nextId -= overlap;
      const rows = Array.from({ length: count }, () => {
        const id = nextId++;
        return `<div class="listdata"><a href="/bbs/book_view.aspx?siteid=1000&classid=201&id=${id}">主题 ${id}</a>/火友/阅1/2026-05-28 23:00</div>`;
      }).join('');
      return (
        rows +
        (index + 1 < counts.length
          ? `<a href="/bbs/book_list_search.aspx?action=search&key=7&type=pub&page=${index + 2}">下一页</a>`
          : '')
      );
    });
    const fetcher = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname.endsWith('/userinfo.aspx'))
        return new Response(
          '<div class="uinfo"><a class="uinfo-stat posts" href="/bbs/book_list_search.aspx?action=search&key=7&type=pub"><div class="label">帖子</div><div class="value">100</div></a></div>'
        );
      const page = Number(url.searchParams.get('page') || 1);
      if (!pages[page - 1]) throw new Error(`Unexpected page ${page}`);
      return new Response(pages[page - 1]);
    });
    const ids: string[] = [];
    let cursor: string | null = null;
    do {
      const page = await getUserTopics({ source: 'yaohuo', profile: yaohuoCursorUser, cursor, fetcher });
      ids.push(...page.items.map(({ id }) => id));
      cursor = page.nextCursor || null;
      expect(fetcher.mock.calls.length).toBeLessThanOrEqual(counts.length + 1);
    } while (cursor);
    expect(ids.toSorted()).toEqual(Array.from({ length: total }, (_, index) => String(1000000 + index)));
    expect(fetcher).toHaveBeenCalledTimes(counts.length + 1);
  });

  it('does not send yaohuo cookies to an off-site user topic cursor', async () => {
    const fetcher = vi.fn(async () => new Response(''));

    await expect(
      getUserTopics({
        source: 'yaohuo',
        profile: yaohuoCursorUser,
        fetcher,
        cursor: 'https://evil.example/bbs/book_list.aspx?page=2'
      })
    ).rejects.toThrow('妖火链接不属于 www.yaohuo.me');

    expect(fetcher).not.toHaveBeenCalled();
  });

  it('falls back to the V2EX member Atom feed when the public member page has no topic links', async () => {
    const fetcher = vi.fn(async (input: string) => {
      if (input.includes('v2ex.com/api/members/show.json')) {
        return jsonTextResponse({
          id: 683966,
          username: 'haonanaaaaaa',
          avatar_large: 'https://cdn.v2ex.com/avatar.png'
        });
      }
      if (input === 'https://www.v2ex.com/member/haonanaaaaaa/topics') {
        return new Response('<h1>haonanaaaaaa</h1>');
      }
      if (input === 'https://www.v2ex.com/feed/member/haonanaaaaaa.xml') {
        return new Response(
          `<?xml version="1.0" encoding="utf-8"?>
          <feed xmlns="http://www.w3.org/2005/Atom">
            <entry>
              <title>[调查] 大家都用的什么代理软件</title>
              <link rel="alternate" type="text/html" href="https://www.v2ex.com/t/1214608#reply177" />
              <published>2026-05-22T02:02:38Z</published>
              <updated>2026-05-23T19:31:33Z</updated>
              <author><name>haonanaaaaaa</name><uri>https://www.v2ex.com/member/haonanaaaaaa</uri></author>
              <content type="html">&lt;p&gt;代理软件讨论&lt;/p&gt;</content>
            </entry>
            <entry>
              <title>[程序员] Gemini 要重新做教育认证了</title>
              <link rel="alternate" type="text/html" href="https://www.v2ex.com/t/1212849#reply55" />
              <published>2026-05-15T01:02:35Z</published>
              <updated>2026-05-21T01:39:01Z</updated>
              <author><name>haonanaaaaaa</name><uri>https://www.v2ex.com/member/haonanaaaaaa</uri></author>
              <content type="html">&lt;p&gt;教育认证提醒&lt;/p&gt;</content>
            </entry>
          </feed>`,
          {
            headers: { 'content-type': 'application/atom+xml' }
          }
        );
      }
      throw new Error(`unexpected ${input}`);
    });

    const profile = await readProfileTopics({ source: 'v2ex', id: 'haonanaaaaaa', username: 'haonanaaaaaa', fetcher });

    expect(profile.topics.map((topic) => topic.id)).toEqual(['1214608', '1212849']);
    expect(profile.topics[0]).toMatchObject({
      category: '调查',
      title: '大家都用的什么代理软件',
      excerpt: '代理软件讨论'
    });
    expect(fetcher.mock.calls.map((call) => call[0])).toContain('https://www.v2ex.com/feed/member/haonanaaaaaa.xml');
  });

  it('orders all user profile topic lists by created time newest first', async () => {
    const linuxTopics = [
      {
        id: 41,
        title: 'linux older',
        slug: 'linux-older',
        created_at: '2026-05-20T00:00:00.000Z',
        bumped_at: '2026-05-23T00:00:00.000Z',
        posts_count: 2
      },
      { id: 42, title: 'linux newer', slug: 'linux-newer', created_at: '2026-05-22T00:00:00.000Z', posts_count: 1 }
    ];
    const nodeSeek = nodeSeekUserFetcher([
      { post_id: 101, title: 'NodeSeek older', time: { createdDate: '2026-05-20T00:00:00.000Z' } },
      { post_id: 102, title: 'NodeSeek newer', time: { createdDate: '2026-05-22T00:00:00.000Z' } }
    ]);
    const linux = linuxDoUserFetcher(linuxTopics);
    const fetcher = vi.fn(async (input: string) => {
      if (input.includes('nodeseek.com')) return nodeSeek(input);
      if (input.includes('linux.do')) return linux(input);
      if (input.includes('v2ex.com/api/members/show.json')) {
        return jsonTextResponse({ id: 9, username: 'neo' });
      }
      if (input === 'https://www.v2ex.com/member/neo/topics') {
        return new Response(`
          <div class="cell item">
            <span class="item_title"><a class="topic-link" href="/t/121#reply0">V2EX older</a></span>
            <span class="topic_info"><a class="node" href="/go/create">分享创造</a> · <strong><a href="/member/neo">neo</a></strong> · <span title="2026-05-20 10:00:00 +08:00">older</span></span>
          </div>
          <div class="cell item">
            <span class="item_title"><a class="topic-link" href="/t/122#reply0">V2EX newer</a></span>
            <span class="topic_info"><a class="node" href="/go/create">分享创造</a> · <strong><a href="/member/neo">neo</a></strong> · <span title="2026-05-22 10:00:00 +08:00">newer</span></span>
          </div>
        `);
      }
      if (input.includes('yaohuo.me')) {
        return new Response(`
          <div class="content">昵称:火友<br/>发帖:3<br/>回帖:9</div>
          <div class="uinfo-topics"><div class="listdata"><a href="/bbs-66.html?classid=177">妖火 older</a>/火友/阅1/2026-05-20 10:00</div>
          <div class="listdata"><a href="/bbs-67.html?classid=177">妖火 newer</a>/火友/阅1/2026-05-22 10:00</div></div>
        `);
      }
      throw new Error(`unexpected ${input}`);
    });

    const expected = { nodeseek: ['102', '101'], linuxdo: ['42', '41'], v2ex: ['122', '121'], yaohuo: ['67', '66'] };
    for (const user of Object.values(users)) {
      const profile = await readProfileTopics({ ...user, fetcher });
      expect(profile.topics.map((topic) => topic.id)).toEqual(expected[user.source]);
    }
  });

  it('keeps untimed NodeSeek profile reads free of vote-only headers', async () => {
    const fetcher = nodeSeekUserFetcher([{ post_id: 101, title: 'NodeSeek topic', rank: 0 }]);

    const nodeseek = await readProfileTopics({ ...users.nodeseek, fetcher });
    const calls = fetcher.mock.calls.map((call) => call[0]).join('\n');

    expect(nodeseek.topics[0]).toMatchObject({ id: '101' });
    expect(nodeseek.topics[0].createdAt).toBe('');
    expect(nodeseek.topics[0].lastReplyAt).toBeUndefined();
    expectExcludes(calls, 'nodeseek.com/post-101-1', 'list-comments');
    expect(fetcher.mock.calls.every(([, init]) => new Headers(init?.headers).get('x-dynamic-sign') === null)).toBe(
      true
    );
  });

  it('reads NodeSeek user profile JSON when hidden WebView wraps it in an HTML document', async () => {
    const fetcher = vi.fn(async (input: string) => {
      if (input.includes('nodeseek.com/api/account/getInfo/15105?readme=1')) {
        return new Response(
          '<html><body><pre>{"success":true,"detail":{"member_name":"Bugs","member_id":15105}}</pre></body></html>',
          { headers: { 'content-type': 'text/html' } }
        );
      }
      if (input.includes('nodeseek.com/api/content/list-discussions?uid=15105&page=1')) {
        return new Response(
          '<html><body>{"success":true,"discussions":[{"post_id":746779,"title":"NodeSeek topic","time":{"createdDate":"2026-05-25T03:34:00.000Z"}}]}</body></html>',
          { headers: { 'content-type': 'text/html' } }
        );
      }
      throw new Error(`unexpected ${input}`);
    });

    const nodeseek = await readProfileTopics({ source: 'nodeseek', id: '15105', username: 'Bugs', fetcher });

    expect(nodeseek).toMatchObject({ source: 'nodeseek', id: '15105', username: 'Bugs' });
    expect(nodeseek.topics[0]).toMatchObject({ id: '746779', createdAt: '2026-05-25T03:34:00.000Z' });
  });

  it('reads NodeSeek user profile post times directly from nested discussion time', async () => {
    const fetcher = nodeSeekUserFetcher([
      { post_id: 101, title: 'NodeSeek topic', rank: 0, time: { createdDate: '2026-05-22T16:06:25.000Z' } }
    ]);

    const nodeseek = await readProfileTopics({ ...users.nodeseek, fetcher });
    const calls = fetcher.mock.calls.map((call) => call[0]).join('\n');

    expect(nodeseek.topics[0]).toMatchObject({ id: '101', createdAt: '2026-05-22T16:06:25.000Z' });
    expect(nodeseek.topics[0].lastReplyAt).toBeUndefined();
    expectExcludes(calls, 'nodeseek.com/post-101-1', 'list-comments');
  });

  it('sorts timed NodeSeek user profile posts while preserving untimed post order', async () => {
    const fetcher = nodeSeekUserFetcher([
      { post_id: 101, title: 'NodeSeek older', time: { createdDate: '2026-05-20T00:00:00.000Z' } },
      { post_id: 102, title: 'NodeSeek untimed first' },
      { post_id: 103, title: 'NodeSeek newer', time: { createdDate: '2026-05-22T00:00:00.000Z' } },
      { post_id: 104, title: 'NodeSeek untimed second' }
    ]);

    const nodeseek = await readProfileTopics({ ...users.nodeseek, fetcher });

    expect(nodeseek.topics.map((topic) => topic.id)).toEqual(['103', '101', '102', '104']);
    expect(nodeseek.topics.slice(2).map((topic) => topic.createdAt)).toEqual(['', '']);
  });

  it('maps linux.do user profile topic categories through site categories', async () => {
    const linuxTopics = [
      {
        id: 42,
        title: 'linux topic',
        slug: 'linux-topic',
        category_id: 4,
        created_at: '2026-05-20T00:00:00.000Z',
        posts_count: 1
      }
    ];
    const linux = linuxDoUserFetcher(linuxTopics);
    const fetcher = vi.fn(async (input: string) => {
      if (input.includes('linux.do/site.json')) return jsonTextResponse({ categories: [{ id: 4, name: '开发调优' }] });
      return linux(input);
    });

    const linuxdo = await readProfileTopics({ source: 'linuxdo', id: 'alice', username: 'alice', fetcher });

    expect(linuxdo.topics[0]).toMatchObject({ categoryId: '4', category: '开发调优' });
    expect(fetcher.mock.calls.map((call) => call[0]).join('\n')).toContain('https://linux.do/site.json');
  });
});
