import { useEffect, useState } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { TouchableRipple } from 'react-native-paper';
import { ChevronRight, Minus, Plus, Store, Ticket } from 'lucide-react-native';
import { storeProductPrice } from '@/domain/store/catalog';
import { formatStorePrice } from '@/domain/store/store';
import { AppButton, IconButton } from '@/ui/controls/ButtonControls';
import { EmptyText, LoadingState, RecoverableEmptyState } from '@/ui/controls/FeedbackStates';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { CheckoutCouponSheet, CheckoutQuantitySheet } from './CheckoutSheets';
import { OrderAmounts } from './OrderAmounts';
import { ProductDescription } from './ProductDescription';
import { useStore } from './StoreContext';
import { StoreImage } from './StoreImage';
import { createOrderStyles } from './orderStyles';
import { checkoutAvailability, useCheckout } from './useCheckout';

export function CheckoutScreen({ productId }: { productId: string }) {
  const { scope, user, status } = useStore();
  if (!user) return null;
  if (!status?.features.orderRead) return <EmptyText text={status?.message || '暂时无法核对订单'} />;
  return <CheckoutView key={JSON.stringify([scope, productId])} productId={productId} />;
}

function CheckoutView({ productId }: { productId: string }) {
  const { styles, theme } = useReaderThemeStyles(createOrderStyles);
  const { active, user, status, replace } = useStore();
  const { state, terms, reload, setQuantity, selectCoupon, submit, lookup, retry, confirmClear } =
    useCheckout(productId);
  const [sheet, setSheet] = useState<'quantity' | 'coupon'>();
  const close = () => setSheet(undefined);
  useEffect(() => {
    if (!active) setSheet(undefined);
  }, [active]);

  if (!active) return null;
  if (state.phase === 'opening' || state.phase === 'paused') return <LoadingState text="正在核对订单" />;
  if (state.phase === 'failed')
    return <RecoverableEmptyState message={state.message} actionLabel="重新加载" onAction={reload} />;
  if ('pending' in state) {
    const { intent } = state.pending;
    const missing = state.pending.state === 'missing';
    const busy = state.phase !== 'pending';
    return (
      <ScrollView contentContainerStyle={styles.content}>
        <View style={styles.section}>
          <Text style={styles.heading} accessibilityRole="header">
            上次订单待核对
          </Text>
          <Text style={styles.label}>
            {missing
              ? '士多暂未查到这笔订单。移除本机记录前会再次核对。'
              : '未能确认上次兑换结果。请先核对订单，避免重复兑换。'}
          </Text>
          <Text style={styles.meta}>商品编号 {intent.productId}</Text>
          <Text style={styles.label}>
            {intent.quantity} 件 · {intent.couponClaimId ? '已选优惠券' : '未使用优惠券'}
          </Text>
          <Text style={styles.total}>{formatStorePrice(intent.expectedAmount)} LDC</Text>
          {state.phase === 'pending' && state.message ? (
            <Text style={styles.error} accessibilityLiveRegion="polite">
              {state.message}
            </Text>
          ) : null}
          <AppButton
            label="核对订单"
            style={styles.button}
            variant="solid"
            disabled={busy}
            loading={state.phase === 'recovering'}
            onPress={lookup}
          />
          {missing && status?.features.orderCreate ? (
            <AppButton
              label="重试原订单"
              style={styles.button}
              disabled={busy}
              loading={state.phase === 'retrying'}
              onPress={retry}
            />
          ) : null}
          {missing ? (
            <AppButton
              label="核对并移除记录"
              style={styles.button}
              variant="ghost"
              disabled={busy}
              loading={state.phase === 'clearing'}
              onPress={confirmClear}
            />
          ) : null}
        </View>
        <AppButton
          label="查看我的订单"
          style={styles.button}
          variant="ghost"
          disabled={busy}
          onPress={() => replace({ kind: 'orders' })}
        />
      </ScrollView>
    );
  }

  const {
    product,
    selection: { quantity }
  } = state;
  const quote = 'quote' in state ? state.quote : undefined;
  const coupon = terms?.coupon;
  const amount = terms?.intent.expectedAmount;
  const { limit, block } = checkoutAvailability(state, { user, status });
  const busy = state.phase !== 'editing' && state.phase !== 'quote-failed';
  const notice = block || (state.phase === 'editing' ? state.message : undefined);
  return (
    <View style={styles.screen}>
      <ScrollView style={styles.flex} contentContainerStyle={styles.content}>
        <View style={styles.section}>
          {product.sellerUsername ? (
            <View style={styles.info}>
              <Store size={16} color={theme.muted} accessible={false} />
              <Text style={styles.hint}>@{product.sellerUsername}</Text>
            </View>
          ) : null}
          <View style={styles.summary}>
            <StoreImage uri={product.imageUrl} style={styles.cover} kind={product.productType} fit="contain" />
            <View style={styles.copy}>
              <Text style={styles.title}>{product.name}</Text>
              {product.autoDelivery !== undefined ? (
                <Text style={styles.meta}>{product.autoDelivery ? '自动发货' : '卖家发货'}</Text>
              ) : null}
              {product.isTestMode ? <Text style={styles.error}>测试商品</Text> : null}
              <Text style={styles.price}>
                {formatStorePrice(storeProductPrice(product))} LDC<Text style={styles.meta}> / 件</Text>
              </Text>
            </View>
          </View>
          {limit === 1 && quantity === 1 ? (
            <View style={styles.pair}>
              <Text style={styles.label}>兑换数量</Text>
              <Text style={styles.value}>1 件（本次上限）</Text>
            </View>
          ) : (
            <View style={styles.line}>
              <View style={styles.group}>
                <Text style={styles.label}>兑换数量</Text>
                <Text style={styles.meta}>最多 {limit} 件</Text>
              </View>
              <View style={styles.stepper}>
                <IconButton
                  label="减少数量"
                  icon={Minus}
                  iconOnly
                  disabled={busy || quantity <= 1 || limit < 1}
                  onPress={() => setQuantity(Math.min(quantity - 1, limit))}
                />
                <TouchableRipple
                  accessibilityRole="button"
                  accessibilityLabel={`修改数量，当前 ${quantity} 件`}
                  style={styles.stepValue}
                  disabled={busy || limit < 1}
                  onPress={() => setSheet('quantity')}
                >
                  <Text style={styles.quantity}>{quantity}</Text>
                </TouchableRipple>
                <IconButton
                  label="增加数量"
                  icon={Plus}
                  iconOnly
                  disabled={busy || quantity >= limit}
                  onPress={() => setQuantity(quantity + 1)}
                />
              </View>
            </View>
          )}
        </View>
        {state.phase === 'quote-failed' ? (
          <RecoverableEmptyState
            message={state.message}
            actionLabel="重新核价"
            onAction={() => setQuantity(quantity)}
          />
        ) : null}
        {quote ? (
          <>
            {quote.coupons.length ? (
              <View style={styles.coupons}>
                <TouchableRipple
                  accessibilityRole="button"
                  accessibilityLabel="选择优惠券"
                  disabled={busy}
                  onPress={() => setSheet('coupon')}
                >
                  <View style={styles.couponPicker}>
                    <Ticket size={19} color={theme.muted} accessible={false} />
                    <Text style={styles.label}>优惠券</Text>
                    <Text numberOfLines={2} style={styles.actionLabel}>
                      {coupon?.name || '未使用'}
                    </Text>
                    <ChevronRight size={18} color={theme.muted} accessible={false} />
                  </View>
                </TouchableRipple>
              </View>
            ) : (
              <View style={[styles.coupons, styles.couponPicker]}>
                <Ticket size={19} color={theme.muted} accessible={false} />
                <Text style={styles.label}>优惠券</Text>
                <Text style={[styles.meta, styles.right]}>暂无优惠券</Text>
              </View>
            )}
            <OrderAmounts
              originalPrice={quote.originalPrice}
              productSubtotal={quote.productSubtotal}
              couponDiscountAmount={
                coupon && amount !== undefined
                  ? (coupon.couponDiscountAmount ?? quote.productSubtotal - amount)
                  : undefined
              }
            />
            {product.description ? (
              <View style={styles.section}>
                <Text accessibilityRole="header" style={styles.title}>
                  商品说明
                </Text>
                <ProductDescription text={product.description} />
              </View>
            ) : null}
            <View style={styles.explanation}>
              <Text style={styles.meta}>
                {amount ? '确认后生成订单，请在订单详情中完成 LDC 支付。' : '确认后生成订单，本单无需支付 LDC。'}
              </Text>
              {product.autoDelivery !== undefined ? (
                <Text style={styles.meta}>
                  {product.autoDelivery
                    ? '发货后，可在「我的订单」查看收货内容。'
                    : '由卖家发货，可在「我的订单」查看进度。'}
                </Text>
              ) : null}
            </View>
            {limit === 0 ? <AppButton label="重新核价" style={styles.button} disabled={busy} onPress={reload} /> : null}
          </>
        ) : null}
      </ScrollView>
      {quote || state.phase === 'pricing' ? (
        <View style={styles.dock}>
          {notice ? (
            <Text style={styles.error} accessibilityLiveRegion="polite">
              {notice}
            </Text>
          ) : null}
          <View style={styles.line}>
            <View style={styles.payable}>
              {state.phase === 'pricing' ? (
                <Text style={styles.label} accessibilityLiveRegion="polite">
                  正在核价
                </Text>
              ) : (
                <>
                  <Text style={styles.meta}>应付</Text>
                  <Text style={styles.total} accessibilityLiveRegion="polite">
                    {formatStorePrice(amount)} LDC
                  </Text>
                </>
              )}
            </View>
            <AppButton
              label="确认兑换"
              size="lg"
              style={styles.primary}
              variant="solid"
              disabled={Boolean(block) || busy}
              loading={busy}
              onPress={submit}
            />
          </View>
        </View>
      ) : null}
      {sheet === 'quantity' ? (
        <CheckoutQuantitySheet quantity={quantity} limit={limit} onClose={close} onChange={setQuantity} />
      ) : null}
      {sheet === 'coupon' && quote ? (
        <CheckoutCouponSheet quote={quote} selected={coupon?.claimId} onClose={close} onSelect={selectCoupon} />
      ) : null}
    </View>
  );
}
