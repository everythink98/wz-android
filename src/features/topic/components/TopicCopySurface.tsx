import { useLayoutEffect, useMemo, useRef, type ReactNode } from 'react';
import { Pressable, type StyleProp, ToastAndroid, type ViewStyle } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { GestureDetector, useLongPressGesture } from 'react-native-gesture-handler';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';

export function copyReplyToClipboard(text: string) {
  if (!text) return;
  void Clipboard.setStringAsync(text)
    .then(() => ToastAndroid.show('评论已复制', ToastAndroid.SHORT))
    .catch(() => ToastAndroid.show('复制失败', ToastAndroid.SHORT));
}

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
