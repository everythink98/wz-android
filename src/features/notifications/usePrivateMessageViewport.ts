import { useLayoutEffect, useRef, useState } from 'react';
import type { NotificationDetail } from '@/domain/notifications/models';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';

type Layout = { y: number; height: number };

export function usePrivateMessageViewport(
  messages: NotificationDetail['messages'],
  onVisible: ((floors: readonly number[]) => void) | undefined,
  visible: boolean,
  sessionEpoch: number | undefined
) {
  const [layouts] = useState(() => new Map<string, Layout>());
  const measured = useRef<{
    messages: typeof messages;
    rows: { top: number; bottom: number; height: number; floor: number }[];
    ordered: boolean;
  } | null>(null);
  const viewport = useRef<Layout>({ y: 0, height: 0 });
  const layoutFrame = useRef<number | null>(null);
  const active = Boolean(onVisible && visible);
  const measure = useLatestCallback(() => {
    if (!active || !onVisible) return;
    const { y, height } = viewport.current;
    const floors: number[] = [];
    if (height && messages) {
      const bottom = y + height;
      if (measured.current?.messages !== messages) {
        const rows = [];
        let ordered = true;
        let lastBottom = -Infinity;
        for (const message of messages) {
          const layout = layouts.get(message.id);
          if (!layout || !message.postNumber || layout.height <= 0) continue;
          const top = layout.y;
          const end = top + layout.height;
          if (top < lastBottom) ordered = false;
          lastBottom = end;
          rows.push({ top, bottom: end, height: layout.height, floor: message.postNumber });
        }
        measured.current = { messages, rows, ordered };
      }
      const { rows, ordered } = measured.current;
      let first = 0;
      // During a prepend, old and new layout coordinates may coexist for one frame.
      if (ordered) {
        let end = rows.length;
        while (first < end) {
          const mid = (first + end) >>> 1;
          if (rows[mid]!.bottom <= y) first = mid + 1;
          else end = mid;
        }
      }
      for (let i = first; i < rows.length; i++) {
        const row = rows[i]!;
        if (ordered && row.top >= bottom) break;
        const visibleHeight = Math.min(bottom, row.bottom) - Math.max(y, row.top);
        if (visibleHeight >= Math.min(height, row.height) / 2) floors.push(row.floor);
      }
    }
    onVisible(floors);
  });
  const layoutChanged = useLatestCallback(() => {
    if (!active || layoutFrame.current !== null) return;
    layoutFrame.current = requestAnimationFrame(() => {
      layoutFrame.current = null;
      measure();
    });
  });
  useLayoutEffect(() => {
    if (!active) return;
    layoutChanged();
    return () => {
      if (layoutFrame.current !== null) cancelAnimationFrame(layoutFrame.current);
      layoutFrame.current = null;
      onVisible?.([]);
    };
  }, [active, layoutChanged, onVisible]);
  useLayoutEffect(() => {
    measured.current = null;
    if (!onVisible) return;
    if (layouts.size) {
      const present = new Set<string>();
      for (const message of messages ?? []) present.add(message.id);
      for (const key of layouts.keys()) if (!present.has(key)) layouts.delete(key);
    }
    layoutChanged();
  }, [layoutChanged, layouts, messages, onVisible, sessionEpoch]);
  const messageLayout = useLatestCallback((id: string, layout: Layout) => {
    measured.current = null;
    layouts.set(id, layout);
    layoutChanged();
  });
  const viewportHeight = useLatestCallback((height: number) => {
    viewport.current.height = height;
    layoutChanged();
  });
  const scroll = useLatestCallback((y: number, height: number) => {
    viewport.current = { y, height };
    measure();
  });
  return { messageLayout, viewportHeight, scroll, layoutChanged };
}
