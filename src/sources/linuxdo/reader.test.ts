import { getEventListeners } from 'node:events';
import { jsonTextResponse, jsonResponse, linuxDoListResponse } from '../../../tests/helpers/jsonResponse';
import { describe, expect, it, vi } from 'vitest';

import { sanitizeLinuxDoContentHtml } from './parser';
import { requirePreparedForumContent } from '@/domain/forum/topicContentSplit';
import { sourceDiagnosticSummary } from '@/platform/diagnostics/sourceDiagnosticSummary';
import {
  RequestCanceledError,
  RequestTimeoutError,
  withAbortableTimeout,
  type Fetcher
} from '@/platform/network/request';
import { createLinuxDoWebViewFallbackFetcher } from './browserFallback';
import {
  readLinuxDoCategoryMinPostLength,
  categoryMapForTopics,
  categoryMapFromData,
  fetchLinuxDoJson,
  getLinuxDoCategories
} from './reader';
import { getLinuxDoFeed } from './feed';
import { getLinuxDoConversationPage, getLinuxDoReplies, getLinuxDoReply, getLinuxDoTopic } from './topic';
import {
  hasTrustedLinuxDoFeedReading,
  isExplicitlyUnseenLinuxDoTopic,
  linuxDoTopicRequiresReadingConfirmation
} from './feedReadingEvidence';
import {
  expectFeedPageIds,
  expectUniqueTopicCount,
  loopingFeedFetcher,
  orderedFeedFetcher,
  overlappingFeedPages,
  pagedFeedFetcher
} from '../../../tests/helpers/linuxDoFeed';
import { expectIncludes } from '../../../tests/unit/checks';

function topic(index: number) {
  return {
    id: index,
    slug: `topic-${index}`,
    title: `Topic ${index}`,
    created_at: '2026-08-15T00:00:00.000Z',
    posts_count: 1
  };
}

function topicRange(firstId: number, count: number) {
  return Array.from({ length: count }, (_, index) => topic(firstId + index));
}

function readingFeedFetcher(rows: readonly unknown[]) {
  return vi.fn(async (input: string) => {
    const url = new URL(input);
    if (url.pathname === '/filter.json' || !url.searchParams.has('order')) {
      return linuxDoListResponse([]);
    }
    return linuxDoListResponse(rows);
  });
}

it('keeps the publication time unknown for a restricted topic with no source timestamp', async () => {
  const detail = await getLinuxDoTopic('123', {
    fetcher: async () => jsonTextResponse({ errors: ['当前用户组不可查看该主题'] }, { status: 403 })
  });
  expect(detail.accessRequirement?.type).toBe('permission');
  expect(detail.createdAt).toBe('');
  expect(detail.lastReplyAt).toBeUndefined();
  expect(detail.replyCount).toBeUndefined();
});

const deletedReply = {
  id: 2,
  username: 'wmuj',
  cooked: '<p>（帖子已被作者删除）</p>',
  created_at: '2026-08-31T00:01:00.000Z',
  post_number: 2,
  user_deleted: true,
  deleted_at: null
};

function deletedReplyTopic() {
  return {
    id: 2835903,
    title: '作者删除回复占位',
    slug: 'deleted-reply-placeholder',
    created_at: '2026-08-31T00:00:00.000Z',
    bumped_at: '2026-08-31T00:02:00.000Z',
    posts_count: 3,
    categories: [],
    post_stream: {
      stream: [1, 2, 3],
      posts: [
        {
          id: 1,
          username: 'alice',
          cooked: '<p>主楼</p>',
          created_at: '2026-08-31T00:00:00.000Z',
          post_number: 1
        },
        deletedReply,
        {
          id: 3,
          username: 'bob',
          cooked: '<p>后续回复</p>',
          created_at: '2026-08-31T00:02:00.000Z',
          post_number: 3
        }
      ]
    }
  };
}

function deletedReplyFetcher() {
  return vi.fn(async (input: string) =>
    jsonResponse(
      new URL(input).pathname.endsWith('/posts.json')
        ? { post_stream: { posts: [deletedReply, deletedReplyTopic().post_stream.posts[2]] } }
        : deletedReplyTopic()
    )
  );
}

describe('linux.do reader', () => {
  it.each([
    ['alice', 'bob', false],
    ['Alice', 'alice', true],
    ['', 'bob', true]
  ] as const)('matches the opening author %s before using creator %s details', async (username, creator, matches) => {
    const data = deletedReplyTopic();
    const created_by = { username: creator, name: 'Creator', avatar_template: '/avatar.png', trust_level: 4 };
    const detail = await getLinuxDoTopic('2835903', {
      fetcher: async () =>
        jsonResponse({
          ...data,
          details: { created_by },
          post_stream: { stream: [1], posts: [{ ...data.post_stream.posts[0], username, post_number: '1' }] }
        })
    });
    expect(detail.authorId).toBe(username || creator);
    expect(detail.author).toBe(matches ? 'Creator' : username);
    expect(detail.authorAvatar).toBe(matches ? 'https://linux.do/avatar.png' : undefined);
    expect(detail.authorLevelLabel).toBe(matches ? 'Lv4' : undefined);
  });

  it('counts each duplicate boost once while retaining evidence of incomplete rows', async () => {
    const data = deletedReplyTopic();
    const boost = { id: 51, user: { username: 'bob' }, cooked: '<p>Hi</p>', can_delete: true };
    const malformed = { ...boost, user: { username: '\ud800' } };
    const posts = data.post_stream.posts.map((post, i) => ({
      ...post,
      boosts: i === 2 ? [boost, boost, malformed] : [boost, boost]
    }));
    const detail = await getLinuxDoTopic('2835903', {
      fetcher: async () => jsonResponse({ ...data, post_stream: { ...data.post_stream, posts } })
    });
    for (const row of [detail, ...detail.replies]) expect(row.siteExtension?.boosts).toHaveLength(1);
    expect([detail, ...detail.replies].map((row) => row.siteExtension?.boostCount)).toEqual([1, 1, 2]);
    const opening = await getLinuxDoTopic('2835903', {
      fetcher: async () =>
        jsonResponse({
          ...data,
          post_stream: { stream: [1], posts: [{ ...posts[0], boosts: [malformed, boost] }] }
        })
    });
    expect(opening.siteExtension).toMatchObject({ boostCount: 2, boosts: [{ id: 51 }] });
  });
  it.each([{ post_number: 4 }, { post_number: true }, { post_number: [1] }, { post_number: '1e0' }])(
    'rejects an invalid opening floor %j',
    async ({ post_number }) => {
      const fetcher = async () =>
        jsonResponse({
          id: 1,
          title: 'Topic',
          post_stream: { stream: [7], posts: [{ id: 7, post_number, username: 'reply', cooked: '<p>Reply only</p>' }] }
        });
      await expect(getLinuxDoTopic('1', { fetcher })).rejects.toThrow('主题正文解析失败');
    }
  );
  it.each([
    ['null document', null],
    ['missing rows', {}],
    ['missing identity', { categories: [{}] }],
    ['unusable nested rows', { category_list: { categories: [null, { id: 5, name: '   ' }] } }]
  ] as const)('retries a malformed site catalog in the same scope after %s (FEED-04)', async (kind, data) => {
    const fetcher = vi
      .fn<Fetcher>()
      .mockResolvedValueOnce(jsonResponse(data))
      .mockResolvedValueOnce(jsonResponse({ categories: [{}, { id: 5, name: 'Recovered' }] }));
    const options = { fetcher, linuxDoAccess: { categoryCacheScope: `retry:${kind}` } };
    await expect(getLinuxDoCategories(options)).rejects.toMatchObject(
      data === null ? { message: expect.stringContaining('格式不正确') } : { reason: 'parse_empty' }
    );
    const recovered = await getLinuxDoCategories(options);
    expect(recovered.items).toMatchObject([{ id: '5', name: 'Recovered' }]);
    expect((await getLinuxDoCategories(options)).items).toEqual(recovered.items);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it.each([
    ['empty', []],
    ['only uncategorized', [{ id: 1, name: '未分类', slug: 'uncategorized' }]]
  ] as const)('caches a valid %s site catalog (FEED-04)', async (kind, categories) => {
    const fetcher = vi.fn<Fetcher>(async () => jsonResponse({ categories }));
    const options = { fetcher, linuxDoAccess: { categoryCacheScope: `valid:${kind}` } };
    const result = await getLinuxDoCategories(options);
    expect(result.items).toEqual([]);
    expect(sourceDiagnosticSummary(result)).toMatchObject({ isExpectedEmpty: true, isParseEmpty: false });
    expect((await getLinuxDoCategories(options)).items).toEqual([]);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it.each([
    [{ id: 7, name: 'Sub', slug: 'child', parent_category_id: 4 }, 'in:pinned =category:parent:child'],
    [{ id: 7, name: 'Missing' }, undefined]
  ] as const)('selects pinned lookup $1 for category $name', async (category, expected) => {
    const queries: (string | null)[] = [];
    await getLinuxDoFeed({
      category: '7',
      limit: 1,
      linuxDoAccess: { authenticated: true, userAgent: 'fixture' },
      fetcher: async (input) => {
        const url = new URL(input);
        if (url.pathname.endsWith('/filter.json')) queries.push(url.searchParams.get('q'));
        return jsonResponse({
          categories: [{ id: 4, name: 'Parent', slug: 'parent' }, category],
          topic_list: { topics: [{ ...topic(1), category_id: 7 }] }
        });
      }
    });
    expect(queries).toEqual(expected ? [expected] : []);
  });

  it('reuses embedded reply bodies and reads only missing IDs with their editable raw content', async () => {
    const topic = deletedReplyTopic();
    const editable = topic.post_stream.posts.map((post) => ({
      ...post,
      user_deleted: false,
      can_edit: true,
      raw: `raw-${post.id}`
    }));
    const calls: string[] = [];
    const ids: string[][] = [];
    const fetcher: Fetcher = async (input) => {
      const url = new URL(input);
      calls.push(url.pathname);
      const rows = url.pathname.endsWith('/posts.json')
        ? editable.filter((post) => url.searchParams.getAll('post_ids[]').includes(String(post.id)))
        : editable.slice(0, 2);
      if (url.pathname.endsWith('/posts.json')) ids.push(url.searchParams.getAll('post_ids[]'));
      const posts = rows.map(({ raw, ...rest }) => ({
        ...rest,
        ...(url.searchParams.get('include_raw') === 'true' ? { raw } : {})
      }));
      return jsonResponse({ ...topic, post_stream: { stream: topic.post_stream.stream, posts } });
    };
    const options = { fetcher, linuxDoAccess: { authenticated: true, userAgent: 'fixture' } };
    const value = await getLinuxDoReplies('2835903', {
      ...options,
      order: 'oldest',
      position: { kind: 'start' },
      limit: 2
    });
    expect(value.items.map((item) => item.contentMarkdown)).toEqual(['raw-2', 'raw-3']);
    expect(ids).toEqual([['3']]);
    expect(calls).toEqual(['/t/2835903.json', '/t/2835903/posts.json']);
    calls.length = 0;
    const detail = await getLinuxDoTopic('2835903', options);
    expect(detail.replies.map((item) => item.contentMarkdown)).toEqual(['raw-2']);
    expect(calls).toEqual(['/t/2835903.json']);
  });

  it.each([null, -2, 'floor 2'])('refetches an embedded reply with an invalid floor %j', async (post_number) => {
    const topic = deletedReplyTopic();
    const ids: string[][] = [];
    const fetcher: Fetcher = async (input) => {
      const url = new URL(input);
      if (url.pathname.endsWith('/posts.json')) {
        ids.push(url.searchParams.getAll('post_ids[]'));
        return jsonResponse({ post_stream: { posts: [{ ...deletedReply, post_number: 9 }] } });
      }
      return jsonResponse({
        ...topic,
        post_stream: { stream: [1, 2], posts: [topic.post_stream.posts[0], { ...deletedReply, post_number }] }
      });
    };
    const page = await getLinuxDoReplies('2835903', {
      fetcher,
      order: 'oldest',
      position: { kind: 'start' },
      limit: 1
    });
    expect(ids).toEqual([['2']]);
    expect(page.items.map((reply) => reply.floor)).toEqual([9]);
  });

  it('finishes repeated unusable activity pages and keeps other valid rows', async () => {
    const fetcher = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname.endsWith('/filter.json')) return linuxDoListResponse([]);
      const page = Number(url.searchParams.get('page') || 0);
      if (page > 2) throw new Error('stuck on invalid pages');
      return linuxDoListResponse(page ? [{ id: 27 }] : [topic(1)], '/latest?page=again');
    });
    const page = await getLinuxDoFeed({
      fetcher,
      limit: 3,
      linuxDoAccess: { authenticated: true, userAgent: 'fixture' }
    });
    expect(page.items.map((item) => item.id)).toEqual(['1']);
    expect(page.hasMore).toBe(false);
  });

  it.each([
    ['opening', false],
    ['reply', false],
    ['opening', true]
  ] as const)(
    'prepares a deeply nested %s while retaining code, media, and surrounding text (deleted: %s)',
    async (role, userDeleted) => {
      const cooked =
        '<p>before</p><pre><code>' +
        '<span>'.repeat(2048) +
        '&lt;safe&gt;\ncode' +
        '</span>'.repeat(2048) +
        '</code></pre><img src="/proof.png"><p>after</p>';
      const post = {
        id: role === 'opening' ? 1 : 2,
        username: 'alice',
        cooked,
        created_at: '2026-10-10T00:00:00.000Z',
        post_number: role === 'opening' ? 1 : 2,
        user_deleted: userDeleted,
        deleted_at: null
      };
      const posts = role === 'opening' ? [post] : [{ ...post, id: 1, post_number: 1, cooked: '<p>opening</p>' }, post];
      const fetcher = vi.fn(async () =>
        jsonResponse({
          id: 1,
          title: 'Synthetic depth',
          slug: 'synthetic',
          created_at: post.created_at,
          posts_count: posts.length,
          categories: [],
          post_stream: { stream: posts.map((entry) => entry.id), posts }
        })
      );

      const detail = await getLinuxDoTopic('1', { fetcher });
      const prepared = role === 'opening' ? detail : detail.replies[0];
      if (!prepared) throw new Error('Expected the deeply nested post to remain readable');
      const plan = requirePreparedForumContent(prepared.preparedContent, prepared.contentHtml, {
        role,
        source: 'linuxdo',
        topicId: '1'
      });

      expect(plan.rows.filter((row) => row.type === 'codeBlock').map((row) => row.text)).toEqual(['<safe>\ncode']);
      expect(plan.previewImages.map((image) => image.source)).toEqual(['https://linux.do/proof.png']);
      expect(prepared.contentHtml).toMatch(/before[\s\S]*&lt;safe&gt;[\s\S]*code[\s\S]*after/);
      expect(fetcher).toHaveBeenCalledTimes(1);
    }
  );

  it('supports encoded math and policy classes while retaining literal formula text', () => {
    const html = sanitizeLinuxDoContentHtml(
      '<DIV CLASS="poli&#99;y">声明<span class="policy-footer">隐藏</span></DIV>' +
        '<SPAN CLASS="m&#97;th">  x &amp; &lt;a&gt;  </SPAN>',
      []
    );
    expect(html).toContain('声明');
    expect(html).not.toContain('隐藏');
    expect(html).toContain('<forum-math-inline>x &amp; &lt;a&gt;</forum-math-inline>');
  });

  it('keeps the declaration while removing site-injected policy controls and user statistics', () => {
    const html = sanitizeLinuxDoContentHtml(
      '<p>原始公告</p><div class="policy"><div class="policy-body"><p>请确认已知晓</p></div><div class="policy-footer"><button>已阅读</button><span>私密用户列表</span></div><span class="policy-preview">PREVIEW</span></div><p>后续说明</p>',
      undefined
    );
    expectIncludes(html, '请确认已知晓', '原始公告', '后续说明');
    expect(html).not.toMatch(/已阅读|私密用户列表|PREVIEW/);
  });
  it('keeps policy state on the opening, replies and an exact notification post read', async () => {
    const data = deletedReplyTopic();
    const policyFields = {
      cooked: '<div class="policy" data-accept="已阅读" data-revoke="取消确认">我已知晓此更新内容</div>',
      policy_accepted: false,
      policy_revoked: false,
      policy_can_accept: true,
      policy_can_revoke: false
    };
    data.post_stream.posts = data.post_stream.posts.map((post) => ({ ...post, ...policyFields }));
    const fetcher = vi.fn(async () => jsonResponse(data));
    const detail = await getLinuxDoTopic('2835903', { fetcher });
    expect(detail.policy).toMatchObject({ postId: '1', canAccept: true, accepted: false });
    expect(detail.replies[0]?.policy).toMatchObject({ postId: '2', canAccept: true, accepted: false });
    await expect(getLinuxDoReply('2835903', 2, { fetcher })).resolves.toMatchObject({
      policy: { postId: '2', accepted: false }
    });
  });

  it('reports an invalid floor without opening an unrelated target window', async () => {
    const badReply = { ...deletedReply, post_number: 'floor 2' };
    const fetcher = vi.fn(async () => jsonResponse({ post_stream: { posts: [badReply] } }));
    await expect(
      getLinuxDoReplies('2835903', {
        fetcher,
        order: 'oldest',
        position: { kind: 'target', target: { commentId: 2 } }
      })
    ).rejects.toThrow('目标楼层不正确');
    expect(fetcher).toHaveBeenCalledTimes(1);

    const topic = deletedReplyTopic();
    const detail = await getLinuxDoTopic('2835903', {
      fetcher: async () =>
        jsonResponse({
          ...topic,
          post_stream: { stream: [1, 2], posts: [topic.post_stream.posts[0], badReply] }
        })
    });
    expect(sourceDiagnosticSummary(detail)).toMatchObject({ missingFloorCount: 1 });
  });

  it('locates a quoted post by its floor when the stream has a deleted gap', async () => {
    const posts = Array.from({ length: 30 }, (_, index) => ({
      ...deletedReply,
      id: 1001 + index,
      post_number: index + 1,
      cooked: `<p>floor ${index + 1}</p>`,
      user_deleted: false
    })).filter((post) => post.post_number !== 5);
    const fetcher = vi.fn(async (input: string, _init?: RequestInit) => {
      const url = new URL(input);
      const selected =
        url.pathname === '/t/42/25.json'
          ? posts.filter((post) => post.post_number >= 24 && post.post_number <= 26)
          : url.pathname.endsWith('/posts.json')
            ? posts.filter((post) => url.searchParams.getAll('post_ids[]').includes(String(post.id)))
            : posts.slice(0, 20);
      return jsonResponse({ id: 42, post_stream: { stream: posts.map((post) => post.id), posts: selected } });
    });
    await expect(getLinuxDoReply('42', 25, { fetcher })).resolves.toMatchObject({ commentId: 1025, floor: 25 });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(new URL(fetcher.mock.calls[0][0]).pathname).toBe('/t/42/25.json');
    expect(new Headers(fetcher.mock.calls[0][1]?.headers).has('Discourse-Track-View')).toBe(false);
  });

  it.each([
    [0, 0],
    [null, 0],
    [2, 2],
    ['2', 2],
    [undefined, undefined],
    [true, undefined],
    [[2], undefined],
    ['2e0', undefined],
    [-2, undefined],
    ['floor 2', undefined]
  ])(
    'keeps private reading evidence distinct from unknown progress for %j',
    async (last_read_post_number, expected) => {
      const page = await getLinuxDoConversationPage('2835903', {
        linuxDoAccess: { authenticated: true },
        fetcher: async () =>
          jsonResponse({ ...deletedReplyTopic(), archetype: 'private_message', last_read_post_number })
      });
      expect(page.lastReadPostNumber).toBe(expected);
    }
  );

  it('registers only an explicit topic entry and retains server reading evidence', async () => {
    const data = {
      ...deletedReplyTopic(),
      highest_post_number: 3,
      last_read_post_number: 2,
      unread_posts: 0
    };
    const fetcher = vi.fn(async (_input: string, _init?: RequestInit) => jsonResponse(data));
    const detail = await getLinuxDoTopic('2835903', { fetcher, trackVisit: true, trackView: true });
    const [url, init] = fetcher.mock.calls[0];
    expect(new URL(url).searchParams.get('track_visit')).toBe('true');
    expect(new Headers(init?.headers).get('Discourse-Track-View')).toBe('1');
    expect(new Headers(init?.headers).get('Discourse-Track-View-Topic-Id')).toBe('2835903');
    expect(detail).toMatchObject({ reading: { lastReadPostNumber: 2, highestPostNumber: 3, unreadPosts: 0 } });
    fetcher.mockClear();
    await getLinuxDoReplies('2835903', {
      fetcher,
      order: 'oldest',
      position: { kind: 'target', target: { floor: 3 } }
    });
    expect(new Headers(fetcher.mock.calls[0][1]?.headers).has('Discourse-Track-View')).toBe(false);
    fetcher.mockImplementation(async () => jsonResponse({ ...data, archetype: 'private_message' }));
    const privateTopic = await getLinuxDoTopic('2835903', { fetcher });
    expect(privateTopic.isPrivateMessage).toBe(true);
    expect(privateTopic.reading).toBeUndefined();
  });

  it('keeps an author-deleted reply in initial, stream, target, and direct reads', async () => {
    const fetcher = deletedReplyFetcher();

    const topic = await getLinuxDoTopic('2835903', { fetcher, replyLimit: 2 });
    const stream = await getLinuxDoReplies('2835903', {
      fetcher,
      limit: 2,
      order: 'oldest',
      position: { kind: 'start' }
    });
    const target = await getLinuxDoReplies('2835903', {
      fetcher,
      limit: 2,
      order: 'oldest',
      position: { kind: 'target', target: { floor: 2 } }
    });
    const direct = await getLinuxDoReply('2835903', 2, { fetcher });

    for (const reply of [topic.replies[0], stream.items[0], target.items[0], direct]) {
      expect(reply).toMatchObject({
        author: 'wmuj',
        commentId: 2,
        floor: 2,
        contentHtml: expect.stringContaining('帖子已被作者删除')
      });
    }
    expect(topic.replyCompleteness).toBe('complete');
    expect(stream).toMatchObject({ completeness: 'complete', currentOffset: 0, totalCount: 2 });
  });

  it('returns an empty partial window when every author-deleted reply normalizes away', async () => {
    const emptyDeletedReply = { ...deletedReply, cooked: '' };
    const fetcher = vi.fn(async (input: string) =>
      jsonResponse(
        new URL(input).pathname.endsWith('/posts.json')
          ? { post_stream: { posts: [emptyDeletedReply] } }
          : {
              id: 2835903,
              post_stream: { stream: [1, 2], posts: [] },
              posts_count: 2
            }
      )
    );

    await expect(
      getLinuxDoReplies('2835903', {
        fetcher,
        limit: 10,
        order: 'oldest',
        position: { kind: 'start' }
      })
    ).resolves.toMatchObject({ completeness: 'partial', items: [], totalCount: 1 });
  });

  it('keeps an author-deleted opening and its reply renderable', async () => {
    const fetcher = vi.fn(async () =>
      jsonResponse({
        id: 2780439,
        title: '发个红包，爱你们各位佬',
        slug: 'prepared-topic',
        created_at: '2026-08-15T00:00:00.000Z',
        bumped_at: '2026-08-15T00:01:00.000Z',
        posts_count: 2,
        categories: [],
        post_stream: {
          stream: [1, 2],
          posts: [
            {
              id: 1,
              username: 'alice',
              cooked: '<p>（话题已被作者删除）</p>',
              created_at: '2026-08-15T00:00:00.000Z',
              post_number: 1,
              user_deleted: true,
              deleted_at: null
            },
            {
              id: 2,
              username: 'bob',
              cooked: '<p>回复</p>',
              created_at: '2026-08-15T00:01:00.000Z',
              post_number: 2
            }
          ]
        }
      })
    );

    const topic = await getLinuxDoTopic('2780439', { fetcher });
    const reply = topic.replies[0];

    expect(topic).toMatchObject({
      id: '2780439',
      title: '发个红包，爱你们各位佬',
      contentHtml: expect.stringContaining('话题已被作者删除')
    });
    expect(
      requirePreparedForumContent(topic.preparedContent, topic.contentHtml, {
        role: 'opening',
        source: 'linuxdo',
        topicId: topic.id
      }).rows
    ).not.toHaveLength(0);
    expect(
      requirePreparedForumContent(reply.preparedContent, reply.contentHtml, {
        role: 'reply',
        source: 'linuxdo'
      }).rows
    ).not.toHaveLength(0);
  });
  function deletedOpening(cooked: string) {
    const time = '2026-08-15T00:00:00.000Z';
    const post = {
      id: 1,
      username: 'alice',
      cooked,
      created_at: time,
      post_number: 1,
      user_deleted: true,
      deleted_at: null
    };
    return vi.fn(async () =>
      jsonResponse({
        id: 2780439,
        title: '发个红包，爱你们各位佬',
        slug: 'deleted-topic',
        created_at: time,
        posts_count: 1,
        post_stream: { stream: [1], posts: [post] }
      })
    );
  }

  it('rejects an author-deleted opening without renderable content', async () => {
    const fetcher = deletedOpening('');
    await expect(getLinuxDoTopic('2780439', { fetcher })).rejects.toThrow('linux.do 主题正文解析失败');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('prepares a media-only author-deleted opening', async () => {
    const fetcher = deletedOpening('<img src="https://cdn.example/deleted.webp">');

    const topic = await getLinuxDoTopic('2780439', { fetcher });
    const plan = requirePreparedForumContent(topic.preparedContent, topic.contentHtml, {
      role: 'opening',
      source: 'linuxdo',
      topicId: topic.id
    });

    expect(plan.previewImages).toEqual([expect.objectContaining({ source: 'https://cdn.example/deleted.webp' })]);
    expect(plan.rows.some((row) => row.networkMediaCount > 0)).toBe(true);
  });

  it('includes the latest list pins in their original scope without shifting the created-order pages', async () => {
    const pin = (id: number, category_id: number, global: boolean, unpinned = false) => ({
      ...topic(id),
      category_id,
      pinned: !unpinned,
      unpinned,
      pinned_globally: global
    });
    const regular = topicRange(1, 30);
    const fetcher = vi.fn(async (url: string) => {
      const params = new URL(url).searchParams;
      const category = params.get('category');
      return jsonResponse({
        categories: [
          { id: 2, name: '公告' },
          { id: 4, name: '技术' }
        ],
        topic_list: {
          topics: params.has('order')
            ? params.has('page')
              ? [topic(31), topic(32)]
              : regular
            : category
              ? [pin(72, 4, false), pin(74, 2, false)]
              : [pin(71, 2, true), pin(73, 2, true, true), pin(72, 4, false)],
          more_topics_url: params.has('page') ? null : '/latest?page=1'
        }
      });
    });
    const site = await getLinuxDoFeed({ fetcher });
    const category = await getLinuxDoFeed({ fetcher, category: '4' });
    const next = await getLinuxDoFeed({ fetcher, page: 2 });

    expect(site.items.map(({ id }) => id)).toEqual(['71', ...regular.map(({ id }) => String(id))]);
    expect(site.items[0]?.pinned).toBe(true);
    expect(category.items.map(({ id }) => id)).toEqual(['72', ...regular.map(({ id }) => String(id))]);
    expect(category.items[0]?.pinned).toBe(true);
    expect(next.items.map(({ id }) => id)).toEqual(['31', '32']);
    expect(
      fetcher.mock.calls
        .map(([url]) => new URL(url).searchParams)
        .filter((params) => !params.has('order'))
        .map((params) => params.get('category'))
    ).toEqual([null, '4']);
  });

  it('reads guest announcements even when the main latest request took longer than the pin timeout', async () => {
    let now = 100;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const fetcher = vi.fn(async (input: string) => {
        if (new URL(input).searchParams.has('order')) {
          now += 2_000;
          return linuxDoListResponse([topic(1)]);
        }
        return linuxDoListResponse([{ ...topic(71), pinned: true, pinned_globally: true }]);
      });
      const latest = await getLinuxDoFeed({ fetcher });
      expect(latest.items.map(({ id }) => id)).toEqual(['71', '1']);
    } finally {
      clock.mockRestore();
    }
  });

  it.each([1_499, 1_507, 4_240, 4_242])(
    'bounds extra pin wait after the main list, index ready at %i ms (FEED-04)',
    async (delay) => {
      vi.useFakeTimers();
      const started = Date.now();
      const fetched = vi.fn();
      const fetcher: Fetcher = async (input, init) => {
        const index = new URL(input).pathname === '/filter.json';
        fetched(index ? 'index' : 'main', Date.now() - started);
        await new Promise((resolve) => setTimeout(resolve, index ? delay : 2_741));
        if (init?.signal?.aborted) throw new RequestCanceledError();
        return linuxDoListResponse(index ? [{ ...topic(71), pinned: true, pinned_globally: true }] : [topic(1)]);
      };
      try {
        const request = getLinuxDoFeed({ fetcher, linuxDoAccess: { authenticated: true } }).then((page) => ({
          elapsed: Date.now() - started,
          ids: page.items.map((item) => item.id),
          pinIndex: page.pinIndex
        }));
        await vi.advanceTimersByTimeAsync(4_242);
        expect(fetched.mock.calls).toEqual([
          ['main', 0],
          ['index', 0]
        ]);
        expect(await request).toEqual(
          delay > 4_241
            ? { elapsed: 4_241, ids: ['1'], pinIndex: 'incomplete' }
            : { elapsed: Math.max(2_741, delay), ids: ['71', '1'], pinIndex: undefined }
        );
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it('keeps verified pins after an incomplete second batch and removes them on a complete empty index (FEED-04)', async () => {
    const pin = (id: number) => ({ ...topic(id), pinned_globally: true, pinned: true });
    const linuxDoAccess = { authenticated: true, sessionEpoch: 3, identityKey: 'same' };
    const first = await getLinuxDoFeed({
      linuxDoAccess,
      fetcher: async (input) =>
        new URL(input).pathname === '/filter.json'
          ? linuxDoListResponse([pin(71), { ...pin(72), required_trust_level: 3 }, pin(73)])
          : linuxDoListResponse([topic(1)])
    });
    const previousPins = first.items.filter((t) => t.pinned);
    expect(previousPins.map((t) => t.id)).toEqual(['71', '72', '73']);
    let partial = true;
    const fetcher: Fetcher = async (input) => {
      const url = new URL(input);
      if (url.pathname !== '/filter.json') return linuxDoListResponse([topic(1), { ...topic(73), pinned: false }]);
      if (!partial) return linuxDoListResponse([]);
      if (!url.searchParams.has('page')) return linuxDoListResponse([pin(74)], '/filter?q=in%3Apinned&page=1');
      return new Promise<Response>(() => undefined);
    };
    vi.useFakeTimers();
    try {
      const pending = getLinuxDoFeed({ fetcher, linuxDoAccess, previousPins });
      await vi.advanceTimersByTimeAsync(1_500);
      const second = await pending;
      expect(second.pinIndex).toBe('incomplete');
      expect(second.items.map((t) => t.id)).toEqual(['74', '71', '1', '73']);
      expect(second.items.at(-1)?.pinned).toBeUndefined();
      partial = false;
      const complete = await getLinuxDoFeed({
        fetcher,
        linuxDoAccess,
        previousPins: second.items.filter((t) => t.pinned)
      });
      expect(complete.pinIndex).toBeUndefined();
      expect(complete.items.map((t) => t.id)).toEqual(['1', '73']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a category list readable when its pin lookup cannot establish a path (FEED-04)', async () => {
    const fetcher = vi.fn<Fetcher>(async (input) =>
      new URL(input).pathname === '/site.json' ? new Response('', { status: 503 }) : linuxDoListResponse([topic(1)])
    );
    const page = await getLinuxDoFeed({ category: '4', fetcher, linuxDoAccess: { authenticated: true } });
    expect(page.pinIndex).toBe('incomplete');
    expect(page.items.map(({ id }) => id)).toEqual(['1']);
    expect(fetcher.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(['/latest.json', '/site.json']);
  });

  it.each(['unpin', 'denied'] as const)(
    'does not restore a stale pin after a later ordinary row or loss of access (%s, FEED-04)',
    async (change) => {
      const linuxDoAccess = { authenticated: true, sessionEpoch: 3, identityKey: 'same' };
      const first = await getLinuxDoFeed({
        linuxDoAccess,
        fetcher: async (input) =>
          new URL(input).pathname === '/filter.json'
            ? linuxDoListResponse([{ ...topic(71), pinned_globally: true, pinned: true }])
            : linuxDoListResponse([topic(1)])
      });
      const current = await getLinuxDoFeed({
        linuxDoAccess,
        previousPins: first.items.filter((row) => row.pinned),
        fetcher: async (input) => {
          const url = new URL(input);
          if (url.pathname === '/filter.json') return new Response('', { status: change === 'denied' ? 403 : 503 });
          if (url.searchParams.has('page')) return linuxDoListResponse([{ ...topic(71), pinned: false }]);
          return linuxDoListResponse([topic(1)], change === 'unpin' ? '/latest?page=1' : null);
        }
      });
      expect(current.pinIndex).toBe('incomplete');
      expect(current.items.map((row) => row.id)).toEqual(change === 'unpin' ? ['1', '71'] : ['1']);
      expect(current.items.some((row) => row.pinned)).toBe(false);
    }
  );

  it('starts the signed-in pin index before latest settles and normalizes it with the latest catalog', async () => {
    const latest = Promise.withResolvers<Response>();
    const paths: string[] = [];
    const fetcher: Fetcher = async (input) => {
      const path = new URL(String(input)).pathname;
      paths.push(path);
      if (path === '/latest.json') return latest.promise;
      if (path !== '/filter.json') throw new Error(`Unexpected request: ${path}`);
      return linuxDoListResponse([
        { ...topic(71), category_id: 2, pinned_globally: true, pinned: false, unpinned: true }
      ]);
    };
    const feed = getLinuxDoFeed({ fetcher, linuxDoAccess: { authenticated: true } });
    try {
      await vi.waitFor(() => expect(paths).toEqual(['/latest.json', '/filter.json']));
    } finally {
      latest.resolve(jsonResponse({ categories: [{ id: 2, name: '公告' }], topic_list: { topics: [topic(1)] } }));
      await feed;
    }
    expect((await feed).items.map(({ id, pinned, category }) => [id, pinned, category])).toEqual([
      ['71', true, '公告'],
      ['1', undefined, '未分类']
    ]);
  });

  it('shares a failed catalog lookup between latest rows and pins without retrying within the window (FEED-04)', async () => {
    const fetcher = vi.fn<Fetcher>(async (url) => {
      const path = new URL(url).pathname;
      if (path === '/site.json') return new Response('', { status: 503 });
      if (path === '/filter.json')
        return linuxDoListResponse([{ ...topic(71), category_id: 8, pinned_globally: true, pinned: true }]);
      return linuxDoListResponse([{ ...topic(1), category_id: 9 }]);
    });
    const page = await getLinuxDoFeed({
      fetcher,
      linuxDoAccess: { authenticated: true, categoryCacheScope: 'failed-labels' }
    });
    expect(page.items.map(({ id }) => id)).toEqual(['71', '1']);
    expect(fetcher.mock.calls.filter(([url]) => url.endsWith('/site.json'))).toHaveLength(1);
  });

  it('does not change a pin label when a catalog is opened between two feed reads (FEED-04)', async () => {
    const linuxDoAccess = { authenticated: true, categoryCacheScope: 'global-pin' };
    const fetcher = vi.fn<Fetcher>(async (url) => {
      const path = new URL(url).pathname;
      if (path === '/site.json') return jsonResponse({ categories: [{ id: 8, name: '社区公告' }] });
      if (path === '/filter.json')
        return linuxDoListResponse([{ ...topic(71), category_id: 8, pinned_globally: true, pinned: true }]);
      return linuxDoListResponse([topic(1)]);
    });
    const label = async () =>
      (await getLinuxDoFeed({ fetcher, linuxDoAccess })).items.find((item) => item.id === '71')?.category;
    const cold = await label();
    await getLinuxDoCategories({ fetcher, linuxDoAccess });
    expect(await label()).toBe('社区公告');
    expect(cold).toBe('社区公告');
    expect(fetcher.mock.calls.filter(([url]) => url.endsWith('/site.json'))).toHaveLength(1);
  });

  it('uses the category supplied by the pin index even when an older catalog is ready (FEED-04)', async () => {
    const linuxDoAccess = { authenticated: true, categoryCacheScope: 'pin-labels' };
    await getLinuxDoCategories({
      linuxDoAccess,
      fetcher: async () => jsonResponse({ categories: [{ id: 8, name: '旧名称' }] })
    });
    const fetcher = vi.fn<Fetcher>(async (input) => {
      if (new URL(input).pathname === '/filter.json') {
        return jsonResponse({
          categories: [{ id: 8, name: '社区公告' }],
          topic_list: { topics: [{ ...topic(71), category_id: 8, pinned_globally: true, pinned: true }] }
        });
      }
      return linuxDoListResponse([topic(1)]);
    });
    const feed = await getLinuxDoFeed({ fetcher, linuxDoAccess });
    expect(feed.items.find((row) => row.id === '71')?.category).toBe('社区公告');
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('cancels a speculative pin index when the signed-in latest request fails', async () => {
    const latest = Promise.withResolvers<Response>();
    const pinStarted = Promise.withResolvers<AbortSignal>();
    const fetcher: Fetcher = async (input, init) => {
      if (new URL(String(input)).pathname === '/latest.json') return latest.promise;
      const signal = init!.signal!;
      pinStarted.resolve(signal);
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    };
    const feed = getLinuxDoFeed({ fetcher, linuxDoAccess: { authenticated: true } });
    const failed = expect(feed).rejects.toThrow('HTTP 502');
    const pinSignal = await pinStarted.promise;
    latest.resolve(new Response(null, { status: 502 }));
    await failed;
    expect(pinSignal.aborted).toBe(true);
  });

  it('gets a missing category pin path without changing inline names (FEED-04)', async () => {
    const fetcher = vi.fn<Fetcher>(async (input) => {
      const url = new URL(input);
      if (url.pathname === '/site.json')
        return jsonResponse({
          categories: [
            { id: 4, name: '父版', slug: 'parent' },
            { id: 5, name: '旧名', slug: 'child', parent_category_id: 4 }
          ]
        });
      if (url.pathname === '/filter.json') {
        expect(url.searchParams.get('q')).toBe('in:pinned =category:parent:child');
        return linuxDoListResponse([{ ...topic(72), category_id: 5, pinned: true }]);
      }
      return jsonResponse({
        categories: [{ id: 5, name: '子版' }],
        topic_list: { topics: [{ ...topic(1), category_id: 5 }] }
      });
    });
    const options = { fetcher, linuxDoAccess: { authenticated: true, categoryCacheScope: 'child-pins' } };
    for (let read = 0; read < 2; read++) {
      const page = await getLinuxDoFeed({ ...options, category: '5' });
      expect(page.items.map(({ id, category }) => [id, category])).toEqual([
        ['72', '子版'],
        ['1', '子版']
      ]);
    }
    expect(fetcher.mock.calls.filter(([url]) => url.endsWith('/site.json'))).toHaveLength(1);
  });

  it('keeps parent-category pins when only a child appears in a cold latest page (FEED-04)', async () => {
    const child = { id: 5, slug: 'child', name: '子版', parent_category_id: 4 };
    const fetcher = vi.fn<Fetcher>(async (input) => {
      const url = new URL(input);
      if (url.pathname === '/site.json')
        return jsonResponse({ categories: [{ id: 4, slug: 'parent', name: '父版' }, child] });
      if (url.pathname === '/filter.json') {
        expect(url.searchParams.get('q')).toBe('in:pinned =category:parent');
        return linuxDoListResponse([{ ...topic(72), category_id: 4, pinned: true }]);
      }
      return jsonResponse({ categories: [child], topic_list: { topics: [{ ...topic(1), category_id: 5 }] } });
    });
    const options = { fetcher, linuxDoAccess: { authenticated: true, categoryCacheScope: 'parent-pins' } };
    const read = async () => (await getLinuxDoFeed({ ...options, category: '4' })).items.map(({ id }) => id);
    const cold = await read();
    await getLinuxDoCategories(options);
    expect(await read()).toEqual(['72', '1']);
    expect(cold).toEqual(['72', '1']);
    expect(fetcher.mock.calls.filter(([url]) => url.endsWith('/site.json'))).toHaveLength(1);
  });

  it('shows active announcements omitted from a signed-in latest page after reading them', async () => {
    const globalPin = { ...topic(71), category_id: 2, pinned_globally: true, pinned: false, unpinned: true };
    const localPin = { ...topic(72), category_id: 4, pinned_globally: false, pinned: false, unpinned: true };
    const fetcher = vi.fn(async (input: string, init?: RequestInit) => {
      const url = new URL(input);
      if (url.pathname === '/filter.json') {
        expect(new Headers(init?.headers).get('Discourse-Logged-In')).toBe('true');
        expect(url.searchParams.get('q')).toContain('in:pinned');
        const next = url.searchParams.has('page');
        return linuxDoListResponse(
          next ? [localPin, globalPin] : [localPin],
          next ? null : '/filter?q=in%3Apinned&page=1'
        );
      }
      return jsonResponse({
        categories: [
          { id: 2, name: '公告' },
          { id: 4, name: '技术', slug: 'dev' }
        ],
        topic_list: { topics: [topic(1), topic(2)] }
      });
    });
    const options = { fetcher, linuxDoAccess: { authenticated: true } };
    const site = await getLinuxDoFeed(options);
    expect(site.items.map(({ id, pinned }) => [id, Boolean(pinned)])).toEqual([
      ['71', true],
      ['1', false],
      ['2', false]
    ]);
    const category = await getLinuxDoFeed({ ...options, category: '4' });
    expect(category.items.map(({ id }) => id)).toEqual(['72', '1', '2']);
    expect(category.items[0]?.pinned).toBe(true);
    expect(fetcher.mock.calls.some(([url]) => new URL(url).searchParams.get('q') === 'in:pinned =category:dev')).toBe(
      true
    );
  });

  it.each([
    ['latest', '/latest', null, true],
    ['hot', '/c/dev/7/l/hot.json', null, true],
    ['new-all', '/new', null, true],
    ['new-topics', '/new.json', 'topics', true],
    ['new-replies', '/new', null, true],
    ['new-replies', '/new', 'topics', false],
    ['new-topics', '/hot', null, false]
  ] as const)('checks %s continuation %s with subset %s', async (linuxDoFilter, path, subset, valid) => {
    const next = path + '?page=1' + (subset ? '&subset=' + subset : '');
    const fetcher = async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/latest.json' && !url.searchParams.has('order')) return linuxDoListResponse([]);
      return url.searchParams.has('page') ? linuxDoListResponse([topic(2)]) : linuxDoListResponse([topic(1)], next);
    };
    const result = await getLinuxDoFeed({ fetcher, linuxDoFilter, limit: 2 });
    expect(result.items.map(({ id }) => id)).toEqual(valid ? ['1', '2'] : ['1']);
  });

  it('trusts the server cursor instead of probing one extra list page', async () => {
    const fetcher = vi.fn(async (_url: string) =>
      linuxDoListResponse(topicRange(1, 30), '/latest?order=created&page=1')
    );

    const result = await getLinuxDoFeed({ fetcher, limit: 30 });

    expect(result.items).toHaveLength(30);
    expect(result).toMatchObject({ hasMore: true, nextPage: 2 });
    expect(fetcher.mock.calls.map(([url]) => new URL(url).searchParams.has('page'))).toEqual([false, false]);
  });

  it('continues a nonempty malformed feed page and retains overflow from the final upstream window', async () => {
    const fetcher = vi.fn(async (url: string) => {
      const page = Number(new URL(url).searchParams.get('page') || '0');
      return linuxDoListResponse(
        page === 0 ? [{}] : page === 1 ? [topic(1)] : [topic(2), topic(3)],
        page < 2 ? '/latest?page=next' : null
      );
    });
    const result = await getLinuxDoFeed({ fetcher, limit: 2 });
    expect(result.items.map(({ id }) => id)).toEqual(['1', '2']);
    expect(result).toMatchObject({ hasMore: true, nextPage: 2 });
    expect(fetcher.mock.calls.map(([url]) => new URL(url).searchParams.get('page'))).toEqual([null, '1', '2']);
  });

  it('stops an empty raw feed window even when the server advertises more topics', async () => {
    const fetcher = vi.fn(async () => linuxDoListResponse([], '/latest?page=next'));
    await expect(getLinuxDoFeed({ fetcher, limit: 2 })).resolves.toMatchObject({
      items: [],
      hasMore: false,
      nextPage: null
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('bounds repeated single-topic feed pages and returns only the unique topic without paging forever', async () => {
    const requestedPages: (string | null)[] = [];
    const fetcher = orderedFeedFetcher(requestedPages, () =>
      linuxDoListResponse([topic(1)], '/latest?order=created&page=1')
    );

    const result = await getLinuxDoFeed({ fetcher, limit: 30 });

    expect(requestedPages).toEqual([null, '1']);
    expect(result.items.map((item) => item.id)).toEqual(['1']);
    expect(result).toMatchObject({ hasMore: false, nextPage: null, nextCursor: null });
  });

  for (const { name, pages, first, next, firstPages, nextPages } of [
    {
      name: 'continues past consecutive full-page replays when the upstream page number keeps advancing',
      pages: [
        [1, 2, 3],
        [1, 2, 3],
        [1, 2, 3],
        [4, 5, 6]
      ],
      first: ['1', '2', '3'],
      next: ['4', '5', '6'],
      firstPages: [null],
      nextPages: ['1', '2', '3']
    },
    {
      name: 'continues past consecutive distinct already-seen overlap pages to deliver later unseen topics',
      pages: [
        [1, 2, 3],
        [4, 5, 6],
        [1, 2, 3],
        [4, 5, 6],
        [7, 8, 9]
      ],
      first: ['1', '2', '3', '4', '5', '6'],
      next: ['7', '8', '9'],
      firstPages: [null, '1'],
      nextPages: ['2', '3', '4']
    },
    {
      name: 'continues past reordered already-seen overlap subsets without falsely terminating before unseen topics',
      pages: [
        [1, 2, 3, 4],
        [1, 2],
        [3, 4],
        [2, 1],
        [5, 6]
      ],
      first: ['1', '2', '3', '4'],
      next: ['5', '6'],
      firstPages: [null],
      nextPages: ['1', '2', '3', '4']
    }
  ]) {
    it(name, async () => {
      const requestedPages: (string | null)[] = [];
      const fetcher = pagedFeedFetcher(
        requestedPages,
        pages.map((ids) => ids.map(topic))
      );
      const limit = first.length;
      const initial = await getLinuxDoFeed({ fetcher, limit });
      expect(requestedPages).toEqual(firstPages);
      expect(initial.items.map((item) => item.id)).toEqual(first);
      expect(initial).toMatchObject({ hasMore: true, nextPage: 2 });
      expect(initial.nextCursor).toBeTruthy();

      requestedPages.length = 0;
      const second = await getLinuxDoFeed({ fetcher, limit, page: initial.nextPage!, cursor: initial.nextCursor });
      expect(requestedPages).toEqual(nextPages);
      expect(second.items.map((item) => item.id)).toEqual(next);
      expect(second).toMatchObject({ hasMore: false, nextPage: null, nextCursor: null });
    });
  }

  it('bounds consecutive invalid feed pages and preserves already fetched valid topics', async () => {
    const requestedPages: (string | null)[] = [];
    const fetcher = orderedFeedFetcher(requestedPages, (page) => {
      if (page > 2) throw new Error('exceeded invalid page bound');
      return linuxDoListResponse(page === 0 ? [topic(1)] : page === 1 ? [{ id: 91 }] : [{}], '/latest?page=next');
    });

    const result = await getLinuxDoFeed({ fetcher, limit: 3 });

    expect(requestedPages).toEqual([null, '1', '2']);
    expect(result.items.map((item) => item.id)).toEqual(['1']);
    expect(result).toMatchObject({ hasMore: false, nextPage: null, nextCursor: null });
  });

  it('stops cleanly when the final non-empty page points to its own position', async () => {
    const requestedPages: (string | null)[] = [];
    const fetcher = orderedFeedFetcher(requestedPages, (page) => {
      return linuxDoListResponse(page === 0 ? [topic(1), topic(2)] : [topic(3)], '/latest?order=created&page=1');
    });

    const result = await getLinuxDoFeed({ fetcher, limit: 5 });

    expect(requestedPages).toEqual([null, '1']);
    expect(result.items.map((item) => item.id)).toEqual(['1', '2', '3']);
    expect(result).toMatchObject({ hasMore: false, nextPage: null, nextCursor: null });
  });

  it.each([
    { page: 2, cursor: undefined },
    { page: 4, cursor: '2' }
  ])(
    'prefers the legacy cursor $cursor over page $page and transitions to the structured cursor',
    async ({ page, cursor }) => {
      const requestedPages: (string | null)[] = [];
      const fetcher = vi.fn(async (input: string) => {
        const url = new URL(input);
        const pageParam = url.searchParams.get('page');
        requestedPages.push(pageParam);
        const page = Number(pageParam || 0);
        return linuxDoListResponse(
          page === 1 ? topicRange(31, 30) : page === 2 ? [topic(61), topic(62)] : [],
          page === 1 ? '/latest?order=created&page=2' : null
        );
      });

      const first = await getLinuxDoFeed({ fetcher, page, cursor, limit: 30 });
      expect(requestedPages).toEqual(['1']);
      expectFeedPageIds(first.items, 31);
      expect(first).toMatchObject({ hasMore: true, nextPage: page + 1 });
      expect(first.nextCursor).toBeTruthy();
      expect(first.nextCursor).not.toBe('2');

      requestedPages.length = 0;
      const second = await getLinuxDoFeed({ fetcher, page: first.nextPage!, cursor: first.nextCursor!, limit: 30 });
      expect(requestedPages).toEqual(['2']);
      expect(second.items.map((item) => item.id)).toEqual(['61', '62']);
      expect(second).toMatchObject({ hasMore: false, nextPage: null, nextCursor: null });
    }
  );

  it('resumes by page and limit inside a larger server page if the cursor is malformed', async () => {
    const fetcher = async () => linuxDoListResponse(topicRange(1, 5), null);
    const result = await getLinuxDoFeed({ fetcher, page: 2, limit: 2, cursor: '%malformed' });
    expect(result.items.map(({ id }) => id)).toEqual(['3', '4']);
  });

  async function expectOnlyFirstUnseen(fetcher: ReturnType<typeof readingFeedFetcher>, count: number) {
    const authenticated = await getLinuxDoFeed({
      fetcher,
      limit: 10,
      linuxDoAccess: { authenticated: true, userAgent: 'fixture' }
    });
    expect(authenticated.items.map((item) => [item.id, isExplicitlyUnseenLinuxDoTopic(item)])).toEqual(
      Array.from({ length: count }, (_, i) => [String(i + 1), i === 0])
    );
    return authenticated;
  }

  it('marks explicitly unseen feed topics only for authenticated reads without last_read_post_number or private messages', async () => {
    const rows = [
      { ...topic(1), unseen: true, highest_post_number: 3 },
      { ...topic(2), unseen: false, highest_post_number: 3 },
      { ...topic(3), unseen: 'true', highest_post_number: 3 },
      { ...topic(4), unseen: true, last_read_post_number: 2, highest_post_number: 3 },
      { ...topic(5), unseen: true, archetype: 'private_message', highest_post_number: 3 }
    ];
    const fetcher = readingFeedFetcher(rows);

    const authenticated = await expectOnlyFirstUnseen(fetcher, 5);
    expect(authenticated.items.map((item) => item.isPrivateMessage)).toEqual([false, false, false, false, true]);

    const anonymous = await getLinuxDoFeed({ fetcher, limit: 10 });
    expect(anonymous.items.map((item) => item.id)).toContain('1');
    expect(anonymous.items.every((item) => !isExplicitlyUnseenLinuxDoTopic(item))).toBe(true);
  });

  it('reaches regular topics on page 3 after two upstream pages filled with 60 pre-registered pinned announcements', async () => {
    const pinRow = (id: number) => ({
      ...topic(id),
      category_id: 2,
      pinned: true,
      pinned_globally: true
    });
    const pinnedFirst30 = Array.from({ length: 30 }, (_, index) => pinRow(index + 1));
    const pinnedSecond30 = Array.from({ length: 30 }, (_, index) => pinRow(index + 31));
    const page0Regular = topicRange(101, 30);
    const page3Regular = topicRange(131, 5);
    const requestedPages: (string | null)[] = [];
    const pages = [pinnedFirst30, pinnedSecond30, page0Regular, page3Regular];
    const fetcher = vi.fn(async (input: string) => {
      const url = new URL(input);
      const param = url.searchParams.get('page');
      const page = Number(param || 0);
      const pinned = url.pathname === '/filter.json';
      if (!pinned) requestedPages.push(param);
      const topics = pinned ? (page === 0 ? pinnedFirst30 : pinnedSecond30) : (pages[page] ?? []);
      const nextPin = page === 0 ? '/filter?q=in%3Apinned&page=1' : null;
      const nextPage = page < 3 ? `/latest?order=created&page=${page + 1}` : null;
      return jsonResponse({
        categories: [{ id: 2, name: '公告', slug: 'announcements' }],
        topic_list: { topics, more_topics_url: pinned ? nextPin : nextPage }
      });
    });

    const access = { authenticated: true, userAgent: 'fixture' };
    const first = await getLinuxDoFeed({ fetcher, limit: 30, linuxDoAccess: access });
    expect(requestedPages).toEqual([null, '1', '2']);
    expect(first.items).toHaveLength(90);
    expect(first).toMatchObject({ hasMore: true, nextPage: 2 });
    expect(first.nextCursor).toBeTruthy();

    requestedPages.length = 0;
    const second = await getLinuxDoFeed({
      fetcher,
      limit: 30,
      page: first.nextPage!,
      cursor: first.nextCursor,
      linuxDoAccess: access
    });
    expect(requestedPages).toEqual(['3']);
    expect(second.items.map((item) => item.id)).toEqual(['131', '132', '133', '134', '135']);
    expect(second).toMatchObject({ hasMore: false, nextPage: null, nextCursor: null });
  });

  function updatedTopics() {
    return [
      { ...topic(1), pinned: true, pinned_globally: true },
      { ...topic(2), required_trust_level: 3 }
    ];
  }
  function expectMetadataUpdates({ topicUpdates: updates }: Awaited<ReturnType<typeof getLinuxDoFeed>>) {
    expect(updates?.map((item) => item.id)).toEqual(['1', '2']);
    expect(updates?.find((item) => item.id === '1')?.pinned).toBe(true);
    expect(updates?.find((item) => item.id === '2')?.accessRequirement).toEqual({
      type: 'level',
      label: '需等级',
      detail: 'Lv3'
    });
  }

  it('propagates newly pinned state and newly added trust-level requirements when a seen topic reappears on a later page', async () => {
    const requestedPages: (string | null)[] = [];
    const fetcher = orderedFeedFetcher(requestedPages, (upstreamPage) => {
      if (upstreamPage === 0) {
        return linuxDoListResponse([topic(1), topic(2)], '/latest?order=created&page=1');
      }
      if (upstreamPage === 1) {
        return linuxDoListResponse([...updatedTopics(), topic(3), topic(4)], '/latest?order=created&page=2');
      }
      return linuxDoListResponse(updatedTopics(), '/latest?order=created&page=1');
    });

    const first = await getLinuxDoFeed({ fetcher, limit: 2 });
    expect(first.items.map((item) => item.id)).toEqual(['1', '2']);
    expect(first.hasMore).toBe(true);

    requestedPages.length = 0;
    const second = await getLinuxDoFeed({ fetcher, limit: 2, page: first.nextPage!, cursor: first.nextCursor });
    expect(requestedPages).toEqual(['1']);
    expect(second.items.map((item) => item.id)).toEqual(['3', '4']);
    expectMetadataUpdates(second);

    requestedPages.length = 0;
    const third = await getLinuxDoFeed({ fetcher, limit: 2, page: second.nextPage!, cursor: second.nextCursor });
    expect(requestedPages).toEqual(['2']);
    expect(third.items).toEqual([]);
    expect(third).toMatchObject({ hasMore: false, nextPage: null, nextCursor: null });
  });

  for (const { name, prefix, initial, shifted } of [
    {
      name: 'delivers previously unseen topics that shift ahead of the cursor anchor without duplicating consumed items',
      prefix: topicRange(1, 20),
      initial: topicRange(21, 30),
      shifted: [...topicRange(21, 10), topic(32), topic(31), ...topicRange(33, 18)]
    },
    {
      name: 'delivers an unseen topic shifted to the top of a single re-read page ahead of already consumed items',
      prefix: [],
      initial: topicRange(1, 50),
      shifted: [topic(32), ...topicRange(1, 30), topic(31), ...topicRange(33, 18)]
    }
  ]) {
    it(name, async () => {
      let reads = 0;
      const fetcher = orderedFeedFetcher([], (page) => {
        if (page === 0 && prefix.length) return linuxDoListResponse(prefix, '/latest?order=created&page=1');
        reads++;
        return linuxDoListResponse(reads === 1 ? initial : shifted, null);
      });
      const first = await getLinuxDoFeed({ fetcher, limit: 30 });
      expectFeedPageIds(first.items, 1);
      expect(first).toMatchObject({ hasMore: true, nextPage: 2 });
      expect(first.nextCursor).toBeTruthy();

      const second = await getLinuxDoFeed({ fetcher, limit: 30, page: first.nextPage!, cursor: first.nextCursor });
      expect(second.items.map((item) => item.id)).toEqual([
        '32',
        '31',
        ...Array.from({ length: 18 }, (_, index) => String(index + 33))
      ]);
      expect(second).toMatchObject({ hasMore: false, nextPage: null, nextCursor: null });
    });
  }

  it('merges pinned state, access requirements, and valid-over-missing reading while sending conflicting duplicate reading to confirmation', async () => {
    const rows = [
      { ...topic(10), unseen: true, highest_post_number: 5 },
      { ...topic(11), unseen: true, highest_post_number: 4 },
      {
        ...topic(12),
        pinned: true,
        pinned_globally: true,
        required_trust_level: 3,
        last_read_post_number: 9,
        highest_post_number: 10
      },
      { ...topic(13), unseen: true, highest_post_number: 6 },
      { ...topic(14), highest_post_number: 5 },
      {
        ...topic(10),
        pinned: true,
        pinned_globally: true,
        required_trust_level: 3,
        last_read_post_number: 7,
        highest_post_number: 12
      },
      { ...topic(11), unseen: false, highest_post_number: 4 },
      { ...topic(12), unseen: true, highest_post_number: 14 },
      { ...topic(13), unseen: true, highest_post_number: 6 },
      { ...topic(14), last_read_post_number: 7, highest_post_number: 11 }
    ];
    const fetcher = readingFeedFetcher(rows);

    const result = await getLinuxDoFeed({
      fetcher,
      limit: 10,
      linuxDoAccess: { authenticated: true, userAgent: 'fixture' }
    });

    expect(result.items.map((item) => item.id)).toEqual(['10', '11', '12', '13', '14']);
    const [t10, t11, t12, t13, t14] = result.items;
    expect(t10).toMatchObject({
      id: '10',
      pinned: true,
      accessRequirement: { type: 'level', label: '需等级', detail: 'Lv3' },
      reading: { topicId: '10', highestPostNumber: 12, readPostNumbers: [] }
    });
    expect(t10?.reading?.lastReadPostNumber).toBeUndefined();
    expect(isExplicitlyUnseenLinuxDoTopic(t10)).toBe(false);
    expect(linuxDoTopicRequiresReadingConfirmation(t10)).toBe(true);
    expect(isExplicitlyUnseenLinuxDoTopic(t11)).toBe(false);
    expect(linuxDoTopicRequiresReadingConfirmation(t11)).toBe(true);
    expect(t12).toMatchObject({
      id: '12',
      pinned: true,
      accessRequirement: { type: 'level', label: '需等级', detail: 'Lv3' },
      reading: { topicId: '12', highestPostNumber: 14, readPostNumbers: [] }
    });
    expect(t12?.reading?.lastReadPostNumber).toBeUndefined();
    expect(isExplicitlyUnseenLinuxDoTopic(t12)).toBe(false);
    expect(linuxDoTopicRequiresReadingConfirmation(t12)).toBe(true);
    expect(isExplicitlyUnseenLinuxDoTopic(t13)).toBe(true);
    expect(linuxDoTopicRequiresReadingConfirmation(t13)).toBe(false);
    expect(t14?.reading).toEqual({
      topicId: '14',
      lastReadPostNumber: 7,
      highestPostNumber: 11,
      readPostNumbers: []
    });
    expect(linuxDoTopicRequiresReadingConfirmation(t14)).toBe(false);
  });

  it('delivers 90 unique topics across 1-30 -> 31-60 -> 1-30 -> 16-30 -> 61-90 without losing page 4', async () => {
    const requestedPages: (string | null)[] = [];
    const fetcher = pagedFeedFetcher(requestedPages, overlappingFeedPages(topic));

    const first = await getLinuxDoFeed({ fetcher, limit: 30 });
    expect(requestedPages).toEqual([null]);
    expectFeedPageIds(first.items, 1);
    expect(first).toMatchObject({ hasMore: true, nextPage: 2 });

    requestedPages.length = 0;
    const second = await getLinuxDoFeed({ fetcher, limit: 30, page: first.nextPage!, cursor: first.nextCursor });
    expect(requestedPages).toEqual(['1']);
    expectFeedPageIds(second.items, 31);
    expect(second).toMatchObject({ hasMore: true, nextPage: 3 });

    requestedPages.length = 0;
    const third = await getLinuxDoFeed({ fetcher, limit: 30, page: second.nextPage!, cursor: second.nextCursor });
    expect(requestedPages).toEqual(['2', '3', '4']);
    expectFeedPageIds(third.items, 61);
    expect(third).toMatchObject({ hasMore: false, nextPage: null, nextCursor: null });
  });

  it.each(['advancing-url', 'wrapping-url'] as const)(
    'preserves all 240 unique topics on an 8-page loop (%s) and stops automatic serial reads',
    async (mode) => {
      const requestedPages: (string | null)[] = [];
      const fetcher = loopingFeedFetcher(requestedPages, topic, mode);

      const collected: string[] = [];
      let page = 1;
      let cursor: string | null | undefined = undefined;
      let hasMore = true;
      let manualContinuation = false;
      let calls = 0;
      while (hasMore && !manualContinuation && calls < 12) {
        calls += 1;
        const result = await getLinuxDoFeed({ fetcher, limit: 30, page, cursor });
        collected.push(...result.items.map((item) => item.id));
        hasMore = Boolean(result.hasMore);
        manualContinuation = result.manualContinuation === true;
        page = result.nextPage ?? page + 1;
        cursor = result.nextCursor;
      }

      expectUniqueTopicCount(collected, 240);
      if (mode === 'wrapping-url') {
        expect(hasMore).toBe(false);
        expect(cursor).toBeNull();
        expect(requestedPages).toEqual([null, '1', '2', '3', '4', '5', '6', '7']);
      } else {
        expect(hasMore).toBe(true);
        expect(manualContinuation).toBe(true);
        expect(cursor).toBeTruthy();
        expect(requestedPages).toEqual([null, ...Array.from({ length: 13 }, (_, index) => String(index + 1))]);
      }
    }
  );

  it('returns a manually continuable cursor when the overlap scan budget is exhausted on strictly advancing pages', async () => {
    const requestedPages: (string | null)[] = [];
    const page0 = topicRange(1, 30);
    const page7 = topicRange(31, 30);
    const fetcher = orderedFeedFetcher(requestedPages, (upstreamPage) => {
      if (upstreamPage === 0) {
        return linuxDoListResponse(page0, '/latest?order=created&page=1');
      }
      if (upstreamPage >= 1 && upstreamPage <= 6) {
        const start = (upstreamPage - 1) * 5 + 1;
        return linuxDoListResponse(topicRange(start, 5), `/latest?order=created&page=${upstreamPage + 1}`);
      }
      return linuxDoListResponse(upstreamPage === 7 ? page7 : [], null);
    });

    const first = await getLinuxDoFeed({ fetcher, limit: 30 });
    expect(requestedPages).toEqual([null]);
    expect(first.items).toHaveLength(30);

    requestedPages.length = 0;
    const second = await getLinuxDoFeed({ fetcher, limit: 30, page: first.nextPage!, cursor: first.nextCursor });
    expect(requestedPages).toEqual(['1', '2', '3', '4', '5', '6']);
    expect(second.items).toEqual([]);
    expect(second).toMatchObject({ hasMore: true, manualContinuation: true, nextPage: 3 });
    expect(second.nextCursor).toBeTruthy();
    expect(second.nextCursor).not.toBe(first.nextCursor);

    requestedPages.length = 0;
    const third = await getLinuxDoFeed({ fetcher, limit: 30, page: second.nextPage!, cursor: second.nextCursor });
    expect(requestedPages).toEqual(['7']);
    expectFeedPageIds(third.items, 31);
    expect(third).toMatchObject({ hasMore: false, nextPage: null, nextCursor: null });
  });

  it('rejects cross-site, malformed, wrong-path, and non-advancing more_topics_url continuations', async () => {
    for (const badUrl of [
      'https://evil.example/latest?order=created&page=1',
      '//evil.example/latest?order=created&page=1',
      'javascript:alert(1)',
      '/t/123?page=1',
      '/latest?order=created&page=0',
      '/latest?order=created'
    ]) {
      const fetcher = vi.fn(async (input: string) => {
        const url = new URL(input);
        if (!url.searchParams.has('order')) return linuxDoListResponse([]);
        return linuxDoListResponse([topic(1), topic(2)], badUrl);
      });

      const result = await getLinuxDoFeed({ fetcher, limit: 2 });
      expect(result.items.map((item) => item.id)).toEqual(['1', '2']);
      expect(result).toMatchObject({ hasMore: false, nextPage: null, nextCursor: null });
    }
  });

  it('restarts bound cursors from page 0 on account switch, session change, or filter mismatch while keeping legacy JSON cursors continuable', async () => {
    const requestedUrls: string[] = [];
    const fetcher = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/filter.json' || (url.pathname === '/latest.json' && !url.searchParams.has('order'))) {
        return linuxDoListResponse([]);
      }
      requestedUrls.push(`${url.pathname}${url.search}`);
      if (url.pathname === '/site.json') return jsonResponse({ categories: [] });
      const upstreamPage = Number(url.searchParams.get('page') || 0);
      return linuxDoListResponse(
        [topic(upstreamPage * 10 + 1), topic(upstreamPage * 10 + 2)],
        upstreamPage < 2 ? `${url.pathname.replace('.json', '')}?page=${upstreamPage + 1}` : null
      );
    });

    const aliceAccess = {
      authenticated: true,
      identityKey: 'linuxdo:alice',
      sessionEpoch: 1,
      categoryCacheScope: 'authenticated:1',
      readingScope: 'authenticated:1:linuxdo:alice:alice',
      userAgent: 'fixture'
    };
    const first = await getLinuxDoFeed({ fetcher, limit: 2, linuxDoAccess: aliceAccess });
    expect(first.hasMore).toBe(true);
    expect(first.nextCursor).toBeTruthy();

    const next = { fetcher, limit: 2, page: 2, cursor: first.nextCursor, linuxDoAccess: aliceAccess };
    const created = '/latest.json?order=created&ascending=false';
    for (const [change, expectedUrls] of [
      [
        {
          linuxDoAccess: { ...aliceAccess, identityKey: 'linuxdo:bob', readingScope: 'authenticated:1:linuxdo:bob:bob' }
        },
        [created]
      ],
      [{ linuxDoAccess: { ...aliceAccess, sessionEpoch: 2, categoryCacheScope: 'authenticated:2' } }, [created]],
      [{ linuxDoFilter: 'hot' }, ['/hot.json']],
      [{ category: '4' }, [created + '&category=4', '/site.json']]
    ] as const) {
      requestedUrls.length = 0;
      const page = await getLinuxDoFeed({ ...next, ...change });
      expect(requestedUrls, JSON.stringify(change)).toEqual(expectedUrls);
      expect(
        page.items.map((item) => item.id),
        JSON.stringify(change)
      ).toEqual(['1', '2']);
    }

    requestedUrls.length = 0;
    const legacyJsonCursor = encodeURIComponent(
      JSON.stringify({ page: 2, offset: 1, firstId: '12', seenIds: ['1', '2', '11'] })
    );
    const fromLegacyJson = await getLinuxDoFeed({ ...next, cursor: legacyJsonCursor });
    expect(requestedUrls).toEqual([
      '/latest.json?order=created&ascending=false&page=1',
      '/latest.json?order=created&ascending=false&page=2'
    ]);
    expect(fromLegacyJson.items.map((item) => item.id)).toEqual(['12', '21']);
  });

  it('aborts cleanly during multi-page overlap scanning without issuing further requests', async () => {
    const controller = new AbortController();
    const requestedPages: (string | null)[] = [];
    const fetcher = vi.fn(async (input: string, init?: RequestInit) => {
      const url = new URL(input);
      if (!url.searchParams.has('order')) return linuxDoListResponse([]);
      const pageParam = url.searchParams.get('page');
      requestedPages.push(pageParam);
      const upstreamPage = Number(pageParam || 0);
      if (upstreamPage === 0) {
        return linuxDoListResponse([topic(1), topic(2)], '/latest?order=created&page=1');
      }
      if (upstreamPage === 1) {
        controller.abort();
        return linuxDoListResponse([topic(1)], '/latest?order=created&page=2');
      }
      if (init?.signal?.aborted) throw new DOMException('aborted', 'AbortError');
      throw new Error('should not fetch page 2 after abort');
    });

    const first = await getLinuxDoFeed({ fetcher, limit: 2 });
    requestedPages.length = 0;
    await expect(
      getLinuxDoFeed({ fetcher, limit: 2, page: first.nextPage!, cursor: first.nextCursor, signal: controller.signal })
    ).rejects.toThrow('请求已取消');
    expect(requestedPages).toEqual(['1']);
  });

  it('keeps the later pin index reading when a pinned topic also appears on the first latest page', async () => {
    const pinned = { ...topic(1), pinned: true, pinned_globally: true, highest_post_number: 12, unseen: false };
    const fetcher = vi.fn(async (input: string) => {
      const pinIndex = new URL(input).pathname === '/filter.json';
      return linuxDoListResponse([{ ...pinned, last_read_post_number: pinIndex ? 2 : 7 }]);
    });
    const result = await getLinuxDoFeed({
      fetcher,
      limit: 2,
      linuxDoAccess: { authenticated: true, readingScope: 'fixture-reading', userAgent: 'fixture' }
    });

    expect(result.items.map((item) => item.id)).toEqual(['1']);
    expect(result.items[0]?.reading?.lastReadPostNumber).toBe(2);
    expect(hasTrustedLinuxDoFeedReading(result.items[0], 'fixture-reading')).toBe(true);
  });

  it('invalidates an earlier reading when the later feed window supplies the same floor with conflicting evidence', async () => {
    const fetcher = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/filter.json') return linuxDoListResponse([]);
      const first = !url.searchParams.has('page');
      return linuxDoListResponse(
        [{ ...topic(1), unseen: !first, last_read_post_number: 7, highest_post_number: 12 }],
        first ? '/latest?order=created&page=1' : null
      );
    });
    const result = await getLinuxDoFeed({
      fetcher,
      limit: 2,
      linuxDoAccess: { authenticated: true, readingScope: 'fixture-reading', userAgent: 'fixture' }
    });
    expect(result.items.map((item) => item.id)).toEqual(['1']);
    expect(hasTrustedLinuxDoFeedReading(result.items[0], 'fixture-reading')).toBe(false);
  });

  it('keeps the created-order feed usable when the optional pin read fails', async () => {
    const fetcher = vi.fn(async (url: string) =>
      new URL(url).searchParams.has('order') ? linuxDoListResponse([topic(1)]) : new Response(null, { status: 503 })
    );

    await expect(getLinuxDoFeed({ fetcher })).resolves.toMatchObject({
      items: [expect.objectContaining({ id: '1' })],
      pinIndex: 'incomplete',
      errors: {},
      hasMore: false
    });
  });

  it('shares one category request across catalog and feed in the same read scope', async () => {
    const fetcher = vi.fn(async (input: string) =>
      input.includes('/site.json')
        ? jsonResponse({ category_list: { categories: [{ id: 5, name: 'Performance', slug: 'performance' }] } })
        : linuxDoListResponse([{ ...topic(1), category_id: 5 }])
    );

    const [categories, feed] = await Promise.all([
      getLinuxDoCategories({ linuxDoAccess: { categoryCacheScope: 'public:omit' }, fetcher }),
      getLinuxDoFeed({ linuxDoAccess: { categoryCacheScope: 'public:omit' }, fetcher, limit: 1 })
    ]);
    const cachedCategories = await getLinuxDoCategories({
      linuxDoAccess: { categoryCacheScope: 'public:omit' },
      fetcher
    });

    expect(categories.items).toEqual([expect.objectContaining({ id: '5', name: 'Performance' })]);
    expect(cachedCategories.items).toEqual(categories.items);
    expect(feed.items).toEqual([expect.objectContaining({ category: 'Performance' })]);
    expect(fetcher.mock.calls.filter(([input]) => String(input).includes('/site.json'))).toHaveLength(1);
  });
});

describe('linux.do catalog ownership', () => {
  const catalog = (name: string) => ({ categories: [{ id: 5, name, slug: 'catalog' }] });

  it('replaces category metadata when the read scope changes', async () => {
    const fetcher = vi
      .fn<Fetcher>()
      .mockResolvedValueOnce(jsonResponse({ category_list: catalog('Account A') }))
      .mockResolvedValueOnce(jsonResponse({ category_list: catalog('Account B') }));
    for (const name of ['Account A', 'Account B']) {
      const linuxDoAccess = { categoryCacheScope: 'catalog-replacement:' + name };
      const result = await getLinuxDoCategories({ fetcher, linuxDoAccess });
      expect(result.items[0]?.name).toBe(name);
    }
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])(
    'publishes a catalog only for a current reader (survivor=%s, ACCOUNT-01)',
    async (survivor) => {
      let current = true;
      const started = Promise.withResolvers<void>();
      const pending = Promise.withResolvers<Response>();
      const fetcher = vi
        .fn<Fetcher>()
        .mockImplementationOnce(() => {
          started.resolve();
          return pending.promise;
        })
        .mockResolvedValue(jsonResponse(catalog('fresh')));
      const linuxDoAccess = { categoryCacheScope: 'catalog-ownership:' + survivor };
      const previous = getLinuxDoCategories({ fetcher, linuxDoAccess: { ...linuxDoAccess, isCurrent: () => current } });
      await started.promise;
      const live = survivor ? getLinuxDoCategories({ fetcher, linuxDoAccess }) : undefined;
      current = false;
      pending.resolve(jsonResponse(catalog('shared')));
      await expect(previous).rejects.toBeInstanceOf(RequestCanceledError);
      if (live) expect((await live).items[0]?.name).toBe('shared');
      expect((await getLinuxDoCategories({ fetcher, linuxDoAccess })).items[0]?.name).toBe(
        survivor ? 'shared' : 'fresh'
      );
      expect(fetcher).toHaveBeenCalledTimes(survivor ? 1 : 2);
    }
  );

  it.each(['direct', 'fallback'] as const)(
    'bounds shared category enrichment to five seconds across %s transport while another reader remains active',
    async (transport) => {
      vi.useFakeTimers();
      const siteResponse = Promise.withResolvers<Response>();
      const browserResponse = Promise.withResolvers<Response>();
      const transportAborts = vi.fn();
      const waitForResponse = (response: Promise<Response>, signal?: AbortSignal | null) =>
        new Promise<Response>((resolve, reject) => {
          response.then(resolve, reject);
          signal?.addEventListener(
            'abort',
            () => {
              transportAborts();
              reject(new DOMException('aborted', 'AbortError'));
            },
            { once: true }
          );
        });
      const native = vi.fn<Fetcher>((input, init) =>
        new URL(input).pathname === '/site.json'
          ? waitForResponse(siteResponse.promise, init?.signal)
          : Promise.resolve(linuxDoListResponse([{ ...topic(1), category_id: 5 }]))
      );
      const browser = vi.fn<Fetcher>((_input, init) => waitForResponse(browserResponse.promise, init?.signal));
      const fetcher = createLinuxDoWebViewFallbackFetcher({ defaultFetcher: native, webViewFetcher: browser });
      const first = new AbortController();
      const options = { fetcher, linuxDoAccess: { categoryCacheScope: `shared-budget:${transport}` } };
      const categories = getLinuxDoCategories({ ...options, signal: first.signal });
      const canceledCategory = expect(categories).rejects.toThrow('请求已取消');
      const survivingCategories = getLinuxDoCategories(options);
      const timedOutCategory = expect(survivingCategories).rejects.toBeInstanceOf(RequestTimeoutError);
      let feedResult: Awaited<ReturnType<typeof getLinuxDoFeed>> | undefined;
      const feed = getLinuxDoFeed({ ...options, limit: 1 }).then((result) => {
        feedResult = result;
        return result;
      });
      try {
        await vi.advanceTimersByTimeAsync(0);
        expect(native.mock.calls.filter(([input]) => new URL(input).pathname === '/site.json')).toHaveLength(1);
        first.abort();
        await canceledCategory;
        expect(transportAborts).not.toHaveBeenCalled();
        expect(feedResult).toBeUndefined();

        await vi.advanceTimersByTimeAsync(1_499);
        expect(feedResult).toBeUndefined();
        await vi.advanceTimersByTimeAsync(1);
        expect(feedResult).toMatchObject({ items: [{ id: '1' }], pinIndex: 'incomplete' });
        await vi.advanceTimersByTimeAsync(2_500);
        if (transport === 'fallback') {
          siteResponse.resolve(
            new Response('<html>Checking your browser</html>', {
              status: 403,
              headers: { 'cf-mitigated': 'challenge', 'content-type': 'text/html' }
            })
          );
          await vi.advanceTimersByTimeAsync(0);
          expect(browser).toHaveBeenCalledTimes(1);
        }
        await vi.advanceTimersByTimeAsync(999);
        expect(transportAborts).not.toHaveBeenCalled();
        expect(feedResult).toMatchObject({ items: [{ id: '1' }], pinIndex: 'incomplete' });

        await vi.advanceTimersByTimeAsync(1);
        expect(transportAborts).toHaveBeenCalledTimes(1);
        await timedOutCategory;
        await expect(feed).resolves.toMatchObject({ items: [{ id: '1', title: 'Topic 1' }], errors: {} });
        expect(browser).toHaveBeenCalledTimes(transport === 'fallback' ? 1 : 0);
      } finally {
        siteResponse.resolve(jsonResponse(catalog('cleanup')));
        browserResponse.resolve(jsonResponse(catalog('cleanup')));
        await Promise.allSettled([categories, survivingCategories, timedOutCategory, feed]);
        vi.useRealTimers();
      }
    }
  );

  it.each(['resolve', 'reject'] as const)(
    'keeps the newer A request when the old A request %s after a scope round trip',
    async (outcome) => {
      const pending = Array.from({ length: 3 }, () => Promise.withResolvers<Response>());
      let request = 0;
      const fetcher = vi.fn<Fetcher>(() => pending[request++]!.promise);
      const read = (scope: string) => getLinuxDoCategories({ fetcher, linuxDoAccess: { categoryCacheScope: scope } });
      const scopeA = `round-trip:${outcome}:A`;
      const oldA = read(scopeA).catch((error: unknown) => error);
      await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
      const oldB = read(`round-trip:${outcome}:B`);
      await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
      const currentA = read(scopeA);
      await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(3));
      const anotherA = read(` ${scopeA} `);
      try {
        if (outcome === 'resolve') pending[0]!.resolve(jsonResponse(catalog('old A')));
        else pending[0]!.reject(new Error('old A failed'));
        await oldA;
        pending[1]!.resolve(jsonResponse(catalog('old B')));
        await oldB;
        const lastA = read(scopeA);
        pending[2]!.resolve(jsonResponse(catalog('current A')));
        const results = await Promise.all([currentA, anotherA, lastA]);
        expect(results.map((result) => result.items[0]?.name)).toEqual(['current A', 'current A', 'current A']);
        expect((await read(scopeA)).items[0]?.name).toBe('current A');
        expect(fetcher).toHaveBeenCalledTimes(3);
      } finally {
        for (const request of pending) request.resolve(jsonResponse(catalog('cleanup')));
        await Promise.allSettled([oldA, oldB, currentA, anotherA]);
      }
    }
  );

  it('lets one category waiter cancel without aborting the shared request or the remaining waiter', async () => {
    const pending = Promise.withResolvers<Response>();
    const fetcher = vi.fn<Fetcher>(async () => pending.promise);
    const first = new AbortController();
    const options = { fetcher, linuxDoAccess: { categoryCacheScope: 'waiter-cancel' } };
    const canceled = getLinuxDoCategories({ ...options, signal: first.signal });
    const rejected = expect(canceled).rejects.toThrow('请求已取消');
    const survivor = getLinuxDoCategories({ ...options, signal: new AbortController().signal });
    try {
      await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
      first.abort();
      await rejected;
      expect(fetcher.mock.calls[0]![1]?.signal?.aborted).toBe(false);
      pending.resolve(jsonResponse(catalog('survived')));
      expect((await survivor).items[0]?.name).toBe('survived');
      expect((await getLinuxDoCategories(options)).items[0]?.name).toBe('survived');
      expect(fetcher).toHaveBeenCalledTimes(1);
    } finally {
      pending.resolve(jsonResponse(catalog('cleanup')));
      await Promise.allSettled([canceled, survivor]);
    }
  });

  it('releases a failed shared category request so a later call can retry and cache its success', async () => {
    const pending = Promise.withResolvers<Response>();
    const failure = new Error('catalog unavailable');
    const fetcher = vi
      .fn<Fetcher>()
      .mockImplementationOnce(() => pending.promise)
      .mockResolvedValue(jsonResponse(catalog('retry')));
    const options = { fetcher, linuxDoAccess: { categoryCacheScope: 'failed-shared' } };
    const first = getLinuxDoCategories(options);
    const second = getLinuxDoCategories(options);
    const rejected = Promise.all([expect(first).rejects.toBe(failure), expect(second).rejects.toBe(failure)]);
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
    pending.reject(failure);
    await rejected;
    await expect(getLinuxDoCategories(options)).resolves.toMatchObject({ items: [{ name: 'retry' }] });
    await expect(getLinuxDoCategories(options)).resolves.toMatchObject({ items: [{ name: 'retry' }] });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each(['pending', 'ready'])(
    'keeps the %s scoped catalog isolated from temporary reads with no scope',
    async (phase) => {
      const pending = Promise.withResolvers<Response>();
      const fetcher = vi
        .fn<Fetcher>()
        .mockImplementationOnce(() => pending.promise)
        .mockImplementation(async () => jsonResponse(catalog('unexpected replacement')));
      const linuxDoAccess = { categoryCacheScope: 'private-catalog:' + phase };
      const options = { fetcher, linuxDoAccess };
      const complete = () =>
        pending.resolve(
          jsonResponse({
            categories: [
              { id: 5, name: 'private', read_restricted: true, custom_fields: { warden_min_post_length: '12' } }
            ]
          })
        );
      const first = getLinuxDoCategories(options);
      try {
        await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
        if (phase === 'ready') {
          complete();
          await first;
        }
        const probe = async () => jsonResponse(catalog('temporary'));
        expect((await getLinuxDoCategories({ fetcher: probe })).items[0]?.name).toBe('temporary');
        await expect(
          readLinuxDoCategoryMinPostLength('5', { fetcher: probe, linuxDoAccess: { categoryCacheScope: '  ' } })
        ).resolves.toBeUndefined();
        const sameVisit = getLinuxDoCategories(options);
        complete();
        for (const visit of [first, sameVisit]) {
          await expect(visit).resolves.toMatchObject({ items: [{ name: 'private', readRestricted: true }] });
        }
        await expect(readLinuxDoCategoryMinPostLength('5', options)).resolves.toBe(12);
        await expect(
          readLinuxDoCategoryMinPostLength('5', {
            fetcher,
            linuxDoAccess: { ...linuxDoAccess, isCurrent: () => false }
          })
        ).rejects.toBeInstanceOf(RequestCanceledError);
        expect(fetcher).toHaveBeenCalledTimes(1);
        await expect(
          readLinuxDoCategoryMinPostLength('5', {
            fetcher: probe,
            linuxDoAccess: { categoryCacheScope: 'public:omit' }
          })
        ).resolves.toBeUndefined();
        expect((await getLinuxDoCategories({ fetcher: probe, linuxDoAccess })).items[0]?.name).toBe('temporary');
      } finally {
        complete();
        await Promise.allSettled([first]);
      }
    }
  );

  it('only fills missing categories on cold and warm reads of a mixed page (FEED-04)', async () => {
    const fetcher = vi.fn<Fetcher>(async () =>
      jsonResponse({
        categories: [
          { id: 5, name: 'catalog' },
          { id: 6, name: 'catalog' },
          { id: 7, name: 'fallback' }
        ]
      })
    );
    const options = { fetcher, linuxDoAccess: { categoryCacheScope: 'mixed-precedence' } };
    const supplied = new Map([['6', { name: 'supplied' }]]);
    const page = [5, 6, 7].map((category_id) => ({ category_id }));
    for (let visit = 0; visit < 2; visit++) {
      const map = await categoryMapForTopics(catalog('inline'), page, options, supplied);
      expect(page.map(({ category_id }) => map.get(String(category_id))?.name)).toEqual([
        'inline',
        'supplied',
        'fallback'
      ]);
    }
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it('keeps inline category metadata ahead of caller metadata and a ready cached catalog', async () => {
    const fetcher = vi.fn<Fetcher>(async () => jsonResponse(catalog('cached')));
    const options = { fetcher, linuxDoAccess: { categoryCacheScope: 'map-precedence' } };
    await getLinuxDoCategories(options);
    const supplied = new Map([['5', { name: 'supplied' }]]);
    expect((await categoryMapForTopics({}, [{ category_id: 5 }], options, supplied)).get('5')?.name).toBe('supplied');
    expect(
      (await categoryMapForTopics(catalog('inline'), [{ category_id: 5 }], options, supplied)).get('5')?.name
    ).toBe('inline');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('propagates category cancellation even when existing labels can still be returned', async () => {
    const controller = new AbortController();
    const pending = Promise.withResolvers<Response>();
    const fetcher = vi.fn<Fetcher>(() => pending.promise);
    const options = { fetcher, signal: controller.signal, linuxDoAccess: { categoryCacheScope: 'cancel-fallback' } };
    const labels = new Map([['5', { name: 'known' }]]);
    const attempt = categoryMapForTopics({}, [{ category_id: 8 }], options, labels);
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
    controller.abort();
    try {
      await expect(attempt).rejects.toThrow('请求已取消');
      await expect(categoryMapForTopics({}, [{ category_id: 5 }], options, labels)).rejects.toThrow('请求已取消');
    } finally {
      pending.resolve(jsonResponse(catalog('cleanup')));
    }
  });
});

describe('linux.do response body lifecycle', () => {
  it.each([
    { transport: 'direct', contentType: 'application/json', stop: 'timeout' },
    { transport: 'fallback wrapper', contentType: 'application/json', stop: 'parent' },
    { transport: 'fallback wrapper', contentType: 'text/html', stop: 'scan budget' },
    { transport: 'webview', contentType: 'application/json', stop: 'scan budget' }
  ])('cancels a $contentType body after headers on $transport ($stop)', async ({ transport, contentType, stop }) => {
    vi.useFakeTimers();
    const parent = new AbortController();
    const release = Promise.withResolvers<void>();
    const abort = vi.fn();
    let signalUsed: AbortSignal | undefined;
    const hanging: Fetcher = async (_url, init) => {
      const signal = init?.signal;
      if (!signal) throw new Error('Missing fixture request signal');
      signalUsed = signal;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          const canceled = () => {
            abort();
            controller.error(new DOMException('Aborted', 'AbortError'));
          };
          signal.addEventListener('abort', canceled, { once: true });
          void release.promise.then(() => {
            signal.removeEventListener('abort', canceled);
            if (!signal.aborted) controller.close();
          });
        }
      });
      return new Response(body, { headers: { 'content-type': contentType } });
    };
    const fetcher =
      transport === 'direct'
        ? hanging
        : createLinuxDoWebViewFallbackFetcher({
            defaultFetcher:
              transport === 'webview'
                ? async () => new Response('Challenge', { status: 403, headers: { 'cf-mitigated': 'challenge' } })
                : hanging,
            webViewFetcher: transport === 'webview' ? hanging : vi.fn<Fetcher>(),
            allowWebViewFallback: () => transport === 'webview'
          });
    const read = (signal: AbortSignal) =>
      fetchLinuxDoJson('/chat/api/me/channels', undefined, {
        fetcher,
        signal,
        timeoutMs: stop === 'timeout' ? 12_000 : 30_000
      });
    const pending =
      stop === 'scan budget'
        ? withAbortableTimeout(read, { signal: parent.signal, timeoutMs: 12_000 })
        : read(parent.signal);
    const settled = pending.catch((error: unknown) => error);
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(signalUsed?.aborted).toBe(false);
      if (stop === 'parent') parent.abort();
      else await vi.advanceTimersByTimeAsync(12_000);
      expect(signalUsed?.aborted).toBe(true);
      expect(abort).toHaveBeenCalledTimes(1);
      expect(await settled).toBeInstanceOf(stop === 'parent' ? RequestCanceledError : RequestTimeoutError);
    } finally {
      parent.abort();
      release.resolve();
      await settled;
      vi.useRealTimers();
    }
  });

  it('detaches abort listeners after successful body consumption through the fallback wrapper', async () => {
    const parent = new AbortController();
    const signals = [parent.signal];
    const fallback = createLinuxDoWebViewFallbackFetcher({
      defaultFetcher: async () => jsonResponse({ ok: true }),
      webViewFetcher: vi.fn<Fetcher>()
    });
    const fetcher: Fetcher = (url, init) => {
      if (init?.signal) signals.push(init.signal);
      return fallback(url, init);
    };
    await expect(fetchLinuxDoJson('/site.json', undefined, { fetcher, signal: parent.signal })).resolves.toEqual({
      ok: true
    });
    for (const signal of signals) expect(getEventListeners(signal, 'abort')).toHaveLength(0);
  });
});

describe('linux.do successful emoji cache', () => {
  it('does not seed an empty cache from an expired session even when it finishes first (ACCOUNT-01)', async () => {
    vi.resetModules();
    const { getLinuxDoEmojiUrls } = await import('./reader');
    let current = true;
    const fetcher = vi
      .fn<Fetcher>()
      .mockImplementationOnce(async () => {
        current = false;
        return jsonResponse({});
      })
      .mockResolvedValueOnce(jsonResponse({ standard: [{ name: 'heart', url: '/heart.png' }] }));
    const expired = { fetcher, linuxDoAccess: { isCurrent: () => current } };
    await expect(getLinuxDoEmojiUrls(expired)).rejects.toThrow('请求已取消');
    await expect(getLinuxDoEmojiUrls({ fetcher })).resolves.toEqual({ heart: 'https://linux.do/heart.png' });
    await expect(getLinuxDoEmojiUrls(expired)).rejects.toThrow('请求已取消');
    await expect(getLinuxDoEmojiUrls({ fetcher, signal: AbortSignal.abort() })).rejects.toThrow('请求已取消');
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each(['failed', 'canceled'])(
    'keeps a successful empty emoji catalog when a concurrent reader is %s',
    async (outcome) => {
      vi.resetModules();
      const { getLinuxDoEmojiUrls } = await import('./reader');
      const controller = new AbortController();
      const pending = Promise.withResolvers<Response>();
      const failure = new Error('old emoji request failed');
      const fetcher = vi
        .fn<Fetcher>()
        .mockImplementationOnce(() => pending.promise)
        .mockResolvedValue(jsonResponse({}));
      const first = getLinuxDoEmojiUrls({ fetcher, signal: controller.signal });
      const second = getLinuxDoEmojiUrls({ fetcher });
      try {
        await expect(second).resolves.toEqual({});
        if (outcome === 'canceled') {
          controller.abort();
          pending.resolve(jsonResponse({ standard: [{ name: 'heart', url: '/heart.png' }] }));
          await expect(first).rejects.toThrow('请求已取消');
        } else {
          pending.reject(failure);
          await expect(first).rejects.toBe(failure);
        }
        const retry = vi.fn<Fetcher>();
        await expect(getLinuxDoEmojiUrls({ fetcher: retry })).resolves.toEqual({});
        expect(retry).not.toHaveBeenCalled();
      } finally {
        pending.reject(failure);
        await Promise.allSettled([first, second]);
      }
    }
  );

  it('retries a failed emoji request and then serves the successful catalog from cache', async () => {
    vi.resetModules();
    const { getLinuxDoEmojiUrls } = await import('./reader');
    const failure = new Error('emoji unavailable');
    const fetcher = vi
      .fn<Fetcher>()
      .mockRejectedValueOnce(failure)
      .mockResolvedValue(jsonResponse({ standard: [{ name: 'heart', url: '/heart.png' }] }));
    await expect(getLinuxDoEmojiUrls({ fetcher })).rejects.toBe(failure);
    const result = await getLinuxDoEmojiUrls({ fetcher });
    expect(result).toEqual({ heart: 'https://linux.do/heart.png' });
    await expect(getLinuxDoEmojiUrls({ fetcher })).resolves.toEqual(result);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each(['', 'null'])('retries an emoji response with a missing catalog document (%j)', async (body) => {
    vi.resetModules();
    const { getLinuxDoEmojiUrls } = await import('./reader');
    const fetcher = vi
      .fn<Fetcher>()
      .mockResolvedValueOnce(new Response(body, { status: 200 }))
      .mockResolvedValue(jsonResponse({ standard: [{ name: 'heart', url: '/heart.png' }] }));
    await expect(getLinuxDoEmojiUrls({ fetcher })).rejects.toThrow('格式不正确');
    await expect(getLinuxDoEmojiUrls({ fetcher })).resolves.toEqual({ heart: 'https://linux.do/heart.png' });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});

describe('linux.do topic bookmarks (#5)', () => {
  const baseTopic = (overrides: Record<string, unknown> = {}) => ({
    id: 900,
    title: 'Bookmark test',
    slug: 'bookmark-test',
    created_at: '2026-08-15T00:00:00.000Z',
    posts_count: 2,
    views: 10,
    archetype: 'regular',
    post_stream: {
      stream: [1001, 1002],
      posts: [
        {
          id: 1001,
          post_number: 1,
          username: 'alice',
          cooked: '<p>opening</p>',
          created_at: '2026-08-15T00:00:00.000Z'
        },
        { id: 1002, post_number: 2, username: 'bob', cooked: '<p>reply</p>', created_at: '2026-08-15T00:01:00.000Z' }
      ]
    },
    ...overrides
  });

  function readBookmarks(bookmarks?: readonly unknown[]) {
    return getLinuxDoTopic('900', {
      fetcher: async () => jsonResponse(baseTopic({ bookmarked: true, ...(bookmarks && { bookmarks }) }))
    });
  }

  it.each([
    [true, undefined],
    ['1e2', undefined],
    [21, 21]
  ])('checks a legacy bookmark id %j before allowing deletion', async (bookmark_id, expected) => {
    const detail = await getLinuxDoTopic('900', {
      fetcher: async () => jsonResponse(baseTopic({ bookmarked: true, bookmark_id }))
    });
    expect(detail.bookmarked).toBe(true);
    expect(detail.bookmarkId).toBe(expected);
  });

  const post = { id: 501, bookmarkable_id: 1002, bookmarkable_type: 'Post', post_number: 2 };
  const topic = { id: 777, bookmarkable_id: 900, bookmarkable_type: 'Topic' };

  it.each([
    { name: 'matching topic', records: [post, { ...topic, post_number: 1 }], bookmarked: true, id: 777 },
    { name: 'post only', records: [post], bookmarked: false },
    { name: 'other topic', records: [{ ...topic, bookmarkable_id: 901 }], bookmarked: false },
    {
      name: 'missing id',
      records: [{ bookmarkable_id: 900, bookmarkable_type: 'Topic', post_number: 1 }],
      bookmarked: true
    },
    { name: 'boolean id', records: [{ ...topic, id: true }], bookmarked: true },
    { name: 'array id', records: [{ ...topic, id: [1] }], bookmarked: true },
    { name: 'exponential id', records: [{ ...topic, id: '1e2' }], bookmarked: true },
    { name: 'malformed topic id', records: [{ ...topic, bookmarkable_id: [900] }], bookmarked: false },
    {
      name: 'first valid id',
      records: [
        { ...topic, id: true },
        { ...topic, id: '27' }
      ],
      bookmarked: true,
      id: 27
    },
    { name: 'invalid id', records: [{ ...topic, id: 0 }], bookmarked: true },
    { name: 'legacy flag', records: undefined, bookmarked: true },
    {
      name: 'mixed records',
      records: [{ bookmarkable_id: 900, bookmarkable_type: 'Topic' }, topic],
      bookmarked: true,
      id: 777
    }
  ])('resolves topic bookmark state for $name', async ({ records, bookmarked, id }) => {
    const detail = await readBookmarks(records);
    expect(detail.bookmarked).toBe(bookmarked);
    expect(detail.bookmarkId).toBe(id);
  });
});

describe('linux.do category warden_min_post_length (P3-LD-2)', () => {
  it('parses warden_min_post_length from /site.json category custom_fields and caches it per scope', async () => {
    const map = categoryMapFromData({
      categories: [
        { id: 4, name: '技术', custom_fields: { warden_min_post_length: '12' } },
        { id: 5, name: '水区', custom_fields: { warden_min_post_length: 0 } }
      ]
    });
    expect(map.get('4')?.minPostLength).toBe(12);
    expect(map.get('5')?.minPostLength).toBeUndefined();

    const scope = 'warden-min-post-length-test';
    await getLinuxDoCategories({
      linuxDoAccess: { categoryCacheScope: scope },
      fetcher: async () =>
        jsonResponse({
          categories: [{ id: 4, name: '技术', custom_fields: { warden_min_post_length: '15' } }]
        })
    });
    const fetcher = vi.fn(async () => jsonResponse({ categories: [] }));
    const options = { linuxDoAccess: { categoryCacheScope: scope }, fetcher };
    expect(await readLinuxDoCategoryMinPostLength('4', options)).toBe(15);
    expect(await readLinuxDoCategoryMinPostLength('999', options)).toBeUndefined();
    expect(fetcher).not.toHaveBeenCalled();
    expect(
      await readLinuxDoCategoryMinPostLength('4', {
        linuxDoAccess: { categoryCacheScope: 'other-scope' },
        fetcher
      })
    ).toBeUndefined();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
