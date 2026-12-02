import { type Dispatch, type SetStateAction, useLayoutEffect, useMemo } from 'react';
import { KeyboardState, useAnimatedKeyboard, useKeyboardContext } from 'react-native-keyboard-controller';
import { runOnUI } from 'react-native-reanimated';

export type KeyboardSource = ReturnType<typeof useAnimatedKeyboard>;
export type PublishKeyboardSource = Dispatch<SetStateAction<KeyboardSource | null>>;

export function useComposerKeyboardSource(publish: PublishKeyboardSource) {
  const { height, state } = useAnimatedKeyboard();
  const { reanimated: windowKeyboard } = useKeyboardContext();
  const keyboard = useMemo(() => ({ height, state }), [height, state]);
  useLayoutEffect(() => {
    // A newly mounted observer may have missed the transition that opened the keyboard.
    runOnUI(() => {
      'worklet';
      if (state.value === KeyboardState.UNKNOWN && height.value === 0 && windowKeyboard.height.value < 0) {
        height.value = -windowKeyboard.height.value;
        if (windowKeyboard.progress.value === 1) state.value = KeyboardState.OPEN;
      }
    })();
    publish(keyboard);
    return () => publish((current) => (current === keyboard ? null : current));
  }, [height, keyboard, publish, state, windowKeyboard]);
  return keyboard;
}
