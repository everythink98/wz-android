import { useEffect } from 'react';
import { useQueryClient, type QueryKey } from '@tanstack/react-query';
import type { TopicDetail } from '@/domain/forum/models';
import { isCanceledRequest } from '@/platform/network/errors';
import { projectQueryData } from '@/platform/query/queryEntry';
import type { ReadGateway } from '@/sources/readGateway';
import { fillNodeSeekOpeningPolls, fillNodeSeekReplyPolls, indexNodeSeekPolls } from '@/sources/replyContent';
import { updateReplyWindows } from './model/topicReplyViews';

export function useTopicExtras(
  gateway: Pick<ReadGateway, 'getReadPlan' | 'getTopicExtras'>,
  key: QueryKey,
  scope: string,
  pending: TopicDetail['pendingOpening']
) {
  const client = useQueryClient();
  useEffect(() => {
    if (!pending) return;
    const plan = gateway.getReadPlan(pending.source, 'topic');
    if (plan.state === 'blocked' || plan.cacheScope !== scope) return;
    const request = new AbortController();
    const load = async () => {
      const result = await gateway.getTopicExtras(pending, request.signal, { plan }).catch((error) => {
        if (isCanceledRequest(error)) return undefined;
        return null;
      });
      const state = client.getQueryState<TopicDetail>(key);
      const detail = state?.data;
      if (
        request.signal.aborted ||
        result === undefined ||
        !detail ||
        state.fetchStatus !== 'idle' ||
        detail.pendingOpening !== pending
      )
        return;

      const { pendingOpening, ...current } = detail;
      let next = current;
      if (result?.source === 'yaohuo' && result.favorite && current.bookmarked === undefined) {
        next = { ...current, ...result.favorite };
      }
      if (result?.source === 'nodeseek' && result.polls && pendingOpening.source === 'nodeseek') {
        const polls = indexNodeSeekPolls(result.polls, pendingOpening.pollIds);
        next = fillNodeSeekOpeningPolls(current, polls);
        // Shared votes can also appear in already mounted oldest/newest reply windows.
        updateReplyWindows(client, { detailKey: key, repliesReadPlanScope: scope }, (items) =>
          fillNodeSeekReplyPolls(items, polls)
        );
      }
      projectQueryData<TopicDetail>(client, key, (latest) => (latest === detail ? next : latest));
    };
    void load();
    return () => request.abort();
  }, [client, gateway, key, pending, scope]);
}
