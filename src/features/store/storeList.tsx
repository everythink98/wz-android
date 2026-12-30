import type { InfiniteData, UseInfiniteQueryResult } from '@tanstack/react-query';
import { useMemo, type ReactElement } from 'react';
import type { StorePage, StorePageParam, StoreProduct } from '@/domain/store/catalog';
import { StoreError } from '@/domain/store/store';
import { AppButton } from '@/ui/controls/ButtonControls';
import { LoadingState, RecoverableEmptyState } from '@/ui/controls/FeedbackStates';
import { useStore } from './StoreContext';

export function productKey(product: StoreProduct) {
  return product.id;
}

export function useStoreList<T>(
  query: UseInfiniteQueryResult<InfiniteData<StorePage<T, StorePageParam>>>,
  enabled: boolean,
  identify: (item: T) => string,
  refreshFirstPage: () => Promise<unknown>,
  merge?: (previous: T | undefined, next: T) => T
) {
  const { isCurrent } = useStore();
  const items = useMemo(() => {
    const unique = new Map<string, T>();
    for (const page of query.data?.pages ?? []) {
      for (const item of page.items) {
        const id = identify(item);
        unique.set(id, merge ? merge(unique.get(id), item) : item);
      }
    }
    return [...unique.values()];
  }, [query.data, identify, merge]);
  function onRefresh() {
    // Keep the previous pages until the first page succeeds. The query reports failures.
    if (enabled && isCurrent() && !query.isFetching) void refreshFirstPage().catch(() => {});
  }
  function loadMore() {
    if (enabled && isCurrent() && !query.isFetching && query.hasNextPage)
      void query.fetchNextPage({ cancelRefetch: false });
  }
  return { items, identify, query, onRefresh, loadMore };
}

export type StoreList<T> = ReturnType<typeof useStoreList<T>>;
export type StoreRefreshSource = 'pull' | 'retry';

export function storeListProps<T>(
  { items, identify, query, onRefresh, loadMore }: StoreList<T>,
  empty: ReactElement,
  header: ReactElement | undefined,
  kind: 'products' | 'collection',
  refresh: (source: StoreRefreshSource) => void = onRefresh
) {
  const products = kind === 'products';
  const { error, isRefetchError, isFetchingNextPage, isRefetching, isPending } = query;
  const moreLabel = products ? '加载更多商品' : '加载更多';
  const failure = error ? (
    <RecoverableEmptyState
      message={error instanceof StoreError ? error.message : products ? '商品加载失败' : '加载失败'}
      actionLabel="重试"
      onAction={query.isFetchNextPageError ? loadMore : () => refresh('retry')}
    />
  ) : null;
  const canLoad = query.hasNextPage && !error && !isRefetching && !isFetchingNextPage && !isPending;
  return {
    data: items,
    keyExtractor: identify,
    refreshing: isRefetching,
    onRefresh: () => refresh('pull'),
    onEndReached: canLoad ? loadMore : undefined,
    ListHeaderComponent:
      isRefetchError && items.length ? (
        <>
          {header}
          {failure}
        </>
      ) : (
        header
      ),
    ListEmptyComponent: isPending ? <LoadingState text={products ? '加载商品' : undefined} /> : (failure ?? empty),
    ListFooterComponent: isFetchingNextPage ? (
      <LoadingState compact text={moreLabel} />
    ) : items.length && failure && !isRefetchError ? (
      failure
    ) : canLoad ? (
      <AppButton label={moreLabel} variant="ghost" onPress={loadMore} />
    ) : undefined
  };
}
