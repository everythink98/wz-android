import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { useRecyclingState } from '@shopify/flash-list';
import { Text, View } from 'react-native';
import { RefreshCw } from 'lucide-react-native';
import { normalizeNodeSeekStardustRefId, type NodeSeekStardustReceive } from '@/domain/forum/structuredComposer';
import { AppButton } from '@/ui/controls/ButtonControls';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { topicActionDecisionMessage } from '../actions/topicActionDecision';
import { stardustTransfer, UNKNOWN_STARDUST_PAYMENT } from '../actions/stardustPayments';
import type { TopicActionsController } from '../actions/useTopicActionsController';
import { Avatar } from '@/ui/avatar/Avatar';
import { NODESEEK_URL as NODESEEK_BASE_URL } from '@/domain/forum/sourceUrls';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { useScopedVisit } from '@/ui/hooks/useScopedVisit';
import { formatStardustPaymentSummary, NodeSeekStardustPaymentsSheet } from './NodeSeekStardustPaymentsSheet';
import { createNodeSeekStardustCardStyles } from '../postStyles';

export function NodeSeekStardustCard({
  actions,
  receive
}: {
  actions: Pick<
    TopicActionsController,
    | 'actionBusy'
    | 'decisionFor'
    | 'loadNodeSeekStardustStatus'
    | 'loadNodeSeekStardustPaymentPage'
    | 'payNodeSeekStardust'
    | 'stardustPayments'
    | 'stardustPayer'
    | 'stardustReadScope'
  >;
  receive: NodeSeekStardustReceive;
}) {
  const { styles } = useReaderThemeStyles(createNodeSeekStardustCardStyles);
  const {
    actionBusy,
    decisionFor,
    loadNodeSeekStardustStatus,
    loadNodeSeekStardustPaymentPage,
    payNodeSeekStardust,
    stardustPayments,
    stardustPayer,
    stardustReadScope
  } = actions;
  const { receiverMemberId, amount, refId, description, oneTime } = receive;
  const transfer = stardustTransfer(stardustPayer, stardustReadScope, receive);
  const { paymentKey, recordsKey } = transfer;
  const visit = useScopedVisit(
    recordsKey && JSON.stringify([recordsKey, receiverMemberId, amount, description, oneTime])
  );
  const reads = useCommittedRef({ recordsKey, receive, visit, loadNodeSeekStardustStatus, stardustPayments });
  const subscribe = useCallback(
    (notify: () => void) =>
      stardustPayments.subscribe(paymentKey, () => {
        if (reads.current.recordsKey === recordsKey && reads.current.visit.isCurrent()) notify();
      }),
    [reads, paymentKey, recordsKey, stardustPayments]
  );
  const payment = useSyncExternalStore(subscribe, () => stardustPayments.snapshot(paymentKey));
  const subscribeRecords = useCallback(
    (notify: () => void) =>
      stardustPayments.subscribeRecords(recordsKey, paymentKey, {
        current: () => reads.current.recordsKey === recordsKey && reads.current.visit.isCurrent(),
        notify,
        read: (signal) => reads.current.loadNodeSeekStardustStatus(reads.current.receive, signal)
      }),
    [paymentKey, reads, recordsKey, stardustPayments]
  );
  const { status, pending } = useSyncExternalStore(subscribeRecords, () => stardustPayments.records(recordsKey));
  const refreshingStatus = Boolean(pending);
  const paying = payment?.phase === 'paying';
  const review = payment?.phase === 'unknown' ? payment.review : undefined;
  const paymentUnknown = Boolean(review);
  const [detailsOpen, setDetailsOpen] = useRecyclingState(false, [visit, review]);

  useEffect(() => {
    if (visit.isCurrent()) void reads.current.stardustPayments.loadStatus(recordsKey, 'initial', oneTime);
  }, [oneTime, recordsKey, reads, visit]);

  const validRef = normalizeNodeSeekStardustRefId(refId) !== null;
  const oneTimeClosed = Boolean(payment?.closed) || (oneTime && Boolean(status?.closed));
  const decision = decisionFor({
    action: 'pay',
    alreadyComplete: oneTimeClosed,
    pending: paying
  });
  const canPay = validRef && !oneTimeClosed && !paymentUnknown && decision.allowed;
  const pay = () => {
    if (canPay && visit.isCurrent()) void payNodeSeekStardust(receive);
  };

  const statusText = oneTimeClosed ? (paymentUnknown ? '该收款已关闭' : '') : status?.paid ? '当前账号已付款' : '';
  const buttonLabel = !validRef
    ? 'Ref 无效'
    : paymentUnknown
      ? '结果待确认'
      : paying
        ? '确认中'
        : oneTimeClosed
          ? '已关闭'
          : `支付 ${receive.amount} Stardust`;

  return (
    <View
      accessibilityLabel={`NodeSeek Stardust 收款，${receive.amount} Stardust`}
      style={styles.card}
      testID="nodeseek-stardust-card"
    >
      <View style={styles.header}>
        <Avatar
          contentSource="nodeseek"
          name={`#${receive.receiverMemberId}`}
          small
          uri={`${NODESEEK_BASE_URL}/avatar/${receive.receiverMemberId}.png`}
        />
        <Text style={styles.title}>Stardust 收款</Text>
        <Text style={styles.amount}>{receive.amount} Stardust</Text>
      </View>
      {receive.description ? <Text style={styles.text}>{receive.description}</Text> : null}
      <Text style={styles.meta}>
        收款人 #{receive.receiverMemberId} · Ref {receive.refId}
        {receive.oneTime ? ' · 一次性付款' : ''}
      </Text>
      {statusText ? (
        <Text accessibilityLiveRegion="polite" style={styles.meta}>
          {statusText}
        </Text>
      ) : null}
      {status ? (
        <Text accessibilityLiveRegion="polite" style={styles.meta}>
          {formatStardustPaymentSummary(status)}
        </Text>
      ) : null}
      {!validRef ? <Text style={[styles.meta, styles.error]}>此卡片的 Ref 无效，不能付款</Text> : null}
      {paymentUnknown ? (
        <Text accessibilityLiveRegion="assertive" style={[styles.meta, styles.error]}>
          {UNKNOWN_STARDUST_PAYMENT}
        </Text>
      ) : null}
      {!decision.allowed && validRef && !paymentUnknown && !oneTimeClosed ? (
        <Text style={styles.meta}>{topicActionDecisionMessage(decision)}</Text>
      ) : null}
      <View style={styles.actions}>
        {stardustReadScope ? (
          <AppButton
            compact
            variant="ghost"
            label="付款记录"
            onPress={() => {
              if (visit.isCurrent()) setDetailsOpen(true);
            }}
          />
        ) : null}
        {paymentUnknown ? (
          <AppButton
            compact
            icon={RefreshCw}
            label="刷新状态"
            loading={refreshingStatus}
            onPress={() => {
              if (visit.isCurrent()) void stardustPayments.loadStatus(recordsKey, 'refresh');
            }}
          />
        ) : null}
        <AppButton
          compact
          variant="primary"
          label={buttonLabel}
          loading={paying}
          disabled={!canPay || paying || actionBusy}
          onPress={pay}
        />
      </View>
      {detailsOpen && recordsKey ? (
        <NodeSeekStardustPaymentsSheet
          pages={review ? undefined : status?.pages}
          waitingForStatus={!review && refreshingStatus && !status?.pages}
          readPage={(beforeId, operation) => {
            if (!visit.isCurrent()) operation.abort();
            else if (!review && beforeId === undefined) stardustPayments.refreshRecords(recordsKey, operation);
            return loadNodeSeekStardustPaymentPage(receive, beforeId, operation.signal);
          }}
          requiresReview={paymentUnknown}
          onRecords={(pages) => {
            if (visit.isCurrent()) stardustPayments.acceptPages(transfer, pages, review);
          }}
          onClose={() => {
            if (visit.isCurrent()) setDetailsOpen(false);
          }}
        />
      ) : null}
    </View>
  );
}
