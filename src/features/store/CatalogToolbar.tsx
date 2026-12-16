import { ArrowDown, ArrowUp, ArrowUpDown, LayoutGrid, List, Search, SlidersHorizontal, X } from 'lucide-react-native';
import { useRef, useState, type ComponentRef } from 'react';
import { Keyboard, Pressable, ScrollView, Text, View } from 'react-native';
import { Searchbar } from 'react-native-paper';
import type { StoreSort } from '@/domain/store/catalog';
import { formatStorePrice } from '@/domain/store/store';
import { recordUserInteraction } from '@/platform/network/userPresence';
import { AppButton, IconButton } from '@/ui/controls/ButtonControls';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import type { CatalogFilters } from './CatalogFilters';
import { createCatalogStyles } from './catalogStyles';

export function CatalogSearch({
  target = '商品',
  search,
  onSubmit
}: {
  target?: '商品' | '收藏';
  search: string;
  onSubmit: (term: string) => void;
}) {
  const [draft, setDraft] = useState<{ search: string; text: string }>();
  const value = draft?.search === search ? draft.text : search;
  const input = useRef<ComponentRef<typeof Searchbar>>(null);
  const { styles, theme } = useReaderThemeStyles(createCatalogStyles);
  function onChange(text: string) {
    setDraft(text ? { search, text } : undefined);
    if (!text && search) onSubmit('');
  }
  function submit() {
    Keyboard.dismiss();
    const term = value.trim();
    setDraft(undefined);
    onSubmit(term);
  }
  return (
    <Searchbar
      ref={input}
      testID={target === '商品' ? 'store-search' : 'store-favorites-search'}
      accessibilityLabel={`搜索${target}`}
      searchAccessibilityLabel={`聚焦搜索${target}`}
      icon={() => <Search size={18} color={theme.muted} accessible={false} />}
      clearIcon={() => null}
      style={styles.searchShell}
      inputStyle={styles.searchInput}
      value={value}
      onChange={recordUserInteraction}
      onChangeText={onChange}
      placeholder={`搜索${target}`}
      placeholderTextColor={theme.muted}
      selectionColor={theme.primarySoft}
      cursorColor={theme.primaryStrong}
      selectionHandleColor={theme.primaryStrong}
      autoCapitalize="none"
      autoCorrect={false}
      returnKeyType="search"
      onSubmitEditing={submit}
      onIconPress={() => input.current?.focus()}
      right={() => (
        <View style={styles.row}>
          {value ? <IconButton icon={X} iconOnly label={`清空${target}搜索`} onPress={() => onChange('')} /> : null}
          <View style={styles.separator} />
          <AppButton
            label="搜索"
            accessibilityLabel={`提交${target}搜索`}
            variant="primary"
            style={styles.submit}
            onPress={submit}
          />
        </View>
      )}
    />
  );
}

function priceFilter({ priceMin, priceMax }: CatalogFilters) {
  if (priceMin !== undefined && priceMax !== undefined) {
    return `${formatStorePrice(priceMin)} – ${formatStorePrice(priceMax)} LDC`;
  }
  if (priceMin !== undefined) return `≥ ${formatStorePrice(priceMin)} LDC`;
  if (priceMax !== undefined) return `≤ ${formatStorePrice(priceMax)} LDC`;
}

export function CatalogToolbar({
  sort,
  filters,
  grid,
  onSort,
  onToggleGrid,
  onFilter,
  onChange
}: {
  sort: StoreSort;
  filters: CatalogFilters;
  grid: boolean;
  onSort: (sort: StoreSort) => void;
  onToggleGrid?: () => void;
  onFilter: () => void;
  onChange: (filters: CatalogFilters) => void;
}) {
  const { styles, theme } = useReaderThemeStyles(createCatalogStyles);
  const price = priceFilter(filters);
  const filtered = !!price || !!filters.inStock;
  const prices = sort === 'price_asc' || sort === 'price_desc';
  const priceLabel =
    sort === 'price_asc' ? '价格升序，切换为降序' : sort === 'price_desc' ? '价格降序，切换为升序' : '价格从低到高';
  const PriceIcon = sort === 'price_asc' ? ArrowUp : sort === 'price_desc' ? ArrowDown : ArrowUpDown;
  const options = [
    { label: '综合', value: 'default' },
    { label: '最新', value: 'newest' },
    { label: '销量', value: 'sales' },
    {
      label: '价格',
      value: sort === 'price_asc' ? 'price_desc' : 'price_asc'
    }
  ] as const;
  return (
    <View style={styles.toolbar}>
      <View style={styles.row}>
        <ScrollView
          horizontal
          style={styles.flex}
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.sortBar}
        >
          {options.map(({ label, value }) => {
            const isPrice = value === 'price_asc' || value === 'price_desc';
            const selected = isPrice ? prices : value === sort;
            return (
              <Pressable
                key={isPrice ? 'price' : value}
                accessibilityRole="button"
                accessibilityState={{ selected }}
                accessibilityLabel={isPrice ? priceLabel : label}
                style={({ pressed }) => [styles.choice, pressed && styles.pressed]}
                onPress={() => onSort(value)}
              >
                <Text style={selected ? styles.selectedSort : styles.sortText}>{label}</Text>
                {isPrice ? (
                  <PriceIcon size={14} color={selected ? theme.accent : theme.muted} accessible={false} />
                ) : null}
              </Pressable>
            );
          })}
        </ScrollView>
        <View style={styles.separator} />
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ selected: filtered }}
          accessibilityLabel="筛选商品"
          style={({ pressed }) => [styles.filter, pressed && styles.pressed]}
          onPress={onFilter}
        >
          <SlidersHorizontal size={15} color={filtered ? theme.accent : theme.ink} accessible={false} />
          <Text style={filtered ? styles.selectedSort : styles.sortText}>筛选</Text>
        </Pressable>
        {onToggleGrid ? (
          <IconButton
            label={grid ? '切换为单列' : '切换为双列'}
            icon={grid ? List : LayoutGrid}
            iconOnly
            onPress={onToggleGrid}
          />
        ) : null}
      </View>
      {filtered ? (
        <ScrollView horizontal showsHorizontalScrollIndicator={false}>
          {filters.inStock ? (
            <AppButton
              compact
              variant="ghost"
              icon={X}
              trailingIcon
              label="仅看有货"
              accessibilityLabel="移除仅看有货"
              style={styles.applied}
              onPress={() => onChange({ ...filters, inStock: undefined })}
            />
          ) : null}
          {price ? (
            <AppButton
              compact
              variant="ghost"
              icon={X}
              trailingIcon
              label={price}
              accessibilityLabel={`移除价格筛选 ${price}`}
              style={styles.applied}
              onPress={() => onChange({ inStock: filters.inStock })}
            />
          ) : null}
        </ScrollView>
      ) : null}
    </View>
  );
}
