import { nodeSeekComment, encodeNodeSeekPayload, encodeNodeSeekPostData } from '../../../tests/helpers/nodeSeekPayload';
import { describe, expect, it, vi } from 'vitest';
import { nextNodeSeekListPage, optionalInteger, parseNodeSeekPageDocument } from './protocol';
import { parseHtmlTopics } from './feedParser';
import type { Fetcher } from '@/platform/network/request';
import { withHtmlDecodedInputBudget, withHtmlWorkBudget } from '../../../tests/helpers/htmlWorkBudget';
import { createTestTopic, testForumUser } from '../../../tests/helpers/topicFixtures';

describe('NodeSeek reader', () => {
  it.each([false, true])(
    'bounds missing poll reads and discards unstarted work on cancellation (cancel=%s)',
    async (cancel) => {
      const { getNodeSeekReplies } = await import('./reader');
      const controller = new AbortController();
      const ids = Array.from({ length: 18 }, (_, index) => String(index + 1));
      let active = 0;
      let peak = 0;
      const fetcher = vi.fn<Fetcher>(async () => {
        peak = Math.max(peak, ++active);
        await Promise.resolve();
        if (cancel) controller.abort();
        active--;
        return new Response('Unavailable', { status: 503 });
      });
      const result = getNodeSeekReplies('1', {
        fetcher,
        signal: controller.signal,
        order: 'oldest',
        position: { kind: 'start' },
        topicPage: {
          topicId: '1',
          order: 'oldest',
          pollIds: [...ids, ...ids],
          page: { items: [], hasMore: false, nextPage: null }
        }
      });
      if (cancel) await expect(result).rejects.toThrow();
      else expect((await result).nodeSeekPendingPollIds).toEqual(ids);
      expect(peak).toBeGreaterThan(0);
      expect(peak).toBeLessThanOrEqual(4);
      expect(fetcher).toHaveBeenCalledTimes(cancel ? peak : ids.length);
    }
  );

  it('keeps the first rendered body, author links and distinct next and last pages', async () => {
    const { getNodeSeekTopic, getNodeSeekReplies } = await import('./reader');
    const html =
      '<h1>Topic</h1><link rel="canonical" href="/post-52-1">' +
      '<div class="content-item"><article class="post-content">Opening</article></div>' +
      '<div class="comment-item" data-comment-id="2"><span class="floor-link">#1</span>' +
      '<a class="x&#32;author-name" href="/space/007">Alice</a>' +
      '<img.avatar></img.avatar><IMG CLASS="avatar" src="/a/../img/me.png?x=1">' +
      '<span CLASS="role-tag&#9;role-tag">VIP</span><time datetime="2026-01-02T00:00:00Z"></time>' +
      '<article class="reply-content">first</article><div class="comment-content">second</div></div>' +
      '<nav class="nsk-pager"><a href="/post-52-8">8</a><a href="/post-60-2">wrong topic</a></nav>' +
      '<a href="/post-52-3" rel="next">3</a>';
    const last =
      '<h1>Topic</h1><link rel="canonical" href="/post-52-8">' +
      '<div class="content-item" data-comment-id="72"><span class="floor-link">#71</span><article class="post-content">last</article></div>';
    const fetcher: Fetcher = async (input) => new Response(input.endsWith('/post-52-8') ? last : html);
    const topic = await getNodeSeekTopic('52', { fetcher });
    expect(topic.replyNextPage).toBe(3);
    expect(topic.lastReplyAt).toBeUndefined();
    expect(topic.replies[0]).toMatchObject({
      author: 'Alice',
      authorLevelLabel: 'VIP',
      authorUrl: 'https://www.nodeseek.com/space/007',
      authorAvatar: 'https://www.nodeseek.com/img/me.png?x=1',
      contentHtml: 'first'
    });
    const replies = await getNodeSeekReplies('52', { fetcher, order: 'newest', position: { kind: 'start' } });
    expect(replies).toMatchObject({ currentPage: 8, items: [{ floor: 71 }] });
  });

  it.each([
    { replyCount: 1, pager: false, expected: '2025-02-02T00:00:00.000Z' },
    { replyCount: 1, pager: true, expected: undefined },
    { replyCount: 2, pager: false, expected: undefined },
    { replyCount: undefined, pager: false, expected: undefined }
  ])(
    'uses the last reply without a page count only for a complete thread ($replyCount, pager $pager)',
    async ({ replyCount, pager, expected }) => {
      const { getNodeSeekTopic } = await import('./reader');
      const comments = [
        {
          commentId: 1,
          floorIndex: 0,
          poster: { name: 'op' },
          markdown: 'Opening',
          createdDate: '2025-02-01T00:00:00Z'
        },
        { commentId: 2, floorIndex: 1, poster: { name: 'bob' }, markdown: 'Reply', createdDate: '2025-02-02T00:00:00Z' }
      ];
      const payload = encodeNodeSeekPostData({ postId: 52, postPage: 1, title: 'Topic', replyCount, comments });
      const next = pager ? '<div class="nsk-pager"><a href="/post-52-2" rel="next">2</a></div>' : '';
      const result = await getNodeSeekTopic('52', {
        fetcher: async () => new Response('<script>' + payload + '</script>' + next)
      });
      expect(result.lastReplyAt).toBe(expected);
      expect(result.replyHasMore).toBe(pager);
    }
  );

  it('pauses before the ninth target page and continues the same comment without rereading prior pages', async () => {
    const { getNodeSeekReplies } = await import('./reader');
    const read: number[] = [];
    const fetcher = async (input: string) => {
      const page = Number(new URL(input).pathname.split('-').at(-1));
      read.push(page);
      const comments = [nodeSeekComment(1000 + page, 'bob', 'Reply ' + page, { floorIndex: 10 * (page - 1) + 1 })];
      if (page === 1) comments.unshift(nodeSeekComment(1, 'op', 'Opening', { floorIndex: 0 }));
      const payload = encodeNodeSeekPostData({
        postId: 52,
        postPage: page,
        postPageCount: 19,
        title: 'Topic',
        comments
      });
      return new Response('<script>' + payload + '</script>');
    };
    const load = (
      commentId: number,
      nodeSeekScan?: import('@/domain/forum/replySearchContinuation').NodeSeekReplySearchCursor
    ) =>
      getNodeSeekReplies('52', {
        fetcher,
        order: 'oldest',
        position: { kind: 'target', target: { commentId, pageHint: 12, ...(nodeSeekScan ? { nodeSeekScan } : {}) } }
      });
    const first = await load(1010).catch(
      (error: Error & { cursor?: import('@/domain/forum/replySearchContinuation').NodeSeekReplySearchCursor }) => error
    );
    expect(first).toMatchObject({
      cursor: { topicId: '52', commentId: 1010, nextPage: 8, lastPage: 19, seedPage: 12 }
    });
    expect(read).toEqual([12, 1, 2, 3, 4, 5, 6, 7]);
    if (!('cursor' in first) || !first.cursor) throw new Error('Expected continuation');
    await expect(load(1011, first.cursor)).rejects.toThrow('目标');
    expect(read).toHaveLength(8);
    const target = await load(1010, first.cursor);
    expect(read).toEqual([12, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(target.items[0]?.commentId).toBe(1010);

    read.length = 0;
    const missing = await load(1999).catch((error: typeof first) => error);
    if (!('cursor' in missing) || !missing.cursor) throw new Error('Expected missing-comment continuation');
    expect(read).toEqual([12, 1, 2, 3, 4, 5, 6, 7]);
    read.length = 0;
    const next = await load(1999, missing.cursor).catch((error: typeof first) => error);
    expect(next).toMatchObject({ cursor: { commentId: 1999, nextPage: 17 } });
    expect(read).toEqual([8, 9, 10, 11, 13, 14, 15, 16]);
    if (!('cursor' in next) || !next.cursor) throw new Error('Expected last segment');
    await expect(load(1999, next.cursor)).rejects.toThrow('目标评论未找到');
    expect(read.slice(8)).toEqual([17, 18, 19]);
  });
  it('preserves confirmed embedded fields when a rendered reply or topic omits them', async () => {
    const { mergeRenderedNodeSeekReply, mergeRenderedNodeSeekTopic } = await import('./topicParser');
    const reply = {
      id: '5',
      author: 'alice',
      contentHtml: '<p>body</p>',
      createdAt: '',
      authorId: '7',
      hot: true,
      pinned: true,
      isOp: true,
      signatureHtml: '<p>signature</p>'
    };
    const missing = {
      ...reply,
      authorId: undefined,
      hot: undefined,
      pinned: undefined,
      isOp: undefined,
      signatureHtml: undefined
    };
    expect(mergeRenderedNodeSeekReply(missing, reply)).toMatchObject(reply);
    const topic = {
      ...createTestTopic('nodeseek', '4', { title: 'topic', categoryId: 'daily' }),
      contentHtml: 'body',
      replies: []
    };
    expect(mergeRenderedNodeSeekTopic({ ...topic, categoryId: undefined }, topic).categoryId).toBe('daily');
  });
  it('keeps embedded signatures and excludes cross-page pinned copies when mixed rendered rows lack badges', async () => {
    const floors = [44, ...Array.from({ length: 10 }, (_, i) => i + 1)];
    const comment = (floor: number) => ({
      commentId: 100 + floor,
      floorIndex: floor,
      poster: { name: 'member' },
      markdown: 'body',
      ...(floor === 1 ? { signature: 'embedded **signature**' } : {}),
      ...(floor === 44 ? { pinned: true } : {})
    });
    const payload = encodeNodeSeekPostData({ postId: 42, title: 'Mixed', comments: [0, ...floors].map(comment) });
    const html =
      `<script>window.payload="${payload}"</script><a class="post-title" href="/post-42-1">Mixed</a>` +
      [0, ...floors]
        .map(
          (floor) =>
            `<div id="${floor}" class="content-item" data-comment-id="${100 + floor}"><a class="floor-link">#${floor}</a><a href="/space/1">member</a><article class="post-content">body ${floor}</article></div>`
        )
        .join('');
    const fetcher: Fetcher = async (url) => {
      const response = new Response(html);
      Object.defineProperty(response, 'url', { value: String(url) });
      return response;
    };
    const { getNodeSeekTopic, getNodeSeekReplies } = await import('./reader');
    const detail = await getNodeSeekTopic('42', { fetcher });
    expect(detail.replies.find((reply) => reply.floor === 1)?.signatureHtml).toContain('<strong>signature</strong>');
    const result = await getNodeSeekReplies('42', { fetcher, order: 'oldest', position: { kind: 'start' } });
    expect(result.items.map((reply) => reply.floor)).toEqual(floors.slice(1));
  });

  it('uses the embedded floor evidence under an opening shell and the origin page size for empty offsets', async () => {
    const { getNodeSeekReplies, getNodeSeekTopic } = await import('./reader');
    const fetcher: Fetcher = async (input) => {
      const page = String(input).endsWith('-2') ? 2 : 1;
      const floor = page === 2 ? 11 : 3;
      const comments = [
        nodeSeekComment(1, 'alice', '正文', { floorIndex: 0 }),
        nodeSeekComment(2, 'bob', '回复', { floorIndex: floor })
      ];
      const payload = encodeNodeSeekPostData({
        postId: 42,
        title: 'Topic',
        op: { name: 'alice' },
        postPage: page,
        postPageCount: page,
        comments
      });
      const shell =
        page === 1
          ? '<a class="post-title" href="/post-42-1">Topic</a><div class="op-main"><a href="/space/1">alice</a><article class="post-content">正文</article></div>'
          : '';
      const response = new Response('<script>' + payload + '</script>' + shell);
      Object.defineProperty(response, 'url', { value: String(input) });
      return response;
    };
    const detail = await getNodeSeekTopic('42', { fetcher });
    expect(detail.replies.map((reply) => reply.floor)).toEqual([3]);
    expect(detail.replyWatermark).toBe(3);
    const next = await getNodeSeekReplies('42', {
      fetcher,
      limit: 25,
      order: 'oldest',
      position: { kind: 'cursor', page: 2, offset: null }
    });
    expect(next.currentOffset).toBe(10);
  });
  it.each([30, 50])('retains every result from a %i-row native search page', async (count) => {
    const { searchNodeSeek } = await import('./reader');
    const rows = Array.from(
      { length: count },
      (_, index) => `<li class="post-list-item"><a href="/post-${index + 1}-1">Topic ${index + 1}</a></li>`
    );
    const result = await searchNodeSeek('topics', {
      authenticated: true,
      nodeSeekUserAgent: 'search-test',
      limit: 30,
      fetcher: async () => new Response(`<ul class="post-list">${rows.join('')}</ul>`)
    });
    expect(result.items.map((item) => item.id)).toEqual(Array.from({ length: count }, (_, index) => String(index + 1)));
    expect(result.nextPage).toBeNull();
  });

  it('requires the expected page number when identifying a search continuation', async () => {
    const { nextSearchPath } = await import('./feedParser');
    const { parseNodeSeekPageDocument } = await import('./protocol');
    const document = parseNodeSeekPageDocument(
      '<a href="/search?page=20">20</a><a rel="next" href="/search?page=1">Next</a>'
    );
    expect(nextSearchPath(document, 2)).toBeNull();
    expect(nextSearchPath(parseNodeSeekPageDocument('<a rel="next" href="?q=cache&amp;page=2">Next</a>'), 2)).toBe(
      '/search?q=cache&page=2'
    );
  });

  it('preserves an undated topic and its visible source time across list shapes', async () => {
    const { embeddedTopics, parseHtmlTopics } = await import('./feedParser');
    const { parseNodeSeekPageDocument } = await import('./protocol');
    const rendered = parseHtmlTopics(
      parseNodeSeekPageDocument(
        '<li class="post-list-item"><a href="/post-12-1">Topic</a><span class="info-last-comment-time"><time>2 天前</time></span></li>'
      )
    );
    const link = parseHtmlTopics(parseNodeSeekPageDocument('<main><a href="/post-12-1">Topic</a></main>'));
    const embedded = embeddedTopics({ posts: [{ postId: 12, title: 'Topic' }] });
    for (const [topic] of [rendered, link, embedded]) {
      expect(topic.createdAt).toBe('');
      expect(topic.lastReplyAt).toBeUndefined();
    }
    expect(rendered[0].displayTimeText).toBe('2 天前');
    const dated = parseHtmlTopics(
      parseNodeSeekPageDocument(
        '<li class="post-list-item"><a href="/post-13-1">Topic</a><span class="info-last-comment-time"><time>2025-02-01T00:00:00Z</time></span></li>'
      )
    );
    expect(dated[0].lastReplyAt).toBe('2025-02-01T00:00:00.000Z');
  });

  it('reads every distinct row in the current list when only some row classes change', async () => {
    const { parseHtmlTopics, parseNodeSeekSearchTopics } = await import('./feedParser');
    const { parseNodeSeekPageDocument } = await import('./protocol');
    const rows = Array.from(
      { length: 250 },
      (_, index) =>
        '<li class="' +
        (index % 2 ? 'redesigned' : 'post-list-item') +
        '"><a href="/post-' +
        (index + 1) +
        '-1">Topic ' +
        index +
        '</a></li>'
    ).join('');
    const outside = '<aside><ul class="post-list"><li><a href="/post-9999-1">Related</a></li></ul></aside>';
    const carousel =
      '<ul class="post-list topic-carousel-panel"><li class="post-list-item"><a href="/post-9998-1">轮播</a></li><div class="carousel-mask"></div></ul>';
    const page = parseNodeSeekPageDocument(
      carousel + outside + '<ul class="post-list">' + rows + '<li><a href="/post-1-2">same topic</a></li></ul>'
    );
    const ids = Array.from({ length: 250 }, (_, i) => String(i + 1));
    expect(parseHtmlTopics(page).map((item) => item.id)).toEqual(ids);
    expect(parseNodeSeekSearchTopics(page).items.map((item) => item.id)).toEqual(ids);
    expect(parseHtmlTopics(parseNodeSeekPageDocument('<ul class="post-list"></ul>' + outside))).toEqual([]);
    const renamed = parseNodeSeekPageDocument(carousel + outside + '<main><ul>' + rows + '</ul></main>');
    expect(parseHtmlTopics(renamed).map((item) => item.id)).toEqual(ids);
  });

  it('keeps an escaped permission example literal after reading a rendered feed row', async () => {
    const [
      { parseHtml },
      { nodeSeekAccessRequirementFromListRow, parseNodeSeekPageDocument },
      { parseNodeSeekSearchTopics }
    ] = await Promise.all([import('@/domain/forum/html'), import('./protocol'), import('./feedParser')]);
    const row = parseHtml('<div><a>sample</a><span>&amp;#30331;录后可查看</span></div>').querySelector('div')!;
    expect(nodeSeekAccessRequirementFromListRow(row, 'sample')).toBeUndefined();
    const restricted = parseHtml('<div><a>sample</a><span>登录后可查看</span></div>').querySelector('div')!;
    expect(nodeSeekAccessRequirementFromListRow(restricted, 'sample')?.type).toBe('login');
    const search = parseNodeSeekSearchTopics(
      parseNodeSeekPageDocument('<div><a href="/post-1-1">sample</a><span>&amp;#32; &lt;x&gt;</span></div>')
    );
    expect(search.items[0].excerpt).toContain('&#32; <x>');
  });
  it.each([128, 512])('reads deep rendered permissions without revisiting text (%i layers)', async (depth) => {
    const [
      { parseHtml },
      { nodeSeekAccessRequirementFromListRow, parseNodeSeekPageDocument, isNodeSeekChallengeResponse }
    ] = await Promise.all([import('@/domain/forum/html'), import('./protocol')]);
    const samples = [
      { body: `${'<span>'.repeat(depth)}${'&amp;'.repeat(depth)}&amp;#30331;录后可查看${'</span>'.repeat(depth)}` },
      {
        body: `${'<span>'.repeat(depth)}${'&amp;'.repeat(depth)}登录后可查看${'</span>'.repeat(depth)}`,
        type: 'login'
      },
      { body: `${'<span>&amp;ordinary'.repeat(depth)}tail${'</span>'.repeat(depth)}` }
    ];
    for (const { body, type } of samples) {
      const rowHtml = `<div><a>sample</a>${body}</div>`;
      const row = parseHtml(rowHtml).querySelector('div')!;
      const noticeHtml = `<title>Just a moment</title><form id="challenge-form"></form>${body.replaceAll('<span>', '<span class="notice">')}`;
      const document = parseNodeSeekPageDocument(noticeHtml);
      const checks = [
        {
          html: rowHtml,
          root: row,
          read: () => nodeSeekAccessRequirementFromListRow(row, 'sample')?.type,
          expected: type
        },
        {
          html: noticeHtml,
          root: document.root,
          read: () =>
            isNodeSeekChallengeResponse(
              { status: 200, headers: new Headers({ 'content-type': 'text/html' }) },
              noticeHtml,
              'https://www.nodeseek.com/post-42-1',
              document
            ),
          expected: type !== 'login'
        }
      ];
      for (const { html, root, read, expected } of checks) {
        const nativeExec = RegExp.prototype.exec;
        let regexInputWork = 0;
        const exec = vi.spyOn(RegExp.prototype, 'exec').mockImplementation(function (this: RegExp, input: string) {
          const cursor = this.global || this.sticky ? this.lastIndex : 0;
          const result = nativeExec.call(this, input);
          regexInputWork += Math.max(
            1,
            (this.global || this.sticky ? (result ? result.index + result[0].length : input.length) : input.length) -
              cursor
          );
          return result;
        });
        try {
          const { result } = withHtmlDecodedInputBudget(html.length * 2, () =>
            withHtmlWorkBudget(depth * 128 + 1000, () => read(), root)
          );
          expect(result.result).toBe(expected);
        } finally {
          exec.mockRestore();
        }
        // Cursor spans measure input scanned, not regex engine instructions or backtracking.
        expect(regexInputWork).toBeLessThanOrEqual(html.length * 32);
      }
    }
    const row = parseHtml(
      '<div><a>sample</a><span>登录后可查看</span><span>需要等级 Lv2 才能查看</span></div>'
    ).querySelector('div')!;
    expect(nodeSeekAccessRequirementFromListRow(row, 'sample')?.type).toBe('login');
    const split = parseHtml('<div><a>sample</a><span>登录后</span><span>可查看</span></div>').querySelector('div')!;
    expect(nodeSeekAccessRequirementFromListRow(split, 'sample')?.type).toBe('login');
    const title = 'ordinary'.repeat(20);
    const nested = parseHtml(`<div><a>${title}</a><span>需要${title}等级 Lv2 才能查看</span></div>`).querySelector(
      'div'
    )!;
    expect(nodeSeekAccessRequirementFromListRow(nested, title)?.type).toBe('level');
  });
  it.each([false, true])(
    'publishes a reply watermark only for a proven terminal window (has next: %s)',
    async (hasNext) => {
      const page = `<a class="post-title" href="/post-42-1">Watermark</a>
      <div class="content-item" data-comment-id="1"><a href="/space/1">alice</a><article class="post-content">opening</article></div>
      <li id="7" class="content-item" data-comment-id="2"><a href="/space/2">bob</a><a class="floor-link">#7</a><div class="post-content">reply</div></li>
      ${hasNext ? '<div class="nsk-pager"><a href="/post-42-2">2</a></div>' : ''}`;
      const fetcher = vi.fn<Fetcher>(async (input) => {
        const response = new Response(page);
        Object.defineProperty(response, 'url', { value: String(input) });
        return response;
      });
      const { getNodeSeekTopic, getNodeSeekReplies } = await import('./reader');
      const detail = await getNodeSeekTopic('42', { fetcher });
      expect(detail.replyWatermark).toBe(hasNext ? undefined : 7);
      const replies = await getNodeSeekReplies('42', { fetcher, order: 'oldest', position: { kind: 'start' } });
      expect(replies.replyWatermark).toBe(hasNext ? undefined : 7);
      expect(fetcher).toHaveBeenCalledTimes(2);
    }
  );
  it('refuses anonymous adapter search without a transport call', async () => {
    const fetcher = vi.fn<Fetcher>();
    const { searchNodeSeek } = await import('./reader');

    await expect(searchNodeSeek('Search', { fetcher })).rejects.toMatchObject({
      kind: 'login-required',
      source: 'nodeseek'
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('prepares nested pre code markup as code text through the production plan', async () => {
    const expectedCode = 'LAX.AN5.Pro.TINY\n1C2G\n20GB\n1T\n$88.88';
    const page = [
      '<html><head><title>Nested code topic</title></head><body>',
      '<a class="post-title" href="/post-879597-1">Nested code topic</a>',
      '<div class="content-item" data-comment-id="879597">',
      '<div class="author-info"><a class="author-name" href="/space/1">alice</a></div>',
      '<time datetime="2026-08-18T00:00:00.000Z"></time>',
      `<article class="post-content"><pre><code>${expectedCode}</code></pre></article>`,
      '</div></body></html>'
    ].join('');
    const fetcher = vi.fn<Fetcher>(async (input) => {
      const response = new Response(page, { headers: { 'content-type': 'text/html' } });
      Object.defineProperty(response, 'url', { value: String(input) });
      return response;
    });

    const [{ getNodeSeekTopic }, { requirePreparedForumContent }] = await Promise.all([
      import('./reader'),
      import('@/domain/forum/topicContentSplit')
    ]);
    const topic = await getNodeSeekTopic('879597', { fetcher });
    const plan = requirePreparedForumContent(topic.preparedContent, topic.contentHtml, {
      polls: topic.polls,
      role: 'opening',
      source: 'nodeseek',
      topicId: topic.id
    });

    expect(topic.contentHtml).toContain(`<pre><code>${expectedCode}</code></pre>`);
    expect(plan.rows).toHaveLength(1);
    expect(plan.rows[0]).toMatchObject({
      copyText: expectedCode,
      runs: [{ text: expectedCode }],
      text: expectedCode,
      type: 'codeBlock'
    });
  });

  it('assigns NodeSeek polls to their content owner and normalizes reply markers in place', async () => {
    const openingPollMarker = 'nsapp://vote?id=100';
    const replyPollMarker = 'nsapp://vote?id=200';
    const stardustMarker = 'nsapp://stardust-receive?member_id=42&ref_id=7&description=Pay&diff=5&onetime=false';
    const page = [
      '<html><head><title>Owned polls</title></head><body>',
      '<a class="post-title" href="/post-128-1">Owned polls</a>',
      '<div class="content-item" data-comment-id="1"><a href="/space/1">alice</a>',
      `<article class="post-content"><p>主题前 <a href="${openingPollMarker}">${openingPollMarker}</a> 主题后</p></article></div>`,
      '<li class="content-item" data-comment-id="2"><a href="/space/2">bob</a><span class="floor">1楼</span>',
      `<div class="post-content"><p>评论前 <a href="/jump/vote">${replyPollMarker}</a> 中间 `,
      `<a href="/jump/stardust">${stardustMarker}</a> 评论后</p></div></li>`,
      '<li class="content-item" data-comment-id="3"><a href="/space/3">carol</a><span class="floor">2楼</span>',
      `<div class="post-content"><p>重复引用 <a href="${replyPollMarker}">${replyPollMarker}</a></p></div></li>`,
      '</body></html>'
    ].join('');
    const fetcher = vi.fn<Fetcher>(async (input) => {
      const url = String(input);
      const pollId = url.match(/\/api\/vote\/info\/(\d+)/)?.[1];
      const response = new Response(
        pollId ? JSON.stringify({ id: pollId, items: [{ id: `${pollId}-a`, text: `选项 ${pollId}` }] }) : page,
        { headers: { 'content-type': pollId ? 'application/json' : 'text/html' } }
      );
      Object.defineProperty(response, 'url', { value: url });
      return response;
    });

    const [{ getNodeSeekTopic }, { requirePreparedForumContent }] = await Promise.all([
      import('./reader'),
      import('@/domain/forum/topicContentSplit')
    ]);
    const topic = await getNodeSeekTopic('128', { fetcher });
    const reply = topic.replies[0];
    const openingRows = requirePreparedForumContent(topic.preparedContent, topic.contentHtml, {
      polls: topic.polls,
      role: 'opening',
      source: 'nodeseek',
      topicId: topic.id
    }).rows;
    const replyRows = requirePreparedForumContent(reply.preparedContent, reply.contentHtml, {
      polls: reply.polls,
      role: 'reply',
      source: 'nodeseek'
    }).rows;

    expect(topic.polls?.map(({ id }) => id)).toEqual(['100']);
    expect(reply.polls?.map(({ id }) => id)).toEqual(['200']);
    expect(topic.replies[1]?.polls?.map(({ id }) => id)).toEqual(['200']);
    expect(openingRows.filter((row) => row.type === 'poll').map((row) => row.poll.id)).toEqual(['100']);
    expect(replyRows.map((row) => row.type)).toEqual(['richText', 'poll', 'richText']);
    expect(replyRows.some((row) => 'html' in row && row.html.includes('<forum-nodeseek-stardust'))).toBe(true);
    expect(reply.contentHtml).toContain('<forum-nodeseek-stardust member-id="42"');
    expect(reply.contentHtml).not.toContain('nsapp://');
    expect(fetcher.mock.calls.filter(([input]) => String(input).includes('/api/vote/info/100'))).toHaveLength(1);
    expect(fetcher.mock.calls.filter(([input]) => String(input).includes('/api/vote/info/200'))).toHaveLength(1);
  });

  it('leaves code and href-only vote markers inert without fetching fake polls', async () => {
    const codeMarker = 'nsapp://vote?id=99';
    const hrefOnlyMarker = 'nsapp://vote?id=100';
    const page = [
      '<html><head><title>Inert polls</title></head><body>',
      '<a class="post-title" href="/post-129-1">Inert polls</a>',
      '<div class="content-item" data-comment-id="1"><a href="/space/1">alice</a>',
      `<article class="post-content"><pre><code>${codeMarker}</code></pre>`,
      `<p><a href="${hrefOnlyMarker}">普通链接</a></p></article></div>`,
      '</body></html>'
    ].join('');
    const fetcher = vi.fn<Fetcher>(async (input) => {
      const response = new Response(page, { headers: { 'content-type': 'text/html' } });
      Object.defineProperty(response, 'url', { value: String(input) });
      return response;
    });

    const { getNodeSeekTopic } = await import('./reader');
    const topic = await getNodeSeekTopic('129', { fetcher });

    expect(fetcher.mock.calls.filter(([input]) => String(input).includes('/api/vote/info/'))).toHaveLength(0);
    expect(topic.polls).toBeUndefined();
    expect(topic.contentHtml).toContain(`<code>${codeMarker}</code>`);
    expect(topic.contentHtml).toContain('普通链接');
  });

  it('shares a resolved opening poll with replies and keeps failed reply markers at their own floors', async () => {
    const page = `<a class="post-title" href="/post-1-1">First</a>
      <div class="content-item" data-comment-id="1"><a href="/space/1">alice</a>
      <article class="post-content">Opening nsapp://vote?id=100</article></div>
      <li id="1" class="content-item" data-comment-id="2"><a class="floor-link">#1</a><a href="/space/2">bob</a>
      <article class="post-content">Shared nsapp://vote?id=100, unavailable nsapp://vote?id=200</article></li>
      <li id="2" class="content-item" data-comment-id="3"><a class="floor-link">#2</a><a href="/space/3">carol</a>
      <article class="post-content">Another nsapp://vote?id=201 and nsapp://vote?id=200</article></li>`;
    const fetcher = vi.fn<Fetcher>(async (input) => {
      const id = new URL(input).pathname.match(/\/info\/(\d+)$/)?.[1];
      if (!id) return new Response(page);
      if (id === '201') return new Response('Unavailable', { status: 503 });
      // A response to vote 200 that identifies vote 201 cannot supply either floor.
      return Response.json({ id: id === '200' ? '201' : id, items: [{ id: 'a', text: 'Option' }] });
    });
    const [
      { getNodeSeekTopic, getNodeSeekReplies, getNodeSeekLinkedPolls },
      { sourceDiagnosticSummary },
      { fillNodeSeekOpeningPolls, indexNodeSeekPolls }
    ] = await Promise.all([
      import('./reader'),
      import('@/platform/diagnostics/sourceDiagnosticSummary'),
      import('./topicParser')
    ]);
    const opening = await getNodeSeekTopic('1', { fetcher, deferPolls: true });
    expect(opening.pendingOpening).toEqual({ source: 'nodeseek', pollIds: ['100'] });
    expect(opening.nodeSeekReplyPollIds).toEqual(['200', '201']);
    expect(fetcher.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(['/post-1-1']);
    if (opening.pendingOpening?.source !== 'nodeseek') throw new Error('Expected a pending opening poll');
    const { polls } = await getNodeSeekLinkedPolls(opening.pendingOpening.pollIds, { fetcher });
    const topic = fillNodeSeekOpeningPolls(opening, indexNodeSeekPolls(polls));
    expect(topic.polls?.[0].id).toBe('100');
    expect(topic.replies[0].polls?.map(({ id }) => id)).toEqual(['100']);
    expect(fetcher.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(['/post-1-1', '/api/vote/info/100']);
    const replies = await getNodeSeekReplies('1', {
      fetcher,
      order: 'oldest',
      position: { kind: 'start' },
      topicPage: {
        topicId: '1',
        order: 'oldest',
        page: { items: topic.replies, hasMore: false, nextPage: null },
        pollIds: topic.nodeSeekReplyPollIds!
      }
    });
    expect(replies.items[0].polls?.map(({ id }) => id)).toEqual(['100']);
    expect(replies.items[0].contentHtml).toContain('nsapp://vote?id=200');
    expect(replies.items[1].polls).toBeUndefined();
    expect(replies.items[1].contentHtml).toContain('nsapp://vote?id=201');
    expect(sourceDiagnosticSummary(replies)?.partialErrorCount).toBe(2);
    expect(fetcher.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
      '/post-1-1',
      '/api/vote/info/100',
      '/api/vote/info/200',
      '/api/vote/info/201'
    ]);
    expect(replies.nodeSeekPendingPollIds).toEqual(['200', '201']);
    const recovered = await getNodeSeekReplies('1', {
      fetcher: async (url) =>
        Response.json({ id: new URL(url).pathname.split('/').at(-1), items: [{ id: 'a', text: 'Option' }] }),
      order: 'oldest',
      position: { kind: 'start' },
      topicPage: { topicId: '1', order: 'oldest', page: replies, pollIds: replies.nodeSeekPendingPollIds! }
    });
    expect(recovered.nodeSeekPendingPollIds).toBeUndefined();
    expect(sourceDiagnosticSummary(recovered)).toMatchObject({ partialErrorCount: 0, hasDegradation: false });
  });

  it('preserves verbatim entities and tags in plain text and Markdown NodeSeek summaries', async () => {
    const [{ embeddedTopics }, { parseNodeSeekUserReplies, parseNodeSeekUserTopics }, { normalizePostData }] =
      await Promise.all([import('./feedParser'), import('./userParser'), import('./topicParser')]);

    const feed = embeddedTopics({
      posts: [
        {
          postId: 701,
          title: 'Markdown summary',
          markdown: 'How to type &copy; &amp; &#128; and <tag> in Markdown'
        },
        {
          postId: 702,
          title: 'Plain content summary',
          content: 'Literal &copy; &amp;copy; &#x1F600 in content'
        }
      ]
    });
    expect(feed[0]?.excerpt).toBe('How to type &copy; &amp; &#128; and <tag> in Markdown');
    expect(feed[1]?.excerpt).toBe('Literal &copy; &amp;copy; &#x1F600 in content');

    const profile = { ...testForumUser('nodeseek', '7', 'alice'), displayName: 'alice' };
    const userTopics = parseNodeSeekUserTopics(
      profile,
      [{ post_id: 701, title: 'Topic', text: 'Literal &copy; &amp; &#128; summary' }],
      1
    );
    const userReplies = parseNodeSeekUserReplies(
      profile,
      [{ post_id: 701, title: 'Topic', floor_id: 2, text: 'Reply &copy; &amp; &#128; <raw>' }],
      1
    );
    expect(userTopics.topics[0]?.excerpt).toBe('Literal &copy; &amp; &#128; summary');
    expect(userReplies.replies?.[0]?.excerpt).toBe('Reply &copy; &amp; &#128; <raw>');

    const embeddedDetail = normalizePostData(
      {
        postId: 703,
        title: 'Embedded detail',
        comments: [{ commentId: 1, markdown: 'How to type &copy; and &#128; in Markdown' }]
      },
      '703',
      'https://www.nodeseek.com/post-703-1'
    );
    expect(embeddedDetail.excerpt).toBe('How to type &copy; and &#128; in Markdown');
  });
});

it('excludes sort links containing a topic id and respects abbreviated view counts', () => {
  expect(parseHtmlTopics(parseNodeSeekPageDocument('<a href="/search?q=post-123&sort=time">按时间</a>'))).toEqual([]);
  expect(
    parseHtmlTopics(
      parseNodeSeekPageDocument(
        '<li class="post-list-item"><div class="post-title"><a href="/post-56-1">主题</a></div><span class="info-views">1.2k</span></li>'
      )
    )[0]?.viewCount
  ).toBe(1200);
});

it('recognizes signed integers and ignores unrelated NodeSeek list page links', () => {
  expect(optionalInteger('-1')).toBe(-1);
  expect(
    nextNodeSeekListPage(parseNodeSeekPageDocument('<a href="https://example.org/page-850">其他网站</a>'))
  ).toBeNull();
});

describe('NodeSeek contract fixes (pre-fix regressions)', () => {
  it('does not treat topic access rank as reply floor in user list-comments (#10)', async () => {
    const { parseNodeSeekUserReplies } = await import('./userParser');
    const { sourceDiagnosticSummary } = await import('@/platform/diagnostics/sourceDiagnosticSummary');
    const profile = { ...testForumUser('nodeseek', '42', 'alice'), displayName: 'alice' };
    const result = parseNodeSeekUserReplies(
      profile,
      [
        { post_id: 901, title: 'Lv2 Topic', rank: 2, floor_id: 0, text: 'zero floor' },
        { post_id: 902, title: 'Private Topic', rank: 255, text: 'missing floor' },
        { post_id: 903, title: 'Normal Topic', rank: 1, floor_id: 18, text: 'real floor' }
      ],
      1
    );
    expect(result.replies?.[0]?.floor).toBeUndefined();
    expect(result.replies?.[1]?.floor).toBeUndefined();
    expect(result.replies?.[2]?.floor).toBe(18);
    expect(sourceDiagnosticSummary(result)?.missingFloorCount).toBe(2);
  });

  it('defaults category feeds to replyTime and preserves explicit sortBy across pagination (#22)', async () => {
    const { getNodeSeekFeed } = await import('./reader');
    const urls: string[] = [];
    const fetcher = vi.fn(async (input: string) => {
      urls.push(input);
      return new Response(
        '<ul class="post-list"><li class="post-list-item"><div class="post-title"><a href="/post-501-1">Tech Post</a></div><a href="/categories/tech">技术</a></li></ul><a href="/categories/tech/page-2?sortBy=replyTime">2</a>'
      );
    });
    const page1Default = await getNodeSeekFeed({ category: 'tech', fetcher });
    await getNodeSeekFeed({ category: 'tech', page: 2, fetcher });
    await getNodeSeekFeed({ category: 'tech', feedFilter: 'postTime', fetcher });
    await getNodeSeekFeed({ category: 'tech', page: 2, feedFilter: 'postTime', fetcher });
    await getNodeSeekFeed({ category: 'tech', page: 2, feedFilter: 'replyTime', fetcher });
    expect(page1Default.nextPage).toBe(2);
    expect(urls).toEqual([
      'https://www.nodeseek.com/categories/tech?sortBy=replyTime',
      'https://www.nodeseek.com/categories/tech/page-2?sortBy=replyTime',
      'https://www.nodeseek.com/categories/tech?sortBy=postTime',
      'https://www.nodeseek.com/categories/tech/page-2?sortBy=postTime',
      'https://www.nodeseek.com/categories/tech/page-2?sortBy=replyTime'
    ]);
  });

  it('gates own topic and reply canEdit on postData.locked unless current user is admin (#23)', async () => {
    const { getNodeSeekTopic, getNodeSeekReplies } = await import('./reader');
    const makeHtml = (isAdmin: number) => {
      const payload = encodeNodeSeekPayload({
        user: { member_id: 42, member_name: 'alice', isAdmin },
        postData: {
          postId: 601,
          postPage: 1,
          postPageCount: 1,
          title: 'Locked Topic',
          locked: 1,
          comments: [
            { commentId: 1001, floorIndex: 0, poster: { uid: 42, name: 'alice', isMe: true }, markdown: 'op' },
            { commentId: 1002, floorIndex: 1, poster: { uid: 42, name: 'alice', isMe: true }, markdown: 'reply' }
          ]
        }
      });
      return `<script>decode('${payload}')</script>`;
    };
    const nonAdminTopic = await getNodeSeekTopic('601', { fetcher: async () => new Response(makeHtml(0)) });
    expect(nonAdminTopic.closed).toBe(true);
    expect(nonAdminTopic.canEdit).toBe(false);
    expect(nonAdminTopic.replies[0]?.canEdit).toBe(false);
    const nonAdminReplies = await getNodeSeekReplies('601', {
      order: 'oldest',
      position: { kind: 'start' },
      fetcher: async () => new Response(makeHtml(0))
    });
    expect(nonAdminReplies.items[0]?.canEdit).toBe(false);

    const adminTopic = await getNodeSeekTopic('601', { fetcher: async () => new Response(makeHtml(1)) });
    expect(adminTopic.closed).toBe(true);
    expect(adminTopic.canEdit).toBe(true);
    expect(adminTopic.replies[0]?.canEdit).toBe(true);
  });

  it('reads nested results in feed and search while ignoring a carousel inside the list', async () => {
    const { getNodeSeekFeed, searchNodeSeek } = await import('./reader');
    const html = `<div class="post-list">
      <div class="topic-carousel-wrapper"><a href="/post-99-1">轮播</a></div>
      <ul>
        <li class="post-list-item"><a href="/post-11-1">第一条</a></li>
        <li class="post-list-item"><a href="/post-12-1">第二条</a></li>
      </ul>
    </div>`;
    const fetcher = async () => new Response(html);
    const feed = await getNodeSeekFeed({ fetcher });
    const search = await searchNodeSeek('测试', { authenticated: true, fetcher });
    expect(feed.items.map(({ id }) => id)).toEqual(['11', '12']);
    expect(search.items.map(({ id }) => id)).toEqual(['11', '12']);
  });

  it('preserves ISO createdAt on 0-reply rows in both NodeSeek feed and search (#21)', async () => {
    const { getNodeSeekFeed, searchNodeSeek } = await import('./reader');
    const html = `
      <ul class="post-list">
        <li class="post-list-item">
          <div class="post-title"><a href="/post-1113218-1">Fresh 0-reply topic</a></div>
          <span class="info-item info-comments-count" title="0 comments">0</span>
          <a href="/post-1113218-1" class="info-item info-last-comment-time">
            <time title="2026-12-07 19:31:22" datetime="2026-12-07T11:31:22.000Z">44s ago</time>
          </a>
        </li>
        <li class="post-list-item">
          <div class="post-title"><a href="/post-1113217-1">Replied topic</a></div>
          <span class="info-item info-comments-count" title="3 comments">3</span>
          <a href="/post-1113217-1#3" class="info-item info-last-comment-time">
            <time title="2026-12-07 19:30:00" datetime="2026-12-07T11:30:00.000Z">2m ago</time>
          </a>
        </li>
        <li class="post-list-item">
          <div class="post-title"><a href="/post-1113216-1">Undated 0-reply topic</a></div>
          <span class="info-item info-comments-count" title="0 comments">0</span>
          <a href="/post-1113216-1" class="info-item info-last-comment-time"><time>3 分钟前</time></a>
        </li>
      </ul>
    `;

    const feed = await getNodeSeekFeed({ fetcher: async () => new Response(html) });
    expect(feed.items[0]).toMatchObject({
      id: '1113218',
      replyCount: 0,
      createdAt: '2026-12-07T11:31:22.000Z',
      lastReplyAt: undefined,
      displayTimeText: undefined
    });
    expect(feed.items[1]).toMatchObject({
      id: '1113217',
      replyCount: 3,
      createdAt: '',
      lastReplyAt: '2026-12-07T11:30:00.000Z',
      displayTimeText: undefined
    });
    expect(feed.items[2]).toMatchObject({
      id: '1113216',
      replyCount: 0,
      createdAt: '',
      lastReplyAt: undefined,
      displayTimeText: '3 分钟前'
    });

    const search = await searchNodeSeek('fresh', {
      authenticated: true,
      nodeSeekUserAgent: 'search-test',
      fetcher: async () => new Response(html)
    });
    expect(search.items[0]).toMatchObject({
      id: '1113218',
      replyCount: 0,
      createdAt: '2026-12-07T11:31:22.000Z',
      lastReplyAt: undefined,
      displayTimeText: undefined
    });
    expect(search.items[1]).toMatchObject({
      id: '1113217',
      replyCount: 3,
      createdAt: '',
      lastReplyAt: '2026-12-07T11:30:00.000Z',
      displayTimeText: undefined
    });
  });

  it('prefers explicit embedded createdAt over a 0-reply row activity timestamp in both feed and search (#21)', async () => {
    const { getNodeSeekFeed, searchNodeSeek } = await import('./reader');
    const embeddedPayload = encodeNodeSeekPayload({
      posts: [
        {
          postId: 2001,
          titleText: 'Explicit createdAt topic',
          titleLink: '/post-2001-1',
          comments: 0,
          time: { createdDate: '2026-12-06T00:00:00.000Z' }
        },
        {
          postId: 2002,
          titleText: 'Missing embedded createdAt topic',
          titleLink: '/post-2002-1',
          comments: 0
        },
        {
          postId: 2099,
          titleText: 'Unrelated carousel topic not in search results',
          titleLink: '/post-2099-1',
          comments: 0,
          time: { createdDate: '2026-12-05T00:00:00.000Z' }
        }
      ]
    });
    const html = `
      <script>decode('${embeddedPayload}')</script>
      <ul class="post-list">
        <li class="post-list-item">
          <div class="post-title"><a href="/post-2002-1">Missing embedded createdAt topic</a></div>
          <span class="info-item info-comments-count" title="0 comments">0</span>
          <a href="/post-2002-1" class="info-item info-last-comment-time">
            <time datetime="2026-12-07T11:31:22.000Z">44s ago</time>
          </a>
        </li>
        <li class="post-list-item">
          <div class="post-title"><a href="/post-2001-1">Explicit createdAt topic</a></div>
          <span class="info-item info-comments-count" title="0 comments">0</span>
          <a href="/post-2001-1" class="info-item info-last-comment-time">
            <time datetime="2026-12-07T11:31:22.000Z">44s ago</time>
          </a>
        </li>
      </ul>
    `;

    const feed = await getNodeSeekFeed({ fetcher: async () => new Response(html) });
    expect(feed.items.map((item) => item.id)).toEqual(['2002', '2001']);
    expect(feed.items[0]).toMatchObject({
      id: '2002',
      replyCount: 0,
      createdAt: '2026-12-07T11:31:22.000Z',
      lastReplyAt: undefined,
      displayTimeText: undefined
    });
    expect(feed.items[1]).toMatchObject({
      id: '2001',
      replyCount: 0,
      createdAt: '2026-12-06T00:00:00.000Z',
      lastReplyAt: undefined,
      displayTimeText: undefined
    });

    const search = await searchNodeSeek('explicit', {
      authenticated: true,
      nodeSeekUserAgent: 'search-test',
      fetcher: async () => new Response(html)
    });
    expect(search.items.map((item) => item.id)).toEqual(['2002', '2001']);
    expect(search.items[0]).toMatchObject({
      id: '2002',
      replyCount: 0,
      createdAt: '2026-12-07T11:31:22.000Z',
      lastReplyAt: undefined,
      displayTimeText: undefined
    });
    expect(search.items[1]).toMatchObject({
      id: '2001',
      replyCount: 0,
      createdAt: '2026-12-06T00:00:00.000Z',
      lastReplyAt: undefined,
      displayTimeText: undefined
    });
  });
});
