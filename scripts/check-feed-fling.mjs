import assert from 'node:assert/strict';
import { setTimeout } from 'node:timers/promises';
import { captureDeviceScreenshot } from './device-screenshot.mjs';
import { prepareDeviceEvidence, withAndroidGestures } from './agent-device-runtime.mjs';
import { adbForSerial, changedFeedFraction, selectFeedSourceAtTop } from './feed-gesture-helpers.mjs';

// Feed open, static list rows, no loading overlay. Screenshots stay in ignored evidence storage.
const serial = process.env.ANDROID_SERIAL;
const evidence = process.argv[2];
assert(serial && evidence, 'Set ANDROID_SERIAL and pass an ignored evidence directory.');
prepareDeviceEvidence(evidence);
await withAndroidGestures(serial, async ({ run: device }) => {
  const adb = adbForSerial(serial);
  selectFeedSourceAtTop(device, 'v2ex');
  await setTimeout(1000);

  function capture(name) {
    return captureDeviceScreenshot(serial, evidence, name);
  }

  const before = capture('before');
  const x = String(Math.round(before.width * 0.71));
  adb(
    'shell',
    'input',
    'swipe',
    x,
    String(Math.round(before.height * 0.755)),
    x,
    String(Math.round(before.height * 0.324)),
    '120'
  );
  const released = capture('released');
  await setTimeout(800);
  const coasted = capture('coasted');
  const draggedFraction = changedFeedFraction(before, released);
  const coastedFraction = changedFeedFraction(released, coasted);
  console.log(JSON.stringify({ draggedFraction, coastedFraction }));
  assert(draggedFraction > 0.02, 'Precondition: list must visibly move during the fast swipe.');
  assert(coastedFraction > 0.02, 'Fast swipe must continue scrolling after release without another touch.');
  console.log('PASS: Feed retains momentum after a fast swipe.');
});
