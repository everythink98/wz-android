import { memo, useCallback, type ReactElement, type ReactNode, type Ref } from 'react';
import { FlatList, Pressable, Text, View, useWindowDimensions } from 'react-native';
import { LayoutGrid, List } from 'lucide-react-native';
import { storeProductPrice, type StoreProduct } from '@/domain/store/catalog';
import { formatStorePrice } from '@/domain/store/store';
import { IconButton } from '@/ui/controls/ButtonControls';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { createCatalogStyles } from './catalogStyles';
import { useStore } from './StoreContext';
import { storeListProps, type StoreList, type StoreRefreshSource } from './storeList';
import { StoreImage, useStoreImages } from './StoreImage';

export function useCanGrid() {
  const { width, fontScale } = useWindowDimensions();
  const { settings } = useReaderThemeStyles(createCatalogStyles);
  return width >= 360 && settings.uiFontScale * fontScale < 1.35;
}

export function ProductGridToggle({ grid, onToggleGrid }: { grid: boolean; onToggleGrid?: () => void }) {
  if (!onToggleGrid) return null;
  return (
    <IconButton
      icon={grid ? List : LayoutGrid}
      iconOnly
      label={grid ? '切换为单列' : '切换为双列'}
      onPress={onToggleGrid}
    />
  );
}

const ProductSummary = memo(function ProductSummary({ product, grid }: { product: StoreProduct; grid: boolean }) {
  const { styles } = useReaderThemeStyles(createCatalogStyles);
  const price = storeProductPrice(product);
  const external = product.productType === 'store';
  const stock = external ? undefined : product.availableStock;
  const inventory =
    stock === undefined ? undefined : stock === -1 ? '库存不限' : stock === 0 ? '已售罄' : `库存 ${stock}`;
  const seller = product.sellerName || product.sellerUsername;
  const tags = [
    external && '外部店铺',
    !grid && product.purchaseTrustLevel && `TL${product.purchaseTrustLevel}+`,
    !grid && !external && product.autoDelivery !== undefined && (product.autoDelivery ? '自动发货' : '卖家发货')
  ].filter(Boolean);
  return (
    <>
      <StoreImage
        uri={product.imageUrl}
        style={grid ? styles.cover : styles.thumbnail}
        fit="contain"
        category={grid ? product.categoryName : undefined}
        kind={product.productType}
      />
      <View style={grid ? styles.gridCopy : styles.copy}>
        <Text numberOfLines={2} style={styles.title}>
          {product.isTestMode ? <Text style={styles.soldOut}>测试商品 </Text> : null}
          {product.isPromoted ? <Text style={styles.promoted}>推广 </Text> : null}
          {product.name}
        </Text>
        {(!grid && seller) || tags.length ? (
          <View style={styles.attributes}>
            {!grid && seller ? (
              <Text numberOfLines={1} style={styles.sellerLabel}>
                {seller}
              </Text>
            ) : null}
            {tags.length ? <Text style={styles.tag}>{tags.join(' · ')}</Text> : null}
          </View>
        ) : null}
        <View renderToHardwareTextureAndroid={grid} style={styles.priceLine}>
          <Text style={[styles.price, stock === 0 && styles.unavailable]}>
            {formatStorePrice(price)}
            <Text style={[styles.unit, stock === 0 && styles.unavailable]}> LDC</Text>
          </Text>
          {product.price !== undefined && price !== undefined && product.price > price ? (
            <Text accessibilityLabel={`原价 ${formatStorePrice(product.price)} LDC`} style={styles.originalPrice}>
              {formatStorePrice(product.price)}
            </Text>
          ) : null}
        </View>
        {inventory || product.soldCount !== undefined ? (
          <View style={styles.inventory}>
            {inventory ? <Text style={stock === 0 ? styles.soldOut : styles.meta}>{inventory}</Text> : null}
            {product.soldCount !== undefined ? <Text style={styles.meta}>已售 {product.soldCount}</Text> : null}
          </View>
        ) : null}
      </View>
    </>
  );
});

interface ProductListProps {
  ref?: Ref<FlatList<StoreProduct>>;
  list: StoreList<StoreProduct>;
  grid?: boolean;
  header?: ReactElement;
  empty: ReactElement;
  onRefresh?: (source: StoreRefreshSource) => void;
  renderAction?: (product: StoreProduct) => ReactNode;
}

export function ProductList({ ref, list, grid = false, header, empty, onRefresh, renderAction }: ProductListProps) {
  const { open, isCurrent } = useStore();
  const { retryImages } = useStoreImages();
  const { styles } = useReaderThemeStyles(createCatalogStyles);
  const { height } = useWindowDimensions();
  // FlatList retains its initial rows. Size this for the viewport, not the page size.
  const initialRows = Math.ceil(height / (grid ? 210 : 120));
  const renderItem = useCallback(
    ({ item }: { item: StoreProduct }) => (
      <View style={grid ? styles.tile : styles.item}>
        <Pressable
          testID={`store-product-${item.id}`}
          accessibilityRole="button"
          accessibilityHint="查看商品详情"
          onPress={() => open({ kind: 'product', productId: item.id })}
          style={({ pressed }) => [grid ? styles.tileContent : styles.itemContent, pressed && styles.pressed]}
        >
          <ProductSummary product={item} grid={grid} />
        </Pressable>
        {renderAction?.(item)}
      </View>
    ),
    [grid, open, renderAction, styles]
  );
  function refresh(source: StoreRefreshSource) {
    if (!isCurrent()) return;
    retryImages();
    onRefresh?.(source);
    list.onRefresh();
  }
  return (
    <FlatList
      ref={ref}
      testID="store-products"
      key={grid ? 'grid' : 'list'}
      numColumns={grid ? 2 : 1}
      style={styles.screen}
      contentContainerStyle={styles.products}
      {...storeListProps(list, empty, header, 'products', refresh)}
      initialNumToRender={initialRows}
      maxToRenderPerBatch={initialRows}
      windowSize={5}
      keyboardDismissMode="on-drag"
      keyboardShouldPersistTaps="handled"
      onEndReachedThreshold={0.4}
      renderItem={renderItem}
    />
  );
}
