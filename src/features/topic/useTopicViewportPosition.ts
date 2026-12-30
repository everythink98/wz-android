import { measuredTopicRow } from './useTopicListViewport';
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { PixelRatio } from 'react-native';
import type { FlashListRef } from '@shopify/flash-list';
import type { PositionCommand, useTopicLocationRequest } from './useTopicLocationRequest';
import type { DiagnosticFields } from '@/platform/diagnostics/diagnosticPolicy';
import { topicListReadingFloor, topicListReadingRevision, type TopicListItem } from './model/topicListModel';

type RecordScroll = (
  reason: NonNullable<DiagnosticFields['scrollReason']>,
  target: Pick<DiagnosticFields, 'targetIndex' | 'offset'>
) => void;

type PositionRequest = {
  topicKey: string;
  mediaSessionIdentity: string | undefined;
  command: PositionCommand;
  rowKey?: string;
  offset: number;
  highlight: boolean;
};

type PositionState =
  | { phase: 'idle' }
  | { phase: 'handled' }
  | { phase: 'awaiting-viewport' | 'interrupted' | 'positioned'; request: PositionRequest };

type ReadingEntry = Pick<
  ReturnType<typeof useTopicLocationRequest>['entry'],
  'command' | 'location' | 'anchor' | 'onViewportConfirmed' | 'ready' | 'canResolveTarget' | 'failed'
> & { targetReplyKey?: string };

function listDestination(
  items: readonly TopicListItem[],
  command: PositionCommand | undefined,
  location: ReadingEntry['location'],
  targetReplyKey: string | undefined,
  anchor: ReadingEntry['anchor'],
  readingLayout: string
) {
  const order = command?.kind === 'order';
  const opening = location?.kind === 'opening';
  const resume = location?.kind === 'reply' && location.target.readingResume;
  let index = -1;
  let offset = 0;
  if (command && (order || targetReplyKey)) {
    index = items.findIndex(
      (row) => (row.type === 'reply' || row.type === 'replyStart') && (order || row.key === targetReplyKey)
    );
  }
  if (command?.kind === 'refresh' && index >= 0) {
    const saved = command.anchor;
    const fragment = items.findIndex(
      (row) =>
        row.key === saved.rowKey &&
        'reply' in row &&
        (saved.commentId != null ? row.reply.commentId === saved.commentId : row.reply.floor === saved.floor) &&
        topicListReadingRevision(row, readingLayout) === saved.revision
    );
    if (fragment >= 0) index = fragment;
    if (fragment >= 0 || !saved.rowKey) offset = saved.offset;
  }
  // A saved fragment cannot stand in for an absent reply or a new revision.
  if (anchor?.rowKey && anchor.revision && (opening || (resume && index >= 0))) {
    const fragment = items.findIndex(
      (row) =>
        row.key === anchor.rowKey &&
        topicListReadingFloor(row) === anchor.floor &&
        topicListReadingRevision(row, readingLayout) === anchor.revision
    );
    if (fragment >= 0) {
      index = fragment;
      offset = anchor.offset || 0;
    }
  }
  const reason = order
    ? 'reply-order'
    : resume || (opening && anchor)
      ? 'reading-resume'
      : opening
        ? 'opening'
        : 'reply-location';
  return { index, offset, rowKey: items[index]?.key, reason, opening } as const;
}

function positionRowIndex(items: readonly TopicListItem[], targetIndex: number, rowKey: string) {
  return items[targetIndex]?.key === rowKey ? targetIndex : items.findIndex((item) => item.key === rowKey);
}

export function useTopicViewportPosition({
  active,
  topicKey,
  loadedDetailKey,
  orderReady,
  canShowReplies,
  filtersActive,
  clearFilters,
  readingEntry,
  readingLayout,
  items,
  mediaSessionIdentity,
  viewport,
  list,
  recordScroll
}: {
  active: boolean;
  topicKey: string;
  loadedDetailKey: string;
  orderReady: boolean;
  canShowReplies: boolean;
  filtersActive: boolean;
  clearFilters: () => void;
  readingEntry: ReadingEntry;
  readingLayout: string;
  items: readonly TopicListItem[];
  mediaSessionIdentity: string | undefined;
  viewport: RefObject<{ topicKey: string; offset: number; height: number }>;
  list: RefObject<FlashListRef<TopicListItem> | null>;
  recordScroll: RecordScroll;
}) {
  const command = readingEntry?.command;
  const location = readingEntry?.location;
  const anchor = readingEntry?.anchor;
  const targetReplyKey = readingEntry?.targetReplyKey;
  const destination = useMemo(
    () => listDestination(items, command, location, targetReplyKey, anchor, readingLayout),
    [items, command, location, targetReplyKey, anchor, readingLayout]
  );
  const { index: targetIndex, offset: targetOffset, rowKey, reason, opening } = destination;
  // FlashList can start at the very same destination we later verify. Never
  // reuse its initial layout for a replacement session, command or row.
  const ready =
    mediaSessionIdentity !== undefined &&
    readingEntry?.ready !== false &&
    readingEntry?.canResolveTarget !== false &&
    (location?.kind !== 'reply' || targetIndex >= 0);
  const [initial] = useState(() =>
    active && ready
      ? { topicKey, mediaSessionIdentity, command, rowKey, index: targetIndex, offset: targetOffset }
      : null
  );
  const directStart =
    ready &&
    initial?.topicKey === topicKey &&
    initial.mediaSessionIdentity === mediaSessionIdentity &&
    initial.command === command &&
    initial.rowKey === rowKey &&
    initial.index === targetIndex &&
    initial.offset === targetOffset
      ? initial
      : null;
  const position = useRef<PositionState>({ phase: 'idle' });
  const [highlight, setHighlight] = useState<PositionRequest>();
  // Confirmation releases the command, possibly in the same batch as momentum end.
  // Keep the tint for that request only, never for a replacement with the same row key.
  if (
    highlight &&
    (highlight.topicKey !== topicKey ||
      highlight.mediaSessionIdentity !== mediaSessionIdentity ||
      (command && highlight.command !== command))
  ) {
    setHighlight(undefined);
  }
  useEffect(() => {
    if (!highlight) return;
    const timer = setTimeout(() => setHighlight((current) => (current === highlight ? undefined : current)), 1800);
    return () => clearTimeout(timer);
  }, [highlight]);
  useEffect(() => {
    // Visibility can be confirmed before an animated scroll ends.
    const current = position.current;
    if (
      !command &&
      current.phase === 'positioned' &&
      current.request.topicKey === topicKey &&
      current.request.mediaSessionIdentity === mediaSessionIdentity
    )
      return;
    position.current = { phase: 'idle' };
  }, [topicKey, mediaSessionIdentity, command]);
  const confirm = useCallback(() => {
    const pending = position.current;
    const native = viewport.current;
    if (
      !active ||
      loadedDetailKey !== topicKey ||
      (pending.phase !== 'awaiting-viewport' && pending.phase !== 'interrupted') ||
      pending.request.topicKey !== topicKey ||
      pending.request.mediaSessionIdentity !== mediaSessionIdentity ||
      pending.request.command !== command ||
      native.topicKey !== topicKey ||
      native.height <= 0
    )
      return;
    const request = pending.request;
    const topBoundary = PixelRatio.roundToNearestPixel(-1);
    let pixel = -native.offset;
    if (request.rowKey) {
      const index = positionRowIndex(items, targetIndex, request.rowKey);
      if (index < 0) return;
      const host = list.current;
      const layout = measuredTopicRow(host, index, native);
      if (!layout) return;
      const offset = Math.min(request.offset, Math.max(0, layout.height - 1));
      pixel = layout.top + offset;
      if (request.offset > layout.height && PixelRatio.roundToNearestPixel(pixel) < topBoundary) {
        // A saved offset can be past the end of the row after it is measured at a new height.
        position.current = { ...pending, request: { ...request, offset } };
        void host?.scrollToIndex({ animated: false, index, viewPosition: 0, viewOffset: offset });
        return;
      }
    }
    const rounded = PixelRatio.roundToNearestPixel(pixel);
    if (rounded < topBoundary || rounded >= PixelRatio.roundToNearestPixel(native.height)) return;
    position.current = { phase: 'positioned', request };
    if (request.highlight) setHighlight(request);
    readingEntry?.onViewportConfirmed();
  }, [
    active,
    command,
    items,
    list,
    loadedDetailKey,
    mediaSessionIdentity,
    readingEntry,
    targetIndex,
    topicKey,
    viewport
  ]);
  const cancel = useCallback(() => {
    position.current = { phase: 'handled' };
  }, []);
  const ownsScroll = useCallback(() => {
    const current = position.current;
    return (
      current.phase === 'awaiting-viewport' ||
      current.phase === 'interrupted' ||
      (current.phase === 'positioned' && current.request.highlight)
    );
  }, []);
  const endScroll = useCallback(() => {
    if (position.current.phase === 'positioned') {
      position.current = { phase: 'handled' };
    }
  }, []);
  useEffect(() => {
    const current = position.current;
    if (!active) {
      if (current.phase === 'awaiting-viewport') position.current = { ...current, phase: 'interrupted' };
      return;
    }
    if (loadedDetailKey !== topicKey || !command) return;
    const ordering = reason === 'reply-order';
    if (ordering ? !orderReady : !canShowReplies) return;
    const blockedByFilters = filtersActive && !ordering && command.kind !== 'refresh';
    const pendingRow = current.phase === 'awaiting-viewport' ? current.request.rowKey : undefined;
    const lostRow = pendingRow && !blockedByFilters && positionRowIndex(items, targetIndex, pendingRow) < 0;
    if (current.phase !== 'idle' && !lostRow) {
      confirm();
      if (position.current.phase !== 'interrupted') return;
    }
    if (blockedByFilters) {
      if (opening || targetReplyKey) clearFilters();
      return;
    }
    if (targetIndex < 0 && !opening) {
      if (ordering || (command.kind === 'refresh' && targetReplyKey) || (lostRow && readingEntry.canResolveTarget)) {
        position.current = { phase: 'handled' };
        readingEntry.failed();
      }
      return;
    }
    if (command.kind === 'refresh' && viewport.current.topicKey === topicKey) {
      const layout = measuredTopicRow(list.current, targetIndex, viewport.current);
      // A command would suspend FlashList's own offset correction during the
      // next layout pass. Leave an already aligned, measured anchor in place.
      if (layout && Math.abs(PixelRatio.roundToNearestPixel(layout.top + targetOffset)) <= 1) {
        position.current = { phase: 'handled' };
        readingEntry.onViewportConfirmed();
        return;
      }
    }
    const highlight = reason === 'reply-location' && command.kind !== 'refresh';
    position.current = {
      phase: 'awaiting-viewport',
      request: { topicKey, mediaSessionIdentity, command, rowKey, offset: targetOffset, highlight }
    };
    recordScroll(reason, { ...(rowKey ? { targetIndex } : {}), offset: targetOffset });
    void list.current?.scrollToIndex({
      animated: highlight || ordering,
      index: rowKey ? targetIndex : 0,
      ...(opening ? {} : { viewPosition: 0 }),
      viewOffset: rowKey ? targetOffset : 0 - (list.current?.getFirstItemOffset() || 0)
    });
    confirm();
  }, [
    active,
    canShowReplies,
    orderReady,
    clearFilters,
    command,
    confirm,
    filtersActive,
    items,
    list,
    loadedDetailKey,
    mediaSessionIdentity,
    readingEntry,
    recordScroll,
    targetIndex,
    targetOffset,
    viewport,
    opening,
    reason,
    rowKey,
    targetReplyKey,
    topicKey
  ]);
  return { confirm, cancel, ownsScroll, endScroll, highlightedKey: highlight?.rowKey, directStart };
}
