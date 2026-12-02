import { useRef } from 'react';

const keyboardController = {
  ...require('react-native-keyboard-controller/jest'),
  KeyboardState: { UNKNOWN: 0, OPENING: 1, OPEN: 2, CLOSING: 3, CLOSED: 4 },
  useAnimatedKeyboard: () => {
    const height = useRef({ value: 0 }).current;
    const state = useRef({ value: 4 }).current;
    return { height, state };
  }
};

export default keyboardController;
