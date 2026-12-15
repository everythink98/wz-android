import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { captureDeviceScreenshot } from './device-screenshot.mjs';

export const adbForSerial =
  (serial) =>
  (...args) =>
    execFileSync('adb', ['-s', serial, ...args]);

export const sendMotionEvent = (serial, action, x, y) =>
  execFileSync('adb', ['-s', serial, 'shell', 'input', 'motionevent', action, String(x), String(y)]);

export const sendMotionEvents = (serial, events) =>
  execFileSync('adb', [
    '-s',
    serial,
    'shell',
    events.map(([a, x, y]) => `input motionevent ${a} ${x} ${y}`).join('; ')
  ]);

export function selectFeedSourceAtTop(device, source) {
  device('press', 'id="feed-source-all"');
  device('press', `id="feed-source-${source}"`);
  device('wait', 'id="feed-topic-first"', '60000');
}

export const selectedFeedSourceNode = (nodes) =>
  nodes.find((n) => n.identifier?.startsWith('feed-source-') && n.label?.includes('已选择'));

export const feedSecondaryRectForSource = (nodes, sourceId) =>
  nodes.find((n) => n.identifier === sourceId.replace('feed-source-', 'feed-secondary-'))?.rect;

export function captureRefreshIndicatorBlue(serial, evidence, name, listRect) {
  const { width, height, data } = captureDeviceScreenshot(serial, evidence, name);
  let blue = 0;
  for (let y = listRect.y; y < Math.min(height, listRect.y + listRect.height * 0.3); y++) {
    for (let x = Math.round(width * 0.44); x < width * 0.56; x++) {
      const i = (y * width + x) * 4;
      if (data[i + 2] > 160 && data[i + 2] - data[i] > 35 && data[i + 2] - data[i + 1] > 15) blue++;
    }
  }
  return { width, height, blue };
}

export function assertSettledFeedSourcePage(nodes, expectedSourceId, expectedWidth, label) {
  assert.equal(selectedFeedSourceNode(nodes)?.identifier, expectedSourceId, `${label}: selected source`);
  const rect = feedSecondaryRectForSource(nodes, expectedSourceId);
  assert(rect?.x === 0 && rect.width === expectedWidth, `${label}: full page and secondary rail`);
  return rect;
}
