import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { FlatList, Text, useWindowDimensions, View, type NativeScrollEvent } from 'react-native';
import { formatDateTime } from '@/domain/forum/presentation';
import {
  summarizeNodeSeekStardustPaymentPages,
  type NodeSeekStardustPaymentPage,
  type NodeSeekStardustStatus
} from '@/domain/forum/nodeSeekStardust';
import { AppButton } from '@/ui/controls/ButtonControls';
import { EmptyText, LoadingState } from '@/ui/controls/FeedbackStates';
import { ModalSheetFrame, ModalSheetHeader } from '@/ui/controls/ModalSheetFrame';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { createNodeSeekStardustPaymentsSheetStyles } from '../postStyles';

type PaymentRequest = { kind: 'initial' | 'refresh' } | { kind: 'next'; beforeId: number };
type PaymentList = { pages: readonly NodeSeekStardustPaymentPage[] } & (
  | { phase: 'ready' }
  | { phase: 'loading'; target: PaymentRequest; operation: AbortController }
  | { phase: 'failed'; target: PaymentRequest }
);

export function formatStardustPaymentSummary({
  partial,
  participantCount,
  paymentCount,
  totalAmount
}: Pick<NodeSeekStardustStatus, 'partial' | 'participantCount' | 'paymentCount' | 'totalAmount'>) {
  const parts: string[] = [];
  if (partial) parts.push('部分记录');
  if (participantCount !== null) parts.push(`${participantCount} 人已付`);
  parts.push(`${paymentCount} 笔付款`, `${partial ? '合计' : '累计'} ${totalAmount} Stardust`);
  return parts.join(' · ');
}

export function NodeSeekStardustPaymentsSheet({
  pages,
  waitingForStatus,
  readPage,
  requiresReview,
  onRecords,
  onClose
}: {
  pages?: readonly NodeSeekStardustPaymentPage[];
  waitingForStatus: boolean;
  readPage: (beforeId: number | undefined, operation: AbortController) => Promise<NodeSeekStardustPaymentPage>;
  requiresReview: boolean;
  onRecords: (pages: readonly NodeSeekStardustPaymentPage[]) => void;
  onClose: () => void;
}) {
  const { styles } = useReaderThemeStyles(createNodeSeekStardustPaymentsSheetStyles);
  const { height } = useWindowDimensions();
  const [snapshot, setSnapshot] = useState<PaymentList>(() => ({
    phase: 'ready',
    pages: pages ?? []
  }));
  // Event ownership is synchronous so repeated scroll events cannot dispatch the same cursor.
  const current = useRef(snapshot);
  const dragOffset = useRef<number | null>(null);
  const committedReadPage = useCommittedRef(readPage);
  const shareRecords = useCommittedRef(requiresReview ? undefined : onRecords);
  const publish = useCallback((next: PaymentList) => {
    current.current = next;
    setSnapshot(next);
  }, []);
  const request = useCallback(
    async (target: PaymentRequest) => {
      const previous = current.current;
      const cursor = previous.pages.at(-1)?.continuation;
      if (target.kind === 'next' && (cursor?.kind !== 'next' || cursor.beforeId !== target.beforeId)) return;
      dragOffset.current = null;
      if (previous.phase === 'loading') {
        if (target.kind !== 'refresh' || previous.target.kind === 'refresh') return;
        previous.operation.abort();
      }
      const operation = new AbortController();
      const loading: PaymentList = { phase: 'loading', target, operation, pages: previous.pages };
      publish(loading);
      const { signal } = operation;
      try {
        const page = await committedReadPage.current(target.kind === 'next' ? target.beforeId : undefined, operation);
        if (current.current === loading && !signal.aborted) {
          const nextPages = target.kind === 'next' ? [...previous.pages, page] : [page];
          publish({ phase: 'ready', pages: nextPages });
          shareRecords.current?.(nextPages);
        }
      } catch {
        if (current.current === loading && !signal.aborted) publish({ phase: 'failed', target, pages: previous.pages });
      } finally {
        if (current.current === loading && signal.aborted) publish({ phase: 'ready', pages: previous.pages });
      }
    },
    [committedReadPage, publish, shareRecords]
  );

  useLayoutEffect(() => {
    if (pages && current.current.pages !== pages) publish({ phase: 'ready', pages });
    return () => {
      const previous = current.current;
      if (previous.phase === 'loading') {
        previous.operation.abort();
        current.current = { phase: 'ready', pages: previous.pages };
      }
    };
  }, [pages, publish]);

  useLayoutEffect(() => {
    if (!pages && !waitingForStatus && current.current.phase === 'ready') void request({ kind: 'initial' });
  }, [pages, request, waitingForStatus]);

  const { records, totals } = useMemo(() => summarizeNodeSeekStardustPaymentPages(snapshot.pages), [snapshot.pages]);
  const continuation = snapshot.pages.at(-1)?.continuation;
  const next = continuation?.kind === 'next' ? continuation : null;
  const scroll = ({ contentOffset, contentSize, layoutMeasurement }: NativeScrollEvent) => {
    if (dragOffset.current === null || current.current.phase !== 'ready') return;
    const movement = contentOffset.y - dragOffset.current;
    dragOffset.current = contentOffset.y;
    const last = current.current.pages.at(-1)?.continuation;
    if (
      last?.kind === 'next' &&
      movement > 0 &&
      contentOffset.y > 0 &&
      contentSize.height > layoutMeasurement.height &&
      contentSize.height - contentOffset.y - layoutMeasurement.height <= layoutMeasurement.height / 4
    )
      void request({ kind: 'next', beforeId: last.beforeId });
  };

  return (
    <ModalSheetFrame visible backdropLabel="返回帖子" keyboardAvoiding={false} onRequestClose={onClose}>
      <ModalSheetHeader title="付款记录" closeLabel="关闭付款记录" onClose={onClose} />
      <FlatList
        accessibilityLabel="付款记录列表，支持下拉刷新"
        testID="stardust-payment-records"
        style={[styles.list, { height: Math.min(480, height * 0.55) }]}
        data={records}
        keyExtractor={(record, index) => (record.id === null ? `row:${index}` : String(record.id))}
        refreshing={snapshot.phase === 'loading' && snapshot.target.kind === 'refresh'}
        onRefresh={() => void request({ kind: 'refresh' })}
        onScrollBeginDrag={({ nativeEvent }) => {
          dragOffset.current = current.current.phase === 'ready' ? nativeEvent.contentOffset.y : null;
        }}
        onScroll={({ nativeEvent }) => scroll(nativeEvent)}
        onScrollEndDrag={({ nativeEvent }) => {
          if (!nativeEvent.velocity?.y) dragOffset.current = null;
        }}
        onMomentumScrollEnd={() => {
          dragOffset.current = null;
        }}
        scrollEventThrottle={32}
        ListHeaderComponent={
          snapshot.pages.length > 0 ? (
            <Text accessibilityLiveRegion="polite" style={styles.total}>
              {formatStardustPaymentSummary(totals)}
            </Text>
          ) : undefined
        }
        ListEmptyComponent={continuation?.kind === 'end' ? <EmptyText text="暂无付款记录" /> : undefined}
        renderItem={({ item }) => (
          <View style={styles.row}>
            <View style={styles.payer}>
              <Text style={styles.text}>{item.payerId === null ? '付款人未提供' : `付款人 #${item.payerId}`}</Text>
              {item.createdAt ? <Text style={styles.meta}>{formatDateTime(item.createdAt)}</Text> : null}
            </View>
            <Text style={styles.amount}>{item.amount} Stardust</Text>
          </View>
        )}
        ListFooterComponent={
          <View style={styles.footer}>
            {waitingForStatus || (snapshot.phase === 'loading' && snapshot.target.kind !== 'refresh') ? (
              <LoadingState text="正在读取付款记录" compact />
            ) : null}
            {snapshot.phase === 'failed' ? (
              <>
                <Text accessibilityLiveRegion="polite" style={styles.meta}>
                  付款记录读取失败
                </Text>
                <AppButton label="重试" onPress={() => void request(snapshot.target)} />
              </>
            ) : null}
            {snapshot.phase === 'ready' && next ? (
              <AppButton label="加载更多" onPress={() => void request({ kind: 'next', beforeId: next.beforeId })} />
            ) : null}
            {snapshot.phase === 'ready' && continuation?.kind === 'unavailable' ? (
              <Text style={styles.meta}>暂时无法继续加载，可以下拉刷新</Text>
            ) : null}
            {requiresReview && snapshot.phase === 'ready' && continuation?.kind === 'end' ? (
              <>
                <Text style={styles.meta}>请核对本次付款。完成核对只解除待确认状态，不会发起付款。</Text>
                <AppButton
                  label="已核对付款记录"
                  onPress={() => {
                    if (current.current === snapshot) onRecords(snapshot.pages);
                  }}
                />
              </>
            ) : null}
          </View>
        }
      />
    </ModalSheetFrame>
  );
}
