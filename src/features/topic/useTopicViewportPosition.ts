import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { PixelRatio } from 'react-native';
import type { FlashListRef } from '@shopify/flash-list';
import type { PositionCommand, useTopicLocationRequest } from './useTopicLocationRequest';
import type { DiagnosticFields } from '@/platform/diagnostics/diagnosticPolicy';
import { topicListReadingRevision, type TopicListItem } from './model/topicListModel';

type RecordScroll = (
  reason: NonNullable<DiagnosticFields['scrollReason']>,
  target: Pick<DiagnosticFields, 'targetIndex' | 'offset'>
) => void;

type PositionRequest = {
  topicKey: string;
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
  anchor: ReadingEntry['anchor']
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
  // A saved fragment cannot stand in for an absent reply or a new revision.
  if (anchor?.rowKey && (opening || (resume && index >= 0))) {
    const fragment = items.findIndex(
      (row) => row.key === anchor.rowKey && topicListReadingRevision(row) === anchor.revision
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
    () => listDestination(items, command, location, targetReplyKey, anchor),
    [items, command, location, targetReplyKey, anchor]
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
  const highlightTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [highlightedKey, setHighlightedKey] = useState<string>();
  useEffect(() => {
    // Visibility can be confirmed before an animated scroll ends.
    const current = position.current;
    if (!command && current.phase === 'positioned' && current.request.topicKey === topicKey) return;
    position.current = { phase: 'idle' };
    if (highlightTimer.current) clearTimeout(highlightTimer.current);
    setHighlightedKey(undefined);
  }, [topicKey, command]);
  useEffect(
    () => () => {
      if (highlightTimer.current) clearTimeout(highlightTimer.current);
    },
    []
  );
  const confirm = useCallback(() => {
    const pending = position.current;
    const native = viewport.current;
    if (
      !active ||
      loadedDetailKey !== topicKey ||
      (pending.phase !== 'awaiting-viewport' && pending.phase !== 'interrupted') ||
      pending.request.topicKey !== topicKey ||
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
      const layout = host?.getLayout(index);
      if (!layout?.isHeightMeasured || layout.height <= 0) return;
      const offset = Math.min(request.offset, Math.max(0, layout.height - 1));
      pixel = (host?.getFirstItemOffset() || 0) + layout.y + offset - native.offset;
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
    if (request.highlight) {
      setHighlightedKey(request.rowKey);
      highlightTimer.current = setTimeout(() => setHighlightedKey(undefined), 1800);
    }
    readingEntry?.onViewportConfirmed();
  }, [active, command, items, list, loadedDetailKey, readingEntry, targetIndex, topicKey, viewport]);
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
    const blockedByFilters = filtersActive && !ordering;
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
      if (ordering || (lostRow && readingEntry.canResolveTarget)) {
        position.current = { phase: 'handled' };
        readingEntry.failed();
      }
      return;
    }
    const highlight = reason === 'reply-location';
    position.current = {
      phase: 'awaiting-viewport',
      request: { topicKey, command, rowKey, offset: targetOffset, highlight }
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
    readingEntry,
    recordScroll,
    targetIndex,
    targetOffset,
    opening,
    reason,
    rowKey,
    targetReplyKey,
    topicKey
  ]);
  return { confirm, cancel, ownsScroll, endScroll, highlightedKey, directStart };
}
