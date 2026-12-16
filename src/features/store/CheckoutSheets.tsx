import { useState } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { TouchableRipple } from 'react-native-paper';
import { Circle, CircleCheck } from 'lucide-react-native';
import { isStoreAmount, type StoreQuote } from '@/domain/store/commerce';
import { formatStorePrice } from '@/domain/store/store';
import { AppButton } from '@/ui/controls/ButtonControls';
import { AppTextInput } from '@/ui/controls/InputControls';
import { ModalSheetFrame, ModalSheetHeader } from '@/ui/controls/ModalSheetFrame';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { createOrderStyles } from './orderStyles';

export function CheckoutQuantitySheet({
  quantity,
  limit,
  onChange,
  onClose
}: {
  quantity: number;
  limit: number;
  onChange: (quantity: number) => void;
  onClose: () => void;
}) {
  const { styles } = useReaderThemeStyles(createOrderStyles);
  const [input, setInput] = useState(String(quantity));
  const value = Number(input);
  const valid = /^\d+$/.test(input) && value >= 1 && value <= limit;
  function apply() {
    if (!valid) return;
    onClose();
    if (value !== quantity) onChange(value);
  }
  return (
    <ModalSheetFrame visible backdropLabel="关闭数量选择" onRequestClose={onClose}>
      <ModalSheetHeader title="兑换数量" closeLabel="关闭" onClose={onClose} />
      <ScrollView style={styles.sheetList} keyboardShouldPersistTaps="handled" contentContainerStyle={styles.sheetForm}>
        <AppTextInput
          accessibilityLabel="输入数量"
          value={input}
          onChangeText={setInput}
          keyboardType="number-pad"
          selectTextOnFocus
          autoFocus
          maxLength={5}
          onSubmitEditing={apply}
        />
        <Text style={valid ? styles.meta : styles.error}>本次可兑换 1 至 {limit} 件</Text>
        <AppButton label="确定" variant="solid" style={styles.button} disabled={!valid} onPress={apply} />
      </ScrollView>
    </ModalSheetFrame>
  );
}

export function CheckoutCouponSheet({
  quote,
  selected,
  onSelect,
  onClose
}: {
  quote: StoreQuote;
  selected?: string;
  onSelect: (selection: string | null) => void;
  onClose: () => void;
}) {
  const { styles, theme } = useReaderThemeStyles(createOrderStyles);
  function choose(id: string | null) {
    onClose();
    onSelect(id);
  }
  return (
    <ModalSheetFrame visible keyboardAvoiding={false} backdropLabel="关闭优惠券选择" onRequestClose={onClose}>
      <ModalSheetHeader title="选择优惠券" closeLabel="关闭" onClose={onClose} />
      <ScrollView style={styles.sheetList}>
        {quote.coupons.map((coupon) => {
          const checked = coupon.claimId === selected;
          const Icon = checked ? CircleCheck : Circle;
          const eligible = coupon.eligible && isStoreAmount(coupon.payableAmount);
          const subtitle = eligible
            ? `券后应付 ${formatStorePrice(coupon.payableAmount)} LDC`
            : coupon.reason || '本单不可用';
          return (
            <TouchableRipple
              key={coupon.claimId}
              accessibilityRole="radio"
              accessibilityLabel={`${coupon.name}，${subtitle}`}
              accessibilityState={{ disabled: !eligible, checked }}
              disabled={!eligible}
              onPress={() => choose(coupon.claimId)}
            >
              <View style={styles.coupon}>
                <View style={styles.copy}>
                  <Text style={eligible ? styles.label : styles.meta}>{coupon.name}</Text>
                  <Text style={eligible ? styles.status : styles.meta}>{subtitle}</Text>
                </View>
                {eligible ? <Icon size={22} color={checked ? theme.accent : theme.muted} accessible={false} /> : null}
              </View>
            </TouchableRipple>
          );
        })}
      </ScrollView>
      <TouchableRipple
        accessibilityRole="radio"
        accessibilityLabel="不使用优惠券"
        accessibilityState={{ checked: !selected }}
        onPress={() => choose(null)}
      >
        <View style={styles.noCoupon}>
          <View style={styles.copy}>
            <Text style={styles.label}>不使用优惠券</Text>
            <Text style={styles.meta}>应付 {formatStorePrice(quote.productSubtotal)} LDC</Text>
          </View>
          {selected ? (
            <Circle size={22} color={theme.muted} accessible={false} />
          ) : (
            <CircleCheck size={22} color={theme.accent} accessible={false} />
          )}
        </View>
      </TouchableRipple>
    </ModalSheetFrame>
  );
}
