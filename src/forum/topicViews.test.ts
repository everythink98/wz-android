import { queryPlan, aggregateQueryPlan } from '../../tests/helpers/readPlans';
import type { SearchPages } from './searchPages';
import { InfiniteQueryObserver } from '@tanstack/react-query';
import { expect, it } from 'vitest';
import type { TopicDetail, TopicPoll } from '@/domain/forum/models';
import { authenticatedReadScope } from '@/domain/forum/readPlan';
import { prepareTopicContent } from '@/domain/forum/topicContentSplit';
import { createTestReply, createTestTopic } from '../../tests/helpers/topicFixtures';
import { parseYaohuoTopicHtml, yaohuoOpeningPageHtml } from '../../tests/helpers/yaohuoHtml';
import { createAppQueryClient, forumQueryKeys } from '@/platform/query/serverState';
import { userQueryKeys } from '@/forum/userActivity';
import { initialForumSessionEpochs as scope } from '@/platform/query/sessionEpochs';
import {
  discardYaohuoUserTopics,
  invalidateTopicLists,
  reconcileNodeSeekPoll,
  refreshTopicOpening,
  removeDeletedYaohuoTopic
} from './topicViews';

const source = 'yaohuo';
const otherSession = { ...scope, yaohuo: scope.yaohuo + 1 };

const owner = { source: 'nodeseek', identityKey: 'nodeseek:7', sessionEpoch: 4 } as const;
const lane = authenticatedReadScope(owner.sessionEpoch);
const poll: TopicPoll = { id: '81', options: [{ id: '2', label: 'Two', count: 5 }], voted: false };
const vote = { kind: 'vote', pollId: '81', optionIds: ['2'] } as const;
const lock = { kind: 'lock', pollId: '81' } as const;
const nodeSeekPlan = queryPlan('nodeseek', 'topic', lane, owner.sessionEpoch);
function opening(id = '1'): TopicDetail {
  const reply = { ...createTestReply(2, 'bob', ''), polls: [poll] };
  return { ...createTestTopic('nodeseek', id, {}), contentHtml: '', replies: [reply], polls: [poll] };
}

it.each(['retained', 'removed', 'replaced'])(
  'keeps the edited opening when a poll is %s during a vote (WRITE-03)',
  async (state) => {
    const client = createAppQueryClient();
    const key = forumQueryKeys.topic(nodeSeekPlan, '1');
    client.setQueryData(key, opening());
    const polls = state === 'removed' ? undefined : state === 'replaced' ? [{ ...poll, id: '82' }] : [poll];
    await refreshTopicOpening(
      client,
      key,
      () => true,
      async (old) => {
        reconcileNodeSeekPoll(client, owner, vote);
        reconcileNodeSeekPoll(client, owner, lock);
        return { ...old, title: 'edited', polls };
      }
    );
    const edited = client.getQueryData<TopicDetail>(key)!;
    expect(edited.title).toBe('edited');
    if (state === 'retained') expect(edited.polls).toMatchObject([{ id: '81', voted: true, closed: true }]);
    else expect(edited.polls).toEqual(polls);
    expect(edited.replies[0].polls).toMatchObject([{ voted: true, closed: true }]);
    client.clear();
  }
);

it('updates all authenticated copies for the same NodeSeek session and no other views (WRITE-03)', () => {
  const client = createAppQueryClient();
  const a = forumQueryKeys.topic(nodeSeekPlan, '1');
  const b = forumQueryKeys.topic(nodeSeekPlan, '2');
  const otherEpoch = queryPlan('nodeseek', 'topic', authenticatedReadScope(5), 5);
  const unrelated = [
    forumQueryKeys.topic(otherEpoch, '2'),
    forumQueryKeys.topic(queryPlan('linuxdo', 'topic', lane, 4), '2'),
    forumQueryKeys.topic(queryPlan('nodeseek', 'topic', 'public:omit', 4), '1')
  ];
  const unrelatedRows = forumQueryKeys.replies(b, 'oldest', 'public:omit');
  const old = prepareTopicContent({ ...opening(), contentHtml: '<forum-nodeseek-poll id="81"></forum-nodeseek-poll>' });
  const rows = { pages: [{ items: old.replies, position: { kind: 'start' } }] };
  const windows = [forumQueryKeys.replies(a, 'oldest', lane), forumQueryKeys.replies(b, 'newest', lane, 'route')];
  for (const key of [a, ...unrelated]) client.setQueryData(key, old);
  client.setQueryData(b, opening('2'));
  for (const key of [...windows, unrelatedRows]) client.setQueryData(key, rows);
  reconcileNodeSeekPoll(client, owner, vote);
  for (const key of [a, b]) {
    expect(client.getQueryData(key)).toMatchObject({
      polls: [{ voted: true }],
      replies: [{ polls: [{ voted: true }] }]
    });
  }
  for (const key of windows) {
    expect(client.getQueryData<typeof rows>(key)!.pages[0].items[0].polls).toMatchObject([{ voted: true }]);
  }
  for (const key of unrelated) expect(client.getQueryData(key)).toBe(old);
  expect(client.getQueryData(unrelatedRows)).toBe(rows);
  client.clear();
});

it.each(['empty', 'removed', 'cancelled', 'invalidated before refresh', 'invalidated then cancelled'] as const)(
  'keeps the confirmed state when an overlapping topic read is %s (WRITE-03)',
  async (state) => {
    const client = createAppQueryClient();
    const queryKey = forumQueryKeys.topic(nodeSeekPlan, '2');
    const detail = opening('2');
    if (state !== 'empty') client.setQueryData(queryKey, detail);
    const result = Promise.withResolvers<TopicDetail>();
    const stale = state === 'invalidated before refresh' || state === 'invalidated then cancelled';
    const cancelled = state === 'cancelled' || state === 'invalidated then cancelled';
    if (stale) await client.invalidateQueries({ queryKey, refetchType: 'none' });
    const request = client.fetchQuery({ queryKey, queryFn: () => result.promise, staleTime: 0 });
    reconcileNodeSeekPoll(client, owner, vote);
    expect(client.getQueryState(queryKey)).toMatchObject({ fetchStatus: 'fetching', isInvalidated: stale });
    const removed = state === 'removed' || state === 'invalidated before refresh';
    if (cancelled) await client.cancelQueries({ queryKey });
    result.resolve(removed ? { ...detail, polls: undefined, replies: [] } : detail);
    await request;
    expect(client.getQueryState(queryKey)).toMatchObject({ fetchStatus: 'idle', isInvalidated: stale && cancelled });
    const current = client.getQueryData<TopicDetail>(queryKey)!;
    if (removed) {
      expect(current.polls).toBeUndefined();
      expect(current.replies).toEqual([]);
    } else expect(current).toMatchObject({ polls: [{ voted: true }], replies: [{ polls: [{ voted: true }] }] });
    client.clear();
  }
);

it.each(['target-floor', 'rebuild-start', 'refresh'] as const)(
  'protects a delayed %s read with no cached rows but accepts later poll counts (WRITE-03)',
  async (kind) => {
    const client = createAppQueryClient();
    const window = forumQueryKeys.replies(forumQueryKeys.topic(nodeSeekPlan, '2'), 'oldest', lane, 'route');
    const queryKey = [...forumQueryKeys.replyPageRead(window, kind), 3];
    const position = { kind: 'cursor', page: 3, offset: null };
    const data = { pages: [{ items: opening().replies, position }] };
    const result = Promise.withResolvers<typeof data>();
    const request = client.fetchQuery({ queryKey, queryFn: () => result.promise });
    reconcileNodeSeekPoll(client, owner, lock);
    reconcileNodeSeekPoll(client, owner, { ...vote, poll: { ...poll, voted: true } });
    result.resolve(data);
    await request;
    const current = () => client.getQueryData<typeof data>(queryKey)!.pages[0].items[0].polls;
    expect(current()).toMatchObject([{ closed: true, voted: true }]);
    const newer = { ...poll, voted: true, closed: true, options: [{ ...poll.options[0], selected: true, count: 8 }] };
    const fresh = { pages: [{ items: [{ ...opening().replies[0], polls: [newer] }], position }] };
    await client.fetchQuery({ queryKey, queryFn: async () => fresh, staleTime: 0 });
    expect(current()).toEqual([newer]);
    client.clear();
  }
);

it('refreshes Yaohuo pagination, history and management access alongside the saved body (WRITE-02)', async () => {
  const client = createAppQueryClient();
  const key = forumQueryKeys.topic(queryPlan(source, 'topic', '', scope.yaohuo), '42');
  const opening = (note: string) =>
    parseYaohuoTopicHtml(
      '<body><div class="content"><div class="bbscontent"><!--listS--><p>修改后</p><!--listE--></div></div>' +
        note +
        '<div class="louzhuxinxi subtitle"></div></body>',
      { id: '42' }
    );
  const saved = parseYaohuoTopicHtml(
    yaohuoOpeningPageHtml(1, '<p>分段的新正文</p>', '42').replace(
      '<div class="tipmini"></div>',
      '<div class="tipmini">{Example(ID21637)修改此帖12-09 23:01}</div>'
    ),
    { id: '42' }
  );
  client.setQueryData(key, {
    ...opening(''),
    contentHtml: '旧正文',
    editHistory: undefined,
    canEdit: true,
    closed: true,
    yaohuoManagement: { mode: 'manage', topicId: '42', categoryId: '2', page: '1' },
    bookmarked: true
  });
  await refreshTopicOpening(
    client,
    key,
    () => true,
    async () => saved
  );
  const detail = client.getQueryData<typeof saved>(key)!;
  expect(detail.editHistory).toEqual([{ author: 'Example', authorId: '21637', time: '12-09 23:01' }]);
  expect(detail).toMatchObject({ contentHtml: saved.contentHtml, canEdit: false, closed: false, bookmarked: true });
  expect(detail.yaohuoContinuation).toMatchObject({ page: 1, insertAt: saved.yaohuoContinuation!.insertAt });
  expect(detail.yaohuoManagement).toBeUndefined();
  await refreshTopicOpening(
    client,
    key,
    () => true,
    async () => opening('')
  );
  expect(client.getQueryData<typeof saved>(key)?.editHistory).toBeUndefined();
  expect(client.getQueryData<typeof saved>(key)?.yaohuoContinuation).toBeUndefined();
  client.clear();
});
it.each(['empty', 'restricted'])('handles %s Yaohuo responses after editing (WRITE-02)', async (kind) => {
  const client = createAppQueryClient();
  const plan = queryPlan(source, 'topic', authenticatedReadScope(scope.yaohuo), scope.yaohuo);
  const key = forumQueryKeys.topic(plan, '42');
  const repliesKey = forumQueryKeys.replies(key, 'oldest', plan.cacheScope, 'route');
  const original = {
    ...parseYaohuoTopicHtml(yaohuoOpeningPageHtml(1, '原文', '42'), { id: '42' }),
    replies: [createTestReply(2, 'bob', '原评论')]
  };
  client.setQueryData(key, original);
  client.setQueryData(repliesKey, { pages: [{ items: original.replies }], pageParams: [1] });
  const response = kind === 'restricted' ? '<div class="notice">当前用户组不可查看该主题</div>' : '<html></html>';
  const pending = refreshTopicOpening(
    client,
    key,
    () => true,
    async () => parseYaohuoTopicHtml(response, { id: '42' })
  );
  const during = client.getQueryData<TopicDetail>(key);
  if (kind === 'empty') {
    await expect(pending).rejects.toThrow('解析为空');
    expect(client.getQueryData(key)).toBe(during);
    expect(client.getQueryData(repliesKey)).toBeDefined();
  } else {
    await pending;
    const current = client.getQueryData<TopicDetail>(key)!;
    expect(current.accessRequirement?.type).toBe('permission');
    expect(current.replies).toEqual([]);
    expect(current.yaohuoContinuation).toBeUndefined();
    expect(client.getQueryData(repliesKey)).toBeUndefined();
  }
  expect(during).toMatchObject({ contentHtml: original.contentHtml, replies: original.replies });
  expect(during?.yaohuoContinuation).toBeUndefined();
  client.clear();
});
it.each(['posted', 'saved'] as const)('updates the affected topic lists for a %s receipt', (receipt) => {
  const client = createAppQueryClient();
  const author = userQueryKeys.profile(queryPlan(source, 'user-profile', '', scope.yaohuo), { id: '7' });
  const shared = [
    userQueryKeys.lane(author, 'topics'),
    forumQueryKeys.feed(queryPlan(source, 'feed', '', scope.yaohuo)),
    forumQueryKeys.feed(aggregateQueryPlan('feed', ['v2ex', 'yaohuo']))
  ];
  const editOnly = [
    forumQueryKeys.search(queryPlan(source, 'search', '', scope.yaohuo), {
      lane: 'pages',
      query: 'topic',
      sort: 'time'
    })
  ];
  const unrelated = [
    forumQueryKeys.feed(aggregateQueryPlan('feed', ['v2ex'])),
    forumQueryKeys.feed(aggregateQueryPlan('feed', [])),
    author,
    userQueryKeys.lane(
      userQueryKeys.profile(queryPlan(source, 'user-profile', '', scope.yaohuo), { id: '8' }),
      'topics'
    ),
    userQueryKeys.lane(author, 'replies'),
    forumQueryKeys.feed(queryPlan('v2ex', 'feed'))
  ];
  for (const key of [...shared, ...editOnly, ...unrelated]) client.setQueryData(key, { pages: [], pageParams: [] });
  invalidateTopicLists(client, { source, sessionEpoch: scope.yaohuo, identityKey: 'yaohuo:7' }, receipt);
  for (const key of shared) expect(client.getQueryState(key)?.isInvalidated).toBe(true);
  for (const key of editOnly) expect(client.getQueryState(key)?.isInvalidated).toBe(receipt === 'saved');
  for (const key of unrelated) expect(client.getQueryState(key)?.isInvalidated).toBe(false);
  client.clear();
});

it('only resets the current author’s topic pages for publication review (WRITE-07, USER-02)', () => {
  const client = createAppQueryClient();
  const author = userQueryKeys.profile(queryPlan(source, 'user-profile', 'authenticated:0', scope.yaohuo), { id: '7' });
  const key = userQueryKeys.lane(author, 'topics');
  const keep = [
    author,
    userQueryKeys.lane(author, 'replies'),
    userQueryKeys.lane(
      userQueryKeys.profile(queryPlan(source, 'user-profile', '', scope.yaohuo), { id: '8' }),
      'topics'
    ),
    userQueryKeys.lane(
      userQueryKeys.profile(queryPlan(source, 'user-profile', '', otherSession.yaohuo), { id: '7' }),
      'topics'
    )
  ];
  for (const queryKey of [key, ...keep]) client.setQueryData(queryKey, { pages: [] });
  discardYaohuoUserTopics(client, scope.yaohuo, '7');
  expect(client.getQueryData(key)).toBeUndefined();
  for (const queryKey of keep) expect(client.getQueryData(queryKey)).toBeDefined();
  client.clear();
});

it('keeps a deleted topic out of pending feeds and both search views without losing unrelated results (WRITE-07)', async () => {
  const client = createAppQueryClient();
  const deleted = createTestTopic(source, '12', {});
  const other = createTestTopic(source, '13', {});
  const incoming = createTestTopic(source, '14', {});
  const feed = forumQueryKeys.feed(queryPlan(source, 'feed', '', scope.yaohuo), { category: '177' });
  const oldFeed = {
    pages: [{ items: [deleted, other], carouselTopics: [deleted], topicUpdates: [deleted] }],
    pageParams: [1]
  };
  const search = { query: '12', sort: 'time' } as const;
  const preview = forumQueryKeys.search(queryPlan(source, 'search'), {
    lane: 'preview',
    query: search.query,
    sort: search.sort
  });
  const results = forumQueryKeys.search(queryPlan(source, 'search'), {
    lane: 'pages',
    query: search.query,
    sort: search.sort
  });
  const hit = { items: [deleted, other] };
  const isolated = forumQueryKeys.topic(queryPlan(source, 'topic', '', otherSession.yaohuo), deleted.id);
  client.setQueryData(isolated, deleted);
  client.setQueryData(preview, hit);
  client.setQueryData<SearchPages>(results, { pages: [hit], pageParams: [{ page: 1 }] });
  client.setQueryData(feed, oldFeed);
  const pending = Promise.withResolvers<typeof oldFeed>();
  const late = client.fetchQuery({ queryKey: feed, queryFn: () => pending.promise, staleTime: 0 });
  removeDeletedYaohuoTopic(client, { sessionEpoch: scope.yaohuo, topicId: deleted.id, authorId: '7' });
  pending.resolve({
    pages: [
      { items: [deleted, other, incoming], carouselTopics: [deleted, incoming], topicUpdates: [deleted, incoming] }
    ],
    pageParams: [1]
  });
  await late;
  expect(client.getQueryData(feed)).toEqual({
    pages: [{ items: [other, incoming], carouselTopics: [incoming], topicUpdates: [incoming] }],
    pageParams: [1]
  });
  expect(client.getQueryData(preview)).toMatchObject({ items: [other] });
  expect(client.getQueryData(results)).toMatchObject({ pages: [{ items: [other] }], pageParams: [{ page: 1 }] });
  expect(client.getQueryData(isolated)).toEqual(deleted);
  client.clear();
});

const deleted = createTestTopic(source, '12', {});
const kept = createTestTopic(source, '13', {});
const foreign = createTestTopic('v2ex', deleted.id, {});
const receipt = { sessionEpoch: 0, topicId: deleted.id, authorId: '7' };
const aggregate = forumQueryKeys.feed(aggregateQueryPlan('feed', ['yaohuo', 'v2ex']));

it('removes a deleted aggregate row during a read and keeps the other site’s matching ID (FEED-02, WRITE-02)', async () => {
  const client = createAppQueryClient();
  const data = { pages: [{ items: [foreign, deleted] }], pageParams: [1] };
  client.setQueryData(aggregate, data);
  const result = Promise.withResolvers<typeof data>();
  const active = client.fetchQuery({ queryKey: aggregate, queryFn: () => result.promise, staleTime: 0 });
  removeDeletedYaohuoTopic(client, receipt);
  expect(client.getQueryData(aggregate)).toEqual({ pages: [{ items: [foreign] }], pageParams: [1] });
  result.resolve({ ...data, pages: [{ items: [foreign, deleted, kept] }] });
  await active;
  expect(client.getQueryData(aggregate)).toEqual({ pages: [{ items: [foreign, kept] }], pageParams: [1] });
  client.clear();
});

it.each(['first', 'absent', 'next', 'cancel', 'newer', 'different session'] as const)(
  'deletion and an overlapping %s page preserve other rows (WRITE-07, FEED-01)',
  async (when) => {
    const client = createAppQueryClient();
    const key = forumQueryKeys.feed(queryPlan(source, 'feed', '', when === 'different session' ? 1 : 0));
    const first = {
      items: [kept, ...(when === 'cancel' || when === 'next' ? [deleted] : [])],
      errors: {},
      hasMore: true,
      nextPage: 2
    };
    const last = { items: [deleted, createTestTopic(source, '14', {})], errors: {}, hasMore: false, nextPage: null };
    if (when !== 'first') client.setQueryData(key, { pages: [first], pageParams: [1] });
    const result = Promise.withResolvers<typeof last>();
    const observer = new InfiniteQueryObserver(client, {
      queryKey: key,
      initialPageParam: 1,
      queryFn: () => result.promise,
      enabled: false,
      getNextPageParam: (page) => page.nextPage ?? undefined
    });
    if (when === 'newer') removeDeletedYaohuoTopic(client, receipt);
    const paging = when === 'next' || when === 'cancel';
    const pending = paging ? observer.fetchNextPage() : observer.refetch();
    if (when !== 'newer') removeDeletedYaohuoTopic(client, receipt);
    if (when === 'cancel') await client.cancelQueries({ queryKey: key });
    result.resolve(last);
    await pending;
    const data = client.getQueryData<{ pages: { items: { id: string }[] }[]; pageParams: number[] }>(key)!;
    const ids = data.pages.flatMap((page) => page.items.map((row) => row.id));
    expect(ids).toEqual(
      when === 'newer' || when === 'different session'
        ? ['12', '14']
        : when === 'next'
          ? ['13', '14']
          : when === 'cancel'
            ? ['13']
            : ['14']
    );
    expect(data.pageParams).toEqual(when === 'next' ? [1, 2] : [1]);
    observer.destroy();
    client.clear();
  }
);

it.each(['immediate', 'after cancellation'])(
  'retries the failed page %s without restoring the deleted row (WRITE-07, FEED-01)',
  async (when) => {
    const client = createAppQueryClient();
    const queryKey = forumQueryKeys.feed(queryPlan(source, 'feed'));
    const first = { items: [deleted, kept], nextPage: 2, errors: {} };
    client.setQueryData(queryKey, { pages: [first], pageParams: [1] });
    const failure = new Error('page unavailable');
    const retry = Promise.withResolvers<typeof first>();
    const pages: number[] = [];
    const observer = new InfiniteQueryObserver(client, {
      queryKey,
      initialPageParam: 1,
      enabled: false,
      queryFn: async ({ pageParam }) => {
        pages.push(pageParam);
        if (pages.length === 1) throw failure;
        if (pages.length === 2 || (when === 'immediate' && pages.length === 3)) return retry.promise;
        return { ...first, items: [], nextPage: 3 };
      },
      getNextPageParam: (page) => page.nextPage
    });
    expect((await observer.fetchNextPage()).isFetchNextPageError).toBe(true);
    const pending = observer.fetchNextPage();
    removeDeletedYaohuoTopic(client, receipt);
    expect(client.getQueryData(queryKey)).toMatchObject({ pages: [{ items: [kept] }] });
    const cancel = client.cancelQueries({ queryKey, exact: true });
    const immediate = when === 'immediate' ? observer.fetchNextPage() : undefined;
    await Promise.all([cancel, pending]);
    if (immediate) await Promise.all([client.cancelQueries({ queryKey, exact: true }), immediate]);
    retry.resolve(first);
    const reverted = observer.getCurrentResult();
    expect(reverted.isFetchNextPageError).toBe(true);
    expect(reverted.data?.pages[0].items).toEqual([kept]);
    const completed = await observer.fetchNextPage();
    expect(completed.error).toBeNull();
    expect(pages).toEqual(immediate ? [2, 2, 2, 2] : [2, 2, 2]);
    expect(completed.data?.pages.map((page) => page.items)).toEqual([[kept], []]);
    observer.destroy();
    client.clear();
  }
);

it.each([true, false])(
  'recalculates the aggregate continuation when the last buffered target disappears (other page %s)',
  async (more) => {
    const client = createAppQueryClient();
    const cursor = {
      kind: 'aggregate',
      binding: 'all',
      states: [
        { source, buffer: [deleted] },
        { source: 'v2ex', buffer: [], ...(more ? { continuation: { page: 2 } } : {}) }
      ]
    };
    const page = {
      items: [foreign],
      errors: {},
      nextCursor: cursor,
      hasMore: true,
      nextPage: 2,
      manualContinuation: true
    };
    const pending = client.fetchQuery({
      queryKey: aggregate,
      queryFn: async () => ({ pages: [page], pageParams: [1] })
    });
    removeDeletedYaohuoTopic(client, receipt);
    await pending;
    const saved = client.getQueryData<{ pages: (typeof page)[] }>(aggregate)!.pages[0];
    expect(saved.items).toEqual([foreign]);
    expect(saved.hasMore).toBe(more);
    if (more) expect(saved.nextCursor.states).toEqual([{ source, buffer: [] }, cursor.states[1]]);
    else {
      expect(saved.nextCursor).toBeUndefined();
      expect(saved.nextPage).toBeNull();
      expect(saved.manualContinuation).toBeUndefined();
    }
    client.clear();
  }
);

it('keeps a deleted topic out of unfinished search previews and an author refresh that publish later', async () => {
  const client = createAppQueryClient();
  const author = userQueryKeys.profile(queryPlan(source, 'user-profile'), { id: '7' });
  const user = userQueryKeys.refresh(author, 'route');
  const topics = userQueryKeys.lane(author, 'topics');
  const search = (lane: 'preview' | 'pages') =>
    forumQueryKeys.search(queryPlan(source, 'search'), { lane, query: 'term', sort: 'time' });
  const items = [deleted, kept];
  const pending = [
    client.fetchQuery({ queryKey: user, queryFn: async () => ({ topics: { items }, replies: { items: [] } }) }),
    client.fetchQuery({ queryKey: topics, queryFn: async () => ({ pages: [{ items }], pageParams: [1] }) }),
    client.fetchQuery({ queryKey: search('preview'), queryFn: async () => ({ items }) }),
    client.fetchQuery<SearchPages>({
      queryKey: search('pages'),
      queryFn: async () => ({
        pages: [{ items }],
        pageParams: [{ page: 1 }],
        unfinished: [{ param: { page: 2 }, items }]
      })
    })
  ];
  removeDeletedYaohuoTopic(client, receipt);
  await Promise.all(pending);
  expect(client.getQueryData(user)).toEqual({ topics: { items: [kept] }, replies: { items: [] } });
  expect(client.getQueryData(topics)).toEqual({ pages: [{ items: [kept] }], pageParams: [1] });
  expect(client.getQueryData(search('preview'))).toMatchObject({ items: [kept] });
  expect(client.getQueryData(search('pages'))).toMatchObject({
    pages: [{ items: [kept] }],
    unfinished: [{ items: [kept] }]
  });
  client.clear();
});
