import { describe, expect, it, vi } from 'vitest';

import {
  checkYaohuoLoginDirect,
  getYaohuoFeedDirect,
  getYaohuoFavoriteState,
  getYaohuoRepliesDirect,
  getYaohuoTopicDirect,
  searchYaohuoDirect
} from './reader';
import { parseYaohuoListDocument, parseYaohuoListHtml } from './feedParser';
import { parseYaohuoCurrentUserHtml, readYaohuoJsonResponse } from './sessionParser';
import { parseYaohuoDate } from './normalization';
import { parseYaohuoFavoriteRecordId, parseYaohuoRepliesDocument, parseYaohuoTopicHtml } from './topicParser';
import { yaohuoUserReplyNextPageUrlFromRoot, yaohuoUserTopicNextPageUrlFromRoot } from './protocol';
import { sourceDiagnosticSummary } from '@/platform/diagnostics/sourceDiagnosticSummary';
import { parseHtml } from '@/domain/forum/html';
import { FORUM_BOUNDED_INLINE_IMAGE_ATTRIBUTE } from '@/domain/forum/forumContentMedia';
import type { ReplyOrder, ReplyWindowPosition, Topic } from '@/domain/forum/models';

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
      expect(prepare).toHaveBeenCalledTimes(2);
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

  it('rejects an adjacent reply page when the returned address and page field disagree', async () => {
    const fetcher = async (input: string) => {
      const response = new Response(
        '<input name="page" value="1"><div class="line1" data-floor="1"><span class="retext">内容</span><span class="renick">Alice</span></div>'
      );
      Object.defineProperty(response, 'url', { value: input });
      return response;
    };
    await expect(
      getYaohuoRepliesDirect({
        id: '123',
        categoryId: '177',
        order: 'oldest',
        position: { kind: 'cursor', page: 2, offset: null },
        yaohuoFetcher: fetcher
      })
    ).rejects.toThrow('未确认请求的回复页');
    await expect(
      getYaohuoRepliesDirect({
        id: '123',
        categoryId: '177',
        order: 'oldest',
        position: { kind: 'cursor', page: 2, offset: null },
        yaohuoFetcher: async () =>
          new Response('<div class="line1" data-floor="1"><span class="retext">内容</span></div>')
      })
    ).rejects.toThrow('未确认请求的回复页');
  });
  it('keeps a real legacy reply count separate from a count mentioned by the author', async () => {
    const { parseYaohuoTopicHtml } = await import('./topicParser');
    const body = '<title>计数</title><div class="bbscontent"><!--listS--><p>更多回帖(99)</p><!--listE--></div>';
    expect(parseYaohuoTopicHtml(body, { id: '55' }).replyCount).toBeUndefined();
    expect(parseYaohuoTopicHtml(body + '更多回帖(4)', { id: '55' }).replyCount).toBe(4);
  });
  it('selects the matching user activity link after unrelated links', async () => {
    const { yaohuoUserProfileActivityUrl } = await import('./protocol');
    const url = 'https://www.yaohuo.me/bbs/book_list.aspx?action=search&type=pub&key=7';
    expect(
      yaohuoUserProfileActivityUrl(
        parseHtml('<a href="/bbs/book_list.aspx">发帖</a><a href="' + url + '">发帖</a>'),
        '7',
        'topics',
        url
      )
    ).toBe(url);
  });

  it('restricts list topics and paging to real navigation', async () => {
    const { extractYaohuoTopicParts, nextYaohuoPage } = await import('./protocol');
    for (const href of ['/bbs/userinfo.aspx?id=23', 'http://www.yaohuo.me/bbs-23.html']) {
      expect(extractYaohuoTopicParts(href).id).toBeUndefined();
    }
    expect(
      nextYaohuoPage(parseHtml('<div class="bbscontent"><a href="?page=8">下一页</a></div>'), 1, 2, 30)
    ).toBeNull();
  });

  it('keeps ordinary captcha discussions readable and incomplete time phrases unknown', async () => {
    const { yaohuoLoginRequirementReason } = await import('./sessionParser');
    expect(
      yaohuoLoginRequirementReason(
        '<title>访问验证心得</title><div class="bbscontent"><span class="captcha">CAPTCHA_CONFIG 教程</span></div>'
      )
    ).toBeUndefined();
    expect(parseYaohuoDate('今天 下午茶')).toBe('');
    expect(parseYaohuoDate('今天 晚上')).toBe('');
    expect(parseYaohuoDate('今天 午夜')).toBeTruthy();
  });

  it('keeps punctuation in a topic title while removing the site suffix', async () => {
    const { topicTitle } = await import('./normalization');
    expect(topicTitle(parseHtml('<title>A-B_C - 妖火网</title>'), '')).toBe('A-B_C');
  });
  it('places an omitted year by the complete Beijing calendar date', () => {
    const clock = { year: 2026, month: 12, day: 2, nowMs: Date.parse('2026-12-02T12:00:00+08:00') };
    expect(parseYaohuoDate('12-20 15:00', clock)).toBe('2025-12-20T07:00:00.000Z');
    expect(parseYaohuoDate('12-01 15:00', clock)).toBe('2026-12-01T07:00:00.000Z');
    expect(parseYaohuoDate('2026-12-20 15:00', clock)).toBe('2026-12-20T07:00:00.000Z');
  });

  it.each(['feed', 'search', 'replies'] as const)('parses the full %s document once for 30 rows', async (kind) => {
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
        expect(parse).toHaveBeenCalledTimes(1);
      }
      expect(parse.mock.calls.filter(([input]) => input === html).length).toBeLessThanOrEqual(1);
      expect(visibleText.mock.calls.filter(([input]) => input === html).length).toBeLessThanOrEqual(1);
    } finally {
      parse.mockRestore();
      visibleText.mockRestore();
    }
  });

  it('recognizes a redirect to the login form and rejects foreign feed destinations', async () => {
    const html =
      '<form name="login" method="post"><input id="logname" name="logname"><input id="password" name="logpass"></form>';
    const loginUrl = 'https://www.yaohuo.me/waplogin.aspx?siteid=1000';
    const redirectedFeed = (url: string) => {
      const response = new Response(html);
      Object.defineProperty(response, 'url', { value: url });
      return getYaohuoFeedDirect({ yaohuoFetcher: async () => response });
    };
    await expect(redirectedFeed(loginUrl)).rejects.toMatchObject({ reason: 'expired', loginRequired: true });
    await expect(redirectedFeed('https://example.org/waplogin.aspx?siteid=1000')).rejects.toThrow('妖火链接不属于');
    expect(() => parseYaohuoListHtml(html, { url: loginUrl })).toThrow('妖火登录已失效');
    const response = new Response(html);
    Object.defineProperty(response, 'url', { value: loginUrl });
    await expect(searchYaohuoDirect({ query: '主题', yaohuoFetcher: async () => response })).rejects.toMatchObject({
      reason: 'expired',
      loginRequired: true
    });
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
    const yaohuoFetcher = vi.fn(
      async () => new Response('<div class="listdata"><a href="/bbs-123.html">妖火主题</a>/alice/阅1/05-20 10:00</div>')
    );

    const result = await getYaohuoFeedDirect({
      category: '177',
      page: 2,
      limit: 30,
      yaohuoFetcher
    });

    expect(yaohuoFetcher).toHaveBeenCalledWith(
      'https://www.yaohuo.me/bbs/book_list.aspx?action=new&classid=177&page=2&siteid=1000',
      expect.objectContaining({
        headers: expect.objectContaining({
          'User-Agent': 'native-provider-user-agent'
        })
      })
    );
    expect((yaohuoFetcher.mock.calls as unknown as [string, RequestInit?][])[0]?.[1]?.headers).not.toHaveProperty(
      'Cookie'
    );
    expect(yaohuoFetcher).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        headers: expect.not.objectContaining({
          'Sec-CH-UA': expect.anything(),
          'Sec-CH-UA-Mobile': expect.anything(),
          'Sec-CH-UA-Platform': expect.anything()
        })
      })
    );
    expect(result.items[0]).toMatchObject({ source: 'yaohuo', id: '123', title: '妖火主题' });
  });

  it('keeps explicitly pinned Yaohuo topics ahead of newer topics without classifying their titles as badges', async () => {
    const yaohuoFetcher = vi.fn(
      async () =>
        new Response(`
      <ul class="post-items">
        <li class="post-item"><a class="post-title" href="/bbs-125.html">论坛公告<span class="post-flag">置顶</span></a>
          <span class="post-time" title="2026-05-01 08:00:00">5月1日</span></li>
        <li class="post-item"><a class="post-title" href="/bbs-126.html">【置顶】这是标题<span class="post-flag">赏</span></a>
          <span class="post-time" title="2026-08-01 08:00:00">8月1日</span></li>
      </ul>`)
    );
    const feed = await getYaohuoFeedDirect({ category: '288', yaohuoFetcher });

    expect(feed.items.map(({ title, pinned }) => [title, pinned === true])).toEqual([
      ['论坛公告', true],
      ['【置顶】这是标题', false]
    ]);
  });

  it('uses the all-category yaohuo feed when category is blank', async () => {
    const yaohuoFetcher = vi.fn(
      async () => new Response('<div class="listdata"><a href="/bbs-123.html">妖火主题</a>/alice/阅1/05-20 10:00</div>')
    );

    await getYaohuoFeedDirect({
      category: '',
      page: 1,
      yaohuoFetcher
    });

    expect(yaohuoFetcher).toHaveBeenCalledWith(
      'https://www.yaohuo.me/bbs/book_list.aspx?action=new',
      expect.any(Object)
    );
  });

  it('keeps all-category yaohuo pagination on the all feed URL', async () => {
    const yaohuoFetcher = vi.fn(
      async () => new Response('<div class="listdata"><a href="/bbs-123.html">妖火主题</a>/alice/阅1/05-20 10:00</div>')
    );

    await getYaohuoFeedDirect({
      page: 2,
      yaohuoFetcher
    });

    expect(yaohuoFetcher).toHaveBeenCalledWith(
      'https://www.yaohuo.me/bbs/book_list.aspx?action=new&page=2',
      expect.any(Object)
    );
  });

  it('keeps yaohuo search pagination metadata', async () => {
    const result = await searchYaohuoDirect({
      query: '搜索',
      page: 1,
      limit: 1,
      yaohuoFetcher: async () =>
        new Response(`
      <div class="listdata"><a href="/bbs-123.html">搜索结果</a>/alice/阅1/05-20 10:00</div>
      <a href="/bbs/book_list.aspx?action=search&amp;type=title&amp;key=搜索&amp;page=2">下一页</a>
    `)
    });

    expect(result.items.map((item) => item.id)).toEqual(['123']);
    expect(result.hasMore).toBe(true);
    expect(result.nextPage).toBe(2);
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
    const result = await searchYaohuoDirect({
      query: '投票',
      category: '177',
      yaohuoFetcher: async () => new Response(html)
    });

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

  it('keeps yaohuo search results returned by the official page without local keyword filtering', async () => {
    const yaohuoFetcher = vi.fn(
      async () =>
        new Response(`
      <div class="listdata"><a href="/bbs-321.html">安卓手机免流设置</a>/alice/阅1/05-20 10:00</div>
      <div class="listdata"><a href="/bbs-322.html">怎么把别的设备消息转过来？</a>/bob/阅1/05-19 10:00</div>
    `)
    );

    const result = await searchYaohuoDirect({
      query: '安卓手机免',
      yaohuoFetcher
    });

    expect(result.items.map((item) => item.id)).toEqual(['321', '322']);
  });

  it('keeps the selected yaohuo board on search results when the result link omits classid', async () => {
    const yaohuoFetcher = vi.fn(
      async () =>
        new Response(`
      <div class="listdata"><a href="/bbs-321.html">妖火茶馆搜索结果</a>/alice/阅1/05-20 10:00</div>
    `)
    );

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

  it('keeps yaohuo search results in the official page order while parsing times', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-25T01:00:00+08:00'));
    try {
      const result = await searchYaohuoDirect({
        query: '搜索',
        page: 1,
        limit: 30,
        yaohuoFetcher: async () =>
          new Response(`
        <div class="listdata line1"><a href="/bbs-1539321.html">旧搜索结果</a>/alice/阅1 <span class="right">昨天 00:05</span></div>
        <div class="listdata line2"><a href="/bbs-1539322.html">新搜索结果</a>/bob/阅1 <span class="right">今天 23:50</span></div>
        <div class="listdata line1"><a href="/bbs-1539323.html">下午搜索结果</a>/carol/阅1 <span class="right">下午 3:20</span></div>
      `)
      });

      expect(result.items.map((item) => item.id)).toEqual(['1539321', '1539322', '1539323']);
      expect(result.items[0].createdAt).toBe('2026-05-23T16:05:00.000Z');
      expect(result.items[1].createdAt).toBe('2026-05-25T15:50:00.000Z');
      expect(result.items[2].createdAt).toBe('2026-05-25T07:20:00.000Z');
    } finally {
      vi.useRealTimers();
    }
  });

  it('fetches later yaohuo search pages through the search pagination endpoint', async () => {
    const yaohuoFetcher = vi.fn(
      async () =>
        new Response('<div class="listdata"><a href="/bbs-456.html">第二页结果</a>/alice/阅1/05-20 10:00</div>')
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

  it('parses yaohuo compact numbered list rows', () => {
    const result = parseYaohuoListHtml(
      `
      <div class="title">【妖火论坛】</div>
      <div class="list">
        1.<a href="/bbs-1422771.html">忙了三四天，成亲了</a><br>
        2.<a href="/bbs-1423356.html">giffgaff卡免流教程</a><br>
      </div>
    `,
      {
        classId: '177',
        page: 1,
        limit: 30
      }
    );

    expect(result.items.map((item) => item.title)).toEqual(['忙了三四天，成亲了', 'giffgaff卡免流教程']);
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

  it('parses yaohuo relative list times as real Beijing times', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-25T01:00:00+08:00'));
    try {
      const result = parseYaohuoListHtml(
        `
        <div class="listdata line1"><a class="topic-link" href="/bbs-1539321.html">午夜主题</a>/alice/阅1 <span class="right">今天 午夜</span></div>
        <div class="listdata line2"><a class="topic-link" href="/bbs-1539322.html">深夜主题</a>/bob/阅1 <span class="right">今天 23:50</span></div>
        <div class="listdata line1"><a class="topic-link" href="/bbs-1539323.html">昨天主题</a>/carol/阅1 <span class="right">昨天 00:05</span></div>
        <div class="listdata line2"><a class="topic-link" href="/bbs-1539324.html">下午主题</a>/dave/阅1 <span class="right">下午 3:20</span></div>
      `,
        {
          page: 1,
          limit: 30
        }
      );

      expect(result.items.find((item) => item.id === '1539321')?.createdAt).toBe('2026-05-24T16:00:00.000Z');
      expect(result.items.find((item) => item.id === '1539321')?.displayTimeText).toBe('今天 午夜');
      expect(result.items.find((item) => item.id === '1539322')?.createdAt).toBe('2026-05-25T15:50:00.000Z');
      expect(result.items.find((item) => item.id === '1539323')?.createdAt).toBe('2026-05-23T16:05:00.000Z');
      expect(result.items.find((item) => item.id === '1539324')?.createdAt).toBe('2026-05-25T07:20:00.000Z');
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses yaohuo period-only list times as official display text and Beijing time', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-25T07:30:00+08:00'));
    try {
      const result = parseYaohuoListHtml(
        `
        <div class="listdata line1"><a class="topic-link" href="/bbs-1539321.html">午夜主题</a>/alice/阅1 <span class="right">今天 午夜</span></div>
      `,
        {
          page: 1,
          limit: 30
        }
      );

      expect(result.items[0].createdAt).toBe('2026-05-24T16:00:00.000Z');
      expect(result.items[0].lastReplyAt).toBe('2026-05-24T16:00:00.000Z');
      expect(result.items[0].displayTimeText).toBe('今天 午夜');
    } finally {
      vi.useRealTimers();
    }
  });

  it('parses yaohuo numeric relative list times from the current clock snapshot', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-25T09:30:00+08:00'));
    try {
      const result = parseYaohuoListHtml(
        `
        <div class="listdata line1"><a class="topic-link" href="/bbs-1539321.html">分钟主题</a>/alice/阅1 <span class="right">20分钟前</span></div>
        <div class="listdata line2"><a class="topic-link" href="/bbs-1539322.html">小时主题</a>/bob/阅1 <span class="right">7小时前</span></div>
        <div class="listdata line1"><a class="topic-link" href="/bbs-1539323.html">天主题</a>/carol/阅1 <span class="right">2天前</span></div>
      `,
        {
          page: 1,
          limit: 30,
          preserveOrder: true
        }
      );

      expect(result.items.map((item) => item.createdAt)).toEqual([
        '2026-05-25T01:10:00.000Z',
        '2026-05-24T18:30:00.000Z',
        '2026-05-23T01:30:00.000Z'
      ]);
      expect(result.items.map((item) => item.displayTimeText)).toEqual(['20分钟前', '7小时前', '2天前']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses one Beijing clock snapshot for all rows in a single yaohuo list parse', () => {
    const firstNow = new Date('2026-05-25T01:00:00+08:00').getTime();
    const secondNow = new Date('2026-05-26T01:00:00+08:00').getTime();
    const nowSpy = vi
      .spyOn(Date, 'now')
      .mockReturnValueOnce(firstNow)
      .mockReturnValueOnce(secondNow)
      .mockReturnValue(secondNow);
    try {
      const result = parseYaohuoListHtml(
        `
        <div class="listdata line1"><a class="topic-link" href="/bbs-1539321.html">第一条</a>/alice/阅1 <span class="right">1小时前</span></div>
        <div class="listdata line2"><a class="topic-link" href="/bbs-1539322.html">第二条</a>/bob/阅1 <span class="right">1小时前</span></div>
      `,
        {
          page: 1,
          limit: 30
        }
      );

      expect(result.items.find((item) => item.id === '1539321')?.createdAt).toBe('2026-05-24T16:00:00.000Z');
      expect(result.items.find((item) => item.id === '1539322')?.createdAt).toBe('2026-05-24T16:00:00.000Z');
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('sorts yaohuo list rows by newest real time and keeps equal-time rows in source order', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-25T01:00:00+08:00'));
    try {
      const result = parseYaohuoListHtml(
        `
        <div class="listdata line1"><a class="topic-link" href="/bbs-1539321.html">第一条同时间</a>/alice/阅1 <span class="right">今天 午夜</span></div>
        <div class="listdata line2"><a class="topic-link" href="/bbs-1539322.html">第二条同时间</a>/bob/阅1 <span class="right">今天 午夜</span></div>
        <div class="listdata line1"><a class="topic-link" href="/bbs-1539323.html">更新主题</a>/carol/阅1 <span class="right">今天 23:50</span></div>
        <div class="listdata line2"><a class="topic-link" href="/bbs-1539324.html">旧主题</a>/dave/阅1 <span class="right">昨天 00:05</span></div>
      `,
        {
          page: 1,
          limit: 30
        }
      );

      expect(result.items.map((item) => item.id)).toEqual(['1539323', '1539321', '1539322', '1539324']);
    } finally {
      vi.useRealTimers();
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
      {
        page: 1,
        limit: 30
      }
    );

    expect(result.items[0]).toMatchObject({
      id: '1539321',
      categoryId: '213',
      category: '悬赏问答'
    });
  });

  it('rolls partial yaohuo dates back across a new-year boundary', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:30:00+08:00'));
    try {
      const result = parseYaohuoListHtml(
        `
        <div class="listdata line1"><a class="topic-link" href="/bbs-1539321.html">跨年主题</a>/alice/阅1/12-31 23:50</div>
        <div class="listdata line2"><a class="topic-link" href="/bbs-1539322.html">新年主题</a>/bob/阅1/01-01 00:10</div>
      `,
        {
          classId: '177',
          page: 1,
          limit: 30
        }
      );

      expect(result.items.find((item) => item.id === '1539321')?.createdAt).toBe('2025-12-31T15:50:00.000Z');
      expect(result.items.find((item) => item.id === '1539322')?.createdAt).toBe('2025-12-31T16:10:00.000Z');
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses Beijing time to infer partial yaohuo dates when the device month is still last year', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2025-12-31T16:30:00.000Z'));
    const yearSpy = vi.spyOn(Date.prototype, 'getFullYear').mockReturnValue(2025);
    const monthSpy = vi.spyOn(Date.prototype, 'getMonth').mockReturnValue(11);
    try {
      const result = parseYaohuoListHtml(
        `
        <div class="listdata line1"><a class="topic-link" href="/bbs-1539321.html">跨年主题</a>/alice/阅1/12-31 23:50</div>
        <div class="listdata line2"><a class="topic-link" href="/bbs-1539322.html">新年主题</a>/bob/阅1/01-01 00:10</div>
      `,
        {
          classId: '177',
          page: 1,
          limit: 30
        }
      );

      expect(result.items.find((item) => item.id === '1539321')?.createdAt).toBe('2025-12-31T15:50:00.000Z');
      expect(result.items.find((item) => item.id === '1539322')?.createdAt).toBe('2025-12-31T16:10:00.000Z');
    } finally {
      yearSpy.mockRestore();
      monthSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('skips yaohuo non-topic links that only contain unrelated numeric parameters', () => {
    const result = parseYaohuoListHtml(
      `
      <div class="listdata line1">
        <a class="topic-link" href="/bbs/view.aspx?classid=177&amp;siteid=1000">收藏入口</a>/alice/阅9/05-20 10:00
      </div>
    `,
      {
        classId: '177',
        page: 1,
        limit: 30
      }
    );

    expect(result.items).toEqual([]);
  });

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

  it('checks login from the exact top2 self-account navigation without sending Cookie to a server', async () => {
    const yaohuoFetcher = vi.fn(
      async () =>
        new Response(`
      <div class="top2">
        <a href="/myfile.aspx">我的地盘</a>
        <a href="/bbs/userinfo.aspx?touserid=7">火友</a>
        <a href="/bbs/book_list_search.aspx">帖子</a>
        <a href="/bbs/messagelist.aspx">信箱</a>
      </div>
    `)
    );

    const result = await checkYaohuoLoginDirect({
      yaohuoFetcher
    });

    expect(result.loginRequired).toBe(false);
    expect(result.currentUser).toMatchObject({
      source: 'yaohuo',
      id: '7',
      username: '火友',
      url: 'https://www.yaohuo.me/bbs/userinfo.aspx?touserid=7'
    });
    expect(yaohuoFetcher).toHaveBeenCalledWith('https://www.yaohuo.me/wapindex.aspx?sid=-2', expect.any(Object));
  });

  it('keeps an ordinary Yaohuo content page unknown without current-user proof', async () => {
    const yaohuoFetcher = vi.fn(
      async () =>
        new Response(`
      <div class="listdata"><a href="/bbs-123.html">公开主题</a>/访客/阅1/05-20 10:00</div>
    `)
    );

    const result = await checkYaohuoLoginDirect({
      yaohuoFetcher
    });

    expect(result).toMatchObject({
      ok: false,
      loginRequired: false,
      reason: 'unknown',
      message: '妖火登录状态暂时无法确认。'
    });
    expect(result.currentUser).toBeUndefined();
  });

  it('confirms a Yaohuo guest from the exact login form after an ambiguous public page', async () => {
    const yaohuoFetcher = vi.fn(async (input: string) => {
      if (input === 'https://www.yaohuo.me/wapindex.aspx?sid=-2') {
        return new Response('<div class="listdata"><a href="/bbs-123.html">公开主题</a></div>');
      }
      if (input === 'https://www.yaohuo.me/waplogin.aspx?siteid=1000') {
        return new Response(`
          <script src="/NetCSS/CSS/Login/Gocaptcha/gocaptcha.global.js"></script>
          <form name="login" method="post">
            <input id="logname" name="logname" />
            <input id="password" name="logpass" type="password" />
          </form>
        `);
      }
      throw new Error(`unexpected ${input}`);
    });

    await expect(checkYaohuoLoginDirect({ yaohuoFetcher })).resolves.toMatchObject({
      ok: false,
      loginRequired: true,
      reason: 'expired'
    });
    expect(yaohuoFetcher.mock.calls.map(([input]) => input)).toEqual([
      'https://www.yaohuo.me/wapindex.aspx?sid=-2',
      'https://www.yaohuo.me/waplogin.aspx?siteid=1000'
    ]);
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

  it('recognizes the complete Yaohuo self-account navigation returned to a logged-in WebView', async () => {
    const yaohuoFetcher = vi.fn(
      async () =>
        new Response(`
      <div class="top2">
        <a href="/myfile.aspx">我的地盘</a>
        <a href="/bbs/userinfo.aspx?touserid=42">空间</a>
        <a href="/bbs/book_list_search.aspx">帖子</a>
        <a href="/bbs/messagelist.aspx">信箱</a>
      </div>
    `)
    );

    const result = await checkYaohuoLoginDirect({
      yaohuoFetcher
    });

    expect(result).toMatchObject({
      ok: true,
      loginRequired: false,
      currentUser: {
        source: 'yaohuo',
        id: '42'
      }
    });
  });

  it('keeps a partial top2 user link unknown', () => {
    expect(
      parseYaohuoCurrentUserHtml(`
      <div class="top2">
        <a href="/bbs/userinfo.aspx?touserid=42">空间</a>
        <a href="/bbs-123.html">公开主题</a>
      </div>
    `)
    ).toBeNull();
  });

  it('returns an explicit Yaohuo guest page as expired instead of throwing', async () => {
    const yaohuoFetcher = vi.fn(
      async () =>
        new Response('请先登录网站 <a href="/waplogin.aspx">登录</a>', {
          status: 200
        })
    );

    await expect(
      checkYaohuoLoginDirect({
        yaohuoFetcher
      })
    ).resolves.toMatchObject({
      ok: false,
      loginRequired: true,
      reason: 'expired'
    });
  });

  it.each([401, 403, 404])('keeps Yaohuo HTTP %i unknown instead of clearing login state', async (status) => {
    const yaohuoFetcher = vi.fn(async () => new Response('', { status }));
    let failure: unknown;

    try {
      await checkYaohuoLoginDirect({
        yaohuoFetcher
      });
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(Error);
    expect(failure).toMatchObject({ message: `HTTP ${status}` });
    expect(failure).not.toMatchObject({ loginRequired: true });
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
    expect(parseYaohuoCurrentUserHtml(html)).toBeNull();
  });

  it('does not accept legacy top welcome or logout text as identity proof', () => {
    const currentUser = parseYaohuoCurrentUserHtml(
      '<div class="top">火友的<a href="/bbs/userinfo.aspx?touserid=7">空间</a> <a href="/bbs/logout.aspx">退出</a></div>'
    );
    const fallbackUser = parseYaohuoCurrentUserHtml(
      '<div class="top"><a href="/bbs/userinfo.aspx?touserid=8">我的地盘</a> <a href="/bbs/logout.aspx">退出</a></div>'
    );

    expect(currentUser).toBeNull();
    expect(fallbackUser).toBeNull();
  });

  it('passes cancellation signals through direct yaohuo fetches', async () => {
    const controller = new AbortController();
    const yaohuoFetcher = vi.fn(
      async (_input: string, _init?: RequestInit) => new Response('<div class="listdata"></div>')
    );

    await getYaohuoFeedDirect({
      yaohuoFetcher,
      signal: controller.signal
    });

    expect(yaohuoFetcher.mock.calls[0][1]).toEqual(
      expect.objectContaining({
        signal: expect.any(AbortSignal)
      })
    );
  });

  it('uses the Android WebView provider identity for yaohuo read requests', async () => {
    const yaohuoFetcher = vi.fn(
      async () => new Response('<div class="listdata"><a href="/bbs-123.html">妖火主题</a>/alice/阅1/05-20 10:00</div>')
    );

    await getYaohuoFeedDirect({
      yaohuoFetcher
    });

    expect(yaohuoFetcher).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        credentials: 'include',
        redirect: 'follow',
        headers: expect.objectContaining({
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
          Referer: 'https://www.yaohuo.me/bbs/',
          'Sec-Fetch-Site': 'same-origin',
          'User-Agent': 'native-provider-user-agent'
        })
      })
    );
    expect((yaohuoFetcher.mock.calls as unknown as [string, RequestInit?][])[0]?.[1]?.headers).not.toHaveProperty(
      'Cookie'
    );
  });

  it('keeps the yaohuo topic read independent from the ordinary reply window', async () => {
    const topic: Topic = {
      source: 'yaohuo',
      id: '123',
      title: '妖火帖子',
      author: 'alice',
      url: 'https://www.yaohuo.me/bbs-123.html',
      createdAt: '2026-05-20T00:00:00.000Z',
      replyCount: 1,
      categoryId: '177'
    };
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

    const detail = await getYaohuoTopicDirect({
      topic,
      yaohuoFetcher
    });

    expect(yaohuoFetcher).toHaveBeenNthCalledWith(1, 'https://www.yaohuo.me/bbs-123.html', expect.any(Object));
    expect(detail.replyCount).toBe(1);
    expect(detail).toMatchObject({
      mediaReferrer: {
        documentUrl: 'https://www.yaohuo.me/bbs-123.html',
        documentPolicy: 'same-origin'
      },
      replies: [],
      replyCompleteness: 'partial',
      replyHasMore: true
    });
  });

  it('loads the original favorite record with the topic detail', async () => {
    const topic: Topic = {
      source: 'yaohuo',
      id: '123',
      title: '妖火帖子',
      author: 'alice',
      url: 'https://www.yaohuo.me/bbs-123.html',
      createdAt: '2026-05-20T00:00:00.000Z',
      replyCount: 0,
      categoryId: '177'
    };
    const yaohuoFetcher = vi.fn(async (input: string) => {
      if (input.includes('/bbs/favlist.aspx')) {
        return new Response(`
          <div class="modern-list-item">
            <a href="/bbs-123.html" class="modern-list-item-title">妖火帖子</a>
            <button data-fav-id="987" title="删除收藏"></button>
          </div>
        `);
      }
      if (input.includes('/bbs/book_re.aspx')) {
        return new Response('');
      }
      return new Response(
        '<div class="content">[标题] 妖火帖子 (阅1) [时间] 2026-05-20 10:00</div><div class="bbscontent"><!--listS--><p>body</p><!--listE--></div><a href="/bbs/book_list.aspx?classid=177">妖火茶馆</a>'
      );
    });

    const detail = await getYaohuoTopicDirect({
      topic,
      yaohuoFetcher
    });

    const favoriteUrl = vi
      .mocked(yaohuoFetcher)
      .mock.calls.map(([input]) => String(input))
      .find((input) => input.includes('/bbs/favlist.aspx'));
    expect(favoriteUrl).toBeTruthy();
    expect(new URL(favoriteUrl || '').searchParams.get('key')).toBe('妖火帖子');
    expect(detail).toMatchObject({ bookmarked: true, bookmarkId: 987 });
  });

  it('keeps the topic readable when the favorite state is unavailable', async () => {
    const topic: Topic = {
      source: 'yaohuo',
      id: '123',
      title: '妖火帖子',
      author: 'alice',
      url: 'https://www.yaohuo.me/bbs-123.html',
      createdAt: '2026-05-20T00:00:00.000Z',
      replyCount: 0,
      categoryId: '177'
    };
    const yaohuoFetcher = vi.fn(async (input: string) => {
      if (input.includes('/bbs/favlist.aspx')) {
        throw new Error('favorite list unavailable');
      }
      if (input.includes('/bbs/book_re.aspx')) {
        return new Response('');
      }
      return new Response(
        '<div class="content">[标题] 妖火帖子 (阅1) [时间] 2026-05-20 10:00</div><div class="bbscontent"><!--listS--><p>body</p><!--listE--></div><a href="/bbs/book_list.aspx?classid=177">妖火茶馆</a>'
      );
    });

    const detail = await getYaohuoTopicDirect({
      topic,
      yaohuoFetcher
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

  it('matches favorite records by topic id instead of title alone', () => {
    const html = `
      <div class="modern-list-item">
        <a href="/bbs-456.html" class="modern-list-item-title">同名主题</a>
        <button data-fav-id="987" title="删除收藏"></button>
      </div>
    `;

    expect(parseYaohuoFavoriteRecordId(html, '456')).toBe(987);
    expect(parseYaohuoFavoriteRecordId(html, '123')).toBeUndefined();
    expect(parseYaohuoFavoriteRecordId(html.replace('987', '91.8'), '456')).toBeUndefined();
    expect(parseYaohuoFavoriteRecordId(html.replace('987', '9007199254740992'), '456')).toBeUndefined();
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

  it('keeps favorite state unknown when the site shows a next button without a page address', async () => {
    const fetcher = vi.fn(
      async () =>
        new Response(
          '<title>收藏夹</title><div class="modern-list-item"><a href="/bbs-456.html">同名主题</a><button data-fav-id="987"></button></div><button>下一页</button>'
        )
    );
    await expect(getYaohuoFavoriteState({ id: '123', title: '同名主题', yaohuoFetcher: fetcher })).resolves.toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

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

  it('follows the confirmed next Yaohuo list page in the same query and strips session parameters', async () => {
    const firstPage =
      '<div class="listdata"><a href="/bbs-123.html">主题</a></div>' +
      '<a href="/bbs/book_list.aspx?action=new&classid=177&page=2">下一页</a>' +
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
    const next = await getYaohuoFeedDirect({ ...scope, page: 2, cursor: first.nextCursor ?? undefined });
    expect(next).toMatchObject({ items: [{ id: '124' }], hasMore: false });
    const params = new URL(yaohuoFetcher.mock.calls[1]![0]).searchParams;
    expect(params.get('getTotal')).toBe('1120568');
    expect(params.has('sid')).toBe(false);
    await getYaohuoFeedDirect({ ...scope, category: '177', page: 2, cursor: first.nextCursor ?? undefined });
    expect(new URL(yaohuoFetcher.mock.calls[2]![0]).searchParams.get('page')).toBe('1');
  });

  it('does not send yaohuo cookies to an off-site topic url', async () => {
    const topic: Topic = {
      source: 'yaohuo',
      id: '123',
      title: '妖火帖子',
      author: 'alice',
      url: 'https://evil.example/bbs-123.html',
      createdAt: '2026-05-20T00:00:00.000Z',
      replyCount: 1,
      categoryId: '177'
    };
    const yaohuoFetcher = vi.fn(async () => new Response(''));

    await expect(
      getYaohuoTopicDirect({
        topic,
        yaohuoFetcher
      })
    ).rejects.toThrow('妖火链接不属于 www.yaohuo.me');

    expect(yaohuoFetcher).not.toHaveBeenCalled();
  });

  it('keeps the list category when yaohuo topic detail omits class links', async () => {
    const topic: Topic = {
      source: 'yaohuo',
      id: '456',
      title: '妖火资源帖',
      author: 'alice',
      url: 'https://www.yaohuo.me/bbs-456.html',
      createdAt: '2026-05-20T00:00:00.000Z',
      replyCount: 0,
      categoryId: '201',
      category: '资源分享'
    };
    const yaohuoFetcher = vi.fn(async (input: string) => {
      if (input.includes('book_re.aspx')) {
        return new Response('');
      }
      return new Response(
        '<div class="content">[标题] 妖火资源帖 (阅1) [时间] 2026-05-20 10:00</div><div class="subtitle"><a href="/userinfo.aspx">alice</a></div><div class="bbscontent"><!--listS--><p>body</p><!--listE--></div>'
      );
    });

    const detail = await getYaohuoTopicDirect({
      topic,
      yaohuoFetcher
    });

    expect(yaohuoFetcher.mock.calls.some(([input]) => String(input).includes('book_re.aspx'))).toBe(false);
    expect(detail).toMatchObject({
      categoryId: '201',
      category: '资源分享'
    });
  });

  it('reads yaohuo topic author level from the original poster row only', () => {
    const detail = parseYaohuoTopicHtml(
      `
      <div class="content">[标题] 妖火等级主题 (阅1) [时间] 2026-05-20 10:00</div>
      <div class="bbscontent"><!--listS--><p>body</p><!--listE--></div>
      <div class="louzhuxinxi subtitle">[楼主]<a href="/bbs/userinfo.aspx?touserid=36925">一葉知秋</a>(4级水面的小草)[荣誉]</div>
    `,
      {
        id: '1559685',
        url: 'https://www.yaohuo.me/bbs-1559685.html'
      }
    );

    expect(detail.author).toBe('一葉知秋');
    expect(detail.authorLevelLabel).toBe('4级水面的小草');
  });

  it('does not treat an ordinary Yaohuo discussion about access verification as a challenge page', () => {
    const detail = parseYaohuoTopicHtml(
      `
      <div class="content">[标题] 访问验证实现讨论 (阅1) [时间] 2026-05-20 10:00</div>
      <div class="subtitle"><a href="/userinfo.aspx?touserid=1">alice</a></div>
      <div class="bbscontent"><!--listS-->
        <p>这里讨论访问验证，“请先登录网站”只是错误提示示例，变量是 <code>window.CAPTCHA_CONFIG = {}</code>。</p>
      <!--listE--></div>
    `,
      {
        id: '1559686',
        url: 'https://www.yaohuo.me/bbs-1559686.html'
      }
    );

    expect(detail.title).toBe('访问验证实现讨论');
    expect(detail.contentHtml).toContain('CAPTCHA_CONFIG');
  });

  it('does not treat yaohuo reply user ids as author levels', () => {
    const result = parseReplies(
      `
      <div class="line1">[261楼][回]口乞..<a href="/bbs/userinfo.aspx?touserid=45264">孟婆烤串</a>(45264) 06-28 23:22</div>
    `,
      { page: 1, limit: 30 }
    );

    expect(result.items[0]).toMatchObject({ author: '孟婆烤串', authorId: '45264' });
    expect(result.items[0].authorLevelLabel).toBeUndefined();
  });

  it('maps yaohuo vote options to unified polls with state', () => {
    const detail = parseYaohuoTopicHtml(
      `
      <div class="content">[标题] 妖火投票 (阅2) [时间] 2026-05-20 10:00</div>
      <div class="subtitle"><a href="/userinfo.aspx?touserid=1">alice</a></div>
      <div class="bbscontent"><!--listS--><p>body</p><!--listE--></div>
      <div class="toupiao">
        <a href="/bbs/book_view_toVote.aspx?vid=55">[投票] 选项 A (2)</a><br>
        <a href="/bbs/book_view_toVote.aspx?vid=56">[已投] 选项 B (5)</a>
      </div>
      <span>已投票</span>
      <a href="/bbs/book_list.aspx?classid=177">妖火茶馆</a>
    `,
      {
        id: '123',
        url: 'https://www.yaohuo.me/bbs-123.html'
      }
    );

    expect(detail.polls).toEqual([
      {
        id: 'yaohuo-123',
        title: '投票',
        voted: true,
        closed: false,
        multiple: false,
        readonly: true,
        options: [
          { id: '55', label: '选项 A', count: 2, selected: false },
          { id: '56', label: '选项 B', count: 5, selected: true }
        ]
      }
    ]);
  });

  it('maps yaohuo vote options wrapped in block elements with vote suffix counts', () => {
    const detail = parseYaohuoTopicHtml(
      `
      <div class="content">[标题] 妖火投票 (阅2) [时间] 2026-05-20 10:00</div>
      <div class="subtitle"><a href="/userinfo.aspx?touserid=1">alice</a></div>
      <div class="bbscontent"><!--listS--><p>body</p><!--listE--></div>
      <div class="toupiao">
        <p><a href="/bbs/book_view_toVote.aspx?vid=55">[投票] 选项 A（2）</a></p>
        <ul><li><a href="/bbs/book_view_toVote.aspx?vid=56">[投票] 选项 B(3票)</a></li></ul>
      </div>
      <a href="/bbs/book_list.aspx?classid=177">妖火茶馆</a>
    `,
      {
        id: '123',
        url: 'https://www.yaohuo.me/bbs-123.html'
      }
    );

    expect(detail.polls?.[0].options).toEqual([
      { id: '55', label: '选项 A', count: 2, selected: false },
      { id: '56', label: '选项 B', count: 3, selected: false }
    ]);
  });

  it('maps yaohuo multi-choice polls to selectable polls with choice limits', () => {
    const detail = parseYaohuoTopicHtml(
      `
      <div class="content">[标题] 妖火多选投票 (阅2) [时间] 2026-05-20 10:00</div>
      <div class="subtitle"><a href="/userinfo.aspx?touserid=1">alice</a></div>
      <div class="bbscontent"><!--listS--><p>多选，可选2项</p><!--listE--></div>
      <div class="toupiao">
        <a href="/bbs/book_view_toVote.aspx?vid=55">[投票] 选项 A (2)</a><br>
        <a href="/bbs/book_view_toVote.aspx?vid=56">[投票] 选项 B (5)</a>
      </div>
      <a href="/bbs/book_list.aspx?classid=177">妖火茶馆</a>
    `,
      {
        id: '123',
        url: 'https://www.yaohuo.me/bbs-123.html'
      }
    );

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
      const detail = parseYaohuoTopicHtml(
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
      `,
        { id: '123', url: 'https://www.yaohuo.me/bbs-123.html' }
      );

      expect(detail.polls).toEqual([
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
      expect(detail.polls?.[0]).not.toHaveProperty('readonly');
      expect(detail.polls?.[0]).not.toHaveProperty('min');
      expect(detail.polls?.[0]).not.toHaveProperty('max');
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

    expect(detail.polls).toEqual([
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
    expect(detail.polls?.[0].options.every((option) => !Object.hasOwn(option, 'selected'))).toBe(true);
    expect(parseYaohuoTopicHtml(html, { id: '123' }).polls).toEqual(detail.polls);
    expect(detail.contentHtml).toContain('投票正文');
    expect(detail.contentHtml).not.toMatch(/vote-container|vote-option-result|选项 A|选项 B|选项 C|您已经投过票/);
  });

  it('keeps yaohuo resource download content rendered outside the main post block', () => {
    const detail = parseYaohuoTopicHtml(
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
    `,
      {
        id: '456',
        url: 'https://www.yaohuo.me/bbs-456.html'
      }
    );

    expect(detail.contentHtml).toContain('软件说明');
    expect(detail.contentHtml).toContain('版本介绍：免登录使用修图特权。');
    expect(detail.contentHtml).toContain('下载地址');
    expect(detail.contentHtml).toContain('夸克网盘');
    expect(detail.contentHtml).toContain('提取码：1234');
    expect(detail.contentHtml).toContain('https://pan.quark.cn/s/abc');
    expect(detail.contentHtml).not.toContain('更多回帖');
  });

  it('keeps yaohuo video-only topic content', () => {
    const detail = parseYaohuoTopicHtml(
      `
      <div class="content">[标题] 视频主题 (阅2) [时间] 2026-05-20 10:00</div>
      <div class="subtitle"><a href="/userinfo.aspx?touserid=1">alice</a></div>
      <div class="bbscontent">
        <!--listS--><video controls><source src="/uploads/demo.mp4" type="video/mp4"></video><!--listE-->
      </div>
      更多回帖(1)
      <a href="/bbs/book_list.aspx?classid=177">妖火茶馆</a>
    `,
      {
        id: '1560017',
        url: 'https://www.yaohuo.me/bbs-1560017.html'
      }
    );

    expect(detail.contentHtml).toContain('<forum-video');
    expect(detail.contentHtml).toContain('src="https://www.yaohuo.me/uploads/demo.mp4"');
    expect(detail.excerpt).toBe('');
  });

  it('keeps yaohuo video blocks after the marked post body', () => {
    const detail = parseYaohuoTopicHtml(
      `
      <div class="content">[标题] 视频主题 (阅2) [时间] 2026-05-20 10:00</div>
      <div class="subtitle"><a href="/userinfo.aspx?touserid=1">alice</a></div>
      <div class="bbscontent">
        <!--listS--><p>正文</p><!--listE-->
      </div>
      <video controls><source src="/uploads/after-body.mp4" type="video/mp4"></video>
      更多回帖(1)
      <a href="/bbs/book_list.aspx?classid=177">妖火茶馆</a>
    `,
      {
        id: '1560017',
        url: 'https://www.yaohuo.me/bbs-1560017.html'
      }
    );

    expect(detail.contentHtml).toContain('正文');
    expect(detail.contentHtml).toContain('src="https://www.yaohuo.me/uploads/after-body.mp4"');
    expect(detail.contentHtml).not.toContain('更多回帖');
  });

  it('keeps yaohuo activity reward status in topic content', () => {
    const detail = parseYaohuoTopicHtml(
      `
      <div class="rectangle-container">
        <div class="notification-text"><i><svg></svg></i><span><span>派币</span><span>550000</span>已结束</span></div>
      </div>
      <div id="book-view-content" class="content">
        <div class="paibi"><span class="lijin">礼金</span><span class="lijinshuzi">550000</span><span class="meiren">每人</span><span class="meirenshuzi">200</span><span class="shengyu">(<span>余</span><span>0</span>)</span></div>
        <div class="Postinfo"><span>[标题]</span>49元开京东Plus会员<span>(阅45708)</span><br><span>[时间]<span>2025-10-28 01:20</span></span><span id="stamp-badge">获赏<span>1586</span></span></div>
        <div class="bbscontent"><!--listS-->618期间开通双倍积分哦！<!--listE--></div>
      </div>
    `,
      {
        id: '1478784',
        url: 'https://www.yaohuo.me/bbs-1478784.html'
      }
    );

    expect(detail).toMatchObject({
      title: '49元开京东Plus会员',
      viewCount: 45708
    });
    expect(detail.contentHtml).toContain('派币 550000 已结束');
    expect(detail.contentHtml).toContain('礼金 550000 每人 200');
    expect(detail.contentHtml).toContain('获赏 1586');
    expect(detail.contentHtml).toContain('618期间开通双倍积分哦！');
    expect(detail.contentHtml).toContain('<blockquote>');
    expect(detail.contentHtml).not.toContain('<svg');
  });

  it('keeps the real yaohuo article and attachment shape together', () => {
    const detail = parseYaohuoTopicHtml(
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
    `,
      {
        id: '1540797',
        url: 'https://www.yaohuo.me/bbs-1540797.html'
      }
    );

    expect(detail.contentHtml).toContain('应用简介');
    expect(detail.contentHtml).toContain('Hypic（醒图国际版）');
    expect(detail.contentHtml).toContain('版本特色');
    expect(detail.contentHtml).toContain('核心亮点功能');
    expect(detail.contentHtml).toContain('温馨提示');
    expect(detail.contentHtml).toContain('夸克网盘下载');
    expect(detail.contentHtml.match(/class="forum-attachment"/g)).toHaveLength(1);
    expect(detail.contentHtml).toContain('扣50个妖晶');
    expect(detail.contentHtml).toContain('Hypic醒图国际版 v8.7.0 免登录使用所有特权');
    expect(detail.contentHtml).toContain('(1次)');
    expect(detail.contentHtml).not.toMatch(/KL_show_next_list|attachmenSum|attachmentinfo|attachmentnumber/);
    expect(detail.contentHtml).not.toMatch(/<br\s*\/?>(?:\s*<br\s*\/?>)*\s*<div class="forum-attachment"/i);
    expect(detail.contentHtml).not.toContain('李慕婉o');
    expect(detail.contentHtml).not.toContain('更多回帖');
  });

  it('fetches later reply pages from Android using the topic category id', async () => {
    const yaohuoFetcher = vi.fn(
      async () => new Response('<input name="page" value="3"><div class="line1">[61楼] reply</div>')
    );

    await getYaohuoRepliesDirect({
      id: '123',
      categoryId: '177',
      order: 'oldest',
      position: { kind: 'cursor', page: 3, offset: null },
      limit: 30,
      yaohuoFetcher
    });

    expect(yaohuoFetcher).toHaveBeenCalledWith(
      'https://www.yaohuo.me/bbs/book_re.aspx?id=123&classid=177&page=3',
      expect.any(Object)
    );
  });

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
      yaohuoUserTopicNextPageUrlFromRoot(
        parseHtml(
          `${misleadingUser}<a href="/bbs/book_list_search.aspx?action=search&type=pub&key=7&page=11">下一页</a>`
        ),
        'https://www.yaohuo.me/bbs/book_list_search.aspx?action=search&type=pub&key=7&page=10',
        '7',
        1
      )
    ).toBe('https://www.yaohuo.me/bbs/book_list_search.aspx?action=search&type=pub&key=7&page=11');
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
    const response = new Response(`
      <form><input name="page" value="16" /></form>
      <div class="list-reply line1" id="floor-90" data-floor="90">
        <span class="retext">target reply</span>
        <span class="renick"><a href="/bbs/userinfo.aspx?touserid=1">alice</a></span>
      </div>
      <a href="/bbs/book_re.aspx?classid=177&amp;id=1560939&amp;page=17">下一页</a>
    `);
    Object.defineProperty(response, 'url', {
      value: 'https://www.yaohuo.me/bbs/book_re.aspx?classid=177&id=1560939&tofloor=90'
    });
    const yaohuoFetcher = vi.fn(async () => response);

    const result = await getYaohuoRepliesDirect({
      id: '1560939',
      categoryId: '177',
      order: 'oldest',
      position: { kind: 'target', target: { floor: 90 } },
      yaohuoFetcher
    });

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
    const response = new Response(`
      <div class="list-reply line1" id="floor-90" data-floor="90">
        <span class="retext">target reply</span>
        <span class="renick"><a href="/bbs/userinfo.aspx?touserid=1">alice</a></span>
      </div>
    `);
    Object.defineProperty(response, 'url', {
      value: 'https://www.yaohuo.me/bbs/book_re.aspx?classid=177&id=1560939&tofloor=90'
    });

    await expect(
      getYaohuoRepliesDirect({
        id: '1560939',
        categoryId: '177',
        order: 'oldest',
        position: { kind: 'target', target: { floor: 90 } },
        yaohuoFetcher: vi.fn(async () => response)
      })
    ).rejects.toThrow('妖火未确认目标楼层所在页');
  });

  it('renders a server-routed 妖火 edge window when the hinted first floor was deleted', async () => {
    const response = new Response(`
      <input name="replyPage" value="1" />
      <input name="loadedThroughPage" value="1" />
      ${Array.from({ length: 7 }, (_, index) => {
        const floor = index + 2;
        return `<div class="list-reply line1" data-floor="${floor}"><span class="retext">reply ${floor}</span><span class="renick">user-${floor}</span></div>`;
      }).join('')}
    `);
    Object.defineProperty(response, 'url', {
      value: 'https://www.yaohuo.me/bbs/book_re.aspx?id=1570569&classid=177&tofloor=1'
    });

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
    const response = new Response(`
      <input name="replyPage" value="1" />
      <div class="list-reply line1" data-floor="1">
        <span class="retext">first</span><span class="renick">alice</span>
      </div>
      <div class="line2"></div>
      <div class="list-reply line1" data-floor="3"><span class="retext"></span></div>
    `);
    Object.defineProperty(response, 'url', {
      value: 'https://www.yaohuo.me/bbs/book_re.aspx?id=1570569&classid=177&tofloor=1'
    });

    const result = await readFirstReplyWindow(response, 'oldest', 3);

    expect(result.items.map(({ floor, contentHtml }) => ({ floor, contentHtml }))).toEqual([
      { floor: 1, contentHtml: 'first' },
      { floor: undefined, contentHtml: '' },
      { floor: 3, contentHtml: '' }
    ]);
    expect(result).toMatchObject({ completeness: 'partial' });
  });

  it('rejects a 妖火 exact target that only matches a synthesized floor', async () => {
    const response = new Response(`
      <input name="replyPage" value="1" />
      <div class="list-reply line1"><span class="retext">reply without a floor marker</span></div>
    `);
    Object.defineProperty(response, 'url', {
      value: 'https://www.yaohuo.me/bbs/book_re.aspx?id=1570569&classid=177&tofloor=1'
    });

    await expect(
      getYaohuoRepliesDirect({
        id: '1570569',
        categoryId: '177',
        order: 'oldest',
        position: { kind: 'target', target: { floor: 1 } },
        yaohuoFetcher: vi.fn(async () => response)
      })
    ).rejects.toThrow('目标楼层未找到');
  });

  it('accepts a confirmed empty 妖火 oldest start when the authoritative count is zero', async () => {
    const response = new Response('<input name="replyPage" value="1" />');
    Object.defineProperty(response, 'url', {
      value: 'https://www.yaohuo.me/bbs/book_re.aspx?id=1570569&classid=177&tofloor=1'
    });

    await expect(readFirstReplyWindow(response, 'oldest', 0)).resolves.toMatchObject({
      items: [],
      completeness: 'complete',
      hasMore: false,
      nextPage: null
    });
  });

  it('rejects an explicit wrong 妖火 topic identity before projecting replies', async () => {
    const response = new Response(`
      <input name="replyPage" value="1" />
      <div class="list-reply line1" data-floor="1"><span class="retext">wrong topic reply</span></div>
    `);
    Object.defineProperty(response, 'url', {
      value: 'https://www.yaohuo.me/bbs/book_re.aspx?id=9999999&classid=177&page=1'
    });

    await expect(readFirstReplyWindow(response, 'newest', 1)).rejects.toThrow('主题身份不一致');
  });

  it('renders the confirmed newest 妖火 page when the reply hint becomes stale', async () => {
    const response = new Response(`
      <input name="replyPage" value="1" />
      ${Array.from({ length: 7 }, (_, index) => {
        const floor = index + 2;
        return `<div class="list-reply line1" data-floor="${floor}"><span class="retext">reply ${floor}</span><span class="renick">user-${floor}</span></div>`;
      }).join('')}
    `);
    Object.defineProperty(response, 'url', {
      value: 'https://www.yaohuo.me/bbs/book_re.aspx?id=1570569&classid=177&tofloor=7'
    });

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

  it('reads a confirmed ordinary 妖火 window when the caller reply count is stale zero', async () => {
    const response = new Response(`
      <input name="replyPage" value="1" />
      <div class="list-reply line1" data-floor="8">
        <span class="retext">still readable</span><span class="renick">alice</span>
      </div>
    `);
    Object.defineProperty(response, 'url', {
      value: 'https://www.yaohuo.me/bbs/book_re.aspx?id=1570569&classid=177&page=1'
    });

    const result = await readFirstReplyWindow(response, 'newest', 0);

    expect(result.items).toEqual([expect.objectContaining({ contentHtml: 'still readable', floor: 8 })]);
    expect(result).toMatchObject({ currentPage: 1, completeness: 'complete', totalCount: 8 });
  });

  it('fails closed on an empty 妖火 ordinary window without requesting a count refresh', async () => {
    const response = new Response('<input name="replyPage" value="1" />');
    Object.defineProperty(response, 'url', {
      value: 'https://www.yaohuo.me/bbs/book_re.aspx?id=1570569&classid=177&tofloor=1'
    });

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
    const requests: string[] = [];
    const yaohuoFetcher = vi.fn(async (input: string) => {
      requests.push(input);
      const url = new URL(input);
      const targetFloor = Number(url.searchParams.get('tofloor'));
      const page = targetFloor === 558 ? 1 : targetFloor === 1 ? 19 : Number(url.searchParams.get('page'));
      const firstFloor = page === 1 ? 529 : page === 2 ? 499 : page === 18 ? 18 : 1;
      const count = page === 19 ? 17 : 30;
      const rows = Array.from({ length: count }, (_, index) => {
        const floor = firstFloor + index;
        return `<div class="list-reply line1" data-floor="${floor}"><span class="retext">reply ${floor}</span><span class="renick">user-${floor}</span></div>`;
      }).join('');
      const response = new Response(
        `<input name="page" value="${page}" />${rows}<a href="/bbs/book_re.aspx?id=1560940&classid=177&page=${page + 1}">下一页</a>`
      );
      Object.defineProperty(response, 'url', { value: input });
      return response;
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
      requests.map(
        (request) => new URL(request).searchParams.get('tofloor') || new URL(request).searchParams.get('page')
      )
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
      const url = `https://www.yaohuo.me/bbs/book_re.aspx?id=1560939&classid=177&page=${page}`;
      const rows = floors
        .map(
          (floor) => `<div class="list-reply" data-floor="${floor}"><span class="retext">reply ${floor}</span></div>`
        )
        .join('');
      const response = new Response(
        `<input name="page" value="${page}" />${rows}${page === 1 ? '<a href="?id=1560939&classid=177&page=2">下一页</a>' : ''}`
      );
      Object.defineProperty(response, 'url', { value: url });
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
    const response = new Response(
      '<input name="page" value="19" /><div class="list-reply" data-floor="1"><span class="retext">one</span></div>' +
        '<div class="list-reply" data-floor="3"><span class="retext">three</span></div>'
    );
    Object.defineProperty(response, 'url', {
      value: 'https://www.yaohuo.me/bbs/book_re.aspx?id=1560939&classid=177&page=19'
    });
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
    const row =
      '<div class="list-reply line1" data-floor="558"><span class="retext">reply 558</span><span class="renick">user-558</span></div>';
    const wrongPageFetcher = vi.fn(async (input: string) => {
      const response = new Response(`<input name="page" value="2" />${row}`);
      Object.defineProperty(response, 'url', { value: input.replace('page=1', 'page=2') });
      return response;
    });
    const advancingFetcher = vi.fn(async (input: string) => {
      const response = new Response(
        `<input name="page" value="1" />${row}<div class="list-reply line1" data-floor="559"><span class="retext">reply 559</span><span class="renick">user-559</span></div>`
      );
      Object.defineProperty(response, 'url', { value: input });
      return response;
    });
    const staleCountFetcher = vi.fn(async (input: string) => {
      const response = new Response(
        '<input name="page" value="1" /><div class="list-reply line1" data-floor="557"><span class="retext">reply 557</span><span class="renick">user-557</span></div>'
      );
      Object.defineProperty(response, 'url', { value: input });
      return response;
    });
    const emptyFetcher = vi.fn(async (input: string) => {
      const response = new Response('<input name="page" value="1" />');
      Object.defineProperty(response, 'url', { value: input });
      return response;
    });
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
    expect(wrongPageFetcher.mock.calls[0]?.[0]).toContain('page=1');
    expect(advancingFetcher.mock.calls[0]?.[0]).toContain('page=1');
    expect(staleCountFetcher.mock.calls[0]?.[0]).toContain('page=1');
    expect(emptyFetcher.mock.calls[0]?.[0]).toContain('page=1');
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
    const response = new Response(html);
    Object.defineProperty(response, 'url', {
      value: `https://www.yaohuo.me/bbs/book_re.aspx?id=1560939&page=${page}`
    });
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

  it('keeps period-only yaohuo reply times parsed outside list cards', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-25T07:30:00+08:00'));
    try {
      const result = parseReplies(`
        <div class="line1">
          回复内容 <span class="retime">今天 午夜</span>
          <a href="/bbs/userinfo.aspx?touserid=1">bob</a>
        </div>
      `);

      expect(result.items[0].createdAt).toBe('2026-05-24T16:00:00.000Z');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps yaohuo replies without floor labels readable without inventing a floor', () => {
    const result = parseReplies(
      '<div class="line1">回复内容 <a href="/userinfo.aspx?touserid=1">bob</a> 05-20 10:01</div>',
      {
        page: 3,
        limit: 30
      }
    );

    expect(result.items[0]).toMatchObject({ author: 'bob', floor: undefined });
  });

  it('distinguishes Yaohuo Cloudflare blocks from ordinary Turnstile login pages', async () => {
    const url = 'https://www.yaohuo.me/waplogin.aspx?siteid=1000';
    const challenge = () =>
      new Response('<title>Just a moment...</title>', { status: 403, headers: { 'content-type': 'text/html' } });
    await expect(getYaohuoFeedDirect({ yaohuoFetcher: async () => challenge() })).rejects.toMatchObject({
      reason: 'cloudflare'
    });
    await expect(readYaohuoJsonResponse(challenge(), url, 'invalid')).rejects.toMatchObject({ reason: 'cloudflare' });
    const page = new Response(
      '<form name="login" method="post"><input id="logname" name="logname"><input id="password" name="logpass"><div class="cf-turnstile"></div></form>',
      { headers: { 'content-type': 'text/html' } }
    );
    Object.defineProperty(page, 'url', { value: url });
    await expect(getYaohuoFeedDirect({ yaohuoFetcher: async () => page })).rejects.toMatchObject({ reason: 'expired' });
  });

  it('surfaces yaohuo verification responses without clearing cookies', async () => {
    const yaohuoFetcher = vi.fn(
      async () =>
        new Response('<script>window.CAPTCHA_CONFIG={}</script>', {
          status: 200
        })
    );

    await expect(
      searchYaohuoDirect({
        query: '测试',
        yaohuoFetcher
      })
    ).rejects.toMatchObject({
      loginRequired: true,
      reason: 'verification'
    });
  });

  it('surfaces non-200 yaohuo verification pages as HTTP errors', async () => {
    const yaohuoFetcher = vi.fn(
      async () =>
        new Response('<script>window.CAPTCHA_CONFIG={}</script>', {
          status: 403
        })
    );

    await expect(
      getYaohuoFeedDirect({
        yaohuoFetcher
      })
    ).rejects.toMatchObject({
      message: 'HTTP 403',
      status: 403
    });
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
        const response = new Response(
          `<input name="page" value="10" /><div class="recontent"><div class="forum-container">${makeRows(lastPageFloors)}</div></div>`
        );
        Object.defineProperty(response, 'url', {
          value: 'https://www.yaohuo.me/bbs/book_re.aspx?id=1615469&classid=177&tofloor=1&page=10'
        });
        return response;
      }
      if (url.searchParams.get('page') === '2') {
        const response = new Response(
          `<input name="page" value="2" /><div class="recontent"><div class="forum-container">${makeRows(page2Floors)}</div></div><a href="/book_re.aspx?action=class&amp;siteid=1000&amp;classid=177&amp;id=1615469&amp;ot=0&amp;page=3">下一页</a>`
        );
        Object.defineProperty(response, 'url', {
          value: 'https://www.yaohuo.me/bbs/book_re.aspx?id=1615469&classid=177&page=2'
        });
        return response;
      }
      const response = new Response(
        `<input name="page" value="1" /><div class="recontent"><div class="forum-container">${makeRows(page1Floors)}</div></div><a href="/book_re.aspx?action=class&amp;siteid=1000&amp;classid=177&amp;id=1615469&amp;ot=0&amp;page=2">下一页</a>`
      );
      Object.defineProperty(response, 'url', {
        value: 'https://www.yaohuo.me/bbs/book_re.aspx?id=1615469&classid=177&page=1'
      });
      return response;
    });

    // Descending (倒序) start on page 1 -> must advance to page 2 via root-relative /book_re.aspx
    const descStart = await getYaohuoRepliesDirect({
      id: 'yaohuo:1615469',
      categoryId: '177',
      order: 'newest',
      position: { kind: 'start' },
      replyCount: 295,
      yaohuoFetcher
    });
    expect(descStart).toMatchObject({ currentPage: 1, hasMore: true, nextPage: 2, previousPage: null });
    expect(descStart.items[0]?.floor).toBe(295);

    // Descending (倒序) middle cursor page 2 -> must continue to page 3 and know newer page 1
    const descPage2 = await getYaohuoRepliesDirect({
      id: '1615469',
      categoryId: '177',
      order: 'newest',
      position: { kind: 'cursor', page: 2, offset: null },
      replyCount: 295,
      yaohuoFetcher
    });
    expect(descPage2).toMatchObject({ currentPage: 2, hasMore: true, nextPage: 3, previousPage: 1 });

    // Ascending (正序) start via tofloor=1 lands on last page 10 -> nextPage=9 (newer), previousPage=null
    const ascStart = await getYaohuoRepliesDirect({
      id: '1615469',
      categoryId: '177',
      order: 'oldest',
      position: { kind: 'start' },
      replyCount: 295,
      yaohuoFetcher
    });
    expect(ascStart).toMatchObject({ currentPage: 10, hasMore: true, nextPage: 9, previousPage: null });
    expect(ascStart.items[0]?.floor).toBe(1);

    // Ascending (正序) cursor on middle page 2 -> nextPage=1 (newer), previousPage=3 (older via /book_re.aspx)
    const ascPage2 = await getYaohuoRepliesDirect({
      id: '1615469',
      categoryId: '177',
      order: 'oldest',
      position: { kind: 'cursor', page: 2, offset: null },
      replyCount: 295,
      yaohuoFetcher
    });
    expect(ascPage2).toMatchObject({ currentPage: 2, hasMore: true, nextPage: 1, previousPage: 3 });

    // Last page (末页) in descending order -> stops cleanly with hasMore: false
    const descLast = await getYaohuoRepliesDirect({
      id: '1615469',
      categoryId: '177',
      order: 'newest',
      position: { kind: 'cursor', page: 10, offset: null },
      replyCount: 295,
      yaohuoFetcher
    });
    expect(descLast).toMatchObject({ currentPage: 10, hasMore: false, nextPage: null, previousPage: 9 });

    // Fallback page size is 30 (not 21): 25 total replies fits on page 1; 35 total with unrelated next link falls back to page 2
    const smallTotal = parseReplies(
      '<input name="getTotal" value="25" /><div class="line1" data-floor="25">row</div>',
      { page: 1, limit: 30 }
    );
    expect(smallTotal).toMatchObject({ hasMore: false, nextPage: null });
    const safeFallback = parseReplies(
      '<input name="getTotal" value="35" /><div class="line1" data-floor="35">row</div><a href="/book_re.aspx?id=999&classid=177&page=2">下一页</a>',
      {
        page: 1,
        limit: 30,
        acceptsNextPage: (href) => href.includes('id=1615469')
      }
    );
    expect(safeFallback).toMatchObject({ hasMore: true, nextPage: 2 });

    // Real live last-page quirk: page 17/17 still renders active "下一页" pointing to page=18;
    // when #1 is deleted (minFloor > 1), checking "第 17/17 页" must stop pagination without wrapping to page 1.
    const lastPageDeletedFloor1 = new Response(
      `<input name="page" value="17" /><div class="recontent"><div class="forum-container">${makeRows([30, 29, 2])}</div></div>` +
        `<div class="showpage">第 17/17 页，共 510 条</div>` +
        `<a href="book_re.aspx?action=class&amp;siteid=1000&amp;classid=177&amp;id=1615469&amp;ot=0&amp;page=18">下一页</a>`
    );
    Object.defineProperty(lastPageDeletedFloor1, 'url', {
      value: 'https://www.yaohuo.me/bbs/book_re.aspx?id=1615469&classid=177&page=17'
    });
    const descLastDeleted1 = await getYaohuoRepliesDirect({
      id: '1615469',
      categoryId: '177',
      order: 'newest',
      position: { kind: 'cursor', page: 17, offset: null },
      replyCount: 510,
      yaohuoFetcher: async () => lastPageDeletedFloor1
    });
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

  it('accepts apex https://yaohuo.me URLs and normalizes them to www.yaohuo.me', async () => {
    const {
      extractYaohuoTopicParts,
      extractYaohuoUserIdFromHref,
      isYaohuoRequestUrl,
      requireYaohuoRequestUrl,
      yaohuoBoardFromListLink
    } = await import('./protocol');

    expect(isYaohuoRequestUrl('https://yaohuo.me/bbs/book_view.aspx?id=1')).toBe(true);
    expect(requireYaohuoRequestUrl('https://yaohuo.me/bbs/book_view.aspx?id=1')).toBe(
      'https://www.yaohuo.me/bbs/book_view.aspx?id=1'
    );
    expect(extractYaohuoTopicParts('https://yaohuo.me/bbs-1615469.html')).toMatchObject({
      id: '1615469',
      url: 'https://www.yaohuo.me/bbs-1615469.html'
    });
    expect(extractYaohuoUserIdFromHref('https://yaohuo.me/bbs/userinfo.aspx?touserid=25933')).toBe('25933');
    expect(yaohuoBoardFromListLink('https://yaohuo.me/bbs/book_list.aspx?classid=177')).toBe('177');
    expect(isYaohuoRequestUrl('https://sub.yaohuo.me/bbs-1.html')).toBe(false);
  });

  it('requests /bbs/book_list_search.aspx directly on page 1 search and recognizes .modern-empty favorites', async () => {
    const searchFetcher = vi.fn(
      async (_url: string) =>
        new Response(
          '<div class="search-page"><ul class="post-items"><li class="post-item" data-id="123"><a class="topic-link post-title" href="/bbs-123.html">结果</a></li></ul></div>'
        )
    );
    await searchYaohuoDirect({ query: '测试', page: 1, yaohuoFetcher: searchFetcher });
    expect(new URL(searchFetcher.mock.calls[0]![0]).pathname).toBe('/bbs/book_list_search.aspx');

    const emptyFav = await getYaohuoFavoriteState({
      id: '456',
      title: '未收藏主题',
      yaohuoFetcher: async () => new Response('<title>收藏夹</title><div class="modern-empty"><p>空列表</p></div>')
    });
    expect(emptyFav).toEqual({ bookmarked: false });
  });

  it('does not fabricate lastReplyAt from opening createdAt and marks legacy .toupiao polls readonly', () => {
    const detail = parseYaohuoTopicHtml(
      `
      <div class="content">[标题] 妖火投票 (阅2) [时间] 2026-05-20 10:00</div>
      <div class="subtitle"><a href="/userinfo.aspx?touserid=1">alice</a></div>
      <div class="bbscontent"><!--listS--><p>body</p><!--listE--></div>
      <div class="toupiao">
        <a href="/bbs/book_view_toVote.aspx?vid=55">[投票] 选项 A (2)</a><br>
        <a href="/bbs/book_view_toVote.aspx?vid=56">[投票] 选项 B (5)</a>
      </div>
      <a href="/bbs/book_list.aspx?classid=177">妖火茶馆</a>
    `,
      { id: '123', url: 'https://www.yaohuo.me/bbs-123.html' }
    );
    expect(detail.createdAt).toBe('2026-05-20T02:00:00.000Z');
    expect(detail.lastReplyAt).toBeUndefined();
    expect(detail.polls?.[0]).toMatchObject({ id: 'yaohuo-123', readonly: true });
  });

  it('keeps user topic categoryId unknown instead of 0 and uses 15-per-page getTotal fallback', async () => {
    const { getYaohuoUserTopics } = await import('./user');
    const page1 =
      '<div class="search-page"><ul class="post-items">' +
      Array.from(
        { length: 15 },
        (_, index) =>
          `<li class="post-item" data-id="${1000 + index}"><a class="topic-link post-title" href="/bbs-${1000 + index}.html">主题 ${index + 1}</a></li>`
      ).join('') +
      '</ul><input name="getTotal" value="20" /></div>';
    const page2 =
      '<div class="search-page"><ul class="post-items">' +
      Array.from(
        { length: 5 },
        (_, index) =>
          `<li class="post-item" data-id="${2000 + index}"><a class="topic-link post-title" href="/bbs-${2000 + index}.html">第二页主题 ${index + 1}</a></li>`
      ).join('') +
      '</ul><input name="getTotal" value="20" /></div>';
    const fetcher = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/bbs/userinfo.aspx') {
        return new Response(
          '<div class="uinfo-page"><img class="uinfo-avatar-img" src="/album/upload/7.jpg"><div class="uinfo-nickname">火友</div>' +
            '<a href="/bbs/book_list_search.aspx?action=search&key=7&type=pub">帖子(20)</a></div>'
        );
      }
      if (url.searchParams.get('page') === '2') return new Response(page2);
      return new Response(page1);
    });
    const result = await getYaohuoUserTopics(
      {
        source: 'yaohuo',
        id: '7',
        username: '火友',
        displayName: '火友',
        url: 'https://www.yaohuo.me/bbs/userinfo.aspx?touserid=7'
      },
      { fetcher }
    );
    expect(result.topics).toHaveLength(20);
    expect(result.topics[0]?.categoryId).toBeUndefined();
    expect(result.hasMoreTopics).toBe(false);
  });

  it('marks an empty user topic list page as expected-empty instead of parse-empty without setting classId 0', async () => {
    const { getYaohuoUserTopics } = await import('./user');
    const { sourceDiagnosticSummary } = await import('@/platform/diagnostics/sourceDiagnosticSummary');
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
      {
        source: 'yaohuo',
        id: '7',
        username: 'alice',
        displayName: 'alice',
        url: 'https://www.yaohuo.me/bbs/userinfo.aspx?touserid=7'
      },
      { fetcher }
    );
    expect(result.topics).toEqual([]);
    expect(result.hasMoreTopics).toBe(false);
    expect(sourceDiagnosticSummary(result)).toMatchObject({
      isExpectedEmpty: true,
      isParseEmpty: false
    });
  });
});
