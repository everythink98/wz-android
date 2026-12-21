import { useCallback, useRef } from 'react';
import type { NativeScrollEvent } from 'react-native';
import type { Source } from '@/domain/forum/sourceCatalog';
import { beginDiagnosticTrace, finishDiagnosticTrace } from '@/platform/diagnostics/diagnostics';
import type { useTopicReplyEdgeLoad } from './useTopicReplyEdgeLoad';

// Only native measurements update this viewport. A requested offset is not yet a visible reading position.
export function useTopicListViewport(topicKey: string, source: Source, topicRef: string) {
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
        const fields = {
          source,
          topicRef,
          previousOffset: previousViewport.offset,
          offset: nativeEvent.contentOffset.y,
          contentHeight: nativeEvent.contentSize.height,
          viewportHeight: nativeEvent.layoutMeasurement.height,
          correction: nativeEvent.contentOffsetCorrection?.y || 0,
          scrollPhase: replyScrollPhase()
        };
        const trace = beginDiagnosticTrace('topic', 'scroll-position', fields);
        finishDiagnosticTrace(trace, 'success', fields);
      }
      recordPosition(nativeEvent.contentOffset.y, nativeEvent.layoutMeasurement.height);
    },
    [recordPosition, source, topicKey, topicRef]
  );
  return { viewport, recordLayout, recordPosition, recordScroll };
}
