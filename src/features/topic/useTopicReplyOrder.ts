import { verticalPopupPosition } from '@/ui/controls/popupPlacement';
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import type { ViewInstance, ViewStyle } from 'react-native';
import type { ReplyOrder } from '@/domain/forum/models';

type MenuState = { phase: 'closed' | 'measuring' | 'open'; placement: ViewStyle };
const DEFAULT_PLACEMENT: ViewStyle = { position: 'absolute', right: 12, top: 12, minWidth: 104 };

export function useTopicReplyOrder({
  active,
  windowHeight,
  windowWidth,
  trigger,
  order,
  changeOrder
}: {
  active: boolean;
  windowHeight: number;
  windowWidth: number;
  trigger: RefObject<ViewInstance | null>;
  order: ReplyOrder;
  changeOrder: (order: ReplyOrder) => void;
}) {
  const current = useRef<MenuState>({ phase: 'closed', placement: DEFAULT_PLACEMENT });
  const [menu, publish] = useState(current.current);
  const close = useCallback(() => {
    const next: MenuState = { phase: 'closed', placement: current.current.placement };
    current.current = next;
    publish(next);
  }, []);
  useEffect(() => {
    close();
    return () => {
      current.current = { phase: 'closed', placement: current.current.placement };
    };
  }, [active, close, windowHeight, windowWidth]);
  const open = useCallback(() => {
    if (!active) return;
    const request: MenuState = { phase: 'measuring', placement: current.current.placement };
    current.current = request;
    publish(request);
    trigger.current?.measureInWindow((x, y, width, height) => {
      if (current.current !== request) return;
      const margin = 8;
      const verticalPosition = verticalPopupPosition(y, height, windowHeight);
      const next: MenuState = {
        phase: 'open',
        placement: {
          position: 'absolute',
          right: Math.max(margin, windowWidth - x - width),
          ...verticalPosition,
          minWidth: 104
        }
      };
      current.current = next;
      publish(next);
    });
  }, [active, trigger, windowHeight, windowWidth]);
  const select = useCallback(
    (next: ReplyOrder) => {
      close();
      if (next === order) return;
      changeOrder(next);
    },
    [changeOrder, close, order]
  );
  return { open, close, select, visible: menu.phase === 'open', placement: menu.placement };
}
