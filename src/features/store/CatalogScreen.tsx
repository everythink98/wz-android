import { useQuery } from '@tanstack/react-query';
import { SearchX, ShoppingBag } from 'lucide-react-native';
import { useRef, useState, type ReactElement } from 'react';
import { Keyboard, ScrollView, View, type FlatList } from 'react-native';
import type { StoreFilters, StoreProduct, StoreSort } from '@/domain/store/catalog';
import { AppButton } from '@/ui/controls/ButtonControls';
import { EmptyText, LoadingState, RecoverableEmptyState } from '@/ui/controls/FeedbackStates';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { hasCatalogFilters, type CatalogFilters } from './CatalogFilters';
import { AppliedCatalogFilters, CatalogSearch, CatalogToolbar, CatalogTopBar } from './CatalogToolbar';
import { ProductList, useCanGrid } from './ProductList';
import { useStore } from './StoreContext';
import { createCatalogStyles } from './catalogStyles';
import { useCatalogListing } from './useCatalogListing';
import { StoreEmpty } from './StoreEmpty';

interface CatalogProps {
  categoryName?: string;
  gate?: ReactElement | null;
  search: string | null;
  onSearchChange: (term: string | null) => void;
}

export function CatalogScreen({ gate, ...props }: CatalogProps) {
  if (gate)
    return (
      <>
        <CatalogTopBar />
        {gate}
      </>
    );
  return <CatalogResults {...props} />;
}

function CatalogResults({ categoryName, search, onSearchChange }: CatalogProps) {
  const { gateway, user, status, active, isCurrent, queryKey, connect } = useStore();
  const { styles } = useReaderThemeStyles(createCatalogStyles);
  const products = useRef<FlatList<StoreProduct>>(null);
  const canGrid = useCanGrid();
  const [categoryId, setCategoryId] = useState<string>();
  const [sort, setSort] = useState<StoreSort>('default');
  const [filters, setFilters] = useState<CatalogFilters>({});
  const [grid, setGrid] = useState(!search);
  const readable = !!status?.features.publicBrowse && !!status.features.productListRead;
  const categories = useQuery({
    queryKey: [...queryKey, 'categories'],
    enabled: active && readable,
    queryFn: ({ signal }) => gateway.categories(signal),
    retry: false
  });
  const selected = categories.data?.find((item) =>
    categoryId === undefined ? item.name === categoryName : item.id === categoryId
  );
  const missingCategory = !!(categoryId ?? categoryName) && !selected;
  const needsConnection = !!search && !user;
  const params: StoreFilters = { categoryId: selected?.id, search: search || undefined, sort, ...filters };
  const { list } = useCatalogListing(
    [...queryKey, 'catalog', params],
    readable && !missingCategory && !needsConnection,
    ({ pageParam, signal }) => gateway.products(params, pageParam, signal),
    params
  );

  function submit(term: string | null) {
    if (term === search) return list.onRefresh();
    if (!!term !== !!search) setGrid(!term);
    onSearchChange(term);
  }
  function refreshCategories() {
    if (active && isCurrent() && readable) void categories.refetch({ cancelRefetch: false });
  }
  if (!readable)
    return (
      <>
        <CatalogTopBar />
        <EmptyText text={status?.message || '商品列表暂时不可用'} />
      </>
    );

  const filtered = hasCatalogFilters(filters);
  const retryCategories = categories.isError && !missingCategory;
  const header =
    filtered || retryCategories ? (
      <>
        {retryCategories ? <AppButton label="重新加载分类" variant="ghost" onPress={refreshCategories} /> : null}
        {filtered ? <AppliedCatalogFilters filters={filters} onChange={setFilters} /> : null}
      </>
    ) : undefined;
  const gate = needsConnection ? (
    <RecoverableEmptyState message="连接士多后即可搜索商品" actionLabel="连接士多" onAction={connect} />
  ) : missingCategory ? (
    categories.isPending ? (
      <LoadingState text="加载商品分类" />
    ) : categories.isError ? (
      <RecoverableEmptyState message="加载商品分类失败" actionLabel="重试" onAction={refreshCategories} />
    ) : (
      <RecoverableEmptyState
        message="这个分类不存在或暂不可见"
        actionLabel="查看全部商品"
        onAction={() => setCategoryId('')}
      />
    )
  ) : null;
  return (
    <View style={styles.screen}>
      <CatalogTopBar
        searchOpen={search !== null}
        onToggleSearch={() => {
          Keyboard.dismiss();
          submit(search === null ? '' : null);
        }}
        onTop={gate ? undefined : () => products.current?.scrollToOffset({ offset: 0, animated: false })}
      />
      {search !== null ? (
        <View style={styles.search}>
          <CatalogSearch search={search} onSubmit={submit} />
        </View>
      ) : null}
      <CatalogToolbar
        categories={categories.data ?? []}
        categoryId={missingCategory ? undefined : (selected?.id ?? '')}
        onCategory={setCategoryId}
        sort={sort}
        onSort={setSort}
        filters={filters}
        onChange={setFilters}
        grid={grid}
        onToggleGrid={canGrid ? () => setGrid(!grid) : undefined}
      />
      {gate ? (
        <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.products}>
          {header}
          {gate}
        </ScrollView>
      ) : (
        <ProductList
          ref={products}
          key={JSON.stringify(params)}
          list={list}
          onRefresh={(source) => {
            if (source === 'pull' || categories.isError) refreshCategories();
          }}
          grid={canGrid && grid}
          header={header}
          empty={
            filtered || search ? (
              <StoreEmpty
                icon={SearchX}
                text="没有符合条件的商品"
                action={
                  filtered
                    ? { label: '清除筛选', onPress: () => setFilters({}) }
                    : { label: '清空搜索', onPress: () => submit('') }
                }
              />
            ) : (
              <StoreEmpty icon={ShoppingBag} text="暂无在售商品" />
            )
          }
        />
      )}
    </View>
  );
}
