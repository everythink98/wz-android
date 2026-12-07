import { describe, expect, it, vi } from 'vitest';

vi.mock('expo-secure-store', () => ({
  getItemAsync: vi.fn(async () => null),
  setItemAsync: vi.fn(async () => undefined),
  deleteItemAsync: vi.fn(async () => undefined)
}));

import { getUserDetails, getUserTopics, getUserReplies, type UserReadOptions } from './sourceRead';
import type { UserDetails } from '@/domain/forum/models';

it('keeps Yaohuo user reads on the document transport with typed ordinary HTTP errors', async () => {
  const fetcher = vi.fn(async (_url: string, init?: RequestInit) => {
    expect(new Headers(init?.headers).get('user-agent')).toBeTruthy();
    return new Response('站点暂时不可用', { status: 503 });
  });
  await expect(getUserDetails({ source: 'yaohuo', id: '7', fetcher })).rejects.toMatchObject({ status: 503 });
});
type UserFixtureOptions = UserReadOptions & { cursor?: string | null };
async function readProfileTopics(options: UserFixtureOptions) {
  const profile = await getUserDetails(options);
  const topics = await getUserTopics({ ...options, profile });
  return mergeSourceDiagnosticSummaries(
    { ...profile, ...topics },
    sourceDiagnosticSummary(profile)?.parserVariant || 'api-user',
    [profile, topics]
  );
}
async function readProfileAll(options: UserFixtureOptions) {
  const profile = await readProfileTopics(options);
  const replies = await getUserReplies({ ...options, profile });
  return mergeSourceDiagnosticSummaries(
    { ...profile, ...replies },
    sourceDiagnosticSummary(profile)?.parserVariant || 'api-user',
    [profile, replies]
  );
}
async function readProfileReplies(options: UserFixtureOptions) {
  const profile = await getUserDetails(options);
  return getUserReplies({ ...options, profile });
}
const yaohuoCursorUser: UserDetails = {
  source: 'yaohuo',
  id: '7',
  username: '火友',
  url: 'https://www.yaohuo.me/bbs/userinfo.aspx?touserid=7'
};
import {
  sourceDiagnosticSummary,
  mergeSourceDiagnosticSummaries
} from '@/platform/diagnostics/sourceDiagnosticSummary';

it('loads the page advertised by a LinuxDo member topic list and stops at a repeated page', async () => {
  const profile: UserDetails = { source: 'linuxdo', id: 'alice', username: 'alice', url: 'https://linux.do/u/alice' };
  const pages: string[] = [];
  const fetcher = async (input: string) => {
    const url = new URL(input);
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
  expect(first).toMatchObject({ hasMoreTopics: true, nextTopicsCursor: '3' });
  const last = await getUserTopics({ source: 'linuxdo', profile, cursor: first.nextTopicsCursor, fetcher });
  expect(last).toMatchObject({ topics: [{ id: '43' }], hasMoreTopics: false, nextTopicsCursor: null });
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
      expect(result.topics).toHaveLength(mode === 'initial' ? 10 : 1);
      expect(result.hasMoreTopics).toBe(true);
      expect(new URL(result.nextTopicsCursor!).searchParams.get('page')).toBe(mode === 'initial' ? '11' : '8');
    }
  );

  it('deduplicates repeated topics and stops when a resolved page returns to a visited continuation', async () => {
    const fetcher = vi.fn(async (input: string) => {
      if (new URL(input).pathname === '/bbs/userinfo.aspx') return new Response(profile);
      const response = new Response(row(101) + `<a href="${listUrl}&page=2">下一页</a>`);
      Object.defineProperty(response, 'url', { value: listUrl });
      return response;
    });
    const result = await getUserTopics({ source: 'yaohuo', profile: yaohuoCursorUser, fetcher });
    expect(result.topics.map((topic) => topic.id)).toEqual(['101']);
    expect(fetcher.mock.calls.filter(([url]) => new URL(url).pathname === '/bbs/book_list.aspx')).toHaveLength(2);
    expect(sourceDiagnosticSummary(result)).toMatchObject({ hasRepeatedCursor: true });
    expect(result.nextTopicsCursor).toBeNull();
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
    expect(result).toMatchObject({ topics: [{ id: '701' }], hasMoreTopics: false, nextTopicsCursor: null });
  });

  it('rejects a reply page redirected to a different user', async () => {
    const cursor = 'https://www.yaohuo.me/bbs/book_re_my.aspx?action=class&touserid=7&page=2';
    const fetcher = vi.fn(async () => {
      const response = new Response(
        '<div>另一位火友 (8) #2 妖火回复内容。 2026-05-20 10:30 <a href="/bbs-66.html">查看</a></div>'
      );
      Object.defineProperty(response, 'url', { value: cursor.replace('touserid=7', 'touserid=8') });
      return response;
    });

    await expect(getUserReplies({ source: 'yaohuo', profile: yaohuoCursorUser, cursor, fetcher })).rejects.toThrow(
      '妖火活动页与当前用户不匹配'
    );
  });

  it('ends a redirected user reply cursor without appending the previous page twice', async () => {
    const cursor = 'https://www.yaohuo.me/bbs/book_re_my.aspx?action=class&touserid=7&page=2';
    const fetcher = vi.fn(async () => {
      const response = new Response(
        '<div>火友 (7) #2 妖火回复内容。 2026-05-20 10:30 <a href="/bbs-66.html">查看</a></div><a href="' +
          cursor +
          '">下一页</a>'
      );
      Object.defineProperty(response, 'url', { value: cursor.replace('page=2', 'page=1') });
      return response;
    });
    const result = await getUserReplies({ source: 'yaohuo', profile: yaohuoCursorUser, cursor, fetcher });
    expect(result).toMatchObject({ replies: [], hasMoreReplies: false, nextRepliesCursor: null });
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

    expect(result).toMatchObject({ topics: [{ id: '701' }], nextTopicsCursor: listUrl + '&PAGE=11' });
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
    const profile: UserDetails = { source: 'v2ex', id: 'neo', username: 'neo', url: 'https://www.v2ex.com/member/neo' };
    const result = await getUserTopics({ source: 'v2ex', profile, fetcher });

    expect(result.topics).toMatchObject([{ id: '123', excerpt }]);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('attempts the V2EX Atom fallback only once when HTML fails and the feed is empty', async () => {
    const failure = new Error('HTML unavailable');
    const fetcher = vi.fn(async (url: string) => {
      if (url.endsWith('/member/neo/topics')) throw failure;
      if (url.endsWith('/feed/member/neo.xml')) return new Response('');
      throw new Error(`Unexpected fixture request: ${url}`);
    });
    const profile: UserDetails = { source: 'v2ex', id: 'neo', username: 'neo', url: 'https://www.v2ex.com/member/neo' };
    const result = await getUserTopics({ source: 'v2ex', profile, fetcher });
    expect(result).toMatchObject({ topics: [], hasMoreTopics: false, nextTopicsCursor: null });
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
    const profile: UserDetails = { source: 'v2ex', id: 'neo', username: 'neo', url: 'https://www.v2ex.com/member/neo' };
    await expect(getUserTopics({ source: 'v2ex', profile, cursor: '2', fetcher })).rejects.toBe(failure);
    expect(fetcher).toHaveBeenCalledExactlyOnceWith('https://www.v2ex.com/member/neo/topics?p=2', expect.anything());
  });

  it('retains an empty V2EX HTML page and its continuation when the optional Atom fallback fails', async () => {
    const fetcher = vi.fn(async (url: string) => {
      if (url.endsWith('/member/neo/topics'))
        return new Response('<div class="ps_container"><a href="/member/neo/topics?p=2">下一页</a></div>');
      if (url.endsWith('/feed/member/neo.xml')) throw new Error('optional feed unavailable');
      throw new Error(`Unexpected fixture request: ${url}`);
    });
    const profile: UserDetails = { source: 'v2ex', id: 'neo', username: 'neo', url: 'https://www.v2ex.com/member/neo' };
    const result = await getUserTopics({ source: 'v2ex', profile, fetcher });
    expect(result).toMatchObject({ topics: [], hasMoreTopics: true, nextTopicsCursor: '2' });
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

  it('ignores a V2EX topic title date when the reply activity says it was minutes ago', async () => {
    const profile: UserDetails = { source: 'v2ex', id: 'neo', username: 'neo', url: 'https://www.v2ex.com/member/neo' };
    const read = (title: string) =>
      getUserReplies({
        source: 'v2ex',
        profile,
        fetcher: async () =>
          new Response(
            `<div class="dock_area">2 分钟前回复了 alice 创建的主题 › <a href="/t/123#reply5">${title}</a></div>` +
              '<div class="reply_content">请留意 7 月 18 日的活动。</div>'
          )
      });
    const reply = (await read('5 月 20 日活动')).replies?.[0];
    expect(reply).toMatchObject({ displayTimeText: '2 分钟前', excerpt: '请留意 7 月 18 日的活动。' });
    expect(reply?.createdAt).toBeUndefined();
    expect((await read('6 月 23 日活动')).replies?.[0]?.id).toBe(reply?.id);
  });

  it('preserves each V2EX activity row without inventing floors from topic reply counts', async () => {
    const profile: UserDetails = {
      source: 'v2ex',
      id: 'neo',
      username: 'neo',
      url: 'https://www.v2ex.com/member/neo'
    };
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
    const firstReplies = first.replies || [];
    const secondReplies = second.replies || [];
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
    const refreshedReplies = refreshed.replies || [];
    expect(refreshedReplies.slice(1).map((reply) => reply.id)).toEqual(firstReplies.map((reply) => reply.id));
    expect(firstReplies.map((reply) => reply.id)).not.toContain(refreshedReplies[0]?.id);
  });

  it.each(['topics', 'replies'] as const)('follows only the current V2EX member %s paginator', async (lane) => {
    const profile: UserDetails = {
      source: 'v2ex',
      id: 'user2026',
      username: 'user2026',
      url: 'https://www.v2ex.com/member/user2026'
    };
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
    expect(first).toMatchObject(
      lane === 'topics'
        ? { hasMoreTopics: true, nextTopicsCursor: '2' }
        : { hasMoreReplies: true, nextRepliesCursor: '2' }
    );
    const second = await read('2');
    expect(second).toMatchObject(
      lane === 'topics'
        ? { hasMoreTopics: false, nextTopicsCursor: null }
        : { hasMoreReplies: false, nextRepliesCursor: null }
    );
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('keeps yearless December activity as display text in January', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-01-03T12:00:00Z'));
      const result = await getUserReplies({
        source: 'v2ex',
        profile: { source: 'v2ex', id: 'alice', username: 'alice', url: 'https://www.v2ex.com/member/alice' },
        fetcher: async () =>
          new Response(
            '<div class="dock_area">12 月 28 日回复了 alice 创建的主题 › <a href="/t/123#reply5">主题</a></div><div class="reply_content">回复</div>'
          )
      });
      expect(result.replies?.[0]?.createdAt).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps yearless V2EX activity stable across device timezones', async () => {
    const profile: UserDetails = {
      source: 'v2ex',
      id: 'alice',
      username: 'alice',
      url: 'https://www.v2ex.com/member/alice'
    };
    const html = [
      '<div class="dock_area">1 月 1 日回复了 bob 创建的主题 › 分享创造 › <a href="/t/201#reply3">新年主题</a></div>',
      '<div class="inner"><div class="reply_content">新年第一条</div></div>',
      '<div class="dock_area">12 月 31 日回复了 carol 创建的主题 › 问与答 › <a href="/t/200#reply9">跨年主题</a></div>',
      '<div class="cell"><div class="reply_content">去年最后一条</div></div>'
    ].join('');
    const previousTz = process.env.TZ;
    const idsByTimeZone: string[][] = [];
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2025-12-31T16:30:00Z'));
      for (const timeZone of ['Asia/Shanghai', 'UTC', 'America/Los_Angeles']) {
        process.env.TZ = timeZone;
        const result = await getUserReplies({
          source: 'v2ex',
          profile,
          fetcher: async () => new Response(html)
        });
        const replies = result.replies || [];
        expect(
          replies.map((reply) => ({
            topicId: reply.topicId,
            createdAt: reply.createdAt,
            displayTimeText: reply.displayTimeText,
            excerpt: reply.excerpt
          })),
          `device TZ=${timeZone}`
        ).toEqual([
          {
            topicId: '201',
            createdAt: undefined,
            displayTimeText: '1 月 1 日',
            excerpt: '新年第一条'
          },
          {
            topicId: '200',
            createdAt: undefined,
            displayTimeText: '12 月 31 日',
            excerpt: '去年最后一条'
          }
        ]);
        idsByTimeZone.push(replies.map((reply) => reply.id));
      }
      expect(idsByTimeZone[1]).toEqual(idsByTimeZone[0]);
      expect(idsByTimeZone[2]).toEqual(idsByTimeZone[0]);
    } finally {
      vi.useRealTimers();
      if (previousTz === undefined) delete process.env.TZ;
      else process.env.TZ = previousTz;
    }
  });

  it('keeps yearless activity dates unknown at month-end and during leap years', async () => {
    const profile: UserDetails = {
      source: 'v2ex',
      id: 'alice',
      username: 'alice',
      url: 'https://www.v2ex.com/member/alice'
    };
    const row = (dateLabel: string, topicId: number, body: string) =>
      `<div class="dock_area">${dateLabel}回复了 bob 创建的主题 › 分享创造 › <a href="/t/${topicId}#reply2">主题 ${topicId}</a></div>` +
      `<div class="inner"><div class="reply_content">${body}</div></div>`;
    const previousTz = process.env.TZ;
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      process.env.TZ = 'America/Los_Angeles';

      // Normal month-end across UTC+8 midnight (2026-06-01 00:30 UTC+8, still 2026-05-31 in Los Angeles).
      vi.setSystemTime(new Date('2026-05-31T16:30:00Z'));
      const monthEnd = await getUserReplies({
        source: 'v2ex',
        profile,
        fetcher: async () =>
          new Response(
            row('6 月 1 日', 301, '月初') + row('5 月 31 日', 302, '月末') + row('6 月 2 日', 303, '去年明日')
          )
      });
      expect(monthEnd.replies?.map((reply) => [reply.topicId, reply.createdAt])).toEqual([
        ['301', undefined],
        ['302', undefined],
        ['303', undefined]
      ]);

      // Leap day on 2024-02-29 00:30 UTC+8 (still 2024-02-28 in Los Angeles).
      vi.setSystemTime(new Date('2024-02-28T16:30:00Z'));
      const onLeapDay = await getUserReplies({
        source: 'v2ex',
        profile,
        fetcher: async () => new Response(row('2 月 29 日', 401, '闰日') + row('3 月 1 日', 402, '去年三月'))
      });
      expect(onLeapDay.replies?.map((reply) => [reply.topicId, reply.createdAt])).toEqual([
        ['401', undefined],
        ['402', undefined]
      ]);

      // Reading in Jan 2025 sees previous leap year's Feb 29.
      vi.setSystemTime(new Date('2025-01-15T00:00:00Z'));
      const previousLeapDay = await getUserReplies({
        source: 'v2ex',
        profile,
        fetcher: async () => new Response(row('2 月 29 日', 403, '去年闰日'))
      });
      expect(previousLeapDay.replies?.[0]?.createdAt).toBeUndefined();

      // Non-leap year past Feb 28 rejects Feb 29 along with impossible calendar dates while keeping order & IDs.
      vi.setSystemTime(new Date('2025-03-01T00:00:00Z'));
      const invalidDates = await getUserReplies({
        source: 'v2ex',
        profile,
        fetcher: async () =>
          new Response(
            row('2 月 29 日', 501, '平年闰日') +
              row('2 月 30 日', 502, '二月三十') +
              row('4 月 31 日', 503, '四月三十一') +
              row('13 月 1 日', 504, '十三月') +
              row('0 月 10 日', 505, '零月') +
              row('1 月 0 日', 506, '零日') +
              row('3 天前', 507, '相对时间')
          )
      });
      const invalidReplies = invalidDates.replies || [];
      expect(invalidReplies.map((reply) => reply.topicId)).toEqual(['501', '502', '503', '504', '505', '506', '507']);
      expect(invalidReplies.every((reply) => reply.createdAt === undefined)).toBe(true);
      expect(new Set(invalidReplies.map((reply) => reply.id)).size).toBe(7);
    } finally {
      vi.useRealTimers();
      if (previousTz === undefined) delete process.env.TZ;
      else process.env.TZ = previousTz;
    }
  });

  it('keeps different same-content activity rows stable without reading the device clock', async () => {
    const profile: UserDetails = {
      source: 'v2ex',
      id: 'alice',
      username: 'alice',
      url: 'https://www.v2ex.com/member/alice'
    };
    const html = [
      '<div class="dock_area">1 月 1 日回复了 bob 创建的主题 › 分享创造 › <a href="/t/601#reply1">同页第一条</a></div>',
      '<div class="inner"><div class="reply_content">相同内容</div></div>',
      '<div class="dock_area">1 月 1 日回复了 bob 创建的主题 › 分享创造 › <a href="/t/601#reply1">同页第一条</a></div>',
      '<div class="inner"><div class="reply_content">相同内容</div></div>'
    ].join('');
    const previousTz = process.env.TZ;
    const RealDate = Date;
    let reads = 0;
    const instants = [RealDate.parse('2025-12-31T15:59:59.999Z'), RealDate.parse('2025-12-31T16:00:00.001Z')];
    const nextInstant = () => instants[Math.min(reads++, instants.length - 1)];
    class SteppingDate extends RealDate {
      constructor(...args: ConstructorParameters<typeof RealDate> | []) {
        if (args.length === 0) super(nextInstant());
        else super(...(args as [number]));
      }
      static override now() {
        return nextInstant();
      }
    }
    vi.stubGlobal('Date', SteppingDate);
    try {
      process.env.TZ = 'Asia/Shanghai';
      const result = await getUserReplies({
        source: 'v2ex',
        profile,
        fetcher: async () => new Response(html)
      });
      const replies = result.replies || [];
      expect(replies).toHaveLength(2);
      expect(replies[0]?.createdAt).toBeUndefined();
      expect(replies[1]?.createdAt).toBeUndefined();
      expect(replies[0]?.id.endsWith(':0')).toBe(true);
      expect(replies[1]?.id.endsWith(':1')).toBe(true);
      expect(replies[0]?.id.slice(0, -2)).toBe(replies[1]?.id.slice(0, -2));
    } finally {
      vi.unstubAllGlobals();
      if (previousTz === undefined) delete process.env.TZ;
      else process.env.TZ = previousTz;
    }
  });

  it('preserves same-text V2EX replies across pages and deduplicates a repeated reply with an original anchor', async () => {
    const profile: UserDetails = { source: 'v2ex', id: 'neo', username: 'neo', url: 'https://www.v2ex.com/member/neo' };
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
    const second = await read(first.nextRepliesCursor ?? undefined);
    const firstIds = first.replies?.map((reply) => reply.id) ?? [];
    const secondIds = second.replies?.map((reply) => reply.id) ?? [];
    expect(first.nextRepliesCursor).toBe('2');
    expect(firstIds[0]).not.toBe(secondIds[0]);
    expect(firstIds[1]).toBe('601:reply:701');
    expect(secondIds.slice(1)).toEqual(['601:reply:701', '601:reply:702']);
    expect(new Set([...firstIds, ...secondIds]).size).toBe(4);
    expect((await read()).replies?.map((reply) => reply.id)).toEqual(firstIds);
  });

  it('does not turn an authored V2EX reply link into a member activity cursor', async () => {
    const result = await getUserReplies({
      source: 'v2ex',
      profile: { source: 'v2ex', id: 'neo', username: 'neo', url: 'https://www.v2ex.com/member/neo' },
      cursor: '2',
      fetcher: async () =>
        new Response(`
        <div class="dock_area">9 月 20 日回复了 alice 创建的主题 › <a href="/t/123#reply5">主题</a></div>
        <div class="reply_content"><a href="https://example.org/manual?p=99">参考文档</a></div>
      `)
    });
    expect(result.replies).toHaveLength(1);
    expect(result).toMatchObject({ hasMoreReplies: false, nextRepliesCursor: null });
  });

  // Existing parser shapes; only the HTTP failure is synthetic fault injection.
  it.each(['nodeseek', 'linuxdo', 'v2ex', 'yaohuo'] as const)(
    'does not report failed %s activity as a successful empty profile',
    async (source) => {
      const fetcher = async (url: string) => {
        if (url.includes('/api/account/getInfo/'))
          return Response.json({ success: true, detail: { member_id: 7, member_name: 'alice' } });
        if (url.includes('/summary.json'))
          return Response.json({ user_summary: { user: { id: 7, username: 'alice' } } });
        if (url.includes('/api/members/show.json')) return Response.json({ id: 7, username: 'alice' });
        if (url.includes('/userinfo.aspx'))
          return new Response(
            '<h1>alice</h1><a href="/bbs/book_re_my.aspx?action=class&siteid=1000&classid=0&touserid=7">回复(1)</a>'
          );
        if (url.includes('list-discussions')) return Response.json({ success: true, discussions: [] });
        return new Response('activity unavailable', { status: 503 });
      };
      const profile = await getUserDetails({ source, id: '7', username: 'alice', fetcher });
      await expect(getUserReplies({ source, profile, fetcher })).rejects.toThrow();
    }
  );

  it('routes user profile reads to each public source site', async () => {
    const fetcher = vi.fn(async (input: string) => {
      if (input.includes('nodeseek.com/api/account/getInfo/48872?readme=1')) {
        return new Response(
          JSON.stringify({
            success: true,
            detail: { member_name: '我是ikun', member_id: 48872, readme: 'bio', rank: 6, avatar: '/avatar/48872.png' }
          })
        );
      }
      if (input.includes('nodeseek.com/api/content/list-discussions?uid=48872&page=1')) {
        return new Response(
          JSON.stringify({
            success: true,
            discussions: [
              {
                post_id: 101,
                title: 'NodeSeek topic',
                rank: 0,
                tag_name: 'daily',
                tag_cn_text: '日常',
                text: 'NodeSeek topic excerpt'
              }
            ]
          })
        );
      }
      if (input.includes('nodeseek.com/api/content/list-comments?uid=48872&page=1')) {
        return new Response(
          JSON.stringify({
            success: true,
            comments: [{ post_id: 101, title: 'NodeSeek topic', floor_id: 2, text: 'NodeSeek reply' }]
          })
        );
      }
      if (input.includes('linux.do/u/alice/summary.json')) {
        return new Response(
          JSON.stringify({
            user_summary: {
              user: {
                id: 7,
                username: 'alice',
                name: 'Alice',
                avatar_template: '/user_avatar/linux.do/alice/{size}/1_2.png'
              },
              topic_count: 2,
              post_count: 8
            },
            users: [{ id: 7, username: 'alice', trust_level: 2 }],
            topics: [
              {
                id: 42,
                title: 'linux topic',
                slug: 'linux-topic',
                created_at: '2026-05-20T00:00:00.000Z',
                posts_count: 1
              }
            ]
          })
        );
      }
      if (input.includes('linux.do/topics/created-by/alice.json?page=0&per_page=30')) {
        return new Response(
          JSON.stringify({
            topic_list: {
              topics: [
                {
                  id: 42,
                  title: 'linux topic',
                  slug: 'linux-topic',
                  created_at: '2026-05-20T00:00:00.000Z',
                  posts_count: 1
                },
                {
                  id: 41,
                  title: 'linux older topic',
                  slug: 'linux-older-topic',
                  created_at: '2026-05-19T00:00:00.000Z',
                  posts_count: 1
                }
              ]
            }
          })
        );
      }
      if (
        input.includes('linux.do/user_actions.json') &&
        input.includes('username=alice') &&
        input.includes('filter=5') &&
        input.includes('limit=31')
      ) {
        return new Response(
          JSON.stringify({
            user_actions: [
              {
                excerpt: 'linux reply excerpt',
                created_at: '2026-05-20T01:00:00.000Z',
                slug: 'linux-topic',
                topic_id: 42,
                post_number: 3,
                post_id: 1003,
                title: 'linux topic',
                category_id: 1
              }
            ]
          })
        );
      }
      if (input.includes('v2ex.com/api/members/show.json')) {
        return new Response(
          JSON.stringify({
            id: 9,
            username: 'neo',
            avatar_large: '//cdn.v2ex.com/avatar.png',
            tagline: 'hello',
            pro: 1
          })
        );
      }
      if (input.includes('v2ex.com/member/neo/topics')) {
        return new Response(
          '<div class="cell item"><a class="topic-link" href="/t/121#reply0">V2EX topic</a><a class="node" href="/go/create">分享创造</a><span title="2026-05-20 10:00:00"></span></div>'
        );
      }
      if (input.includes('v2ex.com/member/neo/replies')) {
        return new Response(`
          <div class="cell ps_container"><a href="?p=1">1</a><a href="?p=2">2</a></div>
          <div class="dock_area">5 月 20 日回复了 alice 创建的主题 › 分享创造 › <a href="/t/121#reply4">V2EX topic</a></div>
        `);
      }
      if (input.includes('yaohuo.me')) {
        if (input.includes('book_re_my.aspx')) {
          return new Response(
            '<div>火友 (7) #2 妖火回复内容。 2026-05-20 10:30 <a href="/bbs-66.html">查看</a></div><a href="/bbs/book_re_my.aspx?action=class&siteid=1000&classid=0&touserid=7&page=2">下一页</a>'
          );
        }
        return new Response(
          '<div class="content">昵称:火友<br/>1万妖晶2级等级7年注册时长<br/>发帖:3<br/>回帖:9 <a href="/bbs/book_re_my.aspx?action=class&siteid=1000&classid=0&touserid=7">回复(9)</a></div><div class="uinfo-topics"><div class="listdata"><a href="/bbs-66.html?classid=177">妖火主题</a>/火友/阅1/2026-05-20 10:30</div></div>'
        );
      }
      throw new Error(`unexpected ${input}`);
    });

    const nodeseek = await readProfileAll({ source: 'nodeseek', id: '48872', username: '我是ikun', fetcher });
    const linuxdo = await readProfileAll({ source: 'linuxdo', id: 'alice', username: 'alice', fetcher });
    const v2ex = await readProfileAll({ source: 'v2ex', id: 'neo', username: 'neo', fetcher });
    const yaohuo = await readProfileAll({ source: 'yaohuo', id: '7', username: '火友', fetcher });

    expect(nodeseek).toMatchObject({
      source: 'nodeseek',
      id: '48872',
      username: '我是ikun',
      url: 'https://www.nodeseek.com/space/48872'
    });
    expect(linuxdo).toMatchObject({ source: 'linuxdo', id: 'alice', username: 'alice', replyCount: 8, topicCount: 2 });
    expect(v2ex).toMatchObject({ source: 'v2ex', id: 'neo', username: 'neo', bio: 'hello' });
    expect(yaohuo).toMatchObject({ source: 'yaohuo', id: '7', username: '火友', postCount: 12 });
    expect(sourceDiagnosticSummary(nodeseek)).toMatchObject({ parserVariant: 'api-user', partialErrorCount: 0 });
    expect(sourceDiagnosticSummary(linuxdo)).toMatchObject({ parserVariant: 'discourse-user', partialErrorCount: 0 });
    expect(sourceDiagnosticSummary(v2ex)).toMatchObject({ parserVariant: 'api-user', partialErrorCount: 0 });
    expect(sourceDiagnosticSummary(yaohuo)).toMatchObject({ parserVariant: 'html-user', partialErrorCount: 0 });
    expect(nodeseek.levelLabel).toBe('Lv6');
    expect(linuxdo.levelLabel).toBe('Lv2');
    expect(linuxdo.topics[0].authorLevelLabel).toBe('Lv2');
    expect(v2ex.levelLabel).toBe('Pro');
    expect(yaohuo.levelLabel).toBe('2级');
    expect(yaohuo.topics[0].authorLevelLabel).toBe('2级');
    expect(nodeseek.topics[0]).toMatchObject({
      source: 'nodeseek',
      id: '101',
      title: 'NodeSeek topic',
      author: '我是ikun',
      authorId: '48872',
      authorAvatar: 'https://www.nodeseek.com/avatar/48872.png',
      authorUrl: 'https://www.nodeseek.com/space/48872',
      categoryId: 'daily',
      category: '日常',
      url: 'https://www.nodeseek.com/post-101-1',
      replyCount: undefined,
      excerpt: 'NodeSeek topic excerpt'
    });
    expect(linuxdo.topics[0]).toMatchObject({
      source: 'linuxdo',
      id: '42',
      title: 'linux topic',
      author: 'Alice',
      authorId: 'alice',
      authorAvatar: 'https://linux.do/user_avatar/linux.do/alice/96/1_2.png',
      authorUrl: 'https://linux.do/u/alice',
      url: 'https://linux.do/t/linux-topic/42',
      createdAt: '2026-05-20T00:00:00.000Z',
      replyCount: 0
    });
    expect(v2ex.topics[0]).toMatchObject({
      source: 'v2ex',
      id: '121',
      title: 'V2EX topic',
      author: 'neo',
      authorId: 'neo',
      authorAvatar: 'https://cdn.v2ex.com/avatar.png',
      authorUrl: 'https://www.v2ex.com/member/neo',
      category: '分享创造',
      url: 'https://www.v2ex.com/t/121',
      createdAt: '2026-05-20T02:00:00.000Z',
      replyCount: 0
    });
    expect(yaohuo.topics[0]).toMatchObject({
      source: 'yaohuo',
      id: '66',
      title: '妖火主题',
      author: '火友',
      authorId: '7',
      authorUrl: 'https://www.yaohuo.me/bbs/userinfo.aspx?touserid=7',
      categoryId: '177',
      category: '妖火茶馆',
      url: 'https://www.yaohuo.me/bbs-66.html?classid=177',
      createdAt: '2026-05-20T02:30:00.000Z',
      displayTimeText: '2026-05-20 10:30'
    });
    expect(yaohuo.topics[0].replyCount).toBeUndefined();
    expect(nodeseek.replies?.[0]).toMatchObject({
      source: 'nodeseek',
      id: '101:2:NodeSeek reply',
      topicId: '101',
      topicTitle: 'NodeSeek topic',
      topicUrl: 'https://www.nodeseek.com/post-101-1',
      url: 'https://www.nodeseek.com/post-101-1',
      author: '我是ikun',
      authorId: '48872',
      authorAvatar: 'https://www.nodeseek.com/avatar/48872.png',
      authorUrl: 'https://www.nodeseek.com/space/48872',
      floor: 2,
      excerpt: 'NodeSeek reply'
    });
    expect(linuxdo.replies?.[0]).toMatchObject({
      source: 'linuxdo',
      id: '1003',
      topicId: '42',
      topicTitle: 'linux topic',
      topicUrl: 'https://linux.do/t/linux-topic/42',
      url: 'https://linux.do/t/linux-topic/42/3',
      author: 'Alice',
      authorId: 'alice',
      authorAvatar: 'https://linux.do/user_avatar/linux.do/alice/96/1_2.png',
      authorUrl: 'https://linux.do/u/alice',
      categoryId: '1',
      floor: 3,
      excerpt: 'linux reply excerpt',
      createdAt: '2026-05-20T01:00:00.000Z'
    });
    expect(v2ex.replies?.[0]).toMatchObject({
      source: 'v2ex',
      id: expect.any(String),
      topicId: '121',
      topicTitle: 'V2EX topic',
      topicUrl: 'https://www.v2ex.com/t/121',
      url: 'https://www.v2ex.com/t/121#reply4',
      author: 'neo',
      authorId: 'neo',
      authorUrl: 'https://www.v2ex.com/member/neo',
      category: '分享创造',
      displayTimeText: '5 月 20 日'
    });
    expect(v2ex.replies?.[0]?.createdAt).toBeUndefined();
    expect(v2ex.replies?.[0].floor).toBeUndefined();
    expect(yaohuo.replies?.[0]).toMatchObject({
      source: 'yaohuo',
      id: '66:2',
      topicId: '66',
      topicTitle: '查看原帖',
      topicUrl: 'https://www.yaohuo.me/bbs-66.html',
      url: 'https://www.yaohuo.me/bbs-66.html',
      author: '火友',
      authorId: '7',
      authorUrl: 'https://www.yaohuo.me/bbs/userinfo.aspx?touserid=7',
      floor: 2,
      excerpt: '妖火回复内容。',
      createdAt: '2026-05-20T02:30:00.000Z',
      displayTimeText: '2026-05-20 10:30'
    });
    expect(yaohuo.nextRepliesCursor).toContain('page=2');
  });

  it('keeps four-site profile success separate from reply failure', async () => {
    const fetcher = vi.fn(async (input: string) => {
      if (input.includes('nodeseek.com/api/account/getInfo/1?readme=1')) {
        return new Response(JSON.stringify({ success: true, detail: { member_name: 'node', member_id: 1 } }));
      }
      if (input.includes('nodeseek.com/api/content/list-discussions')) {
        return new Response(JSON.stringify({ success: true, discussions: [] }));
      }
      if (input.includes('nodeseek.com/api/content/list-comments')) {
        throw new Error('comments unavailable');
      }
      if (input.includes('linux.do/u/linux/summary.json')) {
        return new Response(JSON.stringify({ user_summary: { user: { username: 'linux' } }, topics: [] }));
      }
      if (input.includes('linux.do/topics/created-by/linux.json?page=0&per_page=30')) {
        return new Response(JSON.stringify({ topic_list: { topics: [] } }));
      }
      if (input.includes('linux.do/user_actions.json')) {
        throw new Error('actions unavailable');
      }
      if (input.includes('v2ex.com/api/members/show.json')) {
        return new Response(JSON.stringify({ username: 'v2' }));
      }
      if (input.includes('v2ex.com/member/v2/topics')) {
        return new Response('<div class="empty-state">empty</div>');
      }
      if (input.includes('v2ex.com/feed/member/v2.xml')) {
        return new Response('');
      }
      if (input.includes('v2ex.com/member/v2/replies')) {
        throw new Error('replies unavailable');
      }
      if (input === 'https://www.yaohuo.me/bbs/userinfo.aspx?touserid=7&siteid=1000') {
        return new Response(
          '<div class="content">昵称:火友 <a href="/bbs/book_re_my.aspx?action=class&siteid=1000&classid=0&touserid=7">回复</a></div>'
        );
      }
      if (input.includes('book_re_my.aspx')) {
        throw new Error('activity unavailable');
      }
      throw new Error(`unexpected ${input}`);
    });

    const profiles = await Promise.all([
      getUserDetails({ source: 'nodeseek', id: '1', fetcher }),
      getUserDetails({ source: 'linuxdo', id: 'linux', fetcher }),
      getUserDetails({ source: 'v2ex', id: 'v2', fetcher }),
      getUserDetails({ source: 'yaohuo', id: '7', username: '火友', fetcher })
    ]);
    for (const profile of profiles) {
      expect(profile).not.toHaveProperty('topics');
      expect(profile).not.toHaveProperty('replies');
      await expect(getUserReplies({ source: profile.source, profile, fetcher })).rejects.toThrow('unavailable');
    }
  });

  it('loads user replies from each source reply cursor', async () => {
    const fetcher = vi.fn(async (input: string) => {
      if (input.includes('nodeseek.com/api/account/getInfo/48872?readme=1')) {
        return new Response(
          JSON.stringify({ success: true, detail: { member_name: '我是ikun', member_id: 48872, nComment: 16 } })
        );
      }
      if (input.includes('nodeseek.com/api/content/list-comments?uid=48872&page=2')) {
        return new Response(
          JSON.stringify({
            success: true,
            comments: [{ post_id: 102, title: 'NodeSeek next', floor_id: 5, text: 'next reply' }]
          })
        );
      }
      if (input.includes('linux.do/u/alice/summary.json')) {
        return new Response(JSON.stringify({ user_summary: { user: { username: 'alice' }, post_count: 31 } }));
      }
      if (input.includes('linux.do/user_actions.json') && input.includes('offset=30') && input.includes('limit=31')) {
        return new Response(
          JSON.stringify({
            user_actions: [
              {
                excerpt: 'linux next',
                created_at: '2026-05-21T01:00:00.000Z',
                slug: 'next',
                topic_id: 43,
                post_number: 4,
                post_id: 1004,
                title: 'linux next'
              }
            ]
          })
        );
      }
      if (input.includes('v2ex.com/api/members/show.json')) {
        return new Response(JSON.stringify({ username: 'neo' }));
      }
      if (input.includes('v2ex.com/member/neo/replies?p=2')) {
        return new Response(
          '<div class="dock_area">2 分钟前回复了 bob 创建的主题 › 问与答 › <a href="/t/122#reply8">V2EX next</a></div>'
        );
      }
      if (input.includes('yaohuo.me/bbs/book_re_my.aspx') && input.includes('page=2')) {
        return new Response('<div>火友 (7) #3 妖火下一页。 2026-05-21 10:30 <a href="/bbs-67.html">查看</a></div>');
      }
      throw new Error(`unexpected ${input}`);
    });

    await expect(
      readProfileReplies({
        source: 'nodeseek',
        id: '48872',
        username: '我是ikun',
        cursor: '2',
        fetcher
      })
    ).resolves.toMatchObject({
      replies: [{ topicId: '102', floor: 5 }],
      hasMoreReplies: false,
      nextRepliesCursor: null
    });
    await expect(
      readProfileReplies({
        source: 'linuxdo',
        id: 'alice',
        username: 'alice',
        cursor: '30',
        fetcher
      })
    ).resolves.toMatchObject({
      replies: [{ topicId: '43', floor: 4 }],
      hasMoreReplies: false,
      nextRepliesCursor: null
    });
    await expect(
      readProfileReplies({ source: 'v2ex', id: 'neo', username: 'neo', cursor: '2', fetcher })
    ).resolves.toMatchObject({
      replies: [
        {
          topicId: '122',
          author: 'neo',
          authorId: 'neo',
          authorUrl: 'https://www.v2ex.com/member/neo',
          displayTimeText: '2 分钟前'
        }
      ]
    });
    await expect(
      getUserReplies({
        source: 'yaohuo',
        profile: yaohuoCursorUser,
        cursor: 'https://www.yaohuo.me/bbs/book_re_my.aspx?action=class&siteid=1000&classid=0&touserid=7&page=2',
        fetcher
      })
    ).resolves.toMatchObject({
      replies: [{ topicId: '67', floor: 3 }],
      hasMoreReplies: false
    });
  });

  it('reads user profile topic times from all four Android sources', async () => {
    const fetcher = vi.fn(async (input: string) => {
      if (input.includes('nodeseek.com/api/account/getInfo/48872?readme=1')) {
        return new Response(JSON.stringify({ success: true, detail: { member_name: '我是ikun', member_id: 48872 } }));
      }
      if (input.includes('nodeseek.com/api/content/list-discussions?uid=48872&page=1')) {
        return new Response(
          JSON.stringify({
            success: true,
            discussions: [
              {
                post_id: 101,
                title: 'NodeSeek topic',
                rank: 0,
                created_at: '2026-05-22T16:06:25.000Z'
              }
            ]
          })
        );
      }
      if (input.includes('nodeseek.com/api/content/list-comments?uid=48872&page=1')) {
        return new Response(
          JSON.stringify({ success: true, comments: [{ post_id: 101, floor_id: 2, text: 'NodeSeek reply' }] })
        );
      }
      if (input.includes('linux.do/u/alice/summary.json')) {
        return new Response(
          JSON.stringify({
            user_summary: {
              user: {
                id: 7,
                username: 'alice',
                name: 'Alice',
                avatar_template: '/user_avatar/linux.do/alice/{size}/1_2.png'
              }
            },
            topics: [
              {
                id: 42,
                title: 'linux topic',
                slug: 'linux-topic',
                created_at: '2026-05-20T00:00:00.000Z',
                bumped_at: '2026-05-20T01:00:00.000Z',
                posts_count: 2
              }
            ]
          })
        );
      }
      if (input.includes('linux.do/topics/created-by/alice.json?page=0&per_page=30')) {
        return new Response(
          JSON.stringify({
            topic_list: {
              topics: [
                {
                  id: 42,
                  title: 'linux topic',
                  slug: 'linux-topic',
                  created_at: '2026-05-20T00:00:00.000Z',
                  bumped_at: '2026-05-20T01:00:00.000Z',
                  posts_count: 2
                }
              ]
            }
          })
        );
      }
      if (input.includes('linux.do/user_actions.json') && input.includes('limit=31')) {
        return new Response(JSON.stringify({ user_actions: [] }));
      }
      if (input.includes('v2ex.com/api/members/show.json')) {
        return new Response(
          JSON.stringify({ id: 9, username: 'neo', avatar_large: '//cdn.v2ex.com/avatar.png', tagline: 'hello' })
        );
      }
      if (input.includes('v2ex.com/member/neo/topics')) {
        return new Response(`
          <div class="cell item">
            <span class="item_title"><a class="topic-link" href="/t/121#reply4">V2EX topic</a></span>
            <span class="topic_info"><a class="node" href="/go/create">分享创造</a> · <strong><a href="/member/neo">neo</a></strong> · <span title="2026-05-20 10:00:00 +08:00">1 day ago</span></span>
            <a class="count_livid" href="/t/121#reply4">4</a>
          </div>
        `);
      }
      if (input.includes('v2ex.com/member/neo')) {
        return new Response('<h1>neo</h1><a href="/member/neo/topics">More topics by neo</a>');
      }
      if (input.includes('yaohuo.me')) {
        return new Response(`
          <div class="content">昵称:火友<br/>发帖:3<br/>回帖:9</div>
          <div class="uinfo-topics"><div class="listdata"><a href="/bbs-66.html?classid=177">妖火主题</a>/火友/阅1/2026-05-20 10:00</div></div>
        `);
      }
      throw new Error(`unexpected ${input}`);
    });

    const nodeseek = await readProfileTopics({ source: 'nodeseek', id: '48872', username: '我是ikun', fetcher });
    const linuxdo = await readProfileTopics({ source: 'linuxdo', id: 'alice', username: 'alice', fetcher });
    const v2ex = await readProfileTopics({ source: 'v2ex', id: 'neo', username: 'neo', fetcher });
    const yaohuo = await readProfileTopics({ source: 'yaohuo', id: '7', username: '火友', fetcher });

    expect(nodeseek.topics[0]).toMatchObject({
      id: '101',
      createdAt: '2026-05-22T16:06:25.000Z'
    });
    expect(nodeseek.topics[0].lastReplyAt).toBeUndefined();
    expect(nodeseek.topics).toHaveLength(1);
    expect(linuxdo.topics[0]).toMatchObject({
      id: '42',
      createdAt: '2026-05-20T00:00:00.000Z',
      lastReplyAt: '2026-05-20T01:00:00.000Z'
    });
    expect(v2ex.topics[0]).toMatchObject({
      id: '121',
      createdAt: '',
      lastReplyAt: '2026-05-20T02:00:00.000Z'
    });
    expect(yaohuo.topics[0]).toMatchObject({
      id: '66',
      createdAt: '2026-05-20T02:00:00.000Z'
    });
    expect(yaohuo.topics[0].lastReplyAt).toBeUndefined();
    expect(fetcher.mock.calls.map((call) => call[0]).join('\n')).toContain('https://www.v2ex.com/member/neo/topics');
    expect(fetcher.mock.calls.map((call) => call[0]).join('\n')).toContain(
      'nodeseek.com/api/content/list-discussions?uid=48872&page=1'
    );
  });

  it('reads yaohuo user topics from the profile post list link instead of activity links', async () => {
    const fetcher = vi.fn(async (input: string) => {
      if (input === 'https://www.yaohuo.me/bbs/userinfo.aspx?touserid=7&siteid=1000') {
        return new Response(`
          <div class="content">昵称:火友<br/><a href="/bbs/book_list.aspx?action=search&siteid=1000&classid=0&key=7&type=pub">贴子(2)</a>.<a href="/bbs/book_re_my.aspx?action=class&siteid=1000&classid=0&touserid=7">回复(9)</a></div>
          <div class="title"><b>=TA的动态=</b><a href="/bbs/book_list_log.aspx?action=my&siteid=1000&classid=0&touserid=7">更多&gt;&gt;</a></div>
          <div class="content">6小时前正在论坛查询标题:<a href="/bbs/book_list_log.aspx?action=my&siteid=1000&classid=0&touserid=7&page=2">查看更多动态</a></div>
        `);
      }
      if (input === 'https://www.yaohuo.me/bbs/book_list.aspx?action=search&siteid=1000&classid=0&key=7&type=pub') {
        return new Response(`
          <div class="listdata"><a href="/bbs-66.html?classid=177">妖火第一页</a>/火友/阅1/2026-05-20 10:00</div>
          <div class="listdata"><a href="/bbs-67.html?classid=177">妖火第二页</a>/火友/阅1/2026-05-21 10:00</div>
        `);
      }
      throw new Error(`unexpected ${input}`);
    });

    const profile = await readProfileTopics({ source: 'yaohuo', id: '7', username: '火友', fetcher });

    expect(profile.topicCount).toBe(2);
    expect(profile.topics.map((topic) => topic.id)).toEqual(['67', '66']);
    const calls = fetcher.mock.calls.map((call) => call[0]).join('\n');
    expect(calls).toContain(
      'https://www.yaohuo.me/bbs/book_list.aspx?action=search&siteid=1000&classid=0&key=7&type=pub'
    );
    expect(calls).not.toContain('book_list_log.aspx');
  });

  it('returns a yaohuo user profile topic cursor when more pages remain', async () => {
    const rows = Array.from(
      { length: 30 },
      (_, index) => `
      <div class="listdata"><a href="/bbs-${100 + index}.html?classid=177">妖火第${index}条</a>/火友/阅1/2026-05-20 10:${String(index).padStart(2, '0')}</div>
    `
    ).join('');
    const fetcher = vi.fn(async (input: string) => {
      if (input === 'https://www.yaohuo.me/bbs/userinfo.aspx?touserid=7&siteid=1000') {
        return new Response(`
          <div class="content">昵称:火友<br/><a href="/bbs/book_list.aspx?action=search&siteid=1000&classid=0&key=7&type=pub">贴子(31)</a>.<a href="/bbs/book_re_my.aspx?action=class&siteid=1000&classid=0&touserid=7">回复(9)</a></div>
        `);
      }
      if (input === 'https://www.yaohuo.me/bbs/book_list.aspx?action=search&siteid=1000&classid=0&key=7&type=pub') {
        return new Response(`
          ${rows}
          <a href="/bbs/book_list.aspx?action=search&siteid=1000&classid=0&key=7&type=pub&page=2">下一页</a>
        `);
      }
      if (input === 'https://www.yaohuo.me/bbs/book_re_my.aspx?action=class&siteid=1000&classid=0&touserid=7') {
        return new Response('');
      }
      throw new Error(`unexpected ${input}`);
    });

    const profile = await readProfileTopics({ source: 'yaohuo', id: '7', username: '火友', fetcher });

    expect(profile.topics).toHaveLength(30);
    expect(profile).toMatchObject({
      hasMoreTopics: true,
      nextTopicsCursor:
        'https://www.yaohuo.me/bbs/book_list.aspx?action=search&siteid=1000&classid=0&key=7&type=pub&page=2'
    });
    expect(fetcher.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
      '/bbs/userinfo.aspx',
      '/bbs/book_list.aspx'
    ]);
  });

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
      id: '1540798',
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
    const firstRows = Array.from(
      { length: 15 },
      (_, index) => `
      <li class="post-item" data-id="${1540797 + index}"><a class="topic-link post-title" href="/bbs-${1540797 + index}.html">妖火资源 ${index}</a>
        <div class="post-meta"><span class="post-stat"><span class="post-author">李慕婉o</span>
          <span class="post-count">/<a href="/bbs/book_re.aspx?siteid=1000&classid=201&id=${1540797 + index}">0</a>回/1阅</span>
        </span><time class="post-time" title="2026-05-28 23:${String(index).padStart(2, '0')}:00">05-28 23:${String(index).padStart(2, '0')}</time></div>
      </li>
    `
    ).join('');
    const secondRows = Array.from(
      { length: 15 },
      (_, index) => `
      <li class="post-item" data-id="${1540812 + index}"><a class="topic-link post-title" href="/bbs-${1540812 + index}.html">妖火资源 ${index + 15}</a>
        <div class="post-meta"><span class="post-stat"><span class="post-author">李慕婉o</span>
          <span class="post-count">/<a href="/bbs/book_re.aspx?siteid=1000&classid=201&id=${1540812 + index}">0</a>回/1阅</span>
        </span><time class="post-time" title="2026-05-29 00:${String(index).padStart(2, '0')}:00">05-29 00:${String(index).padStart(2, '0')}</time></div>
      </li>
    `
    ).join('');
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
      hasMoreTopics: true,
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
      ids.push(...page.topics.map(({ id }) => id));
      cursor = page.nextTopicsCursor || null;
      expect(fetcher.mock.calls.length).toBeLessThanOrEqual(counts.length + 1);
    } while (cursor);
    expect(ids.toSorted()).toEqual(Array.from({ length: total }, (_, index) => String(1000000 + index)));
    expect(fetcher).toHaveBeenCalledTimes(counts.length + 1);
  });

  it('loads yaohuo user profile topics from the next topic cursor', async () => {
    const fetcher = vi.fn(async (input: string) => {
      if (
        input === 'https://www.yaohuo.me/bbs/book_list.aspx?action=search&siteid=1000&classid=0&key=7&type=pub&page=2'
      ) {
        return new Response(`
          <div class="listdata"><a href="/bbs-130.html?classid=177">妖火下一页</a>/火友/阅1/2026-05-21 10:00</div>
        `);
      }
      throw new Error(`unexpected ${input}`);
    });

    const profile = await getUserTopics({
      source: 'yaohuo',
      profile: yaohuoCursorUser,
      fetcher,
      cursor: 'https://www.yaohuo.me/bbs/book_list.aspx?action=search&siteid=1000&classid=0&key=7&type=pub&page=2'
    });

    expect(profile.topics.map((topic) => topic.id)).toEqual(['130']);
    expect(profile.hasMoreTopics).toBe(false);
    expect(fetcher).toHaveBeenCalledTimes(1);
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

  it('reads V2EX user topics from the public member page and preserves origin creation order over last reply time', async () => {
    const fetcher = vi.fn(async (input: string) => {
      if (input.includes('v2ex.com/api/members/show.json')) {
        return new Response(
          JSON.stringify({ id: 683966, username: 'haonanaaaaaa', avatar_large: 'https://cdn.v2ex.com/avatar.png' })
        );
      }
      if (input === 'https://www.v2ex.com/member/haonanaaaaaa/topics') {
        return new Response(`
          <div class="cell item">
            <span class="item_title"><a href="/t/1214608#reply177" class="topic-link">大家都用的什么代理软件</a></span>
            <span class="topic_info"><a class="node" href="/go/survey">调查</a> · <strong><a href="/member/haonanaaaaaa">haonanaaaaaa</a></strong> · <span title="2026-05-25 02:10:57 +08:00">10h ago</span></span>
            <a href="/t/1214608#reply177" class="count_livid">177</a>
          </div>
          <div class="cell item">
            <span class="item_title"><a href="/t/1212849#reply55" class="topic-link">Gemini 要重新做教育认证了</a></span>
            <span class="topic_info"><a class="node" href="/go/programmer">程序员</a> · <strong><a href="/member/haonanaaaaaa">haonanaaaaaa</a></strong> · <span title="2026-05-25 12:28:22 +08:00">31 mins ago</span></span>
            <a href="/t/1212849#reply55" class="count_livid">55</a>
          </div>
        `);
      }
      throw new Error(`unexpected ${input}`);
    });

    const profile = await readProfileTopics({ source: 'v2ex', id: 'haonanaaaaaa', username: 'haonanaaaaaa', fetcher });

    expect(profile.topics.map((topic) => topic.id)).toEqual(['1214608', '1212849']);
    expect(profile.topics[0]).toMatchObject({ createdAt: '', lastReplyAt: '2026-05-24T18:10:57.000Z' });
    expect(profile.topics[1]).toMatchObject({ createdAt: '', lastReplyAt: '2026-05-25T04:28:22.000Z' });
  });

  it('falls back to the V2EX member Atom feed when the public member page has no topic links', async () => {
    const fetcher = vi.fn(async (input: string) => {
      if (input.includes('v2ex.com/api/members/show.json')) {
        return new Response(
          JSON.stringify({ id: 683966, username: 'haonanaaaaaa', avatar_large: 'https://cdn.v2ex.com/avatar.png' })
        );
      }
      if (input === 'https://www.v2ex.com/member/haonanaaaaaa') {
        return new Response('<h1>haonanaaaaaa</h1>');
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
    const fetcher = vi.fn(async (input: string) => {
      if (input.includes('nodeseek.com/api/account/getInfo/48872?readme=1')) {
        return new Response(JSON.stringify({ success: true, detail: { member_name: '我是ikun', member_id: 48872 } }));
      }
      if (input.includes('nodeseek.com/api/content/list-discussions?uid=48872&page=1')) {
        return new Response(
          JSON.stringify({
            success: true,
            discussions: [
              { post_id: 101, title: 'NodeSeek older', time: { createdDate: '2026-05-20T00:00:00.000Z' } },
              { post_id: 102, title: 'NodeSeek newer', time: { createdDate: '2026-05-22T00:00:00.000Z' } }
            ]
          })
        );
      }
      if (input.includes('linux.do/u/alice/summary.json')) {
        return new Response(
          JSON.stringify({
            user_summary: {
              user: { id: 7, username: 'alice', name: 'Alice' }
            },
            topics: [
              {
                id: 41,
                title: 'linux older',
                slug: 'linux-older',
                created_at: '2026-05-20T00:00:00.000Z',
                bumped_at: '2026-05-23T00:00:00.000Z',
                posts_count: 2
              },
              {
                id: 42,
                title: 'linux newer',
                slug: 'linux-newer',
                created_at: '2026-05-22T00:00:00.000Z',
                posts_count: 1
              }
            ]
          })
        );
      }
      if (input.includes('linux.do/topics/created-by/alice.json?page=0&per_page=30')) {
        return new Response(
          JSON.stringify({
            topic_list: {
              topics: [
                {
                  id: 41,
                  title: 'linux older',
                  slug: 'linux-older',
                  created_at: '2026-05-20T00:00:00.000Z',
                  bumped_at: '2026-05-23T00:00:00.000Z',
                  posts_count: 2
                },
                {
                  id: 42,
                  title: 'linux newer',
                  slug: 'linux-newer',
                  created_at: '2026-05-22T00:00:00.000Z',
                  posts_count: 1
                }
              ]
            }
          })
        );
      }
      if (input.includes('linux.do/user_actions.json') && input.includes('limit=31')) {
        return new Response(JSON.stringify({ user_actions: [] }));
      }
      if (input.includes('v2ex.com/api/members/show.json')) {
        return new Response(JSON.stringify({ id: 9, username: 'neo' }));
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

    const nodeseek = await readProfileTopics({ source: 'nodeseek', id: '48872', username: '我是ikun', fetcher });
    const linuxdo = await readProfileTopics({ source: 'linuxdo', id: 'alice', username: 'alice', fetcher });
    const v2ex = await readProfileTopics({ source: 'v2ex', id: 'neo', username: 'neo', fetcher });
    const yaohuo = await readProfileTopics({ source: 'yaohuo', id: '7', username: '火友', fetcher });

    expect(nodeseek.topics.map((topic) => topic.id)).toEqual(['102', '101']);
    expect(linuxdo.topics.map((topic) => topic.id)).toEqual(['42', '41']);
    expect(v2ex.topics.map((topic) => topic.id)).toEqual(['122', '121']);
    expect(yaohuo.topics.map((topic) => topic.id)).toEqual(['67', '66']);
  });

  it('keeps untimed NodeSeek profile reads free of vote-only headers', async () => {
    const fetcher = vi.fn(async (input: string, _init?: RequestInit) => {
      if (input.includes('nodeseek.com/api/account/getInfo/48872?readme=1')) {
        return new Response(JSON.stringify({ success: true, detail: { member_name: '我是ikun', member_id: 48872 } }));
      }
      if (input.includes('nodeseek.com/api/content/list-discussions?uid=48872&page=1')) {
        return new Response(
          JSON.stringify({ success: true, discussions: [{ post_id: 101, title: 'NodeSeek topic', rank: 0 }] })
        );
      }
      if (input.includes('nodeseek.com/api/content/list-comments?uid=48872&page=1')) {
        return new Response(JSON.stringify({ success: true, comments: [] }));
      }
      throw new Error(`unexpected ${input}`);
    });

    const nodeseek = await readProfileTopics({ source: 'nodeseek', id: '48872', username: '我是ikun', fetcher });
    const calls = fetcher.mock.calls.map((call) => call[0]).join('\n');

    expect(nodeseek.topics[0]).toMatchObject({
      id: '101'
    });
    expect(nodeseek.topics[0].createdAt).toBe('');
    expect(nodeseek.topics[0].lastReplyAt).toBeUndefined();
    expect(calls).not.toContain('nodeseek.com/post-101-1');
    expect(calls).not.toContain('list-comments');
    expect(fetcher.mock.calls.every(([, init]) => new Headers(init?.headers).get('x-dynamic-sign') === null)).toBe(
      true
    );
  });

  it('reads NodeSeek user profile JSON when hidden WebView wraps it in an HTML document', async () => {
    const fetcher = vi.fn(async (input: string) => {
      if (input.includes('nodeseek.com/api/account/getInfo/15105?readme=1')) {
        return new Response(
          '<html><body><pre>{"success":true,"detail":{"member_name":"Bugs","member_id":15105}}</pre></body></html>',
          {
            headers: { 'content-type': 'text/html' }
          }
        );
      }
      if (input.includes('nodeseek.com/api/content/list-discussions?uid=15105&page=1')) {
        return new Response(
          '<html><body>{"success":true,"discussions":[{"post_id":746779,"title":"NodeSeek topic","time":{"createdDate":"2026-05-25T03:34:00.000Z"}}]}</body></html>',
          {
            headers: { 'content-type': 'text/html' }
          }
        );
      }
      throw new Error(`unexpected ${input}`);
    });

    const nodeseek = await readProfileTopics({ source: 'nodeseek', id: '15105', username: 'Bugs', fetcher });

    expect(nodeseek).toMatchObject({
      source: 'nodeseek',
      id: '15105',
      username: 'Bugs'
    });
    expect(nodeseek.topics[0]).toMatchObject({
      id: '746779',
      createdAt: '2026-05-25T03:34:00.000Z'
    });
  });

  it('reads NodeSeek user profile post times directly from nested discussion time', async () => {
    const fetcher = vi.fn(async (input: string) => {
      if (input.includes('nodeseek.com/api/account/getInfo/48872?readme=1')) {
        return new Response(JSON.stringify({ success: true, detail: { member_name: '我是ikun', member_id: 48872 } }));
      }
      if (input.includes('nodeseek.com/api/content/list-discussions?uid=48872&page=1')) {
        return new Response(
          JSON.stringify({
            success: true,
            discussions: [
              {
                post_id: 101,
                title: 'NodeSeek topic',
                rank: 0,
                time: { createdDate: '2026-05-22T16:06:25.000Z' }
              }
            ]
          })
        );
      }
      if (input.includes('nodeseek.com/api/content/list-comments?uid=48872&page=1')) {
        return new Response(JSON.stringify({ success: true, comments: [] }));
      }
      throw new Error(`unexpected ${input}`);
    });

    const nodeseek = await readProfileTopics({ source: 'nodeseek', id: '48872', username: '我是ikun', fetcher });
    const calls = fetcher.mock.calls.map((call) => call[0]).join('\n');

    expect(nodeseek.topics[0]).toMatchObject({
      id: '101',
      createdAt: '2026-05-22T16:06:25.000Z'
    });
    expect(nodeseek.topics[0].lastReplyAt).toBeUndefined();
    expect(calls).not.toContain('nodeseek.com/post-101-1');
    expect(calls).not.toContain('list-comments');
  });

  it('keeps untimed NodeSeek user profile posts in their original list order', async () => {
    const fetcher = vi.fn(async (input: string) => {
      if (input.includes('nodeseek.com/api/account/getInfo/48872?readme=1')) {
        return new Response(JSON.stringify({ success: true, detail: { member_name: '我是ikun', member_id: 48872 } }));
      }
      if (input.includes('nodeseek.com/api/content/list-discussions?uid=48872&page=1')) {
        return new Response(
          JSON.stringify({
            success: true,
            discussions: [
              { post_id: 101, title: 'NodeSeek first' },
              { post_id: 102, title: 'NodeSeek second' }
            ]
          })
        );
      }
      throw new Error(`unexpected ${input}`);
    });

    const nodeseek = await readProfileTopics({ source: 'nodeseek', id: '48872', username: '我是ikun', fetcher });

    expect(nodeseek.topics.map((topic) => topic.id)).toEqual(['101', '102']);
    expect(nodeseek.topics.every((topic) => topic.createdAt === '' && topic.lastReplyAt === undefined)).toBe(true);
  });

  it('sorts timed NodeSeek user profile posts while preserving untimed post order', async () => {
    const fetcher = vi.fn(async (input: string) => {
      if (input.includes('nodeseek.com/api/account/getInfo/48872?readme=1')) {
        return new Response(JSON.stringify({ success: true, detail: { member_name: '我是ikun', member_id: 48872 } }));
      }
      if (input.includes('nodeseek.com/api/content/list-discussions?uid=48872&page=1')) {
        return new Response(
          JSON.stringify({
            success: true,
            discussions: [
              { post_id: 101, title: 'NodeSeek older', time: { createdDate: '2026-05-20T00:00:00.000Z' } },
              { post_id: 102, title: 'NodeSeek untimed first' },
              { post_id: 103, title: 'NodeSeek newer', time: { createdDate: '2026-05-22T00:00:00.000Z' } },
              { post_id: 104, title: 'NodeSeek untimed second' }
            ]
          })
        );
      }
      throw new Error(`unexpected ${input}`);
    });

    const nodeseek = await readProfileTopics({ source: 'nodeseek', id: '48872', username: '我是ikun', fetcher });

    expect(nodeseek.topics.map((topic) => topic.id)).toEqual(['103', '101', '102', '104']);
    expect(nodeseek.topics.slice(2).map((topic) => topic.createdAt)).toEqual(['', '']);
  });

  it('maps linux.do user profile topic categories through site categories', async () => {
    const fetcher = vi.fn(async (input: string) => {
      if (input.includes('linux.do/site.json')) {
        return new Response(
          JSON.stringify({
            categories: [{ id: 4, name: '开发调优' }]
          })
        );
      }
      if (input.includes('linux.do/u/alice/summary.json')) {
        return new Response(
          JSON.stringify({
            user_summary: {
              user: { id: 7, username: 'alice', name: 'Alice' }
            },
            topics: [
              {
                id: 42,
                title: 'linux topic',
                slug: 'linux-topic',
                category_id: 4,
                created_at: '2026-05-20T00:00:00.000Z',
                posts_count: 1
              }
            ]
          })
        );
      }
      if (input.includes('linux.do/topics/created-by/alice.json?page=0&per_page=30')) {
        return new Response(
          JSON.stringify({
            topic_list: {
              topics: [
                {
                  id: 42,
                  title: 'linux topic',
                  slug: 'linux-topic',
                  category_id: 4,
                  created_at: '2026-05-20T00:00:00.000Z',
                  posts_count: 1
                }
              ]
            }
          })
        );
      }
      if (input.includes('linux.do/user_actions.json') && input.includes('limit=31')) {
        return new Response(JSON.stringify({ user_actions: [] }));
      }
      throw new Error(`unexpected ${input}`);
    });

    const linuxdo = await readProfileTopics({ source: 'linuxdo', id: 'alice', username: 'alice', fetcher });

    expect(linuxdo.topics[0]).toMatchObject({
      categoryId: '4',
      category: '开发调优'
    });
    expect(fetcher.mock.calls.map((call) => call[0]).join('\n')).toContain('https://linux.do/site.json');
  });
});
