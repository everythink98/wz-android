import { withResponseUrl } from '../../../tests/helpers/jsonResponse';
import { describe, expect, it, vi } from 'vitest';

import {
  checkYaohuoLoginDirect,
  getYaohuoFeedDirect,
  getYaohuoFavoriteState,
  getYaohuoOpeningPage,
  getYaohuoRepliesDirect,
  getYaohuoTopicDirect,
  searchYaohuoDirect
} from './reader';
import { parseYaohuoListDocument } from './feedParser';
import { checkYaohuoLoginHtml, readYaohuoJsonResponse, yaohuoLoginRequirementReason } from './sessionParser';
import { parseYaohuoDate } from './normalization';
import { parseYaohuoFavoriteRecordId, parseYaohuoRepliesDocument } from './topicParser';
import { parseYaohuoListHtml, parseYaohuoTopicHtml, yaohuoOpeningPageHtml } from '../../../tests/helpers/yaohuoHtml';
import {
  extractYaohuoTopicParts,
  extractYaohuoUserIdFromHref,
  isYaohuoRequestUrl,
  requireYaohuoRequestUrl,
  yaohuoBoardFromListLink,
  yaohuoUserReplyNextPageUrlFromRoot,
  yaohuoUserTopicPagination
} from './protocol';
import { getYaohuoUserReplies, getYaohuoUserTopics } from './user';
import { sourceDiagnosticSummary } from '@/platform/diagnostics/sourceDiagnosticSummary';
import { parseHtml } from '@/domain/forum/html';
import { FORUM_BOUNDED_INLINE_IMAGE_ATTRIBUTE } from '@/domain/forum/forumContentMedia';
import { forumContentRowPlainText, requirePreparedForumContent } from '@/domain/forum/topicContentSplit';
import type { ReplyOrder, ReplyWindowPosition, Topic } from '@/domain/forum/models';
import { expectExcludes, expectIncludes } from '../../../tests/unit/checks';
import { testForumUser } from '../../../tests/helpers/topicFixtures';
import { textFetcher } from '../../../tests/helpers/textFetcher';

const YAOHUO_REPLIES_URL = 'https://www.yaohuo.me/bbs/book_re.aspx';

function replyPageResponse(html: string, queryOrUrl: string) {
  const url = queryOrUrl.startsWith('http') ? queryOrUrl : `${YAOHUO_REPLIES_URL}?${queryOrUrl}`;
  return withResponseUrl(new Response(html), url);
}

function parseTopicPage(id: string, html: string) {
  return parseYaohuoTopicHtml(html, { id, url: `https://www.yaohuo.me/bbs-${id}.html` });
}

function yaohuoTopicFixture(overrides: Partial<Topic> = {}): Topic {
  return {
    source: 'yaohuo',
    id: '123',
    title: '妖火帖子',
    author: 'alice',
    url: 'https://www.yaohuo.me/bbs-123.html',
    createdAt: '2026-05-20T00:00:00.000Z',
    replyCount: 0,
    categoryId: '177',
    ...overrides
  };
}

async function withFakeTime<T>(iso: string, run: () => T | Promise<T>) {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date(iso));
    return await run();
  } finally {
    vi.useRealTimers();
  }
}

function readTargetReply(
  id: string,
  floor: number,
  yaohuoFetcher: Parameters<typeof getYaohuoRepliesDirect>[0]['yaohuoFetcher']
) {
  return getYaohuoRepliesDirect({
    id,
    categoryId: '177',
    order: 'oldest',
    position: { kind: 'target', target: { floor } },
    yaohuoFetcher
  });
}

function readFirstReplyWindow(response: Response, order: ReplyOrder, replyCount: number) {
  return getYaohuoRepliesDirect({
    id: '1570569',
    categoryId: '177',
    order,
    position: { kind: 'start' },
    replyCount,
    yaohuoFetcher: vi.fn(async () => response)
  });
}

function parseReplies(html: string, options?: Parameters<typeof parseYaohuoRepliesDocument>[1]) {
  return parseYaohuoRepliesDocument(parseHtml(html), options);
}

describe('Android direct yaohuo API', () => {
  it('keeps unnumbered rows in place and resolves authors outside the compiled reply window', async () => {
    const compiler = await import('@/domain/forum/topicContentSplit');
    const prepare = vi.spyOn(compiler, 'prepareSanitizedForumContent');
    try {
      const result = parseReplies(
        '<div class="line1" data-floor="9"><span class="renick"><a href="/userinfo.aspx?touserid=7">Alice</a></span><span class="retext">outside</span></div>' +
          '<div class="line2"><span class="retext">unknown floor</span></div>' +
          '<div class="line1" data-floor="3"><span class="reother"><a href="?tofloor=9">回复</a></span><span class="retext">first</span></div>',
        { limit: 2 }
      );
      expect(result.confirmedFloors).toEqual([9, 3]);
      expect(result.items).toMatchObject([
        { floor: 3, contentHtml: 'first', replyTarget: { floor: 9, author: { name: 'Alice', id: '7' } } },
        { floor: undefined, contentHtml: 'unknown floor' }
      ]);
      expect(sourceDiagnosticSummary(result)).toMatchObject({
        candidateCount: 3,
        droppedCount: 1,
        missingFloorCount: 1
      });
      expect(result.items.map((reply) => reply.preparedContent?.contentHtml)).toEqual(['first', 'unknown floor']);
      expect(prepare.mock.calls.length).toBeLessThanOrEqual(2);
      for (const [html] of prepare.mock.calls) expect(html).not.toContain('outside');
    } finally {
      prepare.mockRestore();
    }
  });

  it('does not use body links or bracketed numbers as reply author and floor metadata', () => {
    const result = parseReplies(
      '<div class="line1"><span class="renick"><a href="/userinfo.aspx?touserid=7">Alice</a></span><span class="retext">正文 [2026] <a href="/userinfo.aspx?touserid=21">Bob</a></span></div>'
    );
    expect(result.items[0]).toMatchObject({ author: 'Alice', authorId: '7' });
    expect(result.confirmedFloors).toEqual([]);
  });

  it.each(['-2', '2x', '2.9', '9007199254740993'])('keeps the reply when data-floor is invalid (%s)', (value) => {
    const result = parseReplies(`<div class="line1" data-floor="${value}"><span class="retext">内容</span></div>`);
    expect(result.items).toMatchObject([{ floor: undefined, contentHtml: '内容' }]);
    expect(result.confirmedFloors).toEqual([]);
    expect(sourceDiagnosticSummary(result)?.missingFloorCount).toBe(1);
  });

  it('keeps independent visible floor evidence despite an invalid data attribute', () => {
    const result = parseReplies('<div class="line1" data-floor="9x">[沙发]<span class="retext">正文</span></div>');
    expect(result.confirmedFloors).toEqual([1]);
  });

  it('rejects an adjacent reply page when the returned address and page field disagree', async () => {
    const fetcher = async (input: string) =>
      replyPageResponse(
        '<input name="page" value="1"><div class="line1" data-floor="1"><span class="retext">内容</span><span class="renick">Alice</span></div>',
        input
      );
    const page = {
      id: '123',
      categoryId: '177',
      order: 'oldest',
      position: { kind: 'cursor', page: 2, offset: null }
    } as const;
    await expect(getYaohuoRepliesDirect({ ...page, yaohuoFetcher: fetcher })).rejects.toThrow('未确认请求的回复页');
    const unmarked = async () =>
      new Response('<div class="line1" data-floor="1"><span class="retext">内容</span></div>');
    await expect(getYaohuoRepliesDirect({ ...page, yaohuoFetcher: unmarked })).rejects.toThrow('未确认请求的回复页');
  });

  it('keeps ordinary captcha discussions readable and incomplete time phrases unknown', () => {
    expect(
      yaohuoLoginRequirementReason(
        '<title>访问验证心得</title><div class="bbscontent"><span class="captcha">CAPTCHA_CONFIG 教程</span></div>'
      )
    ).toBeUndefined();
    expect(parseYaohuoDate('今天 下午茶')).toBe('');
    expect(parseYaohuoDate('今天 晚上')).toBe('');
    expect(parseYaohuoDate('今天 午夜')).toBeTruthy();
  });
  it('places an omitted year by the complete Beijing calendar date', () => {
    const clock = { year: 2026, month: 12, day: 2, nowMs: Date.parse('2026-12-02T12:00:00+08:00') };
    expect(parseYaohuoDate('12-20 15:00', clock)).toBe('2025-12-20T07:00:00.000Z');
    expect(parseYaohuoDate('12-01 15:00', clock)).toBe('2026-12-01T07:00:00.000Z');
    expect(parseYaohuoDate('2026-12-20 15:00', clock)).toBe('2026-12-20T07:00:00.000Z');
    expect(parseYaohuoDate('2024-02-29 00:01', clock)).toBe('2024-02-28T16:01:00.000Z');
    expect(parseYaohuoDate('02-29 10:00', clock)).toBe('');
    expect(parseYaohuoDate('2026-02-31 10:20', clock)).toBe('');
    expect(parseYaohuoDate('2026-05-04 24:00', clock)).toBe('');
    expect(parseYaohuoDate('05-04 12:60', clock)).toBe('');
    expect(parseYaohuoDate('前天 23:59', clock)).toBe('2026-11-30T15:59:00.000Z');
  });

  it.each(['feed', 'search', 'replies'] as const)(
    'avoids repeated full-document parsing for 30 %s rows',
    async (kind) => {
      const ids = Array.from({ length: 30 }, (_, index) => String(index + 1));
      const rows = ids
        .map((id) =>
          kind === 'replies'
            ? `<div class="list-reply" data-floor="${id}"><span class="retext">回复 ${id}</span></div>`
            : `<div class="listdata"><a href="/bbs-${id}.html">主题 ${id}</a></div>`
        )
        .join('');
      const html = `<html><body><input name="page" value="1" />${rows}</body></html>`;
      const yaohuoFetcher = async () => new Response(html);
      const forumHtml = await import('@/domain/forum/html');
      const parse = vi.spyOn(forumHtml, 'parseHtml');
      const visibleText = vi.spyOn(forumHtml, 'textContentFromHtml');
      try {
        if (kind === 'replies') {
          const result = await getYaohuoRepliesDirect({
            id: '123',
            categoryId: '177',
            order: 'oldest',
            position: { kind: 'start' },
            yaohuoFetcher
          });
          expect(result.items.map((reply) => String(reply.floor))).toEqual(ids);
        } else {
          const result =
            kind === 'feed'
              ? await getYaohuoFeedDirect({ yaohuoFetcher })
              : await searchYaohuoDirect({ query: '主题', yaohuoFetcher });
          expect(result.items.map((item) => item.id)).toEqual(ids);
          expect(result.items.map((item) => item.title)).toEqual(ids.map((id) => `主题 ${id}`));
          expect(parse.mock.calls.length).toBeLessThanOrEqual(1);
        }
        expect(parse.mock.calls.filter(([input]) => input === html).length).toBeLessThanOrEqual(1);
        expect(visibleText.mock.calls.filter(([input]) => input === html).length).toBeLessThanOrEqual(1);
      } finally {
        parse.mockRestore();
        visibleText.mockRestore();
      }
    }
  );

  it('recognizes a redirect to the login form and rejects foreign feed destinations', async () => {
    const html =
      '<form name="login" method="post"><input id="logname" name="logname"><input id="password" name="logpass"></form>';
    const loginUrl = 'https://www.yaohuo.me/waplogin.aspx?siteid=1000';
    const redirectedFeed = (url: string) =>
      getYaohuoFeedDirect({ yaohuoFetcher: async () => withResponseUrl(new Response(html), url) });
    await expect(redirectedFeed(loginUrl)).rejects.toMatchObject({ reason: 'expired', loginRequired: true });
    await expect(redirectedFeed('https://example.org/waplogin.aspx?siteid=1000')).rejects.toThrow('妖火链接不属于');
    expect(() => parseYaohuoListHtml(html, { url: loginUrl })).toThrow('妖火登录已失效');
    await expect(
      searchYaohuoDirect({ query: '主题', yaohuoFetcher: async () => withResponseUrl(new Response(html), loginUrl) })
    ).rejects.toMatchObject({ reason: 'expired', loginRequired: true });
  });

  it('preserves site notices for direct reads without inventing a topic or fetching favorites', async () => {
    const html =
      '<html><head><title>提示信息 - 妖火茶馆</title></head><body><div class="title">温馨提示</div><div class="tip">正在<strong>审核</strong>中！</div><div class="btBox">返回</div></body></html>';
    const yaohuoFetcher = vi.fn(async () => new Response(html));
    const topic = { id: '1580807', source: 'yaohuo', url: 'https://www.yaohuo.me/bbs-1580807.html' } as Topic;
    await expect(getYaohuoTopicDirect({ topic, yaohuoFetcher })).rejects.toMatchObject({
      message: '妖火提示：正在审核中！',
      reason: 'site-notice'
    });
    expect(yaohuoFetcher).toHaveBeenCalledTimes(1);
    await expect(
      getYaohuoRepliesDirect({ id: topic.id, order: 'newest', position: { kind: 'start' }, yaohuoFetcher })
    ).rejects.toMatchObject({
      message: '妖火提示：正在审核中！',
      reason: 'site-notice'
    });
    await expect(getYaohuoFeedDirect({ yaohuoFetcher })).rejects.toMatchObject({ reason: 'site-notice' });
    await expect(searchYaohuoDirect({ query: '主题', yaohuoFetcher })).rejects.toMatchObject({ reason: 'site-notice' });
    const authored =
      '<title>提示信息 - 妖火茶馆</title><div class="bbscontent"><div class="title">温馨提示</div><div class="tip">正在审核中！</div></div>';
    await expect(
      getYaohuoTopicDirect({ topic, yaohuoFetcher: async () => new Response(authored) })
    ).resolves.toMatchObject({ id: topic.id });
  });

  it('reads ended status and explicit empty replies from site chrome instead of authored content', async () => {
    const opening = '<div class="content">[标题] topic</div><div class="bbscontent">正文</div>';
    const ended = '<div class="tipmini">{alice(ID7)结束原因: 已结束 09-06 19:55}</div>';
    const empty = '<div class="view-no-reply-tip"><span class="view-no-reply-text">暂无回复，快抢沙发哦</span></div>';
    const parsed = parseYaohuoTopicHtml(opening + ended + empty, { id: '1578926' });
    expect(parsed).toMatchObject({ closed: true, replyCount: 0 });
    const authored = parseYaohuoTopicHtml(
      '<div class="content">[标题] topic</div><div class="bbscontent">' + ended + empty + '</div>',
      { id: '1578926' }
    );
    expect(authored.closed).toBe(false);
    expect(authored.replyCount).toBeUndefined();
    expect(parseYaohuoTopicHtml(opening + empty, { id: '1578926' })).toMatchObject({ closed: false, replyCount: 0 });
    expect(
      parseYaohuoTopicHtml(opening + '<div class="viewContent"><div class="recontent">' + empty + '</div></div>', {
        id: '1578947'
      })
    ).toMatchObject({ closed: false, replyCount: 0 });
    const detail = await getYaohuoTopicDirect({
      topic: { ...parsed, replyCount: 5 },
      yaohuoFetcher: async (input) => new Response(String(input).includes('favlist') ? '' : opening + ended + empty)
    });
    expect(detail).toMatchObject({ closed: true, replyCount: 0 });
  });

  it.each(['oldest', 'newest'] as const)('accepts an identified empty %s start without a page field', async (order) => {
    const html = '<title>查看回复</title><div>您查看的楼层不存在。</div><a href="/bbs-1578926.html">返回主题</a>';
    const read = (position: ReplyWindowPosition, body = html) =>
      getYaohuoRepliesDirect({
        id: '1578926',
        categoryId: '177',
        order,
        position,
        replyCount: 0,
        yaohuoFetcher: async () => new Response(body)
      });
    await expect(read({ kind: 'start' })).resolves.toMatchObject({
      items: [],
      completeness: 'complete',
      currentPage: 1,
      hasMore: false,
      nextPage: null,
      previousPage: null
    });
    await expect(read({ kind: 'target', target: { floor: 1 } })).rejects.toThrow();
    await expect(read({ kind: 'cursor', page: 2, offset: null })).rejects.toThrow();
    await expect(read({ kind: 'start' }, '<div>栏目ID不正确！</div>')).rejects.toThrow();
    await expect(read({ kind: 'start' }, html.replace('1578926', '9999999'))).rejects.toThrow();
  });

  it('fetches yaohuo through the native read-only cookie jar', async () => {
    const yaohuoFetcher = textFetcher(
      '<div class="listdata"><a href="/bbs-123.html">妖火主题</a>/alice/阅1/05-20 10:00</div>'
    );

    const result = await getYaohuoFeedDirect({
      category: '177',
      page: 2,
      limit: 30,
      yaohuoFetcher
    });

    expect(yaohuoFetcher).toHaveBeenCalledExactlyOnceWith(
      'https://www.yaohuo.me/bbs/book_list.aspx?action=new&classid=177&page=2&siteid=1000',
      expect.objectContaining({ credentials: 'include', redirect: 'follow' })
    );
    const headers = new Headers(yaohuoFetcher.mock.calls[0][1]?.headers);
    expect(headers.get('Accept-Language')).toBe('zh-CN,zh;q=0.9,en;q=0.8');
    expect(headers.get('Referer')).toBe('https://www.yaohuo.me/bbs/');
    expect(headers.get('Sec-Fetch-Site')).toBe('same-origin');
    expect(headers.get('User-Agent')).toBe('native-provider-user-agent');
    for (const name of ['Cookie', 'Sec-CH-UA', 'Sec-CH-UA-Mobile', 'Sec-CH-UA-Platform']) {
      expect(headers.has(name), name).toBe(false);
    }
    expect(result.items[0]).toMatchObject({ source: 'yaohuo', id: '123', title: '妖火主题' });
  });

  it('keeps explicitly pinned Yaohuo topics ahead of newer topics without classifying their titles as badges', async () => {
    const yaohuoFetcher = textFetcher(`
      <ul class="post-items">
        <li class="post-item"><a class="post-title" href="/bbs-125.html">论坛公告<span class="post-flag">置顶</span></a>
          <span class="post-time" title="2026-05-01 08:00:00">5月1日</span></li>
        <li class="post-item"><a class="post-title" href="/bbs-126.html">【置顶】这是标题<span class="post-flag">赏</span></a>
          <span class="post-time" title="2026-08-01 08:00:00">8月1日</span></li>
      </ul>`);
    const feed = await getYaohuoFeedDirect({ category: '288', yaohuoFetcher });

    expect(feed.items.map(({ title, pinned }) => [title, pinned === true])).toEqual([
      ['论坛公告', true],
      ['【置顶】这是标题', false]
    ]);
  });

  it.each([
    { page: 1, category: '', suffix: '' },
    { page: 2, category: undefined, suffix: '&page=2' }
  ])('requests page $page of the all-category feed', async ({ page, category, suffix }) => {
    const yaohuoFetcher = textFetcher(
      '<div class="listdata"><a href="/bbs-123.html">妖火主题</a>/alice/阅1/05-20 10:00</div>'
    );
    await getYaohuoFeedDirect({ page, category, yaohuoFetcher });
    expect(yaohuoFetcher).toHaveBeenCalledWith(
      'https://www.yaohuo.me/bbs/book_list.aspx?action=new' + suffix,
      expect.any(Object)
    );
  });

  it('reads current Yaohuo search rows with source metadata, order and pagination', async () => {
    const html = `
      <div class="search-page post-page"><ul class="post-items">
        <li class="post-item" data-id="123">
          <a class="topic-link post-title" href="/bbs-123.html">测试<mark>搜索</mark>主题<span class="post-flag post-flag--warm">赏</span></a>
          <div class="post-meta"><span class="post-stat"><span class="post-author">测试 / 作者</span>
            <span class="post-count"><i class="post-sep">/</i><a href="/bbs/book_re.aspx?actoin=class&amp;siteid=1000&amp;classid=201&amp;id=123&amp;getTotal=27&amp;lpage=1">27</a>回<i class="post-sep">/</i>2571阅</span>
          </span><time class="post-time" title="2026-10-03 12:00:23">6天前</time></div>
        </li>
        <li class="post-item" data-id="124">
          <a class="topic-link post-title" href="/bbs-124.html">第二个<span>搜索</span>主题<span class="post-flag">附</span></a>
          <div class="post-meta"><span class="post-stat"><span class="post-author">另一位作者</span>
            <span class="post-count">/<a href="/bbs/book_re.aspx?id=124">0</a>回/12阅</span>
          </span><time class="post-time" title="2026-10-09 12:00:00">今天</time></div>
        </li>
      </ul></div>
      <div class="search-pagination post-pagination modern-pagination-container">
        <a href="/bbs/book_list_search.aspx?action=search&amp;siteid=1000&amp;classid=177&amp;type=title&amp;key=投票&amp;getTotal=826&amp;page=2">下一页</a>
        <a href="/bbs/book_list_search.aspx?action=search&amp;page=0">上一页</a>
        <div class="showpage">第 1/56 页，共 826 条</div>
      </div>
    `;
    const yaohuoFetcher = textFetcher(html);
    const result = await searchYaohuoDirect({ query: '投票', category: '177', yaohuoFetcher });
    expect(new URL(yaohuoFetcher.mock.calls[0][0]).pathname).toBe('/bbs/book_list_search.aspx');

    expect(result.items.map(({ id }) => id)).toEqual(['123', '124']);
    expect(result.items[0]).toMatchObject({
      title: '测试搜索主题',
      author: '测试 / 作者',
      categoryId: '201',
      category: '资源共享',
      replyCount: 27,
      viewCount: 2571,
      displayTimeText: '6天前',
      createdAt: '2026-10-03T04:00:23.000Z'
    });
    expect(result.items[0].authorId).toBeUndefined();
    expect(result.items[0].authorUrl).toBeUndefined();
    expect(result.items[1]).toMatchObject({ title: '第二个搜索主题', categoryId: '177', replyCount: 0, viewCount: 12 });
    expect(result).toMatchObject({ hasMore: true, nextPage: 2 });
    expect(sourceDiagnosticSummary(result)).toMatchObject({ candidateCount: 2, validCount: 2, isParseEmpty: false });
    const root = parseHtml(html);
    const original = root.toString();
    const list = parseYaohuoListDocument(root, html);
    expect(list.items.map(({ id, title }) => ({ id, title }))).toEqual([
      { id: '124', title: '第二个搜索主题' },
      { id: '123', title: '测试搜索主题' }
    ]);
    expect(root.toString()).toBe(original);
  });

  it('keeps the selected yaohuo board on search results when the result link omits classid', async () => {
    const yaohuoFetcher = textFetcher(`
      <div class="listdata"><a href="/bbs-321.html">妖火茶馆搜索结果</a>/alice/阅1/05-20 10:00</div>
    `);

    const result = await searchYaohuoDirect({
      query: '茶馆',
      category: '177',
      yaohuoFetcher
    });

    expect(result.items[0]).toMatchObject({
      id: '321',
      categoryId: '177',
      category: '妖火茶馆'
    });
  });

  it('fetches later yaohuo search pages through the search pagination endpoint', async () => {
    const yaohuoFetcher = textFetcher(
      '<div class="listdata"><a href="/bbs-456.html">第二页结果</a>/alice/阅1/05-20 10:00</div>'
    );

    const result = await searchYaohuoDirect({
      query: '免流',
      page: 2,
      yaohuoFetcher
    });

    expect(yaohuoFetcher).toHaveBeenCalledWith(
      'https://www.yaohuo.me/bbs/book_list_search.aspx?action=search&type=title&key=%E5%85%8D%E6%B5%81&classid=0&page=2&siteid=1000',
      expect.any(Object)
    );
    expect(result.items[0]).toMatchObject({ id: '456', title: '第二页结果' });
  });

  it('does not keep paginating yaohuo HTML when no topics were parsed', () => {
    const result = parseYaohuoListHtml('<a href="/bbs/book_list.aspx?page=51">下一页</a>', {
      classId: '177',
      page: 50,
      limit: 30
    });

    expect(result.items).toEqual([]);
    expect(result.hasMore).toBe(false);
    expect(result.nextPage).toBeNull();
  });

  it('ignores off-site links that look like yaohuo topic links', () => {
    const result = parseYaohuoListHtml(
      `
      <div class="listdata"><a href="https://evil.example/bbs-1539321.html">伪主题</a>/alice/阅1/05-20 10:00</div>
      <div class="listdata"><a href="/bbs-1539322.html">站内主题</a>/bob/阅1/05-20 10:01</div>
    `,
      {
        classId: '177',
        page: 1,
        limit: 30
      }
    );

    expect(result.items.map((item) => item.id)).toEqual(['1539322']);
  });

  it('parses current yaohuo listdata rows with multiple classes', () => {
    const result = parseYaohuoListHtml(
      `
      <!--listS-->
      <div class="listdata line1">1.<img src="/NetImages/file.gif" alt="附"/><a class="topic-link" href="/bbs-1539321.html">局停后应急方案</a><br/><span class="louzhunicheng">畫家李問</span>/<a class="topic-link" href="/bbs/book_re.aspx?actoin=class&amp;siteid=1000&amp;classid=177&amp;id=1539321&amp;getTotal=0&amp;lpage=1">0</a>回/39阅 <span class="right">今天 午夜<span></div>
      <div class="listdata line2">2.<a class="topic-link" href="/bbs-1539320.html">dnshe域名互助</a><br/><span class="louzhunicheng">冷眸阳少</span>/<a class="topic-link" href="/bbs/book_re.aspx?actoin=class&amp;siteid=1000&amp;classid=177&amp;id=1539320&amp;getTotal=0&amp;lpage=1">0</a>回/37阅 <span class="right">今天 午夜<span></div>
      <!--listE-->
    `,
      {
        classId: '177',
        page: 1,
        limit: 30
      }
    );

    expect(result.items).toHaveLength(2);
    expect(result.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          source: 'yaohuo',
          id: '1539321',
          title: '局停后应急方案',
          author: '畫家李問',
          categoryId: '177',
          category: '妖火茶馆',
          replyCount: 0,
          viewCount: 39
        })
      ])
    );
  });

  it('orders relative times from a single Beijing clock snapshot, retaining ties', () => {
    const now = vi
      .spyOn(Date, 'now')
      .mockReturnValueOnce(Date.parse('2026-05-25T01:00:00+08:00'))
      .mockReturnValue(Date.parse('2026-05-26T01:00:00+08:00'));
    try {
      const times = ['前天 下午2:30', '1小时前', '昨天 晚上8:15', '60分钟前', '3天前'];
      const html = times
        .map(
          (time, index) =>
            `<div class="listdata"><a href="/bbs-${index + 1}.html">第${index + 1}条</a>/alice/阅1 <span class="right">${time}</span></div>`
        )
        .join('');
      expect(
        parseYaohuoListHtml(html, { page: 1, limit: 30 }).items.map(({ id, createdAt }) => [id, createdAt])
      ).toEqual([
        ['2', '2026-05-24T16:00:00.000Z'],
        ['4', '2026-05-24T16:00:00.000Z'],
        ['3', '2026-05-24T12:15:00.000Z'],
        ['1', '2026-05-23T06:30:00.000Z'],
        ['5', '2026-05-21T17:00:00.000Z']
      ]);
    } finally {
      now.mockRestore();
    }
  });

  it('uses yaohuo class ids from list row links before falling back to the selected class', () => {
    const result = parseYaohuoListHtml(
      `
      <div class="listdata line1">
        <a class="topic-link" href="/bbs-1539321.html">悬赏主题</a>/alice/
        <a href="/bbs/book_re.aspx?classid=213&amp;id=1539321">0</a>回/1阅 <span class="right">05-20 10:00</span>
      </div>
    `,
      { classId: '177', page: 1, limit: 30 }
    );

    expect(result.items[0]).toMatchObject({ id: '1539321', categoryId: '213', category: '悬赏问答' });
  });

  function expectNewYearDates() {
    const result = parseYaohuoListHtml(
      `
        <div class="listdata line1"><a class="topic-link" href="/bbs-1539321.html">跨年主题</a>/alice/阅1/12-31 23:50</div>
        <div class="listdata line2"><a class="topic-link" href="/bbs-1539322.html">新年主题</a>/bob/阅1/01-01 00:10</div>
      `,
      { classId: '177', page: 1, limit: 30 }
    );

    expect(result.items.find((item) => item.id === '1539321')?.createdAt).toBe('2025-12-31T15:50:00.000Z');
    expect(result.items.find((item) => item.id === '1539322')?.createdAt).toBe('2025-12-31T16:10:00.000Z');
  }

  it('uses Beijing time to infer partial yaohuo dates when the device month is still last year', () =>
    withFakeTime('2025-12-31T16:30:00.000Z', () => {
      const yearSpy = vi.spyOn(Date.prototype, 'getFullYear').mockReturnValue(2025);
      const monthSpy = vi.spyOn(Date.prototype, 'getMonth').mockReturnValue(11);
      try {
        expectNewYearDates();
      } finally {
        yearSpy.mockRestore();
        monthSpy.mockRestore();
      }
    }));

  it('does not parse slash-separated yaohuo numeric fields as views without the view marker', () => {
    const result = parseYaohuoListHtml(
      `
      <div class="listdata line1">
        <a class="topic-link" href="/bbs-1539321.html">妖火主题</a>/alice/10/100 <span class="right">05-20 10:00</span>
      </div>
    `,
      {
        classId: '177',
        page: 1,
        limit: 30
      }
    );

    expect(result.items[0]).toMatchObject({
      id: '1539321',
      viewCount: undefined
    });
  });

  function selfNavigation(id: string, name: string) {
    return textFetcher(`
      <div class="top2">
        <a href="/myfile.aspx">我的地盘</a>
        <a href="/bbs/userinfo.aspx?touserid=${id}">${name}</a>
        <a href="/bbs/book_list_search.aspx">帖子</a>
        <a href="/bbs/messagelist.aspx">信箱</a>
      </div>
    `);
  }

  it('checks login from the exact top2 self-account navigation without setting a Cookie header', async () => {
    const yaohuoFetcher = selfNavigation('7', '火友');

    const result = await checkYaohuoLoginDirect({ yaohuoFetcher });

    expect(result.loginRequired).toBe(false);
    expect(result.currentUser).toMatchObject({
      source: 'yaohuo',
      id: '7',
      username: '火友',
      url: 'https://www.yaohuo.me/bbs/userinfo.aspx?touserid=7'
    });
    expect(yaohuoFetcher).toHaveBeenCalledExactlyOnceWith(
      'https://www.yaohuo.me/wapindex.aspx?sid=-2',
      expect.objectContaining({ credentials: 'include' })
    );
    const [, init] = yaohuoFetcher.mock.calls[0];
    expect(init?.method ?? 'GET').toBe('GET');
    expect(new Headers(init?.headers).has('Cookie')).toBe(false);
  });

  it('keeps an incomplete Yaohuo login page unknown', async () => {
    const yaohuoFetcher = vi.fn(async (input: string) =>
      input === 'https://www.yaohuo.me/wapindex.aspx?sid=-2'
        ? new Response('<div class="listdata"><a href="/bbs-123.html">公开主题</a></div>')
        : new Response(`
          <form name="login" method="post">
            <input id="logname" name="logname" />
          </form>
        `)
    );

    await expect(checkYaohuoLoginDirect({ yaohuoFetcher })).resolves.toMatchObject({
      ok: false,
      loginRequired: false,
      reason: 'unknown'
    });
    expect(yaohuoFetcher).toHaveBeenCalledTimes(2);
  });

  it('keeps a partial top2 user link unknown', () => {
    expect(
      checkYaohuoLoginHtml(`
      <div class="top2">
        <a href="/bbs/userinfo.aspx?touserid=42">空间</a>
        <a href="/bbs-123.html">公开主题</a>
      </div>
    `).currentUser ?? null
    ).toBeNull();
  });

  it.each([401, 403, 404])('keeps Yaohuo HTTP %i unknown instead of clearing login state', async (status) => {
    const yaohuoFetcher = vi.fn(async () => new Response('', { status }));
    const check = checkYaohuoLoginDirect({ yaohuoFetcher });
    await expect(check).rejects.toBeInstanceOf(Error);
    await expect(check).rejects.toMatchObject({ message: `HTTP ${status}` });
    await expect(check).rejects.not.toMatchObject({ loginRequired: true });
  });

  it.each([
    [
      'a public profile card',
      `
        <div class="line1">个人资料：<a href="/bbs/userinfo.aspx?touserid=7">火友</a></div>
        <div class="listdata"><a href="/bbs-123.html">公开主题</a></div>
      `
    ],
    [
      'a public row whose title contains 我的',
      `
        <div class="listdata">
          <a href="/bbs/userinfo.aspx?touserid=7">发帖人</a>
          <a href="/bbs-123.html">我的一天</a>
        </div>
      `
    ],
    [
      'welcome text in a public row',
      `
        <div class="listdata">
          <a href="/bbs/userinfo.aspx?touserid=7">alice</a>
          <a href="/bbs-123.html">欢迎 alice 加入</a>
        </div>
      `
    ]
  ])('does not infer the current Yaohuo user from %s', (_label, html) => {
    expect(checkYaohuoLoginHtml(html).currentUser ?? null).toBeNull();
  });

  it('does not accept legacy top welcome or logout text as identity proof', () => {
    const currentUser =
      checkYaohuoLoginHtml(
        '<div class="top">火友的<a href="/bbs/userinfo.aspx?touserid=7">空间</a> <a href="/bbs/logout.aspx">退出</a></div>'
      ).currentUser ?? null;
    const fallbackUser =
      checkYaohuoLoginHtml(
        '<div class="top"><a href="/bbs/userinfo.aspx?touserid=8">我的地盘</a> <a href="/bbs/logout.aspx">退出</a></div>'
      ).currentUser ?? null;

    expect(currentUser).toBeNull();
    expect(fallbackUser).toBeNull();
  });

  it('cancels an in-flight Yaohuo feed request with the caller', async () => {
    const controller = new AbortController();
    const yaohuoFetcher = vi.fn(async (_input: string, _init?: RequestInit) => {
      controller.abort();
      return new Response('<div class="listdata"></div>');
    });
    await expect(getYaohuoFeedDirect({ yaohuoFetcher, signal: controller.signal })).rejects.toMatchObject({
      name: 'RequestCanceledError'
    });
    expect(yaohuoFetcher.mock.calls[0][1]?.signal?.aborted).toBe(true);
  });

  it('keeps the yaohuo topic read independent from the ordinary reply window', async () => {
    const topic = yaohuoTopicFixture({ replyCount: 1 });
    const yaohuoFetcher = vi.fn(async (input: string) => {
      if (input.includes('book_re.aspx')) {
        throw new Error('topic read must not fetch replies');
      }
      if (input.includes('/bbs/favlist.aspx')) {
        return new Response('');
      }
      return new Response(
        '<div class="content">[标题] 妖火帖子 (阅1) [时间] 2026-05-20 10:00</div><div class="subtitle"><a href="/userinfo.aspx">alice</a></div><div class="bbscontent"><!--listS--><p>body</p><!--listE--></div>更多回帖(1)<a href="/bbs/book_list.aspx?classid=177">妖火茶馆</a>',
        { headers: { 'Referrer-Policy': 'same-origin' } }
      );
    });

    const detail = await getYaohuoTopicDirect({ topic, yaohuoFetcher });

    expect(yaohuoFetcher).toHaveBeenNthCalledWith(1, 'https://www.yaohuo.me/bbs-123.html', expect.any(Object));
    expect(yaohuoFetcher.mock.calls.some(([input]) => /\/book_re\.aspx$/i.test(new URL(input).pathname))).toBe(false);
    expect(detail.replyCount).toBe(1);
    expect(detail).toMatchObject({
      mediaReferrer: { documentUrl: 'https://www.yaohuo.me/bbs-123.html', documentPolicy: 'same-origin' },
      replies: [],
      replyCompleteness: 'partial',
      replyHasMore: true
    });
  });

  async function topicWithFavorites(favorites: () => Response) {
    const yaohuoFetcher = vi.fn(async (input: string) => {
      if (input.includes('/bbs/favlist.aspx')) return favorites();
      return new Response(
        '<div class="content">[标题] 妖火帖子 (阅1) [时间] 2026-05-20 10:00</div><div class="bbscontent"><!--listS--><p>body</p><!--listE--></div><a href="/bbs/book_list.aspx?classid=177">妖火茶馆</a>'
      );
    });

    const detail = await getYaohuoTopicDirect({ topic: yaohuoTopicFixture(), yaohuoFetcher });
    return { yaohuoFetcher, detail };
  }

  it('keeps the topic readable when the favorite state is unavailable', async () => {
    const { detail } = await topicWithFavorites(() => {
      throw new Error('favorite list unavailable');
    });

    expect(detail.contentHtml).toContain('body');
    expect(detail.replies).toEqual([]);
    expect(detail.bookmarked).toBeUndefined();
    expect(detail.bookmarkId).toBeUndefined();
    expect(sourceDiagnosticSummary(detail)).toMatchObject({
      validCount: 1,
      partialErrorCount: 1,
      hasDegradation: true
    });
  });

  it.each(['?key=同名主题&page=broken', '?key=同名主题', 'javascript:void(0)'])(
    'leaves an unread favorites continuation unknown for %s',
    async (link) => {
      const fetcher = vi.fn(
        async () =>
          new Response(
            `<title>收藏夹</title><div class="modern-list-item"><a href="/bbs-456.html">同名主题</a><button data-fav-id="987"></button></div><a href="${link}">下一页</a>`
          )
      );
      await expect(
        getYaohuoFavoriteState({ id: '123', title: '同名主题', yaohuoFetcher: fetcher })
      ).resolves.toBeNull();
      expect(fetcher).toHaveBeenCalledTimes(1);
    }
  );

  it('keeps checking same-title favorites by page and treats maintenance as unknown', async () => {
    const item = (id: string) =>
      `<div class="modern-list-item"><a href="/bbs-${id}.html">同名主题</a><button data-fav-id="987"></button></div>`;
    const first =
      '<title>收藏夹</title>' + item('456') + '<a href="/bbs/favlist.aspx?key=同名主题&page=2&sid=ignored">下一页</a>';
    const fetcher = (body: string) =>
      vi.fn(async (url: string) => new Response(new URL(url).searchParams.has('page') ? body : first));
    const valid = fetcher('<title>收藏夹</title>' + item('123'));
    await expect(getYaohuoFavoriteState({ id: '123', title: '同名主题', yaohuoFetcher: valid })).resolves.toEqual({
      bookmarked: true,
      bookmarkId: 987
    });
    expect(valid.mock.calls.map(([url]) => new URL(url).searchParams.get('page'))).toEqual([null, '2']);
    expect(valid.mock.calls.every(([url]) => !new URL(url).searchParams.has('sid'))).toBe(true);
    await expect(
      getYaohuoFavoriteState({ id: '123', title: '同名主题', yaohuoFetcher: fetcher('<title>系统维护</title>') })
    ).resolves.toBeNull();
  });

  it.each([
    ['', 2, false],
    ['<button>下一页</button>', null, false],
    ['<a href="?page=broken">下一页</a>', null, false],
    ['<a href="?page=2e1">下一页</a>', null, false],
    ['<a href="?page=1">下一页</a>', null, true],
    ['<a href="?classid=177&page=2">下一页</a>', null, false],
    ['<a href="?page=broken">下一页</a><a href="?page=3">下一页</a>', 3, false]
  ] as const)('only infers feed pagination without explicit navigation (%s)', async (links, nextPage, repeated) => {
    const html =
      '<div class="listdata"><a href="/bbs-123.html">主题</a></div><input name="getTotal" value="16">' + links;
    const result = await getYaohuoFeedDirect({ yaohuoFetcher: async () => new Response(html) });
    expect(result.nextPage).toBe(nextPage);
    expect(sourceDiagnosticSummary(result)).toMatchObject({ hasRepeatedCursor: repeated });
  });

  it('validates search page numbers in both the cursor and the returned address', async () => {
    const href = 'https://www.yaohuo.me/bbs/book_list_search.aspx?action=search&type=title&key=query&page=2e1';
    const html = '<div class="listdata"><a href="/bbs-123.html">主题</a></div>';
    const yaohuoFetcher = vi.fn(async (url: string) =>
      withResponseUrl(new Response(html), url.replace('page=1&', 'page=1.0&'))
    );
    await expect(
      searchYaohuoDirect({ query: 'query', page: 20, cursor: JSON.stringify([null, href]), yaohuoFetcher })
    ).rejects.toThrow('未确认请求的列表入口');
    expect(new URL(yaohuoFetcher.mock.calls[0]![0]).searchParams.get('page')).toBe('1');
  });

  it('follows the confirmed next Yaohuo list page in the same query and strips session parameters', async () => {
    const firstPage =
      '<div class="listdata"><a href="/bbs-123.html">主题</a></div>' +
      '<a href="/bbs/book_list.aspx?action=new&classid=177&page=1">下一页</a>' +
      '<a href="/bbs/book_list.aspx?action=new&classid=201&page=2&getTotal=1120568&sid=ignored">下一页</a>';
    const yaohuoFetcher = vi.fn(
      async (url: string) =>
        new Response(
          new URL(url).searchParams.get('page') === '1'
            ? firstPage
            : '<div class="listdata"><a href="/bbs-124.html">主题二</a></div>'
        )
    );
    const scope = { category: '201', scope: 'fixture-session', yaohuoFetcher };
    const first = await getYaohuoFeedDirect(scope);
    expect(first.nextPage).toBe(2);
    expect(sourceDiagnosticSummary(first)).toMatchObject({ hasRepeatedCursor: false, hasDegradation: false });
    const next = await getYaohuoFeedDirect({ ...scope, page: 2, cursor: first.nextCursor ?? undefined });
    expect(next).toMatchObject({ items: [{ id: '124' }], hasMore: false });
    const params = new URL(yaohuoFetcher.mock.calls[1]![0]).searchParams;
    expect(params.get('getTotal')).toBe('1120568');
    expect(params.has('sid')).toBe(false);
    await getYaohuoFeedDirect({ ...scope, category: '177', page: 2, cursor: first.nextCursor ?? undefined });
    expect(new URL(yaohuoFetcher.mock.calls[2]![0]).searchParams.get('page')).toBe('1');
  });

  it('does not send yaohuo cookies to an off-site topic url', async () => {
    const yaohuoFetcher = textFetcher('');

    await expect(
      getYaohuoTopicDirect({
        topic: yaohuoTopicFixture({ url: 'https://evil.example/bbs-123.html', replyCount: 1 }),
        yaohuoFetcher
      })
    ).rejects.toThrow('妖火链接不属于 www.yaohuo.me');

    expect(yaohuoFetcher).not.toHaveBeenCalled();
  });

  it.each(['/bbs-456.html?id=123', '/bbs/book_view.aspx?ID=456', '/bbs/book_view.aspx?id=123&ID=456'])(
    'rejects a conflicting Yaohuo topic redirect before parsing the opening: %s',
    async (path) => {
      const url = 'https://www.yaohuo.me' + path;
      const html = '<div class="bbscontent">正文</div>';
      const yaohuoFetcher = vi.fn(async () => withResponseUrl(new Response(html), url));
      const topic = yaohuoTopicFixture();
      await expect(getYaohuoTopicDirect({ topic, yaohuoFetcher })).rejects.toThrow('主题身份不一致');
      expect(yaohuoFetcher).toHaveBeenCalledTimes(1);
    }
  );

  it.each([
    '',
    '<div class="subtitle"><a href="/userinfo.aspx?touserid=7">楼主</a></div>',
    '<div class="bbscontent"><img></div>',
    '<div class="bbscontent"><p><img src="/images/transparent.gif"></p></div>'
  ])('rejects an opening without any readable post content (%s)', async (html) => {
    const detail = await getYaohuoTopicDirect({
      topic: yaohuoTopicFixture(),
      deferFavorite: true,
      yaohuoFetcher: async () => new Response(html)
    });
    expect(sourceDiagnosticSummary(detail)).toMatchObject({
      candidateCount: 1,
      validCount: 0,
      droppedCount: 1,
      isParseEmpty: true,
      partialErrorCount: 0
    });
  });

  it.each([
    '<img src="/image.webp">',
    '<img src="/images/transparent.gif" data-src="/image.webp">',
    '<img data-original="/image.webp">',
    '<img srcset="/image.webp 2x">',
    '<div class="attachment"><a href="/bbs/download.aspx?id=9">下载附件</a></div>'
  ])('keeps an image-only or attachment-only body (%s)', (html) => {
    const detail = parseTopicPage('1622471', `<div class="bbscontent">${html}</div>`);
    expect(sourceDiagnosticSummary(detail)?.validCount).toBe(1);
    expect(detail.contentHtml).toContain('https://www.yaohuo.me/');
  });

  it('does not reuse the old board name when detail confirms a different board', async () => {
    const detail = await getYaohuoTopicDirect({
      topic: yaohuoTopicFixture({ category: '妖火茶馆' }),
      deferFavorite: true,
      yaohuoFetcher: async () =>
        new Response(
          '<div class="bbscontent">正文</div><div class="post-navigation"><a href="/bbs/book_list.aspx?classid=999">版块</a></div>'
        )
    });
    expect(detail.categoryId).toBe('999');
    expect(detail.category).toBeUndefined();
  });

  it('keeps the list category when yaohuo topic detail omits class links', async () => {
    const yaohuoFetcher = vi.fn(
      async (input: string) =>
        new Response(
          input.includes('book_re.aspx')
            ? ''
            : '<div class="content">[标题] 妖火资源帖 (阅1) [时间] 2026-05-20 10:00</div><div class="subtitle"><a href="/userinfo.aspx">alice</a></div><div class="bbscontent"><!--listS--><p>body</p><!--listE--></div>'
        )
    );

    const detail = await getYaohuoTopicDirect({
      topic: yaohuoTopicFixture({
        id: '456',
        title: '妖火资源帖',
        url: 'https://www.yaohuo.me/bbs-456.html',
        categoryId: '201',
        category: '资源分享'
      }),
      yaohuoFetcher
    });

    expect(yaohuoFetcher.mock.calls.some(([input]) => String(input).includes('book_re.aspx'))).toBe(false);
    expect(detail).toMatchObject({ categoryId: '201', category: '资源分享' });
  });

  it('reads yaohuo topic author level from the original poster row only', () => {
    const detail = parseTopicPage(
      '1559685',
      `
      <div class="content">[标题] 妖火等级主题 (阅1) [时间] 2026-05-20 10:00</div>
      <div class="bbscontent"><!--listS--><p>body</p><!--listE--></div>
      <div class="louzhuxinxi subtitle">[楼主]<a href="/bbs/userinfo.aspx?touserid=36925">一葉知秋</a>(4级水面的小草)[荣誉]</div>
    `
    );

    expect(detail.author).toBe('一葉知秋');
    expect(detail.authorLevelLabel).toBe('4级水面的小草');
  });

  function legacyPoll(markup: string, title = '妖火投票', body = 'body') {
    return parseTopicPage(
      '123',
      `
      <div class="content">[标题] ${title} (阅2) [时间] 2026-05-20 10:00</div>
      <div class="subtitle"><a href="/userinfo.aspx?touserid=1">alice</a></div>
      <div class="bbscontent"><!--listS--><p>${body}</p><!--listE--></div>
      ${markup}
      <a href="/bbs/book_list.aspx?classid=177">妖火茶馆</a>
    `
    );
  }

  const legacyChoices = `<div class="toupiao">
        <a href="/bbs/book_view_toVote.aspx?vid=55">[投票] 选项 A (2)</a><br>
        <a href="/bbs/book_view_toVote.aspx?vid=56">[投票] 选项 B (5)</a>
      </div>`;

  it('keeps legacy option labels and surrounding discussions out of poll state', () => {
    const choices = legacyChoices.replace('选项 A', '当前版本').replace('选项 B', '已投票也能看结果吗');
    const replies = '<div class="recontent">投票已关闭，多选，可选5项' + legacyChoices + '</div>';
    const detail = legacyPoll(
      choices + '<span class="retext">已投票，投票已关闭</span>' + replies,
      '投票',
      '讨论已投票的状态'
    );
    expect(detail.polls?.[0]).toMatchObject({
      voted: false,
      closed: false,
      multiple: false,
      readonly: true,
      options: [
        { label: '当前版本', selected: false },
        { label: '已投票也能看结果吗', selected: false }
      ]
    });
  });

  it.each([
    '<blockquote>投票已关闭</blockquote>',
    '<span class="retext">已投票</span>',
    '<blockquote><a href="/bbs/book_view_toVote.aspx?vid=99">[已投] 引用选项</a></blockquote>'
  ])('ignores authored content nested inside legacy vote options (%s)', (content) => {
    const poll = legacyPoll(legacyChoices.replace('</div>', content + '</div>')).polls?.[0];
    expect(poll).toMatchObject({ voted: false, closed: false, options: [{ id: '55' }, { id: '56' }] });
  });

  it.each([
    legacyChoices.replace('[投票]', '[已投]'),
    legacyChoices + '<span>已投票<blockquote>投票已关闭</blockquote></span>'
  ])('keeps the viewer for a legacy vote identified by a selection or adjacent status', (markup) => {
    const viewer = '<script>window.replyDeleteConfig = { myUserId: "88" };</script>';
    const poll = legacyPoll(viewer + markup).polls?.[0];
    expect(poll).toMatchObject({ voted: true, viewerId: '88', closed: false });
  });

  it('distinguishes missing vote totals from explicit zeroes and suffix counts', () => {
    const detail = legacyPoll(`<div class="toupiao">
        <a href="/bbs/book_view_toVote.aspx?vid=55">[投票] A</a>
        <a href="/bbs/book_view_toVote.aspx?vid=56">[投票] B (0)</a>
        <a href="/bbs/book_view_toVote.aspx?vid=57">[投票] C 3票</a>
      </div>`);
    expect(detail.polls?.[0].options.map(({ label, count }) => [label, count])).toEqual([
      ['A', undefined],
      ['B', 0],
      ['C', 3]
    ]);
  });

  it('maps yaohuo vote options wrapped in block elements with vote suffix counts', () => {
    const detail = legacyPoll(`<div class="toupiao">
        <p><a href="/bbs/book_view_toVote.aspx?vid=55">[投票] 选项 A（2）</a></p>
        <ul><li><a href="/bbs/book_view_toVote.aspx?vid=56">[投票] 选项 B(3票)</a></li></ul>
      </div>`);

    expect(detail.polls?.[0].options).toEqual([
      { id: '55', label: '选项 A', count: 2, selected: false },
      { id: '56', label: '选项 B', count: 3, selected: false }
    ]);
  });

  it('maps yaohuo multi-choice polls to selectable polls with choice limits', () => {
    const detail = legacyPoll(legacyChoices, '妖火多选投票', '多选，可选2项');

    expect(detail.polls?.[0]).toMatchObject({
      id: 'yaohuo-123',
      multiple: true,
      readonly: true,
      max: 2
    });
  });

  it.each([false, true])(
    'reads the modern single-choice poll with voted=%s without authored or reply state',
    (voted) => {
      const detail = parseTopicPage(
        '123',
        `
      <body${voted ? ' data-has-voted="true"' : ''}>
        <div class="content">[标题] 妖火投票 (阅2) [时间] 2026-10-09 12:00</div>
        <div class="bbscontent"><!--listS--><p>正文讨论已投票和多选，可选2项</p><!--listE--></div>
        <div class="vote-container" data-vote-url="/bbs/book_view_toVote.aspx" data-vote-csrf="synthetic-token">
          <div class="vote-title">单选投票: 共有21人参与</div>
          <div class="vote-option-row"><div class="vote-option-text">选项 A：投票已关闭是否合理</div><span class="VON1 view-hidden">(0)</span>
            <button type="button" data-siteid="1000" data-id="123" data-vid="55" data-vpage="1" data-lpage="1" data-vote-index="1" class="vote-button">投票</button>
          </div>
          <div class="vote-option-row"><div class="vote-option-text">选项 B</div><span class="VON2 view-hidden">(21)</span>
            <button type="button" data-siteid="1000" data-id="123" data-vid="56" data-vpage="1" data-lpage="1" data-vote-index="2" class="vote-button">投票</button>
          </div>
        </div>
        <div class="louzhuxinxi">楼主信息</div>
        <div class="recontent"><div class="vote-container"><div class="vote-title">投票已关闭</div>
          <div class="vote-option-row"><div class="vote-option-text">回复伪投票</div><button class="vote-button" data-id="123" data-vid="99">投票</button></div>
        </div></div>
      </body>
      `
      );

      expect(detail.polls).toStrictEqual([
        {
          id: 'yaohuo-123',
          title: '投票',
          voted,
          closed: false,
          multiple: false,
          participantCount: 21,
          options: [
            { id: '55', label: '选项 A：投票已关闭是否合理', count: 0, selected: false },
            { id: '56', label: '选项 B', count: 21, selected: false }
          ]
        }
      ]);
      expect(detail.contentHtml).toContain('正文讨论已投票和多选，可选2项');
      expect(detail.contentHtml).not.toMatch(/vote-container|vote-button|synthetic-token|选项 A|选项 B|回复伪投票/);
    }
  );

  it('reads voted modern poll results as readonly counts without inventing the selected choice', () => {
    const html = `
      <body>
        <div class="content">[标题] 妖火投票 (阅2) [时间] 2026-10-09 12:00</div>
        <div class="bbscontent"><!--listS--><p>投票正文</p><!--listE--></div>
        <div class="vote-container" data-vote-url="/bbs/book_view_toVote.aspx">
          <div class="vote-title">单选投票: 共有97人参与</div>
          <div class="vote-option-result"><div class="vote-option-label">选项 A</div><div class="vote-chart-container">
            <div class="vote-chart-bar" style="width:21.65%"></div><div class="vote-chart-text">21.65% (21)</div>
          </div></div>
          <div class="vote-option-result"><div class="vote-option-label">选项 B</div><div class="vote-chart-container">
            <div class="vote-chart-bar" style="width:25.77%"></div><div class="vote-chart-text">25.77% (25)</div>
          </div></div>
          <div class="vote-option-result"><div class="vote-option-label">选项 C</div><div class="vote-chart-container">
            <div class="vote-chart-bar" style="width:52.58%"></div><div class="vote-chart-text">52.58% (51)</div>
          </div></div>
          <div class="vote-message">您已经投过票，谢谢您的参与</div>
        </div>
        <div class="louzhuxinxi">楼主信息</div>
      </body>
    `;
    const detail = parseYaohuoTopicHtml(html, { id: '123' });

    expect(detail.polls).toStrictEqual([
      {
        id: 'yaohuo-123',
        title: '投票',
        voted: true,
        closed: false,
        multiple: false,
        readonly: true,
        participantCount: 97,
        options: [
          { id: 'yaohuo-123-result-1', label: '选项 A', count: 21 },
          { id: 'yaohuo-123-result-2', label: '选项 B', count: 25 },
          { id: 'yaohuo-123-result-3', label: '选项 C', count: 51 }
        ]
      }
    ]);
    expect(detail.contentHtml).toContain('投票正文');
    expect(detail.contentHtml).not.toMatch(/vote-container|vote-option-result|选项 A|选项 B|选项 C|您已经投过票/);
  });

  it('keeps yaohuo resource download content rendered outside the main post block', () => {
    const detail = parseTopicPage(
      '456',
      `
      <div class="content">[标题] 软件资源 (阅2) [时间] 2026-05-20 10:00</div>
      <div class="subtitle"><a href="/userinfo.aspx?touserid=1">alice</a></div>
      <div class="bbscontent">
        <!--listS--><p>软件说明</p><!--listE-->
      </div>
      <div class="intro">版本介绍：免登录使用修图特权。</div>
      <div class="download">下载地址：<a href="https://pan.quark.cn/s/abc">夸克网盘</a><br>提取码：1234</div>
      更多回帖(1)
      <a href="/bbs/book_list.aspx?classid=201">资源分享</a>
    `
    );

    expectIncludes(
      detail.contentHtml,
      '软件说明',
      '版本介绍：免登录使用修图特权。',
      '下载地址',
      '夸克网盘',
      '提取码：1234',
      'https://pan.quark.cn/s/abc'
    );
    expect(detail.contentHtml).not.toContain('更多回帖');
  });

  function videoTopic(body: string, afterBody = '') {
    return parseTopicPage(
      '1560017',
      `
      <div class="content">[标题] 视频主题 (阅2) [时间] 2026-05-20 10:00</div>
      <div class="subtitle"><a href="/userinfo.aspx?touserid=1">alice</a></div>
      <div class="bbscontent">
        <!--listS-->${body}<!--listE-->
      </div>${afterBody}
      更多回帖(1)
      <a href="/bbs/book_list.aspx?classid=177">妖火茶馆</a>
    `
    );
  }

  it.each([
    ['<p><audio src="/uploads/record.mp3"></audio></p>', '<forum-audio', '/uploads/record.mp3'],
    [
      '<div><iframe src="//player.bilibili.com/player.html?bvid=BV1GUdgBdESz"></iframe></div>',
      '<iframe',
      'bvid=BV1GUdgBdESz'
    ]
  ])('keeps playable media at both article boundaries for %s', (media, tag, url) => {
    const detail = videoTopic(media + '<p>正文</p>' + media);
    expect(detail.contentHtml.split(tag)).toHaveLength(3);
    expect(detail.contentHtml.indexOf(url)).toBeLessThan(detail.contentHtml.indexOf('正文'));
    expect(detail.contentHtml.lastIndexOf(url)).toBeGreaterThan(detail.contentHtml.indexOf('正文'));
  });

  it('keeps activity styling from an article or reply out of the site reward summary', () => {
    const detail = videoTopic(
      '<div class="paibi">正文礼金</div>',
      '<div class="recontent"><div class="notification-text">回复消息</div><span id="stamp-badge">回复获赏</span></div>'
    );
    expect(detail.contentHtml).toContain('正文礼金');
    expectExcludes(detail.contentHtml, '<blockquote>', '回复消息', '回复获赏');
  });

  it('keeps yaohuo activity reward status in topic content', () => {
    const detail = parseTopicPage(
      '1478784',
      `
      <div class="rectangle-container">
        <div class="notification-text"><i><svg></svg></i><span><span>派币</span><span>550000</span>已结束</span></div>
      </div>
      <div id="book-view-content" class="content">
        <div class="paibi"><span class="lijin">礼金</span><span class="lijinshuzi">550000</span><span class="meiren">每人</span><span class="meirenshuzi">200</span><span class="shengyu">(<span>余</span><span>0</span>)</span></div>
        <div class="Postinfo"><span>[标题]</span>49元开京东Plus会员<span>(阅45708)</span><br><span>[时间]<span>2025-10-28 01:20</span></span><span id="stamp-badge">获赏<span>1586</span></span></div>
        <div class="bbscontent"><!--listS-->618期间开通双倍积分哦！<!--listE--></div>
      </div>
    `
    );

    expect(detail).toMatchObject({
      title: '49元开京东Plus会员',
      viewCount: 45708
    });
    expectIncludes(
      detail.contentHtml,
      '派币 550000 已结束',
      '礼金 550000 每人 200',
      '获赏 1586',
      '618期间开通双倍积分哦！',
      '<blockquote>'
    );
    expect(detail.contentHtml).not.toContain('<svg');
  });

  it('keeps the real yaohuo article and attachment shape together', () => {
    const detail = parseTopicPage(
      '1540797',
      `
      <div id="book-view-content" class="content">
        <div class="Postinfo"><span>[标题]</span>Hypic醒图国际版 v8.7.0 免登录使用所有特权<span>(阅276)</span><br/><span>[时间]<span>2026-05-28 16:54</span></span></div>
        <div class="dashed"></div>
        <div class="bbscontent"><!--listS-->
          <div class="markdown-container">
            <h1 id="hypic">Hypic 醒图国际版</h1>
            <h2 id="section">应用简介</h2>
            <p>Hypic（醒图国际版）是一款功能强大的专业照片编辑应用。</p>
            <h2 id="section-1">版本特色</h2>
            <ul>
              <li><strong>解锁会员</strong>：所有VIP功能全部免费。</li>
              <li><strong>免登录使用</strong>：无需注册登录。</li>
            </ul>
            <h2 id="section-2">核心亮点功能</h2>
            <ul>
              <li><strong>AI头像生成</strong>：一键创建个性化数字肖像。</li>
            </ul>
            <hr />
            <p><strong>温馨提示</strong>：此为国际版，请酌情使用。</p>
          </div><br/><br/><!--listE-->
          <div id="KL_show_next_list" style="display:none"></div>
          <div class='attachment'><span class='attachmenSum'>共有1个附件(扣50个妖晶)</span><div class='attachmentinfo'><span class="downloadname"><span class="attachmentnumber">1.</span><span class='attachmentname'><span class='attachmentitle'>Hypic醒图国际版 v8.7.0 免登录使用所有特权</span></span><span class="downloadlink"><span class="downloadurl"><a class="urlbtn" href="/bbs/download.aspx?siteid=1000&amp;classid=201&amp;book_id=1540797&amp;id=927771">夸克网盘下载</a></span><span class="downloadcount">(1次)</span></span><span class="attachmentNote"></span></div>
        </div></div></div></div>
        <div class="louzhuxinxi subtitle"><span>[楼主]</span><a href="/bbs/userinfo.aspx?touserid=36925">李慕婉o</a></div>
        更多回帖(1)
    `
    );

    expectIncludes(
      detail.contentHtml,
      '应用简介',
      'Hypic（醒图国际版）',
      '版本特色',
      '核心亮点功能',
      '温馨提示',
      '夸克网盘下载'
    );
    expect(detail.contentHtml.match(/class="forum-attachment"/g)).toHaveLength(1);
    expectIncludes(detail.contentHtml, '扣50个妖晶', 'Hypic醒图国际版 v8.7.0 免登录使用所有特权', '(1次)');
    expect(detail.contentHtml).not.toMatch(/KL_show_next_list|attachmenSum|attachmentinfo|attachmentnumber/);
    expect(detail.contentHtml).not.toMatch(/<br\s*\/?>(?:\s*<br\s*\/?>)*\s*<div class="forum-attachment"/i);
    expectExcludes(detail.contentHtml, '李慕婉o', '更多回帖');
    expect(detail.yaohuoContinuation).toBeUndefined();
  });

  it.each([
    { id: '1622471', board: '201', listPage: '1', total: 2, placement: 'inside' },
    { id: '42', board: '177', listPage: '8', total: 4, placement: 'following' }
  ] as const)(
    'appends the marked Yaohuo article before the original attachment ($placement) through page $total',
    async ({ id, board, listPage, total, placement }) => {
      const html = (page: number, body: string) => {
        const raw = yaohuoOpeningPageHtml(page, body, id, { board, listPage, total, placement });
        return placement === 'inside'
          ? raw
          : raw
              .replace("'32767'", " '20' ")
              .replace(`siteid=1000&amp;classid=${board}`, `classid=${board}&amp;siteid=1000`)
              .replace("'vpage')", "'vpage');");
      };
      const first = parseTopicPage(id, html(1, '<p>第1段</p>'));
      expect(first.contentHtml).toContain('下载附件');
      expect(first.contentHtml).not.toContain('加载更多');
      expect(first.yaohuoContinuation).toMatchObject({ page: 1, total });
      let position = 1;
      const yaohuoFetcher = vi.fn(async (input: string, init?: RequestInit) => {
        const vpage = String(++position);
        const url = new URL(input);
        expect(url.origin + url.pathname).toBe('https://www.yaohuo.me/bbs/book_view.aspx');
        expect(Object.fromEntries(url.searchParams)).toEqual({
          siteid: '1000',
          classid: board,
          lpage: listPage,
          id,
          vpage
        });
        expect(init?.method ?? 'GET').toBe('GET');
        expect(new Headers(init?.headers).get('Referer')).toBe(first.url);
        const page = html(
          position,
          `<p onclick="bad()">第${vpage}段</p><img src="/next${vpage}.png"><script>bad()</script>`
        );
        url.searchParams.sort();
        return withResponseUrl(new Response(page), url.href);
      });
      let next = first;
      for (let page = 2; page <= total; page++) {
        const appended = await getYaohuoOpeningPage(next, { yaohuoFetcher });
        expect(appended.preparedContent.contentHtml).toBe(appended.contentHtml);
        expect(appended.preparedContent.contentPlan.previewImages).toHaveLength(page - 1);
        next = { ...next, ...appended };
      }
      expect(yaohuoFetcher).toHaveBeenCalledTimes(total - 1);
      expect(next.contentHtml.match(/第\d+段|下载附件/g)).toEqual([
        ...Array.from({ length: total }, (_, i) => `第${i + 1}段`),
        '下载附件'
      ]);
      expectExcludes(next.contentHtml, '加载更多', 'onclick', 'bad()', '更多回帖');
      expect(next.yaohuoContinuation).toBeUndefined();
    }
  );

  it.each([
    ['foreign path', '/bbs/book_view.aspx', 'https://other.invalid/bbs/book_view.aspx'],
    ['different topic', 'id=1622471', 'id=42'],
    ['different board', 'classid=201', 'classid=7'],
    ['duplicate id', '&amp;lpage=1', '&amp;id=1622471&amp;lpage=1'],
    ['wrong site', 'siteid=1000', 'siteid=7'],
    ['wrong page field', "'vpage'", "'page'"],
    ['script suffix', "'vpage')", "'vpage');other()"],
    ['another operation', '&amp;lpage=1', '&amp;action=go&amp;lpage=1'],
    ['other script', 'KL_show_next(', 'other(']
  ])('does not make a continuation from an unrecognized control (%s)', (_, before, after) => {
    const html = yaohuoOpeningPageHtml(1, '<p>正文</p>').replace(before, after);
    const detail = parseTopicPage('1622471', html);
    expect(detail.yaohuoContinuation).toBeUndefined();
    expect(detail.contentHtml).not.toContain('加载更多');
  });

  it.each([
    ['vpage=2', 'vpage=3'],
    ['vpage=2', 'vpage=2&vpage=2'],
    ['lpage=1', 'lpage=1&action=go'],
    ['classid=201', 'classid=177']
  ])('rejects a changed final Yaohuo article URL (%s replaced by %s)', async (from, to) => {
    const first = parseTopicPage('1622471', yaohuoOpeningPageHtml(1, '第一页'));
    const yaohuoFetcher = async (url: string) =>
      withResponseUrl(new Response(yaohuoOpeningPageHtml(2, '后文')), url.replace(from, to));
    await expect(getYaohuoOpeningPage(first, { yaohuoFetcher })).rejects.toThrow('正文地址');
  });

  it.each(['redirect', 'same page', 'other topic', 'unmarked', 'empty', 'placeholder'])(
    'rejects a Yaohuo opening continuation with %s',
    async (reason) => {
      const first = parseTopicPage('1622471', yaohuoOpeningPageHtml(1, '<p>第一页</p>'));
      const html = yaohuoOpeningPageHtml(
        reason === 'same page' ? 1 : 2,
        reason === 'empty' ? '' : reason === 'placeholder' ? '<img src="/images/transparent.gif">' : '后文',
        reason === 'other topic' ? '42' : undefined
      );
      const yaohuoFetcher = async (url: string) =>
        withResponseUrl(
          new Response(reason === 'unmarked' ? html.replace('<!--listE-->', '') : html),
          reason === 'redirect' ? first.url : url
        );
      await expect(getYaohuoOpeningPage(first, { yaohuoFetcher })).rejects.toThrow();
    }
  );

  it('ignores a Yaohuo user named 下一页 when deriving the real reply cursor', () => {
    const result = parseReplies(
      `
      <div class="list-reply line1" id="floor-288" data-floor="288">
        <span class="retext">reply</span>
        <span class="renick"><a href="/bbs/userinfo.aspx?touserid=39170">下一页</a></span>
      </div>
      <a href="/bbs/book_re.aspx?classid=177&amp;id=1560939&amp;page=11">下一页</a>
    `,
      { page: 10, limit: 30 }
    );

    expect(result.nextPage).toBe(11);
    expect(result.hasMore).toBe(true);
  });

  it('ignores a user named 下一页 in profile topic and reply cursors', () => {
    const misleadingUser = '<a href="/bbs/userinfo.aspx?touserid=39170">下一页</a>';

    expect(
      yaohuoUserTopicPagination(
        parseHtml(
          `${misleadingUser}<a href="/bbs/book_list_search.aspx?action=search&type=pub&key=7&page=11">下一页</a>`
        ),
        'https://www.yaohuo.me/bbs/book_list_search.aspx?action=search&type=pub&key=7&page=10',
        '7'
      )
    ).toEqual({
      page: 11,
      cursor: 'https://www.yaohuo.me/bbs/book_list_search.aspx?action=search&type=pub&key=7&page=11'
    });
    expect(
      yaohuoUserReplyNextPageUrlFromRoot(
        parseHtml(`${misleadingUser}<a href="/bbs/book_re_my.aspx?touserid=7&page=11">下一页</a>`),
        'https://www.yaohuo.me/bbs/book_re_my.aspx?touserid=7&page=10',
        '7',
        1
      )
    ).toBe('https://www.yaohuo.me/bbs/book_re_my.aspx?touserid=7&page=11');
  });

  it('resolves a target floor through one server-routed reply-page request', async () => {
    const response = replyPageResponse(
      `
      <form><input name="page" value="16" /></form>
      <div class="list-reply line1" id="floor-90" data-floor="90">
        <span class="retext">target reply</span>
        <span class="renick"><a href="/bbs/userinfo.aspx?touserid=1">alice</a></span>
      </div>
      <a href="/bbs/book_re.aspx?classid=177&amp;id=1560939&amp;page=17">下一页</a>
    `,
      'classid=177&id=1560939&tofloor=90'
    );
    const yaohuoFetcher = vi.fn(async () => response);

    const result = await readTargetReply('1560939', 90, yaohuoFetcher);

    expect(yaohuoFetcher).toHaveBeenCalledTimes(1);
    expect(yaohuoFetcher).toHaveBeenCalledWith(
      'https://www.yaohuo.me/bbs/book_re.aspx?id=1560939&classid=177&tofloor=90',
      expect.any(Object)
    );
    expect(result).toMatchObject({
      currentPage: 16,
      currentOffset: null,
      previousPage: 17,
      previousOffset: null,
      nextPage: 15
    });
    expect(result.items).toEqual([expect.objectContaining({ floor: 90, author: 'alice' })]);
  });

  it('rejects a target window when 妖火 does not confirm its resolved page', async () => {
    const response = replyPageResponse(
      '<div class="list-reply line1" id="floor-90" data-floor="90"><span class="retext">target reply</span><span class="renick"><a href="/bbs/userinfo.aspx?touserid=1">alice</a></span></div>',
      'classid=177&id=1560939&tofloor=90'
    );

    const fetcher = vi.fn(async () => response);
    await expect(readTargetReply('1560939', 90, fetcher)).rejects.toThrow('妖火未确认目标楼层所在页');
  });

  const legacyReplyRows = (floors: number[]) =>
    floors
      .map(
        (floor) =>
          `<div class="list-reply line1" data-floor="${floor}"><span class="retext">reply ${floor}</span><span class="renick">user-${floor}</span></div>`
      )
      .join('');

  it('renders a server-routed 妖火 edge window when the hinted first floor was deleted', async () => {
    const response = replyPageResponse(
      `<input name="replyPage" value="1" /><input name="loadedThroughPage" value="1" />${legacyReplyRows([2, 3, 4, 5, 6, 7, 8])}`,
      'id=1570569&classid=177&tofloor=1'
    );

    const result = await readFirstReplyWindow(response, 'oldest', 8);

    expect(result.items.map((reply) => reply.floor)).toEqual([2, 3, 4, 5, 6, 7, 8]);
    expect(result).toMatchObject({
      currentPage: 1,
      previousPage: null,
      nextPage: null,
      hasMore: false,
      completeness: 'partial'
    });
  });

  it('preserves empty rows selected by the 妖火 reply collection', async () => {
    const response = replyPageResponse(
      '<input name="replyPage" value="1" /><div class="list-reply line1" data-floor="1"><span class="retext">first</span><span class="renick">alice</span></div><div class="line2"></div><div class="list-reply line1" data-floor="3"><span class="retext"></span></div>',
      'id=1570569&classid=177&tofloor=1'
    );

    const result = await readFirstReplyWindow(response, 'oldest', 3);

    expect(result.items.map(({ floor, contentHtml }) => ({ floor, contentHtml }))).toEqual([
      { floor: 1, contentHtml: 'first' },
      { floor: undefined, contentHtml: '' },
      { floor: 3, contentHtml: '' }
    ]);
    expect(result).toMatchObject({ completeness: 'partial' });
  });

  it('rejects a 妖火 exact target that only matches a synthesized floor', async () => {
    const response = replyPageResponse(
      '<input name="replyPage" value="1" /><div class="list-reply line1"><span class="retext">reply without a floor marker</span></div>',
      'id=1570569&classid=177&tofloor=1'
    );

    const fetcher = vi.fn(async () => response);
    await expect(readTargetReply('1570569', 1, fetcher)).rejects.toThrow('目标楼层未找到');
  });

  it.each([
    ['-2', ''],
    ['2x', ''],
    ['2.0', ''],
    ['2', '<input name="replyPage" value="3">']
  ])('rejects malformed or conflicting reply page fields (%s)', async (value, extra) => {
    await expect(
      getYaohuoRepliesDirect({
        id: '1570569',
        categoryId: '177',
        order: 'newest',
        position: { kind: 'cursor', page: 2, offset: null },
        yaohuoFetcher: async () => new Response(`<input name="page" value="${value}">${extra}${legacyReplyRows([2])}`)
      })
    ).rejects.toThrow('未确认请求的回复页');
  });

  it('rejects an empty second page as the newest zero-reply edge', async () => {
    await expect(readFirstReplyWindow(new Response('<input name="replyPage" value="2">'), 'newest', 0)).rejects.toThrow(
      '未确认最新回复窗口'
    );
  });

  it.each([
    ['id=9999999&classid=177&page=1', '主题身份不一致'],
    ['ID=9999999&classid=177&page=1', '主题身份不一致'],
    ['id=1570569&ID=9999999&classid=177&page=1', '主题身份不一致'],
    ['id=1570569&classid=177&CLASSID=200&page=1', '未确认请求的回复版块'],
    ['id=1570569&classid=177&PAGE=2', '未确认请求的回复页'],
    ['id=1570569&classid=177&page=1&PAGE=2', '未确认请求的回复页'],
    ['id=1570569&classid=177&page=1x', '未确认请求的回复页']
  ])('rejects conflicting 妖火 reply parameters before projecting the window: %s', async (query, message) => {
    const response = replyPageResponse(`<input name="replyPage" value="1" />${legacyReplyRows([1])}`, query);
    await expect(readFirstReplyWindow(response, 'newest', 1)).rejects.toThrow(message);
  });

  it.each([
    ['?PAGE=2', 2],
    ['?PAGE=2&page=3', null],
    ['?id=1570569&ID=9999999&page=2', null],
    ['?classid=177&CLASSID=200&page=2', null]
  ] as const)('accepts an uppercase Yaohuo response and checks the next reply link %s', async (href, nextPage) => {
    const response = replyPageResponse(
      `${legacyReplyRows([2])}<a href="${href}">下一页</a>`,
      'ID=1570569&CLASSID=177&PAGE=1'
    );
    await expect(readFirstReplyWindow(response, 'newest', 2)).resolves.toMatchObject({
      currentPage: 1,
      completeness: 'complete',
      replyWatermark: 2,
      nextPage
    });
  });

  it('renders the confirmed newest 妖火 page when the reply hint becomes stale', async () => {
    const response = replyPageResponse(
      `<input name="replyPage" value="1" />${legacyReplyRows([2, 3, 4, 5, 6, 7, 8])}`,
      'id=1570569&classid=177&tofloor=7'
    );

    const result = await readFirstReplyWindow(response, 'newest', 7);

    expect(result.items.map((reply) => reply.floor)).toEqual([8, 7, 6, 5, 4, 3, 2]);
    expect(result).toMatchObject({
      currentPage: 1,
      previousPage: null,
      nextPage: null,
      hasMore: false,
      completeness: 'complete',
      totalCount: 8
    });
  });

  it('fails closed on an empty 妖火 ordinary window without requesting a count refresh', async () => {
    const response = replyPageResponse('<input name="replyPage" value="1" />', 'id=1570569&classid=177&tofloor=1');

    const error = await readFirstReplyWindow(response, 'oldest', 8).then(
      () => null,
      (reason: unknown) => reason
    );

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('边缘回复窗口为空');
    expect((error as { reason?: unknown }).reason).toBeUndefined();
  });

  it('follows 妖火 real floors across its newest-first server pages', async () => {
    const detail = parseYaohuoTopicHtml(
      '<div class="content">[标题] topic</div>更多回帖(30)<a href="/bbs/book_re.aspx?id=1560940&amp;classid=177&amp;page=1&amp;tofloor=555">555楼</a><a href="/bbs/book_re.aspx?id=1560940&amp;classid=177&amp;reply=558">回复</a>',
      { id: '1560940' }
    );
    const yaohuoFetcher = vi.fn(async (input: string) => {
      const url = new URL(input);
      const targetFloor = Number(url.searchParams.get('tofloor'));
      const page = targetFloor === 558 ? 1 : targetFloor === 1 ? 19 : Number(url.searchParams.get('page'));
      const firstFloor = page === 1 ? 529 : page === 2 ? 499 : page === 18 ? 18 : 1;
      const count = page === 19 ? 17 : 30;
      const rows = legacyReplyRows(Array.from({ length: count }, (_, index) => firstFloor + index));
      return replyPageResponse(
        `<input name="page" value="${page}" />${rows}<a href="/bbs/book_re.aspx?id=1560940&classid=177&page=${page + 1}">下一页</a>`,
        input
      );
    });

    const load = (order: ReplyOrder, position: ReplyWindowPosition, replyCount = detail.replyCount) =>
      getYaohuoRepliesDirect({
        id: '1560940',
        categoryId: '177',
        order,
        position,
        replyCount,
        limit: 30,
        yaohuoFetcher
      });
    const newest = await load('newest', { kind: 'start' });
    const older = await load('newest', { kind: 'cursor', page: newest.nextPage!, offset: null }, 1);
    const oldest = await load('oldest', { kind: 'start' });
    const newer = await load('oldest', { kind: 'cursor', page: oldest.nextPage!, offset: null }, 9_999);
    const newestAgain = await load(
      'newest',
      { kind: 'cursor', page: older.previousPage!, offset: older.previousOffset ?? null },
      1
    );
    const oldestAgain = await load(
      'oldest',
      { kind: 'cursor', page: newer.previousPage!, offset: newer.previousOffset ?? null },
      9_999
    );

    expect(
      yaohuoFetcher.mock.calls.map(([input]) => {
        const { searchParams } = new URL(input);
        return searchParams.get('tofloor') || searchParams.get('page');
      })
    ).toEqual(['1', '2', '1', '18', '1', '19']);
    expect(newest.items.map((reply) => reply.floor)).toEqual(Array.from({ length: 30 }, (_, index) => 558 - index));
    expect(newest).toMatchObject({ currentPage: 1, previousPage: null, nextPage: 2 });
    expect(older.items.map((reply) => reply.floor)).toEqual(Array.from({ length: 30 }, (_, index) => 528 - index));
    expect(older.totalCount).toBeUndefined();
    expect(newestAgain.items.map((reply) => reply.floor)).toEqual(newest.items.map((reply) => reply.floor));
    expect(oldest.items.map((reply) => reply.floor)).toEqual(Array.from({ length: 17 }, (_, index) => index + 1));
    expect(oldest).toMatchObject({ currentPage: 19, previousPage: null, nextPage: 18 });
    expect(oldest.totalCount).toBeUndefined();
    expect(newer.items.map((reply) => reply.floor)).toEqual(Array.from({ length: 30 }, (_, index) => index + 18));
    expect(newer).toMatchObject({ currentPage: 18, previousPage: 19, nextPage: 17 });
    expect(oldestAgain.items.map((reply) => reply.floor)).toEqual(oldest.items.map((reply) => reply.floor));
  });

  it.each([
    { label: 'oldest start', order: 'oldest', position: { kind: 'start' }, page: 19, nextPage: 18 },
    { label: 'newest start', order: 'newest', position: { kind: 'start' }, page: 1, nextPage: 2 },
    {
      label: 'newest terminal cursor',
      order: 'newest',
      position: { kind: 'cursor', page: 19, offset: null },
      page: 19,
      nextPage: null
    },
    {
      label: 'oldest terminal cursor',
      order: 'oldest',
      position: { kind: 'cursor', page: 1, offset: null },
      page: 1,
      nextPage: null
    },
    {
      label: 'explicit target',
      order: 'oldest',
      position: { kind: 'target', target: { floor: 11 } },
      page: 19,
      nextPage: 18
    }
  ] as const)(
    'reads every sparse source row in a confirmed 妖火 $label',
    async ({ order, position, page, nextPage }) => {
      // Source page/floor metadata only; all reply content is synthetic.
      const floors =
        page === 19 ? [13, 12, 11, 9, 8, 7, 6, 5, 4, 3, 2, 1] : [...Array.from({ length: 29 }, (_, i) => 558 - i), 527];
      const rows = floors
        .map(
          (floor) => `<div class="list-reply" data-floor="${floor}"><span class="retext">reply ${floor}</span></div>`
        )
        .join('');
      const response = replyPageResponse(
        `<input name="page" value="${page}" />${rows}${page === 1 ? '<a href="?id=1560939&classid=177&page=2">下一页</a>' : ''}`,
        `id=1560939&classid=177&page=${page}`
      );
      const yaohuoFetcher = vi.fn(async () => response);
      const result = await getYaohuoRepliesDirect({
        id: '1560939',
        categoryId: '177',
        order,
        position,
        replyCount: 558,
        yaohuoFetcher
      });

      expect(yaohuoFetcher).toHaveBeenCalledTimes(1);
      expect(result.items.map((reply) => reply.floor)).toEqual(
        [...floors].sort((a, b) => (order === 'oldest' ? a - b : b - a))
      );
      expect(sourceDiagnosticSummary(result)).toMatchObject({
        candidateCount: floors.length,
        validCount: floors.length,
        droppedCount: 0,
        missingFloorCount: 0
      });
      expect(result).toMatchObject({
        completeness: 'complete',
        currentPage: page,
        nextPage,
        hasMore: nextPage !== null
      });
      expect(result.totalCount).toBe(page === 1 ? 558 : undefined);
      expect(result.replyWatermark).toBe(page === 1 ? 558 : undefined);
    }
  );

  it('rejects a mismatched 妖火 cursor page even when its sparse rows are readable', async () => {
    const response = replyPageResponse(
      '<input name="page" value="19" /><div class="list-reply" data-floor="1"><span class="retext">one</span></div>' +
        '<div class="list-reply" data-floor="3"><span class="retext">three</span></div>',
      'id=1560939&classid=177&page=19'
    );
    await expect(
      getYaohuoRepliesDirect({
        id: '1560939',
        categoryId: '177',
        order: 'newest',
        position: { kind: 'cursor', page: 18, offset: null },
        yaohuoFetcher: async () => response
      })
    ).rejects.toThrow('妖火未确认请求的回复页');
  });

  it.each(['inferred floor', 'truncated rows'] as const)(
    'keeps the 妖火 window partial and total unknown for %s',
    async (degradation) => {
      const result = await getYaohuoRepliesDirect({
        id: '1560941',
        categoryId: '177',
        order: 'newest',
        position: { kind: 'start' },
        replyCount: 8,
        limit: degradation === 'truncated rows' ? 1 : 30,
        yaohuoFetcher: async () =>
          new Response(
            '<input name="page" value="1" />' +
              '<div class="list-reply" data-floor="8"><span class="retext">eight</span></div>' +
              `<div class="list-reply" ${degradation === 'inferred floor' ? '' : 'data-floor="7"'}><span class="retext">seven</span></div>`
          )
      });
      expect(result.totalCount).toBeUndefined();
      expect(result.replyWatermark).toBeUndefined();
      expect(result.completeness).toBe('partial');
    }
  );

  it('rejects a wrong 妖火 tail page but renders a confirmed changing edge', async () => {
    const wrongPageFetcher = vi.fn(async (input: string) =>
      replyPageResponse(`<input name="page" value="2" />${legacyReplyRows([558])}`, input.replace('page=1', 'page=2'))
    );
    const advancingFetcher = vi.fn(async (input: string) =>
      replyPageResponse(`<input name="page" value="1" />${legacyReplyRows([558, 559])}`, input)
    );
    const staleCountFetcher = vi.fn(async (input: string) =>
      replyPageResponse(`<input name="page" value="1" />${legacyReplyRows([557])}`, input)
    );
    const emptyFetcher = vi.fn(async (input: string) => replyPageResponse('<input name="page" value="1" />', input));
    const options = {
      id: '1560941',
      categoryId: '177',
      order: 'newest' as const,
      position: { kind: 'start' as const },
      replyCount: 558,
      limit: 30
    };

    await expect(getYaohuoRepliesDirect({ ...options, yaohuoFetcher: wrongPageFetcher })).rejects.toThrow(
      '未确认最新回复窗口'
    );
    await expect(getYaohuoRepliesDirect({ ...options, yaohuoFetcher: advancingFetcher })).resolves.toMatchObject({
      currentPage: 1,
      totalCount: 559,
      items: [expect.objectContaining({ floor: 559 }), expect.objectContaining({ floor: 558 })]
    });
    await expect(getYaohuoRepliesDirect({ ...options, yaohuoFetcher: staleCountFetcher })).resolves.toMatchObject({
      currentPage: 1,
      totalCount: 557,
      items: [expect.objectContaining({ floor: 557 })]
    });
    const emptyError = await getYaohuoRepliesDirect({ ...options, yaohuoFetcher: emptyFetcher }).then(
      () => null,
      (error: unknown) => error
    );
    expect(emptyError).toBeInstanceOf(Error);
    expect((emptyError as Error).message).toContain('普通回复窗口为空');
    expect((emptyError as { reason?: unknown }).reason).toBeUndefined();
    for (const spy of [wrongPageFetcher, advancingFetcher, staleCountFetcher, emptyFetcher]) {
      expect(spy.mock.calls[0]?.[0]).toContain('page=1');
    }
  });

  it.each([
    { page: 1, order: 'oldest' as const, floors: Array.from({ length: 19 }, (_, index) => index + 1) },
    { page: 19, order: 'oldest' as const, floors: [1, 2, 3, 4, 5, 6, 7] },
    { page: 1, order: 'newest' as const, floors: [527, ...Array.from({ length: 29 }, (_, index) => index + 530)] }
  ])('reads modern Yaohuo reply windows in $order order on page $page', async ({ page, order, floors }) => {
    const html = `<title>查看回复</title><a href="/bbs-1560939.html">返回主题</a>
      <input name="replyPage" value="${page}"><div class="recontent"><div class="forum-container">
      ${[...floors]
        .reverse()
        .map(
          (floor) => `<div class="forum-post bgColor" data-floor="${floor}" id="floor-${floor}">
        <div class="post-header"><span class="user-name"><span class="user-nick"><a href="/bbs/userinfo.aspx?touserid=101">alice</a></span></span><span class="post-date">11-15 03:40</span><div class="floor-info"><span class="floor-number">${floor}</span></div></div>
        <div class="post-content"><span class="retext">reply ${floor}<img src="https://example.test/image.png"></span></div>
        <div class="admin-actions"><a class="replyicon" href="/bbs/book_re.aspx?id=1560939&amp;reply=${floor}&amp;touserid=101">回</a></div>
      </div>`
        )
        .join('')}</div></div>`;
    const response = replyPageResponse(html, `id=1560939&page=${page}`);
    const result = await getYaohuoRepliesDirect({
      id: '1560939',
      categoryId: '177',
      order,
      position: { kind: 'start' },
      replyCount: Math.max(...floors),
      yaohuoFetcher: async () => response
    });
    expect(result.items.map((reply) => reply.floor)).toEqual(order === 'newest' ? [...floors].reverse() : floors);
    expect(result.completeness).toBe('complete');
    expect(result.items[0]).toMatchObject({ author: 'alice', authorId: '101' });
    expect(result.items[0].contentHtml).toContain('https://example.test/image.png');
    expect(result.items[0].createdAt).toMatch(/T19:40:00.000Z$/);
  });

  it.each(['id=999&tofloor=12', 'id=123&tofloor=12x', 'id=123&tofloor=12&TOFLOOR=9'])(
    'preserves an unverified reply reference as authored content for %s',
    (query) => {
      const result = parseReplies(
        `<div class="recontent"><div class="forum-container">
          <div class="forum-post" data-floor="12"><div class="post-header"><span class="user-nick"><a href="/bbs/userinfo.aspx?touserid=101">Alice</a></span></div></div>
          <div class="forum-post" data-floor="13"><div class="post-content"><span class="replay-other">回复<a href="/bbs/book_re.aspx?${query}">12楼</a></span><span class="recolon">:</span><span class="retext">正文</span></div></div>
        </div></div>`,
        { url: YAOHUO_REPLIES_URL + '?id=123' }
      );
      expect(result.items[1].replyTarget).toBeUndefined();
      expectIncludes(result.items[1].contentHtml, '12楼', '正文');
    }
  );

  it('shows a modern Yaohuo reply target once and keeps floor references written by the author', () => {
    const { items } = parseReplies(
      `<div class="recontent"><div class="forum-container">
        <div class="forum-post" data-floor="13">
          <div class="post-content"><span class="replay-other">回复<a href="/bbs/book_re.aspx?id=1620046&amp;tofloor=12">12楼</a></span><span class="recolon">:</span><span class="retext">回复12楼:这是原文<img src="face/淡定.gif"></span></div>
        </div>
        <div class="forum-post" data-floor="12">
          <div class="post-header"><span class="user-nick"><a href="/bbs/userinfo.aspx?touserid=101">Alice</a></span></div>
          <div class="post-content"><span class="replay-other">回复<a href="/bbs/book_re.aspx?id=1620046&amp;tofloor=9">9楼</a></span><span class="recolon">:</span><span class="retext">只显示正文</span></div>
        </div>
      </div></div>`,
      { url: 'https://www.yaohuo.me/bbs/book_re.aspx?id=1620046&classid=177&tofloor=12' }
    );
    expect(items).toMatchObject([
      { floor: 12, replyTarget: { floor: 9 } },
      { floor: 13, replyTarget: { floor: 12, author: { name: 'Alice', id: '101' } } }
    ]);
    const bodies = items.map((reply) => {
      const { rows } = requirePreparedForumContent(reply.preparedContent, reply.contentHtml, {
        role: 'reply',
        source: 'yaohuo'
      });
      return rows.map(forumContentRowPlainText).join('');
    });
    expect(bodies).toEqual(['只显示正文', '回复12楼:这是原文表情']);
  });

  it('keeps modern reply targets and header identity separate from authored reply content', () => {
    const result = parseReplies(
      `<div class="forum-post" data-floor="99">outside reply collection</div>
      <div class="recontent"><div class="forum-container"><div class="forum-post" data-floor="12">
        <div class="post-header"><span class="user-nick"><a href="/bbs/userinfo.aspx?touserid=101">alice</a></span><span class="post-date">11-15 03:40</span></div>
        <div class="post-content"><span class="replay-other"><a href="/bbs/book_re.aspx?id=1560939&amp;tofloor=11">11楼</a></span><span class="retext">11-14 01:02 <a href="/bbs/userinfo.aspx?touserid=999">mention</a><div class="recontent"><div class="forum-container"><div class="forum-post" data-floor="98">quoted row</div></div></div><div class="line1" data-floor="97">quoted legacy row</div></span></div>
      </div></div></div>`,
      { url: 'https://www.yaohuo.me/bbs/book_re.aspx?id=1560939&page=1' }
    );
    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({ floor: 12, author: 'alice', authorId: '101', replyTarget: { floor: 11 } });
    expect(result.items[0].createdAt).toMatch(/T19:40:00.000Z$/);
    expect(result.items[0].contentHtml).toContain('mention');
    expect(sourceDiagnosticSummary(result)).toMatchObject({ candidateCount: 1, validCount: 1, droppedCount: 0 });
  });

  it.each(['<blockquote>[8楼] 正文</blockquote>', '<span class="retext">[8楼] 正文</span>'])(
    'keeps a wrapped reply body out of the legacy floor marker (%s)',
    (body) => {
      const result = parseReplies(`<div class="line1"><span>${body}</span></div>`);
      expect(result.confirmedFloors).toEqual([]);
      expect(result.items[0].contentHtml).toContain('[8楼] 正文');
    }
  );

  it('keeps a real legacy floor marker before a nested quote', () => {
    const result = parseReplies(`<div class="reline list-reply">
      [<span class="floornumber">3</span><span>楼</span>]
      <span class="retext"><blockquote>[8楼] 正文</blockquote></span></div>`);
    expect(result.confirmedFloors).toEqual([3]);
    expect(result.items[0].contentHtml).toContain('[8楼] 正文');
  });

  it('does not import a quoted floor, author or reward into a reply header', () => {
    const result = parseReplies(`<div class="line1">
      <span class="retext"><blockquote><span class="floornumber0" title="原8楼">顶楼</span>
      <span class="renick">引用作者</span><span class="remoney">得金300</span></blockquote>正文</span>
      <span class="renick">本人</span></div>`);
    expect(result.confirmedFloors).toEqual([]);
    expect(result.items[0].author).toBe('本人');
    expect(result.items[0].contentHtml.match(/得金300/g)).toHaveLength(1);
    expect(result.items[0].contentHtml).toContain('正文');
  });

  it('prefers the marked legacy nickname over a later profile link', () => {
    const result = parseReplies(`<div class="line1"><span class="retext">正文</span>
      <span class="renick"><a href="/bbs/userinfo.aspx?touserid=7">本人</a></span>
      <a href="/bbs/userinfo.aspx?touserid=8">其他用户</a></div>`);
    expect(result.items[0]).toMatchObject({ author: '本人', authorId: '7' });
  });

  it('keeps legacy reply metadata when its body quotes a modern reply header', () => {
    const result = parseReplies(`<div class="list-reply" data-floor="12">
      <span class="retext"><blockquote><div class="post-header"><span class="user-nick"><a href="/bbs/userinfo.aspx?touserid=999">quoted-user</a></span><span class="post-date">11-14 01:02</span></div><span class="replay-other"><a href="/bbs/book_re.aspx?id=1560939&amp;tofloor=98">quoted target</a></span></blockquote>reply</span>
      <span class="renick"><a href="/bbs/userinfo.aspx?touserid=101">actual-author</a></span><span class="retime">11-15 03:40</span>
    </div>`);
    expect(result.items[0]).toMatchObject({ floor: 12, author: 'actual-author', authorId: '101' });
    expect(result.items[0].createdAt).toMatch(/T19:40:00.000Z$/);
    expect(result.items[0].replyTarget).toBeUndefined();
  });

  it('parses yaohuo activity replies from list-reply rows with real floors and rewards', () => {
    const result = parseReplies(
      `
      <div class="recontent">
        <div class="list-reply line1" id="floor-1732" data-floor="1732">
          <span class="dinglouwenzi">[<span class="floornumber0" title="原1732楼">顶楼</span>]</span>
          <span class="remoney">[<b>得金<span class="rewardnumber">666</span></b>]</span>
          [<a class="replyicon" href="/bbs/book_re.aspx?siteid=1000&amp;classid=204&amp;page=1&amp;reply=1732&amp;id=1478784&amp;touserid=30878">回</a>]
          [<a href="/bbs/book_re_del.aspx?action=godel&amp;reid=32656658&amp;id=1478784&amp;siteid=1000&amp;classid=204">删</a>]
          <span class="retext"><img src="face/淡定.gif" class="ubbimg" />红包可能不一样</span><br>
          <span class="renick"><a href="/bbs/userinfo.aspx?touserid=30878">妖友998</a></span>
          <span class="retime">11-06 08:14</span>
        </div>
      </div>
    `,
      { page: 1, limit: 30 }
    );

    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({
      floor: 1732,
      author: '妖友998',
      authorId: '30878',
      canDelete: true
    });
    expect(result.items[0]).not.toHaveProperty('canEdit');
    expect(result.items[0].contentHtml).toContain('得金');
    expect(result.items[0].contentHtml).toContain('666');
    expect(result.items[0].contentHtml).toContain('红包可能不一样');
    expect(result.items[0].contentHtml).toContain('https://www.yaohuo.me/bbs/face/');
    expect(result.items[0].contentHtml).toContain('.gif');
    expect(result.items[0].contentHtml).not.toContain('顶楼');
    expect(result.items[0].contentHtml).not.toContain('replyicon');
  });

  it('preserves the authored text-image order from a Yaohuo retext reply', () => {
    const text = '妈的，埃塞这边黑小子被中国人带坏了，天天加班，上帝也不见了，就是干，';
    const src = 'https://pic2.ziyuan.wang/user/v2jun/2024/12/FpZEifxiFGs1BWtHjFsk5tJJNKSE_8b6f63437539d.gif';
    const result = parseReplies(
      `<div class="recontent"><div class="list-reply line1" data-floor="13"><span class="retext">${text}<img src="${src}" class="ubbimg" referrerpolicy="no-referrer"></span><span class="renick">妖友</span></div></div>`,
      { page: 2, limit: 10, url: 'https://www.yaohuo.me/bbs-1577052.html' }
    );

    expect(result.items[0].contentHtml).toContain(
      `${text}<img src="${src}" class="ubbimg" referrerpolicy="no-referrer">`
    );
    const plan = result.items[0].preparedContent?.contentPlan as { rows?: { html?: string }[] } | undefined;
    const row = plan?.rows?.find((candidate) => candidate.html);
    expect(row?.html || '').toContain(
      `${text}<forum-inline-image src="${src}" class="ubbimg" referrerpolicy="no-referrer">${src}</forum-inline-image>`
    );
  });

  it('marks only sanitized Yaohuo face assets for bounded inline sizing in posts and replies', () => {
    const forged = `${FORUM_BOUNDED_INLINE_IMAGE_ATTRIBUTE}="true"`;
    const opening = parseYaohuoTopicHtml(
      `<div class="content">[标题] 图片</div><div class="subtitle">alice</div><div class="bbscontent"><!--listS--><p><img src="/face/淡定.gif"><img src="https://cdn.example.com/photo.gif" ${forged}></p><!--listE--></div>`,
      { id: '1' }
    );
    const reply = parseReplies(
      `<div class="list-reply" data-floor="1"><span class="retext"><img src="face/狂踩.gif"><img src="https://cdn.example.com/reply.gif" ${forged}></span><span class="renick">alice</span></div>`
    ).items[0];

    for (const html of [opening.contentHtml, reply.contentHtml]) {
      const images = parseHtml(html).querySelectorAll('img');
      const face = images.find((image) => /\/(?:bbs\/)?face\//i.test(image.getAttribute('src') || ''));
      const external = images.find((image) => /cdn\.example\.com/i.test(image.getAttribute('src') || ''));
      expect(face?.getAttribute(FORUM_BOUNDED_INLINE_IMAGE_ATTRIBUTE)).toBe('true');
      expect(external).toBeTruthy();
      expect(external?.getAttribute(FORUM_BOUNDED_INLINE_IMAGE_ATTRIBUTE)).toBeUndefined();
    }
    for (const prepared of [opening.preparedContent, reply.preparedContent]) {
      const plan = prepared?.contentPlan as { rows?: { html?: string }[] } | undefined;
      const compiled = parseHtml(plan?.rows?.map((row) => row.html || '').join('') || '');
      expect(compiled.querySelector('forum-inline-image')?.getAttribute(FORUM_BOUNDED_INLINE_IMAGE_ATTRIBUTE)).toBe(
        'true'
      );
    }
  });

  it.each([
    ['unlabelled face', '/face/%E6%B1%97.gif', '', '表情'],
    ['relative face', 'face/淡定.gif', '', '表情'],
    ['named face', '/face/%E6%B1%97.gif', 'alt="ok" title="汗"', 'ok'],
    ['titled face', '/bbs/face/汗.gif', 'title="汗"', '汗'],
    ['emoji', '/emoji/test.gif', '', '表情']
  ])('uses the same text for a Yaohuo %s in a reply and its disclosure heading', (_, src, attributes, label) => {
    const content = `A<img src="${src}" class="ubbimg" ${attributes}>B`;
    const [reply] = parseReplies(
      `<div class="list-reply" data-floor="1"><span class="retext"><p>${content}</p><details><summary>${content}</summary>正文</details></span><span class="renick">alice</span></div>`
    ).items;
    const { rows } = requirePreparedForumContent(reply.preparedContent, reply.contentHtml, {
      role: 'reply',
      source: 'yaohuo'
    });
    expect(rows[1]).toMatchObject({ type: 'disclosureHeader', titleLabel: `A${label}B` });
    expect(rows.slice(0, 2).map(forumContentRowPlainText)).toEqual([`A${label}B`, `A${label}B`]);
  });

  it('keeps Yaohuo faces and a linked GIF in the reply text flow without exempting external photos', () => {
    const face = '<img src="face/狂踩.gif" class="ubbimg">';
    const external =
      '<img src="https://cdn.example.com/reply.gif" class="ubbimg" data-forum-bounded-inline-image="true">';
    const compile = (images: string) => {
      const [reply] = parseReplies(
        `<div class="list-reply" data-floor="2"><span class="retext">前${images}后</span><span class="renick">alice</span></div>`
      ).items;
      return requirePreparedForumContent(reply.preparedContent, reply.contentHtml, { role: 'reply', source: 'yaohuo' });
    };

    const mixed = compile(face.repeat(5) + external);
    expect(mixed.rows.map((row) => row.networkMediaCount)).toEqual([6]);
    expect(mixed.previewImages.map((image) => image.source)).toEqual(['https://cdn.example.com/reply.gif']);
    expect(forumContentRowPlainText(mixed.rows[0]!)).toBe('前' + '表情'.repeat(5) + '后');
    const photos = compile(external.repeat(5)).rows.map((row) => row.networkMediaCount);
    expect(Math.max(...photos)).toBeLessThanOrEqual(4);
    expect(photos.reduce((total, count) => total + count, 0)).toBe(5);
  });

  it.each([' <a href="/userinfo.aspx?touserid=1">bob</a> 05-20 10:01', ' 05-20 10:01', ''])(
    'keeps dates inside a legacy reply before metadata %s',
    (suffix) => {
      const reply = parseReplies('<div class="line1">约在 05-20 10:00 碰面' + suffix + '</div>').items[0];
      expect(reply.contentHtml.trim()).toBe('约在 05-20 10:00 碰面');
    }
  );

  it('distinguishes Yaohuo Cloudflare blocks from ordinary Turnstile login pages', async () => {
    const url = 'https://www.yaohuo.me/waplogin.aspx?siteid=1000';
    const challenge = () =>
      new Response('<title>Just a moment...</title>', { status: 403, headers: { 'content-type': 'text/html' } });
    await expect(getYaohuoFeedDirect({ yaohuoFetcher: async () => challenge() })).rejects.toMatchObject({
      reason: 'cloudflare'
    });
    await expect(readYaohuoJsonResponse(challenge(), url, 'invalid')).rejects.toMatchObject({ reason: 'cloudflare' });
    const page = withResponseUrl(
      new Response(
        '<form name="login" method="post"><input id="logname" name="logname"><input id="password" name="logpass"><div class="cf-turnstile"></div></form>',
        { headers: { 'content-type': 'text/html' } }
      ),
      url
    );
    await expect(getYaohuoFeedDirect({ yaohuoFetcher: async () => page })).rejects.toMatchObject({ reason: 'expired' });
  });

  it('surfaces non-200 yaohuo verification pages as HTTP errors', async () => {
    const yaohuoFetcher = textFetcher('<script>window.CAPTCHA_CONFIG={}</script>', { status: 403 });

    await expect(getYaohuoFeedDirect({ yaohuoFetcher })).rejects.toMatchObject({ message: 'HTTP 403', status: 403 });
  });

  it('paginates live root-relative /book_re.aspx replies across descending, ascending, and last pages with 30-per-page fallback', async () => {
    const makeRows = (floors: number[]) =>
      floors
        .map(
          (floor) =>
            `<div class="forum-post bgColor" data-floor="${floor}"><div class="post-header"><span class="user-nick"><a href="/bbs/userinfo.aspx?touserid=101">alice</a></span><span class="post-date">12-07 18:00</span><div class="floor-info"><span class="floor-number">${floor}</span></div></div><div class="post-content"><span class="retext">reply ${floor}</span></div></div>`
        )
        .join('');
    const page1Floors = Array.from({ length: 30 }, (_, index) => 295 - index);
    const page2Floors = Array.from({ length: 30 }, (_, index) => 265 - index);
    const lastPageFloors = Array.from({ length: 25 }, (_, index) => 25 - index);
    const yaohuoFetcher = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.searchParams.get('tofloor') === '1' || url.searchParams.get('page') === '10') {
        return replyPageResponse(
          `<input name="page" value="10" /><div class="recontent"><div class="forum-container">${makeRows(lastPageFloors)}</div></div>`,
          'id=1615469&classid=177&tofloor=1&page=10'
        );
      }
      const page = url.searchParams.get('page') === '2' ? 2 : 1;
      const floors = page === 2 ? page2Floors : page1Floors;
      return replyPageResponse(
        `<input name="page" value="${page}" /><div class="recontent"><div class="forum-container">${makeRows(floors)}</div></div><a href="/book_re.aspx?action=class&amp;siteid=1000&amp;classid=177&amp;id=1615469&amp;ot=0&amp;page=${page + 1}">下一页</a>`,
        `id=1615469&classid=177&page=${page}`
      );
    });
    const loadPage = (
      order: ReplyOrder,
      position: ReplyWindowPosition,
      id = '1615469',
      fetcher = yaohuoFetcher,
      replyCount = 295
    ) => getYaohuoRepliesDirect({ id, categoryId: '177', order, position, replyCount, yaohuoFetcher: fetcher });

    // Descending (倒序) start on page 1 -> must advance to page 2 via root-relative /book_re.aspx
    const descStart = await loadPage('newest', { kind: 'start' }, 'yaohuo:1615469');
    expect(descStart).toMatchObject({ currentPage: 1, hasMore: true, nextPage: 2, previousPage: null });
    expect(descStart.items[0]?.floor).toBe(295);

    const descPage2 = await loadPage('newest', { kind: 'cursor', page: 2, offset: null });
    expect(descPage2).toMatchObject({ currentPage: 2, hasMore: true, nextPage: 3, previousPage: 1 });

    // Ascending (正序) start via tofloor=1 lands on last page 10 -> nextPage=9 (newer), previousPage=null
    const ascStart = await loadPage('oldest', { kind: 'start' });
    expect(ascStart).toMatchObject({ currentPage: 10, hasMore: true, nextPage: 9, previousPage: null });
    expect(ascStart.items[0]?.floor).toBe(1);

    // Ascending (正序) cursor on middle page 2 -> nextPage=1 (newer), previousPage=3 (older via /book_re.aspx)
    const ascPage2 = await loadPage('oldest', { kind: 'cursor', page: 2, offset: null });
    expect(ascPage2).toMatchObject({ currentPage: 2, hasMore: true, nextPage: 1, previousPage: 3 });

    const descLast = await loadPage('newest', { kind: 'cursor', page: 10, offset: null });
    expect(descLast).toMatchObject({ currentPage: 10, hasMore: false, nextPage: null, previousPage: 9 });

    // Fallback page size is 30 (not 21): 25 total replies fits on page 1; 35 total with unrelated next link falls back to page 2
    const smallTotal = parseReplies(
      '<input name="getTotal" value="25" /><div class="line1" data-floor="25">row</div>',
      { page: 1, limit: 30 }
    );
    expect(smallTotal).toMatchObject({ hasMore: false, nextPage: null });
    const safeFallback = parseReplies(
      '<input name="getTotal" value="35" /><div class="line1" data-floor="35">row</div><a href="/book_re.aspx?id=999&classid=177&page=9">下一页</a>',
      { page: 1, limit: 30, acceptsNextPage: (href) => href.includes('id=1615469') }
    );
    expect(safeFallback).toMatchObject({ hasMore: true, nextPage: 2 });

    // Real live last-page quirk: page 17/17 still renders active "下一页" pointing to page=18;
    // when #1 is deleted (minFloor > 1), checking "第 17/17 页" must stop pagination without wrapping to page 1.
    const lastPageDeletedFloor1 = replyPageResponse(
      `<input name="page" value="17" /><div class="recontent"><div class="forum-container">${makeRows([30, 29, 2])}</div></div>` +
        `<div class="showpage">第 17/17 页，共 510 条</div>` +
        `<a href="book_re.aspx?action=class&amp;siteid=1000&amp;classid=177&amp;id=1615469&amp;ot=0&amp;page=18">下一页</a>`,
      'id=1615469&classid=177&page=17'
    );
    const descLastDeleted1 = await loadPage(
      'newest',
      { kind: 'cursor', page: 17, offset: null },
      '1615469',
      vi.fn(async () => lastPageDeletedFloor1),
      510
    );
    expect(descLastDeleted1).toMatchObject({ currentPage: 17, hasMore: false, nextPage: null, previousPage: 16 });
  });

  it('deduplicates repeated identical data-fav-id controls on live favlist rows while rejecting conflicting ids', async () => {
    const liveRowHtml = `
      <title>收藏夹</title>
      <div class="modern-list-item" data-fav-id="987">
        <a href="/bbs-456.html" class="modern-list-item-title">同名主题</a>
        <button class="modern-list-action-btn fav-move-btn" data-fav-id="987">移动</button>
        <button class="modern-list-action-btn modern-list-action-btn--delete" data-fav-id="987">删除</button>
      </div>
    `;
    expect(parseYaohuoFavoriteRecordId(liveRowHtml, '456')).toBe(987);

    const conflictingHtml = liveRowHtml.replace('data-fav-id="987">删除', 'data-fav-id="988">删除');
    expect(parseYaohuoFavoriteRecordId(conflictingHtml, '456')).toBeUndefined();

    const malformedSecondaryHtml = liveRowHtml.replace('data-fav-id="987">删除', 'data-fav-id="91.8">删除');
    expect(parseYaohuoFavoriteRecordId(malformedSecondaryHtml, '456')).toBeUndefined();

    await expect(
      getYaohuoFavoriteState({
        id: '456',
        title: '同名主题',
        yaohuoFetcher: async () => new Response(liveRowHtml)
      })
    ).resolves.toEqual({ bookmarked: true, bookmarkId: 987 });

    await expect(
      getYaohuoFavoriteState({
        id: '456',
        title: '同名主题',
        yaohuoFetcher: async () => new Response(conflictingHtml)
      })
    ).resolves.toBeNull();
  });

  it('accepts apex https://yaohuo.me URLs and normalizes them to www.yaohuo.me', () => {
    expect(isYaohuoRequestUrl('https://yaohuo.me/bbs/book_view.aspx?id=1')).toBe(true);
    expect(requireYaohuoRequestUrl('https://yaohuo.me/bbs/book_view.aspx?id=1')).toBe(
      'https://www.yaohuo.me/bbs/book_view.aspx?id=1'
    );
    expect(extractYaohuoTopicParts('https://yaohuo.me/bbs-1615469.html')).toMatchObject({
      id: '1615469',
      url: 'https://www.yaohuo.me/bbs-1615469.html'
    });
    expect(extractYaohuoUserIdFromHref('https://yaohuo.me/bbs/userinfo.aspx?touserid=25933')).toBe('25933');
    expect(extractYaohuoUserIdFromHref('/bbs/userinfo.aspx/7')).toBe('7');
    expect(extractYaohuoUserIdFromHref('/bbs/userinfo.aspx/7?userid=8')).toBeUndefined();
    expect(extractYaohuoUserIdFromHref('/bbs/userinfo.aspx?touserid=%207')).toBeUndefined();
    expect(extractYaohuoUserIdFromHref('http://yaohuo.me/bbs/userinfo.aspx?touserid=7')).toBeUndefined();
    expect(yaohuoBoardFromListLink('https://yaohuo.me/bbs/book_list.aspx?classid=177')).toBe('177');
    expect(isYaohuoRequestUrl('https://sub.yaohuo.me/bbs-1.html')).toBe(false);
  });

  it('does not fabricate lastReplyAt from opening createdAt and marks legacy .toupiao polls readonly', () => {
    const detail = legacyPoll(legacyChoices);
    expect(detail.createdAt).toBe('2026-05-20T02:00:00.000Z');
    expect(detail.lastReplyAt).toBeUndefined();
    expect(detail.polls?.[0]).toMatchObject({ id: 'yaohuo-123', readonly: true });
  });

  const activityUser = testForumUser('yaohuo', '7', '火友');
  const topicCursor = 'https://www.yaohuo.me/bbs/book_list.aspx?action=search&type=pub&key=7';
  const replyCursor = 'https://www.yaohuo.me/bbs/book_re_my.aspx?touserid=7';
  const activityPages = [
    { read: getYaohuoUserTopics, cursor: topicCursor, conflict: '&KEY=8' },
    { read: getYaohuoUserReplies, cursor: replyCursor, conflict: '&TOUSERID=8' }
  ];
  it.each(activityPages)('rejects ambiguous user activity cursors for $cursor', async ({ read, cursor, conflict }) => {
    const fetcher = vi.fn(async () => new Response(''));
    await expect(read(activityUser, { cursor: cursor + conflict, fetcher })).rejects.toThrow('与当前用户不匹配');
    await expect(read(activityUser, { cursor: cursor + '&page=1.0', fetcher })).rejects.toThrow('页码');
    expect(fetcher).not.toHaveBeenCalled();
  });
  it.each(activityPages)('rejects a conflicting returned page for $cursor', async ({ read, cursor }) => {
    const fetcher = async () => withResponseUrl(new Response(''), cursor + '&page=1&PAGE=2');
    await expect(read(activityUser, { cursor, fetcher })).rejects.toThrow('页码');
  });

  it.each([
    ['7', true],
    ['8', false]
  ] as const)('identifies a topic paginator loop only for the current user (%s)', async (id, repeated) => {
    const html =
      '<div class="listdata"><a href="/bbs-123.html">主题</a></div>' +
      `<a href="${topicCursor.replace('key=7', 'key=' + id)}&page=1">下一页</a>`;
    const result = await getYaohuoUserTopics(activityUser, {
      cursor: topicCursor,
      fetcher: async () => new Response(html)
    });
    expect(result).toMatchObject({ items: [{ id: '123' }], nextCursor: null });
    expect(sourceDiagnosticSummary(result)).toMatchObject({ hasRepeatedCursor: repeated, hasDegradation: repeated });
  });

  it.each([
    { total: 15, pages: [1] },
    { total: 16, pages: [1, 2] },
    { total: 20, pages: [1, 2] }
  ])(
    'keeps user topic categoryId unknown and uses 15-per-page getTotal fallback for $total topics',
    async ({ total, pages }) => {
      const topicPage = (firstId: number, count: number, label: string) =>
        '<div class="search-page"><ul class="post-items">' +
        Array.from(
          { length: count },
          (_, index) =>
            `<li class="post-item" data-id="${firstId + index}"><a class="topic-link post-title" href="/bbs-${firstId + index}.html">${label} ${index + 1}</a></li>`
        ).join('') +
        `</ul><input name="getTotal" value="${total}" /></div>`;
      const page1 = topicPage(1000, 15, '主题');
      const page2 = topicPage(2000, total - 15, '第二页主题');
      const fetcher = vi.fn(async (input: string) => {
        const url = new URL(input);
        if (url.pathname === '/bbs/userinfo.aspx') {
          return new Response(
            '<div class="uinfo-page"><img class="uinfo-avatar-img" src="/album/upload/7.jpg"><div class="uinfo-nickname">火友</div>' +
              `<a href="/bbs/book_list_search.aspx?action=search&key=7&type=pub">帖子(${total})</a></div>`
          );
        }
        if (url.searchParams.get('page') === '2') return new Response(page2);
        return new Response(page1);
      });
      const result = await getYaohuoUserTopics(
        { ...testForumUser('yaohuo', '7', '火友'), displayName: '火友' },
        { fetcher }
      );
      expect(
        fetcher.mock.calls.slice(1).map(([input]) => Number(new URL(input).searchParams.get('page') ?? 1))
      ).toEqual(pages);
      expect(result.items).toHaveLength(total);
      expect(result.items[0]?.categoryId).toBeUndefined();
      expect(result.nextCursor).toBeNull();
    }
  );

  it('marks an empty user topic list page as expected-empty instead of parse-empty without setting classId 0', async () => {
    const fetcher = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/bbs/userinfo.aspx') {
        return new Response(
          '<div class="uinfo-page"><h1>alice</h1>' +
            '<a href="/bbs/book_list.aspx?action=search&siteid=1000&classid=0&key=7&type=pub">帖子(0)</a></div>'
        );
      }
      return new Response('<main></main>');
    });
    const result = await getYaohuoUserTopics(
      { ...testForumUser('yaohuo', '7', 'alice'), displayName: 'alice' },
      { fetcher }
    );
    expect(result.items).toEqual([]);
    expect(result.nextCursor).toBeNull();
    expect(sourceDiagnosticSummary(result)).toMatchObject({
      isExpectedEmpty: true,
      isParseEmpty: false
    });
  });
});
