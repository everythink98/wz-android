import { useQuery } from '@tanstack/react-query';
import { SearchX, ShoppingBag } from 'lucide-react-native';
import { useState } from 'react';
import { Keyboard, ScrollView, View, useWindowDimensions } from 'react-native';
import type { StoreFilters, StoreSort } from '@/domain/store/catalog';
import { AppButton } from '@/ui/controls/ButtonControls';
import { EmptyText, LoadingState, RecoverableEmptyState } from '@/ui/controls/FeedbackStates';
import { PillRail } from '@/ui/controls/SelectionControls';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { CatalogFilterSheet, type CatalogFilters } from './CatalogFilters';
import { CatalogSearch, CatalogToolbar } from './CatalogToolbar';
import { ProductList, useCanGrid } from './ProductList';
import { useStore } from './StoreContext';
import { createCatalogStyles } from './catalogStyles';
import { useCatalogListing } from './useCatalogListing';
import { StoreEmpty } from './StoreEmpty';

export function CatalogScreen({
  categoryName,
  query = '',
  onSearchChange
}: {
  categoryName?: string;
  query?: string;
  onSearchChange?: () => void;
}) {
  const { gateway, user, status, active, isCurrent, queryKey, connect } = useStore();
  const { styles } = useReaderThemeStyles(createCatalogStyles);
  const { height } = useWindowDimensions();
  const canGrid = useCanGrid();
  const [search, setSearch] = useState(query.trim());
  const [categoryId, setCategoryId] = useState<string>();
  const [sort, setSort] = useState<StoreSort>('default');
  const [filters, setFilters] = useState<CatalogFilters>({});
  const [filterOpen, setFilterOpen] = useState(false);
  if (!active && filterOpen) setFilterOpen(false);
  const [grid, setGrid] = useState(!query.trim());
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
    ({ pageParam, signal }) => gateway.products(params, pageParam, signal)
  );

  function submit(term: string) {
    if (term === search) list.onRefresh();
    else {
      onSearchChange?.();
      if (!term || !search) setGrid(!term);
      setSearch(term);
    }
  }
  function refreshCategories() {
    if (active && isCurrent() && readable) void categories.refetch({ cancelRefetch: false });
  }
  if (!readable) return <EmptyText text={status?.message || '商品列表暂时不可用'} />;

  const tabs = categories.data?.map(({ id, name }) => ({ value: id, label: name })) ?? [];
  const entry = tabs.findIndex((tab) => tab.label === categoryName);
  if (entry > 0) tabs.unshift(...tabs.splice(entry, 1));
  const controls = (
    <View>
      {categories.isError && !missingCategory ? (
        <AppButton label="重新加载分类" variant="ghost" onPress={refreshCategories} />
      ) : null}
      {tabs.length > 0 || categories.isPending ? (
        <View style={styles.categories}>
          <PillRail
            compactTabs
            variant="tabs"
            items={[{ value: '', label: '全部' }, ...tabs]}
            value={selected?.id ?? (missingCategory ? 'missing' : '')}
            testIDPrefix="store-category"
            onChange={setCategoryId}
          />
        </View>
      ) : null}
      <CatalogToolbar
        sort={sort}
        filters={filters}
        grid={grid}
        onSort={setSort}
        onToggleGrid={canGrid ? () => setGrid(!grid) : undefined}
        onFilter={() => {
          if (!isCurrent()) return;
          Keyboard.dismiss();
          setFilterOpen(true);
        }}
        onChange={setFilters}
      />
    </View>
  );
  const gate = needsConnection ? (
    <RecoverableEmptyState message="连接士多后即可搜索商品" actionLabel="连接士多" onAction={() => connect(search)} />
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
  const scrollControls = height < 480;
  const filtered = filters.inStock || filters.priceMin !== undefined || filters.priceMax !== undefined;
  return (
    <View style={styles.screen}>
      <View style={styles.search}>
        <CatalogSearch search={search} onSubmit={submit} />
      </View>
      {gate ? (
        <ScrollView keyboardShouldPersistTaps="handled">
          {controls}
          {gate}
        </ScrollView>
      ) : (
        <>
          {!scrollControls && controls}
          <ProductList
            key={JSON.stringify(params)}
            list={list}
            onRefresh={refreshCategories}
            grid={canGrid && grid}
            header={scrollControls ? controls : undefined}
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
        </>
      )}
      {filterOpen ? (
        <CatalogFilterSheet
          filters={filters}
          onClose={() => setFilterOpen(false)}
          onApply={(next) => {
            setFilters(next);
            setFilterOpen(false);
          }}
        />
      ) : null}
    </View>
  );
}
