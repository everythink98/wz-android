import { useEffect } from 'react';
import { AppState, Keyboard, Platform } from 'react-native';
import { KeyboardState } from 'react-native-keyboard-controller';
import { useAnimatedReaction, useEvent, useSharedValue, type SharedValue } from 'react-native-reanimated';
import type { ComposerImeInsetsEvent } from '@/ui/composer/ComposerKeyboardHost';
import type { KeyboardSource } from './useComposerKeyboardSource';

export function visibleComposerKeyboardHeight(
  keyboard: KeyboardSource | null,
  foreground: SharedValue<boolean>,
  retainedWhileBackground: SharedValue<boolean>,
  ignoreOldKeyboard: SharedValue<boolean>,
  resumedKeyboardHeight: SharedValue<number>
) {
  'worklet';
  const animatedHeight = keyboard?.height.value ?? 0;
  if (!foreground.value) return retainedWhileBackground.value ? animatedHeight : 0;
  return ignoreOldKeyboard.value && keyboard?.state.value !== KeyboardState.OPENING
    ? resumedKeyboardHeight.value
    : animatedHeight;
}

export function useComposerKeyboardAdmission(keyboard: KeyboardSource | null) {
  const foreground = useSharedValue(true);
  const retainedWhileBackground = useSharedValue(false);
  const ignoreOldKeyboard = useSharedValue(false);
  const resumedKeyboardHeight = useSharedValue(0);
  const focusedWindowEpoch = useSharedValue<number | null>(null);
  const latestWindowEpoch = useSharedValue(-1);
  const hasWindowInsets = Platform.OS === 'android' && Number(Platform.Version) >= 30;

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => {
      if (state !== 'active') {
        retainedWhileBackground.set(Keyboard.isVisible());
        ignoreOldKeyboard.set(true);
        resumedKeyboardHeight.set(0);
      }
      if (!hasWindowInsets) ignoreOldKeyboard.set(!Keyboard.isVisible());
      foreground.set(state === 'active');
    });
    // Android 10 and iOS do not emit the Android WindowInsets animation events.
    const show = hasWindowInsets ? null : Keyboard.addListener('keyboardDidShow', () => ignoreOldKeyboard.set(false));
    return () => {
      subscription.remove();
      show?.remove();
    };
  }, [foreground, hasWindowInsets, ignoreOldKeyboard, resumedKeyboardHeight, retainedWhileBackground]);

  useAnimatedReaction(
    () =>
      keyboard && {
        epoch: focusedWindowEpoch.value,
        foreground: foreground.value,
        state: keyboard.state.value,
        height: keyboard.height.value
      },
    (frame, previous) => {
      if (!ignoreOldKeyboard.value || !frame?.foreground || !previous?.foreground || frame.epoch === null) return;
      const moving = frame.state === KeyboardState.OPENING || frame.state === KeyboardState.CLOSING;
      if (!moving || (frame.state === previous.state && frame.height === previous.height)) return;
      // A first opening frame can arrive together with the returning window focus.
      const startsOpening =
        frame.state === KeyboardState.OPENING &&
        (previous.state === KeyboardState.CLOSED || previous.state === KeyboardState.UNKNOWN) &&
        previous.height === 0;
      if (frame.epoch === previous.epoch || startsOpening) ignoreOldKeyboard.set(false);
    }
  );

  const onImeInsets = useEvent<ComposerImeInsetsEvent>(
    ({ focusEpoch, focused, keyboardBottom }) => {
      'worklet';
      // Only the Android window advances this epoch. A split-screen Activity may resume in the same window.
      if (focusEpoch < latestWindowEpoch.value) return;
      latestWindowEpoch.set(focusEpoch);
      if (!focused) ignoreOldKeyboard.set(true);
      resumedKeyboardHeight.set(focused ? keyboardBottom : 0);
      focusedWindowEpoch.set(focused ? focusEpoch : null);
    },
    ['onImeInsets']
  );
  return {
    foreground,
    retainedWhileBackground,
    ignoreOldKeyboard,
    resumedKeyboardHeight,
    onImeInsets
  };
}
