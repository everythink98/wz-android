import { queryPlan, aggregateQueryPlan } from '../../../tests/helpers/readPlans';
import { InfiniteQueryObserver } from '@tanstack/react-query';
import { expect, it } from 'vitest';
import { createTestTopic } from '../../../tests/helpers/topicFixtures';
import { parseYaohuoTopicHtml } from '../../../tests/helpers/yaohuoHtml';
import { createAppQueryClient, forumQueryKeys } from './serverState';
import { initialForumSessionEpochs as scope } from './sessionEpochs';
import {
  discardYaohuoUserTopics,
  invalidateTopicLists,
  refreshTopicOpening,
  removeDeletedYaohuoTopic
} from './topicViews';

const source = 'yaohuo';
const otherSession = { ...scope, yaohuo: scope.yaohuo + 1 };

it('refreshes Yaohuo edit history and management access alongside the saved body (WRITE-02)', async () => {
  const client = createAppQueryClient();
  const key = forumQueryKeys.topic(queryPlan(source, 'topic', '', scope.yaohuo), '42');
  const opening = (note: string) =>
    parseYaohuoTopicHtml(
      '<body><div class="content"><div class="bbscontent"><!--listS--><p>修改后</p><!--listE--></div></div>' +
        note +
        '<div class="louzhuxinxi subtitle"></div></body>',
      { id: '42' }
    );
  const saved = opening('<div class="tipmini">{Example(ID21637)修改此帖12-09 23:01}</div>');
  client.setQueryData(key, {
    ...saved,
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
  expect(detail.yaohuoManagement).toBeUndefined();
  await refreshTopicOpening(
    client,
    key,
    () => true,
    async () => opening('')
  );
  expect(client.getQueryData<typeof saved>(key)?.editHistory).toBeUndefined();
  client.clear();
});

it.each(['posted', 'saved'] as const)('updates the affected topic lists for a %s receipt', (receipt) => {
  const client = createAppQueryClient();
  const author = forumQueryKeys.user(queryPlan(source, 'user-profile', '', scope.yaohuo), '7');
  const feeds = [
    forumQueryKeys.feed(queryPlan(source, 'feed', '', scope.yaohuo)),
    forumQueryKeys.feed(aggregateQueryPlan('feed', ['v2ex', 'yaohuo']))
  ];
  const editOnly = [
    forumQueryKeys.userLane(author, 'topics'),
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
    forumQueryKeys.userLane(author, 'replies'),
    forumQueryKeys.feed(queryPlan('v2ex', 'feed'))
  ];
  for (const key of [...feeds, ...editOnly, ...unrelated]) client.setQueryData(key, { pages: [], pageParams: [] });
  invalidateTopicLists(client, source, receipt, scope.yaohuo);
  for (const key of feeds) expect(client.getQueryState(key)?.isInvalidated).toBe(true);
  for (const key of editOnly) expect(client.getQueryState(key)?.isInvalidated).toBe(receipt === 'saved');
  for (const key of unrelated) expect(client.getQueryState(key)?.isInvalidated).toBe(false);
  client.clear();
});

it('only resets the current author’s topic pages for publication review (WRITE-07, USER-02)', () => {
  const client = createAppQueryClient();
  const author = forumQueryKeys.user(queryPlan(source, 'user-profile', 'authenticated:0', scope.yaohuo), '7');
  const key = forumQueryKeys.userLane(author, 'topics');
  const keep = [
    author,
    forumQueryKeys.userLane(author, 'replies'),
    forumQueryKeys.userLane(forumQueryKeys.user(queryPlan(source, 'user-profile', '', scope.yaohuo), '8'), 'topics'),
    forumQueryKeys.userLane(
      forumQueryKeys.user(queryPlan(source, 'user-profile', '', otherSession.yaohuo), '7'),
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
  const hit = { kind: 'success', group: { items: [deleted, other] } };
  const isolated = forumQueryKeys.topic(queryPlan(source, 'topic', '', otherSession.yaohuo), deleted.id);
  client.setQueryData(isolated, deleted);
  client.setQueryData(preview, hit);
  client.setQueryData(results, { pages: [hit], pageParams: [1] });
  client.setQueryData(feed, oldFeed);
  const pending = Promise.withResolvers<typeof oldFeed>();
  const late = client
    .fetchQuery({ queryKey: feed, queryFn: () => pending.promise, staleTime: 0 })
    .catch(() => undefined);
  removeDeletedYaohuoTopic(client, { sessionEpoch: scope.yaohuo, topicId: deleted.id, authorId: '7' });
  pending.resolve(oldFeed);
  await late;
  expect(client.getQueryData(feed)).toEqual({
    pages: [{ items: [other], carouselTopics: [], topicUpdates: [] }],
    pageParams: [1]
  });
  expect(client.getQueryData(preview)).toMatchObject({ group: { items: [other] } });
  expect(client.getQueryData(results)).toMatchObject({ pages: [{ group: { items: [other] } }], pageParams: [1] });
  expect(client.getQueryData(isolated)).toEqual(deleted);
  client.clear();
});

const deleted = createTestTopic(source, '12', {});
const kept = createTestTopic(source, '13', {});
const foreign = createTestTopic('v2ex', deleted.id, {});
const receipt = { sessionEpoch: 0, topicId: deleted.id, authorId: '7' };
const aggregate = forumQueryKeys.feed(aggregateQueryPlan('feed', ['yaohuo', 'v2ex']));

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

it.each([true, false])(
  'recalculates the aggregate continuation when the last buffered target disappears (other page %s)',
  async (more) => {
    const client = createAppQueryClient();
    const cursor = {
      kind: 'aggregate',
      binding: 'all',
      pinnedKeys: [],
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
  const author = forumQueryKeys.user(queryPlan(source, 'user-profile'), '7');
  const user = forumQueryKeys.userRefresh(author, 'route');
  const topics = forumQueryKeys.userLane(author, 'topics');
  const search = (lane: 'preview' | 'pages') =>
    forumQueryKeys.search(queryPlan(source, 'search'), { lane, query: 'term', sort: 'time' });
  const items = [deleted, kept];
  const group = { source, items };
  const hit = { kind: 'success', group };
  const pending = [
    client.fetchQuery({ queryKey: user, queryFn: async () => ({ topics: { items }, replies: { items: [] } }) }),
    client.fetchQuery({ queryKey: topics, queryFn: async () => ({ pages: [{ items }], pageParams: [1] }) }),
    client.fetchQuery({ queryKey: search('preview'), queryFn: async () => hit }),
    client.fetchQuery({
      queryKey: search('pages'),
      queryFn: async () => ({ pages: [hit], pageParams: [1], unfinished: [{ param: 2, group }] })
    })
  ];
  removeDeletedYaohuoTopic(client, receipt);
  await Promise.all(pending);
  expect(client.getQueryData(user)).toEqual({ topics: { items: [kept] }, replies: { items: [] } });
  expect(client.getQueryData(topics)).toEqual({ pages: [{ items: [kept] }], pageParams: [1] });
  expect(client.getQueryData(search('preview'))).toMatchObject({ group: { items: [kept] } });
  expect(client.getQueryData(search('pages'))).toMatchObject({
    pages: [{ group: { items: [kept] } }],
    unfinished: [{ group: { items: [kept] } }]
  });
  client.clear();
});
