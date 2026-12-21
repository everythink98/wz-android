import type { TestInstance } from 'test-renderer';

// Capture the queued handler now. A later fireEvent.press would use the current render.
export function capturePress(button: TestInstance): () => void {
  const onPress = button.props.onStartShouldSetResponder?.testOnly_pressabilityConfig?.()?.onPress;
  if (typeof onPress !== 'function') throw new Error('Expected a React Native press handler to capture');
  return onPress;
}

export function layoutEvent(width: number, height: number, y = 0) {
  return { nativeEvent: { layout: { x: 0, y, width, height } } };
}

export function webViewMessage(body: unknown, url?: string) {
  const data = JSON.stringify(body);
  return { nativeEvent: url === undefined ? { data } : { url, data } };
}
