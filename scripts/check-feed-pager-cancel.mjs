import assert from 'node:assert/strict';
import { setTimeout } from 'node:timers/promises';
import { withAndroidGestures } from './agent-device-runtime.mjs';
import { feedSecondaryRectForSource, selectedFeedSourceNode, sendMotionEvents } from './feed-gesture-helpers.mjs';

// Run against an already open Feed on the explicitly selected device; no installation or data reset.
const serial = process.env.ANDROID_SERIAL;
assert(serial, 'Set ANDROID_SERIAL to the device running the candidate APK.');
await withAndroidGestures(serial, async ({ run: device, snapshot }) => {
  const bounds = () => snapshot().find((node) => node.identifier === 'feed-secondary-v2ex')?.rect;

  device('wait', 'id="main-tab-feed"', '60000');
  device('press', 'id="feed-source-v2ex"');
  device('wait', 'id="feed-outcome-data-v2ex-all"', '60000');
  const original = bounds();
  assert(original?.width > 0 && original.x === 0, 'V2EX must start aligned to the viewport.');
  const list = snapshot().find((node) => node.identifier === 'feed-outcome-data-v2ex-all').rect;
  const x = Math.round(original.width * 0.4);
  const y = Math.round(list.y + list.height * 0.7);
  for (const [terminal, direction] of [
    ['CANCEL', 1],
    ['CANCEL', -1],
    ['UP', 1],
    ['UP', -1]
  ]) {
    device('press', 'id="feed-source-v2ex"');
    device('wait', 'id="feed-outcome-data-v2ex-all"', '60000');
    device('gesture', 'pan', String(x), String(y), '0', String(-Math.round(list.height * 0.55)), '350');
    await setTimeout(1000);
    const start = Math.round(original.width * (direction > 0 ? 0.15 : 0.85));
    const middle = start + direction * Math.round(original.width * 0.04);
    const end = start + direction * Math.round(original.width * 0.1);
    try {
      sendMotionEvents(serial, [
        ['DOWN', start, y],
        ['MOVE', middle, y],
        ['MOVE', end, y]
      ]);
      assert.notDeepEqual(bounds(), original, 'The page must actually move before cancellation.');
    } finally {
      sendMotionEvents(serial, [[terminal, end, y]]);
    }
    await setTimeout(1000);
    if (terminal === 'CANCEL') {
      assert.deepEqual(bounds(), original, `Cancelled drag (${direction}) must restore the full page bounds.`);
      assert(
        snapshot().some((node) => node.identifier === 'feed-source-v2ex' && node.label === 'V2EX，已选择'),
        'A short cancelled drag must keep the original source.'
      );
    } else {
      // A normal release may commit the adjacent source according to native velocity.
      const nodes = snapshot();
      const selected = selectedFeedSourceNode(nodes);
      const rect = selected ? feedSecondaryRectForSource(nodes, selected.identifier) : undefined;
      assert(rect?.x === 0 && rect.width === original.width, 'Normal release must settle on one full page.');
    }
  }
  console.log('PASS: mid-list horizontal cancellation and release restore page bounds in both directions.');
});
