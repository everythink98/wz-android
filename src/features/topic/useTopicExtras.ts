import { useEffect } from 'react';
import { useQueryClient, type QueryKey } from '@tanstack/react-query';
import type { TopicDetail } from '@/domain/forum/models';
import { isCanceledRequest } from '@/platform/network/errors';
import { markQueryStale } from '@/platform/query/queryEntry';
import { forumReplyWindowKeys } from '@/platform/query/serverState';
import type { ReadGateway } from '@/sources/readGateway';
import { fillNodeSeekOpeningPolls, fillNodeSeekReplyPolls, indexNodeSeekPolls } from '@/sources/replyContent';
import { updateConfirmedReplyCaches } from './actions/actionHelpers';

export function useTopicExtras(
  gateway: ReadGateway,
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
        updateConfirmedReplyCaches(client, forumReplyWindowKeys(client, key, scope), (items) =>
          fillNodeSeekReplyPolls(items, polls)
        );
      }
      client.setQueryData(key, next, { updatedAt: state.dataUpdatedAt });
      // A reply page updates the totals and marks the opening stale for the next visit.
      if (state.isInvalidated) markQueryStale(client, key);
    };
    void load();
    return () => request.abort();
  }, [client, gateway, key, pending, scope]);
}
