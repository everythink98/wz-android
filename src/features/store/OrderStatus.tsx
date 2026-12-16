import {
  CircleCheck,
  CircleMinus,
  Clock3,
  Package,
  PackageCheck,
  ReceiptText,
  type LucideIcon
} from 'lucide-react-native';
import { Text, View } from 'react-native';
import type { StoreOrder } from '@/domain/store/commerce';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { createOrderStyles } from './orderStyles';

const icons: Record<string, LucideIcon> = {
  pending: Clock3,
  paying: Clock3,
  paid: Package,
  delivered: PackageCheck,
  completed: CircleCheck,
  cancelled: CircleMinus,
  expired: CircleMinus
};

export function OrderStatus({ order, heading = false }: { order: StoreOrder; heading?: boolean }) {
  const { styles, theme } = useReaderThemeStyles(createOrderStyles);
  const status = order.paymentConfirming ? 'paying' : order.displayStatus;
  const Icon = icons[status] ?? ReceiptText;
  const muted = status === 'cancelled' || status === 'expired' || status === 'refunded';
  return (
    <View style={styles.info}>
      <Icon size={heading ? 24 : 16} color={muted ? theme.muted : theme.accent} strokeWidth={1.8} accessible={false} />
      <Text
        style={[heading ? styles.heading : styles.status, muted ? styles.secondary : styles.highlight]}
        accessibilityRole={heading ? 'header' : undefined}
        accessibilityLiveRegion={heading ? 'polite' : undefined}
      >
        {order.statusLabel}
      </Text>
    </View>
  );
}
