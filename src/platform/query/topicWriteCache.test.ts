import { QueryClient } from '@tanstack/react-query';
import { expect, it } from 'vitest';
import { createTestTopic } from '../../../tests/helpers/topicFixtures';
import { forumQueryKeys } from './serverState';
import { initialForumSessionEpochs as scope } from './sessionEpochs';
import { discardYaohuoUserTopics, removeDeletedYaohuoTopic } from './topicWriteCache';

const source = 'yaohuo';
const otherSession = { ...scope, yaohuo: scope.yaohuo + 1 };

it('only resets the current author’s topic pages for publication review (WRITE-07, USER-02)', () => {
  const client = new QueryClient();
  const author = forumQueryKeys.user({ source, scope, userId: '7', readPlanScope: 'authenticated:0' });
  const key = forumQueryKeys.userLane(author, 'topics');
  const keep = [
    author,
    forumQueryKeys.userLane(author, 'replies'),
    forumQueryKeys.userLane(forumQueryKeys.user({ source, scope, userId: '8' }), 'topics'),
    forumQueryKeys.userLane(forumQueryKeys.user({ source, scope: otherSession, userId: '7' }), 'topics')
  ];
  for (const queryKey of [key, ...keep]) client.setQueryData(queryKey, { pages: [] });
  discardYaohuoUserTopics(client, scope, '7');
  expect(client.getQueryData(key)).toBeUndefined();
  for (const queryKey of keep) expect(client.getQueryData(queryKey)).toBeDefined();
  client.clear();
});

it('keeps a deleted topic out of pending feeds and both search views without losing unrelated results (WRITE-07)', async () => {
  const client = new QueryClient();
  const deleted = createTestTopic(source, '12', {});
  const other = createTestTopic(source, '13', {});
  const feed = forumQueryKeys.feed({ source, scope, category: '177' });
  const oldFeed = {
    pages: [{ items: [deleted, other], carouselTopics: [deleted], topicUpdates: [deleted] }],
    pageParams: [1]
  };
  const search = { source, scope, query: '12', sort: 'time' } as const;
  const preview = forumQueryKeys.search({ ...search, lane: 'preview' });
  const results = forumQueryKeys.search({ ...search, lane: 'pages' });
  const hit = { kind: 'success', group: { items: [deleted, other] } };
  const isolated = forumQueryKeys.topic({ source, scope: otherSession, topicId: deleted.id });
  client.setQueryData(isolated, deleted);
  client.setQueryData(preview, hit);
  client.setQueryData(results, { pages: [hit], pageParams: [1] });
  client.setQueryData(feed, oldFeed);
  const pending = Promise.withResolvers<typeof oldFeed>();
  const late = client
    .fetchQuery({ queryKey: feed, queryFn: () => pending.promise, staleTime: 0 })
    .catch(() => undefined);
  removeDeletedYaohuoTopic(client, scope, deleted.id, '7');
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
