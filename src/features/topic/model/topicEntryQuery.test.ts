import { hashKey, onlineManager, QueryObserver } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import type { ForumReadPlan } from '@/domain/forum/readPlan';
import type { Topic } from '@/domain/forum/models';
import { initialForumSessionEpochs } from '@/platform/query/sessionEpochs';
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
  transport: 'managed-session',
  cacheScope: 'authenticated:0'
};
const sessionEpochs = initialForumSessionEpochs;
const queryKey = forumQueryKeys.topic({
  source: topic.source,
  topicId: topic.id,
  scope: sessionEpochs,
  readPlanScope: plan.cacheScope
});

describe('topic entry prefetch', () => {
  it('does not adopt a replacement started during the initial prefetch dispatch', async () => {
    const client = createAppQueryClient();
    const prefetch = createTopicEntryPrefetch(client);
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
      prefetch.start({ routeKey: 'entry', topic, sessionEpochs, readGateway });
      prefetch.discardRemoved(() => false);
      expect(client.getQueryState(queryKey)?.fetchStatus).toBe('fetching');
      next.resolve('replacement');
      await expect(replacement).resolves.toBe('replacement');
    } finally {
      next.resolve('replacement');
      await replacement?.catch(() => undefined);
      client.clear();
    }
  });

  it.each(['already paused', 'started after prefetch'] as const)(
    'keeps an independent fetch for the same topic when it was %s',
    async (when) => {
      const client = createAppQueryClient();
      const prefetch = createTopicEntryPrefetch(client);
      const wasOnline = onlineManager.isOnline();
      const independent = Promise.withResolvers<string>();
      const queryFn = vi.fn(() => independent.promise);
      const readGateway = {
        getReadPlan: () => plan,
        getTopic: vi.fn(async () => {
          throw new Error('offline');
        })
      };
      const start = () => prefetch.start({ routeKey: 'entry', topic, sessionEpochs, readGateway });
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
        client.clear();
      }
    }
  );

  it('records one visit and leaves a fast failure for the admitted observer to display', async () => {
    const client = createAppQueryClient();
    const prefetch = createTopicEntryPrefetch(client);
    const readGateway = {
      getReadPlan: () => plan,
      getTopic: vi.fn(async () => {
        throw new Error('Fixture failed');
      })
    };
    try {
      prefetch.start({ routeKey: 'topic-entry', topic, sessionEpochs, readGateway });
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
    } finally {
      client.clear();
    }
  });

  it('checks the new route tree when aborting an abandoned read synchronously opens the next route', () => {
    const client = createAppQueryClient();
    const prefetch = createTopicEntryPrefetch(client);
    const active = new Set<string>();
    const signals: AbortSignal[] = [];
    const readGateway = {
      getReadPlan: () => plan,
      getTopic: ({ signal }: { signal?: AbortSignal }) => {
        if (!signal) throw new Error('Expected a cancellable read');
        signals.push(signal);
        return new Promise<never>((_, reject) =>
          signal.addEventListener(
            'abort',
            () => {
              if (signal === signals[0]) active.add('second');
              reject(signal.reason);
            },
            { once: true }
          )
        );
      }
    };
    try {
      prefetch.start({ routeKey: 'first', topic, sessionEpochs, readGateway });
      prefetch.start({ routeKey: 'second', topic: { ...topic, id: '456' }, sessionEpochs, readGateway });
      prefetch.discardRemoved(
        (key) => active.has(key),
        () => new Set(active)
      );
      expect(signals.map((signal) => signal.aborted)).toEqual([true, false]);
      prefetch.discardRemoved(() => false);
      expect(signals[1].aborted).toBe(true);
    } finally {
      client.clear();
    }
  });

  it('aborts its transport only after the last staged entry for the same query leaves', async () => {
    const client = createAppQueryClient();
    const prefetch = createTopicEntryPrefetch(client);
    let transportSignal: AbortSignal | undefined;
    const readGateway = {
      getReadPlan: () => plan,
      getTopic: vi.fn(({ signal }: { signal?: AbortSignal }) => {
        transportSignal = signal;
        return new Promise<never>((_, reject) =>
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
        );
      })
    };
    try {
      prefetch.start({ routeKey: 'first', topic, sessionEpochs, readGateway });
      prefetch.start({ routeKey: 'second', topic, sessionEpochs, readGateway });
      expect(readGateway.getTopic).toHaveBeenCalledTimes(1);
      prefetch.discardRemoved((key) => key === 'second');
      expect(transportSignal?.aborted).toBe(false);
      prefetch.discardRemoved(() => false);
      await vi.waitFor(() => expect(transportSignal?.aborted).toBe(true));
    } finally {
      client.clear();
    }
  });
});
