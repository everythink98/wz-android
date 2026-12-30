import assert from 'node:assert/strict';
import { setTimeout } from 'node:timers/promises';
import { withAndroidGestures, prepareDeviceEvidence } from './agent-device-runtime.mjs';
import { assertPendingRefresh, captureRefreshIndicatorBlue, sendMotionEvents } from './feed-gesture-helpers.mjs';

// Light theme, aggregate notification list at the top. Does not open messages or mark them read.
const serial = process.env.ANDROID_SERIAL;
const evidence = process.argv[2];
assert(serial && evidence, 'Set ANDROID_SERIAL and pass an ignored evidence directory.');
prepareDeviceEvidence(evidence);
await withAndroidGestures(serial, async ({ run: device, snapshot }) => {
  device('wait', 'id="notification-source-all"', '10000');
  device('press', 'id="notification-source-all"');
  device(
    'wait',
    'id="notification-outcome-data-all" || id="notification-outcome-empty-all" || id="notification-outcome-partial-all"',
    '60000'
  );
  await setTimeout(1000);
  const nodes = snapshot();
  const list = nodes.find((node) =>
    /^notification-outcome-(data|empty|partial)-all$/.test(node.identifier || '')
  )?.rect;
  assert(list?.x === 0 && list.height > 0, 'Start on a full, settled notification list.');

  const capture = (name) => captureRefreshIndicatorBlue(serial, evidence, name, list);

  const baseline = capture('before');
  const x = Math.round(baseline.width * 0.51);
  const y = Math.round(baseline.height * 0.4);
  const end = Math.round(baseline.height * 0.78);
  assert(y > list.y && end < list.y + list.height, 'The existing pull trajectory must stay inside the list.');
  try {
    sendMotionEvents(serial, [
      ['DOWN', x, y],
      ['MOVE', x, y + 200],
      ['MOVE', x, end]
    ]);
    await setTimeout(500);
    const pulling = capture('pulling');
    assert(pulling.blue > baseline.blue + 80, 'Must visibly pull out the refresh indicator before cancelling.');
  } finally {
    sendMotionEvents(serial, [['CANCEL', x, end]]);
  }
  await setTimeout(1000);
  const cancelled = capture('cancelled');
  console.log(JSON.stringify({ baselineBlue: baseline.blue, cancelledBlue: cancelled.blue }));
  assert(cancelled.blue <= baseline.blue + 20, 'Cancelled notification refresh must retract without another touch.');
  device('gesture', 'pan', String(x), String(y), '0', String(end - y), '800');
  await setTimeout(1000);
  assertPendingRefresh(capture('refreshing').blue, baseline.blue);
  let refreshed;
  for (let attempt = 0; attempt < 20; attempt++) {
    await setTimeout(3000);
    refreshed = capture('refreshed');
    if (refreshed.blue <= baseline.blue + 20) break;
  }
  assert(refreshed.blue <= baseline.blue + 20, 'The next normal refresh must settle and retract.');
  console.log('PASS: notification CANCEL retracts the indicator and the next refresh settles.');
});
