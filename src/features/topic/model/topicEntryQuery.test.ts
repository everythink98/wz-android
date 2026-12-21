import { hashKey, onlineManager, QueryObserver } from '@tanstack/react-query';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import type { ForumReadPlan } from '@/domain/forum/readPlan';
import type { Topic } from '@/domain/forum/models';
import { createAppQueryClient, forumQueryKeys } from '@/platform/query/serverState';
import { createTopicEntryPrefetch } from './topicEntryQuery';
import { createTestTopic } from '../../../../tests/helpers/topicFixtures';

const topic: Topic = createTestTopic('linuxdo', '123', {
  title: 'Fixture',
  author: 'fixture',
  createdAt: '2026-01-01T00:00:00Z',
  url: 'https://linux.do/t/topic/123'
});
const plan: ForumReadPlan = {
  source: 'linuxdo',
  operation: 'topic',
  state: 'ready',
  lane: 'authenticated',
  sessionEpoch: 0,
  transport: 'managed-session',
  cacheScope: 'authenticated:0'
};
const queryKey = forumQueryKeys.topic(plan, topic.id);

function openPrefetch() {
  const client = createAppQueryClient();
  onTestFinished(() => client.clear());
  return { client, prefetch: createTopicEntryPrefetch(client) };
}

function failedGateway(message: string) {
  return {
    getReadPlan: () => plan,
    getTopic: vi.fn(async () => {
      throw new Error(message);
    })
  };
}

function pendingGateway(onAbort?: (signal: AbortSignal) => void) {
  const signals: AbortSignal[] = [];
  const getTopic = vi.fn(({ signal }: { signal?: AbortSignal }) => {
    if (!signal) throw new Error('Expected a cancellable read');
    signals.push(signal);
    return new Promise<never>((_, reject) =>
      signal.addEventListener(
        'abort',
        () => {
          onAbort?.(signal);
          reject(signal.reason);
        },
        { once: true }
      )
    );
  });
  return { signals, readGateway: { getReadPlan: () => plan, getTopic } };
}

describe('topic entry prefetch', () => {
  it('does not adopt a replacement started during the initial prefetch dispatch', async () => {
    const { client, prefetch } = openPrefetch();
    const next = Promise.withResolvers<string>();
    let replacement: Promise<string> | undefined;
    const readGateway = {
      getReadPlan: () => plan,
      getTopic: async () => {
        void client.cancelQueries({ queryKey, exact: true });
        replacement = client.fetchQuery({ queryKey, queryFn: () => next.promise });
        throw new Error('first read closed');
      }
    };
    try {
      prefetch.start({ routeKey: 'entry', topic, readGateway });
      prefetch.discardRemoved(() => false);
      expect(client.getQueryState(queryKey)?.fetchStatus).toBe('fetching');
      next.resolve('replacement');
      await expect(replacement).resolves.toBe('replacement');
    } finally {
      next.resolve('replacement');
      await replacement?.catch(() => undefined);
    }
  });

  it.each(['already paused', 'started after prefetch'] as const)(
    'keeps an independent fetch for the same topic when it was %s',
    async (when) => {
      const { client, prefetch } = openPrefetch();
      const wasOnline = onlineManager.isOnline();
      const independent = Promise.withResolvers<string>();
      const queryFn = vi.fn(() => independent.promise);
      const readGateway = failedGateway('offline');
      const start = () => prefetch.start({ routeKey: 'entry', topic, readGateway });
      let read: Promise<string> | undefined;
      try {
        if (when === 'already paused') {
          onlineManager.setOnline(false);
          read = client.fetchQuery({ queryKey, queryFn });
          start();
          expect(readGateway.getTopic).not.toHaveBeenCalled();
        } else {
          start();
          await vi.waitFor(() => expect(client.getQueryState(queryKey)?.status).toBe('error'));
          read = client.fetchQuery({ queryKey, queryFn });
        }
        prefetch.discardRemoved(() => false);
        expect(client.getQueryState(queryKey)?.fetchStatus).toBe(when === 'already paused' ? 'paused' : 'fetching');
        independent.resolve('independent');
        onlineManager.setOnline(true);
        client.getQueryCache().onOnline();
        await expect(read).resolves.toBe('independent');
      } finally {
        independent.resolve('independent');
        await client.cancelQueries({ queryKey });
        await read?.catch(() => undefined);
        onlineManager.setOnline(wasOnline);
      }
    }
  );

  it('records one visit and leaves a fast failure for the admitted observer to display', async () => {
    const { client, prefetch } = openPrefetch();
    const readGateway = failedGateway('Fixture failed');
    prefetch.start({ routeKey: 'topic-entry', topic, readGateway });
    await vi.waitFor(() => expect(client.getQueryState(queryKey)?.status).toBe('error'));
    expect(readGateway.getTopic).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: topic.id, trackVisit: true }),
      expect.objectContaining({ plan })
    );
    const visit = prefetch.getVisit('topic-entry', hashKey(queryKey));
    expect(visit?.settled).toBe(true);
    expect(prefetch.getVisit('topic-entry', 'different-permission')).toBeUndefined();
    const observer = new QueryObserver(client, {
      queryKey,
      queryFn: readGateway.getTopic,
      retryOnMount: visit ? false : undefined
    });
    const unsubscribe = observer.subscribe(() => undefined);
    expect(observer.getCurrentResult().status).toBe('error');
    expect(readGateway.getTopic).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it('checks the new route tree when aborting an abandoned read synchronously opens the next route', () => {
    const { prefetch } = openPrefetch();
    const active = new Set<string>();
    const { signals, readGateway } = pendingGateway((signal) => {
      if (signal === signals[0]) active.add('second');
    });
    prefetch.start({ routeKey: 'first', topic, readGateway });
    prefetch.start({ routeKey: 'second', topic: { ...topic, id: '456' }, readGateway });
    prefetch.discardRemoved(
      (key) => active.has(key),
      () => new Set(active)
    );
    expect(signals.map((signal) => signal.aborted)).toEqual([true, false]);
    prefetch.discardRemoved(() => false);
    expect(signals[1].aborted).toBe(true);
  });

  it('aborts its transport only after the last staged entry for the same query leaves', async () => {
    const { prefetch } = openPrefetch();
    const { signals, readGateway } = pendingGateway();
    prefetch.start({ routeKey: 'first', topic, readGateway });
    prefetch.start({ routeKey: 'second', topic, readGateway });
    expect(readGateway.getTopic).toHaveBeenCalledTimes(1);
    prefetch.discardRemoved((key) => key === 'second');
    expect(signals[0]?.aborted).toBe(false);
    prefetch.discardRemoved(() => false);
    await vi.waitFor(() => expect(signals[0]?.aborted).toBe(true));
  });
});
