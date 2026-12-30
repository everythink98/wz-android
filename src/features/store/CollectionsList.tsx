import { useInfiniteQuery, useQueryClient, type QueryFunctionContext } from '@tanstack/react-query';
import { productListMeta } from './productStock';
import { useCallback, useMemo, type ReactElement } from 'react';
import { FlatList, type ListRenderItem } from 'react-native';
import type { StorePage } from '@/domain/store/catalog';
import { mapQueryPages, projectQueryData } from '@/platform/query/queryEntry';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { useStore } from './StoreContext';
import { storeListProps, useStoreList, type StoreList } from './storeList';
import { createPersonalStyles } from './personalStyles';

export function usePersonalCollection<T>(
  key: 'favorites' | 'messages' | 'coupons' | 'orders',
  filter: string,
  load: (page: number, signal: AbortSignal) => Promise<StorePage<T>>,
  identify: (item: T) => string,
  merge?: (previous: T | undefined, next: T) => T
) {
  const { user, active, queryKey, status } = useStore();
  const client = useQueryClient();
  const collectionKey = useMemo(() => [...queryKey, key, filter], [queryKey, key, filter]);
  const enabled =
    active &&
    Boolean(user) &&
    (key !== 'coupons' || status?.features.couponRead === true) &&
    (key !== 'orders' || status?.features.orderRead === true);
  const options = {
    queryKey: collectionKey,
    meta: key === 'favorites' ? productListMeta : undefined,
    queryFn: ({ pageParam, signal }: QueryFunctionContext<readonly string[], number>) => load(pageParam, signal),
    initialPageParam: 1,
    getNextPageParam: (page: StorePage<T>) => page.nextPage,
    staleTime: 0,
    retry: false
  };
  const query = useInfiniteQuery({ ...options, enabled, refetchOnMount: true });
  const list = useStoreList(query, enabled, identify, () => client.infiniteQuery({ ...options, pages: 1 }), merge);
  // A verified receipt remains valid even if the subsequent list refresh fails.
  const applyReceipt = useCallback(
    (change: (items: T[]) => T[]) => {
      projectQueryData(
        client,
        collectionKey,
        mapQueryPages<StorePage<T>>((page) => ({
          ...page,
          items: change(page.items)
        }))
      );
    },
    [client, collectionKey]
  );
  return { ...list, applyReceipt };
}

export function CollectionsList<T>({
  collection,
  renderItem,
  ListHeaderComponent,
  onRefresh,
  empty
}: {
  collection: StoreList<T>;
  renderItem: ListRenderItem<T>;
  ListHeaderComponent?: ReactElement;
  onRefresh?: () => void;
  empty: ReactElement;
}) {
  const { styles } = useReaderThemeStyles(createPersonalStyles);
  return (
    <FlatList
      {...storeListProps(collection, empty, ListHeaderComponent, 'collection')}
      style={styles.screen}
      contentContainerStyle={styles.content}
      renderItem={renderItem}
      onEndReachedThreshold={0.35}
      onRefresh={() => {
        collection.onRefresh();
        onRefresh?.();
      }}
    />
  );
}
