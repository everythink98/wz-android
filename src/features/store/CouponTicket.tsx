import { Text, View } from 'react-native';
import { formatDateTime } from '@/domain/forum/presentation';
import type { StoreCoupon } from '@/domain/store/catalog';
import { isStoreOrderNo } from '@/domain/store/commerce';
import { formatStorePrice, type StoreDestination } from '@/domain/store/store';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { createPersonalStyles } from './personalStyles';

function discount(coupon: StoreCoupon) {
  if (coupon.discountType === 'fixed_amount' && coupon.fixedAmount !== undefined) {
    return '减 ' + formatStorePrice(coupon.fixedAmount) + ' LDC';
  }
  if (coupon.discountType === 'percentage' && coupon.percentageBps !== undefined) {
    return coupon.percentageBps / 1000 + ' 折';
  }
  return '优惠金额待确认';
}

export function couponUnavailable(coupon: StoreCoupon) {
  if (coupon.state === 'disabled') return '已停用';
  if (coupon.state === 'expired' || (coupon.expiresAt && Date.parse(coupon.expiresAt) <= Date.now())) return '已过期';
  if (coupon.state === 'scheduled' || (coupon.startsAt && Date.parse(coupon.startsAt) > Date.now())) return '待生效';
}

export function couponAction(
  coupon: StoreCoupon,
  {
    claimStatus,
    reservedOrderNo,
    usedOrderNo
  }: Pick<StoreCoupon, 'claimStatus' | 'reservedOrderNo' | 'usedOrderNo'> = coupon
): { label: string; destination: StoreDestination } | undefined {
  if (claimStatus === 'reserved' && isStoreOrderNo(reservedOrderNo)) {
    return { label: '查看占用订单', destination: { kind: 'order', orderNo: reservedOrderNo } };
  }
  if (claimStatus === 'used' && isStoreOrderNo(usedOrderNo)) {
    return { label: '查看使用订单', destination: { kind: 'order', orderNo: usedOrderNo } };
  }
  if (claimStatus !== 'available' || couponUnavailable(coupon)) return;
  if (coupon.scopeType === 'product' && coupon.productId) {
    return { label: '去使用', destination: { kind: 'product', productId: coupon.productId } };
  }
  if (coupon.scopeType === 'seller' && coupon.sellerUsername) {
    return {
      label: '去使用',
      destination: {
        kind: 'merchant',
        merchant: { username: coupon.sellerUsername, site: coupon.sellerSite, userId: coupon.sellerUserId }
      }
    };
  }
}

export function CouponTicket({
  coupon,
  status,
  inactive,
  detail
}: {
  coupon: StoreCoupon;
  status?: string;
  inactive?: boolean;
  detail?: boolean;
}) {
  const { styles } = useReaderThemeStyles(createPersonalStyles);
  const scope = coupon.scopeType === 'product' ? '商品券' : coupon.scopeType === 'seller' ? '店铺券' : '优惠券';
  const threshold =
    coupon.minSpend === 0
      ? '无门槛'
      : coupon.minSpend !== undefined
        ? '满 ' + formatStorePrice(coupon.minSpend) + ' LDC 可用'
        : '使用门槛待确认';
  return (
    <>
      <View style={styles.meta}>
        <Text style={styles.caption}>{[scope, coupon.sellerUsername].filter(Boolean).join(' · ')}</Text>
        {status ? <Text style={inactive ? styles.caption : styles.emphasis}>{status}</Text> : null}
      </View>
      <Text style={styles.title}>{coupon.name}</Text>
      <View style={styles.heading}>
        <Text style={[styles.offer, inactive && styles.secondary]}>{discount(coupon)}</Text>
        <Text style={styles.caption}>
          {threshold}
          {coupon.discountType === 'percentage' ? ' · 仅优惠 1 件' : ''}
        </Text>
      </View>
      {detail && coupon.description ? <Text style={styles.body}>{coupon.description}</Text> : null}
      <View style={styles.rules}>
        {coupon.scopeType === 'product' ? (
          <Text style={styles.body}>仅限{coupon.productName ? '「' + coupon.productName + '」' : '指定商品'}</Text>
        ) : null}
        {coupon.scopeType === 'seller' ? <Text style={styles.body}>限店内平台商品</Text> : null}
        {coupon.startsAt && (detail || couponUnavailable(coupon) === '待生效') ? (
          <Text style={styles.caption}>{formatDateTime(coupon.startsAt)} 生效</Text>
        ) : null}
        {coupon.expiresAt ? <Text style={styles.caption}>{formatDateTime(coupon.expiresAt)} 到期</Text> : null}
        {detail && coupon.remainingQuantity !== undefined ? (
          <Text style={styles.caption}>
            剩余 {coupon.remainingQuantity} 张
            {coupon.totalQuantity !== undefined ? ' · 共 ' + coupon.totalQuantity + ' 张' : ''}
          </Text>
        ) : null}
      </View>
    </>
  );
}
