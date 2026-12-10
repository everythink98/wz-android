import { useLayoutEffect, useState } from 'react';
import { Keyboard, Platform } from 'react-native';

export function useAndroidModalKeyboard(enabled: boolean) {
  const [androidKeyboardResetKey, setAndroidKeyboardResetKey] = useState(0);
  const [androidKeyboardVisible, setAndroidKeyboardVisible] = useState(false);
  const [initialKeyboardTop, setInitialKeyboardTop] = useState<number>();
  const [windowBottom, setWindowBottom] = useState(0);

  useLayoutEffect(() => {
    if (Platform.OS !== 'android' || !enabled) {
      setAndroidKeyboardVisible(false);
      setInitialKeyboardTop(undefined);
      setWindowBottom(0);
      return;
    }
    // KeyboardAvoidingView only receives future events. A modal can open above an already visible IME.
    setAndroidKeyboardVisible(Keyboard.isVisible());
    setInitialKeyboardTop(Keyboard.metrics()?.screenY);
    const show = Keyboard.addListener('keyboardDidShow', () => {
      setInitialKeyboardTop(undefined);
      setAndroidKeyboardVisible(true);
    });
    const hide = Keyboard.addListener('keyboardDidHide', () => {
      setAndroidKeyboardVisible(false);
      setInitialKeyboardTop(undefined);
      setAndroidKeyboardResetKey((key) => key + 1);
    });
    return () => {
      show.remove();
      hide.remove();
    };
  }, [enabled]);

  return { androidKeyboardResetKey, androidKeyboardVisible, initialKeyboardTop, windowBottom, setWindowBottom };
}
