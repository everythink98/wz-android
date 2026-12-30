import { feedGestures } from './feed-gesture-plan.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { runProofCleanup } from './proof-cleanup.mjs';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { withAndroidGestures, prepareDeviceEvidence } from './agent-device-runtime.mjs';
import { captureDeviceScreenshot } from './device-screenshot.mjs';
import {
  adbForSerial,
  assertSettledFeedSourcePage,
  changedFeedFraction,
  feedScrollDistance,
  orderedFeedSourceTabs,
  sameFeedPosition,
  visibleFeedRows,
  feedSecondaryRectForSource,
  selectFeedSourceAtTop,
  selectedFeedSourceNode
} from './feed-gesture-helpers.mjs';
import { compileTouchTrace, touchTraceTimes } from './touch-trace.mjs';

const cases = feedGestures(process.argv[4]);
const serial = process.env.ANDROID_SERIAL;
const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT;
const evidence = process.argv[2];
const source = process.argv[3] || 'v2ex';
assert(serial && sdk && evidence, 'Set ANDROID_SERIAL, ANDROID_HOME and pass an ignored evidence directory.');
assert(['v2ex', 'yaohuo', 'nodeseek', 'linuxdo'].includes(source), 'Select a supported, readable source.');
prepareDeviceEvidence(evidence);
const adb = adbForSerial(serial);
await withAndroidGestures(serial, async ({ run: device, snapshot }) => {
  const selected = selectedFeedSourceNode;
  const bounds = (nodes) => {
    const tab = selected(nodes);
    assert(tab, 'Feed must stay visible; a verification page is not a gesture verdict.');
    return feedSecondaryRectForSource(nodes, tab.identifier);
  };
  compileTouchTrace(sdk, evidence);
  const remote = `/data/local/tmp/wz-feed-gestures-${randomUUID()}.jar`;
  let failure;
  let touched = false;
  const results = [];
  const selectSourceAtTop = () => selectFeedSourceAtTop(device, source);

  try {
    adb('push', path.join(evidence, 'touch.jar'), remote);
    selectSourceAtTop();
    const original = bounds(snapshot());
    assert(original?.x === 0 && original.width > 0, 'Start on one full page.');
    const width = original.width;
    const list = snapshot().find((node) => node.identifier?.startsWith(`feed-outcome-data-${source}-`))?.rect;
    assert(list?.height > 0, 'The source must have a real, loaded list.');
    const px = (fraction) => Math.round(width * fraction);
    const py = (fraction) => Math.round(list.y + list.height * fraction);
    const points = [];
    function drag(start, locations, duration, terminal = 1, events = points) {
      events.push([start, 0, ...locations[0]]);
      // Synchronous Android injection takes about 10ms per event on this emulator.
      // Space samples by at least one 60Hz frame so an 80ms flick stays an 80ms flick.
      const steps = Math.min(16, Math.max(2, Math.floor(duration / (locations.length - 1) / 16)));
      for (let segment = 1; segment < locations.length; segment++) {
        for (let step = 1; step <= steps; step++) {
          events.push([
            Math.round(start + (duration * (segment - 1 + step / steps)) / (locations.length - 1)),
            2,
            ...locations[segment].map((value, axis) =>
              Math.round(locations[segment - 1][axis] + ((value - locations[segment - 1][axis]) * step) / steps)
            )
          ]);
        }
      }
      events.push([start + duration + 16, terminal, ...locations.at(-1)]);
    }
    const rows = (nodes) => visibleFeedRows(nodes, width, py);
    const sourceId = `feed-source-${source}`;
    async function advance(name) {
      touched = true;
      // Release from rest. An ordinary pan can leave different amounts of momentum on the two runs.
      const setup = [];
      const end = [px(0.7), py(0.45)];
      drag(0, [[px(0.7), py(0.8)], end, end], 800, 1, setup);
      inject(name, setup);
      await setTimeout(300);
      const before = snapshot();
      assertSettledFeedSourcePage(before, sourceId, width, name);
      return before;
    }
    async function prepareCase(name, expected) {
      selectSourceAtTop();
      await setTimeout(500);
      const before = await advance(name + '-setup');
      assert.deepEqual(bounds(before), original, 'Start every case on a full page.');
      if (expected)
        assert(
          sameFeedPosition(expected, rows(before)),
          'BLOCKED_BY_ENV: the same list rows and starting positions are required for comparison.'
        );
      return before;
    }
    function inject(name, events = points) {
      assert(events.flat().every(Number.isFinite), 'Only numeric touch coordinates are allowed.');
      const started = performance.now();
      const delivered = adb(
        'shell',
        `CLASSPATH=${remote} app_process / TouchTrace '${events.map((point) => point.join(',')).join(';')}'`
      );
      const returned = performance.now();
      writeFileSync(path.join(evidence, `${name}-timing.txt`), delivered);
      const actual = touchTraceTimes(
        delivered,
        events,
        'BLOCKED_BY_ENV: input delivery drift exceeded 50ms; this is not the requested gesture speed.',
        'Every injected event must have timing evidence.'
      );
      return { earliest: Math.min(started + actual.at(-1), returned), latest: returned };
    }
    async function naturalStop(name, before) {
      // A hierarchy dump may wait until idle. Capture the screen first, bounding each sample relative to UP.
      const release = inject(name + '-no-tap');
      const samples = [];
      function capture(stage) {
        const start = performance.now();
        const image = captureDeviceScreenshot(serial, evidence, name + '-' + stage);
        samples.push({ stage, earliestMs: start - release.latest, latestMs: performance.now() - release.earliest });
        return image;
      }
      const released = capture('released');
      await setTimeout(500);
      const coastedFraction = changedFeedFraction(released, capture('coasted'));
      writeFileSync(path.join(evidence, name + '-coast.json'), JSON.stringify({ samples, coastedFraction }));
      assert(
        coastedFraction > 0.02,
        'BLOCKED_BY_ENV: no measurable motion after release, first frame may already be at rest.'
      );
      await setTimeout(1000);
      const end = snapshot();
      assertSettledFeedSourcePage(end, sourceId, width, 'No-tap control');
      const natural = rows(end);
      await setTimeout(500);
      assert(
        sameFeedPosition(natural, rows(snapshot())),
        'BLOCKED_BY_ENV: the no-tap control must reach a measurable natural stop.'
      );
      await prepareCase(name + '-tap', rows(before));
      return natural;
    }

    // The first stop is the current viewport. If a fling skipped entire screens, bridge the gap only
    // via overlapping windows of the same topics. A missing card is never proof of movement.
    async function measureStops(name, initial, ...stops) {
      let current = stops[0];
      let offset = feedScrollDistance(initial, current);
      if (offset === undefined) {
        current = rows(await prepareCase(name + '-measure', initial));
        offset = 0;
      }
      const locate = (target) => {
        const delta = feedScrollDistance(current, target);
        return delta === undefined ? undefined : offset + delta;
      };
      const positions = stops.map((stop) => locate(stop) ?? feedScrollDistance(initial, stop));
      for (let i = 0; i < 10 && positions.includes(undefined); i++) {
        const next = rows(await advance(name + '-step-' + i));
        const distance = feedScrollDistance(current, next);
        assert(distance > 10, 'BLOCKED_BY_ENV: need common moving rows to measure the scroll.');
        offset += distance;
        current = next;
        for (const [index, stop] of stops.entries()) positions[index] ??= locate(stop);
      }
      assert(!positions.includes(undefined), 'BLOCKED_BY_ENV: no comparable rows at the measured stops.');
      return positions;
    }
    for (const { kind, duration, direction } of cases) {
      const name = `${kind}-${duration}-${direction}`;
      const before = await prepareCase(name);
      let control;
      points.length = 0;
      const x = px(direction > 0 ? 0.16 : 0.84),
        y = py(0.45);
      const dx = direction * px(0.12),
        dy = Math.round(list.height * 0.2);
      const origin = [x, y];
      const horizontalEnd = [x + dx, y];
      const shortPan = [origin, horizontalEnd];
      const shifted = (fraction, row = y) => [x + direction * px(fraction), row];
      const verticalPath = (column, from, to) => [
        [column, from],
        [column, to]
      ];
      if (kind === 'settling-vertical') {
        drag(0, shortPan, 180);
        drag(215, verticalPath(px(0.52), y, y - dy), duration);
      } else if (['horizontal', 'short-horizontal', 'short-slow-horizontal'].includes(kind)) {
        const distance = kind === 'short-horizontal' ? 0.2 : kind === 'short-slow-horizontal' ? 0.12 : 0.68;
        drag(0, [origin, shifted(distance)], duration);
      } else if (kind === 'vertical-diagonal') {
        drag(0, [[x, py(0.8)], shifted(0.5, py(0.2))], duration);
      } else if (kind === 'vertical-horizontal' || kind === 'horizontal-vertical') {
        const corner = kind === 'vertical-horizontal' ? [x, y - dy] : horizontalEnd;
        const end = [x + dx, y - dy];
        drag(0, [origin, corner, end], duration);
      } else if (
        [
          'fling-horizontal',
          'fling-short-horizontal',
          'fling-tap',
          'handoff-short-horizontal',
          'handoff-diagonal-short-horizontal'
        ].includes(kind)
      ) {
        const handedOff = kind.startsWith('handoff-');
        if (handedOff) drag(0, shortPan, 180);
        drag(handedOff ? 215 : 0, verticalPath(px(0.7), py(0.8), py(0.25)), 120);
        if (kind === 'fling-tap') control = await naturalStop(name, before);
        const distance = kind === 'fling-tap' ? 0 : kind === 'fling-horizontal' ? 0.68 : 0.2;
        const targetY = y + (kind === 'handoff-diagonal-short-horizontal' ? direction * px(0.08) : 0);
        drag(handedOff ? 370 : 155, [origin, shifted(distance, targetY)], duration);
      } else if (kind === 'reverse') {
        drag(0, [origin, shifted(0.4), origin], duration);
      } else {
        drag(0, shortPan, duration, 3);
      }
      inject(name);
      if (kind !== 'fling-tap') await setTimeout(1000);
      const after = snapshot(),
        tab = selected(after)?.identifier,
        rect = bounds(after);
      const result = { kind, duration, direction, tab, rect, status: 'pending' };
      results.push(result);
      writeFileSync(path.join(evidence, 'results.json'), JSON.stringify(results, null, 2));
      assert(rect?.x === 0 && rect.width === width, `${JSON.stringify(result)}: release must settle on one full page.`);
      if (['short-slow-horizontal', 'vertical-diagonal', 'vertical-horizontal', 'cancel', 'fling-tap'].includes(kind))
        assert.equal(tab, `feed-source-${source}`, `${kind} must keep the source.`);
      if (kind === 'fling-tap') {
        const tapped = rows(after);
        assert(tapped.length >= 2, 'BLOCKED_BY_ENV: need two complete feed rows at the tap.');
        for (const wait of [500, 1000]) {
          await setTimeout(wait);
          const stopped = snapshot();
          assertSettledFeedSourcePage(stopped, sourceId, width, name);
          const later = rows(stopped);
          assert(feedScrollDistance(tapped, later) !== undefined, 'BLOCKED_BY_ENV: no common rows after the tap.');
          assert(sameFeedPosition(tapped, later), 'A tap must stop the list momentum.');
        }
        const [tap, rest] = await measureStops(name, rows(before), tapped, control);
        result.stopPixels = { tap, rest };
        assert(tap > 10, 'A stopped fling must first move visible content.');
        assert(
          tapped.filter((row) => rest - tap >= row.rect.height).length >= 2,
          'A tap must stop scrolling before natural rest.'
        );
      }
      if (kind === 'settling-vertical' && tab === sourceId) {
        const [distance] = await measureStops(name, rows(before), rows(after));
        result.handoffPixels = distance;
        assert(distance > 10, 'The list must actually scroll after taking over from the pager.');
      }
      if (
        [
          'horizontal',
          'short-horizontal',
          'fling-horizontal',
          'fling-short-horizontal',
          'handoff-short-horizontal',
          'handoff-diagonal-short-horizontal'
        ].includes(kind)
      ) {
        const tabs = orderedFeedSourceTabs(before);
        const current = tabs.findIndex((node) => node.identifier === sourceId);
        assert(current >= 0 && tabs.length >= 2, 'BLOCKED_BY_ENV: visible source order is required.');
        const expected = tabs[current - direction] ?? tabs[current];
        assertSettledFeedSourcePage(after, expected.identifier, width, name);
      }
      if (tab !== `feed-source-${source}`)
        assert.equal(
          after.some((node) => node.label === '发帖'),
          tab !== 'feed-source-v2ex',
          'The create-topic action must match the new source capability.'
        );
      result.status = 'pass';
      writeFileSync(path.join(evidence, 'results.json'), JSON.stringify(results, null, 2));
      console.log(`PASS ${kind} ${duration}ms ${direction}`);
    }
  } catch (error) {
    failure = { error };
    throw error;
  } finally {
    runProofCleanup(failure, 'Feed gesture proof cleanup failed', [
      () => {
        if (touched) adb('shell', 'input', 'motionevent', 'CANCEL', '0', '0');
      },
      () => adb('shell', 'rm', '-f', remote)
    ]);
  }
  console.log(`PASS: ${results.length} Feed gesture combinations.`);
});
