import { describe, expect, it, vi } from 'vitest';
import { onlineManager, QueryObserver } from '@tanstack/react-query';
import { accountQueryKeys, createAppQueryClient, forumQueryKeys } from '@/platform/query/serverState';
import { resumeExactQuery } from '@/platform/query/useFirstPageInfiniteQuery';
import { initialForumSessionEpochs } from '@/platform/query/sessionEpochs';
import { canonicalEnabledSourcesKey } from '@/domain/reader/contentSourcePreferences';
import { resetForumSourceQueries } from '@/features/account/sessionQueryOwnership';

describe('forum server state', () => {
  it('lets a later cache refetch use the saved transport after the recovery owner leaves', async () => {
    const client = createAppQueryClient();
    const queryKey = ['recovered-cache'];
    const owner = new AbortController();
    const queryFn = vi.fn<() => Promise<string>>().mockResolvedValueOnce('recovered').mockResolvedValueOnce('fresh');
    try {
      await expect(resumeExactQuery(client, { queryKey, queryFn }, () => true, owner.signal)).resolves.toEqual({
        kind: 'success'
      });
      owner.abort();
      await client.refetchQueries({ queryKey, exact: true });
      expect(client.getQueryData(queryKey)).toBe('fresh');
    } finally {
      client.clear();
    }
  });

  it('cancels an offline recovery after invalidation changes the cached state', async () => {
    const client = createAppQueryClient();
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
      client.clear();
    }
  });

  it('leaves a new fetch running when the completed recovery is canceled by a cache listener', async () => {
    const client = createAppQueryClient();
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
      client.clear();
    }
  });

  it('does not adopt a replacement started by the synchronous offline-pause notification', async () => {
    const client = createAppQueryClient();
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
      client.clear();
    }
  });

  it('does not credit a replacement refetch to the recovery it superseded', async () => {
    const client = createAppQueryClient();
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
      client.clear();
    }
  });

  it('keeps the request identity when a query function starts a replacement before returning', async () => {
    const client = createAppQueryClient();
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
      client.clear();
    }
  });

  it('deduplicates concurrent reads and keeps the successful value for the same structured key', async () => {
    const client = createAppQueryClient();
    const pending = Promise.withResolvers<string>();
    const queryFn = vi.fn(() => pending.promise);
    const queryKey = forumQueryKeys.topic({
      source: 'nodeseek',
      topicId: '123',
      scope: initialForumSessionEpochs
    });

    const first = client.query({ queryKey, queryFn });
    const second = client.query({ queryKey, queryFn });
    pending.resolve('topic');

    await expect(Promise.all([first, second])).resolves.toEqual(['topic', 'topic']);
    await expect(client.query({ queryKey, queryFn })).resolves.toBe('topic');
    expect(queryFn).toHaveBeenCalledTimes(1);
  });

  it('does not retry failed reads', async () => {
    const client = createAppQueryClient();
    const queryFn = vi.fn(async () => {
      throw new Error('offline');
    });

    await expect(
      client.query({
        queryKey: forumQueryKeys.feed({ source: 'all', scope: initialForumSessionEpochs }),
        queryFn
      })
    ).rejects.toThrow('offline');
    expect(queryFn).toHaveBeenCalledTimes(1);
  });

  it('scopes feed caches by source, category, and filter', () => {
    const latest = forumQueryKeys.feed({
      feedFilter: 'latest',
      scope: initialForumSessionEpochs,
      source: 'linuxdo'
    });

    expect(latest).not.toEqual(
      forumQueryKeys.feed({ feedFilter: 'hot', scope: initialForumSessionEpochs, source: 'linuxdo' })
    );
    expect(latest).not.toEqual(
      forumQueryKeys.feed({
        category: '开发',
        feedFilter: 'latest',
        scope: initialForumSessionEpochs,
        source: 'linuxdo'
      })
    );
  });

  it('never shares partial reply caches between traversal orders', () => {
    const topicKey = forumQueryKeys.topic({
      source: 'nodeseek',
      topicId: '123',
      scope: initialForumSessionEpochs
    });

    expect(forumQueryKeys.replies(topicKey, 'oldest')).not.toEqual(forumQueryKeys.replies(topicKey, 'newest'));
    expect(forumQueryKeys.replies(topicKey, 'newest')).toEqual([...topicKey, 'replies', { order: 'newest' }]);
  });

  it('separates username resolution from the canonical user profile key', () => {
    const resolution = forumQueryKeys.userResolution({
      scope: initialForumSessionEpochs,
      username: 'lcy0828'
    });
    const profile = forumQueryKeys.user({
      scope: initialForumSessionEpochs,
      source: 'nodeseek',
      userId: '23042'
    });

    expect(resolution).toEqual(['forum', 'nodeseek', 'user-resolution', { sessionEpoch: 0, username: 'lcy0828' }]);
    expect(profile).toEqual(['forum', 'nodeseek', 'user', { sessionEpoch: 0, userId: '23042' }]);
  });

  it('isolates public and authenticated direct and aggregate read caches', () => {
    const topic = (readPlanScope: string) =>
      forumQueryKeys.topic({
        readPlanScope,
        source: 'linuxdo',
        topicId: '42',
        scope: initialForumSessionEpochs
      });
    const reply = (readPlanScope: string) =>
      forumQueryKeys.reply({
        postNumber: 7,
        readPlanScope,
        source: 'linuxdo',
        topicId: '42',
        scope: initialForumSessionEpochs
      });
    const user = (readPlanScope: string) =>
      forumQueryKeys.user({
        readPlanScope,
        source: 'linuxdo',
        userId: '7',
        scope: initialForumSessionEpochs
      });
    const resolution = (readPlanScope: string) =>
      forumQueryKeys.userResolution({ readPlanScope, scope: initialForumSessionEpochs, username: 'alice' });
    const search = (readPlanScope: string) =>
      forumQueryKeys.search({
        lane: 'pages',
        query: 'codex',
        readPlanScope,
        scope: initialForumSessionEpochs,
        sort: 'relevance',
        source: 'nodeseek'
      });
    const feed = (readPlanScope: string) =>
      forumQueryKeys.feed({ readPlanScope, scope: initialForumSessionEpochs, source: 'all' });
    const categories = (readPlanScope: string) =>
      forumQueryKeys.categories('all', initialForumSessionEpochs, undefined, readPlanScope);

    for (const key of [topic, reply, user, resolution, search, feed, categories]) {
      expect(key('public:omit')).not.toEqual(key('authenticated:4'));
      expect(JSON.stringify(key('public:omit'))).not.toMatch(/cookie|token/i);
    }
    expect(forumQueryKeys.replies(topic('public:omit'), 'oldest')).not.toEqual(
      forumQueryKeys.replies(topic('authenticated:4'), 'oldest')
    );
    expect(forumQueryKeys.replies(topic('public:omit'), 'oldest', 'public:omit')).not.toEqual(
      forumQueryKeys.replies(topic('public:omit'), 'oldest', 'authenticated:4')
    );
  });

  it('scopes all feed and categories keys by canonical enabled sources without changing single-source keys', () => {
    const v2exAndNodeSeek = canonicalEnabledSourcesKey([
      { source: 'v2ex', enabled: true },
      { source: 'nodeseek', enabled: true },
      { source: 'linuxdo', enabled: false }
    ]);
    const sameSetDifferentOrder = canonicalEnabledSourcesKey([
      { source: 'nodeseek', enabled: true },
      { source: 'linuxdo', enabled: false },
      { source: 'v2ex', enabled: true }
    ]);
    const v2exOnly = canonicalEnabledSourcesKey([
      { source: 'v2ex', enabled: true },
      { source: 'nodeseek', enabled: false }
    ]);
    const feed = (enabledSourcesKey: string) =>
      forumQueryKeys.feed({ enabledSourcesKey, scope: initialForumSessionEpochs, source: 'all' });
    const categories = (enabledSourcesKey: string) =>
      forumQueryKeys.categories('all', initialForumSessionEpochs, enabledSourcesKey);

    expect(feed(v2exAndNodeSeek)).toEqual(feed(sameSetDifferentOrder));
    expect(categories(v2exAndNodeSeek)).toEqual(categories(sameSetDifferentOrder));
    expect(feed(v2exAndNodeSeek)).not.toEqual(feed(v2exOnly));
    expect(categories(v2exAndNodeSeek)).not.toEqual(categories(v2exOnly));
    expect(
      forumQueryKeys.feed({ enabledSourcesKey: v2exAndNodeSeek, scope: initialForumSessionEpochs, source: 'v2ex' })
    ).toEqual(forumQueryKeys.feed({ enabledSourcesKey: v2exOnly, scope: initialForumSessionEpochs, source: 'v2ex' }));
    expect(forumQueryKeys.categories('v2ex', initialForumSessionEpochs, v2exAndNodeSeek)).toEqual(
      forumQueryKeys.categories('v2ex', initialForumSessionEpochs, v2exOnly)
    );
  });

  it('removes only the changed source and aggregate caches', () => {
    const client = createAppQueryClient();
    const nodeSeekKey = forumQueryKeys.topic({ source: 'nodeseek', topicId: '123', scope: initialForumSessionEpochs });
    const linuxDoKey = forumQueryKeys.topic({ source: 'linuxdo', topicId: '456', scope: initialForumSessionEpochs });
    const aggregateKey = forumQueryKeys.feed({ source: 'all', scope: initialForumSessionEpochs });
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
      const client = createAppQueryClient();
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
});
