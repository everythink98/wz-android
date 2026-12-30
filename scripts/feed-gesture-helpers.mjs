import assert from 'node:assert/strict';
import { unsignedReleaseChildEnv } from './release-environment.mjs';
import { execFileSync } from 'node:child_process';
import { captureDeviceScreenshot } from './device-screenshot.mjs';

export const adbForSerial =
  (serial) =>
  (...args) =>
    execFileSync('adb', ['-s', serial, ...args], { env: unsignedReleaseChildEnv(process.env, {}) });

export const sendMotionEvent = (serial, action, x, y) =>
  adbForSerial(serial)('shell', 'input', 'motionevent', action, String(x), String(y));

export const sendMotionEvents = (serial, events) =>
  adbForSerial(serial)('shell', events.map(([a, x, y]) => `input motionevent ${a} ${x} ${y}`).join('; '));

export function selectFeedSourceAtTop(device, source) {
  device('press', 'id="feed-source-all"');
  device('press', `id="feed-source-${source}"`);
  device('wait', 'id="feed-topic-first"', '60000');
}

export const orderedFeedSourceTabs = (nodes) =>
  nodes.filter((node) => node.identifier?.startsWith('feed-source-')).sort((a, b) => a.rect.x - b.rect.x);

// Clipped cards have unreliable bounds. Labels include the current relative time and are not row identities.
export const visibleFeedRows = (nodes, width, py) =>
  nodes.filter(
    (node) =>
      node.identifier?.startsWith('feed-row-') &&
      node.rect.width > width * 0.8 &&
      node.rect.y > py(0) &&
      node.rect.y + node.rect.height < py(1)
  );

export function feedScrollDistance(before, after) {
  const offsets = [];
  for (const row of before) {
    const match = after.find((next) => next.identifier === row.identifier);
    if (match && Math.abs(row.rect.height - match.rect.height) <= 2) offsets.push(row.rect.y - match.rect.y);
  }
  if (offsets.length < 2) return undefined;
  assert(Math.max(...offsets) - Math.min(...offsets) <= 2, 'BLOCKED_BY_ENV: feed rows disagree on displacement.');
  return Math.min(...offsets);
}

export function sameFeedPosition(before, after) {
  return (
    before.length >= 2 &&
    before.length === after.length &&
    before.every((row) =>
      after.some(
        (next) =>
          next.identifier === row.identifier &&
          Math.abs(row.rect.y - next.rect.y) <= 2 &&
          Math.abs(row.rect.height - next.rect.height) <= 2
      )
    )
  );
}

export function changedFeedFraction(a, b) {
  assert(a.width === b.width && a.height === b.height, 'BLOCKED_BY_ENV: screen geometry changed.');
  let changed = 0;
  let sampled = 0;
  // Exclude source tabs, scroll indicator, floating actions and bottom navigation.
  for (let y = Math.round(a.height * 0.22); y < a.height * 0.86; y += 2) {
    for (let x = Math.round(a.width * 0.08); x < a.width * 0.87; x += 2) {
      const i = (y * a.width + x) * 4;
      sampled++;
      if (
        Math.abs(a.data[i] - b.data[i]) +
          Math.abs(a.data[i + 1] - b.data[i + 1]) +
          Math.abs(a.data[i + 2] - b.data[i + 2]) >
        90
      )
        changed++;
    }
  }
  return changed / sampled;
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

export function assertPendingRefresh(blue, baseline) {
  assert(
    blue > baseline + 80,
    'BLOCKED_BY_ENV: refresh must be visibly pending after release; use a controlled slow connection.'
  );
}

export function assertSettledFeedSourcePage(nodes, expectedSourceId, expectedWidth, label) {
  assert.equal(selectedFeedSourceNode(nodes)?.identifier, expectedSourceId, `${label}: selected source`);
  const rect = feedSecondaryRectForSource(nodes, expectedSourceId);
  assert(rect?.x === 0 && rect.width === expectedWidth, `${label}: full page and secondary rail`);
  return rect;
}
