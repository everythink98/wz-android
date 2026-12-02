import { useLayoutEffect, useMemo, useRef, type ReactNode } from 'react';
import { Pressable, type StyleProp, type ViewStyle } from 'react-native';
import { GestureDetector, useLongPressGesture } from 'react-native-gesture-handler';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';

export function TopicCopySurface({
  children,
  ownerKey,
  onCopy,
  style
}: {
  children: ReactNode;
  ownerKey: string;
  onCopy: () => void;
  style?: StyleProp<ViewStyle>;
}) {
  const currentCopy = useCommittedRef(onCopy);
  const pressed = useRef(false);
  // A recycled row must release its pending press before it can display another reply.
  useLayoutEffect(
    () => () => {
      pressed.current = false;
    },
    [ownerKey]
  );
  const config = useMemo(
    () => ({
      minDuration: 450,
      maxDistance: 4,
      cancelsJSResponder: false,
      disableReanimated: true,
      runOnJS: true,
      onActivate: () => {
        if (!pressed.current) return;
        pressed.current = false;
        currentCopy.current();
      }
    }),
    [currentCopy]
  );
  const longPress = useLongPressGesture(config);
  return (
    <GestureDetector gesture={longPress}>
      <Pressable
        testID="topic-copy-surface"
        style={style}
        onPressIn={() => {
          pressed.current = true;
        }}
        onPressOut={() => {
          pressed.current = false;
        }}
      >
        {children}
      </Pressable>
    </GestureDetector>
  );
}
