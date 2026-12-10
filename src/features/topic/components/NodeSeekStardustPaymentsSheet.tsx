import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FlatList, StyleSheet, Text, useWindowDimensions, View, type NativeScrollEvent } from 'react-native';
import { formatDateTime } from '@/domain/forum/presentation';
import {
  summarizeNodeSeekStardustPaymentPages,
  type NodeSeekStardustPaymentPage,
  type NodeSeekStardustStatus
} from '@/domain/forum/nodeSeekStardust';
import { withAbortableTimeout } from '@/platform/network/request';
import { AppButton } from '@/ui/controls/ButtonControls';
import { EmptyText, LoadingState } from '@/ui/controls/FeedbackStates';
import { ModalSheetFrame, ModalSheetHeader } from '@/ui/controls/ModalSheetFrame';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import {
  createUiFontSizer,
  fontFamilyValue,
  textSizeStyle,
  type ReaderStyleSettings,
  type ReaderTheme
} from '@/ui/theme/tokens';

export type StardustPaymentSheetStart =
  | { kind: 'page'; page: NodeSeekStardustPaymentPage }
  | { kind: 'pending'; status: Promise<NodeSeekStardustStatus | null> }
  | { kind: 'unloaded' };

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

function createStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const fontSize = createUiFontSizer(settings);
  const fontFamily = fontFamilyValue(settings.uiFontFamily);
  return StyleSheet.create({
    list: { flexShrink: 1 },
    row: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      gap: 8,
      paddingVertical: 12,
      borderTopColor: theme.line,
      borderTopWidth: StyleSheet.hairlineWidth
    },
    payer: { flex: 1, minWidth: 0, gap: 4 },
    text: { color: theme.ink, fontFamily, ...textSizeStyle(fontSize(14), fontSize(20)) },
    meta: { color: theme.muted, fontFamily, ...textSizeStyle(fontSize(12), fontSize(17)) },
    total: { color: theme.ink, fontFamily, ...textSizeStyle(fontSize(13), fontSize(19)), paddingBottom: 10 },
    amount: {
      color: theme.ink,
      fontFamily,
      ...textSizeStyle(fontSize(14), fontSize(20)),
      fontVariant: ['tabular-nums'],
      flexShrink: 1,
      maxWidth: '50%',
      textAlign: 'right'
    },
    footer: { paddingVertical: 10, alignItems: 'center', gap: 8 }
  });
}

export function NodeSeekStardustPaymentsSheet({
  start,
  readPage,
  onClose
}: {
  start: StardustPaymentSheetStart;
  readPage: (beforeId: number | undefined, signal: AbortSignal) => Promise<NodeSeekStardustPaymentPage>;
  onClose: () => void;
}) {
  const { styles } = useReaderThemeStyles(createStyles);
  const { height } = useWindowDimensions();
  const [snapshot, setSnapshot] = useState<PaymentList>(() => ({
    phase: 'ready',
    pages: start.kind === 'page' ? [start.page] : []
  }));
  // Event ownership is synchronous so repeated scroll events cannot dispatch the same cursor.
  const current = useRef(snapshot);
  const dragOffset = useRef<number | null>(null);
  const committedReadPage = useCommittedRef(readPage);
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
        const initial =
          target.kind === 'initial' && start.kind === 'pending'
            ? (await withAbortableTimeout(start.status, { signal }))?.firstPage
            : undefined;
        const page =
          initial ?? (await committedReadPage.current(target.kind === 'next' ? target.beforeId : undefined, signal));
        if (current.current === loading && !signal.aborted) {
          publish({ phase: 'ready', pages: target.kind === 'next' ? [...previous.pages, page] : [page] });
        }
      } catch {
        if (current.current === loading && !signal.aborted) publish({ phase: 'failed', target, pages: previous.pages });
      }
    },
    [committedReadPage, publish, start]
  );

  useEffect(() => {
    if (start.kind !== 'page') void request({ kind: 'initial' });
    return () => {
      const pending = current.current;
      if (pending.phase === 'loading') {
        pending.operation.abort();
        current.current = { phase: 'ready', pages: pending.pages };
      }
    };
  }, [request, start.kind]);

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
            {snapshot.phase === 'loading' && snapshot.target.kind !== 'refresh' ? (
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
          </View>
        }
      />
    </ModalSheetFrame>
  );
}
