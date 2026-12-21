import { useEffect } from 'react';
import { useQueries, useQueryClient } from '@tanstack/react-query';
import { sourcesInCatalogOrder, type Source } from '@/domain/forum/sourceCatalog';
import { forumQueryKind } from '@/platform/query/serverState';
import { categoryQuery } from '@/features/feed/categoryQuery';
import type { ReadGateway } from '@/sources/readGateway';

export type ForumCatalogRuntimeOptions = {
  active: boolean;
  deferSecondary?: boolean;
  enabledFeedSources: readonly Source[];
  onSettled?: (settled: boolean) => void;
  readGateway: Pick<ReadGateway, 'getReadPlan' | 'getCategories'>;
};

export function useForumCatalogRuntime({
  active,
  deferSecondary = false,
  enabledFeedSources,
  onSettled,
  readGateway
}: ForumCatalogRuntimeOptions) {
  const queryClient = useQueryClient();
  const sources = sourcesInCatalogOrder(enabledFeedSources);
  const plans = sources.map((source) => readGateway.getReadPlan(source, 'categories'));
  const { categories, settled } = useQueries({
    // linux.do needs category metadata for the first cards. Other remote catalogs can wait for posts.
    queries: plans.map((plan) =>
      categoryQuery(
        readGateway,
        plan,
        active && plan.state === 'ready' && (!deferSecondary || plan.source === 'linuxdo' || plan.lane === 'local')
      )
    ),
    combine: (queries) => ({
      categories: queries.flatMap((query) => query.data?.items || []),
      settled: queries.every((query, index) => plans[index].state === 'blocked' || query.isSuccess || query.isError)
    })
  });

  useEffect(() => {
    if (active) return;
    void queryClient.cancelQueries({
      predicate: (query) => forumQueryKind(query.queryKey) === 'categories' && !query.isActive()
    });
  }, [active, queryClient]);

  useEffect(() => onSettled?.(settled), [onSettled, settled]);

  return { categories };
}
