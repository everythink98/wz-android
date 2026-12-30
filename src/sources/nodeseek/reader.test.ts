import { nodeSeekComment, encodeNodeSeekPayload, encodeNodeSeekPostData } from '../../../tests/helpers/nodeSeekPayload';
import { describe, expect, it, vi } from 'vitest';
import { parseHtml } from '@/domain/forum/html';
import { findReplyLocation } from '@/domain/forum/replyLocation';
import type { NodeSeekReplySearchCursor } from '@/domain/forum/replySearchContinuation';
import { requirePreparedForumContent } from '@/domain/forum/topicContentSplit';
import { sourceDiagnosticSummary } from '@/platform/diagnostics/sourceDiagnosticSummary';
import {
  isNodeSeekChallengeResponse,
  nextNodeSeekListPage,
  nodeSeekAccessRequirementFromListRow,
  optionalInteger,
  parseNodeSeekPageDocument
} from './protocol';
import { nextSearchPath, parseNodeSeekList, parseNodeSeekSearchTopics } from './feedParser';
import {
  getNodeSeekFeed,
  getNodeSeekLinkedPolls,
  getNodeSeekReplies,
  getNodeSeekTopic,
  searchNodeSeek
} from './reader';
import {
  fillNodeSeekOpeningPolls,
  fillNodeSeekReplyPolls,
  indexNodeSeekPolls,
  mergeRenderedNodeSeekReply,
  mergeRenderedNodeSeekTopic,
  normalizePostData
} from './topicParser';
import { parseNodeSeekUserReplies, parseNodeSeekUserTopics } from './userParser';
import { RequestCanceledError, type Fetcher } from '@/platform/network/request';
import { withHtmlDecodedInputBudget, withHtmlWorkBudget } from '../../../tests/helpers/htmlWorkBudget';
import { withResponseUrl } from '../../../tests/helpers/jsonResponse';
import { createTestReply, createTestTopic, testForumUser } from '../../../tests/helpers/topicFixtures';

describe('NodeSeek reader', () => {
  it('cancels the other in-flight NodeSeek polls when one transport is canceled (TOPIC-01)', async () => {
    const cancellation = new RequestCanceledError();
    const pending = Promise.withResolvers<Response>();
    const started = Promise.withResolvers<void>();
    const fetcher = vi.fn<Fetcher>(async (url) => {
      if (url.endsWith('/4')) started.resolve();
      if (url.endsWith('/1')) {
        await started.promise;
        throw cancellation;
      }
      return pending.promise;
    });
    try {
      const read = getNodeSeekLinkedPolls(['1', '2', '3', '4', '5'], { fetcher });
      await expect(read).rejects.toBeInstanceOf(RequestCanceledError);
      expect(fetcher).toHaveBeenCalledTimes(4);
      for (const [, init] of fetcher.mock.calls.slice(1)) expect(init?.signal?.aborted).toBe(true);
    } finally {
      pending.resolve(new Response('Unavailable', { status: 503 }));
    }
  });

  it.each(['canceled', 'challenge'] as const)(
    'stops the queued NodeSeek poll reads when one transport is interrupted (%s, TOPIC-01)',
    async (interruption) => {
      const ids = Array.from({ length: 18 }, (_, index) => String(index + 1));
      const fetcher = vi.fn<Fetcher>(async (input) => {
        if (input.endsWith('/1')) {
          if (interruption === 'canceled') throw new RequestCanceledError();
          return new Response('', { status: 403, headers: { 'cf-mitigated': 'challenge' } });
        }
        return new Response('Unavailable', { status: 503 });
      });
      const read = getNodeSeekReplies('1', {
        fetcher,
        order: 'oldest',
        position: { kind: 'start' },
        topicPage: {
          topicId: '1',
          order: 'oldest',
          pollIds: ids,
          page: { items: [], hasMore: false, nextPage: null }
        }
      });
      if (interruption === 'canceled') await expect(read).rejects.toBeInstanceOf(RequestCanceledError);
      else expect((await read).nodeSeekPendingPollIds).toEqual(ids);
      expect(fetcher.mock.calls.length).toBeLessThanOrEqual(4);
    }
  );

  it.each([false, true])(
    'bounds missing poll reads and discards unstarted work on cancellation (cancel=%s)',
    async (cancel) => {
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

  it.each([
    { postPageCount: 4, postPage: 1, expected: 4 },
    { postPageCount: '4', postPage: 1, expected: 4 },
    { postPageCount: 1, postPage: 1, expected: undefined },
    { postPageCount: undefined, postPage: 1, expected: undefined },
    { postPageCount: '4x', postPage: 1, expected: undefined },
    { postPageCount: -4, postPage: 1, expected: undefined },
    { postPageCount: 4, postPage: 2, expected: undefined }
  ])(
    'exposes only confirmed page counts without inferring a reply count ($postPageCount on page $postPage, TOPIC-03)',
    async ({ postPageCount, postPage, expected }) => {
      const payload = encodeNodeSeekPostData({
        postId: 52,
        title: 'Topic',
        postPage,
        postPageCount,
        comments: [nodeSeekComment(1, 'op', 'Opening')]
      });
      const pager = '<div class="nsk-pager"><a rel="next" href="/post-52-2">2</a><a href="/post-53-8">8</a></div>';
      const topic = await getNodeSeekTopic('52', {
        fetcher: async () => new Response('<script>' + payload + '</script>' + pager)
      });
      expect(topic.nodeSeekLastPage).toBe(expected);
      expect(topic.replyCount).toBeUndefined();
    }
  );

  it.each(['other topic', 'unconfirmed page', 'truncated page'] as const)(
    'reads the first page again if a notification supplied a different or incomplete window (%s, NOTIFY-02)',
    async (reason) => {
      const response = (postId: number, postPage?: number) => {
        const comments = [
          nodeSeekComment(1, 'op', 'Opening'),
          nodeSeekComment(2, 'alice', 'Reply one', { floorIndex: 1 }),
          nodeSeekComment(3, 'bob', 'Reply two', { floorIndex: 2 })
        ];
        const payload = encodeNodeSeekPostData({ postId, title: 'Topic', postPage, postPageCount: 1, comments });
        return new Response('<script>' + payload + '</script>');
      };
      const id = reason === 'other topic' ? 53 : 52;
      const initialTopic = await getNodeSeekTopic(String(id), {
        fetcher: async () => response(id, reason === 'unconfirmed page' ? undefined : 1),
        replyLimit: reason === 'truncated page' ? 1 : 10
      });
      const fetcher = vi.fn<Fetcher>(async () => response(52, 1));
      const page = await getNodeSeekReplies('52', {
        fetcher,
        initialTopic,
        order: 'oldest',
        position: { kind: 'target', target: { commentId: 3 } }
      });
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(page.items.map((reply) => reply.commentId)).toEqual([2, 3]);
    }
  );

  function embeddedReply(floorIndex?: number) {
    const comments = [nodeSeekComment(1, 'op', 'Opening'), nodeSeekComment(2, 'alice', 'Reply', { floorIndex })];
    const payload = encodeNodeSeekPostData({ postId: 52, title: 'Topic', postPage: 1, postPageCount: 1, comments });
    return '<script>' + payload + '</script>';
  }

  function renderedReply(floor?: number, identity = 'data-comment-id="2"') {
    return (
      '<h1>Topic</h1><link rel="canonical" href="/post-52-1">' +
      '<div class="content-item"><article class="post-content">Opening</article></div>' +
      '<div class="comment-item" ' +
      identity +
      '>' +
      (floor ? '<span class="floor-link">#' + floor + '</span>' : '') +
      '<article class="reply-content">Reply</article></div>'
    );
  }

  it.each(['embedded', 'rendered'])(
    'keeps %s inferred floors visible but locates only by id in cached and fetched replies (TOPIC-03, NOTIFY-02)',
    async (source) => {
      const html = source === 'embedded' ? embeddedReply() : renderedReply();
      const fetcher = vi.fn<Fetcher>(async () => new Response(html));
      const initialTopic = await getNodeSeekTopic('52', { fetcher });
      const load = (target: { floor?: number; commentId?: number }) =>
        getNodeSeekReplies('52', { fetcher, initialTopic, order: 'oldest', position: { kind: 'target', target } });
      await expect(load({ floor: 1 })).rejects.toThrow('目标楼层未找到');
      await expect(load({ commentId: 2 })).resolves.toMatchObject({ currentPage: 1, items: [{ commentId: 2 }] });
      expect(fetcher).toHaveBeenCalledTimes(1);
      const page = await getNodeSeekReplies('52', { fetcher, order: 'oldest', position: { kind: 'start' } });
      for (const replies of [initialTopic.replies, page.items]) {
        expect(replies[0]?.floor).toBe(1);
        expect(findReplyLocation(replies, { floor: 1 })).toBeUndefined();
        expect(findReplyLocation(replies, { commentId: 2 })).toBe(replies[0]);
      }
    }
  );

  it.each(['embedded', 'rendered'])(
    'accepts a confirmed %s floor when the other representation of that comment omits it (TOPIC-03)',
    async (source) => {
      const html = source === 'embedded' ? embeddedReply(3) + renderedReply() : embeddedReply() + renderedReply(3);
      const fetcher: Fetcher = async () => new Response(html);
      const topic = await getNodeSeekTopic('52', { fetcher });
      const page = await getNodeSeekReplies('52', {
        fetcher,
        order: 'oldest',
        position: { kind: 'target', target: { floor: 3 } }
      });
      for (const replies of [topic.replies, page.items]) {
        expect(findReplyLocation(replies, { floor: 3 })?.commentId).toBe(2);
      }
    }
  );

  it('does not attach an embedded id to an anonymous rendered reply by array position (TOPIC-03)', async () => {
    const fetcher: Fetcher = async () => new Response(embeddedReply() + renderedReply(1, ''));
    const topic = await getNodeSeekTopic('52', { fetcher });
    expect(topic.replies).toMatchObject([{ floor: 1, contentHtml: expect.stringContaining('Reply') }]);
    expect(findReplyLocation(topic.replies, { floor: 1 })).toBe(topic.replies[0]);
    expect(findReplyLocation(topic.replies, { commentId: 2 })).toBeUndefined();
  });

  it('checks all ten floors and ignores an off-page pinned copy when locating a comment (TOPIC-03, NOTIFY-02)', async () => {
    const read: number[] = [];
    const fetcher: Fetcher = async (input) => {
      const page = Number(new URL(input).pathname.split('-').at(-1));
      read.push(page);
      const pinned = nodeSeekComment(99, 'bob', 'Reply 21', { floorIndex: 21 });
      const comments =
        page === 1
          ? [
              nodeSeekComment(1, 'op', 'Opening'),
              { ...pinned, pinned: true },
              ...Array.from({ length: 10 }, (_, i) => nodeSeekComment(i + 2, 'alice', 'Reply', { floorIndex: i + 1 }))
            ]
          : [pinned];
      const payload = encodeNodeSeekPostData({
        postId: 52,
        title: 'Topic',
        postPage: page,
        postPageCount: 3,
        comments
      });
      return new Response('<script>' + payload + '</script>');
    };
    const tenth = await getNodeSeekReplies('52', {
      fetcher,
      order: 'oldest',
      position: { kind: 'target', target: { floor: 10 } }
    });
    expect(tenth.items.at(-1)).toMatchObject({ floor: 10, commentId: 11 });
    expect(tenth.nextPage).toBe(2);
    read.length = 0;
    const initialTopic = await getNodeSeekTopic('52', { fetcher });
    const exact = await getNodeSeekReplies('52', {
      fetcher,
      initialTopic,
      order: 'oldest',
      position: { kind: 'target', target: { commentId: 99 } }
    });
    expect(read).toEqual([1, 3]);
    expect(exact).toMatchObject({ currentPage: 3, items: [{ floor: 21, commentId: 99 }] });
  });

  it('checks every unvisited page after the tail probe even when comment ids are out of order (NOTIFY-02)', async () => {
    const read: number[] = [];
    const fetcher: Fetcher = async (input) => {
      const page = Number(new URL(input).pathname.split('-').at(-1));
      read.push(page);
      const commentId = page === 9 ? 2 : 1000 + page;
      const comments = [nodeSeekComment(commentId, 'bob', 'Reply ' + page, { floorIndex: 10 * (page - 1) + 1 })];
      if (page === 1) comments.unshift(nodeSeekComment(1, 'op', 'Opening'));
      const payload = encodeNodeSeekPostData({
        postId: 52,
        title: 'Topic',
        postPage: page,
        postPageCount: 10,
        comments
      });
      return new Response('<script>' + payload + '</script>');
    };
    for (const commentId of [2, 3]) {
      read.length = 0;
      const initialTopic = await getNodeSeekTopic('52', { fetcher });
      const load = (nodeSeekScan?: NodeSeekReplySearchCursor) =>
        getNodeSeekReplies('52', {
          fetcher,
          initialTopic: nodeSeekScan ? undefined : initialTopic,
          order: 'oldest',
          position: { kind: 'target', target: { commentId, nodeSeekScan } }
        });
      const first = await load().catch((error: Error & { cursor?: NodeSeekReplySearchCursor }) => error);
      expect(read).toEqual([1, 10, 2, 3, 4, 5, 6, 7]);
      if (!('cursor' in first) || !first.cursor) throw new Error('Expected continuation');
      expect(first.cursor).toMatchObject({ nextPage: 8, lastPage: 10, seedPage: 10 });
      if (commentId === 2) await expect(load(first.cursor)).resolves.toMatchObject({ currentPage: 9 });
      else await expect(load(first.cursor)).rejects.toThrow('目标评论未找到');
      expect(read.slice(8)).toEqual([8, 9]);
    }
  });

  it('pauses before the ninth target page and continues the same comment without rereading prior pages', async () => {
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
    const load = (commentId: number, nodeSeekScan?: NodeSeekReplySearchCursor) =>
      getNodeSeekReplies('52', {
        fetcher,
        order: 'oldest',
        position: { kind: 'target', target: { commentId, pageHint: 12, ...(nodeSeekScan ? { nodeSeekScan } : {}) } }
      });
    const first = await load(1010).catch((error: Error & { cursor?: NodeSeekReplySearchCursor }) => error);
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
  it('preserves confirmed embedded fields when a rendered reply or topic omits them', () => {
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
    const fetcher: Fetcher = async (url) => withResponseUrl(new Response(html), url);
    const detail = await getNodeSeekTopic('42', { fetcher });
    expect(detail.replies.find((reply) => reply.floor === 1)?.signatureHtml).toContain('<strong>signature</strong>');
    const result = await getNodeSeekReplies('42', { fetcher, order: 'oldest', position: { kind: 'start' } });
    expect(result.items.map((reply) => reply.floor)).toEqual(floors.slice(1));
  });

  it('uses the embedded floor evidence under an opening shell and the origin page size for empty offsets', async () => {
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
      return withResponseUrl(new Response('<script>' + payload + '</script>' + shell), input);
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

  it('requires the expected page number when identifying a search continuation', () => {
    const document = parseNodeSeekPageDocument(
      '<a href="/search?page=20">20</a><a rel="next" href="/search?page=1">Next</a>'
    );
    expect(nextSearchPath(document, 2)).toBeNull();
    expect(nextSearchPath(parseNodeSeekPageDocument('<a rel="next" href="?q=cache&amp;page=2">Next</a>'), 2)).toBe(
      '/search?q=cache&page=2'
    );
  });

  it('preserves an undated topic and its visible source time across list shapes', () => {
    const rendered = parseNodeSeekList(
      parseNodeSeekPageDocument(
        '<li class="post-list-item"><a href="/post-12-1">Topic</a><span class="info-last-comment-time"><time>2 天前</time></span></li>'
      ),
      'feed'
    ).items;
    const link = parseNodeSeekList(
      parseNodeSeekPageDocument('<main><a href="/post-12-1">Topic</a></main>'),
      'feed'
    ).items;
    const embedded = parseNodeSeekList(
      { ...parseNodeSeekPageDocument(''), embedded: { posts: [{ postId: 12, title: 'Topic' }] } },
      'feed'
    ).items;
    for (const [topic] of [rendered, link, embedded]) {
      expect(topic.createdAt).toBe('');
      expect(topic.lastReplyAt).toBeUndefined();
    }
    expect(rendered[0].displayTimeText).toBe('2 天前');
    const dated = parseNodeSeekList(
      parseNodeSeekPageDocument(
        '<li class="post-list-item"><a href="/post-13-1">Topic</a><span class="info-last-comment-time"><time>2025-02-01T00:00:00Z</time></span></li>'
      ),
      'feed'
    ).items;
    expect(dated[0].lastReplyAt).toBe('2025-02-01T00:00:00.000Z');
  });

  it('reads every distinct row in the current list when only some row classes change', () => {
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
    expect(parseNodeSeekList(page, 'feed').items.map((item) => item.id)).toEqual(ids);
    expect(parseNodeSeekSearchTopics(page).items.map((item) => item.id)).toEqual(ids);
    expect(parseNodeSeekList(parseNodeSeekPageDocument('<ul class="post-list"></ul>' + outside), 'feed').items).toEqual(
      []
    );
    const renamed = parseNodeSeekPageDocument(carousel + outside + '<main><ul>' + rows + '</ul></main>');
    expect(parseNodeSeekList(renamed, 'feed').items.map((item) => item.id)).toEqual(ids);
  });

  it('keeps an escaped permission example literal after reading a rendered feed row', () => {
    const row = parseHtml('<div><a>sample</a><span>&amp;#30331;录后可查看</span></div>').querySelector('div')!;
    expect(nodeSeekAccessRequirementFromListRow(row, 'sample')).toBeUndefined();
    const restricted = parseHtml('<div><a>sample</a><span>登录后可查看</span></div>').querySelector('div')!;
    expect(nodeSeekAccessRequirementFromListRow(restricted, 'sample')?.type).toBe('login');
    const search = parseNodeSeekSearchTopics(
      parseNodeSeekPageDocument('<div><a href="/post-1-1">sample</a><span>&amp;#32; &lt;x&gt;</span></div>')
    );
    expect(search.items[0].excerpt).toContain('&#32; <x>');
  });
  it.each([128, 512])('reads deep rendered permissions without revisiting text (%i layers)', (depth) => {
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
      const fetcher = vi.fn<Fetcher>(async (input) => withResponseUrl(new Response(page), input));
      const detail = await getNodeSeekTopic('42', { fetcher });
      expect(detail.replyWatermark).toBe(hasNext ? undefined : 7);
      const replies = await getNodeSeekReplies('42', { fetcher, order: 'oldest', position: { kind: 'start' } });
      expect(replies.replyWatermark).toBe(hasNext ? undefined : 7);
      expect(fetcher).toHaveBeenCalledTimes(2);
    }
  );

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
    const fetcher = vi.fn<Fetcher>(async (input) =>
      withResponseUrl(new Response(page, { headers: { 'content-type': 'text/html' } }), input)
    );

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
    const fetcher = vi.fn<Fetcher>(async (url) => {
      const pollId = url.match(/\/api\/vote\/info\/(\d+)/)?.[1];
      const response = new Response(
        pollId ? JSON.stringify({ id: pollId, items: [{ id: `${pollId}-a`, text: `选项 ${pollId}` }] }) : page,
        { headers: { 'content-type': pollId ? 'application/json' : 'text/html' } }
      );
      return withResponseUrl(response, url);
    });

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
    const fetcher = vi.fn<Fetcher>(async (input) =>
      withResponseUrl(new Response(page, { headers: { 'content-type': 'text/html' } }), input)
    );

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
    const opening = await getNodeSeekTopic('1', { fetcher, deferPolls: true });
    expect(opening.pendingOpening?.target).toEqual({ source: 'nodeseek', pollIds: ['100'] });
    expect(opening.nodeSeekReplyPollIds).toEqual(['200', '201']);
    expect(fetcher.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(['/post-1-1']);
    if (opening.pendingOpening?.target.source !== 'nodeseek') throw new Error('Expected a pending opening poll');
    const { polls } = await getNodeSeekLinkedPolls(opening.pendingOpening.target.pollIds, { fetcher });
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

  it('keeps local votes and appends deferred polls in link order only where still referenced (TOPIC-01)', () => {
    const voted = { id: '7', voted: true, options: [{ id: 'a', label: 'A', selected: true }] };
    const resolved = ['7', '8', '9'].map((id) => ({ id, options: [{ id: 'a', label: 'A' }] }));
    const byId = indexNodeSeekPolls(resolved);
    const unchanged = createTestReply(2, 'carol', '<p>Edited after requesting polls</p>');
    const topic = {
      ...createTestTopic('nodeseek', '42', {}),
      contentHtml: '<p>nsapp://vote?id=7 nsapp://vote?id=9 nsapp://vote?id=8 nsapp://vote?id=9</p>',
      polls: [voted],
      replies: [createTestReply(1, 'bob', 'nsapp://vote?id=8'), unchanged]
    };
    const filled = fillNodeSeekOpeningPolls(topic, byId);
    expect(filled.polls).toEqual([voted, resolved[2], resolved[1]]);
    expect(filled.polls?.[0]).toMatchObject({ voted: true, options: [{ selected: true }] });
    expect(filled.replies[0].polls).toEqual([resolved[1]]);
    expect(filled.replies[1]).toBe(unchanged);
    expect(fillNodeSeekOpeningPolls(filled, byId)).toBe(filled);
  });

  it.each([32, 128])('limits existing poll ID reads when filling %i new links in one reply', (count) => {
    let reads = 0;
    const options = [{ id: 'a', label: 'A' }];
    const polls = Array.from({ length: count }, (_, index) => ({
      get id() {
        reads++;
        return String(index + 1);
      },
      options
    }));
    const pending = Array.from({ length: count }, (_, index) => ({ id: String(count + index + 1), options }));
    const byId = indexNodeSeekPolls(pending);
    const unrelated = [{ ...createTestReply(1, 'bob', 'nsapp://vote?id=9999'), polls }];
    expect(fillNodeSeekReplyPolls(unrelated, byId)).toBe(unrelated);
    expect(reads).toBe(0);

    const contentHtml = pending.map(({ id }) => `<p>nsapp://vote?id=${id}</p>`).join('');
    const filled = fillNodeSeekReplyPolls([{ ...createTestReply(2, 'alice', contentHtml), polls }], byId);
    // Allow linear passes for both merging and rebuilding the rendered content.
    expect(reads).toBeLessThanOrEqual(10 * count);
    expect(filled[0].polls).toHaveLength(2 * count);
  });

  it('preserves verbatim entities and tags in plain text and Markdown NodeSeek summaries', () => {
    const feed = parseNodeSeekList(
      {
        ...parseNodeSeekPageDocument(''),
        embedded: {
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
        }
      },
      'feed'
    ).items;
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
    expect(userTopics.items[0]?.excerpt).toBe('Literal &copy; &amp; &#128; summary');
    expect(userReplies.items[0]?.excerpt).toBe('Reply &copy; &amp; &#128; <raw>');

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

it.each(['hello', '/post-13-1'])('preserves the topic identified by the search link path when q=%s', (query) => {
  const link = `<a href="/post-12-1?q=${query}">hello</a>`;
  for (const html of [link, '<ul class="post-list"><li class="post-list-item">' + link + '</li></ul>']) {
    const { items } = parseNodeSeekList(parseNodeSeekPageDocument(html), 'search');
    expect(items[0].id).toBe('12');
    expect(new URL(items[0].url).pathname).toBe('/post-12-1');
  }
});

it('excludes sort links containing a topic id and respects abbreviated view counts', () => {
  expect(
    parseNodeSeekList(parseNodeSeekPageDocument('<a href="/search?q=post-123&sort=time">按时间</a>'), 'feed').items
  ).toEqual([]);
  expect(
    parseNodeSeekList(
      parseNodeSeekPageDocument(
        '<li class="post-list-item"><div class="post-title"><a href="/post-56-1">主题</a></div><span class="info-views">1.2k</span></li>'
      ),
      'feed'
    ).items[0]?.viewCount
  ).toBe(1200);
});

it('recognizes signed integers and ignores unrelated NodeSeek list page links', () => {
  expect(optionalInteger('-1')).toBe(-1);
  expect(
    nextNodeSeekListPage(parseNodeSeekPageDocument('<a href="https://example.org/page-850">其他网站</a>'))
  ).toBeNull();
});

describe('NodeSeek contract fixes (pre-fix regressions)', () => {
  it('does not treat topic access rank as reply floor in user list-comments (#10)', () => {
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
    expect(result.items[0]?.floor).toBeUndefined();
    expect(result.items[1]?.floor).toBeUndefined();
    expect(result.items[2]?.floor).toBe(18);
    expect(sourceDiagnosticSummary(result)?.missingFloorCount).toBe(2);
  });

  it('defaults category feeds to replyTime and preserves explicit sortBy across pagination (#22)', async () => {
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

  function unansweredTopic(id: string, createdAt: string, displayTimeText?: string) {
    return { id, replyCount: 0, createdAt, lastReplyAt: undefined, displayTimeText };
  }

  it('preserves ISO createdAt on 0-reply rows in both NodeSeek feed and search (#21)', async () => {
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

    const fresh = unansweredTopic('1113218', '2026-12-07T11:31:22.000Z');
    const replied = {
      id: '1113217',
      replyCount: 3,
      createdAt: '',
      lastReplyAt: '2026-12-07T11:30:00.000Z',
      displayTimeText: undefined
    };
    const feed = await getNodeSeekFeed({ fetcher: async () => new Response(html) });
    expect(feed.items[0]).toMatchObject(fresh);
    expect(feed.items[1]).toMatchObject(replied);
    expect(feed.items[2]).toMatchObject(unansweredTopic('1113216', '', '3 分钟前'));

    const search = await searchNodeSeek('fresh', {
      authenticated: true,
      nodeSeekUserAgent: 'search-test',
      fetcher: async () => new Response(html)
    });
    expect(search.items[0]).toMatchObject(fresh);
    expect(search.items[1]).toMatchObject(replied);
  });

  it('prefers explicit embedded createdAt over a 0-reply row activity timestamp in both feed and search (#21)', async () => {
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

    const fallback = unansweredTopic('2002', '2026-12-07T11:31:22.000Z');
    const explicit = unansweredTopic('2001', '2026-12-06T00:00:00.000Z');
    const feed = await getNodeSeekFeed({ fetcher: async () => new Response(html) });
    expect(feed.items.map((item) => item.id)).toEqual(['2002', '2001']);
    expect(feed.items[0]).toMatchObject(fallback);
    expect(feed.items[1]).toMatchObject(explicit);

    const search = await searchNodeSeek('explicit', {
      authenticated: true,
      nodeSeekUserAgent: 'search-test',
      fetcher: async () => new Response(html)
    });
    expect(search.items.map((item) => item.id)).toEqual(['2002', '2001']);
    expect(search.items[0]).toMatchObject(fallback);
    expect(search.items[1]).toMatchObject(explicit);
  });
});
