import { useEffect } from 'react';
import { useQueries } from '@tanstack/react-query';
import { sourcesInCatalogOrder, type Source } from '@/domain/forum/sourceCatalog';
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
  deferSecondary,
  enabledFeedSources,
  onSettled,
  readGateway
}: ForumCatalogRuntimeOptions) {
  // 首屏只取解释帖子所需的 linux.do 分类和无需联网的目录。
  const plans = sourcesInCatalogOrder(enabledFeedSources).map((source) =>
    readGateway.getReadPlan(source, 'categories')
  );
  const { categories, settled } = useQueries({
    subscribed: active,
    queries: plans.map((plan) =>
      categoryQuery(
        readGateway,
        plan,
        active && (!deferSecondary || plan.source === 'linuxdo' || (plan.state === 'ready' && plan.lane === 'local'))
      )
    ),
    combine: (results) => ({
      categories: results.flatMap((result) => result.data?.items ?? []),
      settled: results.every((result, index) => !result.isPending || plans[index].state === 'blocked')
    })
  });
  useEffect(() => {
    if (active) onSettled?.(settled);
  }, [active, onSettled, settled]);
  return { categories };
}
