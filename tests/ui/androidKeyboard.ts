import { DeviceEventEmitter } from 'react-native';
import { act } from './render';

export function showAndroidKeyboard(screenY: number) {
  return act(() =>
    DeviceEventEmitter.emit('keyboardDidShow', {
      duration: 0,
      easing: 'keyboard',
      endCoordinates: { screenY, screenX: 0, width: 400, height: 800 - screenY }
    })
  );
}

export function hideAndroidKeyboard() {
  return act(() => DeviceEventEmitter.emit('keyboardDidHide', {}));
}
