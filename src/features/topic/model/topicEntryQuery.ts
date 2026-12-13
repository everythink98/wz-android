import { hashKey, type QueryClient, type QueryFunctionContext } from '@tanstack/react-query';
import type { Topic, TopicDetail } from '@/domain/forum/models';
import { topicWithAuthorFallback } from '@/domain/forum/userNavigation';
import { beginDiagnosticTrace, finishDiagnosticTrace, markDiagnosticStage } from '@/platform/diagnostics/diagnostics';
import { diagnosticRef, normalizeDiagnosticReason } from '@/platform/diagnostics/diagnosticPolicy';
import { sourceDiagnosticSummary } from '@/platform/diagnostics/sourceDiagnosticSummary';
import { isCanceledRequest } from '@/platform/network/errors';
import { captureDiscoursePolicyRead } from '@/platform/query/discoursePolicyCache';
import { forumQueryKeys } from '@/platform/query/serverState';
import type { ForumSessionEpochs } from '@/platform/query/sessionEpochs';
import type { ReadGateway } from '@/sources/readGateway';
import { createTopicEntryVisit, type TopicEntryVisit } from './topicEntryVisit';

type PolicyAccount = Parameters<typeof captureDiscoursePolicyRead>[1];

export function createTopicEntryRead({
  entryVisit,
  ordinaryLinuxDoTopic,
  policyAccount,
  queryClient,
  readGateway,
  topic,
  topicReadPlan
}: {
  entryVisit: TopicEntryVisit;
  ordinaryLinuxDoTopic: boolean;
  policyAccount?: PolicyAccount;
  queryClient: QueryClient;
  readGateway: Pick<ReadGateway, 'getTopic'>;
  topic: Topic;
  topicReadPlan: ReturnType<ReadGateway['getReadPlan']>;
}) {
  return async ({ signal }: QueryFunctionContext) => {
    const observePolicy =
      topic.source === 'linuxdo' &&
      policyAccount &&
      topicReadPlan.cacheScope === `authenticated:${policyAccount.sessionEpoch}`
        ? captureDiscoursePolicyRead(queryClient, policyAccount, topic.id)
        : undefined;
    const trackVisit = ordinaryLinuxDoTopic && entryVisit.claimVisit(signal);
    const trace = beginDiagnosticTrace('topic', 'open', {
      source: topic.source,
      topicRef: diagnosticRef('topic', `${topic.source}:${topic.id}`)
    });
    try {
      const loaded = await readGateway.getTopic(
        {
          source: topic.source,
          id: topic.id,
          topic,
          trackVisit,
          ...(topic.source === 'nodeseek' ? { deferNodeSeekReplyPolls: true } : {}),
          signal,
          timeoutMs: topic.source === 'nodeseek' || topic.source === 'linuxdo' ? 30000 : undefined
        },
        { plan: topicReadPlan, trace }
      );
      if (sourceDiagnosticSummary(loaded)?.isParseEmpty) {
        throw new Error('主题内容解析为空，无法显示，请重试。');
      }
      const detail = topicWithAuthorFallback(loaded, topic) || loaded;
      markDiagnosticStage(trace, 'apply', {
        itemCount: detail.replies?.length || 0,
        hasContent: Boolean(detail.contentHtml?.trim())
      });
      finishDiagnosticTrace(trace, 'success', {
        itemCount: detail.replies?.length || 0,
        hasContent: Boolean(detail.contentHtml?.trim())
      });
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
      sessionEpochs,
      readGateway,
      policyAccount
    }: {
      routeKey: string;
      topic: Topic;
      sessionEpochs: ForumSessionEpochs;
      readGateway: Pick<ReadGateway, 'getReadPlan' | 'getTopic'>;
      policyAccount?: PolicyAccount;
    }) {
      if (pending.has(routeKey)) return;
      const topicReadPlan = readGateway.getReadPlan(topic.source, 'topic');
      if (topicReadPlan.state === 'blocked') return;
      const queryKey = forumQueryKeys.topic({
        expectPrivateMessage: topic.isPrivateMessage,
        source: topic.source,
        topicId: topic.id,
        scope: sessionEpochs,
        readPlanScope: topicReadPlan.cacheScope
      });
      const cacheKey = queryClient.defaultQueryOptions({ queryKey }).queryHash;
      const before = cache.get<TopicDetail>(cacheKey);
      const state = before?.state;
      if (state?.data && !state.isInvalidated) return;
      const visit = createTopicEntryVisit(hashKey(queryKey), Boolean(state?.data));
      pending.set(routeKey, { cacheKey, visit });
      const read = createTopicEntryRead({
        entryVisit: visit,
        ordinaryLinuxDoTopic: topic.source === 'linuxdo' && !topic.isPrivateMessage && !state?.data?.isPrivateMessage,
        policyAccount,
        queryClient,
        readGateway,
        topic,
        topicReadPlan
      });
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
