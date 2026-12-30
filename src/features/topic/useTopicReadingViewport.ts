import { useCallback, useEffect, useLayoutEffect, useRef, type RefObject } from 'react';
import { PixelRatio } from 'react-native';
import type { FlashListRef } from '@shopify/flash-list';
import type { ReadingAnchor } from '@/domain/forum/models';
import type { DiscourseReadingRuntime, ReadingSession } from '@/sources/discourseReadingRuntime';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import {
  topicListReadingFloor,
  topicListReadingNeedsDisplayedMedia,
  topicListReadingRevision,
  topicListViewportFloor,
  type TopicListItem,
  type TopicViewportFloor
} from './model/topicListModel';
import type { VisibleTopicRows } from './useTopicVisibleAuthors';
import type { RefreshAnchor } from './model/replyPagination';
import { measuredTopicRow, type useTopicListViewport } from './useTopicListViewport';

type Viewable = { index?: number | null; isViewable?: boolean; item: TopicListItem };

export function useTopicReadingViewport({
  topicId,
  topicKey,
  sessionKey,
  readingLayout,
  items,
  runtime,
  active,
  onFloor,
  listRef,
  viewportRef,
  separatorHeight
}: {
  topicId: string;
  topicKey: string;
  sessionKey: string;
  readingLayout: string;
  items: TopicListItem[];
  runtime?: DiscourseReadingRuntime;
  active: boolean;
  onFloor?: (topicKey: string, floor: TopicViewportFloor) => void;
  listRef: RefObject<FlashListRef<TopicListItem> | null>;
  viewportRef: ReturnType<typeof useTopicListViewport>['viewport'];
  separatorHeight: (item: TopicListItem, next?: TopicListItem) => number;
}) {
  const readingSessionRef = useRef<ReadingSession | null>(null);
  const visible = useRef<VisibleTopicRows>({ topicKey: '', rows: [] });
  const currentSession = useCommittedRef(sessionKey);
  const displayed = useRef<{ session: string; rows: ReadonlySet<string> } | null>(null);
  const currentRows = useCommittedRef(items);
  const reportedFloor = useRef<{ key: string; floor: TopicViewportFloor } | null>(null);

  // Sample native positions when the menu action starts. A reading receipt
  // may be paused by the menu, or unavailable altogether on other forums.
  function captureRefreshPosition(): RefreshAnchor | undefined {
    const viewport = viewportRef.current;
    const list = listRef.current;
    if (!list || viewport.topicKey !== topicKey || !(viewport.offset > 0)) return;
    // Reading receipts deliberately wait for dwell time. A layout correction
    // or a second refresh can precede that callback, even with no user scroll.
    const range = list.computeVisibleIndices?.();
    const observed = visible.current.topicKey === topicKey ? visible.current.rows : [];
    const start = range?.startIndex ?? observed[0]?.index;
    const end = range?.endIndex ?? observed.at(-1)?.index;
    if (start == null || end == null) return;
    let anchor: RefreshAnchor | undefined;
    for (let index = Math.max(0, start); index <= end && index < items.length; index++) {
      const item = items[index];
      const layout = measuredTopicRow(list, index, viewport);
      if (
        !layout ||
        layout.top >= viewport.height ||
        layout.top + layout.height <= separatorHeight(item, items[index + 1])
      )
        continue;
      if (item.type.startsWith('topic')) return;
      if (!('reply' in item)) continue;
      const { commentId, floor, replyLocationConflict } = item.reply;
      if ((!commentId && !floor) || replyLocationConflict === 'identity' || (!commentId && replyLocationConflict))
        continue;
      if (anchor) {
        if (anchor.commentId !== commentId || anchor.floor !== floor) anchor.lastVisible = { commentId, floor };
        continue;
      }
      anchor = {
        commentId,
        floor,
        rowKey: item.key,
        revision: topicListReadingRevision(item, readingLayout),
        // A measured neighbour below an unmeasured first row must stay below it.
        offset: -layout.top || 0
      };
    }
    return anchor;
  }

  const reportViewport = useCallback(() => {
    const session = readingSessionRef.current;
    const { rows } = visible.current;
    if ((!session && !onFloor) || visible.current.topicKey !== topicKey || currentSession.current !== sessionKey)
      return;
    const viewport = viewportRef.current;
    if (viewport.topicKey !== topicKey) return;
    const list = listRef.current;
    const shown = displayed.current?.session === sessionKey ? displayed.current.rows : undefined;
    const floors: number[] = [];
    let anchor: ReadingAnchor | undefined;
    let bottomFloor: TopicViewportFloor | undefined;
    // A single sample supplies the first readable anchor and last visible floor.
    // Without reading receipts only the bottommost visible post is needed.
    for (let i = 0; i < rows.length; i++) {
      const observed = rows[session ? i : rows.length - i - 1];
      const index = observed.index;
      if (typeof index !== 'number') continue;
      const item = currentRows.current[index];
      if (!item || item.key !== observed.item.key) continue;
      const floor = session && topicListReadingFloor(item);
      const jumpFloor = onFloor ? topicListViewportFloor(item) : undefined;
      if (!floor && jumpFloor === undefined) continue;
      const layout = measuredTopicRow(list, index, viewport);
      if (!layout) continue;
      const bottom = layout.top + layout.height - separatorHeight(item, currentRows.current[index + 1]);
      const visibleHeight = Math.min(bottom, viewport.height) - Math.max(layout.top, 0);
      if (PixelRatio.roundToNearestPixel(visibleHeight) <= 0) continue;
      const offset = Math.max(0, -layout.top);
      if (jumpFloor !== undefined) bottomFloor = jumpFloor;
      if (!session) break;
      if (!floor || (topicListReadingNeedsDisplayedMedia(item) && !shown?.has(item.key))) continue;
      anchor ??= { floor, rowKey: item.key, revision: topicListReadingRevision(item, readingLayout), offset };
      floors.push(floor);
    }
    session?.visible(floors, anchor);
    if (
      onFloor &&
      bottomFloor !== undefined &&
      (reportedFloor.current?.key !== topicKey || reportedFloor.current.floor !== bottomFloor)
    ) {
      reportedFloor.current = { key: topicKey, floor: bottomFloor };
      onFloor(topicKey, bottomFloor);
    }
  }, [
    onFloor,
    topicKey,
    sessionKey,
    currentSession,
    readingLayout,
    currentRows,
    listRef,
    viewportRef,
    separatorHeight
  ]);

  const reportDisplayedRows = useCallback(
    (rows: ReadonlySet<string>) => {
      if (currentSession.current !== sessionKey) return;
      displayed.current = { session: sessionKey, rows };
      reportViewport();
    },
    [currentSession, sessionKey, reportViewport]
  );

  const observe = useCallback(
    (viewableItems: Viewable[]) => {
      if (currentSession.current !== sessionKey) return false;
      visible.current = {
        topicKey,
        rows: viewableItems.filter((row) => row.isViewable !== false).sort((a, b) => (a.index || 0) - (b.index || 0))
      };
      reportViewport();
      return true;
    },
    [currentSession, sessionKey, topicKey, reportViewport]
  );

  const scope = runtime?.scope();
  useLayoutEffect(() => {
    const session = runtime?.begin(topicId);
    readingSessionRef.current = session || null;
    return () => {
      session?.end();
      readingSessionRef.current = null;
    };
  }, [runtime, scope, topicId]);
  useLayoutEffect(() => {
    // A replacement row at the same index does not trigger a FlashList event.
    if (visible.current.topicKey !== topicKey) visible.current = { topicKey, rows: [] };
    else
      visible.current.rows = visible.current.rows.flatMap(({ item, index }) => {
        const current = typeof index === 'number' ? items[index] : undefined;
        return current?.key === item.key ? [{ item: current, index }] : [];
      });
    if (!runtime && !onFloor) return;
    reportViewport();
    listRef.current?.recomputeViewableItems?.();
  }, [topicKey, items, listRef, reportViewport, runtime, scope, onFloor]);
  useEffect(() => {
    readingSessionRef.current?.active(active);
  }, [active, runtime, topicId, scope]);
  const interact = useCallback(() => readingSessionRef.current?.interact(), []);
  return { visible, reportViewport, reportDisplayedRows, observe, interact, captureRefreshPosition };
}
