import { expect, it, vi } from 'vitest';
import type { Reply } from '@/domain/forum/models';
import { createAppQueryClient, forumQueryKeys } from '@/platform/query/serverState';
import { queryPlan, plansFor } from '../../../../tests/helpers/readPlans';
import { createTestReply } from '../../../../tests/helpers/topicFixtures';
import { commitReplyEdit, replyViewKeys } from './topicReplyViews';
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
const scope = replyViewKeys(access, '42', false, { order: 'oldest' }, original.floor);

function confirm(client: ReturnType<typeof createAppQueryClient>, content = 'new') {
  const submitted = { commentId: original.commentId, floor: original.floor, contentMarkdown: content };
  const reply = { ...original, likeCount: 1, contentMarkdown: content, contentHtml: '<p>' + content + '</p>' };
  expect(commitReplyEdit(client, scope, { submitted, reply }, () => true)).toBe(true);
}

function page(reply: Reply): ReplyWindow {
  return {
    pages: [{ items: [reply], requestedPage: 3, requestedOffset: null, hasMore: true, nextPage: 4 }],
    pageParams: [replyCursor(3, null)]
  };
}

const cases = (['quote', 'window'] as const).flatMap((view) =>
  ['hit', 'miss'].flatMap((seed) =>
    ['read first', 'receipt first'].flatMap((order) =>
      ['target', 'other reply', 'other access'].map((relationship) => ({ view, seed, order, relationship }))
    )
  )
);
it.each(cases)(
  'publishes $view with $seed, $order and $relationship (TOPIC-01, WRITE-03)',
  async ({ view, seed, order, relationship }) => {
    const client = createAppQueryClient();
    const incoming = relationship === 'other reply' ? other : original;
    const plan = relationship === 'other access' ? queryPlan('linuxdo', 'reply', 'public:omit', 4) : access.reply;
    const key =
      view === 'quote'
        ? forumQueryKeys.reply(plan, '42', incoming.floor)
        : forumQueryKeys.replies(scope.detailKey, 'newest', plan.cacheScope, 'other route');
    const pack = (row: Reply) => (view === 'quote' ? row : page(row));
    if (seed === 'hit') client.setQueryData(key, pack(incoming));
    else if (view === 'window') client.setQueryData(key, page({ ...original, commentId: 999 }));
    const result = Promise.withResolvers<Reply | ReplyWindow>();
    const abort = vi.fn();
    const read = vi.fn(({ signal }: { signal: AbortSignal }) => {
      signal.addEventListener('abort', abort);
      return result.promise;
    });
    const pending = client.fetchQuery({ queryKey: key, queryFn: read, staleTime: 0 });
    if (order === 'receipt first') confirm(client);
    result.resolve(pack(incoming));
    await pending;
    if (order === 'read first') confirm(client);

    expect(client.getQueryData(key)).toEqual(
      pack(relationship === 'target' ? { ...original, contentHtml: '<p>new</p>', contentMarkdown: 'new' } : incoming)
    );
    expect(read).toHaveBeenCalledTimes(1);
    expect(abort).not.toHaveBeenCalled();
    client.clear();
  }
);

it('merges only the latest confirmed body before the first observer sees a parsed response', async () => {
  const client = createAppQueryClient();
  const key = scope.quotedReplyKey!;
  const seen: string[] = [];
  const stop = client.getQueryCache().subscribe(() => {
    const body = client.getQueryData<Reply>(key)?.contentHtml;
    if (body) seen.push(body);
  });
  const result = Promise.withResolvers<Reply>();
  const pending = client.fetchQuery({ queryKey: key, queryFn: () => result.promise });
  result.resolve({ ...original, quotedPosts: [], polls: [] });
  confirm(client, 'first');
  confirm(client, 'second');
  await pending;
  expect(seen).toEqual(['<p>second</p>']);
  expect(client.getQueryData<Reply>(key)?.quotedPosts).toBeUndefined();
  expect(client.getQueryData<Reply>(key)?.polls).toBeUndefined();
  await client.fetchQuery({ queryKey: key, queryFn: async () => original, staleTime: 0 });
  expect(client.getQueryData(key)).toEqual(original);
  stop();
  client.clear();
});

it.each(['canceled', 'replaced', 'failed'] as const)(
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
    await client.fetchQuery({ queryKey: key, queryFn: async () => original });
    expect(client.getQueryData(key)).toEqual(original);
    client.clear();
  }
);

it('updates a pending staged page while preserving its cursor and other rows', async () => {
  const client = createAppQueryClient();
  const key = forumQueryKeys.replyRefresh(scope.repliesKey, 3, null, 30);
  const result = Promise.withResolvers<ReplyWindow>();
  const pending = client.fetchQuery({ queryKey: key, queryFn: () => result.promise });
  confirm(client);
  const data = page(original);
  data.pages[0].items.push(other);
  result.resolve(data);
  await pending;
  const published = client.getQueryData<ReplyWindow>(key)!;
  expect(published.pages[0].items[0].contentMarkdown).toBe('new');
  expect(published.pages[0].items[1]).toBe(other);
  expect(published.pageParams).toBe(data.pageParams);
  client.clear();
});
