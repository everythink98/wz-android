import { useLayoutEffect } from 'react';
import {
  useInfiniteQuery,
  useQueryClient,
  type InfiniteData,
  type QueryFunction,
  type QueryKey
} from '@tanstack/react-query';
import type { StoreProductsPage } from '@/domain/store/catalog';
import { useStore } from './StoreContext';
import { productKey, useStoreList } from './storeList';

type ListingCursor<Page extends StoreProductsPage> = number | NonNullable<Page['nextPage']>;

export function useCatalogListing<Page extends StoreProductsPage>(
  queryKey: QueryKey,
  enabled: boolean,
  queryFn: QueryFunction<Page, QueryKey, ListingCursor<Page>>
) {
  type Cursor = ListingCursor<Page>;
  const { active } = useStore();
  const client = useQueryClient();
  const options = {
    queryKey,
    initialPageParam: 1 as Cursor,
    queryFn,
    getNextPageParam: (last: Page, pages: Page[], _param: Cursor, params: Cursor[]) => {
      if (last.restarted && pages.length > 1) return;
      if (last.nextPage !== undefined && !params.includes(last.nextPage)) return last.nextPage;
    },
    retry: false
  };
  const query = useInfiniteQuery({ ...options, enabled: active && enabled });

  // A stale ranking cursor returns a new first page. Never merge different rankings.
  const { data } = query;
  const start = data?.pages.reduce((index, page, i) => (page.restarted ? i : index), 0) ?? 0;
  useLayoutEffect(() => {
    if (start > 0 && data) {
      client.setQueryData<InfiniteData<Page, Cursor>>(queryKey, (current) =>
        current === data
          ? { pages: current.pages.slice(start), pageParams: [1, ...current.pageParams.slice(start + 1)] }
          : undefined
      );
    }
  }, [client, data, queryKey, start]);
  const list = useStoreList(
    query,
    active && enabled,
    productKey,
    () => client.infiniteQuery({ ...options, pages: 1, staleTime: 0 }),
    start
  );
  return { firstPage: data?.pages[start], list };
}
