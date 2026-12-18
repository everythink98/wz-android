import { useLayoutEffect, useState } from 'react';
import { Keyboard, Platform, type LayoutChangeEvent } from 'react-native';

export function observeKeyboardTop(setKeyboardTop: (top: number | undefined) => void) {
  const show = Keyboard.addListener('keyboardDidShow', (event) => setKeyboardTop(event.endCoordinates.screenY));
  const hide = Keyboard.addListener('keyboardDidHide', () => setKeyboardTop(undefined));
  return () => {
    show.remove();
    hide.remove();
  };
}

export function useAndroidModalKeyboard(enabled: boolean) {
  const android = Platform.OS === 'android';
  const active = android && enabled;
  const [keyboardTop, setKeyboardTop] = useState<number>();
  const [windowBottom, setWindowBottom] = useState(0);

  useLayoutEffect(() => {
    if (!active) {
      setKeyboardTop(undefined);
      return;
    }
    // The IME may already be open when the modal appears.
    setKeyboardTop(Keyboard.metrics()?.screenY);
    return observeKeyboardTop(setKeyboardTop);
  }, [active]);

  // Keep measuring the full flex container even while avoidance is disabled.
  // Re-enabling it may not trigger another layout.
  const onLayout = ({ nativeEvent: { layout } }: LayoutChangeEvent) => setWindowBottom(layout.y + layout.height);
  return {
    onLayout: android ? onLayout : undefined,
    paddingBottom: active && keyboardTop !== undefined ? Math.max(0, windowBottom - keyboardTop) : 0
  };
}
