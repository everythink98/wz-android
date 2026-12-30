import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronRight, Package, X, Zap } from 'lucide-react-native';
import { useContext, useState } from 'react';
import { Modal, Pressable, Text, View } from 'react-native';
import { SafeAreaInsetsContext } from 'react-native-safe-area-context';
import { formatDateTime } from '@/domain/forum/presentation';
import { storeProductPrice, type StoreProduct, type StorePurchaseLimit } from '@/domain/store/catalog';
import { formatStorePrice, StoreError } from '@/domain/store/store';
import { AppButton, IconButton } from '@/ui/controls/ButtonControls';
import { LoadingState, RecoverableEmptyState } from '@/ui/controls/FeedbackStates';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { ProductActions } from './ProductActions';
import { ProductComments } from './ProductComments';
import { ProductDescription } from './ProductDescription';
import { createProductStyles } from './productStyles';
import { confirmProductSummary } from './productStock';
import { StoreImage, useStoreImages } from './StoreImage';
import { useStore } from './StoreContext';

function limitSummary(limit?: StorePurchaseLimit) {
  if (!limit || limit.mode === 'none' || limit.bypassed) return;
  const period =
    limit.mode === 'per_order'
      ? '每单'
      : limit.periodDays === 1
        ? '每人每天'
        : limit.periodDays
          ? '每人每 ' + limit.periodDays + ' 天'
          : '每人';
  const remaining = limit.remainingQuantity === undefined ? '' : '，还可兑换 ' + limit.remainingQuantity + ' 件';
  return period + '限 ' + limit.quantity + ' 件' + remaining;
}

function ProductCover({ product }: { product: StoreProduct }) {
  const { styles } = useReaderThemeStyles(createProductStyles);
  const { active, isCurrent } = useStore();
  const [preview, show] = useState(false);
  const safe = useContext(SafeAreaInsetsContext);
  if (!active && preview) show(false);
  if (!product.imageUrl) return null;
  return (
    <>
      <StoreImage
        uri={product.imageUrl}
        style={styles.hero}
        fit="contain"
        onPreview={() => {
          if (isCurrent()) show(true);
        }}
      />
      {preview ? (
        <Modal
          visible
          statusBarTranslucent
          navigationBarTranslucent
          onRequestClose={() => show(false)}
          animationType="fade"
        >
          <View style={[styles.preview, { paddingTop: safe?.top, paddingBottom: safe?.bottom }]}>
            <IconButton icon={X} iconOnly label="关闭大图" onPress={() => show(false)} />
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={product.name + '，关闭大图'}
              style={styles.preview}
              onPress={() => show(false)}
            >
              <StoreImage
                kind="preview"
                uri={product.imageUrl}
                label={product.name}
                style={styles.preview}
                fit="contain"
              />
            </Pressable>
          </View>
        </Modal>
      ) : null}
    </>
  );
}

function Summary({ product }: { product: StoreProduct }) {
  const { styles, theme } = useReaderThemeStyles(createProductStyles);
  const { open } = useStore();
  const { sellerUsername: username, sellerName, availableStock: stock, productType, purchaseLimit: limit } = product;
  const external = productType === 'store';
  const price = storeProductPrice(product);
  const showDelivery = !external && product.autoDelivery !== undefined;
  const DeliveryIcon = product.autoDelivery ? Zap : Package;
  const tags = [
    product.isTestMode && '测试商品',
    product.isPromoted && '推广',
    product.categoryName,
    external ? '外部店铺' : productType === 'cdk' ? (product.sharedCdkEnabled ? '共享卡密' : '独立卡密') : undefined
  ].filter(Boolean);
  const summary = limitSummary(limit);
  return (
    <>
      <View style={styles.section}>
        <View style={styles.line}>
          <View style={styles.prices}>
            <Text style={styles.price}>
              {formatStorePrice(price)} <Text style={styles.currency}>LDC</Text>
            </Text>
            {product.price !== undefined && price !== undefined && product.price > price ? (
              <Text accessibilityLabel={`原价 ${formatStorePrice(product.price)} LDC`} style={styles.original}>
                {formatStorePrice(product.price)}
              </Text>
            ) : null}
          </View>
          {product.soldCount !== undefined ? <Text style={styles.caption}>已售 {product.soldCount}</Text> : null}
        </View>
        <Text selectable accessibilityRole="header" style={styles.title}>
          {product.name}
        </Text>
        {tags.length ? <Text style={styles.caption}>{tags.join('  ·  ')}</Text> : null}
        {showDelivery || (!external && stock !== undefined) ? (
          <View style={styles.fulfillment}>
            {showDelivery ? (
              <View style={styles.method}>
                <DeliveryIcon size={16} color={theme.accent} strokeWidth={1.85} accessible={false} />
                <Text style={styles.badge}>{product.autoDelivery ? '自动发货' : '卖家发货'}</Text>
              </View>
            ) : null}
            {!external && stock !== undefined ? (
              <Text style={stock === 0 ? styles.danger : styles.caption}>
                {stock === -1 ? '库存不限' : stock === 0 ? '已售罄' : '库存 ' + stock + ' 件'}
              </Text>
            ) : null}
          </View>
        ) : null}
        {summary || product.purchaseTrustLevel ? (
          <View style={styles.conditions}>
            {summary ? <Text style={styles.caption}>{summary}</Text> : null}
            {product.purchaseTrustLevel ? (
              <Text style={styles.caption}>需 TL{product.purchaseTrustLevel} 及以上</Text>
            ) : null}
          </View>
        ) : null}
        {limit?.nextAvailableAt ? (
          <Text style={styles.caption}>下次可兑换时间 {formatDateTime(limit.nextAvailableAt)}</Text>
        ) : null}
      </View>
      {username ? (
        <Pressable
          style={({ pressed }) => [styles.seller, pressed && styles.pressed]}
          accessibilityRole="button"
          accessibilityLabel={'进入店铺 ' + username}
          onPress={() =>
            open({ kind: 'merchant', merchant: { username, site: product.sellerSite, userId: product.sellerUserId } })
          }
        >
          <StoreImage uri={product.sellerAvatar} style={styles.avatar} kind="merchant" />
          <View style={styles.label}>
            <Text numberOfLines={1} style={styles.strong}>
              {sellerName || username}
            </Text>
            <Text numberOfLines={1} style={styles.caption}>
              @{username}
              {product.sellerSite ? ' · ' + product.sellerSite : ''}
            </Text>
          </View>
          <View style={styles.enter}>
            <Text style={styles.badge}>进店</Text>
            <ChevronRight size={16} color={theme.accent} accessible={false} />
          </View>
        </Pressable>
      ) : null}
    </>
  );
}

export function ProductScreen({ productId }: { productId: string }) {
  const { styles } = useReaderThemeStyles(createProductStyles);
  const { scope, status, active, queryKey, gateway, isCurrent } = useStore();
  const client = useQueryClient();
  const readable = !!status?.features.publicBrowse;
  const query = useQuery({
    queryKey: [...queryKey, 'product', productId],
    queryFn: async ({ signal }) => {
      const product = await gateway.product(productId, signal);
      if (isCurrent() && !signal.aborted) confirmProductSummary(client, queryKey, product);
      return product;
    },
    enabled: active && readable,
    staleTime: 0,
    refetchOnMount: true,
    retry: false
  });
  const { retryImages } = useStoreImages();
  function refresh() {
    if (!isCurrent()) return;
    retryImages();
    void query.refetch({ cancelRefetch: false });
    void client.invalidateQueries({ queryKey: [...queryKey, 'restock', query.data?.id ?? productId] });
  }
  if (query.isPending) return <LoadingState text="正在加载商品" />;
  const unavailable = query.error instanceof StoreError && [401, 403, 404, 410].includes(query.error.status);
  if (!query.data || unavailable)
    return (
      <RecoverableEmptyState
        message={query.error instanceof StoreError ? query.error.message : '商品信息加载失败'}
        actionLabel="重新加载"
        onAction={refresh}
      />
    );
  const product = query.data;
  const native = product.productType === 'normal' || product.productType === 'cdk';
  return (
    <View key={scope} style={styles.screen}>
      <ProductComments
        productId={product.id}
        enabled={native}
        refreshing={query.isRefetching}
        onRefresh={refresh}
        header={
          <View style={styles.inset}>
            <ProductCover key={product.imageUrl} product={product} />
            <Summary product={product} />
            {product.description ? (
              <View style={styles.section}>
                <Text accessibilityRole="header" style={styles.heading}>
                  商品说明
                </Text>
                <ProductDescription text={product.description} />
              </View>
            ) : null}
          </View>
        }
      />
      {query.isError ? (
        <View style={styles.actionRow}>
          <Text style={[styles.caption, styles.flex]} accessibilityLiveRegion="polite">
            更新失败，请先核对最新价格和库存
          </Text>
          <AppButton label="重新加载" onPress={refresh} loading={query.isFetching} />
        </View>
      ) : (
        <ProductActions product={product} refreshing={query.fetchStatus !== 'idle'} />
      )}
    </View>
  );
}
