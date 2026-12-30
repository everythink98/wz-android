import {
  hashKey,
  replaceEqualDeep,
  useInfiniteQuery,
  useQueryClient,
  type InfiniteData,
  type QueryFunction,
  type QueryKey
} from '@tanstack/react-query';
import { useLayoutEffect, useMemo } from 'react';
import { storeProductPrice, type StoreFilters, type StoreProductsPage } from '@/domain/store/catalog';
import { productListMeta } from './productStock';
import { productKey, useStoreList } from './storeList';
import { useStore } from './StoreContext';

type Cursor<Page extends StoreProductsPage> = number | NonNullable<Page['nextPage']>;

// 过期的排名游标可能在翻页时直接返回新首页。商品和店铺信息都从同一起点读取。
function currentRanking<Page extends StoreProductsPage>({ pages, pageParams }: InfiniteData<Page>) {
  const start = pages.findLastIndex((page) => page.restarted === true);
  return start > 0
    ? { pages: pages.slice(start), pageParams: [1, ...pageParams.slice(start + 1)] }
    : { pages, pageParams };
}

export function useCatalogListing<Page extends StoreProductsPage>(
  queryKey: QueryKey,
  enabled: boolean,
  queryFn: QueryFunction<Page, QueryKey, Cursor<Page>>,
  { inStock, priceMin, priceMax, sort }: StoreFilters = {}
) {
  const client = useQueryClient();
  const { active } = useStore();
  const key = hashKey(queryKey);
  useLayoutEffect(() => {
    if (active && enabled)
      return () => {
        void client.cancelQueries({ predicate: (query) => query.queryHash === key });
      };
  }, [active, enabled, client, key]);
  const priceRange = priceMin !== undefined || priceMax !== undefined;
  const options = {
    queryKey,
    meta: { ...productListMeta, byPrice: priceRange || sort === 'price_asc' || sort === 'price_desc' },
    refetchOnMount: true,
    queryFn,
    structuralSharing: (previous: unknown, next: unknown) =>
      replaceEqualDeep(previous, currentRanking(next as InfiniteData<Page>)),
    initialPageParam: 1 as Cursor<Page>,
    getNextPageParam: (page: Page) => page.nextPage as Cursor<Page> | undefined,
    retry: false
  };
  const query = useInfiniteQuery({ ...options, enabled: active && enabled });
  const list = useStoreList(query, enabled, productKey, () =>
    client.fetchInfiniteQuery({ ...options, pages: 1, staleTime: 0 })
  );
  const items = useMemo(() => {
    if (!inStock && !priceRange) return list.items;
    return list.items.filter((item) => {
      if (inStock && item.productType !== 'store' && item.availableStock === 0) return false;
      const price = storeProductPrice(item);
      return (
        price === undefined ||
        ((priceMin === undefined || price >= priceMin) && (priceMax === undefined || price <= priceMax))
      );
    });
  }, [inStock, list.items, priceRange, priceMin, priceMax]);
  return { firstPage: query.data?.pages[0], list: { ...list, items } };
}
