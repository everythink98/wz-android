import { describe, expect, it, jest } from '@jest/globals';
import { waitFor } from '@testing-library/react-native';
import { createTopicEntryPrefetch } from '@/features/topic/model/topicEntryQuery';
import { appQueryClient, forumQueryKeys } from '@/platform/query/serverState';
import { initialForumSessionEpochs } from '@/platform/query/sessionEpochs';
import { createSessionReadPlan } from '../sessionReadPlan';
import { firstTopic, renderTopicController, setupTopicReads } from './topicReadFixture';

describe('NodeSeek topic entry after a failed prefetch', () => {
  setupTopicReads();

  it.each([
    { routeKey: 'prefetched', reads: 1 },
    { routeKey: 'new-route', reads: 2 }
  ])('uses the failed visit only on the admitted route ($routeKey)', async ({ routeKey, reads }) => {
    const getReadPlan = createSessionReadPlan({
      getIdentityBarriers: () => [],
      getSessionEpochs: () => initialForumSessionEpochs,
      getSourceEnabled: () => true
    });
    const getTopic = jest.fn(async () => {
      throw new Error('暂时离线');
    });
    const readGateway = { getReadPlan, getTopic };
    const entryPrefetch = createTopicEntryPrefetch(appQueryClient);
    const queryKey = forumQueryKeys.topic(getReadPlan(firstTopic.source, 'topic'), firstTopic.id);
    entryPrefetch.start({ routeKey: 'prefetched', topic: firstTopic, readGateway });
    await waitFor(() => expect(appQueryClient.getQueryState(queryKey)?.status).toBe('error'));
    expect(getTopic).toHaveBeenCalledTimes(1);

    const hook = await renderTopicController({ topic: firstTopic, readGateway, entryPrefetch, routeKey });
    await waitFor(() => {
      expect(hook.result.current.controller.topicBusy).toBe(false);
      expect(hook.result.current.controller.topicError).toBeTruthy();
    });
    expect(getTopic).toHaveBeenCalledTimes(reads);
  });
});
