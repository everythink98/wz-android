import { hashKey, type QueryClient, type QueryFunctionContext } from '@tanstack/react-query';
import { topicKey } from '@/domain/forum/entityKeys';
import type { Topic, TopicDetail } from '@/domain/forum/models';
import { topicWithAuthorFallback } from '@/domain/forum/userNavigation';
import { beginDiagnosticTrace, finishDiagnosticTrace, markDiagnosticStage } from '@/platform/diagnostics/diagnostics';
import { diagnosticRef, normalizeDiagnosticReason } from '@/platform/diagnostics/diagnosticPolicy';
import { assertTopicContent } from '@/forum/topicViews';
import { isCanceledRequest } from '@/platform/network/errors';
import { captureDiscoursePolicyRead } from '@/forum/discoursePolicyCache';
import { forumQueryKeys } from '@/platform/query/serverState';
import type { ReadGateway } from '@/sources/readGateway';
import { createTopicEntryVisit, topicEntryVisibility, type TopicEntryVisit } from './topicEntryVisit';

export function checkedTopic<T extends TopicDetail>(loaded: T, topic: Topic, refreshing = false) {
  assertTopicContent(loaded, refreshing);
  return topicWithAuthorFallback(loaded, topic) || loaded;
}

export function topicEntryQuery(
  queryClient: QueryClient,
  readGateway: Pick<ReadGateway, 'getTopic'>,
  topic: Topic,
  topicReadPlan: ReturnType<ReadGateway['getReadPlan']>,
  linuxDoIdentityKey?: string
) {
  const queryKey = forumQueryKeys.topic(topicReadPlan, topic.id, topic.isPrivateMessage);
  const prior = queryClient.getQueryData<TopicDetail>(queryKey);
  const ordinaryLinuxDoTopic = topic.source === 'linuxdo' && topicEntryVisibility(topic, prior).kind !== 'private';
  const policyAccount =
    topic.source === 'linuxdo' &&
    linuxDoIdentityKey &&
    topicReadPlan.state === 'ready' &&
    topicReadPlan.lane === 'authenticated'
      ? { identityKey: linuxDoIdentityKey, sessionEpoch: topicReadPlan.sessionEpoch }
      : undefined;
  const read =
    (entryVisit: TopicEntryVisit) =>
    async ({ signal }: QueryFunctionContext) => {
      const observePolicy = policyAccount
        ? captureDiscoursePolicyRead(queryClient, policyAccount, topic.id)
        : undefined;
      const trackVisit = ordinaryLinuxDoTopic && entryVisit.claimVisit(signal, 'detail');
      const trace = beginDiagnosticTrace('topic', 'open', {
        source: topic.source,
        topicRef: diagnosticRef('topic', topicKey(topic))
      });
      try {
        const loaded = await readGateway.getTopic(
          {
            source: topic.source,
            id: topic.id,
            topic,
            trackVisit,
            pendingReplyDeletions: queryClient.getQueryData<TopicDetail>(queryKey)?.pendingReplyDeletions,
            deferTopicExtras: true,
            signal,
            timeoutMs: topic.source === 'nodeseek' || topic.source === 'linuxdo' ? 30000 : undefined
          },
          { plan: topicReadPlan, trace }
        );
        const detail = checkedTopic(loaded, topic);
        const fields = {
          itemCount: detail.replies?.length || 0,
          hasContent: Boolean(detail.contentHtml?.trim())
        };
        markDiagnosticStage(trace, 'apply', fields);
        finishDiagnosticTrace(trace, 'success', fields);
        entryVisit.settleRequest(signal);
        return !signal.aborted && observePolicy
          ? { ...observePolicy(detail), replies: detail.replies.map(observePolicy) }
          : detail;
      } catch (error) {
        if (!isCanceledRequest(error)) entryVisit.settleRequest(signal);
        finishDiagnosticTrace(trace, signal.aborted ? 'canceled' : 'failure', {
          source: topic.source,
          reason: signal.aborted ? 'canceled' : normalizeDiagnosticReason(error)
        });
        throw error;
      }
    };
  return { queryKey, ordinaryLinuxDoTopic, read };
}

type Admission = {
  cacheKey: string;
  visit: TopicEntryVisit;
};

export function createTopicEntryPrefetch(queryClient: QueryClient) {
  const pending = new Map<string, Admission>();
  const startedFetches = new WeakSet<Promise<unknown>>();
  const cache = queryClient.getQueryCache();
  function cancelableFetch(key: string) {
    const query = cache.get(key);
    if (!query?.promise || !startedFetches.has(query.promise) || query.getObserversCount()) return;
    for (const entry of pending.values()) if (entry.cacheKey === key) return;
    return query;
  }
  return {
    start({
      routeKey,
      topic,
      readGateway,
      linuxDoIdentityKey
    }: {
      routeKey: string;
      topic: Topic;
      readGateway: Pick<ReadGateway, 'getReadPlan' | 'getTopic'>;
      linuxDoIdentityKey?: string;
    }) {
      if (pending.has(routeKey)) return;
      const topicReadPlan = readGateway.getReadPlan(topic.source, 'topic');
      if (topicReadPlan.state === 'blocked') return;
      const definition = topicEntryQuery(queryClient, readGateway, topic, topicReadPlan, linuxDoIdentityKey);
      const { queryKey } = definition;
      const cacheKey = queryClient.defaultQueryOptions({ queryKey }).queryHash;
      const before = cache.get<TopicDetail>(cacheKey);
      const state = before?.state;
      if (state?.data && !state.isInvalidated) return;
      const visit = createTopicEntryVisit(hashKey(queryKey), Boolean(state?.data));
      pending.set(routeKey, { cacheKey, visit });
      const read = definition.read(visit);
      let admitting = true;
      const queryFn: typeof read = (context) => {
        if (admitting) {
          admitting = false;
          const fetch = cache.get(cacheKey)?.promise;
          if (fetch) startedFetches.add(fetch);
        }
        return read(context);
      };
      void queryClient.prefetchQuery({ queryKey, queryFn });
      if (admitting) {
        admitting = false;
        // An offline fetch has no transport callback yet. A joined fetch keeps its own query function.
        const paused = cache.get(cacheKey);
        if (paused?.state.fetchStatus === 'paused' && paused.options.queryFn === queryFn && paused.promise)
          startedFetches.add(paused.promise);
      }
    },
    getVisit(routeKey: string, queryHash: string) {
      const entry = pending.get(routeKey);
      return entry?.visit.key === queryHash ? entry.visit : undefined;
    },
    discardRemoved(hasRoute: (routeKey: string) => boolean, readRoutes?: () => ReadonlySet<string>) {
      let routes = pending.size > 1 ? readRoutes?.() : undefined;
      for (const [routeKey, entry] of pending) {
        if (routes?.has(routeKey) ?? hasRoute(routeKey)) continue;
        pending.delete(routeKey);
        const query = cancelableFetch(entry.cacheKey);
        if (!query) continue;
        // Aborting a query can synchronously navigate before we inspect the next entry.
        routes = undefined;
        void query.cancel({ revert: true });
      }
    }
  };
}

export type TopicEntryPrefetch = ReturnType<typeof createTopicEntryPrefetch>;
