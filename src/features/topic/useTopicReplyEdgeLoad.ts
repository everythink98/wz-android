import { useCallback, useRef, type RefObject } from 'react';
import { PixelRatio, type NativeScrollEvent } from 'react-native';
import type { FlashListRef, ScrollPositionSync } from '@shopify/flash-list';
import type { ReplyCursorPosition } from './model/replyPagination';
import type { TopicListItem } from './model/topicListModel';
import type { useTopicController } from './useTopicController';

type EdgeRead = Pick<
  ReturnType<typeof useTopicController>,
  | 'replyPreviousCursor'
  | 'replyNextCursor'
  | 'loadMoreReplies'
  | 'loadPreviousReplies'
  | 'loadingMoreReplies'
  | 'loadingPreviousReplies'
  | 'replyStartError'
  | 'replyEndError'
>;
export type ScrollSample = NativeScrollEvent & {
  contentOffsetCorrection?: { y: number };
  scrollCorrectionCycle?: number;
};
type Gesture = 'idle' | 'drag' | 'awaiting-momentum' | 'momentum';
const START_THRESHOLD = 3;
const END_THRESHOLD = 0.55;

export function replyEdgeKey(cursor: ReplyCursorPosition | undefined) {
  return cursor && `${cursor.page}:${cursor.offset}`;
}

export function useTopicReplyEdgeLoad({
  active,
  read,
  startIndex,
  endIndex,
  list
}: {
  active: boolean;
  read: EdgeRead;
  startIndex: number;
  endIndex: number;
  list: RefObject<Pick<FlashListRef<TopicListItem>, 'getLayout' | 'getFirstItemOffset'> | null>;
}) {
  const scroll = useRef({ gesture: 'idle' as Gesture, offset: 0, correction: 0, cycleId: 0, start: '', end: '' });
  const loading = useRef(false);
  const stop = useCallback(() => {
    scroll.current.gesture = 'idle';
  }, []);
  const begin = useCallback((event: ScrollSample) => {
    scroll.current = {
      gesture: 'drag',
      offset: event.contentOffset.y,
      correction: event.contentOffsetCorrection?.y || 0,
      cycleId: event.scrollCorrectionCycle ?? 0,
      start: '',
      end: ''
    };
  }, []);
  const momentumBegin = useCallback(() => {
    if (scroll.current.gesture === 'awaiting-momentum') scroll.current.gesture = 'momentum';
  }, []);
  const momentumEnd = useCallback(() => {
    if (scroll.current.gesture === 'momentum') scroll.current.gesture = 'idle';
  }, []);
  const dragEnd = useCallback((event: NativeScrollEvent) => {
    if (scroll.current.gesture !== 'drag') return;
    scroll.current.gesture = event.velocity?.y ? 'awaiting-momentum' : 'idle';
  }, []);
  const synchronize = useCallback(({ offset, correction, cycleId, newCycle }: ScrollPositionSync) => {
    if (newCycle) Object.assign(scroll.current, { offset, correction, cycleId });
  }, []);
  // A native correction can share a frame with a drag. Only its residual
  // movement, rounded once in physical pixels, belongs to the reader.
  const movement = useCallback((event: ScrollSample) => {
    const current = scroll.current;
    const correction = event.contentOffsetCorrection?.y || 0;
    const cycleId = event.scrollCorrectionCycle ?? 0;
    const pixels =
      current.cycleId === cycleId && (current.gesture === 'drag' || current.gesture === 'momentum')
        ? Math.round((event.contentOffset.y - current.offset - (correction - current.correction)) * PixelRatio.get())
        : 0;
    current.offset = event.contentOffset.y;
    current.correction = correction;
    current.cycleId = cycleId;
    return pixels;
  }, []);
  const previous = replyEdgeKey(read.replyPreviousCursor);
  const next = replyEdgeKey(read.replyNextCursor);
  const advance = useCallback(
    (event: ScrollSample, pixels: number) => {
      const current = scroll.current;
      if (!active || pixels === 0 || loading.current || read.loadingMoreReplies || read.loadingPreviousReplies) return;
      const { contentOffset, contentSize, layoutMeasurement } = event;
      if (layoutMeasurement.height <= 0) return;
      let load: EdgeRead['loadPreviousReplies'] | undefined;
      if (pixels < 0 && previous && !read.replyStartError && startIndex >= 0) {
        const layout = list.current?.getLayout(startIndex);
        if (!layout) return;
        const boundary = (list.current?.getFirstItemOffset() || 0) + layout.y;
        if (
          contentOffset.y + layoutMeasurement.height < boundary ||
          contentOffset.y - boundary > START_THRESHOLD * layoutMeasurement.height ||
          current.start === previous
        )
          return;
        current.start = previous;
        load = read.loadPreviousReplies;
      } else if (pixels > 0 && next && !read.replyEndError) {
        if (
          contentOffset.y + layoutMeasurement.height < contentSize.height - END_THRESHOLD * layoutMeasurement.height ||
          current.end === next
        )
          return;
        // A scroll event queued before an append can still describe the previous bottom.
        // Only accept a native extent that covers the last row of the current projection.
        const last = list.current?.getLayout(endIndex);
        if (!last) return;
        const bottom = (list.current?.getFirstItemOffset() || 0) + last.y + last.height;
        if (Math.round((bottom - contentSize.height) * PixelRatio.get()) > 0) return;
        current.end = next;
        load = read.loadMoreReplies;
      }
      if (!load) return;
      loading.current = true;
      void load().finally(() => {
        loading.current = false;
      });
    },
    [
      active,
      endIndex,
      list,
      next,
      previous,
      read.loadMoreReplies,
      read.loadPreviousReplies,
      read.loadingMoreReplies,
      read.loadingPreviousReplies,
      read.replyEndError,
      read.replyStartError,
      startIndex
    ]
  );
  const phase = useCallback(
    () => (scroll.current.gesture === 'awaiting-momentum' ? 'idle' : scroll.current.gesture),
    []
  );
  return { stop, begin, momentumBegin, momentumEnd, dragEnd, synchronize, movement, advance, phase };
}
