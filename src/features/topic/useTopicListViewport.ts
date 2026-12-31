import type { FlashListRef } from '@shopify/flash-list';
import type { TopicListItem } from './model/topicListModel';
import { useCallback, useEffect, useRef } from 'react';
import type { NativeScrollEvent } from 'react-native';
import type { ReplyOrder, Source } from '@/domain/forum/models';
import { diagnosticRef, type DiagnosticFields } from '@/platform/diagnostics/diagnosticPolicy';
import { beginDiagnosticTrace, finishDiagnosticTrace } from '@/platform/diagnostics/diagnostics';
import { replyEdgeKey, type useTopicReplyEdgeLoad } from './useTopicReplyEdgeLoad';
import type { TopicScreenRead } from './useTopicController';

// Layout estimates can guide prefetch, but cannot prove arrival or a read.
export function measuredTopicRow(
  list: FlashListRef<TopicListItem> | null,
  index: number,
  viewport: { offset: number; height: number }
) {
  if (!list || viewport.height <= 0) return;
  const layout = list.getLayout(index);
  if (!layout?.isHeightMeasured || layout.height <= 0) return;
  return { top: layout.y + (list.getFirstItemOffset?.() || 0) - viewport.offset, height: layout.height };
}

export function useTopicListViewport(
  topicKey: string,
  source: Source,
  replyOrder: ReplyOrder,
  {
    topicReplies,
    replyPreviousCursor,
    replyNextCursor
  }: Pick<TopicScreenRead, 'topicReplies' | 'replyPreviousCursor' | 'replyNextCursor'>
) {
  const topicRef = diagnosticRef('topic', topicKey);
  const logScroll = useCallback(
    (operation: 'scroll-command' | 'scroll-window' | 'scroll-position', details: DiagnosticFields) => {
      const fields = { source, topicRef, ...details };
      const trace = beginDiagnosticTrace('topic', operation, fields);
      finishDiagnosticTrace(trace, 'success', fields);
    },
    [source, topicRef]
  );
  const itemCount = topicReplies.length;
  const firstFloor = topicReplies[0]?.floor;
  const lastFloor = topicReplies.at(-1)?.floor;
  const cursor = `${topicKey}:${replyOrder}:${replyEdgeKey(replyPreviousCursor)}:${replyEdgeKey(replyNextCursor)}`;
  useEffect(() => {
    logScroll('scroll-window', {
      cursorRef: diagnosticRef('cursor', cursor),
      replyOrder,
      itemCount,
      firstFloor,
      lastFloor
    });
  }, [logScroll, cursor, replyOrder, itemCount, firstFloor, lastFloor]);
  const recordScrollCommand = useCallback(
    (
      scrollReason: NonNullable<DiagnosticFields['scrollReason']>,
      target: Pick<DiagnosticFields, 'targetIndex' | 'offset'>
    ) => logScroll('scroll-command', { scrollReason, ...target }),
    [logScroll]
  );

  // Only native measurements update this viewport. A requested offset is not yet a visible reading position.
  const viewport = useRef({ topicKey, offset: 0, height: 0 });
  const recordLayout = useCallback(
    (height: number) => {
      const previous = viewport.current;
      viewport.current = { topicKey, offset: previous.topicKey === topicKey ? previous.offset : 0, height };
    },
    [topicKey]
  );
  const recordPosition = useCallback(
    (offset: number, height: number) => {
      viewport.current = { topicKey, offset, height };
    },
    [topicKey]
  );
  const recordScroll = useCallback(
    (
      nativeEvent: NativeScrollEvent & { contentOffsetCorrection?: { y: number } },
      replyScrollPhase: ReturnType<typeof useTopicReplyEdgeLoad>['phase']
    ) => {
      const previousViewport = viewport.current;
      if (
        previousViewport.topicKey === topicKey &&
        nativeEvent.layoutMeasurement.height > 0 &&
        previousViewport.offset > nativeEvent.layoutMeasurement.height &&
        nativeEvent.contentOffset.y <= 24
      ) {
        logScroll('scroll-position', {
          previousOffset: previousViewport.offset,
          offset: nativeEvent.contentOffset.y,
          contentHeight: nativeEvent.contentSize.height,
          viewportHeight: nativeEvent.layoutMeasurement.height,
          correction: nativeEvent.contentOffsetCorrection?.y || 0,
          scrollPhase: replyScrollPhase()
        });
      }
      recordPosition(nativeEvent.contentOffset.y, nativeEvent.layoutMeasurement.height);
    },
    [recordPosition, logScroll, topicKey]
  );
  return { topicRef, viewport, recordLayout, recordPosition, recordScroll, recordScrollCommand };
}
