import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { TopicDetail } from '@/domain/forum/models';
import { isCanceledRequest } from '@/platform/network/errors';
import { retainOpeningRead } from '@/forum/topicViews';
import { getQueryEntry, projectQueryData } from '@/platform/query/queryEntry';
import type { ReadGateway } from '@/sources/readGateway';
import { fillNodeSeekOpeningPolls, fillNodeSeekReplyPolls, indexNodeSeekPolls } from '@/sources/replyContent';
import { updateReplyWindows } from './model/topicReplyViews';
import type { useTopicReplyWindow } from './useTopicReplyWindow';

export function useTopicExtras(
  gateway: Pick<ReadGateway, 'getReadPlan' | 'getTopicExtras'>,
  { detailKey: key, access }: ReturnType<typeof useTopicReplyWindow>['view'],
  pending: TopicDetail['pendingOpening']
) {
  const client = useQueryClient();
  const { topic, replies } = access;
  useEffect(() => {
    if (!pending) return;
    const plan = gateway.getReadPlan(pending.target.source, 'topic');
    if (plan.state === 'blocked' || plan.cacheScope !== topic.cacheScope) return;
    const entry = getQueryEntry<TopicDetail>(client, key);
    if (!entry) return;

    return retainOpeningRead(entry, pending.readId, () => {
      // A replacement takes ownership of just its ID. The first response can
      // still hydrate siblings even if it arrives after the replacement.
      const owners = new Map<string, AbortController>();
      const load = async (target: typeof pending.target) => {
        const request = new AbortController();
        const ids = target.source === 'nodeseek' ? target.pollIds : [target.id];
        for (const id of ids) owners.set(id, request);
        const result = await gateway.getTopicExtras(target, request.signal, { plan }).catch((error) => {
          if (isCanceledRequest(error)) return undefined;
          return null;
        });
        const accepted = ids.filter((id) => owners.get(id) === request);
        if (!accepted.length || request.signal.aborted) return;
        for (const id of accepted) owners.delete(id);
        if (result === undefined || entry !== getQueryEntry(client, key) || entry.state.fetchStatus !== 'idle') return;
        const detail = entry.state.data;
        const current = detail?.pendingOpening?.target;
        if (detail?.pendingOpening?.readId !== pending.readId || !current) return;

        let next = detail;
        if (result?.source === 'yaohuo' && result.favorite && detail.bookmarked === undefined) {
          next = { ...detail, ...result.favorite };
        }
        if (result?.source === 'nodeseek' && result.polls && current.source === 'nodeseek') {
          const polls = indexNodeSeekPolls(
            result.polls,
            accepted.filter((id) => current.pollIds.includes(id))
          );
          next = fillNodeSeekOpeningPolls(detail, polls);
          updateReplyWindows(client, { detailKey: key, repliesReadPlanScope: replies.cacheScope }, (items) =>
            fillNodeSeekReplyPolls(items, polls)
          );
        }
        if (!owners.size) {
          const { pendingOpening: _, ...settled } = next;
          next = settled;
        }
        projectQueryData<TopicDetail>(client, key, (latest) => (latest === detail ? next : latest));
      };
      void load(pending.target);
      return {
        confirm(id) {
          if (pending.target.source !== 'nodeseek' || entry.state.data?.pendingOpening?.readId !== pending.readId)
            return;
          const previous = owners.get(id);
          if (!previous) return;
          void load({ source: 'nodeseek', pollIds: [id] });
          if (![...owners.values()].includes(previous)) previous.abort();
        },
        stop() {
          for (const request of new Set(owners.values())) request.abort();
          owners.clear();
        }
      };
    });
  }, [client, gateway, key, pending, topic.cacheScope, replies.cacheScope]);
}
