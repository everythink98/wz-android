import { Text, View } from 'react-native';
import { formatStorePrice } from '@/domain/store/store';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { createOrderStyles } from './orderStyles';

export function OrderAmounts({
  originalPrice,
  productSubtotal,
  couponDiscountAmount,
  amount
}: {
  originalPrice?: number;
  productSubtotal?: number;
  couponDiscountAmount?: number;
  amount?: number;
}) {
  const { styles } = useReaderThemeStyles(createOrderStyles);
  if (amount === undefined && originalPrice === undefined && productSubtotal === undefined && !couponDiscountAmount)
    return null;
  const sale = originalPrice !== undefined && productSubtotal !== undefined && originalPrice > productSubtotal;
  const subtotal = sale ? originalPrice : (productSubtotal ?? originalPrice);
  const showSubtotal = subtotal !== undefined && (subtotal !== amount || sale || !!couponDiscountAmount);
  return (
    <View style={styles.section}>
      {sale || couponDiscountAmount ? (
        <Text accessibilityRole="header" style={styles.title}>
          金额明细
        </Text>
      ) : null}
      {showSubtotal ? (
        <View style={styles.pair}>
          <Text style={styles.label}>{sale ? '商品原价' : '商品小计'}</Text>
          <Text style={styles.value}>{formatStorePrice(subtotal)} LDC</Text>
        </View>
      ) : null}
      {sale ? (
        <View style={styles.pair}>
          <Text style={styles.meta}>商品优惠</Text>
          <Text style={[styles.value, styles.highlight]}>−{formatStorePrice(originalPrice - productSubtotal)} LDC</Text>
        </View>
      ) : null}
      {couponDiscountAmount !== undefined && couponDiscountAmount > 0 ? (
        <View style={styles.pair}>
          <Text style={styles.meta}>优惠券抵扣</Text>
          <Text style={[styles.value, styles.highlight]}>−{formatStorePrice(couponDiscountAmount)} LDC</Text>
        </View>
      ) : null}
      {amount !== undefined ? (
        <View style={styles.pair}>
          <Text style={styles.label}>订单金额</Text>
          <Text style={[styles.price, styles.right, styles.highlight]}>{formatStorePrice(amount)} LDC</Text>
        </View>
      ) : null}
    </View>
  );
}
