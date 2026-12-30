import { QueryClient } from '@tanstack/react-query';
import type { Source } from '@/domain/forum/models';
import { aggregateForumReadPlan } from '@/domain/forum/readPlan';
import { createFeedPageReads } from '@/sources/feedPageReads';
import { createDiscourseReadingRuntime } from '../../src/sources/discourseReadingRuntime';
import type { FeedReadGateway } from '@/sources/readGateway';

export function aggregateFeedContext(gateway: Pick<FeedReadGateway, 'getReadPlan'>, sources: readonly Source[]) {
  return {
    plan: aggregateForumReadPlan(
      'feed',
      sources.map((site) => gateway.getReadPlan(site, 'feed'))
    ),
    pageReads: createFeedPageReads()
  };
}

export const inactiveNewTopics: Pick<FeedReadGateway, 'watchLinuxDoNewTopics' | 'getLinuxDoNewTopics'> = {
  watchLinuxDoNewTopics: () => undefined,
  getLinuxDoNewTopics: async () => {
    throw new Error('New topics are inactive');
  }
};

export function inactiveReading() {
  return createDiscourseReadingRuntime({
    queryClient: new QueryClient(),
    scope: () => null,
    send: async () => {
      throw new Error('Reading is inactive');
    },
    onVerificationRequired: () => {
      throw new Error('Reading is inactive');
    }
  });
}

export function inactiveReadingDependencies() {
  return {
    reading: inactiveReading(),
    linuxDoUserAgent: () => '',
    onSessionExpired: () => undefined,
    requestAccountRecheck: () => undefined,
    pendingLinuxDoReadRecheck: () => undefined
  };
}
