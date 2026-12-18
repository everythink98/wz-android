import { jsonResponse } from '../../helpers/jsonResponse';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getCategories, getFeed } from '@/sources/feedRead';
import { searchTopics } from '@/sources/searchRead';
import { getReplies, getReply, getTopic } from '@/sources/sourceRead';
import {
  completeWindowCursor,
  firstReplyData,
  mergedReplyPages,
  nextReplyPage,
  previousReplyPage,
  type ReplyPage
} from '@/features/topic/model/replyPagination';
import { isLinuxDoCloudflareError } from '@/sources/errors';
import { browserFetchIntentFromInit } from '@/platform/network/browserFetchIntent';
import {
  getLinuxDoCurrentUserIdentity,
  getLinuxDoUserDetails,
  getLinuxDoUserTopics,
  getLinuxDoUserReplies
} from '@/sources/linuxdo/account';
import { searchLinuxDoSemantic, searchLinuxDoTags, searchLinuxDoUsers } from '@/sources/linuxdo/search';
import { requirePreparedForumContent } from '@/domain/forum/topicContentSplit';
import {
  sourceDiagnosticSummary,
  mergeSourceDiagnosticSummaries
} from '@/platform/diagnostics/sourceDiagnosticSummary';
import { DEFAULT_SEARCH_FILTERS } from '@/domain/forum/searchFilters';
import { setDiagnosticWriter } from '@/platform/diagnostics/diagnostics';

const { emptySecureStore } = await vi.hoisted(() => import('../../helpers/storageMocks'));
vi.mock('expo-secure-store', emptySecureStore);

vi.mock('react-native', () => ({ NativeModules: {} }));

import { routeFetcher, failingRoute, unexpectedRoute } from './fixtures';
import { expectExcludes, expectIncludes } from '../../unit/checks';
import { testForumUser } from '../../helpers/topicFixtures';
import { textFetcher } from '../../helpers/textFetcher';

const ALICE_USER = { id: 7, username: 'alice', name: 'Alice' };
const ALICE_PROFILE = testForumUser('linuxdo', 'alice', 'alice');

function singlePostTopic(
  id: number,
  title: string,
  slug: string,
  created_at = '2026-05-21T00:00:00.000Z',
  extra?: Record<string, unknown>
) {
  return { id, title, slug, created_at, bumped_at: created_at, posts_count: 1, ...extra };
}

function streamPost(
  { id, floor }: { id: number; floor: number },
  username: string,
  cooked: string,
  createdAtOrExtra: string | Record<string, unknown> = '2026-05-20T00:00:00.000Z',
  extra?: Record<string, unknown>
): Record<string, unknown> {
  const created_at = typeof createdAtOrExtra === 'string' ? createdAtOrExtra : '2026-05-20T00:00:00.000Z';
  const overrides = typeof createdAtOrExtra === 'string' ? extra : createdAtOrExtra;
  return { id, post_number: floor, username, cooked, created_at, ...overrides };
}

function topicResponse(
  id: number,
  title: string,
  stream: number[] | undefined,
  posts: Record<string, unknown>[],
  extra?: Record<string, unknown>
) {
  return jsonResponse({
    id,
    title,
    created_at: '2026-05-20T00:00:00.000Z',
    ...(stream ? { posts_count: stream.length } : {}),
    ...extra,
    post_stream: { ...(stream ? { stream } : {}), posts }
  });
}

function indexedTopic(stream: number[], embedded: number[], anchor?: number[]) {
  const post = (id: number) => streamPost({ id, floor: id - 99 }, 'author', `<p>${id}</p>`);
  const fill = vi.fn((ids: string[]) => jsonResponse({ post_stream: { posts: ids.map((id) => post(Number(id))) } }));
  const fetcher = async (input: string) => {
    const url = new URL(input);
    if (url.pathname === '/t/42/posts.json') return fill(url.searchParams.getAll('post_ids[]'));
    const ids = anchor && url.pathname === '/t/42/5.json' ? anchor : embedded;
    return topicResponse(42, 'Topic', stream, ids.map(post));
  };
  return { input: { source: 'linuxdo' as const, id: '42', fetcher }, fill };
}

async function loadReplyPage(input: Parameters<typeof getReplies>[0]): Promise<ReplyPage> {
  const page = await getReplies(input);
  return { ...page, requestedPage: page.currentPage!, requestedOffset: page.currentOffset! };
}

function topicListResponse(
  topics: Record<string, unknown>[],
  {
    users = [],
    categories,
    more_topics_url
  }: {
    users?: Record<string, unknown>[];
    categories?: Record<string, unknown>[];
    more_topics_url?: string | null;
  } = {}
) {
  return jsonResponse({
    topic_list: { topics, ...(more_topics_url !== undefined ? { more_topics_url } : {}) },
    users,
    ...(categories ? { categories } : {})
  });
}

function aliceSummary(summary?: Record<string, unknown>, topics?: Record<string, unknown>[]) {
  return jsonResponse({
    user_summary: { ...summary, user: ALICE_USER },
    ...(topics ? { topics } : {})
  });
}

function replyAction(id: number) {
  return {
    post_id: id,
    topic_id: 100 + id,
    post_number: id,
    title: `reply topic ${id}`,
    slug: `reply-topic-${id}`,
    created_at: '2026-05-20T00:00:00.000Z'
  };
}

function testLinuxDoAccess() {
  return { authenticated: true, userAgent: 'LinuxDo WebView UA' };
}

function searchLinuxDo(
  query: string,
  fetcher: Parameters<typeof searchTopics>[0]['fetcher'],
  extra?: Omit<Parameters<typeof searchTopics>[0], 'source' | 'query' | 'fetcher' | 'discourseAuth'>
) {
  return searchTopics({ source: 'linuxdo', query, fetcher, discourseAuth: testLinuxDoAccess(), ...extra });
}

function semanticSearch(query: string, fetcher: Parameters<typeof searchTopics>[0]['fetcher']) {
  return searchLinuxDoSemantic(query, { fetcher, linuxDoAccess: testLinuxDoAccess() });
}

function callUrl(fetcher: { mock: { calls: unknown[][] } }, index = 0) {
  return new URL(String(fetcher.mock.calls[index]?.[0]));
}

function callInit(fetcher: { mock: { calls: unknown[][] } }, index = 0) {
  return fetcher.mock.calls[index]?.[1] as RequestInit | undefined;
}

const csrfRoute = (prefix = 'linux.do'): [string, Response] => [
  `${prefix}/session/csrf.json`,
  jsonResponse({ csrf: 'csrf-token' })
];

describe('Android local sources', () => {
  afterEach(() => {
    setDiagnosticWriter(null);
  });

  it('displays linux.do author names with their trust levels and links by username across lists, topics and replies', async () => {
    const fetcher = routeFetcher([
      [
        '/latest.json',
        topicListResponse(
          [
            singlePostTopic(42, 'linux.do list topic', 'linux-list-topic', '2026-05-20T00:00:00.000Z', {
              posters: [{ user_id: 7, description: 'Original Poster' }],
              notification_level: 1
            })
          ],
          { users: [{ id: 7, username: 'alice', name: '山月', trust_level: 4 }] }
        )
      ],
      [
        '/t/42.json',
        topicResponse(
          42,
          'linux.do detail topic',
          undefined,
          [
            streamPost({ id: 100, floor: 1 }, 'alice', '<p>body</p>', { name: '山月', trust_level: 4 }),
            streamPost({ id: 101, floor: 2 }, 'bob', '<p>reply</p>', '2026-05-20T00:01:00.000Z', {
              name: ' ',
              display_username: '青禾',
              trust_level: 2
            })
          ],
          { slug: 'linux-detail-topic', posts_count: 2, notification_level: 1 }
        )
      ],
      unexpectedRoute()
    ]);

    const feed = await getFeed({ source: 'linuxdo', fetcher });
    const topic = await getTopic({ source: 'linuxdo', id: '42', fetcher });

    for (const opening of [feed.items[0], topic]) {
      expect(opening).toMatchObject({
        author: '山月',
        authorId: 'alice',
        authorUrl: 'https://linux.do/u/alice',
        authorLevelLabel: 'Lv4'
      });
    }
    expect(topic.replies[0]).toMatchObject({
      author: '青禾',
      authorId: 'bob',
      authorUrl: 'https://linux.do/u/bob',
      authorLevelLabel: 'Lv2'
    });
  });

  it('renders the available linux.do subset when hydration omits one stream post', async () => {
    const fetcher = routeFetcher([
      [
        '/posts.json',
        jsonResponse({
          post_stream: {
            posts: [streamPost({ id: 32, floor: 32 }, 'reply 32', '<p>32</p>', '2026-05-20T00:32:00.000Z')]
          }
        })
      ],
      [
        /.*/,
        jsonResponse({
          id: 42,
          title: 'linux.do topic',
          created_at: '2026-05-20T00:00:00.000Z',
          post_stream: {
            stream: Array.from({ length: 40 }, (_, index) => index + 1),
            posts: [{ id: 1, username: 'alice', cooked: '<p>body</p>', created_at: '2026-05-20T00:00:00.000Z' }]
          }
        })
      ]
    ]);

    const replies = await getReplies({
      source: 'linuxdo',
      id: '42',
      order: 'oldest',
      position: { kind: 'cursor', page: 16, offset: 30 },
      limit: 2,
      fetcher
    });
    expect(replies.items.map((reply) => reply.floor)).toEqual([32]);
    expect(replies).toMatchObject({
      completeness: 'partial',
      currentPage: 16,
      currentOffset: 30,
      nextPage: 17,
      nextOffset: 32,
      hasMore: true,
      totalCount: 39
    });
    expect(fetcher.mock.calls.map((call) => call[0])).toEqual([
      'https://linux.do/t/42.json',
      expect.stringContaining('https://linux.do/t/42/posts.json')
    ]);
  });

  it('stops the linux.do topic cursor at the first missing post identity', async () => {
    const topic = await getTopic({
      source: 'linuxdo',
      id: '42',
      fetcher: vi.fn(async () =>
        jsonResponse({
          id: 42,
          title: 'linux.do topic',
          created_at: '2026-05-20T00:00:00.000Z',
          posts_count: 5,
          post_stream: {
            stream: [1, 2, 3, 4, 5],
            posts: [
              { id: 1, post_number: 1, username: 'op', cooked: '<p>body</p>', created_at: null },
              { id: 2, post_number: 2, username: 'first', cooked: '', created_at: null },
              {},
              { id: 4, post_number: 4, username: 'last', cooked: '', created_at: null }
            ]
          }
        })
      )
    });

    expect(topic.replies.map(({ commentId }) => commentId)).toEqual([2, 4]);
    expect(topic).toMatchObject({ replyCompleteness: 'partial', replyNextOffset: 1 });
  });

  it.each([
    { size: 31, gap: 101, unavailable: false },
    { size: 31, gap: 102, unavailable: false },
    { size: 31, gap: 101, unavailable: true },
    { size: 31, gap: 102, unavailable: true },
    { size: 3, gap: 102, unavailable: true }
  ])(
    'preserves stream order through real linux.do page projection ($size replies, missing $gap, failed first read $unavailable, TOPIC-03)',
    async ({ size, gap, unavailable }) => {
      const stream = Array.from({ length: size + 1 }, (_, i) => 100 + i);
      const embedded = stream.filter((id) => id !== gap);
      const { input, fill } = indexedTopic(stream, embedded);
      if (unavailable) fill.mockReturnValueOnce(new Response('', { status: 503 }));
      const detail = await getTopic(input);
      const data = firstReplyData(detail, 'oldest')!;
      expect(mergedReplyPages(data).map((item) => item.commentId)).toEqual(
        unavailable ? embedded.slice(1) : stream.slice(1, 31)
      );
      if (unavailable) expect(detail.replyCompleteness).toBe('partial');
      else expect(detail).toMatchObject({ replyCompleteness: 'complete', replyHasMore: true, replyNextOffset: 30 });
      const offsets: number[] = [];
      for (let i = 0; i < 3; i++) {
        const position = nextReplyPage(data.pages.at(-1)!, data.pages);
        if (!position) break;
        offsets.push(position.offset!);
        data.pages.push(await loadReplyPage({ ...input, order: 'oldest', position }));
        data.pageParams.push(position);
      }
      expect(mergedReplyPages(data).map((item) => item.commentId)).toEqual(stream.slice(1));
      expect(offsets.length).toBeLessThanOrEqual(2);
      expect(fill.mock.calls.map(([ids]) => ids)).toEqual(
        unavailable ? [[String(gap)], [String(gap)]] : [[String(gap)]]
      );
    }
  );

  it.each([false, true])(
    'retains the linux.do preview through failed and empty reads until a complete window arrives (changed topic: %s, TOPIC-03)',
    async (changed) => {
      const first = streamPost({ id: 101, floor: 2 }, 'author', '<p>retained text</p>');
      delete first.post_number;
      let read = 0;
      const fetcher = async (input: string) => {
        if (new URL(input).pathname === '/t/42/posts.json') {
          read++;
          if (read === 1) return new Response('', { status: 503 });
          return jsonResponse({ post_stream: { posts: read === 2 ? [] : [{ ...first, post_number: 2 }] } });
        }
        const opening = streamPost({ id: 100, floor: 1 }, 'author', '<p>opening</p>');
        const later = streamPost({ id: 102, floor: 3 }, 'author', '<p>later reply</p>');
        if (changed && read === 1)
          return topicResponse(42, 'Topic', [100, 101, 102], [opening, { ...first, post_number: 2 }]);
        if (changed && read === 2) return topicResponse(42, 'Topic', [100, 102], [opening, later]);
        return topicResponse(42, 'Topic', [100, 101, 102], [opening, first, later]);
      };
      const input = { source: 'linuxdo' as const, id: '42', fetcher };
      const detail = await getTopic(input);
      expect(detail.replyCompleteness).toBe('partial');
      expect(detail.replies.map((item) => item.commentId)).toEqual([101, 102]);
      expect(detail.replies[0].floor).toBeUndefined();
      expect(detail.replies[0].contentHtml).toContain('retained text');
      const data = firstReplyData(detail, 'oldest')!;
      const load = async () => {
        const position = nextReplyPage(data.pages.at(-1)!, data.pages)!;
        data.pages.push(await loadReplyPage({ ...input, order: 'oldest', position }));
        data.pageParams.push(position);
      };
      await expect(load()).rejects.toThrow('回复窗口不完整');
      expect(mergedReplyPages(data).map((row) => row.commentId)).toEqual([101, 102]);
      await load();
      expect(mergedReplyPages(data).map((row) => row.floor)).toEqual(changed ? [3] : [2, 3]);
      expect(nextReplyPage(data.pages.at(-1)!, data.pages)).toBeUndefined();
      expect(read).toBe(changed ? 2 : 3);
    }
  );

  it.each([
    { ids: [100, 101, 103], stream: [100, 101, 102, 103], visible: [101, 103], offset: 1 },
    { ids: [100, 101, 101], stream: [100, 101, 102], visible: [101], offset: 1 },
    { ids: [100, 102, 103], stream: [100, 101, 102, 103], visible: [102, 103], offset: 0 },
    { ids: [100, 102, 101], stream: [100, 101, 102, 103], visible: [102, 101], offset: 0 }
  ])(
    'keeps linux.do visible posts $ids and pages from the first gap in $stream (TOPIC-03)',
    async ({ ids, stream, visible, offset }) => {
      const { input, fill } = indexedTopic(stream, ids);
      fill.mockReturnValueOnce(new Response('', { status: 503 }));
      const detail = await getTopic(input);
      expect(detail.replies.map((item) => item.commentId)).toEqual(visible);
      expect(detail).toMatchObject({ replyCompleteness: 'partial', replyHasMore: true, replyNextOffset: offset });
      const page = await getReplies({
        ...input,
        order: 'oldest',
        position: { kind: 'cursor', offset: detail.replyNextOffset!, page: detail.replyNextPage! }
      });
      expect(page.items.map((item) => item.commentId)).toEqual(stream.slice(offset + 1));
    }
  );

  it.each([
    { ids: [100, 101, 103], missing: ['102'] },
    { ids: [100, 101, 101], missing: ['102', '103'] },
    { ids: [100, 102, 103], missing: ['101'] },
    { ids: [100, 102, 101], missing: ['103'] }
  ])(
    'fills only missing linux.do reply IDs and restores the stream order for $ids (TOPIC-03)',
    async ({ ids, missing }) => {
      const { input, fill } = indexedTopic([100, 101, 102, 103], ids);
      const detail = await getTopic(input);
      expect(detail.replies.map((row) => row.commentId)).toEqual([101, 102, 103]);
      expect(detail).toMatchObject({ replyCompleteness: 'complete', replyHasMore: false });
      expect(fill).toHaveBeenCalledExactlyOnceWith(missing);
      if (ids[1] === 101 && ids[2] === 103) {
        const anchor = await getReplies({
          ...input,
          order: 'oldest',
          position: { kind: 'target', target: { floor: 2 } }
        });
        expect(anchor.items.map((row) => row.commentId)).toEqual([101, 102, 103]);
        expect(anchor).toMatchObject({ completeness: 'complete', hasMore: false });
        expect(fill).toHaveBeenCalledTimes(2);
        expect(fill).toHaveBeenLastCalledWith(missing);
      }
    }
  );

  it.each(
    (['oldest', 'newest'] as const).flatMap((order) =>
      [false, true].flatMap((sparse) => [false, true].map((olderFirst) => ({ order, sparse, olderFirst })))
    )
  )(
    'reads disjoint sides of a linux.do anchor ($order, sparse $sparse, earlier side first $olderFirst, TOPIC-03)',
    async ({ order, sparse, olderFirst }) => {
      const stream = [100, 101, 102, 103, 104, 105];
      const anchor = sparse ? [102, 104] : [102, 103, 104];
      const { input, fill } = indexedTopic(stream, [100, 101], anchor);
      if (sparse) fill.mockReturnValueOnce(new Response('', { status: 503 }));
      type Position = Parameters<typeof getReplies>[0]['position'];
      const load = (position: Position) => loadReplyPage({ ...input, order, position });
      const target: Position = { kind: 'target', target: { floor: 5 } };
      const data: { pages: ReplyPage[]; pageParams: Position[] } = {
        pages: [await load(target)],
        pageParams: [target]
      };
      if (sparse) expect(fill).toHaveBeenCalledTimes(1);
      fill.mockClear();
      const ordered = (ids: number[]) => (order === 'oldest' ? ids : [...ids].reverse());
      const visible = () => mergedReplyPages(data).map((row) => row.commentId);
      expect(data.pages[0].items.map((row) => row.commentId)).toEqual(ordered(anchor));
      expect(visible()).toEqual(ordered(anchor));
      const readSide = async (older: boolean) => {
        const prepend = older === (order === 'oldest');
        const position = prepend
          ? previousReplyPage(data.pages[0], data.pages)
          : nextReplyPage(data.pages.at(-1)!, data.pages);
        const page = await load(position!);
        if (prepend) {
          data.pages.unshift(page);
          data.pageParams.unshift(position!);
        } else {
          data.pages.push(page);
          data.pageParams.push(position!);
        }
        expect(page.items.map((row) => row.commentId)).toEqual(
          older ? [101] : ordered(sparse ? [102, 103, 104, 105] : [105])
        );
        if (older) {
          const reverse = order === 'oldest' ? nextReplyPage(page) : previousReplyPage(page);
          expect(reverse).toMatchObject({ page: 1, offset: 1 });
        }
      };
      await readSide(olderFirst);
      expect(visible()).toEqual(ordered(olderFirst ? [101, ...anchor] : [102, 103, 104, 105]));
      await readSide(!olderFirst);
      expect(visible()).toEqual(ordered(stream.slice(1)));
      expect(fill).toHaveBeenCalledExactlyOnceWith(sparse ? ['102', '103', '104', '105'] : ['105']);
      expect(previousReplyPage(data.pages[0], data.pages)).toBeUndefined();
      expect(nextReplyPage(data.pages.at(-1)!, data.pages)).toBeUndefined();
    }
  );

  it.each(['missing', 'deleted'] as const)(
    'keeps the bounded older linux.do interval on a %s slot (TOPIC-03)',
    async (state) => {
      const stream = [100, 101, 102, 103, 104, 105];
      const post = (id: number) =>
        streamPost(
          { id, floor: id - 99 },
          'author',
          `<p>${id}</p>`,
          id === 102 && state === 'deleted' ? { deleted_at: '2026-05-20T00:03:00.000Z' } : {}
        );
      let available = false;
      const requests: number[][] = [];
      const fetcher = async (input: string) => {
        const url = new URL(input);
        if (url.pathname === '/t/42/posts.json') {
          const ids = url.searchParams.getAll('post_ids[]').map(Number);
          requests.push(ids);
          return jsonResponse({
            post_stream: { posts: ids.filter((id) => id !== 102 || state === 'deleted' || available).map(post) }
          });
        }
        const ids = url.pathname === '/t/42/5.json' ? [103, 104] : [100];
        return topicResponse(42, 'Topic', stream, ids.map(post));
      };
      const load = (position: Parameters<typeof getReplies>[0]['position']) =>
        loadReplyPage({ source: 'linuxdo', id: '42', position, order: 'newest', fetcher });
      const anchor = await load({ kind: 'target', target: { floor: 5 } });
      const older = await load(nextReplyPage(anchor)!);
      expect(older.items.map((row) => row.commentId)).toEqual([101]);
      expect(older.completeness).toBe(state === 'deleted' ? 'complete' : 'partial');
      expect(requests).toEqual([[101, 102]]);
      if (state === 'missing') {
        available = true;
        const retry = await load(completeWindowCursor(older));
        expect(retry.items.map((row) => row.commentId)).toEqual([102, 101]);
        expect(requests).toEqual([
          [101, 102],
          [101, 102]
        ]);
        expect(previousReplyPage(retry)).toMatchObject({ page: 1, offset: 2 });
      }
    }
  );

  it('keeps the linux.do anchor cursor before a missing inline reply (TOPIC-03)', async () => {
    const posts = [100, 101, 103].map((id) => streamPost({ id, floor: id - 99 }, 'author', '<p>visible</p>'));
    const fetcher = async () => topicResponse(42, 'Topic', [100, 101, 102, 103], posts);
    const page = await getReplies({
      source: 'linuxdo',
      id: '42',
      fetcher,
      order: 'oldest',
      position: { kind: 'target', target: { floor: 2 } }
    });
    expect(page.items.map((item) => item.commentId)).toEqual([101, 103]);
    expect(page).toMatchObject({ completeness: 'partial', hasMore: true, nextOffset: 1, nextPage: 1 });
  });

  it('uses all verified embedded linux.do identities across the 30-reply boundary without a stream (TOPIC-03)', async () => {
    const posts = Array.from({ length: 32 }, (_, i) =>
      streamPost({ id: 100 + i, floor: i + 1 }, 'author', '<p>reply</p>')
    );
    const fetcher = async () => topicResponse(42, 'Topic', undefined, posts, { posts_count: 32 });
    const input = { source: 'linuxdo' as const, id: '42', fetcher };
    const detail = await getTopic(input);
    expect(detail.replies).toHaveLength(30);
    const page = await getReplies({
      ...input,
      order: 'oldest',
      position: { kind: 'cursor', offset: detail.replyNextOffset!, page: detail.replyNextPage! }
    });
    expect(page).toMatchObject({
      items: [{ commentId: 131 }],
      completeness: 'complete',
      hasMore: false,
      totalCount: 31
    });
    expect(detail.replyCompleteness).toBe('complete');
  });

  it.each([
    { ids: [100], count: 1, expected: 'complete' },
    { ids: [100, 101, 102], count: 3, expected: 'complete' },
    { ids: [100], count: 3, expected: 'partial' },
    { ids: [100, 101, 101], count: 3, expected: 'partial' },
    { ids: [100, 101], count: 1, expected: 'partial' }
  ])(
    'uses a fully accounted topic without a pagination index ($ids, $count, TOPIC-03)',
    async ({ ids, count, expected }) => {
      const posts = ids.map((id, i) => streamPost({ id, floor: i + 1 }, 'alice', '<p>content</p>'));
      const fetcher = async () => topicResponse(42, 'Topic', undefined, posts, { posts_count: count });
      const detail = await getTopic({ source: 'linuxdo', id: '42', fetcher });
      expect(detail.replyCompleteness).toBe(expected);
      if (expected === 'complete') {
        expect(detail.replyHasMore).toBe(false);
        expect(detail.replies.map((reply) => reply.commentId)).toEqual(ids.slice(1));
      }
    }
  );

  it.each([{ stream: undefined }, { stream: [] }, { stream: [100] }])(
    'keeps the embedded reply but refuses to report zero replies from stream $stream (TOPIC-03)',
    async ({ stream }) => {
      const fetcher = async () =>
        topicResponse(
          42,
          'linux.do topic',
          stream,
          [
            streamPost({ id: 100, floor: 1 }, 'alice', '<p>body</p>'),
            streamPost({ id: 101, floor: 2 }, 'bob', '<p>reply</p>')
          ],
          { posts_count: 3 }
        );
      const input = { source: 'linuxdo' as const, id: '42', fetcher };
      const detail = await getTopic(input);
      expect(detail).toMatchObject({ replyCount: 2, replies: [{ commentId: 101 }] });
      for (const position of [{ kind: 'start' }, { kind: 'cursor', page: 1, offset: 1 }] as const) {
        await expect(
          getReplies({ ...input, order: 'newest', position, replyCount: detail.replyCount })
        ).rejects.toThrow('回复列表不完整');
      }
    }
  );

  it.each([{ stream: [100, 101] }, { stream: [100, 101, 103] }, { stream: [100, 102, 103, 104] }])(
    'preserves visible linux.do replies when their IDs contradict the index $stream (TOPIC-03)',
    async ({ stream }) => {
      const fetcher = vi.fn(async (input: string) => {
        const url = new URL(input);
        if (url.pathname === '/t/42/posts.json') {
          const posts = url.searchParams
            .getAll('post_ids[]')
            .map((id) => streamPost({ id: Number(id), floor: Number(id) - 99 }, 'bob', `<p>${id}</p>`));
          return jsonResponse({ post_stream: { posts } });
        }
        return topicResponse(
          42,
          'linux.do topic',
          stream,
          [
            streamPost({ id: 100, floor: 1 }, 'alice', '<p>body</p>'),
            streamPost({ id: 101, floor: 2 }, 'bob', '<p>second</p>'),
            streamPost({ id: 102, floor: 3 }, 'eve', '<p>third</p>')
          ],
          { posts_count: 4 }
        );
      });
      const input = { source: 'linuxdo' as const, id: '42', fetcher };
      const detail = await getTopic(input);
      expect(detail.replies.map(({ commentId }) => commentId)).toEqual([101, 102]);
      for (const position of [
        { kind: 'start' },
        { kind: 'cursor', page: 1, offset: 0 },
        { kind: 'target', target: { floor: 2 } }
      ] as const) {
        await expect(
          getReplies({ ...input, order: 'newest', position, replyCount: detail.replyCount })
        ).rejects.toThrow('回复列表不完整');
      }
      expect(detail.replyCompleteness).toBe('partial');
      expect(fetcher).toHaveBeenCalledTimes(4);
    }
  );

  it('accepts sparse visible IDs even when the topic count includes other posts (TOPIC-03)', async () => {
    const fetcher = async () =>
      topicResponse(
        42,
        'linux.do topic',
        [100, 103],
        [
          streamPost({ id: 100, floor: 1 }, 'alice', '<p>body</p>'),
          streamPost({ id: 101, floor: 2 }, 'alice', '', { deleted_at: '2026-05-21T00:00:00.000Z' }),
          streamPost({ id: 103, floor: 4 }, 'bob', '<p>fourth</p>')
        ],
        { posts_count: 4 }
      );
    await expect(
      getReplies({ source: 'linuxdo', id: '42', order: 'newest', position: { kind: 'start' }, fetcher })
    ).resolves.toMatchObject({ items: [{ commentId: 103 }], totalCount: 1, completeness: 'complete' });
  });

  it('distinguishes an unavailable linux.do stream from an opening-only index (TOPIC-03)', async () => {
    const input = { source: 'linuxdo' as const, id: '42', order: 'oldest' as const };
    const fetcher = async () => jsonResponse({ id: 42 });
    await expect(getReplies({ ...input, fetcher, position: { kind: 'start' } })).rejects.toThrow('回复列表不完整');
    await expect(
      getReplies({ ...input, fetcher, position: { kind: 'target', target: { floor: 2, readingResume: true } } })
    ).rejects.toThrow('回复列表不完整');
    const empty = await getReplies({
      ...input,
      position: { kind: 'start' },
      fetcher: async () => topicResponse(42, 'No replies', [100], [])
    });
    expect(empty).toMatchObject({ items: [], completeness: 'complete', totalCount: 0, hasMore: false });
    expect(sourceDiagnosticSummary(empty)).toHaveProperty('isExpectedEmpty', true);
  });

  it.each([null, 0, true, 'x'])(
    'does not confirm empty replies for an invalid opening ID %j (TOPIC-03)',
    async (id) => {
      const fetcher = async () => jsonResponse({ id: 42, post_stream: { stream: [id], posts: [] } });
      await expect(
        getReplies({ source: 'linuxdo', id: '42', order: 'oldest', position: { kind: 'start' }, fetcher })
      ).rejects.toThrow('回复列表不完整');
    }
  );

  it('rejects an explicit wrong linux.do topic identity before projecting replies', async () => {
    await expect(
      getReplies({
        source: 'linuxdo',
        id: '42',
        order: 'oldest',
        position: { kind: 'start' },
        fetcher: vi.fn(async () => jsonResponse({ id: 99, post_stream: { stream: [1], posts: [] } }))
      })
    ).rejects.toThrow('主题身份不一致');
  });

  it.each(['opening', 'anchor', 'page'] as const)(
    'removes a foreign embedded linux.do post before filling an indexed %s (TOPIC-03)',
    async (entry) => {
      const post = (id: number, owner: number) =>
        streamPost({ id, floor: id - 99 }, 'author', `<p>topic ${owner}</p>`, { topic_id: owner });
      const requests: string[][] = [];
      const fetcher = async (input: string) => {
        const url = new URL(input);
        if (url.pathname === '/t/42/posts.json') {
          const ids = url.searchParams.getAll('post_ids[]');
          requests.push(ids);
          return jsonResponse({ post_stream: { posts: ids.map((id) => post(Number(id), 42)) } });
        }
        return topicResponse(42, 'Topic', [100, 101, 102], [post(100, 42), post(101, 43), post(102, 42)]);
      };
      const input = { source: 'linuxdo' as const, id: '42', fetcher };
      const rows =
        entry === 'opening'
          ? (await getTopic(input)).replies
          : (
              await getReplies({
                ...input,
                order: 'oldest',
                position: entry === 'anchor' ? { kind: 'target', target: { floor: 2 } } : { kind: 'start' }
              })
            ).items;
      expect(rows.map((row) => row.commentId)).toEqual([101, 102]);
      expect(rows[0].contentHtml).toContain('topic 42');
      expect(requests).toEqual([['101']]);
    }
  );

  it.each([true, false])(
    'does not use foreign embedded linux.do content during a failed read (indexed %s, TOPIC-03)',
    async (indexed) => {
      const posts = [
        streamPost({ id: 100, floor: 1 }, 'author', '<p>Opening</p>'),
        streamPost({ id: 101, floor: 2 }, 'other', '<p>Other topic</p>', { topic_id: 43 }),
        streamPost({ id: 102, floor: 3 }, 'author', '<p>Third</p>', { topic_id: 42 })
      ];
      const fetcher = async (input: string) =>
        new URL(input).pathname === '/t/42/posts.json'
          ? new Response('', { status: 503 })
          : topicResponse(42, 'Topic', indexed ? [100, 101, 102] : undefined, posts, { posts_count: 3 });
      const input = { source: 'linuxdo' as const, id: '42', fetcher };
      const detail = await getTopic(input);
      expect(detail.replies.map((row) => row.commentId)).toEqual([102]);
      expect(detail.replyCompleteness).toBe('partial');
      await expect(
        getReplies({ ...input, order: 'oldest', position: { kind: 'target', target: { floor: 2 } } })
      ).rejects.toThrow();
      await expect(getReply({ ...input, floor: 2 })).rejects.toThrow();
    }
  );

  it('uses the linux.do post ID when an exact target supplies one', async () => {
    const target = { id: 101, post_number: 2, username: '', cooked: '', created_at: null };

    await expect(
      getReplies({
        source: 'linuxdo',
        id: '42',
        order: 'oldest',
        position: { kind: 'target', target: { commentId: 999, floor: 2 } },
        fetcher: vi.fn(async () => jsonResponse({ id: 42, post_stream: { stream: [1, 101], posts: [target] } }))
      })
    ).rejects.toThrow('目标楼层未找到');
  });

  it.each([undefined, 99])(
    'locates a linux.do reply from its comment ID with an absent or stale floor hint: %s',
    async (floor) => {
      const post = {
        id: 101,
        topic_id: 42,
        post_number: 2,
        username: 'alice',
        cooked: '<p>reply</p>',
        created_at: null
      };
      const fetcher = vi.fn(async () => jsonResponse({ id: 42, post_stream: { stream: [100, 101], posts: [post] } }));
      const result = await getReplies({
        source: 'linuxdo',
        id: '42',
        order: 'oldest',
        position: { kind: 'target', target: { commentId: 101, floor } },
        fetcher
      });
      expect(result.items).toEqual([expect.objectContaining({ commentId: 101, floor: 2 })]);
      expect(fetcher.mock.calls.length).toBeLessThanOrEqual(2);
    }
  );

  it('maps linux.do Discourse polls from topic JSON', async () => {
    const fetcher = vi.fn(async () =>
      topicResponse(
        42,
        'linux.do poll topic',
        [1001],
        [
          streamPost(
            { id: 1001, floor: 1 },
            'alice',
            [
              '<p>投票前</p>',
              '<div class="poll" data-poll-name="poll"><ul><li>原始方案 A</li><li>原始方案 B</li></ul><div class="poll-info">0 投票人</div></div>',
              '<p>投票后</p>',
              '<iframe src="https://embed.reddit.com/r/OpenAI/comments/abc123/topic/?embed=true"></iframe>'
            ].join(''),
            '2026-06-03T00:00:00.000Z',
            {
              polls: [
                {
                  id: 88,
                  name: 'poll',
                  title: '选择方向',
                  type: 'multiple',
                  status: 'open',
                  public: true,
                  voters: 2,
                  min: 2,
                  max: 3,
                  options: [
                    { id: 'a1', html: '方案 A', votes: 0 },
                    { id: 'b2', html: '方案 B', votes: 4 },
                    { id: 'c3', html: '方案 C', votes: null }
                  ]
                }
              ],
              polls_votes: { poll: ['b2'] }
            }
          )
        ],
        { slug: 'linux-poll-topic', created_at: '2026-06-03T00:00:00.000Z' }
      )
    );

    const topic = await getTopic({ source: 'linuxdo', id: '42', fetcher });

    expect(topic.polls).toEqual([
      {
        id: '88',
        name: 'poll',
        postId: '1001',
        title: '选择方向',
        public: true,
        closed: false,
        multiple: true,
        participantCount: 2,
        min: 2,
        max: 3,
        voted: true,
        options: [
          { id: 'a1', label: '方案 A', count: 0, selected: false },
          { id: 'b2', label: '方案 B', count: 4, selected: true },
          { id: 'c3', label: '方案 C', selected: false }
        ]
      }
    ]);
    expect(topic.contentHtml).toContain('<forum-discourse-poll name="poll"></forum-discourse-poll>');
    expectExcludes(topic.contentHtml, '原始方案 A', '0 投票人');
    expect(topic.contentHtml).toContain('<forum-link-card');
    expect(topic.contentHtml).toContain('href="https://www.reddit.com/r/OpenAI/comments/abc123/topic/"');
    expect(topic.contentHtml).not.toContain('嵌入内容 · embed.reddit.com');
    expect(
      requirePreparedForumContent(topic.preparedContent, topic.contentHtml, {
        polls: topic.polls,
        role: 'opening',
        source: 'linuxdo',
        topicId: topic.id
      }).rows.map((row) => row.type)
    ).toEqual(['richText', 'poll', 'richText', 'richText']);
  });

  it('lets a queued Back cancellation win before Topic DOM parsing', async () => {
    const controller = new AbortController();
    const fetcher = vi.fn(async () =>
      topicResponse(
        44,
        'cancel before parse',
        [1001],
        [streamPost({ id: 1001, floor: 1 }, 'alice', '<p>ordinary safe body</p>', '2026-06-03T00:00:00.000Z')],
        { slug: 'cancel-before-parse', created_at: '2026-06-03T00:00:00.000Z' }
      )
    );

    const pending = getTopic({ source: 'linuxdo', id: '44', fetcher, signal: controller.signal });
    setTimeout(() => controller.abort(), 0);

    await expect(pending).rejects.toThrow('请求已取消');
  });

  it('maps linux.do Discourse polls from reply posts', async () => {
    const fetcher = vi.fn(async () =>
      topicResponse(
        43,
        'linux.do reply poll topic',
        [1001, 1002],
        [
          streamPost({ id: 1001, floor: 1 }, 'alice', '<p>正文</p>', '2026-06-03T00:00:00.000Z'),
          streamPost(
            { id: 1002, floor: 2 },
            'bob',
            '<p>回复投票前</p><div class="poll" data-poll-name="reply-poll"><p>原始回复选项</p></div><p>回复投票后</p>',
            '2026-06-03T00:01:00.000Z',
            {
              polls: [
                {
                  id: 89,
                  name: 'reply-poll',
                  title: '回复里的评分',
                  type: 'number',
                  status: 'open',
                  options: [
                    { id: '1', html: '1 分', votes: 2 },
                    { id: '2', html: '2 分', votes: 3 }
                  ]
                }
              ]
            }
          )
        ],
        { slug: 'linux-reply-poll-topic', created_at: '2026-06-03T00:00:00.000Z' }
      )
    );

    const topic = await getTopic({ source: 'linuxdo', id: '43', fetcher });

    expect(topic.replies[0].polls).toEqual([
      {
        id: '89',
        name: 'reply-poll',
        postId: '1002',
        title: '回复里的评分',
        type: 'number',
        closed: false,
        multiple: false,
        readonly: true,
        voted: false,
        options: [
          { id: '1', label: '1 分', count: 2, selected: false },
          { id: '2', label: '2 分', count: 3, selected: false }
        ]
      }
    ]);
    expect(topic.replies[0].contentHtml).not.toContain('原始回复选项');
    expect(
      requirePreparedForumContent(topic.replies[0].preparedContent, topic.replies[0].contentHtml, {
        polls: topic.replies[0].polls,
        role: 'reply',
        source: 'linuxdo'
      }).rows.map((row) => row.type)
    ).toEqual(['richText', 'poll', 'richText']);
  });

  it('keeps linux.do tags and topic status markers from Discourse lists', async () => {
    const fetcher = vi.fn(async () =>
      topicListResponse(
        [
          singlePostTopic(406, 'linux.do solved tagged topic', 'linux-status-topic', '2026-06-04T00:00:00.000Z', {
            category_id: 4,
            bumped_at: '2026-06-04T00:10:00.000Z',
            posts_count: 2,
            closed: true,
            archived: true,
            pinned: true,
            pinned_globally: true,
            slow_mode_seconds: 300,
            has_accepted_answer: true,
            tags: [{ name: '人工智能' }, { name: '快问快答' }]
          })
        ],
        { categories: [{ id: 4, name: '开发调优' }] }
      )
    );

    const feed = await getFeed({ source: 'linuxdo', limit: 1, fetcher });

    expect(feed.items[0]).toMatchObject({
      id: '406',
      tags: ['人工智能', '快问快答'],
      closed: true,
      archived: true,
      pinned: true,
      solved: true,
      slowModeSeconds: 300
    });
  });

  it('uses linux.do unicode titles from Discourse JSON across lists and detail', async () => {
    const displayTitle = '🫥完辣，ai又来抢饭碗啦，装机仔下岗';
    const rawTitle = ':dotted_line_face:完辣，ai又来抢饭碗啦，装机仔下岗';
    const createdAt = '2026-06-20T11:15:45.437Z';
    const fetcher = routeFetcher([
      [
        '/t/2438917.json',
        topicResponse(
          2438917,
          rawTitle,
          [19367641],
          [streamPost({ id: 19367641, floor: 1 }, 'chancat', '<p>body</p>', createdAt)],
          { unicode_title: displayTitle, slug: 'topic', created_at: createdAt }
        )
      ],
      [
        /.*/,
        topicListResponse([singlePostTopic(2438917, rawTitle, 'topic', createdAt, { unicode_title: displayTitle })])
      ]
    ]);

    const feed = await getFeed({ source: 'linuxdo', limit: 1, fetcher });
    const topic = await getTopic({ source: 'linuxdo', id: '2438917', fetcher });

    expect(feed.items[0].title).toBe(displayTitle);
    expect(topic.title).toBe(displayTitle);
  });

  it('keeps plain linux.do title verbatim and decodes numeric entities only on fancy_title fallback', async () => {
    const createdAt = '2026-06-20T11:15:45.437Z';
    const plainTitle = '&#129765;完辣，ai又来抢饭碗啦，装机仔下岗';
    const fancyTitle = '&#129765;完辣，&amp;copy; 装机仔下岗';
    const fetcher = routeFetcher([
      [
        '/t/2438918.json',
        topicResponse(
          2438918,
          plainTitle,
          [19367642],
          [streamPost({ id: 19367642, floor: 1 }, 'chancat', '<p>body</p>', createdAt)],
          { slug: 'topic', created_at: createdAt }
        )
      ],
      [
        '/t/2438919.json',
        jsonResponse({
          id: 2438919,
          fancy_title: fancyTitle,
          slug: 'topic-fancy',
          created_at: createdAt,
          posts_count: 1,
          post_stream: {
            stream: [19367643],
            posts: [streamPost({ id: 19367643, floor: 1 }, 'chancat', '<p>body</p>', createdAt)]
          }
        })
      ],
      [
        /.*/,
        topicListResponse([
          singlePostTopic(2438918, plainTitle, 'topic', createdAt),
          {
            id: 2438919,
            fancy_title: fancyTitle,
            slug: 'topic-fancy',
            created_at: createdAt,
            bumped_at: createdAt,
            posts_count: 1
          }
        ])
      ]
    ]);

    const feed = await getFeed({ source: 'linuxdo', limit: 2, fetcher });
    const plainTopic = await getTopic({ source: 'linuxdo', id: '2438918', fetcher });
    const fancyTopic = await getTopic({ source: 'linuxdo', id: '2438919', fetcher });

    expect(feed.items[0].title).toBe(plainTitle);
    expect(plainTopic.title).toBe(plainTitle);
    expect(feed.items[1].title).toBe('🫥完辣，&copy; 装机仔下岗');
    expect(fancyTopic.title).toBe('🫥完辣，&copy; 装机仔下岗');
  });

  it('keeps linux.do accepted answers and special reply markers from topic JSON', async () => {
    const fetcher = vi.fn(async () =>
      topicResponse(
        407,
        'linux.do accepted answer topic',
        [2001, 2002, 2003, 2004],
        [
          streamPost({ id: 2001, floor: 1 }, 'alice', '<p>body</p>', '2026-06-04T00:00:00.000Z', {
            post_type: 1,
            reactions: [
              { id: 'heart', count: 2 },
              { id: 'laughing', count: 1 }
            ],
            boosts: [{ id: 7 }]
          }),
          streamPost({ id: 2002, floor: 2 }, 'bob', '<p>answer</p>', '2026-06-04T00:02:00.000Z', {
            accepted_answer: true,
            wiki: true,
            hidden: true,
            post_type: 2,
            action_code: 'closed.enabled',
            needs_category_expert_approval: true,
            post_folding_status: { status: 'folded' },
            reactions: [{ id: 'distorted_face', count: 3 }],
            boosts: [{ id: 9 }, { id: 10 }]
          }),
          { id: 2003, post_number: 3, post_type: 3, username: 'bob', cooked: '<p>system event</p>' },
          { id: 2004, post_number: 4, post_type: 4, username: 'bob', cooked: '<p>staff note</p>', can_edit: true }
        ],
        {
          slug: 'linux-accepted-answer-topic',
          created_at: '2026-06-04T00:00:00.000Z',
          posts_count: 2,
          closed: true,
          pinned: true,
          slow_mode_seconds: 120,
          tags: [{ name: '人工智能' }],
          accepted_answers: [{ id: 2002, post_number: 2, username: 'bob' }]
        }
      )
    );

    const topic = await getTopic({ source: 'linuxdo', id: '407', fetcher });

    expect(topic).toMatchObject({
      postType: 1,
      tags: ['人工智能'],
      closed: true,
      pinned: true,
      solved: true,
      acceptedAnswerFloor: 2,
      slowModeSeconds: 120,
      reactionSummary: [
        { id: 'heart', count: 2 },
        { id: 'laughing', count: 1 }
      ],
      siteExtension: { boostCount: 1 }
    });
    expect(topic.replies[0]).toMatchObject({
      acceptedAnswer: true,
      wiki: true,
      hidden: true,
      folded: true,
      systemAction: true,
      actionCode: 'closed.enabled',
      reactionSummary: [{ id: 'distorted_face', count: 3 }],
      siteExtension: { boostCount: 2, needsApproval: true }
    });
    expect(topic.replies[1]).toMatchObject({ postType: 3, systemAction: true });
    expect(topic.replies[2]).toMatchObject({ postType: 4, contentHtml: '<p>staff note</p>', canEdit: true });
    expect(topic.replies[2]?.systemAction).toBeUndefined();
  });

  it('uses linux.do boost_count when the boosts array is empty', async () => {
    const fetcher = vi.fn(async () =>
      topicResponse(
        408,
        'linux.do boost fallback topic',
        [2011, 2012],
        [
          streamPost({ id: 2011, floor: 1 }, 'alice', '<p>body</p>', '2026-06-04T00:00:00.000Z', {
            boosts: [],
            boost_count: 4
          }),
          streamPost({ id: 2012, floor: 2 }, 'bob', '<p>reply</p>', '2026-06-04T00:02:00.000Z', {
            boosts: [],
            boost_count: 5
          })
        ],
        { slug: 'linux-boost-fallback-topic', created_at: '2026-06-04T00:00:00.000Z' }
      )
    );

    const topic = await getTopic({ source: 'linuxdo', id: '408', fetcher });

    expect(topic.siteExtension).toEqual({ boostCount: 4, boosts: [] });
    expect(topic.replies[0].siteExtension).toEqual({ boostCount: 5, boosts: [] });
  });

  it('requests linux.do latest feed by creation time', async () => {
    const fetcher = vi.fn(async () => topicListResponse([]));

    await getFeed({ source: 'linuxdo', limit: 2, fetcher });

    expect(callUrl(fetcher).toString()).toBe('https://linux.do/latest.json?order=created&ascending=false');
  });

  it('stops linux.do feed pagination when an empty page still advertises more topics', async () => {
    const fetcher = vi.fn(async (_input: string) => {
      if (new URL(_input).searchParams.has('page')) throw new Error('unexpected second linux.do feed page');
      return topicListResponse([], { more_topics_url: '/latest.json?page=1' });
    });

    const feed = await getFeed({ source: 'linuxdo', limit: 2, fetcher });

    expect(feed).toMatchObject({ items: [], hasMore: false, nextPage: null });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('requests linux.do feed filters with category scoped to the same list', async () => {
    const cases = [
      { filter: 'latest', path: '/latest.json', subset: null, order: 'created', ascending: 'false' },
      { filter: 'hot', path: '/hot.json', subset: null, order: null, ascending: null },
      { filter: 'new-all', path: '/new.json', subset: null, order: null, ascending: null },
      { filter: 'new-topics', path: '/new.json', subset: 'topics', order: null, ascending: null },
      { filter: 'new-replies', path: '/new.json', subset: 'replies', order: null, ascending: null }
    ] as const;
    const fetcher = vi.fn(async () =>
      topicListResponse([singlePostTopic(500, 'linux.do filtered topic', 'linux-filtered-topic')])
    );

    for (const item of cases) {
      await getFeed({ source: 'linuxdo', category: '11', feedFilter: item.filter, limit: 1, fetcher });
    }

    const urls = (fetcher.mock.calls as unknown[][]).map(([input]) => new URL(String(input)));
    const pinsUrl = urls.find((url) => url.pathname === '/latest.json' && !url.searchParams.has('order'));
    expect(pinsUrl?.searchParams.get('category')).toBe('11');
    const sortedUrls = urls.filter((url) => url !== pinsUrl);
    expect(sortedUrls.map((url) => url.pathname)).toEqual(cases.map((item) => item.path));
    sortedUrls.forEach((url, index) => {
      expect(url.searchParams.get('category')).toBe('11');
      expect(url.searchParams.get('subset')).toBe(cases[index].subset);
      expect(url.searchParams.get('order')).toBe(cases[index].order ?? null);
      expect(url.searchParams.get('ascending')).toBe(cases[index].ascending ?? null);
    });
  });

  it('maps linux.do feed category ids through site categories before showing rows', async () => {
    const fetcher = routeFetcher([
      ['/site.json', jsonResponse({ categories: [{ id: 4, name: '开发调优' }] })],
      [
        /.*/,
        topicListResponse([
          singlePostTopic(404, 'linux.do mapped category', 'mapped-category', undefined, { category_id: 4 })
        ])
      ]
    ]);

    const feed = await getFeed({ source: 'linuxdo', limit: 1, fetcher });

    expect(feed.items[0]).toMatchObject({ categoryId: '4', category: '开发调优' });
    expect(fetcher.mock.calls.map((call) => call[0]).join('\n')).toContain('https://linux.do/site.json');
  });

  it('maps linux.do topic category ids through site categories before showing details', async () => {
    const fetcher = routeFetcher([
      ['/site.json', jsonResponse({ categories: [{ id: 4, name: '开发调优' }] })],
      [
        /.*/,
        topicResponse(
          404,
          'linux.do mapped detail category',
          [1],
          [streamPost({ id: 1, floor: 1 }, 'alice', '<p>body</p>', '2026-05-21T00:00:00.000Z')],
          { slug: 'mapped-detail-category', category_id: 4, created_at: '2026-05-21T00:00:00.000Z' }
        )
      ]
    ]);

    const topic = await getTopic({ source: 'linuxdo', id: '404', fetcher });

    expect(topic).toMatchObject({ categoryId: '4', category: '开发调优' });
    expect(fetcher.mock.calls.map((call) => call[0]).join('\n')).toContain('https://linux.do/site.json');
  });

  it('labels linux.do feed topics without a category as uncategorized', async () => {
    const fetcher = vi.fn(async () =>
      topicListResponse([singlePostTopic(405, 'linux.do uncategorized', 'uncategorized')])
    );

    const feed = await getFeed({ source: 'linuxdo', limit: 1, fetcher });

    expect(feed.items[0]).toMatchObject({ categoryId: undefined, category: '未分类' });
  });

  it('does not expose linux.do uncategorized as a category tab option', async () => {
    const fetcher = vi.fn(async () =>
      jsonResponse({
        categories: [
          {
            id: 1,
            name: '未分类',
            slug: 'uncategorized'
          },
          {
            id: 2,
            name: '技术',
            slug: 'tech'
          },
          {
            id: 4,
            name: '开发调优',
            slug: 'dev',
            description_text: '只用于原站说明',
            parent_category_id: 2,
            topic_count: 88,
            read_restricted: true
          }
        ]
      })
    );

    const categories = await getCategories({ source: 'linuxdo', fetcher });

    expect(categories.items).toHaveLength(2);
    expect(categories.items.find((category) => category.id === '4')).toEqual({
      source: 'linuxdo',
      id: '4',
      name: '开发调优',
      slug: 'dev',
      parentId: '2',
      parentSlug: 'tech',
      topicCount: 88,
      readRestricted: true
    });
  });

  it('preserves explicit zero statistics for a new linux.do user', async () => {
    const fetcher = vi.fn(async () =>
      jsonResponse({
        user_summary: {
          topic_count: 0,
          post_count: 0,
          user: { id: 7, username: 'newbie', name: 'Newbie' }
        },
        topics: []
      })
    );

    const profile = await getLinuxDoUserDetails('newbie', 'newbie', {
      fetcher
    });

    expect(profile).toMatchObject({ topicCount: 0, replyCount: 0 });
  });

  it('prefers the current user topic list continuation to a stale summary count', async () => {
    const row = { id: 31, title: 'Topic', created_at: '2026-01-01T00:00:00Z', posts_count: 1 };
    const fetcher = async (url: string) =>
      jsonResponse({
        topic_list:
          new URL(url).searchParams.get('page') === '0'
            ? { topics: [row], more_topics_url: '/topics/created-by/alice.json?page=1' }
            : { topics: [{ ...row, id: 32 }], more_topics_url: null }
      });
    const profile = { ...ALICE_PROFILE, topicCount: 1 };
    const first = await getLinuxDoUserTopics(profile, { fetcher });
    expect(first).toMatchObject({ hasMoreTopics: true, nextTopicsCursor: '1' });
    const last = await getLinuxDoUserTopics(
      { ...profile, topicCount: 90 },
      { fetcher, cursor: first.nextTopicsCursor }
    );
    expect(last).toMatchObject({ topics: [{ id: '32' }], hasMoreTopics: false, nextTopicsCursor: null });
  });

  it('paginates linux.do user topics by consumed source rows and the summary total', async () => {
    const topic = (id: number) => singlePostTopic(id, `topic ${id}`, `topic-${id}`, '2026-05-20T00:00:00.000Z');
    const fetcher = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/u/alice/summary.json') return aliceSummary({ topic_count: 31 }, [topic(999)]);
      expect(url.pathname).toBe('/topics/created-by/alice.json');
      expect(url.searchParams.get('per_page')).toBe('30');
      return topicListResponse(
        url.searchParams.get('page') === '0' ? Array.from({ length: 30 }, (_, index) => topic(index + 1)) : [topic(31)]
      );
    });

    const firstPage = await readLinuxDoUser('alice', 'alice', { cursorType: 'topics', fetcher });
    const lastPage = await readLinuxDoUser('alice', 'alice', { cursor: '1', cursorType: 'topics', fetcher });

    expect(firstPage).toMatchObject({
      topicCount: 31,
      topics: expect.arrayContaining([expect.objectContaining({ id: '1' }), expect.objectContaining({ id: '30' })]),
      hasMoreTopics: true,
      nextTopicsCursor: '1'
    });
    expect(firstPage.topics).toHaveLength(30);
    expect(lastPage).toMatchObject({
      topics: [expect.objectContaining({ id: '31' })],
      hasMoreTopics: false,
      nextTopicsCursor: null
    });
    expect(
      fetcher.mock.calls
        .map((call) => new URL(String(call[0])))
        .filter((url) => url.pathname === '/topics/created-by/alice.json')
        .map((url) => url.searchParams.get('page'))
    ).toEqual(['0', '1']);
  });

  it.each([
    { rowCount: 29, hasMore: false },
    { rowCount: 30, hasMore: true }
  ])(
    'uses a full linux.do topic page as the fallback next-page signal: $rowCount rows',
    async ({ rowCount, hasMore }) => {
      const fetcher = vi.fn(async (input: string) => {
        if (new URL(input).pathname === '/u/alice/summary.json') return aliceSummary();
        return topicListResponse(
          Array.from({ length: rowCount }, (_, i) =>
            singlePostTopic(i + 1, `topic ${i + 1}`, `topic-${i + 1}`, '2026-05-20T00:00:00.000Z')
          )
        );
      });

      const profile = await readLinuxDoUser('alice', 'alice', { cursorType: 'topics', fetcher });

      expect(profile).toMatchObject({
        hasMoreTopics: hasMore,
        nextTopicsCursor: hasMore ? '1' : null
      });
    }
  );

  it('uses one raw-row lookahead for linux.do user replies without skipping after parse drops', async () => {
    const fetcher = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/u/alice/summary.json') return aliceSummary({ reply_count: 31 });
      expect(url.pathname).toBe('/user_actions.json');
      expect(url.searchParams.get('limit')).toBe('31');
      return jsonResponse({
        user_actions:
          url.searchParams.get('offset') === '0'
            ? [{}, ...Array.from({ length: 30 }, (_, index) => replyAction(index + 1))]
            : [replyAction(30)]
      });
    });

    const firstPage = await readLinuxDoUser('alice', 'alice', { cursorType: 'replies', fetcher });
    const lastPage = await readLinuxDoUser('alice', 'alice', { cursor: '30', cursorType: 'replies', fetcher });

    expect(firstPage).toMatchObject({
      replies: expect.arrayContaining([expect.objectContaining({ id: '1' }), expect.objectContaining({ id: '29' })]),
      hasMoreReplies: true,
      nextRepliesCursor: '30'
    });
    expect(firstPage.replies).toHaveLength(29);
    expect(sourceDiagnosticSummary(firstPage)).toMatchObject({
      candidateCount: 31,
      validCount: 30,
      droppedCount: 1
    });
    expect(lastPage).toMatchObject({
      replies: [expect.objectContaining({ id: '30' })],
      hasMoreReplies: false,
      nextRepliesCursor: null
    });
    expect(
      fetcher.mock.calls
        .map((call) => new URL(String(call[0])))
        .filter((url) => url.pathname === '/user_actions.json')
        .map((url) => url.searchParams.get('offset'))
    ).toEqual(['0', '30']);
  });

  it('continues linux.do reply pagination when only the lookahead row parses', async () => {
    const validReply = replyAction(31);
    const fetcher = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/u/alice/summary.json') return aliceSummary();
      expect(url.pathname).toBe('/user_actions.json');
      return jsonResponse({
        user_actions:
          url.searchParams.get('offset') === '0'
            ? [...Array.from({ length: 30 }, () => ({})), validReply]
            : [validReply]
      });
    });

    const firstPage = await readLinuxDoUser('alice', 'alice', { cursorType: 'replies', fetcher });
    const secondPage = await readLinuxDoUser('alice', 'alice', { cursor: '30', cursorType: 'replies', fetcher });

    expect(firstPage).toMatchObject({ replies: [], hasMoreReplies: true, nextRepliesCursor: '30' });
    expect(secondPage).toMatchObject({
      replies: [expect.objectContaining({ id: '31' })],
      hasMoreReplies: false,
      nextRepliesCursor: null
    });
  });

  it('starts initial linux.do topic and reply lanes together after resolving the summary identity', async () => {
    const started = new Set<string>();
    const fetcher = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/u/alice/summary.json') return aliceSummary();
      const lane = url.pathname === '/user_actions.json' ? 'replies' : 'topics';
      started.add(lane);
      await Promise.resolve();
      if (started.size !== 2) throw new Error('profile lanes started sequentially');
      return lane === 'replies'
        ? jsonResponse({ user_actions: [replyAction(31)] })
        : topicListResponse([singlePostTopic(1, 'topic 1', 'topic-1', '2026-05-20T00:00:00.000Z')]);
    });

    const profile = await readLinuxDoUser('alice', 'alice', { fetcher });

    expect(started).toEqual(new Set(['topics', 'replies']));
    expect(profile).toMatchObject({
      topics: [expect.objectContaining({ id: '1' })],
      replies: [expect.objectContaining({ id: '31' })]
    });
    expect(sourceDiagnosticSummary(profile)).toMatchObject({ partialErrorCount: 0 });
  });

  it('keeps profile success separate from an unavailable linux.do topic page', async () => {
    const fetcher = routeFetcher([
      [
        '/u/alice/summary.json',
        aliceSummary({ topic_count: 1 }, [
          singlePostTopic(42, 'summary topic', 'summary-topic', '2026-05-20T00:00:00.000Z')
        ])
      ],
      failingRoute('/topics/created-by/alice.json', 'topics unavailable'),
      ['/user_actions.json', jsonResponse({ user_actions: [] })]
    ]);

    const initial = await getLinuxDoUserDetails('alice', 'alice', { fetcher });
    expect(initial).toMatchObject({ username: 'alice', topicCount: 1 });
    expect(initial).not.toHaveProperty('topics');
    await expect(getLinuxDoUserTopics(initial, { fetcher })).rejects.toThrow('topics unavailable');
  });

  it('terminates full linux.do user pages when no source rows can be parsed', async () => {
    const fetcher = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/u/alice/summary.json') return aliceSummary();
      if (url.pathname === '/topics/created-by/alice.json') {
        return topicListResponse(Array.from({ length: 30 }, () => ({})));
      }
      return jsonResponse({ user_actions: Array.from({ length: 31 }, () => ({})) });
    });

    const topics = await readLinuxDoUser('alice', 'alice', { cursorType: 'topics', fetcher });
    const replies = await readLinuxDoUser('alice', 'alice', { cursorType: 'replies', fetcher });

    expect(topics).toMatchObject({ topics: [], hasMoreTopics: false, nextTopicsCursor: null });
    expect(replies).toMatchObject({ replies: [], hasMoreReplies: false, nextRepliesCursor: null });
  });

  it('continues user actions past a malformed lookahead without skipping later valid rows', async () => {
    const raw = Array.from({ length: 33 }, (_, i) =>
      i === 30 ? {} : { topic_id: i + 1, title: `Topic ${i + 1}`, post_number: 2, post_id: i + 1 }
    );
    const fetcher = async (input: string) => {
      const offset = Number(new URL(input).searchParams.get('offset') || 0);
      return Response.json({ user_actions: raw.slice(offset, offset + 31) });
    };
    const first = await getLinuxDoUserReplies(ALICE_PROFILE, { fetcher });
    expect(first.replies).toHaveLength(30);
    expect(first.nextRepliesCursor).toBe('30');
    const next = await getLinuxDoUserReplies(ALICE_PROFILE, { fetcher, cursor: first.nextRepliesCursor! });
    expect(next.replies?.map((row) => row.topicId)).toEqual(['32', '33']);
    expect(next.nextRepliesCursor).toBeNull();
  });

  it('reads the first real reply when an automatic reading anchor returns only the opening', async () => {
    const fetcher = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/t/900/7.json')
        return jsonResponse({ post_stream: { stream: [10, 20, 30], posts: [{ id: 10, post_number: 1 }] } });
      expect(url.pathname).toBe('/t/900/posts.json');
      expect(url.searchParams.getAll('post_ids[]')).toEqual(['20']);
      return jsonResponse({
        post_stream: {
          posts: [streamPost({ id: 20, floor: 2 }, 'u', '<p>Second</p>', '2026-08-05T00:00:00.000Z')]
        }
      });
    });
    const window = await getReplies({
      source: 'linuxdo',
      id: '900',
      order: 'oldest',
      position: { kind: 'target', target: { floor: 7, readingResume: true } },
      limit: 1,
      fetcher
    });
    expect(window).toMatchObject({ items: [{ floor: 2 }], currentOffset: 0, nextOffset: 1, hasMore: true });
  });

  it('opens a linux.do reply near-post as one anchored window', async () => {
    const stream = Array.from({ length: 120 }, (_, index) => 1000 + index);
    const posts = Array.from({ length: 20 }, (_, index) => {
      const floor = 81 + index;
      return {
        id: stream[floor - 1],
        post_number: floor,
        username: floor === 90 ? 'target' : `user-${floor}`,
        cooked: `<p>reply ${floor}</p>`,
        created_at: '2026-08-05T00:00:00.000Z',
        can_edit: floor === 90,
        ...(floor === 90 ? { raw: 'editable reply 90' } : {})
      };
    });
    const fetcher = vi.fn(async (input: string) => {
      expect(new URL(input).pathname).toBe('/t/900/90.json');
      expect(new URL(input).searchParams.get('include_raw')).toBe('true');
      return jsonResponse({ chunk_size: 20, post_stream: { posts, stream } });
    });

    const replies = await getReplies({
      source: 'linuxdo',
      id: '900',
      order: 'oldest',
      position: { kind: 'target', target: { floor: 90 } },
      limit: 30,
      discourseAuth: testLinuxDoAccess(),
      fetcher
    });

    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(replies).toMatchObject({
      currentPage: 3,
      currentOffset: 79,
      previousPage: 2,
      previousOffset: 49,
      hasMore: true,
      nextPage: 4,
      nextOffset: 99,
      totalCount: 119
    });
    expect(replies.items).toContainEqual(
      expect.objectContaining({ floor: 90, author: 'target', canEdit: true, contentMarkdown: 'editable reply 90' })
    );
  });

  it('reads only the linux.do stream tail IDs and then the adjacent older IDs', async () => {
    const stream = Array.from({ length: 46 }, (_, index) => 1000 + index);
    const requestedPostIds: string[][] = [];
    const fetcher = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/t/901.json') {
        return jsonResponse({ post_stream: { stream, posts: [] } });
      }
      if (url.pathname === '/t/901/posts.json') {
        const ids = url.searchParams.getAll('post_ids[]');
        requestedPostIds.push(ids);
        return jsonResponse({
          post_stream: {
            posts: ids.map((id) =>
              streamPost(
                { id: Number(id), floor: Number(id) - 999 },
                `user-${id}`,
                `<p>${id}</p>`,
                '2026-08-05T00:00:00.000Z'
              )
            )
          }
        });
      }
      throw new Error(`unexpected ${input}`);
    });

    const tail = await getReplies({
      source: 'linuxdo',
      id: '901',
      order: 'newest',
      position: { kind: 'start' },
      limit: 10,
      discourseAuth: testLinuxDoAccess(),
      fetcher
    });
    const older = await getReplies({
      source: 'linuxdo',
      id: '901',
      order: 'newest',
      position: { kind: 'cursor', page: tail.nextPage!, offset: tail.nextOffset ?? null },
      limit: 10,
      discourseAuth: testLinuxDoAccess(),
      fetcher
    });

    expect(requestedPostIds).toEqual([
      ['1041', '1042', '1043', '1044', '1045'],
      ['1031', '1032', '1033', '1034', '1035', '1036', '1037', '1038', '1039', '1040']
    ]);
    expect(tail.items.map((reply) => reply.floor)).toEqual([46, 45, 44, 43, 42]);
    expect(tail).toMatchObject({ currentPage: 5, previousPage: null, nextPage: 4, nextOffset: 30 });
    expect(older.items.map((reply) => reply.floor)).toEqual([41, 40, 39, 38, 37, 36, 35, 34, 33, 32]);
  });

  it('resolves later linux.do reply pages from the current server stream', async () => {
    let topicJsonCalls = 0;
    const fetcher = vi.fn(async (input: string) => {
      if (input.includes('/posts.json')) {
        if (!input.includes('40') || !input.includes('50')) {
          throw new Error(`stale reply stream request: ${input}`);
        }
        return jsonResponse({
          post_stream: {
            posts: [
              streamPost({ id: 40, floor: 4 }, 'reply 4', '<p>4</p>', '2026-05-20T00:04:00.000Z'),
              streamPost({ id: 50, floor: 5 }, 'reply 5', '<p>5</p>', '2026-05-20T00:05:00.000Z')
            ]
          }
        });
      }
      topicJsonCalls += 1;
      return topicResponse(900, 'linux.do topic', topicJsonCalls === 1 ? [1, 2, 3, 4, 5] : [1, 2, 3, 40, 50], [
        streamPost({ id: 1, floor: 1 }, 'alice', '<p>body</p>'),
        streamPost({ id: 2, floor: 2 }, 'reply 2', '<p>2</p>', '2026-05-20T00:02:00.000Z'),
        streamPost({ id: 3, floor: 3 }, 'reply 3', '<p>3</p>', '2026-05-20T00:03:00.000Z')
      ]);
    });

    const topic = await getTopic({ source: 'linuxdo', id: '900', fetcher });
    expect(topic).toMatchObject({ replyNextPage: 1, replyNextOffset: 2 });
    const replies = await getReplies({
      source: 'linuxdo',
      id: '900',
      order: 'oldest',
      position: {
        kind: 'cursor',
        page: topic.replyNextPage!,
        offset: topic.replyNextOffset!
      },
      fetcher
    });

    expect(replies.items.map((item) => item.floor)).toEqual([4, 5]);
    expect(fetcher.mock.calls.filter((call) => String(call[0]).includes('/t/900.json'))).toHaveLength(2);
    expect(fetcher.mock.calls.map((call) => call[0]).join('\n')).toContain('https://linux.do/t/900/posts.json');
  });

  it('keeps a linux.do topic-body quote preview and loads its cross-topic complete post separately', async () => {
    const fetcher = routeFetcher([
      [
        '/t/920/1.json',
        topicResponse(
          920,
          'Referenced topic',
          [11],
          [
            streamPost(
              { id: 11, floor: 1 },
              'alice',
              '<p>Complete cross-topic first paragraph.</p><p>Complete cross-topic second paragraph.</p>'
            )
          ]
        )
      ],
      [
        /.*/,
        topicResponse(
          910,
          'Topic with external quote',
          [1],
          [
            streamPost(
              { id: 1, floor: 1 },
              'bob',
              '<aside data-post="1" class="quote" data-topic="920" data-username="alice"><blockquote><p>Short cross-topic preview.</p></blockquote></aside><p>Topic body</p>'
            )
          ]
        )
      ]
    ]);

    const topic = await getTopic({ source: 'linuxdo', id: '910', fetcher });
    const completePost = await getReply({ source: 'linuxdo', id: '920', floor: 1, fetcher });

    expectIncludes(topic.contentHtml, 'data-topic="920"', 'Short cross-topic preview.');
    expect(topic.contentHtml).not.toContain('Complete cross-topic second paragraph.');
    expect(completePost.contentHtml).toBe(
      '<p>Complete cross-topic first paragraph.</p><p>Complete cross-topic second paragraph.</p>'
    );
  });

  it('keeps a linux.do reply quote preview and loads the same-topic complete post separately', async () => {
    const fetcher = vi.fn(async () =>
      topicResponse(
        910,
        'linux.do quoted author',
        [1, 2],
        [
          streamPost(
            { id: 1, floor: 1 },
            'alice',
            '<p>Complete post first paragraph.</p><p>Complete post second paragraph.</p>'
          ),
          streamPost(
            { id: 2, floor: 2 },
            'bob',
            '<aside data-post="1" class="quote" data-topic="910" data-username="alice"><blockquote><p>Short preview.</p></blockquote></aside><p>Reply</p>',
            '2026-05-20T00:02:00.000Z'
          )
        ]
      )
    );

    const topic = await getTopic({ source: 'linuxdo', id: '910', fetcher });
    const completePost = await getReply({ source: 'linuxdo', id: '910', floor: 1, fetcher });

    expect(topic.replies[0]).toMatchObject({
      quotedPosts: [
        {
          reference: { source: 'linuxdo', topicId: '910', postNumber: 1 },
          author: { label: 'alice', username: 'alice' },
          preview: 'Short preview.'
        }
      ],
      preparedContent: {
        contentPlan: {
          rows: [{ type: 'quote' }, { type: 'richText', html: '<div class="forum-reply-content"><p>Reply</p></div>' }]
        }
      }
    });
    expect(completePost.contentHtml).toBe(
      '<p>Complete post first paragraph.</p><p>Complete post second paragraph.</p>'
    );
  });

  it('keeps a linux.do reply quote target topic instead of treating it as a local floor', async () => {
    const fetcher = vi.fn(async () =>
      topicResponse(
        2685882,
        'Topic with cross-topic reply quote',
        [3, 1, 2],
        [
          { id: 3, post_number: 1, username: 'op', cooked: '<p>Opening post.</p>' },
          streamPost({ id: 1, floor: 7 }, 'local', '<p>Wrong local floor.</p>', '2026-07-31T00:00:00.000Z'),
          streamPost(
            { id: 2, floor: 8 },
            'bob',
            '<aside data-post="7" class="quote" data-topic="2679944" data-username="alice"><div class="title"><div class="quote-title__text-content"><a href="https://linux.do/t/topic/2679944/7">Referenced topic</a></div></div><blockquote><p>Cross-topic preview.</p></blockquote></aside><p>Reply body.</p>',
            '2026-07-31T00:02:00.000Z'
          )
        ],
        { created_at: '2026-07-31T00:00:00.000Z' }
      )
    );

    const topic = await getTopic({ source: 'linuxdo', id: '2685882', fetcher });

    expect(topic.replies.find((reply) => reply.floor === 8)).toMatchObject({
      floor: 8,
      preparedContent: {
        contentPlan: {
          rows: [
            { type: 'quote' },
            { type: 'richText', html: '<div class="forum-reply-content"><p>Reply body.</p></div>' }
          ]
        }
      },
      quotedPosts: [
        {
          reference: { source: 'linuxdo', topicId: '2679944', postNumber: 7 },
          author: { label: 'alice', username: 'alice' },
          preview: 'Cross-topic preview.',
          topicTitle: 'Referenced topic',
          topicUrl: 'https://linux.do/t/topic/2679944/7'
        }
      ]
    });
  });

  it('keeps linux.do opening and reply quote metadata consistent before media rendering', async () => {
    const quoteHtml =
      '<aside data-post="1" class="quote" data-topic="911"><div class="title"><img alt="" width="24" height="24" src="https://cdn.ldstatic.com/user_avatar/linux.do/alice/48/1.png" class="avatar"><div class="quote-title__text-content"><a href="https://linux.do/t/topic/911/1">Quoted topic</a></div></div><blockquote><p>Original text</p></blockquote></aside>';
    const fetcher = vi.fn(async () =>
      topicResponse(
        911,
        'linux.do quoted author avatar',
        [1, 2],
        [
          streamPost({ id: 1, floor: 1 }, 'alice', `${quoteHtml}<p>body</p>`),
          streamPost({ id: 2, floor: 2 }, 'bob', `${quoteHtml}<p>Reply</p>`, '2026-05-20T00:02:00.000Z')
        ]
      )
    );

    const topic = await getTopic({ source: 'linuxdo', id: '911', fetcher });

    expect(topic.replies[0].quotedPosts).toEqual([
      {
        reference: { source: 'linuxdo', topicId: '911', postNumber: 1 },
        author: {
          label: 'alice',
          avatar: 'https://cdn.ldstatic.com/user_avatar/linux.do/alice/48/1.png'
        },
        preview: 'Original text',
        topicTitle: 'Quoted topic',
        topicUrl: 'https://linux.do/t/topic/911/1'
      }
    ]);
    const openingQuote = requirePreparedForumContent(topic.preparedContent, topic.contentHtml, {
      role: 'opening',
      source: 'linuxdo',
      topicId: topic.id
    }).rows.find((row) => row.type === 'quote');
    expect(openingQuote?.type === 'quote' ? openingQuote.quote : undefined).toEqual(topic.replies[0].quotedPosts?.[0]);
  });

  it('refreshes linux.do reply stream when reloading the first reply page', async () => {
    let topicJsonCalls = 0;
    const fetcher = vi.fn(async (input: string) => {
      if (String(input).includes('/posts.json')) {
        const url = new URL(String(input));
        const postIds = url.searchParams.getAll('post_ids[]');
        return jsonResponse({
          post_stream: {
            posts: postIds.map((id) =>
              streamPost(
                { id: Number(id), floor: Number(id) },
                `reply ${id}`,
                `<p>${id}</p>`,
                `2026-05-20T00:0${id}:00.000Z`
              )
            )
          }
        });
      }
      topicJsonCalls += 1;
      return topicResponse(9901, 'linux.do refresh replies', topicJsonCalls === 1 ? [1, 2] : [1, 2, 3], [
        streamPost({ id: 1, floor: 1 }, 'alice', '<p>body</p>'),
        streamPost({ id: 2, floor: 2 }, 'reply 2', '<p>2</p>', '2026-05-20T00:02:00.000Z')
      ]);
    });

    await getTopic({ source: 'linuxdo', id: '9901', fetcher });
    const replies = await getReplies({
      source: 'linuxdo',
      id: '9901',
      order: 'oldest',
      position: { kind: 'start' },
      limit: 30,
      fetcher
    });

    expect(replies.items.map((item) => item.floor)).toEqual([2, 3]);
    expect(fetcher.mock.calls.filter((call) => String(call[0]).includes('/t/9901.json'))).toHaveLength(2);
  });

  it('maps linux.do logged-in post state onto topic and reply actions', async () => {
    const fetcher = routeFetcher([
      [
        '/posts/1002.json',
        jsonResponse(
          streamPost({ id: 1002, floor: 2 }, 'bob', '<p>reply</p>', '2026-05-20T00:01:00.000Z', {
            raw: 'reply raw',
            can_edit: true,
            can_delete: true
          })
        )
      ],
      [
        /.*/,
        topicResponse(
          900,
          'linux.do logged in topic',
          [1001, 1002],
          [
            streamPost({ id: 1001, floor: 1 }, 'alice', '<p>topic</p>', {
              like_count: 3,
              actions_summary: [{ id: 2, acted: true, can_act: false }]
            }),
            streamPost({ id: 1002, floor: 2 }, 'bob', '<p>reply</p>', '2026-05-20T00:01:00.000Z', {
              can_edit: true,
              like_count: 1,
              can_delete: true,
              actions_summary: [{ id: 2, acted: false, can_act: true }]
            })
          ],
          { slug: 'linux-do-logged-in-topic', views: 10, bookmarked: true, bookmark_id: 700 }
        )
      ]
    ]);

    const topic = await getTopic({ source: 'linuxdo', id: '900', fetcher });

    expect(topic).toMatchObject({
      commentId: 1001,
      liked: true,
      likeCount: 3,
      canLike: false,
      bookmarked: true,
      bookmarkId: 700
    });
    expect(topic.replies[0]).toMatchObject({
      commentId: 1002,
      liked: false,
      likeCount: 1,
      canLike: true,
      canDelete: true,
      canEdit: true
    });
    expect(topic.replies[0]?.contentMarkdown).toBeUndefined();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('marks own linux.do posts unlikable while keeping other posts likable', async () => {
    const canLikeAction = [{ id: 2, acted: false, can_act: true }];
    const fetcher = vi.fn(async () =>
      topicResponse(
        902,
        'linux.do own post like permissions',
        [2101, 2102, 2103],
        [
          streamPost({ id: 2101, floor: 1 }, 'everythink', '<p>topic</p>', {
            yours: true,
            actions_summary: canLikeAction
          }),
          streamPost({ id: 2102, floor: 2 }, 'everythink', '<p>own reply</p>', '2026-05-20T00:01:00.000Z', {
            yours: true,
            actions_summary: canLikeAction
          }),
          streamPost({ id: 2103, floor: 3 }, 'alice', '<p>other reply</p>', '2026-05-20T00:02:00.000Z', {
            actions_summary: canLikeAction
          })
        ],
        { slug: 'linux-do-own-post-like-permissions', views: 10 }
      )
    );

    const topic = await getTopic({ source: 'linuxdo', id: '902', fetcher });

    expect(topic).toMatchObject({ commentId: 2101, canLike: false });
    expect(topic.replies[0]).toMatchObject({ commentId: 2102, canLike: false });
    expect(topic.replies[1]).toMatchObject({ commentId: 2103, canLike: true });
  });

  it.each([true, false])(
    'advances by indexed slots across a deleted reply (embedded %s, TOPIC-03)',
    async (embedded) => {
      const stream = Array.from({ length: 36 }, (_, i) => 100 + i);
      const post = (id: number) =>
        streamPost(
          { id, floor: id - 99 },
          'author',
          `<p>${id}</p>`,
          id === 102 ? { deleted_at: '2026-05-20T00:03:00.000Z', user_deleted: true } : {}
        );
      const fetcher = async (input: string) => {
        const url = new URL(input);
        if (url.pathname === '/t/42/posts.json') {
          return jsonResponse({
            post_stream: { posts: url.searchParams.getAll('post_ids[]').map((id) => post(Number(id))) }
          });
        }
        return topicResponse(42, 'Topic', stream, (embedded ? [100, 101, 102, 104] : [100, 101, 104]).map(post));
      };
      const input = { source: 'linuxdo' as const, id: '42', fetcher };
      const detail = await getTopic(input);
      expect(detail).toMatchObject({ replyCompleteness: 'complete', replyHasMore: true, replyNextOffset: 30 });
      expect(detail.replies.map((row) => row.commentId)).toEqual(stream.slice(1, 31).filter((id) => id !== 102));
      const data = firstReplyData(detail, 'oldest')!;
      const position = nextReplyPage(data.pages[0])!;
      const page = await getReplies({ ...input, order: 'oldest', position });
      expect(page.items.map((row) => row.commentId)).toEqual(stream.slice(31));
      expect(page.hasMore).toBe(false);
    }
  );

  it.each(['deleted', 'missing', 'invalid'] as const)(
    'distinguishes a %s linux.do window from a parse failure (TOPIC-03)',
    async (state) => {
      const deleted = streamPost({ id: 101, floor: 2 }, 'author', '', { deleted_at: '2026-05-20T00:03:00.000Z' });
      const fetcher = async (input: string) => {
        if (new URL(input).pathname === '/t/42/posts.json') {
          return jsonResponse({
            post_stream: {
              posts: state === 'deleted' ? [{ ...deleted, id: 102, post_number: 3 }] : state === 'missing' ? [] : [{}]
            }
          });
        }
        return topicResponse(42, 'Topic', [100, 101, 102, 103], [deleted]);
      };
      const read = getReplies({
        source: 'linuxdo',
        id: '42',
        fetcher,
        order: 'oldest',
        position: { kind: 'cursor', page: 1, offset: 0, requireComplete: true },
        limit: 2
      });
      if (state !== 'deleted') {
        await expect(read).rejects.toThrow('回复窗口不完整');
        return;
      }
      const page = await read;
      expect(page).toMatchObject({ items: [], completeness: 'complete', nextOffset: 2, hasMore: true });
      expect(sourceDiagnosticSummary(page)).toMatchObject({ isExpectedEmpty: true, isParseEmpty: false });
    }
  );

  it('omits linux.do replies that the original site marks as deleted', async () => {
    const fetcher = vi.fn(async () =>
      topicResponse(
        901,
        'linux.do deleted reply topic',
        [2001, 2002, 2003],
        [
          streamPost({ id: 2001, floor: 1 }, 'alice', '<p>topic</p>'),
          streamPost({ id: 2002, floor: 2 }, 'bob', '<p>visible reply</p>', '2026-05-20T00:01:00.000Z'),
          streamPost({ id: 2003, floor: 3 }, 'everythink', '<p>(帖子已被作者删除)</p>', '2026-05-20T00:02:00.000Z', {
            deleted_at: '2026-05-20T00:03:00.000Z',
            user_deleted: true
          })
        ],
        { slug: 'linux-do-deleted-reply-topic', views: 10 }
      )
    );

    const topic = await getTopic({ source: 'linuxdo', id: '901', fetcher });

    expect(topic.replies).toHaveLength(1);
    expect(topic.replies[0]).toMatchObject({
      commentId: 2002,
      contentHtml: expect.stringContaining('visible reply')
    });
  });

  it('refuses anonymous linux.do adapter search and never falls back after expiry', async () => {
    const anonymousFetcher = vi.fn();

    await expect(searchTopics({ source: 'linuxdo', query: 'codex', fetcher: anonymousFetcher })).rejects.toMatchObject({
      kind: 'login-required',
      source: 'linuxdo'
    });
    expect(anonymousFetcher).not.toHaveBeenCalled();

    const expiredFetcher = routeFetcher([csrfRoute(), ['linux.do/search?', new Response('', { status: 401 })]]);
    await expect(searchLinuxDo('codex', expiredFetcher)).rejects.toThrow();
    expect(expiredFetcher.mock.calls.every(([input]) => new URL(String(input)).hostname === 'linux.do')).toBe(true);
  });
  it('keeps empty linux.do search responses empty instead of falling back to latest topics', async () => {
    const fetcher = routeFetcher([
      csrfRoute(),
      ['linux.do/search?', jsonResponse({ topics: [], posts: [] })],
      unexpectedRoute()
    ]);

    const search = await searchLinuxDo('fallback keyword', fetcher);

    expect(search.items).toEqual([]);
    const calls = fetcher.mock.calls.map((call) => call[0]).join('\n');
    expect(calls).toContain('https://linux.do/search');
    expect(calls).not.toContain('https://linux.do/latest.json');
  });

  it('maps Discourse first-post authors and paginates results', async () => {
    const fetcher = vi.fn(async (input: string, _init?: RequestInit) => {
      const url = new URL(input);
      expect(url.pathname).toBe('/search');
      expect(url.searchParams.get('q')).toBe('keyword');
      expect(url.searchParams.get('page')).toBe('1');
      expect(url.searchParams.has('type_filter')).toBe(false);
      return jsonResponse({
        grouped_search_result: { more_full_page_results: false },
        topics: [501, 502, 503].map((id) => singlePostTopic(id, `linux result ${id} keyword`, `linux-result-${id}`)),
        posts: [501, 502, 503].map((id) => ({
          id: id + 1000,
          topic_id: id,
          post_number: 1,
          username: `author-${id}`,
          avatar_template: `/user_avatar/linux.do/author-${id}/{size}/1.png`,
          blurb: `matching post ${id}`
        })),
        users: []
      });
    });

    const first = await searchLinuxDo('keyword', fetcher, { limit: 1 });
    const second = await searchLinuxDo('keyword', fetcher, { page: first.nextPage ?? 2, limit: 1 });

    expect(first.items).toEqual([
      expect.objectContaining({
        id: '501',
        author: 'author-501',
        authorAvatar: 'https://linux.do/user_avatar/linux.do/author-501/96/1.png'
      })
    ]);
    expect(first.hasMore).toBe(true);
    expect(first.nextPage).toBe(2);
    expect(second.items.map((item) => item.id)).toEqual(['502']);
    const searchCalls = fetcher.mock.calls
      .map((call) => new URL(String(call[0])))
      .filter((url) => url.pathname === '/search');
    expect(searchCalls.map((url) => url.searchParams.get('page'))).toEqual(['1', '1']);
  });

  it('keeps the matched reply author separate from the topic author in linux.do search', async () => {
    const match = { username: 'reply-author', avatar_template: '/user_avatar/linux.do/reply-author/{size}/1.png' };
    const fetcher = routeFetcher([
      [
        'linux.do/search?',
        jsonResponse({
          topics: [
            singlePostTopic(510, 'AI discussion', 'ai-discussion', '2026-11-25T00:00:00.000Z', { posts_count: 50 }),
            singlePostTopic(511, 'AI topic with a known author', 'ai-topic', '2026-11-25T00:00:00.000Z', {
              posts_count: 2,
              posters: [{ user_id: 7, description: 'Original Poster' }]
            })
          ],
          posts: [
            { ...match, topic_id: 510, post_number: 50, blurb: 'matching reply' },
            { ...match, topic_id: 511, post_number: 2, name: '回帖佬' }
          ],
          users: [{ id: 7, username: 'op', name: '楼主' }]
        })
      ]
    ]);

    const result = await searchLinuxDo('AI', fetcher);

    expect(result.items).toEqual([
      expect.objectContaining({
        id: '510',
        excerpt: 'matching reply',
        author: '',
        authorAvatar: undefined,
        matchedReplyAuthor: {
          author: 'reply-author',
          authorAvatar: 'https://linux.do/user_avatar/linux.do/reply-author/96/1.png'
        }
      }),
      expect.objectContaining({
        id: '511',
        author: '楼主',
        authorId: 'op',
        matchedReplyAuthor: {
          author: '回帖佬',
          authorAvatar: 'https://linux.do/user_avatar/linux.do/reply-author/96/1.png'
        }
      })
    ]);
  });

  it('does not treat Cloudflare marker text inside Discourse JSON as a challenge', async () => {
    const fetcher = routeFetcher([
      csrfRoute(),
      [
        'linux.do/search?',
        jsonResponse({
          grouped_search_result: { more_full_page_results: false },
          topics: [singlePostTopic(506, 'cf-turnstile integration notes', 'cf-turnstile-integration-notes')],
          posts: [
            {
              id: 1506,
              topic_id: 506,
              post_number: 1,
              username: 'author-506',
              blurb: 'ordinary discussion about challenge-platform behavior'
            }
          ],
          users: []
        })
      ]
    ]);

    const result = await searchLinuxDo('cf-turnstile', fetcher);

    expect(result.items).toEqual([
      expect.objectContaining({
        id: '506',
        title: 'cf-turnstile integration notes'
      })
    ]);
  });

  it('keeps linux.do reply matches without claiming the reply author is the OP', async () => {
    const fetcher = routeFetcher([
      csrfRoute(),
      [
        'linux.do/search?',
        jsonResponse({
          grouped_search_result: { more_full_page_results: false },
          topics: [
            singlePostTopic(504, 'reply-only match', 'reply-only-match', undefined, {
              bumped_at: '2026-05-21T00:01:00.000Z',
              posts_count: 2,
              posters: [],
              last_poster_username: 'last-replier'
            }),
            singlePostTopic(505, 'reply match with topic creator', 'reply-match-with-topic-creator', undefined, {
              bumped_at: '2026-05-21T00:01:00.000Z',
              posts_count: 2,
              posters: [],
              last_poster_username: 'another-last-replier',
              details: {
                created_by: {
                  username: 'topic-owner',
                  avatar_template: '/user_avatar/linux.do/topic-owner/{size}/1.png'
                }
              }
            })
          ],
          posts: [
            {
              topic_id: 504,
              post_number: 2,
              username: 'reply-author',
              avatar_template: '/user_avatar/linux.do/reply-author/{size}/1.png',
              blurb: 'matching reply'
            },
            {
              topic_id: 505,
              post_number: 2,
              username: 'another-reply-author',
              avatar_template: '/user_avatar/linux.do/another-reply-author/{size}/1.png',
              blurb: 'another matching reply'
            }
          ],
          users: []
        })
      ]
    ]);

    const search = await searchLinuxDo('reply-only', fetcher);

    expect(search.items).toEqual([
      expect.objectContaining({ id: '504', author: '', excerpt: 'matching reply' }),
      expect.objectContaining({ id: '505', author: 'topic-owner', excerpt: 'another matching reply' })
    ]);
    expect(sourceDiagnosticSummary(search)).toMatchObject({
      candidateCount: 2,
      validCount: 2,
      droppedCount: 0,
      isParseEmpty: false
    });
  });

  it('keeps official linux.do search results even when they do not contain the full query text', async () => {
    const fetcher = routeFetcher([
      [
        'linux.do/search?',
        jsonResponse({
          grouped_search_result: { more_full_page_results: false },
          topics: [
            singlePostTopic(901, '国产安卓手机免root跳过原生esim认证申请giffgaff卡', 'android-esim-giffgaff'),
            singlePostTopic(902, '怎么把别的手机收的短信转发到我的手机上？', 'sms-forward', '2026-05-20T00:00:00.000Z')
          ],
          posts: [{ topic_id: 902, blurb: '官方搜索认为这个话题相关。' }],
          users: []
        })
      ],
      unexpectedRoute()
    ]);

    const search = await searchLinuxDo('安卓手机免', fetcher);

    expect(search.items.map((item) => item.id)).toEqual(['901', '902']);
  });

  it('builds authenticated linux.do search headers before transport adds user presence', async () => {
    const fetcher = vi.fn(async (input: string, _init?: RequestInit) => {
      const url = new URL(input);
      if (url.pathname === '/session/csrf.json') return jsonResponse({ csrf: 'csrf-token' });
      expect(url.pathname).toBe('/search');
      expect(url.searchParams.get('q')).toBe('keyword');
      expect(url.searchParams.get('page')).toBe('1');
      expect(url.searchParams.has('type_filter')).toBe(false);
      return jsonResponse({
        topics: [singlePostTopic(605, 'linux latest keyword', 'linux-latest-keyword')],
        users: []
      });
    });

    const search = await searchLinuxDo('keyword', fetcher);

    expect(search.items.map((item) => item.id)).toEqual(['605']);
    const calls = fetcher.mock.calls.map((call) => String(call[0])).join('\n');
    expect(calls).toContain('https://linux.do/search');
    expect(calls).not.toContain('https://linux.do/discourse-ai/embeddings/semantic-search');
    const searchCall = fetcher.mock.calls.find((call) => new URL(String(call[0])).pathname === '/search');
    const init = searchCall?.[1];
    expect(new Headers(init?.headers).get('Discourse-Present')).toBeNull();
    expect(init).toEqual(
      expect.objectContaining({
        headers: expect.objectContaining({
          Accept: 'application/json, text/javascript, */*; q=0.01',
          Referer: 'https://linux.do/search?expanded=true&q=keyword',
          'X-CSRF-Token': 'csrf-token',
          'X-Requested-With': 'XMLHttpRequest'
        })
      })
    );
  });

  it('maps linux.do search result category ids through site categories', async () => {
    const fetcher = routeFetcher([
      [
        'linux.do/search?',
        jsonResponse({
          topics: [
            singlePostTopic(701, 'linux category keyword', 'linux-category-keyword', undefined, { category_id: 4 })
          ],
          users: []
        })
      ],
      ['linux.do/site.json', jsonResponse({ categories: [{ id: 4, name: '开发调优', slug: 'dev' }] })],
      unexpectedRoute()
    ]);

    const search = await searchLinuxDo('keyword', fetcher);

    expect(search.items[0]).toMatchObject({ id: '701', categoryId: '4', category: '开发调优' });
    expect(fetcher.mock.calls.map((call) => call[0]).join('\n')).toContain('https://linux.do/site.json');
  });

  it('keeps linux.do search results in the official relevance order', async () => {
    const fetcher = routeFetcher([
      [
        'linux.do/search?',
        jsonResponse({
          topics: [
            singlePostTopic(801, 'linux older keyword', 'linux-older-keyword', '2026-05-20T00:00:00.000Z', {
              bumped_at: '2026-05-28T00:00:00.000Z'
            }),
            singlePostTopic(802, 'linux newer keyword', 'linux-newer-keyword', '2026-05-22T00:00:00.000Z')
          ],
          users: []
        })
      ],
      unexpectedRoute()
    ]);

    const search = await searchLinuxDo('keyword', fetcher);

    expect(search.items.map((item) => item.id)).toEqual(['801', '802']);
  });

  it('sends gateway-supplied linux.do login access when searching', async () => {
    const fetcher = routeFetcher([
      csrfRoute(''),
      [
        '/search?',
        jsonResponse({
          topics: [singlePostTopic(601, 'linux logged in keyword', 'linux-logged-in-keyword')],
          users: []
        })
      ],
      unexpectedRoute()
    ]);

    const search = await searchLinuxDo('keyword', fetcher);

    expect(search.items.map((item) => item.id)).toEqual(['601']);
    const [input, init] = fetcher.mock.calls.find((call) => new URL(String(call[0])).pathname === '/search') || [];
    const url = new URL(String(input));
    expect(url.pathname).toBe('/search');
    expect(url.searchParams.get('q')).toBe('keyword');
    expect(url.searchParams.get('page')).toBe('1');
    expect(url.searchParams.has('type_filter')).toBe(false);
    expect(init).toEqual(
      expect.objectContaining({
        headers: expect.objectContaining({
          'Discourse-Logged-In': 'true',
          Referer: 'https://linux.do/search?expanded=true&q=keyword',
          'User-Agent': 'LinuxDo WebView UA',
          'X-CSRF-Token': 'csrf-token',
          'X-Requested-With': 'XMLHttpRequest'
        })
      })
    );
    expect(init?.headers).not.toHaveProperty('Cookie');
  });

  it('marks visible linux.do reads ahead of background account refresh', async () => {
    const visibleFetcher = vi.fn(async (input: string, _init?: RequestInit) =>
      new URL(input).pathname === '/site.json' ? jsonResponse({ categories: [] }) : topicListResponse([])
    );
    const accountFetcher = vi.fn(async () =>
      jsonResponse({ current_user: { id: 42, username: 'alice', name: 'Alice' } })
    );

    await getFeed({ source: 'linuxdo', fetcher: visibleFetcher });
    await getCategories({ source: 'linuxdo', fetcher: visibleFetcher });
    await getLinuxDoCurrentUserIdentity({ fetcher: accountFetcher });

    const visibleIntents = visibleFetcher.mock.calls.map(([, init]) => browserFetchIntentFromInit(init));
    const accountIntent = browserFetchIntentFromInit(callInit(accountFetcher));

    expect(visibleIntents).toEqual([
      { owner: 'feed', priority: 'foreground' },
      { owner: 'feed', priority: 'foreground' }
    ]);
    expect(accountIntent).toEqual({ owner: 'account', priority: 'background' });
  });

  it('passes linux.do site filters through Discourse search syntax', async () => {
    const fetcher = vi.fn(async (input: string) =>
      input.includes('/session/csrf.json')
        ? jsonResponse({ csrf: 'csrf-token' })
        : jsonResponse({ topics: [], posts: [] })
    );

    await searchLinuxDo('AI', fetcher, {
      categories: [{ source: 'linuxdo', id: '4', name: '开发调优', slug: 'dev' }],
      filter: {
        ...DEFAULT_SEARCH_FILTERS.linuxdo,
        scope: 'title',
        category: '4',
        tags: ['人工智能'],
        username: 'alice',
        timeRange: 'all',
        order: 'latest'
      }
    });

    const url = new URL(
      String(fetcher.mock.calls.find((call) => new URL(String(call[0])).pathname === '/search')?.[0] || '')
    );
    expect(url.searchParams.get('q')).toBe('AI in:title category:4 tags:人工智能 @alice order:latest');
  });

  it('tags linux.do Cloudflare topic errors so the app can open verification', async () => {
    const fetcher = textFetcher('<html><div class="cf-turnstile"></div></html>', {
      status: 403,
      headers: { 'cf-mitigated': 'challenge' }
    });

    const error = await getTopic({ source: 'linuxdo', id: '123', fetcher }).catch((caught) => caught);

    expect(isLinuxDoCloudflareError(error)).toBe(true);
    expect(error).toMatchObject({
      message: 'linux.do 需要完成 Cloudflare 验证',
      source: 'linuxdo',
      reason: 'cloudflare'
    });
  });

  it.each([
    [503, '<html>upstream unavailable</html>', 'HTTP 503'],
    [200, '<html>not json</html>', 'linux.do 返回内容格式不正确']
  ] as const)('reports a non-JSON linux.do response with HTTP %i', async (status, html, error) => {
    const fetcher = textFetcher(html, { status, headers: { 'content-type': 'text/html' } });
    await expect(getFeed({ source: 'linuxdo', fetcher })).rejects.toThrow(error);
  });

  it('loads selectable linux.do tags with category and current selections', async () => {
    const fetcher = vi.fn(async () =>
      jsonResponse({
        results: [
          { id: '人工智能', name: '人工智能', count: 12 },
          { id: '快问快答', name: '快问快答', count: 3 }
        ]
      })
    );

    const tags = await searchLinuxDoTags({
      query: '人',
      categoryId: '4',
      limit: 20,
      fetcher,
      linuxDoAccess: testLinuxDoAccess()
    });

    expect(tags).toEqual([
      { name: '人工智能', topicCount: 12 },
      { name: '快问快答', topicCount: 3 }
    ]);
    const url = callUrl(fetcher);
    expect(url.pathname).toBe('/tags/filter/search');
    expect(url.searchParams.get('q')).toBe('人');
    expect(url.searchParams.get('categoryId')).toBe('4');
    expect(url.searchParams.has('selected_tags[]')).toBe(false);
    expect(url.searchParams.get('limit')).toBe('8');
    expect(url.searchParams.has('filterForInput')).toBe(false);
    expect(callInit(fetcher)).toEqual(
      expect.objectContaining({
        headers: expect.objectContaining({
          'Discourse-Logged-In': 'true',
          'User-Agent': 'LinuxDo WebView UA'
        })
      })
    );
    expect(callInit(fetcher)?.headers).not.toHaveProperty('Cookie');
  });

  it('loads selectable linux.do authors without groups', async () => {
    const fetcher = vi.fn(async () =>
      jsonResponse({
        users: [
          { id: 7, username: 'alice', name: 'Alice', avatar_template: '/user_avatar/linux.do/alice/{size}/1.png' }
        ],
        groups: [{ id: 2, name: 'staff' }]
      })
    );

    const users = await searchLinuxDoUsers({
      term: 'ali',
      categoryId: '4',
      limit: 20,
      fetcher,
      linuxDoAccess: testLinuxDoAccess()
    });

    expect(users).toEqual([
      {
        id: '7',
        username: 'alice',
        displayName: 'Alice',
        avatar: 'https://linux.do/user_avatar/linux.do/alice/96/1.png'
      }
    ]);
    const url = callUrl(fetcher);
    expect(url.pathname).toBe('/u/search/users');
    expect(url.searchParams.get('term')).toBe('ali');
    expect(url.searchParams.get('include_groups')).toBe('false');
    expect(url.searchParams.get('category_id')).toBe('4');
    expect(url.searchParams.get('limit')).toBe('20');
  });

  it('loads linux.do semantic results with an AI marker', async () => {
    const fetcher = vi.fn(async () =>
      jsonResponse({
        topics: [
          singlePostTopic(88, 'AI semantic result', 'ai-semantic-result', '2026-07-17T00:00:00.000Z', {
            posts_count: 2
          })
        ],
        posts: [
          {
            topic_id: 88,
            post_number: 2,
            username: 'reply-author',
            name: '语义搜索回帖者',
            avatar_template: '/user_avatar/linux.do/reply-author/{size}/1.png',
            blurb: '[!important]+ semantic match'
          }
        ],
        users: []
      })
    );

    const result = await semanticSearch('AI tags:人工智能', fetcher);

    expect(result.items).toEqual([
      expect.objectContaining({
        id: '88',
        excerpt: 'semantic match',
        isAiGenerated: true,
        author: '',
        matchedReplyAuthor: {
          author: '语义搜索回帖者',
          authorAvatar: 'https://linux.do/user_avatar/linux.do/reply-author/96/1.png'
        }
      })
    ]);
    expect(result.hasMore).toBe(false);
    expect(result.nextPage).toBeNull();
    const url = callUrl(fetcher);
    expect(url.pathname).toBe('/discourse-ai/embeddings/semantic-search');
    expect(url.searchParams.get('q')).toBe('AI tags:人工智能');
  });

  it('keeps a zero-result linux.do semantic response distinct from an API failure', async () => {
    const fetcher = vi.fn(async () => jsonResponse({ topics: [], posts: [], users: [] }));

    const result = await semanticSearch('nothing', fetcher);

    expect(result.items).toEqual([]);
    expect(result.errors).toEqual({});
    expect(result.hasMore).toBe(false);
  });

  it.each([403, 404, 429])('preserves HTTP %s from the linux.do semantic endpoint', async (status) => {
    const fetcher = vi.fn(async () => jsonResponse({ errors: [`HTTP ${status}`] }, { status }));

    await expect(semanticSearch('AI', fetcher)).rejects.toMatchObject({ status });
  });

  it('preserves a network failure from the linux.do semantic endpoint', async () => {
    const fetcher = vi.fn(async () => {
      throw new Error('network down');
    });

    await expect(semanticSearch('AI', fetcher)).rejects.toThrow('network down');
  });
});

// Compose only the lanes explicitly requested by this parser fixture.
async function readLinuxDoUser(
  id: string,
  username: string,
  { cursorType, ...options }: Parameters<typeof getLinuxDoUserDetails>[2] & { cursorType?: 'topics' | 'replies' } = {}
): Promise<
  import('@/domain/forum/models').UserDetails &
    Partial<import('@/domain/forum/models').UserTopicsPage> &
    import('@/domain/forum/models').UserRepliesPage
> {
  const profile = await getLinuxDoUserDetails(id, username, options);
  if (cursorType === 'topics') {
    const page = await getLinuxDoUserTopics(profile, options);
    return mergeSourceDiagnosticSummaries({ ...profile, ...page }, 'discourse-user', [profile, page]);
  }
  if (cursorType === 'replies') {
    const page = await getLinuxDoUserReplies(profile, options);
    return mergeSourceDiagnosticSummaries({ ...profile, ...page }, 'discourse-user', [profile, page]);
  }
  const [topics, replies] = await Promise.all([
    getLinuxDoUserTopics(profile, options),
    getLinuxDoUserReplies(profile, options)
  ]);
  return mergeSourceDiagnosticSummaries({ ...profile, ...topics, ...replies }, 'discourse-user', [
    profile,
    topics,
    replies
  ]);
}
