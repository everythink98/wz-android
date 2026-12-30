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

it.each(
  ['hit', 'miss'].flatMap((seed) =>
    ['read first', 'receipt first'].flatMap((order) =>
      ['target', 'other reply', 'other access'].map((relationship) => ({ seed, order, relationship }))
    )
  )
)(
  'publishes a quote with $seed, $order and $relationship (TOPIC-01, WRITE-02)',
  async ({ seed, order, relationship }) => {
    const client = createAppQueryClient();
    const incoming = relationship === 'other reply' ? other : original;
    const plan = relationship === 'other access' ? queryPlan('linuxdo', 'reply', 'public:omit', 4) : access.reply;
    const key = forumQueryKeys.reply(plan, '42', incoming.floor);
    if (seed === 'hit') client.setQueryData(key, incoming);
    const result = Promise.withResolvers<Reply>();
    const abort = vi.fn();
    const read = vi.fn(({ signal }: { signal: AbortSignal }) => {
      signal.addEventListener('abort', abort);
      return result.promise;
    });
    const pending = client.fetchQuery({ queryKey: key, queryFn: read, staleTime: 0 });
    if (order === 'receipt first') confirm(client);
    result.resolve(incoming);
    await pending;
    if (order === 'read first') confirm(client);

    expect(client.getQueryData(key)).toEqual(
      relationship === 'target' ? { ...original, contentHtml: '<p>new</p>', contentMarkdown: 'new' } : incoming
    );
    expect(read).toHaveBeenCalledTimes(1);
    expect(abort).not.toHaveBeenCalled();
    client.clear();
  }
);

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
