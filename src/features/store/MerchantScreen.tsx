import { LayoutGrid, List, ShoppingBag } from 'lucide-react-native';
import { useState } from 'react';
import { Text, View } from 'react-native';
import type { StoreMerchantPage, StoreMerchantRef } from '@/domain/store/catalog';
import { IconButton } from '@/ui/controls/ButtonControls';
import { EmptyText } from '@/ui/controls/FeedbackStates';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { ProductList, useCanGrid } from './ProductList';
import { useStore } from './StoreContext';
import { StoreImage } from './StoreImage';
import { StoreEmpty } from './StoreEmpty';
import { createCatalogStyles } from './catalogStyles';
import { useCatalogListing } from './useCatalogListing';

function MerchantHeader({
  page: { merchant, stats },
  grid,
  onToggleGrid
}: {
  page: StoreMerchantPage;
  grid: boolean;
  onToggleGrid?: () => void;
}) {
  const { styles } = useReaderThemeStyles(createCatalogStyles);
  const identity = [
    merchant.name ? '@' + merchant.username : undefined,
    merchant.site,
    merchant.trustLevel !== undefined ? 'TL' + merchant.trustLevel : undefined
  ].filter(Boolean);
  const summary = [
    stats.totalListedCount !== undefined ? '累计上架 ' + stats.totalListedCount : undefined,
    stats.totalSoldCount !== undefined ? '累计售出 ' + stats.totalSoldCount : undefined
  ].filter(Boolean);
  return (
    <View style={styles.merchant}>
      <View style={styles.seller}>
        <StoreImage uri={merchant.avatar} style={styles.avatar} kind="merchant" />
        <View style={styles.copy}>
          <Text accessibilityRole="header" style={styles.name}>
            {merchant.name || '@' + merchant.username}
          </Text>
          {identity.length > 0 ? <Text style={styles.meta}>{identity.join(' · ')}</Text> : null}
          {summary.length > 0 ? <Text style={styles.meta}>{summary.join(' · ')}</Text> : null}
        </View>
      </View>
      <View style={styles.merchantProducts}>
        <Text accessibilityRole="header" style={styles.title}>
          在售商品{stats.onlineCount !== undefined ? ' ' + stats.onlineCount : ''}
        </Text>
        {onToggleGrid ? (
          <IconButton
            icon={grid ? List : LayoutGrid}
            iconOnly
            label={grid ? '切换为单列' : '切换为双列'}
            onPress={onToggleGrid}
          />
        ) : null}
      </View>
    </View>
  );
}

export function MerchantScreen({ merchant }: { merchant: StoreMerchantRef }) {
  const { gateway, status, queryKey } = useStore();
  const canGrid = useCanGrid();
  const [gridChoice, setGridChoice] = useState<boolean>();
  const readable = !!status?.features.publicBrowse && !!status.features.productListRead;
  const { firstPage, list } = useCatalogListing<StoreMerchantPage>(
    [...queryKey, 'merchant', merchant],
    readable,
    ({ pageParam, signal }) => gateway.merchant(merchant, pageParam, signal)
  );
  if (!readable) return <EmptyText text={status?.message || '商家主页暂时不可用'} />;
  const grid = canGrid && (gridChoice ?? (list.items.length > 1 || list.query.hasNextPage));
  return (
    <ProductList
      list={list}
      grid={grid}
      header={
        firstPage ? (
          <MerchantHeader
            page={firstPage}
            grid={grid}
            onToggleGrid={canGrid && list.items.length ? () => setGridChoice(!grid) : undefined}
          />
        ) : undefined
      }
      empty={<StoreEmpty icon={ShoppingBag} text="该商家暂无在售商品" />}
    />
  );
}
