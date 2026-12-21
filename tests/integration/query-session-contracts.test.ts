import { queryPlan, aggregateQueryPlan } from '../helpers/readPlans';
import type { Source } from '@/domain/forum/models';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { onlineManager, InfiniteQueryObserver, QueryObserver } from '@tanstack/react-query';
import { accountQueryKeys, createAppQueryClient, forumQueryKeys } from '@/platform/query/serverState';
import { createUploadReceiptAttempt } from '@/platform/query/forumReplyUpload';
import { forumWrites } from '@/platform/query/forumWrites';
import { resumeExactQuery, resumeInfiniteQueryPage } from '@/platform/query/useFirstPageInfiniteQuery';
import { projectContentSourcePreferences } from '@/domain/reader/contentSourcePreferences';
import { resetForumSourceQueries } from '@/features/account/sessionQueryOwnership';
import { interruptDispatchedUpload } from '../helpers/uploadReceipt';

function testClient() {
  const client = createAppQueryClient();
  onTestFinished(() => client.clear());
  return client;
}

describe('forum server state', () => {
  it.each([true, false])(
    'releases overlapping unknown uploads only after both are confirmed (newer first: %s)',
    async (newerFirst) => {
      const client = testClient();
      const writes = forumWrites(client, { source: 'linuxdo', identityKey: 'linuxdo:7', sessionEpoch: 1 });
      const attempt = () => createUploadReceiptAttempt(writes, 'linuxdo-pm:42');
      const older = attempt();
      const newer = attempt();
      await interruptDispatchedUpload(newer);
      await interruptDispatchedUpload(older);
      client.clear();
      const [first, last] = newerFirst ? [newer, older] : [older, newer];
      first.confirm();
      expect(attempt().needsReview).toBe(true);
      last.confirm();
      expect(attempt().needsReview).toBe(false);
    }
  );

  it('removes confirmed upload locks without acknowledging newer unknown results or another target', async () => {
    const client = testClient();
    const writes = forumWrites(client, { source: 'linuxdo', identityKey: 'linuxdo:7', sessionEpoch: 1 });
    const current = () => createUploadReceiptAttempt(writes, 'linuxdo-pm:42');
    const other = () => createUploadReceiptAttempt(writes, 'linuxdo-pm:43');
    await interruptDispatchedUpload(current());
    await interruptDispatchedUpload(other());
    const older = current();
    const newer = current();
    expect(older.needsReview).toBe(true);
    await interruptDispatchedUpload(newer);
    older.confirm();
    expect(current().needsReview).toBe(true);
    newer.confirm();
    expect(current().needsReview).toBe(false);
    await expect(interruptDispatchedUpload(newer)).rejects.toMatchObject({ name: 'RequestCanceledError' });
    expect(current().needsReview).toBe(false);
    expect(other().needsReview).toBe(true);
    other().confirm();
    expect(other().needsReview).toBe(false);
  });

  it('lets a later cache refetch use the saved transport after the recovery owner leaves', async () => {
    const client = testClient();
    const queryKey = ['recovered-cache'];
    const owner = new AbortController();
    const queryFn = vi.fn<() => Promise<string>>().mockResolvedValueOnce('recovered').mockResolvedValueOnce('fresh');
    await expect(resumeExactQuery(client, { queryKey, queryFn }, () => true, owner.signal)).resolves.toEqual({
      kind: 'success'
    });
    owner.abort();
    await client.refetchQueries({ queryKey, exact: true });
    expect(client.getQueryData(queryKey)).toBe('fresh');
  });

  it('cancels an offline recovery after invalidation changes the cached state', async () => {
    const client = testClient();
    const queryKey = ['offline-recovery'];
    const queryFn = vi.fn(async () => 'fresh');
    const owner = new AbortController();
    const wasOnline = onlineManager.isOnline();
    onlineManager.setOnline(false);
    const read = resumeExactQuery(client, { queryKey, queryFn }, () => true, owner.signal);
    try {
      await client.invalidateQueries({ queryKey, refetchType: 'none' });
      expect(client.getQueryState(queryKey)).toMatchObject({ fetchStatus: 'paused', isInvalidated: true });
      owner.abort();
      expect(client.getQueryState(queryKey)?.fetchStatus).toBe('idle');
      await expect(read).resolves.toEqual({ kind: 'stale' });
      expect(queryFn).not.toHaveBeenCalled();
    } finally {
      await client.cancelQueries({ queryKey });
      await read;
      onlineManager.setOnline(wasOnline);
    }
  });

  it('leaves a new fetch running when the completed recovery is canceled by a cache listener', async () => {
    const client = testClient();
    const queryKey = ['replaced-recovery'];
    const owner = new AbortController();
    const next = Promise.withResolvers<string>();
    let replacement: Promise<string> | undefined;
    const unsubscribe = client.getQueryCache().subscribe((event) => {
      if (event.type !== 'updated' || event.action.type !== 'success' || replacement) return;
      replacement = client.fetchQuery({ queryKey, queryFn: () => next.promise, staleTime: 0 });
      owner.abort();
    });
    try {
      const read = await resumeExactQuery(client, { queryKey, queryFn: async () => 'first' }, () => true, owner.signal);
      expect(read.kind).toBe('stale');
      expect(client.getQueryState(queryKey)?.fetchStatus).toBe('fetching');
      next.resolve('second');
      await expect(replacement).resolves.toBe('second');
      expect(client.getQueryData(queryKey)).toBe('second');
    } finally {
      unsubscribe();
      next.resolve('second');
      await replacement;
    }
  });

  it('does not adopt a replacement started by the synchronous offline-pause notification', async () => {
    const client = testClient();
    const queryKey = ['reentrant-pause'];
    const owner = new AbortController();
    const next = Promise.withResolvers<string>();
    const wasOnline = onlineManager.isOnline();
    onlineManager.setOnline(false);
    let replacement: Promise<string> | undefined;
    const unsubscribe = client.getQueryCache().subscribe((event) => {
      if (event.type !== 'updated' || event.action.type !== 'pause') return;
      void client.cancelQueries({ queryKey, exact: true });
      replacement = client.fetchQuery({ queryKey, queryFn: () => next.promise, networkMode: 'always' });
    });
    const read = resumeExactQuery(client, { queryKey, queryFn: async () => 'old' }, () => true, owner.signal);
    try {
      expect(replacement).toBeDefined();
      owner.abort();
      expect(client.getQueryState(queryKey)?.fetchStatus).toBe('fetching');
      next.resolve('replacement');
      await expect(replacement).resolves.toBe('replacement');
      await expect(read).resolves.toEqual({ kind: 'stale' });
    } finally {
      unsubscribe();
      next.resolve('replacement');
      await replacement?.catch(() => undefined);
      await read;
      onlineManager.setOnline(wasOnline);
    }
  });

  it('does not credit a replacement refetch to the recovery it superseded', async () => {
    const client = testClient();
    const queryKey = ['superseded-recovery'];
    client.setQueryData(queryKey, 'cached');
    const first = Promise.withResolvers<string>();
    const read = resumeExactQuery(client, { queryKey, queryFn: () => first.promise }, () => true);
    const replacement = new QueryObserver(client, { queryKey, queryFn: async () => 'replacement', enabled: false });
    try {
      await replacement.refetch();
      expect(client.getQueryData(queryKey)).toBe('replacement');
      await expect(read).resolves.toEqual({ kind: 'stale' });
    } finally {
      first.resolve('late');
      await read;
      replacement.destroy();
    }
  });

  it('keeps the request identity when a query function starts a replacement before returning', async () => {
    const client = testClient();
    const queryKey = ['reentrant-recovery'];
    client.setQueryData(queryKey, 'cached');
    const owner = new AbortController();
    const next = Promise.withResolvers<string>();
    const observer = new QueryObserver(client, { queryKey, queryFn: () => next.promise, enabled: false });
    let replacement: ReturnType<typeof observer.refetch> | undefined;
    try {
      const queryFn = async () => {
        replacement = observer.refetch();
        return 'superseded';
      };
      const read = resumeExactQuery(client, { queryKey, queryFn }, () => true, owner.signal);
      owner.abort();
      expect(client.getQueryState(queryKey)?.fetchStatus).toBe('fetching');
      next.resolve('replacement');
      await expect(read).resolves.toEqual({ kind: 'stale' });
      expect((await replacement)?.data).toBe('replacement');
    } finally {
      next.resolve('replacement');
      await replacement;
      observer.destroy();
    }
  });

  it('deduplicates concurrent reads and keeps the successful value for the same structured key', async () => {
    const client = testClient();
    const pending = Promise.withResolvers<string>();
    const queryFn = vi.fn(() => pending.promise);
    const queryKey = forumQueryKeys.topic(queryPlan('nodeseek', 'topic'), '123');

    const first = client.query({ queryKey, queryFn });
    const second = client.query({ queryKey, queryFn });
    pending.resolve('topic');

    await expect(Promise.all([first, second])).resolves.toEqual(['topic', 'topic']);
    await expect(client.query({ queryKey, queryFn })).resolves.toBe('topic');
    expect(queryFn).toHaveBeenCalledTimes(1);
  });

  it('does not retry failed reads', async () => {
    const client = testClient();
    const queryFn = vi.fn(async () => {
      throw new Error('offline');
    });

    await expect(
      client.query({
        queryKey: forumQueryKeys.feed(aggregateQueryPlan('feed')),
        queryFn
      })
    ).rejects.toThrow('offline');
    expect(queryFn).toHaveBeenCalledTimes(1);
  });

  it('restores the matching feed when returning to a source, category or filter', () => {
    const client = testClient();
    const feeds = [
      ['linuxdo', { feedFilter: 'latest' }, '论坛最新'],
      ['linuxdo', { feedFilter: 'hot' }, '论坛热门'],
      ['linuxdo', { category: '开发', feedFilter: 'latest' }, '开发分类最新'],
      ['nodeseek', { feedFilter: 'latest' }, 'NodeSeek 最新']
    ] as const;
    for (const [source, filter, result] of feeds)
      client.setQueryData(forumQueryKeys.feed(queryPlan(source, 'feed'), filter), result);
    for (const [source, filter, result] of feeds)
      expect(client.getQueryData(forumQueryKeys.feed(queryPlan(source, 'feed'), filter))).toBe(result);
  });

  it('never shares partial reply caches between traversal orders', () => {
    const topicKey = forumQueryKeys.topic(queryPlan('nodeseek', 'topic'), '123');

    expect(forumQueryKeys.replies(topicKey, 'oldest', '')).not.toEqual(forumQueryKeys.replies(topicKey, 'newest', ''));
    expect(forumQueryKeys.replies(topicKey, 'newest', '')).toEqual([
      ...topicKey,
      'replies',
      { order: 'newest', readPlanScope: '' }
    ]);
  });

  it('separates username resolution from the canonical user profile key', () => {
    const resolution = forumQueryKeys.userResolution(queryPlan('nodeseek', 'user-resolution'), 'lcy0828');
    const profile = forumQueryKeys.user(queryPlan('nodeseek', 'user-profile'), '23042');

    expect(resolution).toEqual([
      'forum',
      'nodeseek',
      'user-resolution',
      { sessionEpoch: 0, readPlanScope: '', username: 'lcy0828' }
    ]);
    expect(profile).toEqual(['forum', 'nodeseek', 'user', { sessionEpoch: 0, readPlanScope: '', userId: '23042' }]);
  });

  it('returns each reader’s own direct and aggregate results after switching access', () => {
    const topic = (readPlanScope: string) => forumQueryKeys.topic(queryPlan('linuxdo', 'topic', readPlanScope), '42');
    const reply = (readPlanScope: string) =>
      forumQueryKeys.reply(queryPlan('linuxdo', 'reply', readPlanScope), '42', 7);
    const user = (readPlanScope: string) =>
      forumQueryKeys.user(queryPlan('linuxdo', 'user-profile', readPlanScope), '7');
    const resolution = (readPlanScope: string) =>
      forumQueryKeys.userResolution(queryPlan('nodeseek', 'user-resolution', readPlanScope), 'alice');
    const search = (readPlanScope: string) =>
      forumQueryKeys.search(queryPlan('nodeseek', 'search', readPlanScope), {
        lane: 'pages',
        query: 'codex',
        sort: 'relevance'
      });
    const feed = (readPlanScope: string) => forumQueryKeys.feed(aggregateQueryPlan('feed', undefined, readPlanScope));
    const categories = (readPlanScope: string) =>
      forumQueryKeys.categories(aggregateQueryPlan('categories', undefined, readPlanScope));

    const repliesByTopic = (scope: string) => forumQueryKeys.replies(topic(scope), 'oldest', '');
    const repliesByAccess = (scope: string) => forumQueryKeys.replies(topic('public:omit'), 'oldest', scope);
    const client = testClient();
    for (const key of [topic, reply, user, resolution, search, feed, categories, repliesByTopic, repliesByAccess]) {
      client.setQueryData(key('public:omit'), '游客内容');
      client.setQueryData(key('authenticated:4'), '登录后内容');
      expect(client.getQueryData(key('public:omit'))).toBe('游客内容');
      expect(client.getQueryData(key('authenticated:4'))).toBe('登录后内容');
      expect(JSON.stringify(key('public:omit'))).not.toMatch(/cookie|token/i);
    }
  });

  it('scopes all feed and categories keys by canonical enabled sources without changing single-source keys', () => {
    const v2exAndNodeSeek = projectContentSourcePreferences([
      { source: 'v2ex', enabled: true },
      { source: 'nodeseek', enabled: true },
      { source: 'linuxdo', enabled: false }
    ]).enabledSources;
    const sameSetDifferentOrder = projectContentSourcePreferences([
      { source: 'nodeseek', enabled: true },
      { source: 'linuxdo', enabled: false },
      { source: 'v2ex', enabled: true }
    ]).enabledSources;
    const v2exOnly = projectContentSourcePreferences([
      { source: 'v2ex', enabled: true },
      { source: 'nodeseek', enabled: false }
    ]).enabledSources;
    for (const operation of ['feed', 'categories'] as const) {
      const key = forumQueryKeys[operation];
      const single = () => key(queryPlan('v2ex', operation));
      const before = single();
      const aggregate = (sources: readonly Source[]) => key(aggregateQueryPlan(operation, sources));
      const combined = aggregate(v2exAndNodeSeek);
      const limited = aggregate(v2exOnly);
      expect(combined).toEqual(aggregate(sameSetDifferentOrder));
      expect(combined).not.toEqual(limited);
      expect(single()).toEqual(before);
      expect(limited).not.toEqual(before);
    }
  });

  it('removes only the changed source and aggregate caches', () => {
    const client = testClient();
    const nodeSeekKey = forumQueryKeys.topic(queryPlan('nodeseek', 'topic'), '123');
    const linuxDoKey = forumQueryKeys.topic(queryPlan('linuxdo', 'topic'), '456');
    const aggregateKey = forumQueryKeys.feed(aggregateQueryPlan('feed'));
    client.setQueryData(nodeSeekKey, 'private NodeSeek topic');
    client.setQueryData(linuxDoKey, 'private linux.do topic');
    client.setQueryData(aggregateKey, 'aggregate containing private NodeSeek data');

    resetForumSourceQueries('nodeseek', client);

    expect(client.getQueryData(nodeSeekKey)).toBeUndefined();
    expect(client.getQueryData(aggregateKey)).toBeUndefined();
    expect(client.getQueryData(linuxDoKey)).toBe('private linux.do topic');
  });

  it('never resets stable account snapshots with forum content', () => {
    const sources = ['nodeseek', 'linuxdo', 'yaohuo'] as const;
    for (const changedSource of sources) {
      const client = testClient();
      const snapshots = sources.map((source) => {
        const queryKey = accountQueryKeys.snapshot(source);
        client.setQueryData(queryKey, `${source} logged-in`);
        return { queryKey, source };
      });
      resetForumSourceQueries(changedSource, client);

      for (const { queryKey, source } of snapshots) {
        expect(client.getQueryData(queryKey)).toBe(`${source} logged-in`);
      }
    }
  });

  const staleScenarios = ['owner-lost', 'signal-abort'] as const;
  it.each([
    ...['success', 'failure', ...staleScenarios].map((scenario) => ['static', scenario] as const),
    ...['cursor-advanced', 'retry-failed', 'already-settled', ...staleScenarios].map(
      (scenario) => ['resolver', scenario] as const
    )
  ])('settles in-flight infinite page before recovery (%s:%s)', async (mode, scenario) => {
    type Page = { page: number; label: string; nextPage: number | null };
    const spec = `${mode}:${scenario}`;
    const client = testClient();
    const queryKey = ['infinite-recovery', spec];
    const inFlightPage2 = Promise.withResolvers<Page>();
    const events: string[] = [];
    const onAbort = vi.fn();
    let page2Attempts = 0;
    let owned = true;
    const queryFn = vi.fn(async ({ pageParam, signal }: { pageParam: number; signal: AbortSignal }): Promise<Page> => {
      if (pageParam === 2 && ++page2Attempts === 1) {
        events.push('page-2-start');
        signal.addEventListener('abort', onAbort);
        return inFlightPage2.promise;
      }
      events.push(pageParam === 2 ? 'page-2-recover' : 'page-1-recover');
      return { page: pageParam, label: pageParam === 2 ? 'recovered-page-2' : 'recovered-page-1', nextPage: null };
    });
    const opt = { queryKey, enabled: true, initialPageParam: 1, queryFn, getNextPageParam: (p: Page) => p.nextPage };
    client.setQueryData(queryKey, { pages: [{ page: 1, label: 'initial-page-1', nextPage: 2 }], pageParams: [1] });
    const observer = new InfiniteQueryObserver(client, { ...opt, enabled: false });
    const resolveTarget = vi.fn(({ data, error }: { data?: { pages: Page[] }; error: Error | null }) =>
      scenario === 'already-settled'
        ? ({ kind: 'settled' } as const)
        : data?.pages.at(-1)?.page === 1 && data.pages.at(-1)?.nextPage === 2 && error
          ? ({ kind: 'next', pageParam: 2 } as const)
          : ({ kind: 'first' } as const)
    );
    const controller = new AbortController();
    try {
      const loadMore = observer.fetchNextPage({ cancelRefetch: false });
      expect(client.getQueryState(queryKey)?.fetchStatus).toBe('fetching');
      const target = mode === 'static' ? ({ kind: 'first' } as const) : resolveTarget;
      const recovery = resumeInfiniteQueryPage(client, opt, target, () => owned, controller.signal);
      await Promise.resolve();
      expect(events).toEqual(['page-2-start']);
      expect(resolveTarget).not.toHaveBeenCalled();
      if (scenario === 'signal-abort') {
        controller.abort();
        await expect(recovery).resolves.toEqual({ kind: 'stale' });
        expect(onAbort).not.toHaveBeenCalled();
        inFlightPage2.resolve({ page: 2, label: 'page-2-still-finishes', nextPage: 3 });
        await loadMore;
      } else {
        if (scenario === 'owner-lost') owned = false;
        if (scenario === 'failure' || scenario === 'retry-failed') inFlightPage2.reject(new Error('page-2-failed'));
        else inFlightPage2.resolve({ page: 2, label: 'page-2-ok', nextPage: 3 });
        await loadMore;
        await expect(recovery).resolves.toEqual({ kind: scenario === 'owner-lost' ? 'stale' : 'success' });
      }
      const stale = scenario === 'signal-abort' || scenario === 'owner-lost';
      const settled = scenario === 'already-settled';
      expect(resolveTarget).toHaveBeenCalledTimes(mode === 'resolver' && !stale ? 1 : 0);
      expect(queryFn).toHaveBeenCalledTimes(stale || settled ? 1 : 2);
      if (!stale)
        expect(events).toEqual(
          settled
            ? ['page-2-start']
            : ['page-2-start', scenario === 'retry-failed' ? 'page-2-recover' : 'page-1-recover']
        );
      const labels = client.getQueryData<{ pages: Page[] }>(queryKey)?.pages.map((p) => p.label);
      const ok = settled
        ? ['initial-page-1', 'page-2-ok']
        : scenario === 'retry-failed'
          ? ['initial-page-1', 'recovered-page-2']
          : ['recovered-page-1'];
      const staleLabels = ['initial-page-1', scenario === 'signal-abort' ? 'page-2-still-finishes' : 'page-2-ok'];
      expect(labels).toEqual(stale ? staleLabels : ok);
    } finally {
      inFlightPage2.resolve({ page: 2, label: 'cleanup', nextPage: null });
      observer.destroy();
    }
  });
});
