import { expect, it, vi } from 'vitest';
import type { Reply } from '@/domain/forum/models';
import { createAppQueryClient, forumQueryKeys } from '@/platform/query/serverState';
import { queryPlan, plansFor } from '../../../../tests/helpers/readPlans';
import { createTestReply } from '../../../../tests/helpers/topicFixtures';
import { commitReplyEdit, replyQuoteKey } from './topicReplyViews';
import { replyCursor, type ReplyWindow } from './replyPagination';

const original = {
  ...createTestReply(5, 'alice', '<p>old</p>'),
  commentId: 123,
  floor: 5,
  contentMarkdown: 'old',
  likeCount: 9
};
const other = { ...original, commentId: 456, floor: 7 };
const access = plansFor((site, operation) => queryPlan(site, operation, 'authenticated:4', 4))(
  'linuxdo',
  'topic',
  'replies',
  'reply'
);
const detailKey = forumQueryKeys.topic(access.topic, '42');
const scope = {
  detailKey,
  repliesKey: forumQueryKeys.replies(detailKey, 'oldest', access.replies.cacheScope),
  repliesReadPlanScope: access.replies.cacheScope,
  quotedReplyKey: replyQuoteKey(access, '42', original.floor)
};

function confirm(client: ReturnType<typeof createAppQueryClient>, content = 'new') {
  const submitted = { commentId: original.commentId, floor: original.floor, contentMarkdown: content };
  const reply = { ...original, likeCount: 1, contentMarkdown: content, contentHtml: '<p>' + content + '</p>' };
  expect(commitReplyEdit(client, scope, { submitted, reply }, () => true)).toBe(true);
}

it.each([
  { seed: 'hit', order: 'read first' },
  { seed: 'hit', order: 'receipt first' },
  { seed: 'miss', order: 'read first' },
  { seed: 'miss', order: 'receipt first' }
])('publishes a quote with $seed and $order (TOPIC-01, WRITE-02)', async ({ seed, order }) => {
  const client = createAppQueryClient();
  const key = scope.quotedReplyKey!;
  if (seed === 'hit') client.setQueryData(key, original);
  const result = Promise.withResolvers<Reply>();
  const abort = vi.fn();
  const read = vi.fn(({ signal }: { signal: AbortSignal }) => {
    signal.addEventListener('abort', abort);
    return result.promise;
  });
  const pending = client.fetchQuery({ queryKey: key, queryFn: read, staleTime: 0 });
  if (order === 'receipt first') confirm(client);
  result.resolve(original);
  await pending;
  if (order === 'read first') confirm(client);

  expect(client.getQueryData(key)).toEqual({ ...original, contentHtml: '<p>new</p>', contentMarkdown: 'new' });
  expect(read).toHaveBeenCalledTimes(1);
  expect(abort).not.toHaveBeenCalled();
  client.clear();
});

const privateTopic = forumQueryKeys.topic(access.topic, '42', true);
const rows = { pages: [{ items: [original] }] };
it.each([
  ['private topic', forumQueryKeys.replies(privateTopic, 'oldest', access.replies.cacheScope, 'private'), rows],
  ['public window', forumQueryKeys.replies(detailKey, 'newest', 'public:omit'), rows],
  ['public route', forumQueryKeys.replies(detailKey, 'oldest', 'public:omit', 'public-route'), rows],
  [
    'public quote',
    forumQueryKeys.reply(queryPlan('linuxdo', 'reply', 'public:omit', 4), '42', original.floor),
    original
  ],
  ['other floor', forumQueryKeys.reply(access.reply, '42', other.floor), other],
  ['reused floor', scope.quotedReplyKey!, { ...other, floor: original.floor }]
] as const)('isolates an edit from a %s, including a late read', async (_, queryKey, data) => {
  const client = createAppQueryClient();
  client.setQueryData(queryKey, data);
  const gate = Promise.withResolvers<typeof data>();
  const read = client.fetchQuery({ queryKey, queryFn: () => gate.promise, staleTime: 0 });
  confirm(client);
  expect(client.getQueryData(queryKey)).toEqual(data);
  gate.resolve(data);
  await read;
  expect(client.getQueryData(queryKey)).toEqual(data);
  client.clear();
});

it('clears missing poll data even when the edited text is unchanged', () => {
  const client = createAppQueryClient();
  const key = scope.quotedReplyKey!;
  client.setQueryData(key, { ...original, polls: [] });
  confirm(client, 'old');
  expect(client.getQueryData<Reply>(key)).toMatchObject({ ...original, polls: undefined });
  client.clear();
});

it.each(['canceled', 'replaced', 'failed', 'completed'] as const)(
  'retires an edit with a %s read even if the next read uses the same key',
  async (end) => {
    const client = createAppQueryClient();
    const key = scope.quotedReplyKey!;
    const result = Promise.withResolvers<Reply>();
    const pending = client.fetchQuery({ queryKey: key, queryFn: () => result.promise }).catch(() => null);
    confirm(client);
    if (end === 'replaced') client.removeQueries({ queryKey: key });
    if (end === 'canceled') await client.cancelQueries({ queryKey: key });
    if (end === 'failed') result.reject(new Error('offline'));
    else result.resolve(original);
    await pending;
    if (end === 'completed') expect(client.getQueryData<Reply>(key)?.contentMarkdown).toBe('new');
    await client.fetchQuery({ queryKey: key, queryFn: async () => original, staleTime: 0 });
    expect(client.getQueryData(key)).toEqual(original);
    client.clear();
  }
);

it('updates a pending staged page while preserving its cursor and other rows', async () => {
  const client = createAppQueryClient();
  const position = replyCursor(3, 60, 75);
  const key = forumQueryKeys.replyRefresh(scope.repliesKey, position, 30);
  const result = Promise.withResolvers<ReplyWindow>();
  const pending = client.fetchQuery({ queryKey: key, queryFn: () => result.promise });
  confirm(client);
  result.resolve({
    pages: [{ position, items: [original, other], currentPage: 3, currentOffset: 60, hasMore: true, nextPage: 4 }]
  });
  await pending;
  const published = client.getQueryData<ReplyWindow>(key)!;
  expect(published.pages[0].items[0].contentMarkdown).toBe('new');
  expect(published.pages[0]).toMatchObject({ position, items: [{ likeCount: original.likeCount }, other] });
  client.clear();
});
