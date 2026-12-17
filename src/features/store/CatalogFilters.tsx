import { useState } from 'react';
import { ScrollView, Text, View } from 'react-native';
import type { StoreFilters } from '@/domain/store/catalog';
import { isStoreAmount } from '@/domain/store/commerce';
import { AppButton } from '@/ui/controls/ButtonControls';
import { AppSwitch, AppTextInput } from '@/ui/controls/InputControls';
import { ModalSheetFrame, ModalSheetHeader } from '@/ui/controls/ModalSheetFrame';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { createCatalogStyles } from './catalogStyles';

export type CatalogFilters = Pick<StoreFilters, 'priceMin' | 'priceMax' | 'inStock'>;

export function hasCatalogFilters(filters: CatalogFilters) {
  return !!filters.inStock || filters.priceMin !== undefined || filters.priceMax !== undefined;
}

function parsePrice(text: string) {
  const value = text.trim();
  if (!value) return;
  const amount = Number(value);
  return /^(?:\d+(?:\.\d{0,2})?|\.\d{1,2})$/.test(value) && isStoreAmount(amount) ? amount : NaN;
}

export function CatalogFilterSheet({
  filters,
  onApply,
  onClose
}: {
  filters: CatalogFilters;
  onApply: (value: CatalogFilters) => void;
  onClose: () => void;
}) {
  const { styles } = useReaderThemeStyles(createCatalogStyles);
  const [min, setMin] = useState(filters.priceMin?.toString() ?? '');
  const [max, setMax] = useState(filters.priceMax?.toString() ?? '');
  const [stock, setStock] = useState(!!filters.inStock);
  const priceMin = parsePrice(min);
  const priceMax = parsePrice(max);
  const error =
    Number.isNaN(priceMin) || Number.isNaN(priceMax)
      ? '请输入非负价格，最多保留两位小数'
      : priceMin !== undefined && priceMax !== undefined && priceMin > priceMax
        ? '最低价不能高于最高价'
        : undefined;
  return (
    <ModalSheetFrame visible backdropLabel="收起筛选" onRequestClose={onClose}>
      <ModalSheetHeader title="筛选商品" closeLabel="关闭筛选" onClose={onClose} />
      <ScrollView keyboardShouldPersistTaps="handled" style={styles.sheet} contentContainerStyle={styles.fields}>
        <Text style={styles.title}>价格区间（LDC）</Text>
        <View style={styles.fieldsRow}>
          <AppTextInput
            style={styles.field}
            accessibilityLabel="最低价"
            placeholder="不限"
            returnKeyType="done"
            keyboardType="decimal-pad"
            value={min}
            onChangeText={setMin}
          />
          <AppTextInput
            style={styles.field}
            accessibilityLabel="最高价"
            placeholder="不限"
            returnKeyType="done"
            keyboardType="decimal-pad"
            value={max}
            onChangeText={setMax}
          />
        </View>
        {error ? (
          <Text style={styles.error} accessibilityLiveRegion="polite">
            {error}
          </Text>
        ) : null}
        <View style={styles.stock}>
          <Text style={styles.title}>仅看有货</Text>
          <AppSwitch accessibilityLabel="仅看有货" value={stock} onValueChange={setStock} />
        </View>
      </ScrollView>
      <View style={styles.fieldsRow}>
        <AppButton
          label="重置"
          size="lg"
          style={styles.field}
          onPress={() => {
            setMin('');
            setMax('');
            setStock(false);
          }}
        />
        <AppButton
          label="应用筛选"
          variant="solid"
          size="lg"
          style={styles.field}
          disabled={!!error}
          onPress={() => onApply({ priceMin, priceMax, inStock: stock || undefined })}
        />
      </View>
    </ModalSheetFrame>
  );
}
