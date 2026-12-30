import { onTestFinished } from 'vitest';

export const TEST_THEME = {
  dark: false,
  ink: '#111111',
  muted: '#666666',
  surface: '#ffffff',
  surface2: '#f5f5f5',
  line: '#dddddd',
  primary: '#1267d6',
  primarySoft: '#e8f2ff',
  danger: '#b3261e',
  fontScale: 1,
  uiFontScale: 1
};

export function stubEditorGeometry() {
  const rect = () => ({ bottom: 0, height: 0, left: 0, right: 0, top: 0, width: 0, x: 0, y: 0, toJSON: () => ({}) });
  for (const [target, key, value] of [
    [Range.prototype, 'getClientRects', () => []],
    [Range.prototype, 'getBoundingClientRect', rect],
    [Text.prototype, 'getBoundingClientRect', rect]
  ] as const) {
    const descriptor = Object.getOwnPropertyDescriptor(target, key);
    onTestFinished(() => {
      if (descriptor) Object.defineProperty(target, key, descriptor);
      else Reflect.deleteProperty(target, key);
    });
    Object.defineProperty(target, key, { configurable: true, value });
  }
}
