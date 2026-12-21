import { useCallback, useEffect, useRef, useState } from 'react';
import type { NativeScrollEvent, NativeSyntheticEvent } from 'react-native';
import { useAnimatedStyle, useDerivedValue, withTiming } from 'react-native-reanimated';

/** Keep the primary action available while reading up, without reacting to edge bounce. */
export function useScrollActionVisibility({
  active = true,
  paused = false,
  resetKey
}: {
  active?: boolean;
  paused?: boolean;
  resetKey: string;
}) {
  const [visible, setVisible] = useState(true);
  const scrollRef = useRef<{
    offset: number;
    anchor: number;
    contentHeight: number;
    viewportHeight: number;
  } | null>(null);
  const reset = useCallback(() => {
    if (!scrollRef.current) return;
    scrollRef.current = null;
    setVisible(true);
  }, []);
  useEffect(reset, [active, reset, resetKey]);
  const onScroll = useCallback(
    ({ nativeEvent }: NativeSyntheticEvent<NativeScrollEvent>, positioning = false) => {
      if (!active || paused) return;
      const { contentOffset, contentSize, layoutMeasurement } = nativeEvent;
      const maxOffset = Math.max(0, contentSize.height - layoutMeasurement.height);
      const offset = Math.max(0, Math.min(contentOffset.y, maxOffset));
      if (!Number.isFinite(offset)) return;
      const previous = scrollRef.current;
      const contentHeight = contentSize.height;
      const viewportHeight = layoutMeasurement.height;
      if (
        positioning ||
        !previous ||
        previous.contentHeight !== contentHeight ||
        previous.viewportHeight !== viewportHeight
      ) {
        // List measurement and viewport corrections are not a change in reading direction.
        scrollRef.current = { offset, anchor: offset, contentHeight, viewportHeight };
        if (positioning || contentOffset.y <= 12) setVisible(true);
        return;
      }
      if (offset === previous.offset) return;
      const direction = Math.sign(offset - previous.offset);
      const anchor = direction === Math.sign(previous.offset - previous.anchor) ? previous.anchor : previous.offset;
      scrollRef.current = { ...previous, offset, anchor };
      if (offset > 12 && Math.abs(offset - anchor) < 12) return;
      const nextVisible = offset <= 12 || direction < 0;
      setVisible(nextVisible);
    },
    [active, paused]
  );
  const hidden = !active || paused || !visible;
  const opacity = useDerivedValue(() => withTiming(visible ? 1 : 0, { duration: 160 }));
  const animatedStyle = useAnimatedStyle(() => ({
    opacity: !active || paused ? 0 : opacity.value
  }));
  return { hidden, onScroll, animatedStyle, reset };
}
