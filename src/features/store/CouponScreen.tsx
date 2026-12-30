import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { RefreshControl, ScrollView, Text, View } from 'react-native';
import { sha256Hex } from '@/domain/network/sha256';
import type { StoreCoupon } from '@/domain/store/catalog';
import { StoreError } from '@/domain/store/store';
import { AppButton } from '@/ui/controls/ButtonControls';
import { EmptyText, LoadingState, RecoverableEmptyState } from '@/ui/controls/FeedbackStates';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { couponAction, CouponTicket, couponUnavailable } from './CouponTicket';
import { useStore } from './StoreContext';
import { createPersonalStyles } from './personalStyles';
import { usePersonalWrite } from './personalWrite';

function cannotClaim(coupon: StoreCoupon) {
  if (coupon.state === 'paused') return '已暂停领取';
  if (coupon.state === 'closed') return '已停止领取';
  if (coupon.state === 'sold_out') return '已领完';
  return couponUnavailable(coupon) ?? (coupon.claimable !== true ? '暂时无法领取' : undefined);
}

export function CouponScreen({ token }: { token: string }) {
  const { scope, status } = useStore();
  const digest = sha256Hex(token);
  if (!status?.features.couponRead) return <EmptyText text={status?.message || '暂时无法查看优惠券'} />;
  return <CouponDetail key={scope + digest} token={token} digest={digest} />;
}

function CouponDetail({ token, digest }: { token: string; digest: string }) {
  const { styles } = useReaderThemeStyles(createPersonalStyles);
  const { active, queryKey, gateway, status, user, open, connect, isCurrent } = useStore();
  const { run, pending } = usePersonalWrite();
  const [claim, setClaim] = useState<{ buyer: string; campaign: string; result: 'confirmed' | 'unknown' }>();
  const query = useQuery({
    queryKey: [...queryKey, 'coupons', 'detail', digest],
    queryFn: ({ signal }) => gateway.coupon(token, signal),
    enabled: active,
    staleTime: 0,
    refetchOnMount: true
  });
  const coupon = query.data;
  const receipt = claim && claim.buyer === user?.uid && claim.campaign === coupon?.id ? claim.result : undefined;
  async function refresh() {
    if (!isCurrent()) return;
    const result = await query.refetch({ cancelRefetch: false });
    if (isCurrent() && receipt === 'unknown' && result.isSuccess && result.data.claimed === false) setClaim(undefined);
  }
  if (!coupon) {
    return query.error ? (
      <RecoverableEmptyState
        message={query.error instanceof StoreError ? query.error.message : '暂时无法查看这张优惠券'}
        actionLabel="重新加载"
        onAction={refresh}
      />
    ) : (
      <LoadingState text="加载优惠券" />
    );
  }
  const claimed = coupon.claimed === true || receipt === 'confirmed';
  const uncertain = !claimed && receipt === 'unknown';
  const claimBlock = !status?.features.couponClaim ? '暂时无法领取' : cannotClaim(coupon);
  const action = couponAction(coupon);
  const claimState =
    coupon.claimStatus === 'reserved'
      ? '订单占用中'
      : coupon.claimStatus === 'used'
        ? '已使用'
        : (couponUnavailable(coupon) ?? '已领取');
  return (
    <ScrollView
      style={styles.screen}
      contentContainerStyle={styles.detail}
      refreshControl={<RefreshControl refreshing={query.isRefetching} onRefresh={refresh} />}
    >
      <CouponTicket detail coupon={coupon} status={claimed ? claimState : undefined} />
      <View style={styles.detailActions}>
        {uncertain || query.error ? (
          <>
            <Text accessibilityLiveRegion="polite" style={styles.body}>
              {uncertain ? '领取结果待核对，请查看券包或刷新领取状态。' : '未能刷新优惠券状态。'}
            </Text>
            <AppButton label="刷新领取状态" style={styles.action} loading={query.isFetching} onPress={refresh} />
          </>
        ) : claimed ? (
          action ? (
            <AppButton
              label={action.label}
              style={styles.action}
              variant="solid"
              onPress={() => open(action.destination)}
            />
          ) : null
        ) : (
          <AppButton
            size="lg"
            style={styles.action}
            label={claimBlock ?? (user ? '领取优惠券' : '连接士多后领取')}
            disabled={Boolean(claimBlock) || query.isFetching}
            loading={Boolean(pending)}
            variant="solid"
            onPress={() => {
              if (claimBlock) return;
              if (!user) return connect();
              run({
                id: coupon.id,
                send: async (signal) => {
                  const result = await gateway.claimCoupon(token, coupon.id, signal);
                  return result.alreadyClaimed ? '已领取过这张优惠券' : '已领取优惠券';
                },
                invalidate: [['coupons']],
                onResult: (result) => setClaim({ buyer: user.uid, campaign: coupon.id, result }),
                unknown: '领取结果待核对'
              });
            }}
          />
        )}
        {user && (claimed || uncertain) ? (
          <AppButton label="查看我的优惠券" style={styles.action} onPress={() => open({ kind: 'coupons' })} />
        ) : null}
      </View>
    </ScrollView>
  );
}
