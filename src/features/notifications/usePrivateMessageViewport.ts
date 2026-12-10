import { useLayoutEffect, useRef } from 'react';
import type { NotificationDetail } from '@/domain/notifications/models';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';

type Layout = { y: number; height: number };

export function usePrivateMessageViewport(
  messages: NotificationDetail['messages'],
  onVisible: ((floors: readonly number[]) => void) | undefined,
  visible: boolean,
  sessionEpoch: number | undefined
) {
  const layouts = useRef(new Map<string, Layout>());
  const viewport = useRef<Layout>({ y: 0, height: 0 });
  const layoutFrame = useRef<number | null>(null);
  const active = Boolean(onVisible && visible);
  const measure = useLatestCallback(() => {
    if (!active || !onVisible) return;
    const { y, height } = viewport.current;
    const floors = (messages ?? []).flatMap((message) => {
      const layout = layouts.current.get(message.id);
      if (!height || !layout || !message.postNumber || layout.height <= 0) return [];
      const visibleHeight = Math.min(y + height, layout.y + layout.height) - Math.max(y, layout.y);
      return visibleHeight >= Math.min(height, layout.height) / 2 ? [message.postNumber] : [];
    });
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
    const present = new Set(messages?.map((message) => message.id));
    for (const key of layouts.current.keys()) if (!present.has(key)) layouts.current.delete(key);
    layoutChanged();
  }, [layoutChanged, messages, onVisible, sessionEpoch]);
  const messageLayout = useLatestCallback((id: string, layout: Layout) => {
    layouts.current.set(id, layout);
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
