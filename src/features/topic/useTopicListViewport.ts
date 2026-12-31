import type { FlashListRef, ScrollPositionSync } from '@shopify/flash-list';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { LayoutChangeEvent, NativeSyntheticEvent } from 'react-native';
import type { TopicDetail } from '@/domain/forum/models';
import { diagnosticRef, type DiagnosticFields } from '@/platform/diagnostics/diagnosticPolicy';
import { beginDiagnosticTrace, finishDiagnosticTrace } from '@/platform/diagnostics/diagnostics';
import { reportScrollPositionSync } from '@/ui/list/reportScrollPositionSync';
import type { TopicListItem } from './model/topicListModel';
import { replyEdgeKey, useTopicReplyEdgeLoad, type ScrollSample } from './useTopicReplyEdgeLoad';
import { useTopicReadingViewport } from './useTopicReadingViewport';
import { useTopicViewportPosition } from './useTopicViewportPosition';
import { useTopicVisibleAuthors } from './useTopicVisibleAuthors';
import type { useTopicListRows } from './useTopicListRows';
import type { TopicScreenRead } from './useTopicController';
import type { TopicSessionController } from './useTopicSessionController';

type ListScrollEvent = NativeSyntheticEvent<ScrollSample>;
type ViewportRead = Parameters<typeof useTopicReplyEdgeLoad>[0]['read'] &
  Pick<
    TopicScreenRead,
    | 'topicReplies'
    | 'readingEntry'
    | 'cancelReplyLocation'
    | 'readingRuntime'
    | 'showVisibleQuoteAuthors'
    | 'repliesLoading'
    | 'repliesError'
  >;

export function useTopicListViewport({
  active,
  topic,
  topicKey,
  sessionKey,
  state,
  read,
  rows,
  list,
  readingPaused,
  readingLayout,
  onFloor,
  onScrollProgress,
  revealSearch
}: {
  active: boolean;
  topic: TopicDetail | null;
  topicKey: string;
  sessionKey: string;
  state: Pick<TopicSessionController['state'], 'selectedTopic' | 'replyOrder' | 'filters'>;
  read: ViewportRead;
  rows: Pick<
    ReturnType<typeof useTopicListRows>,
    'topicListItems' | 'accepted' | 'replyQuotes' | 'quoteSessionIdentity' | 'replyWindowStartIndex' | 'showReplies'
  >;
  list: RefObject<FlashListRef<TopicListItem> | null>;
  readingPaused: boolean;
  readingLayout: string;
  onFloor: Parameters<typeof useTopicReadingViewport>[0]['onFloor'];
  onScrollProgress?: (event: ListScrollEvent, positioning: boolean) => void;
  revealSearch: () => void;
}) {
  const { selectedTopic, replyOrder, filters } = state;
  const source = selectedTopic.source;
  const { topicReplies, replyPreviousCursor, replyNextCursor, readingEntry, cancelReplyLocation } = read;
  const {
    topicListItems: items,
    accepted,
    replyQuotes,
    quoteSessionIdentity,
    replyWindowStartIndex,
    showReplies
  } = rows;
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
  const [loadedDetailKey, setLoadedDetailKey] = useState('');
  useLayoutEffect(() => {
    if (!topic) setLoadedDetailKey('');
  }, [topic]);
  const onLoad = useCallback(() => setLoadedDetailKey(topicKey), [topicKey]);
  const listLoaded = !!topic && loadedDetailKey === topicKey;
  const listVisible = listLoaded && readingEntry?.canShowTopic !== false;
  const { confirm, cancel, ownsScroll, endScroll, directStart, highlightedKey } = useTopicViewportPosition({
    active,
    topicKey,
    listLoaded,
    orderReady: !read.repliesLoading && !read.repliesError,
    readingEntry,
    readingLayout,
    items,
    sessionKey: topic ? sessionKey : undefined,
    viewport,
    list,
    recordScroll: recordScrollCommand
  });
  const readable = active && listVisible && showReplies;
  const { visible, reportViewport, reportDisplayedRows, observe, interact, captureRefreshPosition } =
    useTopicReadingViewport({
      topicId: selectedTopic.id,
      topicKey,
      sessionKey,
      readingLayout,
      items,
      runtime: read.readingRuntime,
      active: readable && !readingPaused,
      onFloor: readable ? onFloor : undefined,
      listRef: list,
      viewportRef: viewport
    });
  const readVisibleAuthors = useTopicVisibleAuthors({
    enabled: active && showReplies,
    topic,
    topicKey,
    sessionIdentity: quoteSessionIdentity,
    viewport: visible,
    expandedAnswer: accepted?.expanded ? accepted.reply : undefined,
    repliesByFloor: replyQuotes.repliesByFloor,
    showAuthors: read.showVisibleQuoteAuthors
  });

  const { stop, begin, advance, movement, synchronize, momentumBegin, momentumEnd, dragEnd, phase } =
    useTopicReplyEdgeLoad({
      active,
      read,
      startIndex: replyWindowStartIndex,
      endIndex: items.length - 1,
      list
    });
  useLayoutEffect(stop, [active, sessionKey, replyOrder, filters, stop]);
  const command = readingEntry?.command;
  useLayoutEffect(() => {
    // A drag ends the command. Its next scroll still belongs to that new drag.
    if (command) stop();
  }, [command, stop]);

  const onCommitLayoutEffect = useCallback(() => {
    confirm();
    reportViewport();
  }, [confirm, reportViewport]);
  const onLayout = useCallback(
    ({ nativeEvent }: LayoutChangeEvent) => {
      const previous = viewport.current;
      viewport.current = {
        topicKey,
        offset: previous.topicKey === topicKey ? previous.offset : 0,
        height: nativeEvent.layout.height
      };
      onCommitLayoutEffect();
      revealSearch();
    },
    [topicKey, onCommitLayoutEffect, revealSearch]
  );
  const onContentSizeChange = useCallback(() => {
    confirm();
    revealSearch();
  }, [confirm, revealSearch]);
  const onViewableItemsChanged = useCallback(
    ({ viewableItems }: { viewableItems: Parameters<typeof observe>[0] }) => {
      if (!observe(viewableItems)) return;
      readVisibleAuthors();
      confirm();
    },
    [observe, readVisibleAuthors, confirm]
  );
  const onScrollPositionSync = useCallback(
    (sample: ScrollPositionSync) => {
      synchronize(sample);
      reportScrollPositionSync('topic', sample);
      viewport.current = { topicKey, offset: sample.offset, height: sample.viewportLength };
      confirm();
    },
    [synchronize, topicKey, confirm]
  );

  const onScrollBeginDrag = useCallback(
    ({ nativeEvent }: ListScrollEvent) => {
      cancel();
      cancelReplyLocation();
      interact();
      begin(nativeEvent);
    },
    [cancel, cancelReplyLocation, interact, begin]
  );
  const onScrollEndDrag = useCallback(({ nativeEvent }: ListScrollEvent) => dragEnd(nativeEvent), [dragEnd]);
  const onMomentumScrollEnd = useCallback(() => {
    endScroll();
    momentumEnd();
  }, [endScroll, momentumEnd]);
  const onScroll = useCallback(
    (event: ListScrollEvent) => {
      const { nativeEvent } = event;
      const { contentOffset, layoutMeasurement, contentSize, contentOffsetCorrection } = nativeEvent;
      const previous = viewport.current;
      const offset = contentOffset.y;
      const height = layoutMeasurement.height;
      const positioning = !listVisible || ownsScroll();
      const pixels = positioning ? 0 : movement(nativeEvent);
      if (previous.topicKey === topicKey && height > 0 && previous.offset > height && offset <= 24) {
        logScroll('scroll-position', {
          previousOffset: previous.offset,
          offset,
          contentHeight: contentSize.height,
          viewportHeight: height,
          correction: contentOffsetCorrection?.y || 0,
          scrollPhase: phase()
        });
      }
      viewport.current = { topicKey, offset, height };
      confirm();
      revealSearch();
      onScrollProgress?.(event, positioning);
      if (pixels) interact();
      reportViewport();
      if (pixels) advance(nativeEvent, pixels);
    },
    [
      listVisible,
      ownsScroll,
      movement,
      topicKey,
      logScroll,
      phase,
      confirm,
      revealSearch,
      onScrollProgress,
      interact,
      reportViewport,
      advance
    ]
  );

  const initialScrollIndexParams = useMemo(
    () => (directStart?.offset ? { viewOffset: directStart.offset } : undefined),
    [directStart?.offset]
  );
  return {
    topicRef,
    listVisible,
    showEntryCover: !listVisible && !directStart,
    highlightedKey,
    stopReplyScroll: stop,
    reportDisplayedRows,
    captureRefreshPosition,
    interact,
    listProps: {
      initialScrollIndex: directStart && directStart.index >= 0 ? directStart.index : undefined,
      initialScrollIndexParams,
      onLoad,
      onCommitLayoutEffect,
      onLayout,
      onContentSizeChange,
      onViewableItemsChanged,
      onScrollPositionSync,
      onScroll,
      onScrollBeginDrag,
      onScrollEndDrag,
      onMomentumScrollBegin: momentumBegin,
      onMomentumScrollEnd
    }
  };
}
