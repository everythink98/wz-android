import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  ChevronLeft,
  LayoutGrid,
  List,
  ReceiptText,
  Search,
  SlidersHorizontal,
  UserRound,
  X
} from 'lucide-react-native';
import { useRef, useState, type ComponentRef } from 'react';
import { Keyboard, Pressable, ScrollView, Text, View, useWindowDimensions } from 'react-native';
import { Searchbar } from 'react-native-paper';
import type { StoreCategory, StoreSort } from '@/domain/store/catalog';
import { formatStorePrice } from '@/domain/store/store';
import { recordUserInteraction } from '@/platform/network/userPresence';
import { AppButton, IconButton } from '@/ui/controls/ButtonControls';
import { DisclosureChevron } from '@/ui/controls/ExpandableControls';
import { PopupMenu, PopupMenuItem } from '@/ui/controls/PopupMenu';
import { ScreenTopBar, ScreenTopBarActions } from '@/ui/controls/ScreenTopBar';
import { verticalPopupPosition } from '@/ui/controls/popupPlacement';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { CatalogFilterSheet, hasCatalogFilters, type CatalogFilters } from './CatalogFilters';
import { useStore } from './StoreContext';
import { createCatalogStyles } from './catalogStyles';

export function CatalogTopBar({
  searchOpen,
  onToggleSearch,
  onTop
}: {
  searchOpen?: boolean;
  onToggleSearch?: () => void;
  onTop?: () => void;
}) {
  const { back, open } = useStore();
  const { styles } = useReaderThemeStyles(createCatalogStyles);
  return (
    <ScreenTopBar>
      <IconButton iconOnly icon={ChevronLeft} iconSize={24} label="返回" onPress={back} />
      <Pressable
        accessibilityRole={onTop ? 'button' : 'header'}
        accessibilityHint={onTop ? '回到商品列表顶部' : undefined}
        style={styles.heading}
        disabled={!onTop}
        onPress={onTop}
      >
        <Text style={styles.headingText} numberOfLines={1}>
          LD 士多
        </Text>
      </Pressable>
      <ScreenTopBarActions>
        {onToggleSearch ? (
          <IconButton
            iconOnly
            icon={searchOpen ? X : Search}
            label={searchOpen ? '关闭商品搜索' : '展开商品搜索'}
            onPress={onToggleSearch}
          />
        ) : null}
        <IconButton iconOnly icon={ReceiptText} label="我的订单" onPress={() => open({ kind: 'orders' })} />
        <IconButton iconOnly icon={UserRound} label="我的士多" onPress={() => open({ kind: 'personal' })} />
      </ScreenTopBarActions>
    </ScreenTopBar>
  );
}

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
      autoFocus={target === '商品' && !search}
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

export function AppliedCatalogFilters({
  filters,
  onChange
}: {
  filters: CatalogFilters;
  onChange: (filters: CatalogFilters) => void;
}) {
  const { styles } = useReaderThemeStyles(createCatalogStyles);
  const price = priceFilter(filters);
  return (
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
  );
}

const sortOptions = [
  { id: 'default', name: '综合' },
  { id: 'newest', name: '最新' },
  { id: 'sales', name: '销量' }
] as const;

type CatalogPanel = 'category' | 'sort' | 'filters';

export function CatalogToolbar({
  categories,
  categoryId,
  onCategory,
  sort,
  onSort,
  filters,
  onChange,
  grid,
  onToggleGrid
}: {
  categories: readonly StoreCategory[];
  categoryId?: string;
  onCategory: (id: string) => void;
  sort: StoreSort;
  onSort: (sort: StoreSort) => void;
  filters: CatalogFilters;
  onChange: (filters: CatalogFilters) => void;
  grid: boolean;
  onToggleGrid?: () => void;
}) {
  const { active, isCurrent } = useStore();
  const { styles, theme, settings } = useReaderThemeStyles(createCatalogStyles);
  const { width, height, fontScale } = useWindowDimensions();
  const [panel, setPanel] = useState<CatalogPanel>();
  const [bar, setBar] = useState({ x: 0, y: 0, height: 0 });
  const [sortLeft, setSortLeft] = useState(0);
  if (panel && (!active || (panel === 'category' && !categories.length))) setPanel(undefined);

  const compact = width < 360 * settings.uiFontScale * fontScale;
  const categoryOptions = [{ id: '', name: '全部分类' }, ...categories];
  const category = categoryOptions.find((item) => item.id === categoryId)?.name ?? '选择分类';
  const sortLabel = sortOptions.find((item) => item.id === sort)?.name;
  const filtered = hasCatalogFilters(filters);
  const prices = sort === 'price_asc' || sort === 'price_desc';
  const priceLabel =
    sort === 'price_asc' ? '价格升序，切换为降序' : sort === 'price_desc' ? '价格降序，切换为升序' : '价格从低到高';
  const PriceIcon = sort === 'price_asc' ? ArrowUp : sort === 'price_desc' ? ArrowDown : ArrowUpDown;
  function show(next: CatalogPanel) {
    if (!isCurrent()) return;
    Keyboard.dismiss();
    setPanel(next);
  }
  function close() {
    setPanel(undefined);
  }
  function selectSort(value: StoreSort) {
    if (!isCurrent()) return;
    Keyboard.dismiss();
    close();
    onSort(value);
  }
  return (
    <View style={styles.toolbar} onLayout={({ nativeEvent }) => setBar(nativeEvent.layout)}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`商品分类，${category}`}
        accessibilityState={{ expanded: panel === 'category', disabled: !categories.length }}
        disabled={!categories.length}
        style={({ pressed }) => [styles.choice, styles.category, pressed && styles.pressed]}
        onPress={() => show('category')}
      >
        <Text style={[categoryId ? styles.selectedSort : styles.sortText, styles.choiceLabel]} numberOfLines={1}>
          {compact && categoryId === '' ? '全部' : category}
        </Text>
        <DisclosureChevron expanded={panel === 'category'} size={15} color={categoryId ? theme.accent : theme.muted} />
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={sortLabel ? `商品排序，${sortLabel}` : '商品排序'}
        accessibilityState={{ expanded: panel === 'sort' }}
        style={({ pressed }) => [styles.choice, pressed && styles.pressed]}
        onLayout={({ nativeEvent }) => setSortLeft(nativeEvent.layout.x)}
        onPress={() => show('sort')}
      >
        <Text style={prices ? styles.sortText : styles.selectedSort}>{sortLabel ?? '排序'}</Text>
        <DisclosureChevron expanded={panel === 'sort'} size={15} color={prices ? theme.muted : theme.accent} />
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ selected: prices }}
        accessibilityLabel={priceLabel}
        style={({ pressed }) => [styles.choice, pressed && styles.pressed]}
        onPress={() => selectSort(sort === 'price_asc' ? 'price_desc' : 'price_asc')}
      >
        <Text style={prices ? styles.selectedSort : styles.sortText}>价格</Text>
        <PriceIcon size={15} color={prices ? theme.accent : theme.muted} accessible={false} />
      </Pressable>
      <View style={styles.separator} />
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ selected: filtered }}
        accessibilityLabel="筛选商品"
        style={({ pressed }) => [styles.filter, !compact && styles.filterWithText, pressed && styles.pressed]}
        onPress={() => show('filters')}
      >
        <SlidersHorizontal size={compact ? 18 : 15} color={filtered ? theme.accent : theme.ink} accessible={false} />
        {!compact ? <Text style={filtered ? styles.selectedSort : styles.sortText}>筛选</Text> : null}
      </Pressable>
      {onToggleGrid ? (
        <IconButton
          label={grid ? '切换为单列' : '切换为双列'}
          icon={grid ? List : LayoutGrid}
          iconOnly
          onPress={onToggleGrid}
        />
      ) : null}
      {panel === 'sort' || panel === 'category' ? (
        <PopupMenu
          visible
          scrollable
          accessibilityLabel={panel === 'category' ? '关闭分类菜单' : '关闭排序菜单'}
          placementStyle={[
            styles.menu,
            {
              left: bar.x + (panel === 'category' ? 10 : sortLeft),
              ...verticalPopupPosition(bar.y, bar.height, height)
            }
          ]}
          onRequestClose={close}
        >
          {panel === 'category'
            ? categoryOptions.map(({ id, name }, index) => (
                <PopupMenuItem
                  key={id}
                  label={name}
                  selected={id === categoryId}
                  last={index === categoryOptions.length - 1}
                  onPress={() => {
                    if (!isCurrent()) return;
                    close();
                    onCategory(id);
                  }}
                />
              ))
            : sortOptions.map(({ id, name }, index) => (
                <PopupMenuItem
                  key={id}
                  label={name}
                  selected={id === sort}
                  last={index === sortOptions.length - 1}
                  onPress={() => selectSort(id)}
                />
              ))}
        </PopupMenu>
      ) : null}
      {panel === 'filters' ? (
        <CatalogFilterSheet
          filters={filters}
          onClose={close}
          onApply={(next) => {
            if (!isCurrent()) return;
            close();
            onChange(next);
          }}
        />
      ) : null}
    </View>
  );
}
