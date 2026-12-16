import { useQuery } from '@tanstack/react-query';
import { useCallback } from 'react';
import { Text, View } from 'react-native';
import { TouchableRipple } from 'react-native-paper';
import { ChevronRight, ReceiptText } from 'lucide-react-native';
import { formatDateTime } from '@/domain/forum/presentation';
import type { StoreOrder } from '@/domain/store/commerce';
import { formatStorePrice } from '@/domain/store/store';
import { EmptyText, RecoverableEmptyState } from '@/ui/controls/FeedbackStates';
import { invisible } from '@/ui/theme/layout';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { CollectionsList, usePersonalCollection } from './CollectionsList';
import { useStore } from './StoreContext';
import { StoreEmpty } from './StoreEmpty';
import { OrderStatus } from './OrderStatus';
import { createOrderStyles } from './orderStyles';

function orderKey(item: StoreOrder) {
  return item.orderNo;
}

function orderLabel(order: StoreOrder) {
  return [
    order.productName,
    order.statusLabel,
    order.quantity === undefined ? undefined : `${order.quantity} 件`,
    order.amount === undefined ? undefined : `${formatStorePrice(order.amount)} LDC`,
    formatDateTime(order.createdAt),
    '查看订单详情'
  ]
    .filter(Boolean)
    .join('，');
}

export function OrdersScreen() {
  const { active, gateway, user, status, queryKey, isCurrent, open, scope } = useStore();
  const { styles, theme } = useReaderThemeStyles(createOrderStyles);
  const enabled = Boolean(active && user && status?.features.orderRead);
  const orders = usePersonalCollection<StoreOrder>(
    'orders',
    'buyer',
    async (page, signal) => {
      const { orders: items, nextPage } = await gateway.orders(page, signal);
      return { items, nextPage };
    },
    orderKey
  );
  const pending = useQuery({
    queryKey: [...queryKey, 'orders', 'pending'],
    enabled,
    queryFn: () => gateway.pendingOrders(),
    staleTime: 0,
    refetchOnMount: true,
    retry: false
  });
  function refreshPending() {
    if (enabled && isCurrent()) void pending.refetch({ cancelRefetch: false });
  }
  const renderItem = useCallback(
    ({ item }: { item: StoreOrder }) => (
      <TouchableRipple
        accessibilityRole="button"
        accessibilityLabel={orderLabel(item)}
        onPress={() => open({ kind: 'order', orderNo: item.orderNo })}
      >
        <View style={styles.purchase}>
          <View style={styles.line}>
            <Text style={styles.hint} numberOfLines={1}>
              {item.sellerUsername ? '@' + item.sellerUsername : item.orderNo}
            </Text>
            <OrderStatus order={item} />
          </View>
          <Text style={styles.title} numberOfLines={2}>
            {item.productName}
          </Text>
          <View style={styles.line}>
            <Text style={styles.meta}>{formatDateTime(item.createdAt)}</Text>
            <View style={styles.orderTotal}>
              {item.quantity !== undefined ? <Text style={styles.meta}>共 {item.quantity} 件</Text> : null}
              <Text style={styles.price}>{formatStorePrice(item.amount)} LDC</Text>
              <ChevronRight size={16} color={theme.muted} accessible={false} />
            </View>
          </View>
        </View>
      </TouchableRipple>
    ),
    [open, styles, theme.muted]
  );
  if (!user) return null;
  if (!status?.features.orderRead) return <EmptyText text={status?.message || '暂时无法查看订单'} />;
  return (
    <View
      key={scope}
      style={[styles.flex, !active && invisible]}
      pointerEvents={active ? 'auto' : 'none'}
      importantForAccessibility={active ? 'auto' : 'no-hide-descendants'}
      accessibilityElementsHidden={!active}
    >
      <CollectionsList
        collection={orders}
        onRefresh={refreshPending}
        empty={
          pending.data?.length ? (
            <EmptyText text="暂无其他订单" />
          ) : (
            <StoreEmpty icon={ReceiptText} text="还没有兑换记录" />
          )
        }
        ListHeaderComponent={
          <View>
            {pending.isError ? (
              <RecoverableEmptyState message="未能读取待核对订单" actionLabel="重试" onAction={refreshPending} />
            ) : null}
            {pending.data?.map((intent) => (
              <TouchableRipple
                key={intent.productId}
                accessibilityRole="button"
                accessibilityLabel={`核对商品 ${intent.productId} 的订单，${intent.quantity} 件，${formatStorePrice(intent.expectedAmount)} LDC`}
                onPress={() => open({ kind: 'checkout', productId: intent.productId })}
              >
                <View style={styles.purchase}>
                  <View style={styles.line}>
                    <Text style={styles.title}>订单待核对</Text>
                    <View style={styles.info}>
                      <Text style={styles.status}>去核对</Text>
                      <ChevronRight size={16} color={theme.accent} accessible={false} />
                    </View>
                  </View>
                  <Text style={styles.meta}>商品编号 {intent.productId}</Text>
                  <Text style={styles.label}>
                    {intent.quantity} 件 · {formatStorePrice(intent.expectedAmount)} LDC
                  </Text>
                </View>
              </TouchableRipple>
            ))}
          </View>
        }
        renderItem={renderItem}
      />
    </View>
  );
}
