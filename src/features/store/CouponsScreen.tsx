import { memo, useState } from 'react';
import { Ticket } from 'lucide-react-native';
import { Text, View } from 'react-native';
import { formatDateTime } from '@/domain/forum/presentation';
import type { StoreCouponClaim, StoreCouponStatus } from '@/domain/store/catalog';
import { formatStorePrice } from '@/domain/store/store';
import { AppButton } from '@/ui/controls/ButtonControls';
import { EmptyText } from '@/ui/controls/FeedbackStates';
import { PillRail } from '@/ui/controls/SelectionControls';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { CollectionsList, usePersonalCollection } from './CollectionsList';
import { couponAction, CouponTicket, couponUnavailable } from './CouponTicket';
import { useStore } from './StoreContext';
import { StoreEmpty } from './StoreEmpty';
import { createPersonalStyles } from './personalStyles';

const tabs = [
  { value: 'unused', label: '未使用' },
  { value: 'used', label: '已使用' },
  { value: 'expired', label: '已失效' }
] satisfies { value: StoreCouponStatus; label: string }[];

const WalletItem = memo(function WalletItem({ item, tab }: { item: StoreCouponClaim; tab: StoreCouponStatus }) {
  const { styles } = useReaderThemeStyles(createPersonalStyles);
  const { open } = useStore();
  const { campaign, claimStatus, usedAt, actualDiscountAmount } = item;
  const reserved = claimStatus === 'reserved';
  const action =
    tab === 'unused' || (tab === 'used' && claimStatus === 'used') ? couponAction(campaign, item) : undefined;
  const status = reserved ? '订单占用中' : tab === 'unused' ? couponUnavailable(campaign) : undefined;
  return (
    <View style={styles.item}>
      <CouponTicket coupon={campaign} status={status} inactive={tab !== 'unused'} />
      {tab === 'expired' && item.invalidReason ? <Text style={styles.caption}>{item.invalidReason}</Text> : null}
      {tab === 'used' ? (
        <View style={styles.meta}>
          {usedAt ? <Text style={styles.caption}>{formatDateTime(usedAt)} 使用</Text> : null}
          {actualDiscountAmount !== undefined ? (
            <Text style={styles.body}>已省 {formatStorePrice(actualDiscountAmount)} LDC</Text>
          ) : null}
        </View>
      ) : null}
      {action ? (
        <View style={styles.actions}>
          <AppButton
            label={action.label}
            style={styles.action}
            accessibilityHint={campaign.name}
            variant="primary"
            onPress={() => open(action.destination)}
          />
        </View>
      ) : null}
    </View>
  );
});

function claimKey(item: StoreCouponClaim) {
  return item.claimId;
}

export function CouponsScreen() {
  const { gateway, status } = useStore();
  const { styles } = useReaderThemeStyles(createPersonalStyles);
  const [tab, setTab] = useState<StoreCouponStatus>('unused');
  const collection = usePersonalCollection(
    'coupons',
    tab,
    (page, signal) => gateway.coupons(tab, page, signal),
    claimKey
  );
  if (!status?.features.couponRead) return <EmptyText text={status?.message || '暂时无法查看优惠券'} />;
  return (
    <View style={styles.screen}>
      <View style={styles.tabs}>
        <PillRail items={tabs} variant="tabs" value={tab} onChange={(value) => setTab(value as StoreCouponStatus)} />
      </View>
      <CollectionsList
        key={tab}
        collection={collection}
        empty={
          <StoreEmpty
            icon={Ticket}
            text={tab === 'unused' ? '暂无未使用的优惠券' : tab === 'used' ? '暂无使用记录' : '暂无失效的优惠券'}
          />
        }
        renderItem={({ item }) => <WalletItem item={item} tab={tab} />}
      />
    </View>
  );
}
