import { RefreshControl, ScrollView, Text, View } from 'react-native';
import { Copy, ExternalLink, Eye, LockKeyhole, RefreshCw, Store } from 'lucide-react-native';
import * as Clipboard from 'expo-clipboard';
import { formatDateTime } from '@/domain/forum/presentation';
import type { StoreOrder } from '@/domain/store/commerce';
import { formatStorePrice, STORE_ORIGIN } from '@/domain/store/store';
import { AppButton, IconButton } from '@/ui/controls/ButtonControls';
import { ModalSheetFrame, ModalSheetHeader } from '@/ui/controls/ModalSheetFrame';
import { EmptyText, LoadingState, RecoverableEmptyState } from '@/ui/controls/FeedbackStates';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { OrderAmounts } from './OrderAmounts';
import { OrderStatus } from './OrderStatus';
import { useStore } from './StoreContext';
import { createOrderStyles } from './orderStyles';
import { useOrderDetail } from './useOrderDetail';

const refundLabels = new Map([
  ['requested', '等待卖家处理'],
  ['negotiating', '买卖双方协商中'],
  ['processing', '退款处理中'],
  ['unknown', '退款结果待核对'],
  ['rejected', '退款申请已被拒绝'],
  ['failed', '退款失败'],
  ['refunded', '已退款']
]);

function orderHint(order: StoreOrder) {
  if (order.refundStatus && refundLabels.has(order.refundStatus)) return refundLabels.get(order.refundStatus);
  if (order.paymentConfirming) return '士多正在确认支付状态，请勿重复支付。';
  if (order.displayStatus === 'pending') {
    if (order.expireAt) return `请在 ${formatDateTime(order.expireAt)} 前完成支付。`;
    if (order.canPay) return '请前往 LDC 收银台完成支付。';
    return '暂时无法获取支付信息，请刷新订单。';
  }
  if (order.displayStatus === 'paid') {
    const estimate = order.fulfillmentDeadline
      ? `预计在 ${formatDateTime(order.fulfillmentDeadline)} 前发货。`
      : '已付款，等待发货。';
    return order.deliveryType === 'manual' ? estimate + '如需获取服务，请联系卖家。' : estimate;
  }
}

function OrderTimeline({ order }: { order: StoreOrder }) {
  const { styles } = useReaderThemeStyles(createOrderStyles);
  const history = [
    ['已创建', order.createdAt],
    ['已付款', order.paidAt],
    ['已发货', order.deliveredAt],
    ['已完成', order.completedAt],
    ['已取消', order.cancelledAt],
    ['已退款', order.refundedAt]
  ]
    .filter(([, date]) => date)
    .reverse();
  if (!history.length) return null;
  return (
    <View style={styles.section}>
      <Text style={styles.title} accessibilityRole="header">
        订单进度
      </Text>
      <View>
        {history.map(([event, date], index) => (
          <View key={event} style={styles.event}>
            <View style={styles.track}>
              {index > 0 ? <View style={styles.before} /> : null}
              <View style={[styles.marker, index === 0 && styles.latest]} />
              {index < history.length - 1 ? <View style={styles.after} /> : null}
            </View>
            <View style={[styles.line, styles.flex, index < history.length - 1 && styles.eventSpacing]}>
              <Text style={index === 0 ? styles.status : styles.meta}>{event}</Text>
              <Text style={styles.meta}>{formatDateTime(date)}</Text>
            </View>
          </View>
        ))}
      </View>
    </View>
  );
}

function OrderDelivery({
  content,
  copy,
  visible,
  disabled,
  setVisible
}: {
  content: string;
  copy: (value: string) => void;
  visible: boolean;
  disabled: boolean;
  setVisible: (visible: boolean) => void;
}) {
  const { styles, theme } = useReaderThemeStyles(createOrderStyles);
  const hide = () => setVisible(false);
  return (
    <View style={styles.receipt}>
      <View style={styles.group}>
        <View style={styles.info}>
          <LockKeyhole size={17} color={theme.accent} accessible={false} />
          <Text style={styles.title} accessibilityRole="header">
            收货内容
          </Text>
        </View>
        <Text style={styles.meta}>请在安全环境下查看</Text>
      </View>
      <AppButton
        icon={Eye}
        label="查看内容"
        variant="solid"
        style={styles.button}
        disabled={disabled}
        onPress={() => setVisible(true)}
      />
      {visible ? (
        <ModalSheetFrame visible keyboardAvoiding={false} backdropLabel="关闭收货内容" onRequestClose={hide}>
          <ModalSheetHeader title="收货内容" closeLabel="隐藏内容" onClose={hide} />
          <ScrollView style={styles.sheetList}>
            <Text selectable style={styles.delivery}>
              {content}
            </Text>
          </ScrollView>
          <AppButton
            label="复制收货内容"
            icon={Copy}
            variant="solid"
            style={styles.copyDelivery}
            onPress={() => copy(content)}
          />
        </ModalSheetFrame>
      ) : null}
    </View>
  );
}

export function OrderDetailScreen({ orderNo }: { orderNo: string }) {
  const { active, owned, scope, user, status } = useStore();
  if (!owned || !user) return null;
  if (!status?.features.orderRead) return active ? <EmptyText text={status?.message || '暂时无法查看订单'} /> : null;
  return <OrderDetailView key={JSON.stringify([scope, orderNo])} orderNo={orderNo} />;
}

function OrderDetailView({ orderNo }: { orderNo: string }) {
  const { styles, theme } = useReaderThemeStyles(createOrderStyles);
  const { active, notify, status, openExternal } = useStore();
  const { state, refresh, check, pay, cancel, ready, setDeliveryVisible } = useOrderDetail(orderNo);

  if (!active) return null;
  if (state.phase === 'opening' || state.phase === 'cashier') return <LoadingState text="正在读取订单" />;
  if (state.phase === 'failed')
    return <RecoverableEmptyState message={state.message} actionLabel="刷新订单" onAction={refresh} />;
  const { order, phase, revealed } = state;
  const hint =
    order.canPay && !status?.features.orderPayment ? status?.message || '士多暂时无法支付。' : orderHint(order);
  const busy = phase !== 'ready';
  const canCancel = order.canCancel && status?.features.orderCancel;
  const canCheck = order.canRefresh && status?.features.orderPayment;
  const canPay = order.canPay && order.amount !== undefined && status?.features.orderPayment;
  const afterSale =
    refundLabels.has(order.refundStatus ?? '') ||
    ['paid', 'delivered', 'completed', 'refund_pending', 'refund_failed', 'refunded', 'external_dispute'].includes(
      order.displayStatus
    );

  async function copy(value: string) {
    if (!ready()) return;
    const copied = await Clipboard.setStringAsync(value).catch(() => false);
    if (!ready()) return;
    if (copied && revealed) setDeliveryVisible(false);
    notify(copied ? (revealed ? '已复制收货内容' : '已复制订单编号') : '复制失败，请重试');
  }
  return (
    <View style={styles.screen}>
      <ScrollView
        style={styles.flex}
        contentContainerStyle={styles.content}
        refreshControl={
          <RefreshControl
            refreshing={phase === 'refreshing'}
            enabled={!busy}
            colors={[theme.accent]}
            onRefresh={refresh}
          />
        }
      >
        <View style={styles.overview}>
          <View style={styles.line}>
            <OrderStatus order={order} heading />
            <IconButton icon={RefreshCw} label="刷新订单" iconOnly onPress={refresh} disabled={busy} />
          </View>
          {hint && (!state.message || order.paymentConfirming) ? <Text style={styles.label}>{hint}</Text> : null}
          {state.message ? (
            <Text style={styles.error} accessibilityLiveRegion="polite">
              {state.message}
            </Text>
          ) : null}
          {canCheck ? (
            <AppButton
              label="核对支付状态"
              variant="primary"
              style={styles.checkPayment}
              disabled={busy}
              loading={phase === 'checking'}
              onPress={check}
            />
          ) : null}
          <Text style={styles.title}>{order.productName}</Text>
          <View style={styles.line}>
            {order.sellerUsername ? (
              <View style={styles.info}>
                <Store size={15} color={theme.muted} accessible={false} />
                <Text style={styles.hint}>@{order.sellerUsername}</Text>
              </View>
            ) : null}
            <View style={styles.info}>
              {order.quantity !== undefined ? <Text style={styles.meta}>共 {order.quantity} 件</Text> : null}
              {order.deliveryType ? (
                <Text style={styles.meta}>{order.deliveryType === 'auto' ? '自动发货' : '卖家发货'}</Text>
              ) : null}
            </View>
          </View>
        </View>
        {order.deliveryContent ? (
          <OrderDelivery
            content={order.deliveryContent}
            copy={copy}
            visible={!busy && !!revealed}
            disabled={busy}
            setVisible={setDeliveryVisible}
          />
        ) : null}
        <OrderAmounts
          originalPrice={order.originalPrice}
          productSubtotal={order.productSubtotal}
          couponDiscountAmount={order.couponDiscountAmount}
          amount={order.amount}
        />
        <OrderTimeline order={order} />
        <View style={styles.section}>
          <View style={styles.orderNumber}>
            <View style={styles.copy}>
              <Text style={styles.label}>订单编号</Text>
              <Text selectable style={styles.meta}>
                {orderNo}
              </Text>
            </View>
            <IconButton label="复制订单编号" icon={Copy} iconOnly disabled={busy} onPress={() => void copy(orderNo)} />
          </View>
          {canCancel ? (
            <AppButton
              label="取消订单"
              variant="ghost"
              style={styles.button}
              disabled={busy}
              loading={phase === 'cancelling'}
              onPress={cancel}
            />
          ) : null}
        </View>
        {afterSale ? (
          <View style={styles.footer}>
            <AppButton
              label="前往士多处理售后"
              variant="ghost"
              icon={ExternalLink}
              disabled={busy}
              style={styles.button}
              onPress={() => openExternal(`${STORE_ORIGIN}/order/${encodeURIComponent(orderNo)}?role=buyer`)}
            />
          </View>
        ) : null}
      </ScrollView>
      {canPay ? (
        <View style={styles.dock}>
          <View style={styles.line}>
            <Text style={styles.total}>{formatStorePrice(order.amount)} LDC</Text>
            <AppButton
              label="继续支付"
              size="lg"
              variant="solid"
              style={styles.primary}
              disabled={busy}
              loading={phase === 'paying'}
              onPress={pay}
            />
          </View>
        </View>
      ) : null}
    </View>
  );
}
