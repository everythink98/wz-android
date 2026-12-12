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
  const viewport = useRef<Layout>({ y: 0, height: 0 });
  const layoutFrame = useRef<number | null>(null);
  const active = Boolean(onVisible && visible);
  const measure = useLatestCallback(() => {
    if (!active || !onVisible) return;
    const { y, height } = viewport.current;
    const floors: number[] = [];
    if (height && messages) {
      const bottom = y + height;
      for (const message of messages) {
        const layout = layouts.get(message.id);
        if (!layout || !message.postNumber || layout.height <= 0) continue;
        const visibleHeight = Math.min(bottom, layout.y + layout.height) - Math.max(y, layout.y);
        if (visibleHeight >= Math.min(height, layout.height) / 2) floors.push(message.postNumber);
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
    if (!onVisible) return;
    if (layouts.size) {
      const present = new Set<string>();
      for (const message of messages ?? []) present.add(message.id);
      for (const key of layouts.keys()) if (!present.has(key)) layouts.delete(key);
    }
    layoutChanged();
  }, [layoutChanged, layouts, messages, onVisible, sessionEpoch]);
  const messageLayout = useLatestCallback((id: string, layout: Layout) => {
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
