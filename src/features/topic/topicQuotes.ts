import { useEffect, useMemo, useState } from 'react';
import { useQueries, useQueryClient, type Query, type QueryFunctionContext } from '@tanstack/react-query';
import type { QuotedPostReference, Reply, TopicDetail } from '@/domain/forum/models';
import {
  replyQuotedPostInstanceKey,
  topicOpeningPostAsReply,
  type ToggleReplyQuoteOptions,
  type ToggleTopicBodyQuoteOptions
} from '@/domain/forum/quotedPosts';
import { prepareReplyContent } from '@/domain/forum/topicContentSplit';
import type { ReadResumeOutcome } from '@/domain/session/sessionContracts';
import { planQuoteReads, visibleAuthorRequests, type QuoteRequest } from './model/quoteReads';
import { forumQueryKeys } from '@/platform/query/serverState';
import { claimReadError, getQueryEntry } from '@/platform/query/queryEntry';
import { RestrictedTopicError, sourceReadRecoveryOutcome } from '@/sources/sourceErrors';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';
import { useScopedVisit, useVisitCallback } from '@/ui/hooks/useScopedVisit';
import type { Visit } from './topicAccess';

function emptyQuotes(scope: string) {
  return { scope, requests: {} as Record<string, QuoteRequest>, authors: visibleAuthorRequests([]) };
}

export function useTopicQuotes(
  visit: Visit,
  scope: string,
  detail: TopicDetail | null,
  restrictCurrentTopic: (error: RestrictedTopicError) => boolean
) {
  const client = useQueryClient();
  const {
    input: { readGateway, focused },
    permits,
    failure
  } = visit;
  const [selection, select] = useState(() => emptyQuotes(scope));
  const [handled] = useState(() => new WeakMap<Query, number>());
  const expanded = useLatestCallback((key: string, request: QuoteRequest) => selection.requests[key] === request);
  const current = scope === selection.scope;
  if (!current) select(emptyQuotes(scope));
  const visibleVisit = useScopedVisit(focused && detail ? scope : null);
  const allowed = () => current && visibleVisit.isCurrent() && permits(visit.access.reply);
  const expandedQuotes = useMemo(() => {
    const expanded: Record<string, boolean> = {};
    for (const [key, request] of Object.entries(selection.requests)) {
      if (request.state !== 'accepted-answer') expanded[key] = request.state === 'expanded';
    }
    return expanded;
  }, [selection.requests]);
  const planned = useMemo(
    () => (visibleVisit.scope && current ? planQuoteReads(selection.authors, selection.requests) : []),
    [current, visibleVisit.scope, selection]
  );

  function quoteQuery(reference: QuotedPostReference) {
    const { topicId: id, postNumber: floor, source } = reference;
    const plan = readGateway.getReadPlan(source, 'reply');
    const queryKey = forumQueryKeys.reply(plan, id, floor);
    return {
      queryKey,
      queryFn: async ({ signal }: QueryFunctionContext): Promise<Reply> => {
        if (floor === 1) {
          const topic = client.getQueryData<TopicDetail>(
            forumQueryKeys.topic(readGateway.getReadPlan(source, 'topic'), id)
          );
          if (topic && !topic.accessRequirement && !topic.isPrivateMessage) return topicOpeningPostAsReply(topic);
        }
        try {
          return await readGateway.getReply({ source, id, floor, signal }, { plan });
        } catch (error) {
          if (!signal.aborted && allowed() && error instanceof RestrictedTopicError) restrictCurrentTopic(error);
          throw error;
        }
      },
      retryOnMount: false,
      staleTime: Infinity
    };
  }
  const requests = planned.map(({ reference }) => quoteQuery(reference));
  const { reads, loadedQuotedReplies, loadingQuotedFloors } = useQueries({
    queries: requests,
    combine(results) {
      const loadedQuotedReplies: Record<string, Reply> = {};
      const loadingQuotedFloors: Record<string, boolean> = {};
      planned.forEach(({ key }, i) => {
        const { data, isFetching } = results[i];
        if (data) loadedQuotedReplies[key] = data;
        if (isFetching) loadingQuotedFloors[key] = true;
      });
      return { reads: results, loadedQuotedReplies, loadingQuotedFloors };
    }
  });
  useEffect(() => {
    reads.forEach((result, i) => {
      const { requestedInstances, reference } = planned[i];
      const { queryKey } = requests[i];
      if (!result.error || !requestedInstances.length || !claimReadError(client, handled, queryKey, result.error))
        return;
      const isCurrent = () => allowed() && requestedInstances.some((key) => expanded(key, selection.requests[key]));
      if (!isCurrent()) return;
      failure(result.error, {
        queryKey,
        plans: [readGateway.getReadPlan(reference.source, 'reply')],
        isCurrent,
        async resume(signal) {
          if (!isCurrent() || signal?.aborted) return 'stale';
          const pending = result.refetch();
          const request = getQueryEntry(client, queryKey)?.promise;
          const abort = () => {
            const active = getQueryEntry(client, queryKey);
            if (active && active.promise === request && active.getObserversCount() <= 1)
              void client.cancelQueries({ queryKey, exact: true });
          };
          signal?.addEventListener('abort', abort, { once: true });
          const next = await pending.finally(() => signal?.removeEventListener('abort', abort));
          if (!isCurrent() || signal?.aborted) return 'stale';
          if (!next.error) return 'completed';
          claimReadError(client, handled, queryKey, next.error);
          return sourceReadRecoveryOutcome(reference.source, next.error);
        }
      });
    });
  });

  const authorOnlyQuotedReferences = useMemo(() => {
    const keys = planned.filter((read) => read.authorOnly).map((read) => read.key);
    return keys.length ? new Set(keys) : undefined;
  }, [planned]);

  async function toggleTopicBodyQuote({
    instanceKey,
    prefetch,
    reference,
    quotedPost
  }: ToggleTopicBodyQuoteOptions): Promise<ReadResumeOutcome> {
    if (!allowed()) return 'stale';
    const state = prefetch ?? (expandedQuotes[instanceKey] ? 'collapsed' : 'expanded');
    select((prev) => ({ ...prev, requests: { ...prev.requests, [instanceKey]: { state, reference } } }));
    if (state === 'collapsed') return 'completed';
    const query = quoteQuery(reference);
    if (quotedPost) {
      client.setQueryData<Reply>(query.queryKey, (previous) =>
        previous ? undefined : prepareReplyContent(quotedPost, reference.source, 'quoted-reply', reference.topicId)
      );
    } else if (!prefetch) {
      const entry = getQueryEntry(client, query.queryKey);
      if (entry?.state.status === 'error' && entry.state.fetchStatus === 'idle') {
        // A new subscription owns its first read. Starting it here as well
        // can retry twice when the request rejects during observer setup.
        if (!entry.getObserversCount() && entry.state.data === undefined)
          client.removeQueries({ queryKey: query.queryKey, exact: true });
        else void client.fetchQuery(query).catch(() => {});
      }
    }
    return 'completed';
  }
  return {
    loadedQuotedReplies,
    loadingQuotedFloors,
    authorOnlyQuotedReferences,
    expandedQuotes,
    showVisibleQuoteAuthors(references: readonly QuotedPostReference[]) {
      if (!allowed()) return false;
      const authors = visibleAuthorRequests(references);
      select((prev) =>
        Object.keys(authors).length === Object.keys(prev.authors).length &&
        Object.keys(authors).every((k) => prev.authors[k])
          ? prev
          : { ...prev, authors }
      );
      return true;
    },
    toggleTopicBodyQuote,
    toggleReplyQuote: useVisitCallback(
      visibleVisit,
      ({ replyKey, reference, quotedReply, occurrence }: ToggleReplyQuoteOptions) => {
        return toggleTopicBodyQuote({
          instanceKey: replyQuotedPostInstanceKey(replyKey, reference, occurrence),
          quotedPost: quotedReply,
          reference
        });
      }
    )
  };
}
