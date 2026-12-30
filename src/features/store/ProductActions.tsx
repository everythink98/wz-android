import { useQuery } from '@tanstack/react-query';
import { Bell, ExternalLink, Heart } from 'lucide-react-native';
import { useRef, useState } from 'react';
import { Text, View } from 'react-native';
import { storePurchaseBlock, type StoreProduct } from '@/domain/store/catalog';
import { StoreError } from '@/domain/store/store';
import { AppDialog } from '@/ui/controls/appDialog';
import { AppButton, IconButton } from '@/ui/controls/ButtonControls';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { useStore } from './StoreContext';
import { usePersonalWrite } from './personalWrite';
import { createProductStyles } from './productStyles';

function Restock({ productId }: { productId: string }) {
  const { styles } = useReaderThemeStyles(createProductStyles);
  const { user, active, queryKey, gateway, connect, isCurrent } = useStore();
  const { run, pending } = usePersonalWrite();
  const subscription = useQuery({
    queryKey: [...queryKey, 'restock', productId],
    queryFn: ({ signal }) => gateway.restockStatus(productId, signal),
    enabled: active && !!user,
    retry: false
  });
  if (!user)
    return <AppButton style={styles.primary} label="连接后订阅补货" icon={Bell} variant="primary" onPress={connect} />;
  if (subscription.isError)
    return (
      <AppButton
        style={styles.primary}
        label="重查提醒状态"
        loading={subscription.isFetching}
        onPress={() => {
          if (isCurrent()) void subscription.refetch({ cancelRefetch: false });
        }}
      />
    );
  return (
    <AppButton
      style={styles.primary}
      icon={Bell}
      loading={subscription.isFetching || !!pending}
      label={subscription.data ? '已订阅补货提醒' : '到货提醒'}
      variant="primary"
      disabled={subscription.data !== false}
      onPress={() => {
        if (subscription.data !== false) return;
        run({
          id: 'restock',
          unknown: '订阅结果待核对，请刷新商品',
          invalidate: [['restock', productId]],
          send: async (signal) => {
            await gateway.subscribeRestock(productId, signal);
            return '已订阅，补货后请查看士多系统消息';
          }
        });
      }}
    />
  );
}

export function ProductActions({ product, refreshing = false }: { product: StoreProduct; refreshing?: boolean }) {
  const { styles } = useReaderThemeStyles(createProductStyles);
  const { user, isCurrent, gateway, open, openExternal, connect, status, notify } = useStore();
  const { run, pending, getSignal, visit } = usePersonalWrite();
  const request = useRef<AbortSignal | null>(null);
  const [checking, setChecking] = useState<typeof visit>();
  const { id, isFavorited, productType } = product;
  const external = productType === 'store';
  const soldOut = product.availableStock === 0;
  const connectFirst =
    !user && (external ? !!product.purchaseTrustLevel : productType === 'normal' || productType === 'cdk');
  const reason = storePurchaseBlock(product, user, status);
  const blocked = reason && !(connectFirst && external);
  const label = connectFirst ? '连接后兑换' : external ? '前往商家网站' : '立即兑换';

  async function visitSeller() {
    const signal = getSignal();
    if (!signal || request.current === signal) return;
    request.current = signal;
    setChecking(visit);
    try {
      const url = await gateway.externalLink(id, signal);
      if (getSignal() !== signal) return;
      AppDialog.confirm(
        '前往商家网站？',
        '即将打开 ' + new URL(url).hostname + '，后续交易由第三方处理。',
        { text: '前往', onPress: () => openExternal(url) },
        { signal }
      );
    } catch (error) {
      if (getSignal() === signal) notify(error instanceof StoreError ? error.message : '无法获取商家地址');
    } finally {
      if (request.current === signal) {
        request.current = null;
        setChecking(undefined);
      }
    }
  }
  function favorite() {
    if (!user) {
      connect();
      return;
    }
    if (refreshing || isFavorited === undefined) return;
    run({
      id: 'favorite',
      invalidate: [['product'], ['favorites']],
      unknown: '收藏结果暂未确认，请刷新商品',
      send: async (signal) => {
        await gateway.setFavorite(id, !isFavorited, signal);
        return isFavorited ? '已取消收藏' : '已加入收藏';
      }
    });
  }
  return (
    <View style={styles.actionRow}>
      <IconButton
        icon={Heart}
        ghost
        active={!!isFavorited}
        label={isFavorited ? '取消收藏' : '收藏'}
        loading={!!pending}
        disabled={!!user && (refreshing || isFavorited === undefined)}
        onPress={favorite}
      />
      {soldOut && productType === 'cdk' ? (
        <Restock productId={id} />
      ) : blocked ? (
        <Text style={[styles.caption, styles.flex]}>{reason}</Text>
      ) : (
        <AppButton
          style={styles.primary}
          variant="solid"
          size="lg"
          label={external && connectFirst ? '连接后访问商家' : label}
          icon={external ? ExternalLink : undefined}
          loading={checking === visit}
          onPress={() => {
            if (!isCurrent() || blocked) return;
            if (connectFirst) connect();
            else if (external) void visitSeller();
            else open({ kind: 'checkout', productId: id });
          }}
        />
      )}
    </View>
  );
}
