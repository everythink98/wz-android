import {
  nodeSeekComment,
  encodeNodeSeekPayload,
  encodeNodeSeekPostData,
  nodeSeekRotatingTopic
} from '../../helpers/nodeSeekPayload';
import { captureDiagnosticEvents } from '../../helpers/diagnosticEvents';
import { jsonResponse } from '../../helpers/jsonResponse';
import { nodeSeekSearchRejectionHtml } from '../../fixtures/nodeSeekSearchEvidence';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getCategories, getFeed } from '@/sources/feedRead';
import { searchTopics } from '@/sources/searchRead';
import { getReplies, getTopic } from '@/sources/sourceRead';
import type { Fetcher } from '@/platform/network/request';
import { browserFetchIntentFromInit } from '@/platform/network/browserFetchIntent';
import { forumBrowserResponse } from '@/features/account/browserFetchQueue';
import { parseHtml, textContentFromHtml } from '@/domain/forum/html';
import * as contentSplit from '@/domain/forum/topicContentSplit';
import {
  getNodeSeekCurrentUserIdentity,
  getNodeSeekReplies,
  getNodeSeekTopic,
  getNodeSeekUserDetails,
  getNodeSeekUserTopics,
  getNodeSeekUserReplies,
  resolveNodeSeekUser
} from '@/sources/nodeseek/reader';
import { sourceDiagnosticSummary } from '@/platform/diagnostics/sourceDiagnosticSummary';
import { setDiagnosticWriter } from '@/platform/diagnostics/diagnostics';

const { emptySecureStore } = await vi.hoisted(() => import('../../helpers/storageMocks'));
vi.mock('expo-secure-store', emptySecureStore);

vi.mock('react-native', () => ({ NativeModules: {} }));

import {
  abortableHangingFetcher,
  htmlFetcher,
  html,
  htmlAt,
  routeFetcher,
  nodeSeekPayload,
  signedInGateway
} from './fixtures';
import { expectExcludes, expectIncludes } from '../../unit/checks';
import { textFetcher } from '../../helpers/textFetcher';

const nodeSeekTopicPayload = encodeNodeSeekPostData({
  postId: 101,
  title: 'NodeSeek topic',
  op: { name: 'alice' },
  category: { key: 'tech', name: '技术' },
  comments: [
    nodeSeekComment(1, 'alice', '正文 **内容**', { createdDate: '2026-05-20T00:00:00.000Z' }),
    nodeSeekComment(2, 'bob', '回复内容', { createdDate: '2026-05-20T00:01:00.000Z' })
  ]
});

const nodeSeekReplyPagePayload = encodeNodeSeekPostData({
  postId: 101,
  title: 'NodeSeek topic',
  comments: [nodeSeekComment(2, 'bob', '回复内容', { createdDate: '2026-05-20T00:01:00.000Z' })]
});

type NodeSeekReplyOptions = Parameters<typeof getNodeSeekReplies>[1];

function readNodeSeekPage(
  id: string,
  options: Omit<NodeSeekReplyOptions, 'position'> & { position?: NodeSeekReplyOptions['position'] }
) {
  return getNodeSeekReplies(id, { limit: 10, position: { kind: 'start' }, ...options });
}

function floorRange(start: number, count: number) {
  return Array.from({ length: count }, (_, index) => start + index);
}

function replyRows(floors: number[], idBase: number) {
  return floors
    .map(
      (floor) => `
                <li id="${floor}" data-comment-id="${idBase + floor}" class="content-item">
                  <a class="floor-link">#${floor}</a>
                  <a href="/space/${floor}" class="author-name">user-${floor}</a>
                  <article class="post-content"><p>reply ${floor}</p></article>
                </li>
              `
    )
    .join('');
}

function postListHtml(items: string, trailing = '') {
  return `<ul class="post-list">${items}</ul>${trailing}`;
}

function searchRowHtml(id: number, title: string, infoHtml = '<time datetime="2026-05-21T00:00:00.000Z"></time>') {
  return `<li class="post-list-item"><div class="post-title"><a href="/post-${id}-1">${title}</a></div><div class="post-info">${infoHtml}</div></li>`;
}

function searchNodeSeek(
  query: string,
  fetcher: Parameters<typeof searchTopics>[0]['fetcher'],
  extra: Partial<Parameters<typeof searchTopics>[0]> = {}
) {
  return searchTopics({ source: 'nodeseek', query, fetcher, nodeSeekAuthenticated: true, ...extra });
}

function htmlShell(body: string, head = '<title>NodeSeek</title>') {
  return `<html><head>${head}</head><body>${body}</body></html>`;
}

function memberStatsRoute(id: number, name: string, { nPost, nComment }: { nPost: number; nComment: number }) {
  return [
    '/api/account/getInfo/' + id,
    jsonResponse({ success: true, detail: { member_id: id, member_name: name, nPost, nComment } })
  ] as const;
}

function pollTopicPayload(title: string, markdown: string) {
  return encodeNodeSeekPostData({
    postId: 759903,
    title,
    op: { name: 'alice' },
    comments: [nodeSeekComment(10, 'alice', markdown, { createdDate: '2026-06-03T00:00:00.000Z' })]
  });
}

function nodeSeekStaleCountPage(page: 1 | 2) {
  const floors = page === 1 ? Array.from({ length: 10 }, (_, index) => index + 1) : [11, 12, 13, 14];
  const comments = [
    ...(page === 1
      ? [nodeSeekComment(11739860, 'op', 'opening post', { floorIndex: 0, createdDate: '2026-08-06T13:49:00.000Z' })]
      : []),
    ...floors.map((floor) =>
      nodeSeekComment(11739860 + floor, `user-${floor}`, `reply ${floor}`, {
        floorIndex: floor,
        createdDate: `2026-08-06T14:${String(floor).padStart(2, '0')}:00.000Z`
      })
    )
  ];
  const payload = encodeNodeSeekPostData({
    postId: 861053,
    postPage: page,
    postPageCount: 2,
    title: 'NodeSeek topic',
    op: { name: 'op' },
    comments
  });
  return htmlAt(
    `
      <script>${payload}</script>
      <a class="post-title" href="/post-861053-${page}">NodeSeek topic</a>
      <div class="nsk-pager" role="navigation" aria-label="pagination">
        ${page === 1 ? '<a href="/post-861053-2" rel="next">2</a>' : '<a href="/post-861053-1" rel="prev">1</a>'}
      </div>
    `,
    `https://www.nodeseek.com/post-861053-${page}`
  );
}

function topicPages(topicId: number, respond: (page: number) => Response, requestedPages: number[] = []) {
  const fetcher = vi.fn(async (input: string) => {
    const url = new URL(input);
    const match = /^\/post-(\d+)-([1-9]\d*)$/.exec(url.pathname);
    if (url.origin !== 'https://www.nodeseek.com' || match?.[1] !== String(topicId))
      throw new Error('Unexpected topic request: ' + input);
    const page = Number(match[2]);
    requestedPages.push(page);
    return respond(page);
  });
  return { requestedPages, fetcher };
}

function staleCountReader() {
  return topicPages(861053, (page) => nodeSeekStaleCountPage(page as 1 | 2));
}

async function readTailAndOlder(id: string, fetcher: NodeSeekReplyOptions['fetcher'], replyCount: number) {
  const options = { fetcher, order: 'newest' as const, replyCount };
  const tail = await readNodeSeekPage(id, options);
  const older = await readNodeSeekPage(id, {
    ...options,
    position: { kind: 'cursor', page: tail.nextPage!, offset: tail.nextOffset ?? null }
  });
  return { tail, older };
}

describe('Android local sources', () => {
  it('restores protected email text in NodeSeek initial and cursor replies', async () => {
    const fetcher = vi.fn(async () =>
      htmlAt(
        `<a class="post-title" href="/post-912680-1">Email example</a>
         <div id="0" data-comment-id="51000" class="content-item"><a class="author-name" href="/space/1">op</a><article class="post-content"><p>Opening</p></article></div>
         <li id="1" data-comment-id="51001" class="content-item"><a class="floor-link">#1</a><a class="author-name" href="/space/2">reader</a><article class="post-content"><p><a href="/cdn-cgi/l/email-protection" class="__cf_email__" data-cfemail="4230272326273002273a232f322e276c212d2f">[email&nbsp;protected]</a><br>谢谢</p></article></li>`,
        'https://www.nodeseek.com/post-912680-1'
      )
    );
    const topic = await getTopic({ source: 'nodeseek', id: '912680', fetcher });
    const replies = await getReplies({
      source: 'nodeseek',
      id: '912680',
      order: 'oldest',
      position: { kind: 'cursor', page: 1, offset: 0 },
      fetcher
    });

    for (const reply of [topic.replies[0], replies.items[0]]) {
      expect(textContentFromHtml(reply.contentHtml)).toBe('reader@example.com 谢谢');
      expect(reply.contentHtml).not.toMatch(/data-cfemail|email-protection|__cf_email__/);
      expect(reply.preparedContent?.contentHtml).toBe(reply.contentHtml);
    }
  });

  afterEach(() => {
    setDiagnosticWriter(null);
  });

  it('reads NodeSeek feed, categories, topic, replies, and search without project server endpoints', async () => {
    const fetcher = routeFetcher([
      ['/post-101-2', (input) => htmlAt(`<script>${nodeSeekReplyPagePayload}</script>`, input)],
      ['/post-101-1', html(`<script>${nodeSeekTopicPayload}</script>`)],
      [/.*/, html(`<script>${nodeSeekPayload}</script><a href="/categories/TECH">重复</a>`)]
    ]);

    const feed = await getFeed({ source: 'nodeseek', fetcher });
    const categories = await getCategories({ source: 'nodeseek', fetcher });
    const topic = await getTopic({ source: 'nodeseek', id: '101', fetcher });
    const replies = await getReplies({
      source: 'nodeseek',
      id: '101',
      order: 'oldest',
      position: { kind: 'cursor', page: 2, offset: 0 },
      fetcher
    });
    const search = await searchTopics({ source: 'nodeseek', query: 'NodeSeek', fetcher, nodeSeekAuthenticated: true });

    expect(feed.items[0]).toMatchObject({ source: 'nodeseek', id: '101', categoryId: 'tech' });
    expect(categories.items).toEqual([{ source: 'nodeseek', id: 'tech', name: '技术' }]);
    for (const [url, init] of fetcher.mock.calls) {
      if (String(url).includes('/post-101-')) {
        expect(browserFetchIntentFromInit(init)).toEqual({ owner: 'topic', priority: 'foreground' });
      }
    }
    expect(topic.contentHtml).toContain('<strong>内容</strong>');
    expect(topic.lastReplyAt).toBeUndefined();
    expect(replies.items[0]).toMatchObject({ author: 'bob', floor: 1 });
    expect(search.items[0].id).toBe('101');
    expect(fetcher.mock.calls.map(([input]) => String(input))).toEqual([
      'https://www.nodeseek.com/?sortBy=postTime',
      'https://www.nodeseek.com/',
      'https://www.nodeseek.com/post-101-1',
      'https://www.nodeseek.com/post-101-2',
      'https://www.nodeseek.com/search?q=NodeSeek'
    ]);
  });

  it('reads a distant NodeSeek floor from one exact page window', async () => {
    const payload = (floor: number) =>
      encodeNodeSeekPostData({
        postId: 999,
        title: 'Anchored topic',
        comments: [
          nodeSeekComment(floor, floor === 155 ? 'target' : 'next', `reply ${floor}`, {
            floorIndex: floor,
            createdDate: '2026-08-05T00:00:00.000Z'
          })
        ]
      });
    const { fetcher, requestedPages } = topicPages(999, (page) => {
      return htmlAt(
        `<script>${payload(page === 16 ? 155 : 165)}</script>
        <div class="nsk-pager" role="navigation" aria-label="pagination">
          <a href="/post-999-${page + 1}" rel="next">下一页</a>
        </div>`,
        'https://www.nodeseek.com/post-999-' + page
      );
    });

    const replies = await getReplies({
      source: 'nodeseek',
      id: '999',
      order: 'oldest',
      position: { kind: 'target', target: { floor: 155, pageHint: 16 } },
      limit: 10,
      fillPages: true,
      fetcher
    });
    const repliesWithoutHint = await getReplies({
      source: 'nodeseek',
      id: '999',
      order: 'oldest',
      position: { kind: 'target', target: { floor: 155 } },
      limit: 10,
      fillPages: true,
      fetcher
    });
    const next = await getReplies({
      source: 'nodeseek',
      id: '999',
      order: 'oldest',
      position: { kind: 'cursor', page: replies.nextPage!, offset: replies.nextOffset ?? null },
      limit: 30,
      fetcher
    });

    expect(requestedPages).toEqual([16, 16, 17]);
    expect(replies).toMatchObject({
      currentPage: 16,
      currentOffset: 150,
      previousPage: 15,
      previousOffset: 140,
      nextPage: 17,
      nextOffset: 160
    });
    expect(replies.items).toContainEqual(expect.objectContaining({ floor: 155, commentId: 155 }));
    expect(repliesWithoutHint).toMatchObject({ currentPage: 16, currentOffset: 150 });
    expect(next).toMatchObject({ currentPage: 17, currentOffset: 160, nextPage: 18, nextOffset: 170 });
  });

  it('keeps commentId authoritative when the NodeSeek floor is missing or wrong', async () => {
    const payload = (page: number) =>
      encodeNodeSeekPostData({
        postId: 999,
        postPage: page,
        postPageCount: 3,
        title: 'Comment identity topic',
        replyCount: 30,
        comments:
          page === 1
            ? [
                nodeSeekComment(1, 'author', 'opening', { floorIndex: 0, createdDate: '2026-08-05T00:00:00.000Z' }),
                nodeSeekComment(11, 'decoy-1', 'decoy 1', { floorIndex: 5, createdDate: '2026-08-05T00:01:00.000Z' })
              ]
            : [
                nodeSeekComment(
                  page === 3 ? 31 : 21,
                  page === 3 ? 'target' : 'decoy-2',
                  page === 3 ? 'target reply' : 'decoy 2',
                  { floorIndex: page === 3 ? 25 : 15, createdDate: '2026-08-05T00:02:00.000Z' }
                )
              ]
      });
    const { fetcher, requestedPages } = topicPages(999, (page) => {
      return htmlAt(
        `<script>${payload(page)}</script>${page < 3 ? `<a href="/post-999-${page + 1}">下一页</a>` : ''}`,
        `https://www.nodeseek.com/post-999-${page}`
      );
    });
    const load = (targetReply: { commentId: number; floor?: number }) =>
      getReplies({
        source: 'nodeseek',
        id: '999',
        order: 'oldest',
        position: { kind: 'target', target: targetReply },
        replyCount: 30,
        limit: 30,
        fetcher
      });

    const withoutFloor = await load({ commentId: 31 });
    expect(withoutFloor).toMatchObject({ currentPage: 3, items: [expect.objectContaining({ commentId: 31 })] });
    expect(requestedPages).toEqual([1, 2, 3]);

    requestedPages.length = 0;
    const wrongFloor = await load({ commentId: 31, floor: 15 });
    expect(wrongFloor).toMatchObject({ currentPage: 3, items: [expect.objectContaining({ commentId: 31 })] });
    expect(requestedPages).toEqual([2, 1, 3]);
  });

  it('converts NodeSeek Bilibili image syntax into embeddable player HTML', async () => {
    const payload = encodeNodeSeekPostData({
      postId: 102,
      title: 'NodeSeek video topic',
      op: { name: 'alice' },
      comments: [
        nodeSeekComment(1, 'alice', '![image](https://www.bilibili.com/video/BV1GUdgBdESz/?p=2)', {
          createdDate: '2026-05-20T00:00:00.000Z'
        })
      ]
    });
    const fetcher = vi.fn(async () => html(`<script>${payload}</script>`));

    const topic = await getNodeSeekTopic('102', { fetcher });

    expect(topic.contentHtml).toContain('<iframe');
    expect(topic.contentHtml).toContain('https://player.bilibili.com/player.html?bvid=BV1GUdgBdESz&amp;p=2');
    expect(topic.contentHtml).not.toContain('<img');
  });

  it('only marks the topics pinned by the current NodeSeek list', async () => {
    const row = (id: number, category: string, title: string, pinned = false) => `
      <li class="post-list-item">
        <div class="post-title"><a href="/post-${id}-1">${title}</a>${
          pinned
            ? '<span title="置顶"><svg class="iconpark-icon pined circle-icon"><use href="#pin" /></svg></span>'
            : ''
        }</div>
        <a href="/categories/${category}">${category}</a>
      </li>`;
    const fetcher = routeFetcher([
      ['/categories/promotion/page-2?', html(row(302, 'promotion', '下一页主题'))],
      ['/categories/promotion?', html(row(200, 'promotion', '推广版规', true) + row(201, 'promotion', '【置顶】活动'))],
      ['/categories/daily?', html(row(300, 'daily', '日常版规', true))],
      ['/?sortBy=', html(row(200, 'promotion', '普通展示的推广版规') + row(301, 'tech', '首页公告', true))]
    ]);
    const listings = await Promise.all(
      [
        { category: 'promotion', page: 1 },
        { category: 'daily', page: 1 },
        { page: 1 },
        { category: 'promotion', page: 2 }
      ].map((entry) => getFeed({ source: 'nodeseek', ...entry, fetcher }))
    );
    expect(listings.map(({ items }) => items.map(({ id, pinned }) => [id, pinned === true]))).toEqual([
      [
        ['200', true],
        ['201', false]
      ],
      [['300', true]],
      [
        ['200', false],
        ['301', true]
      ],
      [['302', false]]
    ]);
  });

  it('delivers the declared NodeSeek carousel independently of the ordinary list and its cursor', async () => {
    const payload = encodeNodeSeekPayload({
      rotateTopics: [
        { postId: 91, titleText: '轮播一', titleLink: '/post-91-1', category: 'tech', comments: 2 },
        { postId: 90, titleText: '轮播二', titleLink: '/post-90-1', category: 'dev', comments: 1 }
      ]
    });
    const fetcher = htmlFetcher(`<script>${payload}</script><div id="topic-carousel"></div><ul class="post-list">
        <li class="post-list-item"><a href="/post-201-1">普通主题一</a></li>
        <li class="post-list-item"><a href="/post-200-1">普通主题二</a></li></ul>`);
    const feed = await getFeed({ source: 'nodeseek', limit: 1, fetcher });
    expect(feed.items.map(({ id }) => id)).toEqual(['201']);
    expect(feed.carouselTopics?.map(({ id, replyCount, categoryId }) => [id, replyCount, categoryId])).toEqual([
      ['91', 1, 'tech'],
      ['90', 0, 'dev']
    ]);
    const tail = await getFeed({
      source: 'nodeseek',
      limit: 1,
      fetcher,
      page: feed.nextPage ?? undefined,
      cursor: feed.nextCursor ?? undefined
    });
    expect(tail.items.map(({ id }) => id)).toEqual(['200']);
    expect(tail.carouselTopics).toBeUndefined();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('delivers the rest of the NodeSeek origin page without requesting it again', async () => {
    const exactPagePayload = encodeNodeSeekPayload({
      rotateTopics: [
        nodeSeekRotatingTopic(201, 'NodeSeek one', 'alice', '2026-05-20T00:01:00.000Z'),
        nodeSeekRotatingTopic(200, 'NodeSeek two', 'alice', '2026-05-20T00:00:00.000Z')
      ]
    });
    const fetcher = vi.fn(async () => html(`<script>${exactPagePayload}</script>`));

    const feed = await getFeed({ source: 'nodeseek', limit: 1, fetcher });
    expect(feed.items.map(({ id }) => id)).toEqual(['201']);
    expect(feed.hasMore).toBe(true);
    const tail = await getFeed({
      source: 'nodeseek',
      limit: 1,
      fetcher,
      page: feed.nextPage ?? undefined,
      cursor: feed.nextCursor ?? undefined
    });

    expect(tail.items.map(({ id }) => id)).toEqual(['200']);
    expect(tail.hasMore).toBe(false);
    expect(tail.nextPage).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])('projects the NodeSeek reply lock separately from pinning (%s)', async (locked) => {
    const payload = encodeNodeSeekPostData({
      postId: 204,
      title: 'NodeSeek pinned topic',
      pined: true,
      locked: Number(locked),
      comments: [{ floorIndex: 0, poster: { name: 'alice' }, markdown: '正文' }]
    });
    const topic = await getNodeSeekTopic('204', { fetcher: async () => html(`<script>${payload}</script>`) });

    expect(topic).toMatchObject({ pinned: true, closed: locked });
  });

  it('keeps NodeSeek detail reply metadata from embedded comments', async () => {
    const payload = encodeNodeSeekPayload({
      user: {
        member_id: 48872,
        member_name: '凡想世界',
        avatar: '/avatar/48872.png'
      },
      postData: {
        postId: 204,
        title: 'NodeSeek detail metadata',
        views: '2.2k',
        collectionCount: 4,
        collected: false,
        locked: 0,
        op: { uid: 9891, name: 'alice' },
        category: 'daily',
        categoryWord: '日常',
        categoryLink: '/categories/daily',
        comments: [
          {
            commentId: 10,
            floorIndex: 0,
            poster: {
              name: 'alice',
              uid: 9891,
              isOp: true,
              info: '楼主',
              avatar: '/avatar/9891.png',
              profile: '/space/9891',
              roles: [{ name: 'admin', display_text: '管理' }]
            },
            markdown: '正文',
            time: { createdDate: '2026-05-20T00:00:00.000Z' },
            upvoteCount: 1,
            likeCount: 0,
            dislikeCount: 0
          },
          {
            commentId: 12,
            floorIndex: 15,
            hot: true,
            pined: true,
            poster: {
              name: 'bob',
              uid: 42,
              isMe: true,
              avatar: '/avatar/42.png',
              profile: '/space/42',
              roles: [{ name: 'active', display_text: '活跃' }]
            },
            markdown: '热门回复',
            signature: '签名 **内容**',
            time: { createdDate: '2026-05-20T00:15:00.000Z' },
            upvoteCount: 0,
            likeCount: 2,
            dislikeCount: 1,
            disliked: true
          },
          {
            commentId: 11,
            floorIndex: 1,
            poster: {
              name: 'alice',
              uid: 9891,
              isOp: true,
              info: '楼主',
              avatar: '/avatar/9891.png',
              profile: '/space/9891'
            },
            markdown: '楼主回复',
            time: { createdDate: '2026-05-20T00:01:00.000Z' }
          }
        ]
      }
    });
    const fetcher = vi.fn(async () => html(`<script>${payload}</script>`));

    const topic = await getNodeSeekTopic('204', { fetcher });

    expect(topic).toMatchObject({
      categoryId: 'daily',
      category: '日常',
      collectionCount: 4,
      collected: false,
      closed: false
    });
    expect(topic.authorId).toBe('9891');
    expect(topic.authorLevelLabel).toBe('管理');
    expect(topic).not.toHaveProperty('currentUser');
    expect(topic.replies[0]).toMatchObject({
      author: 'bob',
      authorId: '42',
      authorLevelLabel: '活跃',
      authorUrl: 'https://www.nodeseek.com/space/42',
      floor: 15,
      hot: true,
      pinned: true,
      upvoteCount: 0,
      likeCount: 2,
      dislikeCount: 1,
      disliked: true,
      canLike: false,
      canEdit: true,
      contentMarkdown: '热门回复'
    });
    expect(topic.replies[0]).not.toHaveProperty('canDelete');
    expect(topic.replies[0]).toHaveProperty('signatureHtml', expect.stringContaining('<strong>内容</strong>'));
    expect(topic.replies[1]).toMatchObject({
      author: 'alice',
      authorId: '9891',
      floor: 1,
      isOp: true
    });
  });

  it('does not use NodeSeek rendered pager page numbers as replyCount', async () => {
    const replies = Array.from(
      { length: 10 },
      (_, index) => `
      <li id="${index + 1}" data-comment-id="${index + 2}" class="content-item">
        <div class="author-info"><a href="/space/${index + 2}" class="author-name">user-${index + 1}</a></div>
        <time datetime="2026-05-20T00:01:00.000Z"></time>
        <article class="post-content"><p>回复 ${index + 1}</p></article>
      </li>
    `
    ).join('');
    const fetcher = htmlFetcher(`
      <h1>NodeSeek rendered reply count</h1>
      <div class="nsk-pager post-top-pager">12</div>
      <div id="0" data-comment-id="1" class="content-item">
        <div class="author-info"><a href="/space/1" class="author-name">alice</a></div>
        <time datetime="2026-05-20T00:00:00.000Z"></time>
        <article class="post-content"><p>正文</p></article>
      </div>
      <ul>${replies}</ul>
    `);

    const topic = await getNodeSeekTopic('208', { fetcher });

    expect(topic.replies).toHaveLength(10);
    expect(topic).not.toHaveProperty('replyCount');
  });

  it('uses rendered NodeSeek html for display and markdown only for editing', async () => {
    const payload = encodeNodeSeekPostData({
      postId: 205,
      title: 'NodeSeek rendered content',
      op: { uid: 9891, name: 'alice' },
      category: 'daily',
      categoryWord: '日常',
      comments: [
        {
          commentId: 20,
          poster: { name: 'alice', uid: 9891, isOp: true },
          markdown: '[Markdown 正文](/markdown-post-1)',
          content: '<p><a href="/post-1">正文链接</a></p>',
          time: { createdDate: '2026-05-20T00:00:00.000Z' }
        },
        {
          commentId: 21,
          poster: { name: 'bob', uid: 42, isMe: true },
          markdown: '[Markdown 回复](/markdown-post-2)',
          content: '<p><a href="/post-2">回复链接</a></p>',
          signature: '<p><a href="/space/42">个人签名</a></p>',
          time: { createdDate: '2026-05-20T00:01:00.000Z' }
        }
      ]
    });
    const fetcher = vi.fn(async () => html(`<script>${payload}</script>`));

    const topic = await getNodeSeekTopic('205', { fetcher });

    expect(topic.contentHtml).toContain('<a href="https://www.nodeseek.com/post-1">正文链接</a>');
    expectExcludes(topic.contentHtml, 'Markdown 正文', '&lt;p');
    expect(topic.replies[0]).toMatchObject({
      contentMarkdown: '[Markdown 回复](/markdown-post-2)',
      signatureHtml: expect.stringContaining('<a href="https://www.nodeseek.com/space/42">个人签名</a>')
    });
    expect(topic.replies[0].contentHtml).toContain('<a href="https://www.nodeseek.com/post-2">回复链接</a>');
    expect(topic.replies[0].contentHtml).not.toContain('Markdown 回复');
    expect(topic.replies[0].contentHtml).not.toContain('&lt;p');
    expect(topic.replies[0].signatureHtml).not.toContain('&lt;p');
  });

  it.each([true, false])(
    'loads NodeSeek vote counts only after voting via nsapp links (public %s)',
    async (isPublic) => {
      const payload = pollTopicPayload('NodeSeek poll topic', '提交投票 nsapp://vote?id=2443');
      const fetcher = routeFetcher([
        [
          '/api/vote/info/2443',
          jsonResponse({
            vote: {
              id: 2443,
              title: '公开投票',
              isPublic,
              locked: false,
              multiple: true,
              items: [
                { vote_item_id: 71, text: '选项 A', count: 2, voted: false },
                { vote_item_id: 72, text: '选项 B', count: 5, voted: true }
              ]
            }
          })
        ],
        ['/post-759903-1', html(`<script>${payload}</script>`)]
      ]);

      const topic = await getNodeSeekTopic('759903', { fetcher });

      const votes = fetcher.mock.calls.filter(([input]) => new URL(String(input)).pathname === '/api/vote/info/2443');
      expect(votes).toHaveLength(1);
      expect(new Headers(votes[0]?.[1]?.headers).get('x-dynamic-sign')).toBe('a'.repeat(40));

      expect(topic.polls).toEqual([
        {
          id: '2443',
          title: '公开投票',
          public: isPublic,
          closed: false,
          multiple: true,
          voted: true,
          options: [
            { id: '71', label: '选项 A', count: 2, selected: false },
            { id: '72', label: '选项 B', count: 5, selected: true }
          ]
        }
      ]);
      expectExcludes(topic.contentHtml, 'nsapp://vote?id=2443', '提交投票');
      expect(topic.contentHtml).toContain('<forum-nodeseek-poll id="2443"></forum-nodeseek-poll>');
    }
  );

  it.each([
    { isPublic: false, locked: true },
    { isPublic: true, locked: false }
  ])(
    'hides NodeSeek vote counts until the current user has voted (public $isPublic, locked $locked)',
    async ({ isPublic, locked }) => {
      const payload = pollTopicPayload('NodeSeek unvoted poll topic', '提交投票 nsapp://vote?id=2443');
      const fetcher = routeFetcher([
        [
          '/api/vote/info/2443',
          jsonResponse({
            vote: {
              id: 2443,
              title: '未投票时隐藏结果',
              isPublic,
              locked,
              multiple: true,
              voted: false,
              items: [
                { vote_item_id: 71, text: '选项 A', count: 2, voted: false },
                { vote_item_id: 72, text: '选项 B', count: 5, voted: false }
              ]
            }
          })
        ],
        ['/post-759903-1', html(`<script>${payload}</script>`)]
      ]);

      const topic = await getNodeSeekTopic('759903', { fetcher });

      expect(topic.polls).toEqual([
        {
          id: '2443',
          title: '未投票时隐藏结果',
          public: isPublic,
          closed: locked,
          multiple: true,
          voted: false,
          options: [
            { id: '71', label: '选项 A', selected: false },
            { id: '72', label: '选项 B', selected: false }
          ]
        }
      ]);
    }
  );

  it('keeps failed NodeSeek vote markers and reports a partial topic', async () => {
    const payload = pollTopicPayload(
      'NodeSeek partial poll topic',
      '提交投票 nsapp://vote?id=2443\n\n提交投票 nsapp://vote?id=2444\n\n提交投票 nsapp://vote?id=2445'
    );
    const fetcher = routeFetcher([
      [
        '/api/vote/info/2443',
        jsonResponse({
          vote: {
            id: 2443,
            title: '可用投票',
            items: [{ vote_item_id: 71, text: '选项 A', voted: false }]
          }
        })
      ],
      ['/api/vote/info/2444', new Response(JSON.stringify({ success: false }), { status: 403 })],
      ['/api/vote/info/2445', jsonResponse({ success: false })],
      [/.*/, html(`<script>${payload}</script>`)]
    ]);

    const topic = await getNodeSeekTopic('759903', { fetcher });

    expect(topic.polls?.map((poll) => poll.id)).toEqual(['2443']);
    expect(topic.contentHtml).not.toContain('nsapp://vote?id=2443');
    expectIncludes(topic.contentHtml, 'nsapp://vote?id=2444', 'nsapp://vote?id=2445');
    expect(sourceDiagnosticSummary(topic)).toMatchObject({
      partialErrorCount: 2,
      hasDegradation: true
    });
  });

  const renderedSystemPoll = {
    id: '2443',
    title: '常用系统',
    multiple: false,
    voted: true,
    options: [
      { id: '71', label: 'Debian', count: 13, selected: false },
      { id: '72', label: 'ArchLinux', count: 5, selected: true }
    ]
  };

  function renderedPollTopic(title: string, body: string, { daily = false, date = '2026-06-03' } = {}) {
    const category = daily
      ? '\n        <span class="content-category"><a href="/categories/daily">日常</a></span>'
      : '';
    return htmlFetcher(`
      <h1>${title}</h1>
      <div id="0" data-comment-id="100" class="content-item">
        <div class="author-info"><a href="/space/9891" class="author-name">alice</a></div>${category}
        <time datetime="${date}T00:00:00.000Z"></time>
        <article class="post-content">${body}</article>
      </div>
    `);
  }

  it('maps hydrated NodeSeek embedded vote panels from the rendered page', async () => {
    const fetcher = renderedPollTopic(
      'Rendered NodeSeek embedded poll topic',
      `
          <p></p>
          <div class="vote-panel">
            <div class="embed-vote">
              <form class="pure-form">
                <h2>常用系统</h2>
                <fieldset class="vote-stat-wrapper">
                  <div class="vote-stat not-voted">
                    <input id="vote-item-2443-71" name="vote-item" type="radio" value="71">
                    <label for="vote-item-2443-71" class="pure-checkbox">
                      <div class="vote-item-text">Debian</div>
                      <span class="vote-count">13 票</span>
                    </label>
                  </div>
                  <div class="vote-stat not-voted">
                    <input id="vote-item-2443-72" name="vote-item" type="radio" value="72">
                    <label for="vote-item-2443-72" class="pure-checkbox selected">
                      <div class="vote-item-text">ArchLinux</div>
                      <span class="vote-count">5 票</span>
                    </label>
                  </div>
                </fieldset>
                <div>nsapp://vote?id=2443 (公开投票)</div>
              </form>
            </div>
          </div>
          <p>&quot;&gt;</p>
          <p><span>nsapp://vote?id=2443</span></p>
        `
    );

    const topic = await getNodeSeekTopic('759903', { fetcher });

    expect(topic.polls).toEqual([{ ...renderedSystemPoll, public: true }]);
    expect(topic.contentHtml.trim()).toBe('<forum-nodeseek-poll id="2443"></forum-nodeseek-poll>');
  });

  it('prepares poll and Stardust markers in a targeted reply window', async () => {
    const vote = 'nsapp://vote?id=3028';
    const stardust = 'nsapp://stardust-receive?member_id=42&ref_id=7&description=Pay&diff=5&onetime=false';
    const fetcher = vi.fn(async (input: string) => {
      if (input.includes('/api/vote/info/3028')) {
        return jsonResponse({
          vote: {
            id: 3028,
            title: '评论投票',
            items: [{ vote_item_id: 1, text: '选项 A', voted: false }]
          }
        });
      }
      return htmlAt(
        `<a class="post-title" href="/post-856117-3">NodeSeek topic</a>
        <li id="25" data-comment-id="50025" class="content-item">
          <a class="floor-link">#25</a>
          <a href="/space/42" class="author-name">alice</a>
          <article class="post-content"><p>前</p><a href="/jump/vote">${vote}</a><p>中</p><a href="/jump/stardust">${stardust}</a><p>后</p></article>
        </li>`,
        'https://www.nodeseek.com/post-856117-3'
      );
    });

    const result = await readNodeSeekPage('856117', {
      fetcher,
      order: 'oldest',
      position: { kind: 'target', target: { floor: 25, pageHint: 3 } },
      replyCount: 30
    });
    const reply = result.items[0];
    const rows = contentSplit.requirePreparedForumContent(reply.preparedContent, reply.contentHtml, {
      polls: reply.polls,
      role: 'reply',
      source: 'nodeseek'
    }).rows;

    expect(reply.polls?.map(({ id }) => id)).toEqual(['3028']);
    expect(rows.map(({ type }) => type)).toEqual(['richText', 'poll', 'richText']);
    expect(reply.contentHtml).toContain('forum-nodeseek-stardust');
    expect(reply.contentHtml).not.toContain('nsapp://');
  });

  it('removes an adjacent NodeSeek poll marker leak without splitting the surrounding paragraph', async () => {
    const fetcher = renderedPollTopic(
      'NodeSeek mixed poll paragraph',
      `
          <p>投票前正文 1 &gt; 0<br>
            &quot;&gt;<div class="vote-panel">
              <div class="embed-vote">
                <form class="pure-form">
                  <h2>原位投票</h2>
                  <fieldset class="vote-stat-wrapper">
                    <div class="vote-stat not-voted">
                      <input id="vote-item-2674-12308" name="vote-item" type="radio" value="12308">
                      <label for="vote-item-2674-12308" class="pure-checkbox">
                        <div class="vote-item-text">选项 A</div>
                      </label>
                    </div>
                  </fieldset>
                  <div>nsapp://vote?id=2674 (匿名投票)</div>
                </form>
              </div>
            </div><br>
            投票后正文 <img class="sticker" src="/static/image/sticker/ac/2007.png" alt="ac2007"><br>
            正文结尾
          </p>
        `,
      { date: '2026-07-13' }
    );

    const topic = await getNodeSeekTopic('819647', { fetcher });
    const placeholder = '<forum-nodeseek-poll id="2674"></forum-nodeseek-poll>';
    const paragraphs = parseHtml(topic.contentHtml).querySelectorAll('p');
    expect(paragraphs).toHaveLength(1);
    const content = paragraphs[0]!.innerHTML;
    const beforeIndex = content.indexOf('投票前正文');
    const pollIndex = content.indexOf(placeholder);
    const afterIndex = content.indexOf('投票后正文');

    expect(topic.contentHtml).not.toContain('&quot;&gt;');
    expect(textContentFromHtml(topic.contentHtml)).not.toContain('\">');
    expect(topic.contentHtml).toContain('1 &gt; 0');
    expect(topic.contentHtml.match(/<forum-nodeseek-poll\b/g)).toHaveLength(1);
    expect(beforeIndex).toBeGreaterThanOrEqual(0);
    expect(pollIndex).toBeGreaterThan(beforeIndex);
    expect(afterIndex).toBeGreaterThan(pollIndex);
    expect(topic.contentHtml).toContain('class="sticker"');
  });

  it('keeps NodeSeek detail metadata from rendered HTML fallback', async () => {
    const fetcher = htmlFetcher(`
      <h1>Rendered NodeSeek detail</h1>
      <div id="0" data-comment-id="100" class="content-item">
        <div class="author-info"><a href="/space/9891" class="author-name">alice</a><span class="is-poster">楼主</span><span class="nsk-badge role-tag role-admin"><span>管理</span></span></div>
        <span class="content-category"><a href="/categories/daily">日常</a></span>
        <time datetime="2026-05-20T00:00:00.000Z"></time>
        <article class="post-content"><p>正文</p></article>
        <div class="comment-menu">
          <div title="点赞" class="menu-item"><span>1</span></div>
          <div title="加鸡腿" class="menu-item"><span>0</span></div>
          <div title="反对" class="menu-item"><span>0</span></div>
          <div title="收藏" class="menu-item"><span>4</span></div>
        </div>
      </div>
      <ul>
        <li id="15" data-comment-id="102" class="content-item">
          <div class="author-info"><a href="/space/42" class="author-name">bob</a><span class="nsk-badge role-tag role-active"><span>活跃</span></span></div>
          <time datetime="2026-05-20T00:15:00.000Z"></time>
          <div class="floor-link-wrapper"><div class="hot-badge"></div><a class="floor-link" href="#15">#15</a></div>
          <article class="post-content"><p>热门回复</p></article>
          <div class="signature"><p>签名内容</p></div>
          <div class="comment-menu">
            <div title="点赞" class="menu-item"><span>0</span></div>
            <div title="加鸡腿" class="menu-item"><span>2</span></div>
            <div title="反对" class="menu-item"><span>1</span></div>
          </div>
        </li>
        <li id="1" data-comment-id="101" class="content-item">
          <div class="author-info"><a href="/space/9891" class="author-name">alice</a><span class="is-poster">楼主</span></div>
          <time datetime="2026-05-20T00:01:00.000Z"></time>
          <a class="floor-link" href="#1">#1</a>
          <article class="post-content"><p>楼主回复</p></article>
          <div class="comment-menu">
            <div title="点赞" class="menu-item"><span>0</span></div>
            <div title="加鸡腿" class="menu-item"><span>0</span></div>
            <div title="反对" class="menu-item"><span>0</span></div>
          </div>
        </li>
      </ul>
    `);

    const topic = await getNodeSeekTopic('205', { fetcher });

    expect(topic).toMatchObject({
      categoryId: 'daily',
      category: '日常',
      authorLevelLabel: '管理',
      upvoteCount: 1,
      likeCount: 0,
      dislikeCount: 0,
      collectionCount: 4
    });
    expect(topic.replies[0]).toMatchObject({
      author: 'bob',
      authorId: '42',
      authorLevelLabel: '活跃',
      floor: 15,
      hot: true,
      upvoteCount: 0,
      likeCount: 2,
      dislikeCount: 1
    });
    expect(topic.replies[0]).toHaveProperty('signatureHtml', expect.stringContaining('签名内容'));
    expect(topic.replies[1]).toMatchObject({
      author: 'alice',
      floor: 1,
      isOp: true
    });
  });

  it('continues a truncated NodeSeek preview within the same origin page', async () => {
    const comments = Array.from({ length: 6 }, (_, floor) =>
      nodeSeekComment(50 + floor, 'author', 'message', { floorIndex: floor })
    );
    const payload = encodeNodeSeekPostData({ postId: 123, title: 'Topic', comments });
    const fetcher = async (input: string) => htmlAt(`<script>${payload}</script>`, input);

    const topic = await getNodeSeekTopic('123', { fetcher, replyLimit: 2 });
    const read = (page: number, offset: number) =>
      getNodeSeekReplies('123', {
        fetcher,
        order: 'oldest',
        limit: 2,
        position: { kind: 'cursor', page, offset }
      });

    const next = await read(topic.replyNextPage!, topic.replyNextOffset!);
    const tail = await read(next.nextPage!, next.nextOffset!);
    expect(topic.replies.map((reply) => reply.commentId)).toEqual([51, 52]);
    expect(next.items.map((reply) => reply.commentId)).toEqual([53, 54]);
    expect(tail.items.map((reply) => reply.commentId)).toEqual([55]);
    expect(tail.hasMore).toBe(false);
  });

  it('continues rendered NodeSeek floors from the page offset when floor markers are missing', async () => {
    const fetcher = htmlFetcher(`
      <a class="post-title" href="/post-723704-2">NodeSeek topic</a>
      <div class="content-item">
        <a href="/space/1" class="author-name">alice</a>
        <article class="post-content"><p>正文</p></article>
      </div>
      <li data-comment-id="201" class="content-item">
        <a href="/space/2" class="author-name">bob</a>
        <article class="post-content"><p>回复 31</p></article>
      </li>
      <li data-comment-id="202" class="content-item">
        <a href="/space/3" class="author-name">carol</a>
        <article class="post-content"><p>回复 32</p></article>
      </li>
    `);

    const replies = await getNodeSeekReplies('723704', {
      fetcher,
      order: 'oldest',
      position: { kind: 'cursor', page: 2, offset: 30 },
      limit: 30
    });

    expect(replies.items.map((item) => item.floor)).toEqual([31, 32]);
    expect(sourceDiagnosticSummary(replies)?.missingFloorCount).toBe(2);
  });

  it('reads a hinted NodeSeek post-write window with one list request', async () => {
    const { requestedPages, fetcher } = topicPages(852804, () => {
      return html(`
      <a class="post-title" href="/post-852804-440">NodeSeek topic</a>
      <li id="4391" data-comment-id="11640077" class="content-item">
        <a class="floor-link">#4391</a>
        <a href="/space/1" class="author-name">first reply</a>
        <article class="post-content"><p>第 4391 楼</p></article>
      </li>
      <li id="4392" data-comment-id="11640171" class="content-item">
        <a class="floor-link">#4392</a>
        <a href="/space/2" class="author-name">second reply</a>
        <article class="post-content"><p>第 4392 楼</p></article>
      </li>
    `);
    });

    const replies = await readNodeSeekPage('852804', {
      fetcher,
      order: 'newest',
      position: { kind: 'cursor', page: 440, offset: 4390 }
    });

    expect(requestedPages).toEqual([440]);
    expect(replies.items.map((item) => [item.floor, item.commentId])).toEqual([
      [4392, 11640171],
      [4391, 11640077]
    ]);
  });

  it('excludes out-of-page featured copies from ordered NodeSeek reply windows', async () => {
    const row = (floor: number, featured = '') => `
      <li id="${floor}" data-comment-id="${80000 + floor}" class="content-item">
        <div class="floor-link-wrapper">${featured}<a class="floor-link">#${floor}</a></div>
        <a href="/space/${floor}" class="author-name">user-${floor}</a>
        <article class="post-content"><p>reply ${floor}</p></article>
      </li>
    `;
    const { requestedPages, fetcher } = topicPages(832584, (page) => {
      const rows =
        page === 1
          ? [
              row(44, '<div class="hot-badge"></div>'),
              row(9, '<div class="hot-badge"></div>'),
              row(83, '<div class="pinned-badge"></div>'),
              row(117, '<div class="hot-badge"></div>'),
              ...Array.from({ length: 8 }, (_, index) => row(index + 1)),
              row(10)
            ].join('')
          : Array.from({ length: page === 44 ? 4 : 10 }, (_, index) => row((page - 1) * 10 + index + 1)).join('');
      return htmlAt(
        `
          <a class="post-title" href="/post-832584-${page}">NodeSeek featured replies</a>
          ${
            page === 1
              ? '<div id="0" data-comment-id="80000" class="content-item"><a href="/space/0" class="author-name">op</a><article class="post-content"><p>opening post</p></article></div>'
              : ''
          }
          ${rows}
          <div class="nsk-pager" role="navigation" aria-label="pagination">
            ${page > 1 ? `<a href="/post-832584-${page - 1}" rel="prev">${page - 1}</a>` : ''}
            ${page < 44 ? `<a href="/post-832584-${page + 1}" rel="next">${page + 1}</a>` : ''}
            ${page < 44 ? '<a href="/post-832584-44">44</a>' : ''}
          </div>
        `,
        `https://www.nodeseek.com/post-832584-${page}`
      );
    });

    const { tail, older } = await readTailAndOlder('832584', fetcher, 434);

    expect(requestedPages).toEqual([1, 44, 43]);
    expect(tail.items.map((reply) => reply.floor)).toEqual([434, 433, 432, 431]);
    expect(older.items.map((reply) => reply.floor)).toEqual([430, 429, 428, 427, 426, 425, 424, 423, 422, 421]);
  });

  it('rejects an ordinary NodeSeek outlier after the requested page is fully confirmed', async () => {
    const fetcher = vi.fn(async () =>
      htmlAt(
        `
          <a class="post-title" href="/post-832585-1">NodeSeek wrong-page reply</a>
          <div id="0" data-comment-id="81000" class="content-item"><a href="/space/0" class="author-name">op</a><article class="post-content"><p>opening post</p></article></div>
          ${replyRows([...floorRange(1, 10), 44], 81000)}
        `,
        'https://www.nodeseek.com/post-832585-1'
      )
    );

    await expect(
      readNodeSeekPage('832585', {
        fetcher,
        order: 'oldest',
        position: { kind: 'cursor', page: 1, offset: 0 },
        replyCount: 10
      })
    ).rejects.toThrow('NodeSeek 原站未确认请求的回复页');
  });

  it.each(['oldest', 'newest'] as const)('follows both NodeSeek edges from a centered %s window', async (order) => {
    const { requestedPages, fetcher } = topicPages(852809, (page) => {
      const rows = replyRows(floorRange((page - 1) * 10 + 1, 10), 50000);
      return htmlAt(
        `<a class="post-title" href="/post-852809-${page}">NodeSeek topic</a>${rows}
          <div class="nsk-pager" role="navigation" aria-label="pagination">
            ${page > 1 ? `<a href="/post-852809-${page - 1}" rel="prev">${page - 1}</a>` : ''}
            ${page < 5 ? `<a href="/post-852809-${page + 1}" rel="next">${page + 1}</a>` : ''}
          </div>`,
        `https://www.nodeseek.com/post-852809-${page}`
      );
    });

    const read = (position: NodeSeekReplyOptions['position']) =>
      readNodeSeekPage('852809', { fetcher, order, position, replyCount: 50 });
    const center = await read({ kind: 'target', target: { floor: 25, pageHint: 3 } });
    const previous = await read({ kind: 'cursor', page: center.previousPage!, offset: center.previousOffset ?? null });
    const next = await read({ kind: 'cursor', page: center.nextPage!, offset: center.nextOffset ?? null });

    expect(center.currentPage).toBe(3);
    expect(previous.currentPage).toBe(order === 'oldest' ? 2 : 4);
    expect(next.currentPage).toBe(order === 'oldest' ? 4 : 2);
    expect(requestedPages).toEqual(order === 'oldest' ? [3, 2, 4] : [3, 4, 2]);
    const floors = [...previous.items, ...center.items, ...next.items].map((reply) => reply.floor);
    const ascending = floorRange(11, 30);
    expect(floors).toEqual(order === 'oldest' ? ascending : ascending.reverse());
  });

  it('classifies a NodeSeek adjacent cursor resolved to a different page', async () => {
    const resolvedPage = 3;
    const floors = floorRange(21, 10);
    const { fetcher } = topicPages(852808, (requestedPage) => {
      const responsePage = requestedPage === 4 ? resolvedPage : requestedPage;
      const responseFloors =
        requestedPage === 1 ? floorRange(1, 10) : requestedPage === 4 ? floors : [41, 42, 43, 44, 45];
      return htmlAt(
        `<a class="post-title" href="/post-852808-${responsePage}">NodeSeek topic</a>
         ${replyRows(responseFloors, 40000)}
         ${requestedPage === 1 ? '<div class="nsk-pager"><a href="/post-852808-5" rel="next">5</a></div>' : ''}`,
        `https://www.nodeseek.com/post-852808-${responsePage}`
      );
    });

    const options = { fetcher, order: 'newest' as const, replyCount: 45 };
    const tail = await readNodeSeekPage('852808', options);
    await expectUnconfirmedPage(
      readNodeSeekPage('852808', {
        ...options,
        position: { kind: 'cursor', page: tail.nextPage!, offset: tail.nextOffset ?? null }
      })
    );
  });

  async function expectUnconfirmedPage(read: Promise<unknown>) {
    const error = await read.then(
      () => null,
      (reason: unknown) => reason
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('未确认请求的回复页');
    expect((error as { reason?: unknown }).reason).toBeUndefined();
  }

  function replyPage(page: number, rows: string, script = '') {
    const path = `/post-852808-${page}`;
    return htmlAt(
      `${script}<a class="post-title" href="${path}">NodeSeek topic</a>${rows}`,
      `https://www.nodeseek.com${path}`
    );
  }

  function embeddedComments(
    comments: unknown[],
    metadata?: { postPage: number; postPageCount?: number; replyCount?: number }
  ) {
    const payload = encodeNodeSeekPostData({ postId: 852808, ...metadata, title: 'NodeSeek topic', comments });
    return `<script>${payload}</script>`;
  }

  function readFourthPage(rows: string, script = '') {
    return readNodeSeekPage('852808', {
      fetcher: vi.fn(async () => replyPage(4, rows, script)),
      order: 'oldest',
      position: { kind: 'cursor', page: 4, offset: 30 }
    });
  }

  const nextToSecond = '<div class="nsk-pager"><a href="/post-852808-2" rel="next">2</a></div>';

  it('keeps diagnostics and continuation when an exact NodeSeek target has a next page', async () => {
    const { fetcher } = staleCountReader();
    const result = await readNodeSeekPage('861053', {
      fetcher,
      order: 'oldest',
      position: { kind: 'target', target: { floor: 3 } }
    });
    expect(result).toMatchObject({ currentPage: 1, nextPage: 2, nextOffset: 10 });
    expect(sourceDiagnosticSummary(result)).toMatchObject({
      parserVariant: 'embedded-replies',
      candidateCount: 10,
      validCount: 10
    });
  });

  it('does not truncate a fractional NodeSeek floor, but still finds the comment by ID', async () => {
    const script = embeddedComments(
      [
        nodeSeekComment(1, 'owner', 'main', { floorIndex: 0 }),
        nodeSeekComment(2, 'other', 'text', { floorIndex: 1.5 })
      ],
      { postPage: 1 }
    );
    const fetcher = htmlFetcher(script);
    const read = (target: { floor?: number; commentId?: number }) =>
      readNodeSeekPage('852808', { fetcher, order: 'oldest', position: { kind: 'target', target } });
    await expect(read({ floor: 1 })).rejects.toThrow('目标楼层未找到');
    const result = await read({ commentId: 2 });
    expect(result.items[0]).toMatchObject({ commentId: 2, replyLocationConflict: 'floor' });
    expect(sourceDiagnosticSummary(result)?.missingFloorCount).toBe(1);
  });

  it.each([-2, '2x', '2.0'])('does not confirm NodeSeek page two from postPage %s without a URL', async (postPage) => {
    const payload = encodeNodeSeekPostData({
      postId: 852808,
      postPage,
      title: 'Topic',
      comments: [nodeSeekComment(11, 'other', 'text', { floorIndex: 11 })]
    });
    await expectUnconfirmedPage(
      readNodeSeekPage('852808', {
        fetcher: htmlFetcher('<script>' + payload + '</script>'),
        order: 'oldest',
        position: { kind: 'target', target: { floor: 11 } }
      })
    );
  });

  it.each(['response', 'canonical', 'title', 'embedded'])(
    'rejects a conflicting NodeSeek %s ID before projecting replies',
    async (conflict) => {
      const id = (field: string) => (field === conflict ? 999999 : 852808);
      const post = encodeNodeSeekPostData({
        postId: id('embedded'),
        title: 'NodeSeek topic',
        comments: [nodeSeekComment(40031, 'user-1', 'reply', { floorIndex: 1 })]
      });
      const response = htmlAt(
        '<script>' +
          post +
          '</script>' +
          '<link rel="canonical" href="/post-' +
          id('canonical') +
          '-1">' +
          '<a class="post-title" href="/post-' +
          id('title') +
          '-1">NodeSeek topic</a>' +
          '<li class="content-item"><article class="post-content"><p>body</p></article></li>' +
          replyRows([1], 40030),
        'https://www.nodeseek.com/post-' + id('response') + '-1'
      );

      await expect(
        readNodeSeekPage('852808', { fetcher: vi.fn(async () => response), order: 'oldest' })
      ).rejects.toThrow('主题身份不一致');
    }
  );

  it('deduplicates NodeSeek replies while preferring the original over a featured copy', async () => {
    const featured = `<li id="31" data-comment-id="40031" class="content-item">
      <div class="floor-link-wrapper"><div class="hot-badge"></div><a class="floor-link">#31</a></div>
      <a href="/space/31" class="author-name">user-31</a>
      <article class="post-content"><p>featured</p></article></li>`;
    const result = await readFourthPage(featured + replyRows([31, 32, 32], 40000));

    expect(result.items.map((reply) => reply.commentId)).toEqual([40031, 40032]);
    expect(result.items[0].contentHtml).toContain('reply 31');
    expect(result).toMatchObject({ completeness: 'partial' });
  });

  it('rejects a floor-only NodeSeek exact target backed only by a synthesized floor', async () => {
    const script = embeddedComments([nodeSeekComment(40031, 'user-31', '')]);
    await expect(
      readNodeSeekPage('852808', {
        fetcher: vi.fn(async () => replyPage(4, '', script)),
        order: 'oldest',
        position: { kind: 'target', target: { floor: 31, pageHint: 4 } }
      })
    ).rejects.toThrow('目标楼层未找到');
  });

  it('advances a NodeSeek origin page by consumed collection rows', async () => {
    const embedded = (page: number) => {
      const comments =
        page === 1
          ? [
              nodeSeekComment(1, 'op', 'topic', { floorIndex: 0 }),
              ...Array.from({ length: 10 }, (_, index) =>
                index === 4
                  ? {}
                  : nodeSeekComment(40001 + index, `user-${index + 1}`, `reply ${index + 1}`, { floorIndex: index + 1 })
              )
            ]
          : [nodeSeekComment(40011, 'user-11', 'reply 11')];
      return embeddedComments(comments);
    };
    const fetcher = vi.fn(async (input: string) => {
      const page = input.includes('/post-852808-2') ? 2 : 1;
      return replyPage(page, page === 1 ? nextToSecond : '', embedded(page));
    });

    const first = await readNodeSeekPage('852808', { fetcher, order: 'oldest' });
    const second = await readNodeSeekPage('852808', {
      fetcher,
      order: 'oldest',
      position: { kind: 'cursor', page: first.nextPage!, offset: first.nextOffset ?? null }
    });

    expect(first).toMatchObject({ completeness: 'partial', nextPage: 2, nextOffset: 10 });
    expect(second.items).toEqual([expect.objectContaining({ commentId: 40011, floor: 11 })]);
  });

  it('rejects an empty NodeSeek ordinary cursor window', async () => {
    await expect(readFourthPage('', embeddedComments([]))).rejects.toThrow('回复窗口为空');
  });

  const openingFloor = nodeSeekComment(101, 'author', 'opening', { floorIndex: 0 });
  const singlePage = { postPage: 1, postPageCount: 1 };

  it.each([
    ['only floor zero', openingFloor, singlePage],
    ['explicit count', nodeSeekComment(102, 'author', 'opening'), { postPage: 1, replyCount: 0 }]
  ] as const)('confirms a NodeSeek opening with no replies (%s)', async (_name, opening, metadata) => {
    const fetcher = async () => replyPage(1, '', embeddedComments([opening], metadata));
    const topic = await getNodeSeekTopic('852808', { fetcher });
    expect(topic).toMatchObject({ replyCount: 0, replies: [], replyWatermark: 0, replyCompleteness: 'complete' });
    for (const order of ['oldest', 'newest'] as const) {
      await expect(readNodeSeekPage('852808', { fetcher, order })).resolves.toMatchObject({
        items: [],
        hasMore: false,
        replyWatermark: 0,
        completeness: 'complete'
      });
    }
  });

  it('does not reuse a NodeSeek opening as an empty thread when the response points to another page', async () => {
    const fetcher = async () => replyPage(2, '', embeddedComments([openingFloor], singlePage));
    const topic = await getNodeSeekTopic('852808', { fetcher });
    expect(topic.replyCount).toBeUndefined();
    await expectUnconfirmedPage(readNodeSeekPage('852808', { fetcher, order: 'newest' }));
  });

  it.each([
    ['missing opening', [], singlePage],
    ['nonzero first floor', [{ ...openingFloor, floorIndex: 1 }], singlePage],
    ['conflicting count', [openingFloor], { ...singlePage, replyCount: 1 }],
    ['unreadable reply', [openingFloor, null], singlePage],
    ['unknown page count', [openingFloor], { postPage: 1 }],
    ['continuation', [openingFloor], singlePage, nextToSecond]
  ] as const)(
    'keeps a NodeSeek window retryable despite a previous zero count (%s)',
    async (_name, comments, metadata, pager: string = '') => {
      const fetcher = async () => replyPage(1, pager, embeddedComments([...comments], metadata));
      const topic = await getNodeSeekTopic('852808', { fetcher });
      expect(topic.replyCount).not.toBe(0);
      await expect(readNodeSeekPage('852808', { fetcher, order: 'oldest', replyCount: 0 })).rejects.toThrow(
        '回复窗口为空'
      );
    }
  );

  it.each([{ kind: 'start' }, { kind: 'cursor', page: 1, offset: 0 }] as const)(
    'keeps the first position and every confirmed NodeSeek floor when filling $kind',
    async (position) => {
      const { fetcher, requestedPages } = staleCountReader();
      const result = await getReplies({
        source: 'nodeseek',
        id: '861053',
        fetcher,
        position,
        order: 'oldest',
        limit: 30,
        fillPages: true
      });
      expect(requestedPages).toEqual([1, 2]);
      expect(result.items.map((item) => item.floor)).toEqual(floorRange(1, 14));
      expect(result).toMatchObject({
        currentPage: 1,
        currentOffset: 0,
        previousPage: null,
        nextPage: null,
        hasMore: false,
        confirmedFloors: floorRange(1, 14),
        replyWatermark: 14
      });
      expect(sourceDiagnosticSummary(result)).toMatchObject({
        parserVariant: 'multi-page-replies',
        candidateCount: 14,
        validCount: 14
      });
    }
  );

  it('uses the leading and trailing NodeSeek pages for opposite edges of a filled cursor', async () => {
    const { fetcher, requestedPages } = topicPages(852808, (page) =>
      replyPage(
        page,
        '',
        embeddedComments(
          floorRange((page - 1) * 10 + 1, 10).map((floor) =>
            nodeSeekComment(40000 + floor, 'author', 'text', { floorIndex: floor })
          ),
          { postPage: page, postPageCount: 4 }
        )
      )
    );
    const result = await readNodeSeekPage('852808', {
      fetcher,
      order: 'oldest',
      position: { kind: 'cursor', page: 2, offset: 10 },
      limit: 20,
      fillPages: true
    });
    expect(requestedPages).toEqual([2, 3]);
    expect(result).toMatchObject({
      currentPage: 2,
      currentOffset: 10,
      previousPage: 1,
      previousOffset: 0,
      nextPage: 4,
      nextOffset: 30,
      hasMore: true,
      confirmedFloors: floorRange(11, 20)
    });
    expect(result.replyWatermark).toBeUndefined();
  });

  it.each(['empty', 'wrong page'] as const)('rejects a broken NodeSeek fill continuation (%s)', async (failure) => {
    const { fetcher, requestedPages } = topicPages(852808, (page) =>
      page === 1
        ? replyPage(
            page,
            nextToSecond,
            embeddedComments([
              nodeSeekComment(1, 'owner', 'main', { floorIndex: 0 }),
              nodeSeekComment(2, 'other', 'text', { floorIndex: 1 })
            ])
          )
        : failure === 'empty'
          ? replyPage(2, '', embeddedComments([]))
          : replyPage(3, replyRows([21], 40000))
    );
    const read = readNodeSeekPage('852808', { fetcher, order: 'oldest', limit: 20, fillPages: true });
    await expect(read).rejects.toThrow(failure === 'empty' ? '回复窗口为空' : '未确认请求的回复页');
    expect(requestedPages).toEqual([1, 2]);
  });

  it('rejects an empty oldest NodeSeek page before filling from its continuation', async () => {
    const { fetcher, requestedPages } = topicPages(852808, (page) =>
      page === 2
        ? replyPage(2, '', embeddedComments([nodeSeekComment(40011, 'user-11', 'reply 11', { floorIndex: 11 })]))
        : replyPage(1, nextToSecond, embeddedComments([]))
    );
    await expect(readNodeSeekPage('852808', { fetcher, order: 'oldest', limit: 20, fillPages: true })).rejects.toThrow(
      '回复窗口为空'
    );
    expect(requestedPages).toEqual([1]);
  });

  it('follows the real full-page boundary shape without refetching a stale count first', async () => {
    const { requestedPages, fetcher } = topicPages(861053, (page) => {
      const floors = page === 1 ? Array.from({ length: 10 }, (_, index) => index + 1) : [11, 12, 13, 14];
      return htmlAt(
        `
          <a class="post-title" href="/post-861053-1">NodeSeek topic</a>
          ${
            page === 1
              ? '<div id="0" data-comment-id="11740000" class="content-item"><a href="/space/0" class="author-name">op</a><article class="post-content"><p>opening post</p></article></div>'
              : ''
          }
          <div class="nsk-pager post-top-pager" role="navigation" aria-label="pagination">
            ${
              page === 1
                ? '<span class="pager-pos pager-cur">1</span><a href="/post-861053-2" rel="next" class="pager-next">2</a>'
                : '<a href="/post-861053-1" rel="prev" class="pager-prev">1</a><span class="pager-pos pager-cur">2</span>'
            }
          </div>
          ${replyRows(floors, 11740000)}
        `,
        `https://www.nodeseek.com/post-861053-${page}`
      );
    });

    const first = await readNodeSeekPage('861053', { fetcher, order: 'oldest', replyCount: 10 });
    const second = await readNodeSeekPage('861053', {
      fetcher,
      order: 'oldest',
      position: { kind: 'cursor', page: first.nextPage!, offset: first.nextOffset ?? null },
      replyCount: 10
    });

    expect(requestedPages).toEqual([1, 2]);
    expect(first).toMatchObject({ hasMore: true, nextPage: 2, nextOffset: 10 });
    expect(second.items.map((reply) => reply.floor)).toEqual([11, 12, 13, 14]);
    expect(second).toMatchObject({ currentPage: 2, hasMore: false, nextPage: null });
  });

  it('discovers the confirmed NodeSeek newest tail even when the supplied reply count is stale', async () => {
    const { requestedPages, fetcher } = staleCountReader();

    const tail = await readNodeSeekPage('861053', { fetcher, order: 'newest', replyCount: 10 });

    expect(requestedPages).toEqual([1, 2]);
    expect(tail.items.map((reply) => reply.floor)).toEqual([14, 13, 12, 11]);
    expect(tail).toMatchObject({ currentPage: 2, hasMore: true, nextPage: 1, nextOffset: 0 });
    expect(tail).not.toHaveProperty('totalCount');
  });

  it('does not invent a reply cursor from an inline same-topic quote link', async () => {
    const replies = await readNodeSeekPage('861053', {
      fetcher: vi.fn(async () =>
        htmlAt(
          `
            <a class="post-title" href="/post-861053-1">NodeSeek topic</a>
            <li class="content-item">
              <article class="post-content"><p>topic body</p></article>
            </li>
            <li id="1" data-comment-id="11740001" class="content-item">
              <a class="floor-link">#1</a>
              <a href="/space/1" class="author-name">user-1</a>
              <article class="post-content"><a href="/post-861053-2#11">quoted floor</a></article>
            </li>
          `,
          'https://www.nodeseek.com/post-861053-1'
        )
      ),
      order: 'oldest',
      replyCount: 1
    });

    expect(replies).toMatchObject({ hasMore: false, nextPage: null, nextOffset: null });
  });

  it('does not treat an unconfirmed adjacent page as a stale reply count', async () => {
    const fetcher = htmlFetcher(`<h1>NodeSeek topic</h1>${replyRows(floorRange(31, 10), 40000)}`);

    await expectUnconfirmedPage(
      readNodeSeekPage('852808', {
        fetcher,
        order: 'newest',
        position: { kind: 'cursor', page: 4, offset: 30 },
        replyCount: 35
      })
    );
  });

  function nodeSeekTailFetcher(tailFloors: number[], pager: string, requestedPages: number[] = []) {
    return topicPages(
      852806,
      (page) => {
        const floors = page === 1 ? floorRange(1, 10) : tailFloors;
        return html(`
          <a class="post-title" href="/post-852806-${page}">NodeSeek topic</a>
          ${replyRows(floors, 20000)}
          ${page === 1 ? pager : ''}
        `);
      },
      requestedPages
    ).fetcher;
  }

  it('accepts a self-proving NodeSeek tail when the supplied count is stale', async () => {
    const requestedPages: number[] = [];
    const tail = await readNodeSeekPage('852806', {
      fetcher: nodeSeekTailFetcher(
        [4391, 4392, 4393, 4394],
        '<div class="nsk-pager"><a href="/post-852806-440" rel="next">440</a></div>',
        requestedPages
      ),
      order: 'newest',
      replyCount: 45
    });

    expect(requestedPages).toEqual([1, 440]);
    expect(tail.items.map((reply) => reply.floor)).toEqual([4394, 4393, 4392, 4391]);
    expect(tail).toMatchObject({ currentPage: 440, hasMore: true, nextPage: 439 });
    expect(tail).not.toHaveProperty('totalCount');
  });

  it('follows a newer NodeSeek pager cursor before accepting the tail', async () => {
    const requestedPages: number[] = [];
    const fetcher = nodeSeekTailFetcher(
      [51, 52],
      '<div class="nsk-pager" role="navigation" aria-label="pagination"><a href="/post-852806-6" rel="next">6</a></div>',
      requestedPages
    );

    const tail = await readNodeSeekPage('852806', { fetcher, order: 'newest', replyCount: 45 });

    expect(requestedPages).toEqual([1, 6]);
    expect(tail.items.map((reply) => reply.floor)).toEqual([52, 51]);
    expect(tail).toMatchObject({ currentPage: 6, hasMore: true, nextPage: 5 });
    expect(tail).not.toHaveProperty('totalCount');
  });

  it('stops after one NodeSeek tail jump instead of crawling a next-only pager', async () => {
    const { requestedPages, fetcher } = topicPages(852806, (page) => {
      return html(
        `<a class="post-title" href="/post-852806-${page}">NodeSeek topic</a>` +
          replyRows(floorRange((page - 1) * 10 + 1, 10), 20000) +
          (page < 3 ? `<div class="nsk-pager"><a href="/post-852806-${page + 1}" rel="next">${page + 1}</a></div>` : '')
      );
    });

    await expect(readNodeSeekPage('852806', { fetcher, order: 'newest', replyCount: 10 })).rejects.toThrow(
      'NodeSeek 原站无法确认最新窗口'
    );

    expect(requestedPages).toEqual([1, 2]);
  });

  const unnumberedTailRows = (count: number) =>
    Array.from(
      { length: count },
      (_, index) =>
        `<li data-comment-id="${30000 + index}" class="content-item"><a href="/space/${index + 1}" class="author-name">user-${index + 1}</a><article class="post-content"><p>reply ${index + 1}</p></article></li>`
    ).join('');

  it('rejects a NodeSeek tail with a different resolved page', async () => {
    const { fetcher, requestedPages } = tailWithResolvedPage(4);
    const result = readNodeSeekPage('852807', { fetcher, order: 'newest', replyCount: 45 });

    await expect(result).rejects.toThrow('NodeSeek 原站无法确认最新窗口');
    await expect(result).rejects.not.toHaveProperty('reason');
    expect(requestedPages).toEqual([1, 5]);
  });

  it('rejects a mismatched NodeSeek start before following its tail link', async () => {
    const { fetcher, requestedPages } = tailWithResolvedPage(5, 4);
    await expectUnconfirmedPage(readNodeSeekPage('852807', { fetcher, order: 'newest', replyCount: 45 }));
    expect(requestedPages).toEqual([1]);
  });

  function tailWithResolvedPage(resolvedPage: number, firstPage = 1) {
    return topicPages(852807, (page) => {
      const delivered = page === 1 ? firstPage : resolvedPage;
      const path = '/post-852807-' + delivered;
      const body =
        page === 1
          ? replyRows(floorRange(1, 10), 29900) +
            '<div class="nsk-pager"><a href="/post-852807-5" rel="next">5</a></div>'
          : unnumberedTailRows(5);
      return htmlAt(
        '<a class="post-title" href="' + path + '">NodeSeek topic</a>' + body,
        'https://www.nodeseek.com' + path
      );
    });
  }

  it.each([
    ['does not fill normal NodeSeek replies from following origin pages', {}, 10, true, 1],
    ['fills NodeSeek replies from following origin pages only when requested', { fillPages: true }, 12, false, 2]
  ] as const)('%s', async (_name, options, authorCount, hasMore, requests) => {
    const topic = { postId: 723704, title: 'NodeSeek topic' };
    const script = (comments: unknown[]) => `<script>${encodeNodeSeekPostData({ ...topic, comments })}</script>`;
    const rows = floorRange(1, 12).map((i) => ({ poster: { name: `reply ${i}` }, markdown: `回复 ${i}` }));
    const opening = { poster: { name: 'alice' }, markdown: '正文' };
    const first = `
        ${script([opening, ...rows.slice(0, 10)])}
        <div class="nsk-pager" role="navigation" aria-label="pagination">
          <a href="/post-723704-2" rel="next">2</a>
        </div>
      `;
    const fetcher = routeFetcher([
      ['/post-723704-2', html(script(rows.slice(10)))],
      [/.*/, html(first)]
    ]);

    const result = await readNodeSeekPage('723704', { fetcher, order: 'oldest', limit: 30, ...options });

    const authors = Array.from({ length: authorCount }, (_, i) => `reply ${i + 1}`);
    expect(result.items.map((item) => item.author)).toEqual(authors);
    if (!hasMore)
      expect(result.items.at(-1)).toMatchObject({ floor: 12, contentHtml: expect.stringContaining('回复 12') });
    expect(result.hasMore).toBe(hasMore);
    if (hasMore) expect(result.nextPage).toBe(2);
    expect(fetcher).toHaveBeenCalledTimes(requests);
  });

  it('prefers rendered NodeSeek topic content over stale embedded postData while keeping edit metadata', async () => {
    const stalePayload = encodeNodeSeekPostData({
      postId: 723705,
      title: 'stale embedded title',
      comments: [
        { commentId: 100, poster: { name: 'alice' }, content: '<p>stale body</p>', markdown: 'stale body' },
        {
          commentId: 101,
          poster: { name: 'bob', isMe: true },
          content: '<p>stale reply</p>',
          markdown: 'editable reply markdown'
        }
      ]
    });
    const fetcher = htmlFetcher(`
      <script>${stalePayload}</script>
      <a class="post-title" href="/post-723705-1">Rendered topic title</a>
      <div id="0" data-comment-id="100" class="content-item">
        <div class="author-info"><a href="/space/1" class="author-name">alice</a></div>
        <time datetime="2026-05-22T15:55:11.000Z"></time>
        <article class="post-content"><p>fresh rendered body</p></article>
      </div>
      <li id="1" data-comment-id="101" class="content-item">
        <div class="author-info"><a href="/space/2" class="author-name">bob</a></div>
        <time datetime="2026-05-22T15:59:06.000Z"></time>
        <article class="post-content"><p>fresh rendered reply</p></article>
      </li>
    `);

    const topic = await getNodeSeekTopic('723705', { fetcher });

    expect(topic.title).toBe('Rendered topic title');
    expect(topic.contentHtml).toContain('fresh rendered body');
    expect(topic.contentHtml).not.toContain('stale body');
    expect(topic.replies[0]).toMatchObject({
      commentId: 101,
      contentHtml: expect.stringContaining('fresh rendered reply'),
      contentMarkdown: 'editable reply markdown',
      canEdit: true
    });
  });

  it.each(['xterm-row', ''])(
    'turns NodeSeek magic tabs with row class "%s" into readable mixed reports',
    async (rowClass) => {
      const fetcher = htmlFetcher(`
      <a class="post-title" href="/post-812712-1">[NQ] ZOUTER HK BGP Global - Lite新款 留档</a>
      <div id="0" data-comment-id="812712" class="content-item">
        <div class="author-info"><a href="/space/1" class="author-name">alice</a></div>
        <time datetime="2026-07-08T11:47:31.000Z"></time>
        <article class="post-content">
          <div class="nsk-magic-tabs enabled">
            <div class="nsk-magic-tab-title is-active"><span class="emoji">💻</span>基本信息</div>
            <div class="nsk-magic-tab-body">
               <div class="terminal-container embedMode">
                 <div class="xterm-rows">
                   <div class="${rowClass}"><span style="color: rgb(34, 211, 238)">硬件质量体检报告</span></div>
                   <div class="${rowClass}"><span class="xterm-fg-46 xterm-bg-18">KVM 虚拟机</span></div>
                   <div class="${rowClass}"><span>https://github.com/xykt/HardwareQuality</span></div>
                 </div>
                 <p>终端之外的说明</p>
                 <table><tbody><tr><td>套餐</td><td>Lite</td></tr></tbody></table>
               </div>
             </div>
            <div class="nsk-magic-tab-title"><span class="emoji">🎬</span>IP质量</div>
            <div class="nsk-magic-tab-body">
              <div class="terminal-container embedMode">
                <div class="xterm-rows">
                  <div class="${rowClass}"><span style="color: #34d399">IP质量检测完成</span></div>
                  <div class="${rowClass}"><span>报告链接：https://Report.Check.Place/ip/A19T91XBU.svg</span></div>
                </div>
              </div>
            </div>
            <div class="nsk-magic-tab-title"><span class="emoji">🌐</span>网络质量</div>
            <div class="nsk-magic-tab-body"><p><img src="https://i.111666.best/image/network.webp" alt="网络质量报告" /></p></div>
            <div class="nsk-magic-tab-title"><span class="emoji">📍</span>回程路由</div>
            <div class="nsk-magic-tab-body"><p><img src="https://i.111666.best/image/route.webp" alt="回程路由报告" /></p></div>
          </div>
          <p>项目地址 <a href="https://github.com/xykt/HardwareQuality">HardwareQuality</a></p>
        </article>
      </div>
    `);

      const topic = await getNodeSeekTopic('812712', { fetcher });
      const compiled = contentSplit.requirePreparedForumContent(topic.preparedContent, topic.contentHtml, {
        polls: topic.polls,
        role: 'opening',
        source: 'nodeseek',
        topicId: topic.id
      });
      const report = compiled.rows.find((row) => row.type === 'terminalReportHeader');
      const terminalRows = compiled.rows.filter((row) =>
        row.ancestorFrames.some((frame) => frame.kind === 'terminalTab')
      );
      const terminalCodeRows = terminalRows.filter((row) => row.type === 'codeBlock');

      expect(topic.contentHtml).not.toContain('forum-terminal-section');
      expectIncludes(topic.contentHtml, 'color: rgb(34, 211, 238)', 'color: #34d399');
      expect(topic.contentHtml).toMatch(
        /硬件质量体检报告<\/span><br\s*\/?><span style="color: #00ff00; background-color: #000087">KVM&nbsp;虚拟机/
      );
      expectIncludes(
        topic.contentHtml,
        'https://i.111666.best/image/network.webp',
        'https://i.111666.best/image/route.webp',
        'alt="网络质量报告"',
        'alt="回程路由报告"',
        'href="https://github.com/xykt/HardwareQuality"'
      );
      expectExcludes(topic.contentHtml, 'terminal-container', '[36m', '[32m', '[0m');
      expect(report?.tabs.map((tab) => tab.title)).toEqual(['💻基本信息', '🎬IP质量', '🌐网络质量', '📍回程路由']);
      const ids = report!.tabs.map((tab) => tab.id);
      expect(new Set(ids).size).toBe(4);
      const rowsByTab = ids.map((id) =>
        terminalRows.filter((row) =>
          row.ancestorFrames.some((frame) => frame.kind === 'terminalTab' && frame.tabId === id)
        )
      );
      expect(rowsByTab.flat()).toEqual(terminalRows);
      const [basic, ip, network, route] = rowsByTab;
      expect(basic!.some((row) => row.type === 'codeBlock' && row.text.includes('KVM 虚拟机'))).toBe(true);
      expect(ip!.some((row) => row.type === 'codeBlock' && row.text.includes('IP质量检测完成'))).toBe(true);
      expect(
        network!.some((row) => 'html' in row && row.html.includes('https://i.111666.best/image/network.webp'))
      ).toBe(true);
      expect(route!.some((row) => 'html' in row && row.html.includes('https://i.111666.best/image/route.webp'))).toBe(
        true
      );
      expect(terminalCodeRows.every((row) => row.variant === 'terminal')).toBe(true);
      expect(basic!.find((row) => row.type === 'richText' && row.html.includes('终端之外的说明'))).toBeTruthy();
      expect(basic!.find((row) => row.type === 'table' && row.html.includes('Lite'))).toBeTruthy();
      expect(
        terminalCodeRows.some((row) =>
          row.runs.some((run) => run.style?.color === '#00ff00' && run.style.backgroundColor === '#000087')
        )
      ).toBe(true);
      expect(compiled.rows.every((row) => !('html' in row) || !row.html.includes('<forum-terminal-report'))).toBe(true);
      expect(
        compiled.rows.some(
          (row) =>
            'html' in row &&
            row.html.includes('HardwareQuality') &&
            row.ancestorFrames.every((frame) => frame.kind !== 'terminalTab')
        )
      ).toBe(true);
    }
  );

  it('keeps NodeSeek edit metadata when refreshing rendered replies', async () => {
    const payload = encodeNodeSeekPostData({
      postId: 806638,
      title: 'NodeSeek reply refresh metadata',
      comments: [
        {
          commentId: 100,
          floorIndex: 0,
          poster: { name: 'gijia', uid: 18478, profile: '/space/18478' },
          markdown: '论坛邮箱！',
          time: { createdDate: '2026-07-04T06:06:00.000Z' }
        },
        {
          commentId: 812345,
          floorIndex: 12,
          poster: { name: '凡想世界', uid: 54874, isMe: true, profile: '/space/54874' },
          content: '<p>Discarded embedded copy</p>',
          markdown: '**editable source**',
          time: { createdDate: '2026-07-04T06:34:00.000Z' }
        }
      ]
    });
    const fetcher = htmlFetcher(`
      <script>${payload}</script>
      <a class="post-title" href="/post-806638-1">NodeSeek reply refresh metadata</a>
      <div id="0" data-comment-id="100" class="content-item">
        <div class="author-info"><a href="/space/18478" class="author-name">gijia</a></div>
        <time datetime="2026-07-04T06:06:00.000Z"></time>
        <article class="post-content"><p>论坛邮箱！</p></article>
      </div>
      <div id="12" data-comment-id="812345" class="content-item">
        <div class="author-info"><a href="/space/54874" class="author-name">凡想世界</a></div>
        <time datetime="2026-07-04T06:34:00.000Z"></time>
        <article class="post-content"><p>Bd</p></article>
      </div>
    `);

    const prepare = vi.spyOn(contentSplit, 'prepareSanitizedForumContent');
    try {
      const replies = await readNodeSeekPage('806638', { fetcher, order: 'oldest', limit: 30 });
      expect(replies.items[0]).toMatchObject({
        author: '凡想世界',
        authorId: '54874',
        commentId: 812345,
        floor: 12,
        contentHtml: '<p>Bd</p>',
        contentMarkdown: '**editable source**',
        canEdit: true,
        canLike: false
      });
      const reply = replies.items[0]!;
      expect(
        contentSplit.requirePreparedForumContent(reply.preparedContent, reply.contentHtml, {
          source: 'nodeseek',
          role: 'reply',
          topicId: '806638'
        }).rows
      ).toContainEqual(expect.objectContaining({ type: 'richText', html: expect.stringContaining('Bd') }));
      expect(prepare.mock.calls.map(([html]) => html)).not.toContainEqual(
        expect.stringContaining('Discarded embedded copy')
      );
    } finally {
      prepare.mockRestore();
    }
  });

  it('preserves explicit zero statistics for a new NodeSeek user', async () => {
    const fetcher = routeFetcher([memberStatsRoute(7, 'newbie', { nPost: 0, nComment: 0 })]);
    const profile = await getNodeSeekUserDetails('7', { fetcher });
    expect(fetcher).toHaveBeenCalledTimes(1);

    expect(profile).toMatchObject({ topicCount: 0, replyCount: 0, postCount: 0 });
  });

  for (const cursorType of ['topics', 'replies'] as const) {
    const replies = cursorType === 'replies';
    const endpoint = replies ? '/api/content/list-comments' : '/api/content/list-discussions';
    async function readActivity(fetcher: Fetcher, cursor?: string) {
      const profile = await getNodeSeekUserDetails('7', { fetcher });
      return (replies ? getNodeSeekUserReplies : getNodeSeekUserTopics)(profile, { fetcher, cursor });
    }
    const stats = (total: number) => (replies ? { nPost: 0, nComment: total } : { nPost: total, nComment: 0 });

    function activityPage(length: number, page = 1) {
      const rows = Array.from({ length }, (_, index) => {
        const post_id = (page - 1) * 15 + index + 1;
        return replies
          ? { post_id, title: `Reply topic ${post_id}`, floor_id: index + 1 }
          : { post_id, title: `Topic ${post_id}` };
      });
      return jsonResponse(replies ? { comments: rows } : { discussions: rows });
    }

    it.each([1, 15])(`stops NodeSeek user ${cursorType} when the known total is exactly %i rows`, async (total) => {
      const fetcher = routeFetcher([memberStatsRoute(7, 'newbie', stats(total)), [endpoint, activityPage(total)]]);
      const result = await readActivity(fetcher);
      expect(result.items).toHaveLength(total);
      expect(result.nextCursor).toBeNull();
    });

    it(`continues and then stops NodeSeek user ${cursorType} from the known total`, async () => {
      const fetcher = routeFetcher([
        memberStatsRoute(7, 'member', stats(16)),
        [
          endpoint,
          (input) => {
            const page = Number(new URL(input).searchParams.get('page'));
            return activityPage(page === 1 ? 15 : 1, page);
          }
        ]
      ]);
      const first = await readActivity(fetcher);
      expect(first.nextCursor).toBe('2');
      const second = await readActivity(fetcher, '2');
      expect(second.nextCursor).toBeNull();
      expect(second.items).toHaveLength(1);
    });

    it.each([
      [14, null],
      [15, '2']
    ] as const)(
      `falls back to the raw NodeSeek ${replies ? 'reply' : 'topic'} page size when the total is absent: %i rows`,
      async (length, cursor) => {
        const fetcher = routeFetcher([
          ['/api/account/getInfo/7', jsonResponse({ success: true, detail: { member_id: 7, member_name: 'member' } })],
          [endpoint, activityPage(length)]
        ]);
        const result = await readActivity(fetcher);
        expect(result.nextCursor).toBe(cursor);
      }
    );
    it(`does not continue from damaged NodeSeek user ${cursorType} pages unless a readable row survives`, async () => {
      const rows = [
        ...Array.from({ length: 11 }, () => ({})),
        { post_id: 'not-a-number', title: 'Broken link' },
        { post_id: [42], title: 'Array ID' },
        { post_id: 42, title: {} },
        { post_id: 43, title: '   ' }
      ];
      const fetcher = routeFetcher([
        ['/api/account/getInfo/7', jsonResponse({ success: true, detail: { member_id: 7, member_name: 'member' } })],
        [endpoint, () => jsonResponse(replies ? { comments: rows } : { discussions: rows })]
      ]);
      await expect(readActivity(fetcher, '2')).rejects.toMatchObject({ reason: 'parse_empty' });
      expect(fetcher.mock.calls.filter(([url]) => String(url).includes(endpoint))).toHaveLength(1);
      rows[0] = { post_id: 44, title: 'Readable' };
      const mixed = await readActivity(fetcher, '2');
      expect(mixed).toMatchObject({
        items: [replies ? { topicId: '44', topicTitle: 'Readable' } : { id: '44', title: 'Readable' }],
        nextCursor: '3'
      });
      expect(sourceDiagnosticSummary(mixed)?.isParseEmpty).toBe(false);
    });
  }

  it('resolves the exact NodeSeek username from the complete candidate list', async () => {
    const username = 'private-resolver-user';
    const memberList = [
      ...Array.from({ length: 40 }, (_, index) => ({
        member_id: index + 1,
        member_name: username + '-' + index
      })),
      { member_id: 8052, member_name: username }
    ];
    const fetcher = vi.fn(async (_input: string, _init?: RequestInit) => jsonResponse({ success: true, memberList }));

    const events = captureDiagnosticEvents();
    const user = await signedInGateway('nodeseek', fetcher).resolveNodeSeekUser({ username });
    expect(events.some((event) => event.operation === 'resolveUser')).toBe(true);
    expect(JSON.stringify(events)).not.toMatch(/account\/find|memberList|private-resolver-user/i);
    expect(user).toEqual({
      source: 'nodeseek',
      id: '8052',
      username,
      displayName: username,
      url: 'https://www.nodeseek.com/space/8052'
    });
    const [url, init] = fetcher.mock.calls[0];
    expect(url).toBe('https://www.nodeseek.com/api/account/find/' + username);
    expect(new Headers(init?.headers).get('User-Agent')).toBe('NodeSeek WebView UA');
    expect(browserFetchIntentFromInit(init)).toEqual({ owner: 'user', priority: 'foreground' });
  });

  it('rejects a known logged-out username resolution before transport', async () => {
    const fetcher = vi.fn();

    await expect(
      resolveNodeSeekUser('alice', {
        authenticated: false,
        fetcher
      })
    ).rejects.toMatchObject({
      source: 'nodeseek',
      loginRequired: true
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  function memberLookup(username: string, memberList: unknown, success = true) {
    const fetcher = vi.fn(async (_input: string, _init?: RequestInit) => jsonResponse({ success, memberList }));
    return { fetcher, result: resolveNodeSeekUser(username, { authenticated: true, fetcher }) };
  }

  function member(member_id: number | string, member_name: string) {
    return { member_id, member_name };
  }

  it.each([
    { members: [member(7, 'ALICE'), member(8, 'Alice')], id: '8', username: 'Alice' },
    { members: [member(7, 'ALICE')], id: '7', username: 'ALICE' }
  ])('uses the unique strict or case-insensitive match for $username', async ({ members, id, username }) => {
    await expect(memberLookup('Alice', members).result).resolves.toMatchObject({ id, username });
  });

  it.each([
    { label: 'ambiguous case-insensitive', memberList: [member(7, 'ALICE'), member(8, 'alice')] },
    { label: 'conflicting strict', memberList: [member(7, 'Alice'), member(8, 'Alice')] }
  ])('rejects $label NodeSeek username matches', async ({ memberList }) => {
    await expect(memberLookup('Alice', memberList).result).rejects.toThrow('用户名解析失败');
  });

  it('encodes a Unicode NodeSeek username in the resolver path', async () => {
    const { fetcher, result } = memberLookup('男朋友', [member(1414, '男朋友')]);
    await expect(result).resolves.toMatchObject({ id: '1414', username: '男朋友' });
    expect(fetcher.mock.calls[0]?.[0]).toBe(
      `https://www.nodeseek.com/api/account/find/${encodeURIComponent('男朋友')}`
    );
  });

  it('rejects a non-numeric NodeSeek profile id before transport', async () => {
    const fetcher = vi.fn();

    await expect(getNodeSeekUserDetails('alice', { fetcher })).rejects.toThrow('数字用户 ID');
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('rejects a NodeSeek profile response for a different canonical UID', async () => {
    const fetcher = vi.fn(async () =>
      jsonResponse({
        success: true,
        detail: { member_id: 8, member_name: 'alice' }
      })
    );

    await expect(getNodeSeekUserDetails('7', { fetcher })).rejects.toThrow('身份不匹配');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('rejects an unsuccessful NodeSeek username response even if it contains candidates', async () => {
    await expect(memberLookup('alice', [member(7, 'alice')], false).result).rejects.toThrow('用户名解析失败');
  });

  it('surfaces NodeSeek username lookup rate limiting without selecting a fallback user', async () => {
    const fetcher = textFetcher('rate limited', { status: 429 });

    await expect(
      resolveNodeSeekUser('alice', {
        authenticated: true,
        fetcher
      })
    ).rejects.toThrow('HTTP 429');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['no exact match', [member(7, 'alice-other')]],
    ['invalid member id', [member('not-numeric', 'alice')]],
    ['invalid candidate payload', {}]
  ] as const)('rejects %s when resolving a NodeSeek username', async (_label, memberList) => {
    await expect(memberLookup('alice', memberList).result).rejects.toThrow('用户名解析失败');
  });

  it('cancels NodeSeek username resolution through its AbortSignal', async () => {
    const controller = new AbortController();
    const fetcher = abortableHangingFetcher(() => Object.assign(new Error('aborted'), { name: 'AbortError' }));

    const pending = signedInGateway('nodeseek', fetcher).resolveNodeSeekUser({
      username: 'alice',
      signal: controller.signal
    });
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
    controller.abort();

    await expect(pending).rejects.toThrow('请求已取消');
    expect(fetcher.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  });

  it('rejects an empty NodeSeek username before transport', async () => {
    const fetcher = vi.fn();

    await expect(
      resolveNodeSeekUser('   ', {
        authenticated: true,
        fetcher
      })
    ).rejects.toThrow('用户名不能为空');
    expect(fetcher).not.toHaveBeenCalled();
  });

  function searchRoute(param: string, rows: string) {
    return [(input: string) => input.includes('/search?') && input.includes(param), html(postListHtml(rows))] as const;
  }

  it.each([
    ['3 折', '无合理搜索词字段😭'],
    [' 一 ', '搜索词太短😭']
  ])('displays the NodeSeek search rejection page message for %s', async (query, message) => {
    const fetcher = vi.fn(
      async (_input: string) => new Response(nodeSeekSearchRejectionHtml(message), { status: 404 })
    );

    await expect(searchNodeSeek(query, fetcher)).rejects.toMatchObject({ message, status: 404 });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(new URL(fetcher.mock.calls[0]![0]).searchParams.get('q')).toBe(query.trim());
  });

  it.each(['🧧', 'AI'])('accepts a short NodeSeek query %s when the site returns results', async (query) => {
    const fetcher = vi.fn(async (_input: string) =>
      html(postListHtml('<li class="post-list-item"><a href="/post-202-1">匹配的主题</a></li>'))
    );

    const result = await searchNodeSeek(query, fetcher);

    expect(result.items.map((item) => item.id)).toEqual(['202']);
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
      'https://www.nodeseek.com/search?q=' + encodeURIComponent(query)
    ]);
  });

  it('keeps HTTP 404 for NodeSeek search when the error page has no recognized notice', async () => {
    const fetcher = textFetcher(
      '<div id="nsk-body"><div id="nsk-body-left"><div><div>Unrelated page</div></div></div></div>',
      {
        status: 404
      }
    );

    await expect(searchNodeSeek('missing', fetcher)).rejects.toThrow('HTTP 404');
  });

  it('refuses anonymous NodeSeek adapter search without transport', async () => {
    const fetcher = vi.fn();

    await expect(searchTopics({ source: 'nodeseek', query: 'codex', fetcher })).rejects.toMatchObject({
      kind: 'login-required',
      source: 'nodeseek'
    });
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('keeps empty NodeSeek search pages empty when shell links and embedded topics remain', async () => {
    const stalePayload = encodeNodeSeekPayload({
      rotateTopics: [nodeSeekRotatingTopic(305, 'stale shell result', 'alice', '2026-05-21T00:00:00.000Z')]
    });
    const fetcher = vi.fn(async (_input: string) =>
      html(`
      <script>${stalePayload}</script>
      <form action="/search"><input name="q" value="missing" /></form>
      <ul class="post-list"></ul>
      <footer>
        <a href="/post-301-1">shell link one</a>
        <a href="/post-302-1">shell link two</a>
        <a href="/post-303-1">shell link three</a>
      </footer>
    `)
    );

    const search = await searchNodeSeek('missing', fetcher);
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual(['https://www.nodeseek.com/search?q=missing']);
    expect(search.items).toEqual([]);
    expect(sourceDiagnosticSummary(search)).toMatchObject({
      parserVariant: 'rendered-search',
      candidateCount: 0,
      validCount: 0,
      droppedCount: 0,
      isExpectedEmpty: true,
      isParseEmpty: false
    });
  });

  it.each([200, 429])('preserves an explicit NodeSeek search JSON rejection with status %i', async (status) => {
    const body = '{"success":false,"message":"每隔2秒可以操作一次"}';
    const response = status === 200 ? forumBrowserResponse(body, false) : new Response(body, { status });
    const fetcher = vi.fn(async (_input: string) => response);

    const request = searchNodeSeek('AI', fetcher);
    await expect(request).rejects.toMatchObject({ message: '每隔2秒可以操作一次', status });
    await expect(request).rejects.not.toMatchObject({ reason: 'cloudflare' });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0]?.[0]).toBe('https://www.nodeseek.com/search?q=AI');
  });

  it.each([
    '',
    '<main>Temporary server error, please retry</main>',
    '<div class="alert">Temporary server error, please retry</div>',
    '<div class="notice">Temporary server error, please retry</div>',
    `<div class="alert">Temporary server error, please retry</div><script>${nodeSeekPayload}</script>`,
    '<main><form action="/search"><input name="q" value="retry" /></form></main>',
    '{"success":"false","message":"Not an explicit rejection"}',
    '{"success":false,"message":',
    '{"success":false,"message":{"text":"Not a string"}}',
    '{"success":false,"message":"  "}',
    '[{"success":false,"message":"Not an object response"}]'
  ])('keeps an unconfirmed NodeSeek search page retryable: %j', async (body) => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(html(body))
      .mockResolvedValueOnce(html(postListHtml('')));

    await expect(searchNodeSeek('retry', fetcher, { page: 2 })).rejects.toThrow(
      'NodeSeek 搜索页结果没有加载完成，请重试'
    );
    await expect(searchNodeSeek('retry', fetcher, { page: 2 })).resolves.toMatchObject({
      items: [],
      hasMore: false,
      nextPage: null
    });
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
      'https://www.nodeseek.com/search?q=retry&page=2',
      'https://www.nodeseek.com/search?q=retry&page=2'
    ]);
  });

  it.each([
    '<div class="empty-state">没有找到相关内容</div>',
    ...['rotateTopics', 'topicList', 'posts'].flatMap((key) => {
      const payload = encodeNodeSeekPayload({ [key]: [] });
      return [`<script>${payload}</script>`, `<div data-page="${payload}"></div>`];
    })
  ])('preserves a confirmed empty NodeSeek search response: %j', async (body) => {
    const search = await searchNodeSeek('missing', htmlFetcher(body));

    expect(search).toMatchObject({ items: [], hasMore: false, nextPage: null });
    expect(sourceDiagnosticSummary(search)).toMatchObject({ isExpectedEmpty: true, isParseEmpty: false });
  });

  it('rejects a NodeSeek search page with only unreadable rows', async () => {
    const broken = postListHtml('<li class="post-list-item"><div class="post-title"></div></li>');
    await expect(searchNodeSeek('test', htmlFetcher(broken))).rejects.toMatchObject({ reason: 'parse_empty' });
  });

  it('surfaces NodeSeek site search failures instead of filtering the latest feed', async () => {
    const fetcher = vi.fn(async (_input: string) => {
      throw new Error('NodeSeek search failed');
    });

    await expect(searchNodeSeek('failure', fetcher)).rejects.toThrow('NodeSeek search failed');
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual(['https://www.nodeseek.com/search?q=failure']);
  });

  it('reports and reads the next NodeSeek search page', async () => {
    const fetcher = routeFetcher([
      searchRoute(
        'page=2',
        `<script>${nodeSeekPayload}</script>` +
          searchRowHtml(203, 'GPT second page result', '<time datetime="2026-05-20T00:00:00.000Z"></time>')
      ),
      [
        /.*/,
        html(
          postListHtml(
            searchRowHtml(202, 'GPT first page result'),
            '<a rel="next" href="/search?q=GPT&page=2">Next</a>'
          )
        )
      ]
    ]);

    const first = await searchNodeSeek('GPT', fetcher);
    const second = await searchNodeSeek('GPT', fetcher, { page: first.nextPage ?? 2 });

    expect(first.items.map((item) => item.id)).toEqual(['202']);
    expect(first.hasMore).toBe(true);
    expect(first.nextPage).toBe(2);
    expect(second.items.map((item) => item.id)).toEqual(['203']);
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
      'https://www.nodeseek.com/search?q=GPT',
      'https://www.nodeseek.com/search?q=GPT&page=2'
    ]);
  });

  it.each([
    ['postTime', undefined],
    ['replyTime', 'replyTime']
  ] as const)('requests the NodeSeek feed by %s and leaves cookies to the native jar', async (sort, feedFilter) => {
    const fetcher = vi.fn(async (_input: string, _init?: RequestInit) => html(`<script>${nodeSeekPayload}</script>`));

    await getFeed({ source: 'nodeseek', feedFilter, fetcher, nodeSeekUserAgent: 'NodeSeek WebView UA' });

    expect(fetcher.mock.calls.map(([url]) => url)).toEqual(['https://www.nodeseek.com/?sortBy=' + sort]);
    const headers = new Headers(fetcher.mock.calls[0]?.[1]?.headers);
    expect(headers.get('User-Agent')).toBe('NodeSeek WebView UA');
    expect(headers.has('Cookie')).toBe(false);
  });

  it('marks visible NodeSeek reads ahead of background account refresh', async () => {
    const accountPayload = encodeNodeSeekPayload({
      user: { uid: 42, username: 'alice' }
    });
    const visibleFetcher = vi.fn<Fetcher>(async () => html(`<script>${nodeSeekPayload}</script>`));
    const accountFetcher = vi.fn<Fetcher>(async () => html(`<script>${accountPayload}</script>`));

    const gateway = signedInGateway('nodeseek', visibleFetcher);
    const feed = await gateway.getFeed({ source: 'nodeseek' });
    const categories = await gateway.getCategories({ source: 'nodeseek' });
    const user = await getNodeSeekCurrentUserIdentity({ fetcher: accountFetcher });

    const visibleIntents = visibleFetcher.mock.calls.map(([, init]) => browserFetchIntentFromInit(init));
    const accountIntent = browserFetchIntentFromInit(accountFetcher.mock.calls[0]?.[1]);

    expect(feed.items[0]?.id).toBe('101');
    expect(categories.items[0]?.id).toBe('tech');
    expect(user.id).toBe('42');
    expect(visibleIntents).toEqual([
      { owner: 'feed', priority: 'foreground' },
      { owner: 'feed', priority: 'foreground' }
    ]);
    expect(accountIntent).toEqual({ owner: 'account', priority: 'background' });
  });

  it('reports Chinese NodeSeek Cloudflare HTML as a verification requirement', async () => {
    const fetcher = htmlFetcher(
      '<html><title>请稍候…</title><body>正在进行安全验证。本网站使用安全服务防护恶意自动程序。</body></html>'
    );

    await expect(getFeed({ source: 'nodeseek', fetcher })).rejects.toMatchObject({
      source: 'nodeseek',
      reason: 'cloudflare',
      message: 'NodeSeek 需要完成 Cloudflare 验证'
    });
  });

  it('uses rendered NodeSeek rows ahead of stale shell data and footer links', async () => {
    const fetcher = htmlFetcher(`
      <script>${nodeSeekPayload}</script>
      <ul>
        <li class="post-list-item">
          <a href="/space/48872"><img src="/avatar/48872.png" alt="我是ikun"></a>
          <div class="post-list-content">
            <div class="post-title"><a href="/post-743001-1">【求助】Claude使用Google pay绑定国内visa信用卡订阅有风险吗？</a></div>
            <div class="post-info">
              <span class="info-item info-author"><a href="/space/48872">我是ikun</a></span>
              <span class="info-item info-views"><span title="64 views">64</span></span>
              <span title="2 comments" class="info-item info-comments-count"><span title="3 comments">2</span></span>
              <a href="/post-743001-1#2" class="info-item info-last-comment-time">
                <time title="2026-05-23 00:06:25" datetime="2026-05-22T16:06:25.000Z">3min ago</time>
              </a>
              <a href="/categories/daily" class="info-item">日常</a>
            </div>
          </div>
        </li>
      </ul>
      <footer><a href="/post-6800-1"><li>Premium Provider</li></a></footer>
    `);

    const feed = await getFeed({ source: 'nodeseek', fetcher });

    expect(feed.items).toHaveLength(1);
    expect(feed.items[0]).toMatchObject({
      id: '743001',
      title: '【求助】Claude使用Google pay绑定国内visa信用卡订阅有风险吗？',
      author: '我是ikun',
      replyCount: 2,
      viewCount: 64,
      categoryId: 'daily',
      category: '日常',
      lastReplyAt: '2026-05-22T16:06:25.000Z'
    });
  });

  it('reads rendered NodeSeek category links when embedded category data is absent', async () => {
    const fetcher = htmlFetcher(`
      <nav>
        <a href="/categories/daily">日常</a>
        <a href="/categories/%E0%A4%A">坏分类</a>
        <a href="/categories/tech">技术</a>
      </nav>
      <ul>
        <li class="post-list-item">
          <div class="post-title"><a href="/post-743001-1">NodeSeek topic</a></div>
          <a href="/categories/DAILY">重复</a>
        </li>
      </ul>
    `);

    const categories = await getCategories({ source: 'nodeseek', fetcher });

    expect(categories.items).toEqual([
      { source: 'nodeseek', id: 'daily', name: '日常' },
      { source: 'nodeseek', id: 'tech', name: '技术' }
    ]);
  });

  it('keeps rendered NodeSeek image and video stickers in replies', async () => {
    const fetcher = htmlFetcher(`
      <main>
        <article class="post-detail">
          <h1 class="post-title">sticker topic</h1>
          <div class="post-info">
            <span class="info-author"><a href="/space/1">alice</a></span>
            <time datetime="2026-05-22T16:00:00.000Z"></time>
          </div>
          <div class="post-content"><p>正文</p></div>
        </article>
        <section class="comment-list">
          <div class="comment-item" id="comment-201">
            <a href="/space/2" class="comment-author">BettyFord</a>
            <time datetime="2026-05-22T16:01:00.000Z"></time>
            <div class="comment-content">
              <p><video autoplay="" loop="" muted="" playsinline="" class="sticker" width="100" height="100">
                <source src="/static/image/sticker/emoji/35.webm" type="video/webm">
                <source src="/static/image/sticker/emoji/35.mov" type="video/mp4">
              </video></p>
            </div>
          </div>
          <div class="comment-item" id="comment-202">
            <a href="/space/3" class="comment-author">7olove</a>
            <time datetime="2026-05-22T16:02:00.000Z"></time>
            <div class="comment-content"><p><img class="sticker" src="/static/image/sticker/ac/01.png" loading="lazy" alt="ac01"> 拉段了吗</p></div>
          </div>
        </section>
      </main>
    `);

    const topic = await getTopic({ source: 'nodeseek', id: '797740', fetcher });

    expect(topic.replies[0].contentHtml).toContain('<forum-video-sticker');
    expect(topic.replies[0].contentHtml).toContain('src="https://www.nodeseek.com/static/image/sticker/emoji/35.webm"');
    expect(topic.replies[0].contentHtml).toContain(
      'data-fallback-src="https://www.nodeseek.com/static/image/sticker/emoji/35.png"'
    );
    expect(topic.replies[0].contentHtml).toContain('class="sticker"');
    expect(topic.replies[0].contentHtml).not.toContain('<video');
    expect(topic.replies[1].contentHtml).toContain('src="https://www.nodeseek.com/static/image/sticker/ac/01.png"');
    expect(topic.replies[1].contentHtml).toContain('class="sticker"');
  });

  it('reads rendered NodeSeek topic title from meta fallback', async () => {
    const fetcher = htmlFetcher(
      htmlShell(
        '<div id="0" class="content-item"><article class="post-content"><p>meta fallback 正文</p></article></div>',
        '<meta property="og:title" content="NodeSeek meta title" />'
      )
    );

    const topic = await getTopic({ source: 'nodeseek', id: '743012', fetcher });

    expect(topic.title).toBe('NodeSeek meta title');
    expect(topic.contentHtml).toContain('meta fallback 正文');
  });

  it.each([
    [
      'reads rendered NodeSeek topic bodies from content containers inside topic rows',
      '743019',
      '',
      'content 容器正文'
    ],
    [
      'does not treat readable NodeSeek content containers as restricted because of page notices',
      '743021',
      '<div class="notice">登录后才能回复该主题。</div>',
      'content 容器正文可正常阅读'
    ]
  ])('%s', async (_name, id, notice, text) => {
    const fetcher = htmlFetcher(
      htmlShell(
        `${notice}<div id="0" class="content-item"><div class="content"><p>${text}</p></div></div>`,
        '<meta property="og:title" content="NodeSeek content container title" />'
      )
    );
    const topic = await getTopic({ source: 'nodeseek', id, fetcher });
    expect(topic.title).toBe('NodeSeek content container title');
    expect(topic.contentHtml).toContain(text);
    expect(topic.accessRequirement).toBeUndefined();
  });

  it.each([
    [
      'shows NodeSeek restricted topic notices instead of a parse failure',
      '743013',
      '<div id="nsk-body"><div id="nsk-body-left"><p>权限不足，需要等级 2 才能查看该主题。</p></div></div>',
      '权限不足，需要等级 2 才能查看该主题。',
      'level',
      '需等级'
    ],
    [
      'reads NodeSeek restricted notices wrapped in rendered topic containers',
      '743018',
      '<div class="content-item"><div class="notice">登录后才能查看该主题。</div></div>',
      '登录后才能查看该主题。',
      'login',
      '需登录'
    ],
    [
      'reads NodeSeek restricted notices when an empty body placeholder is present',
      '743020',
      '<div class="post-detail"><div class="post-content"></div><div class="notice">权限不足，需要等级 3 才能查看该主题。</div></div>',
      '权限不足，需要等级 3 才能查看该主题。',
      'level',
      '需等级'
    ]
  ])('%s', async (_name, id, body, notice, type, label) => {
    const topic = await getTopic({ source: 'nodeseek', id, fetcher: htmlFetcher(htmlShell(body)) });
    expect(topic.title).toBe('受限帖子');
    expect(topic.contentHtml).toContain(notice);
    expect(topic.accessRequirement).toMatchObject({ type, label });
  });

  it.each([
    [
      '743016',
      'maintenance',
      '<div id="nsk-body"><div id="nsk-body-left"><p>页面暂时无法显示，请稍后重试。</p></div></div>'
    ],
    ['743017', 'error', '<div class="content">临时错误页，不是主题正文。</div>']
  ])('rejects NodeSeek shell %s (%s) instead of returning a topic', async (id, title, body) => {
    const fetcher = htmlFetcher(htmlShell(body, `<title>NodeSeek ${title}</title>`));
    await expect(getTopic({ source: 'nodeseek', id, fetcher })).rejects.toThrow('NodeSeek 主题解析失败');
  });

  it.each([
    ['743014', 'NodeSeek normal permission discussion', '', '这里讨论等级查看和登录提示文案，但帖子本身可以正常阅读。'],
    [
      '743015',
      'NodeSeek topic with login notice',
      '<div class="notice">请登录后回复该主题。</div>',
      '正文可以正常阅读。'
    ]
  ])('keeps ordinary NodeSeek topics readable (%s, %s)', async (id, title, notice, body) => {
    const fetcher = htmlFetcher(`<main>${notice}<article class="post-detail">
      <h1 class="post-title">${title}</h1>
      <div class="post-content"><p>${body}</p></div>
    </article></main>`);
    const topic = await getTopic({ source: 'nodeseek', id, fetcher });
    expect(topic.title).toBe(title);
    expect(topic.contentHtml).toContain(body);
    expect(topic.accessRequirement).toBeUndefined();
  });

  it('does not treat rendered NodeSeek category links as topic authors', async () => {
    const fetcher = htmlFetcher(`
      <main>
        <article class="post-detail">
          <h1 class="post-title">NodeSeek category author regression</h1>
          <div class="post-info">
            <a href="/categories/bug">Bugs</a>
            <time datetime="2026-05-25T03:34:00.000Z">2026-05-25 11:34</time>
          </div>
          <div class="post-content"><p>body</p></div>
        </article>
      </main>
    `);

    const topic = await getTopic({ source: 'nodeseek', id: '743002', fetcher });

    expect(topic).toMatchObject({
      categoryId: 'bug',
      category: 'Bugs'
    });
    expect(topic.author).toBe('');
    expect(topic.authorId).toBeUndefined();
    expect(topic.authorUrl).toBeUndefined();
  });

  it('reads rendered NodeSeek content-item authors and replies', async () => {
    const fetcher = htmlFetcher(`
      <a class="post-title" href="/post-743001-1">【求助】Claude使用Google pay绑定国内visa信用卡订阅有风险吗？</a>
      <div id="0" data-comment-id="10232616" class="content-item">
        <div class="author-info"><a href="/space/48872"><img src="/avatar/48872.png" alt="我是ikun"></a><a href="/space/48872" class="author-name">我是ikun</a><span class="is-poster">楼主</span></div>
        <span class="date-created"><time datetime="2026-05-22T15:55:11.000Z">1h ago</time></span>
        <span class="content-category">in <a href="/categories/daily">日常</a></span>
        <a href="#0" class="floor-link">#0</a>
        <article class="post-content"><p>如题，希望有经验的朋友分享一下，感谢</p></article>
      </div>
      <li id="1" data-comment-id="10232667" class="content-item">
        <div class="author-info"><a href="/space/26953"><img src="/avatar/26953.png" alt="纳西妲"></a><a href="/space/26953" class="author-name">纳西妲</a></div>
        <span class="date-created"><time datetime="2026-05-22T15:59:06.000Z">1h ago</time></span>
        <a href="#1" class="floor-link">#1</a>
        <article class="post-content"><p>都用 Google Pay 了肯定没风险</p></article>
      </li>
    `);

    const topic = await getTopic({ source: 'nodeseek', id: '743001', fetcher });

    expect(topic).toMatchObject({
      title: '【求助】Claude使用Google pay绑定国内visa信用卡订阅有风险吗？',
      author: '我是ikun',
      authorAvatar: 'https://www.nodeseek.com/avatar/48872.png',
      commentId: 10232616,
      categoryId: 'daily'
    });
    expect(topic.replies[0]).toMatchObject({
      author: '纳西妲',
      authorAvatar: 'https://www.nodeseek.com/avatar/26953.png',
      floor: 1,
      commentId: 10232667,
      contentHtml: expect.stringContaining('都用 Google Pay')
    });
  });

  it.each(['postTime', 'replyTime'] as const)(
    'passes the NodeSeek %s sort and category through site search',
    async (sort) => {
      const fetcher = vi.fn<Fetcher>(async () => html(postListHtml('')));
      await searchNodeSeek('GPT', fetcher, { filter: { source: 'nodeseek', category: 'tech', sort } });
      expect(fetcher.mock.calls.map(([input]) => Array.from(new URL(String(input)).searchParams).sort())).toEqual([
        [
          ['category', 'tech'],
          ['q', 'GPT'],
          ['sortBy', sort]
        ]
      ]);
    }
  );
});
