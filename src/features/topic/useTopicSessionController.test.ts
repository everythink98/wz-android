import { afterEach, describe, expect, it, vi } from 'vitest';
import * as forumText from '@/domain/forum/text';
import { createReplySearchCache, filterRepliesByQuery } from './model/replySearch';
import type { Reply, TopicDetail } from '@/domain/forum/models';
import { prepareReplyContent } from '@/domain/forum/topicContentSplit';
import type { ReplyEditTarget } from './model/types';
import { transitionReplyComposer } from './useTopicSessionController';
import { filterTopicReplies } from './model/topicDerivedData';
import { createTestReply } from '../../../tests/helpers/topicFixtures';

const topic: TopicDetail = {
  source: 'linuxdo',
  id: '1',
  title: 'Topic',
  author: 'alice',
  url: 'https://linux.do/t/topic/1',
  createdAt: '2026-05-26T00:00:00.000Z',
  replyCount: 1,
  contentHtml: '<p>Topic</p>',
  replies: []
};

afterEach(() => vi.restoreAllMocks());

function authorReplies(topicDetail: TopicDetail, topicReplies: Reply[], commentQuery = '') {
  return filterTopicReplies({
    topicDetail,
    topicReplies,
    source: topicDetail.source,
    replyFilter: 'author',
    commentQuery
  });
}

function replySearch() {
  const normalize = vi.spyOn(forumText, 'stripHtml');
  const cache = createReplySearchCache();
  const run = (topicReplies: Reply[], commentQuery: string, replyFilter: 'all' | 'author' = 'all') =>
    filterTopicReplies({
      topicReplies,
      topicDetail: { ...topic, authorId: 'alice' },
      source: 'linuxdo',
      commentQuery,
      replyFilter,
      searchCache: cache
    });
  return { normalize, cache, run };
}

describe('route-local reply search reuse', () => {
  it.each(['nodeseek', 'yaohuo'] as const)('matches the %s original poster by user ID before nickname', (source) => {
    const owner = { author: '新昵称', authorId: '1001', contentHtml: '', createdAt: '' };
    const other = { ...owner, author: '旧昵称', authorId: '2001' };
    const legacy = { author: '旧昵称', contentHtml: '', createdAt: '' };
    expect(authorReplies({ ...topic, source, author: '旧昵称', authorId: '1001' }, [other, owner, legacy])).toEqual([
      owner,
      legacy
    ]);
  });
  const reply = (contentHtml: string, floor = 1): Reply => ({ author: 'alice', contentHtml, createdAt: '', floor });

  it('normalizes each unchanged body once across cold and warm query sequences', () => {
    const replies = Array.from({ length: 1000 }, (_, index) => reply(`<p>Needle VPS &amp; 😀 ${index}</p>`, index));
    Object.freeze(replies);
    const containing = (digit: string) => replies.filter(({ floor }) => String(floor).includes(digit));
    const cases = [
      ['needle', replies],
      ['vps', replies],
      ['missing', []],
      ['needle vps', replies],
      ['VPS', replies],
      ['needle 9', containing('9')],
      ['vps 1', containing('1')],
      ['2', containing('2')],
      ['needle 3', containing('3')]
    ] as const;
    for (const [query, expected] of cases) expect(filterRepliesByQuery(replies, query)).toEqual(expected);
    const { normalize, cache } = replySearch();
    for (let round = 0; round < 2; round++) {
      for (const [query, expected] of cases) expect(filterRepliesByQuery(replies, query, cache)).toEqual(expected);
    }
    for (const query of ['', '   ', '-ignored']) expect(filterRepliesByQuery(replies, query, cache)).toEqual(replies);
    expect(normalize).toHaveBeenCalledTimes(replies.length);
  });

  it.each([
    { count: 4097, html: '<p>Needle</p>' },
    { count: 3, html: '<p>Needle</p>' + 'x'.repeat(500 * 1024) }
  ])('keeps the working set across repeated searches over $count replies exceeding the cache', ({ count, html }) => {
    const replies = Array.from({ length: count }, (_, index) => reply(html + index, index + 1));
    const { normalize, run } = replySearch();
    const search = (commentQuery: string) => run(replies, commentQuery);

    expect(search('needle')).toEqual(replies);
    normalize.mockClear();
    // Exactly one body exceeds the entry or retained HTML + text budget, regardless of eviction order.
    expect(search('NEEDLE 1')).toEqual(replies.filter((_, index) => String(index).includes('1')));
    expect(search('no match')).toEqual([]);
    expect(normalize).toHaveBeenCalledTimes(2);
  });

  it('invalidates changed bodies and releases removed replies without caching visibility', () => {
    const first = { ...reply('<p>Needle</p>'), authorId: 'alice' };
    const removed = reply('<p>VPS</p>', 2);
    const { normalize, cache, run } = replySearch();
    expect(run([first, removed], 'needle')).toEqual([first]);
    first.contentHtml = '<p>Changed &amp; 😀</p>';
    expect(run([first, removed], 'changed')).toEqual([first]);
    expect(run([first, removed], 'needle')).toEqual([]);

    run([first], 'changed');
    normalize.mockClear();
    expect(run([first, removed], 'vps')).toEqual([removed]);
    expect(normalize.mock.calls.map(([html]) => html)).toEqual([removed.contentHtml]);

    expect(run([first, removed], 'changed', 'author')).toEqual([first]);
    first.authorId = 'bob';
    expect(run([first, removed], 'changed', 'author')).toEqual([]);
    expect(normalize).toHaveBeenCalledTimes(1);
    cache.clear();
    normalize.mockClear();
    expect(run([first, removed], 'changed')).toEqual([first]);
    expect(normalize).toHaveBeenCalledTimes(2);
  });

  it('searches an oversized body without retaining it or displacing normal replies', () => {
    const { normalize, run } = replySearch();
    const oversized = reply(`<p>needle${'😀'.repeat(512 * 1024)}</p>`);
    const small = reply('other', 2);
    const replies = [small, oversized];
    expect(run(replies, 'needle')).toEqual([oversized]);
    normalize.mockClear();
    expect(run(replies, 'other')).toEqual([small]);
    expect(normalize.mock.calls.map(([html]) => html)).toEqual([oversized.contentHtml]);
    oversized.contentHtml = 'small';
    expect(run(replies, 'small')).toEqual([oversized]);
    normalize.mockClear();
    expect(run(replies, 'needle')).toEqual([]);
    expect(normalize).not.toHaveBeenCalled();
  });
});

describe('topic local session helpers', () => {
  it('does not convert reply bodies excluded by the author filter', () => {
    let excludedReads = 0;
    const included: Reply = {
      author: 'alice',
      authorId: 'alice',
      contentHtml: '<p>Needle VPS</p>',
      createdAt: '',
      floor: 1
    };
    const excluded: Reply = {
      author: 'bob',
      get contentHtml() {
        excludedReads += 1;
        return '<p>Needle VPS</p>';
      },
      createdAt: '',
      floor: 2
    };
    expect(authorReplies({ ...topic, authorId: 'alice' }, [included, excluded], 'NEEDLE vps')).toEqual([included]);
    expect(excludedReads).toBe(0);
  });

  it('filters replies by author, images, and text', () => {
    const replies: Reply[] = [
      createTestReply(1, 'alice', '<p>first</p>'),
      createTestReply(2, 'bob', '<p>needle</p><img src="https://img/2.png">'),
      createTestReply(3, 'alice', '<p>third needle</p>')
    ].map((reply) => prepareReplyContent({ ...reply, authorId: reply.author }, 'linuxdo'));
    const filter = (replyFilter: 'all' | 'author' | 'images', commentQuery = '') =>
      filterTopicReplies({
        commentQuery,
        replyFilter,
        source: 'linuxdo',
        topicDetail: { ...topic, authorId: 'alice', replies },
        topicReplies: replies
      }).map(({ floor }) => floor);

    expect(filter('author')).toEqual([1, 3]);
    expect(filter('images')).toEqual([2]);
    expect(filter('all', 'needle')).toEqual([2, 3]);
    expect(filter('images', 'Needle')).toEqual([2]);
    expect(filter('author', 'Needle')).toEqual([3]);
  });
  const editTarget: ReplyEditTarget = {
    commentId: 9,
    contentMarkdown: '旧回复',
    topicId: '1',
    ticket: { source: 'linuxdo', identityKey: 'linuxdo:alice', sessionEpoch: 1 }
  };

  const initial = {
    owner: { scope: 'linuxdo:1:alice' },
    mode: { kind: 'reply', intent: { kind: 'closed' } },
    reply: { content: 'reply draft', face: 'face', polls: [], files: [] }
  } satisfies Parameters<typeof transitionReplyComposer>[0];

  it('uses only the submitted draft slot when settling a reply', () => {
    const editing = transitionReplyComposer(initial, { type: 'edit', target: editTarget });
    expect(transitionReplyComposer(editing, { type: 'complete-submission' })).toEqual(initial);
    expect(transitionReplyComposer(initial, { type: 'complete-submission' }).reply).toEqual({
      content: '',
      face: '',
      polls: [],
      files: []
    });
  });
  it('recovers poll choices even when the last confirmed edit text still matches the published reply', () => {
    const editing = transitionReplyComposer(initial, { type: 'edit', target: editTarget });
    const updated = transitionReplyComposer(editing, {
      type: 'update',
      owner: initial.owner,
      edit: editTarget,
      update: (draft) => ({
        ...draft,
        polls: [
          {
            localId: 'draft_1',
            fingerprint: 'fp',
            title: '投票题目',
            multiple: true,
            isPublic: false,
            options: ['甲', '乙']
          }
        ]
      })
    });
    const result = transitionReplyComposer(updated, { type: 'detach-edit', target: editTarget });
    expect(result.mode).toMatchObject({ kind: 'recovery', content: expect.stringContaining('投票题目') });
    if (result.mode.kind === 'recovery') expect(result.mode.content).toContain('乙');
  });
});
