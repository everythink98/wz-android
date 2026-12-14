import { useEffect } from 'react';
import { useQueries, useQueryClient } from '@tanstack/react-query';
import { sourcesInCatalogOrder, type Source } from '@/domain/forum/sourceCatalog';
import { beginDiagnosticTrace, finishDiagnosticTrace } from '@/platform/diagnostics/diagnostics';
import { normalizeDiagnosticReason } from '@/platform/diagnostics/diagnosticPolicy';
import { forumQueryKeys } from '@/platform/query/serverState';
import { initialForumSessionEpochs, type ForumSessionEpochs } from '@/platform/query/sessionEpochs';
import { siteReadVerificationRequired } from '@/sources/sourceErrors';
import type { ReadGateway } from '@/sources/readGateway';

export type ForumCatalogRuntimeOptions = {
  active: boolean;
  deferSecondary?: boolean;
  enabledFeedSources: readonly Source[];
  onSettled?: (settled: boolean) => void;
  readGateway: ReadGateway;
  sessionEpochs?: ForumSessionEpochs;
};

export function useForumCatalogRuntime({
  active,
  deferSecondary = false,
  enabledFeedSources,
  onSettled,
  readGateway,
  sessionEpochs = initialForumSessionEpochs
}: ForumCatalogRuntimeOptions) {
  const queryClient = useQueryClient();
  const sources = sourcesInCatalogOrder(enabledFeedSources);
  const plans = sources.map((source) => readGateway.getReadPlan(source, 'categories'));
  const { categories, settled } = useQueries({
    queries: plans.map((plan) => {
      const source = plan.source;
      return {
        queryKey: forumQueryKeys.categories(source, sessionEpochs, undefined, plan.cacheScope),
        // linux.do needs site metadata to render complete TopicCards. Other remote
        // catalogs can wait for posts; a single-source Feed still requests its own.
        enabled: (query: { state: { error: unknown } }) =>
          active &&
          plan.state === 'ready' &&
          (!deferSecondary || source === 'linuxdo' || plan.lane === 'local') &&
          !siteReadVerificationRequired(source, query.state.error),
        ...(source === 'yaohuo' && plan.state === 'ready' && plan.lane === 'authenticated'
          ? { refetchOnReconnect: true }
          : {}),
        queryFn: async ({ signal }: { signal: AbortSignal }) => {
          const trace = beginDiagnosticTrace('feed', 'categories', { source });
          try {
            const data = await readGateway.getCategories({ source, signal }, { plan, trace });
            const error = Object.values(data.errors || {}).find(Boolean);
            if (error) throw Object.assign(new Error(error.message), error);
            finishDiagnosticTrace(trace, 'success', { source, itemCount: data.items.length });
            return data;
          } catch (error) {
            finishDiagnosticTrace(trace, signal.aborted ? 'canceled' : 'failure', {
              source,
              reason: signal.aborted ? 'canceled' : normalizeDiagnosticReason(error)
            });
            throw error;
          }
        }
      };
    }),
    combine: (queries) => ({
      categories: queries.flatMap((query) => query.data?.items || []),
      settled: queries.every((query, index) => plans[index].state === 'blocked' || query.isSuccess || query.isError)
    })
  });

  useEffect(() => {
    if (active) return;
    void queryClient.cancelQueries({
      predicate: (query) => query.queryKey[0] === 'forum' && query.queryKey[2] === 'categories' && !query.isActive()
    });
  }, [active, queryClient]);

  useEffect(() => onSettled?.(settled), [onSettled, settled]);

  return { categories };
}
