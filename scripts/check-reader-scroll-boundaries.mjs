import { runProofCleanup } from './proof-cleanup.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { compileTouchTrace, withScrollBoundarySession, touchTraceTimes } from './touch-trace.mjs';

await withScrollBoundarySession(async ({ sdk, serial, evidence, adb, device }) => {
  assert.equal(adb('emu', 'avd', 'name').split(/\r?\n/)[0].trim(), 'WZ_Pixel_API_35');
  const snapshot = () => JSON.parse(device('snapshot', '--json')).data.nodes;
  const button = (nodes, label) => {
    const matches = nodes.filter((node) => node.type === 'android.widget.Button' && node.label === label);
    assert.equal(matches.length, 1, `Expected one visible ${label} button.`);
    return matches[0].rect;
  };
  // Agent Device lists parents before children. Keep same-label controls outside the rail out of the measurement.
  function descendants(nodes, root) {
    const parents = new Set([root.index]);
    return nodes.filter((node) => {
      if (node.visibleToUser === false || !parents.has(node.parentIndex)) return false;
      parents.add(node.index);
      return true;
    });
  }

  function categoryRail(nodes) {
    assert(nodes.some((node) => node.identifier === 'feed-source-v2ex' && node.label === 'V2EX，已选择'));
    const header = nodes.find((node) => node.identifier === 'feed-secondary-v2ex' && node.visibleToUser !== false);
    assert(header, 'Expected the V2EX category header.');
    const rails = descendants(nodes, header).filter((node) => node.type === 'android.widget.HorizontalScrollView');
    assert.equal(rails.length, 1, 'Expected one V2EX category rail.');
    return rails[0];
  }

  const probeDistance = 100;
  function trackCategory(nodes, rect) {
    const read = (items) => {
      const rail = categoryRail(items);
      assert.deepEqual(rail.rect, rect, 'The category viewport must stay in place.');
      return descendants(items, rail).filter(
        ({ type, label, rect: r }) =>
          type === 'android.widget.Button' &&
          label &&
          r?.width > 0 &&
          r.height > 0 &&
          r.y >= rect.y &&
          r.y + r.height <= rect.y + rect.height &&
          r.x > rect.x &&
          r.x + r.width < rect.x + rect.width
      );
    };
    const distance = ({ rect: r }) => Math.abs(r.x + r.width / 2 - rect.x - rect.width / 2);
    const target = read(nodes)
      .filter(({ rect: r }) => r.x > rect.x + probeDistance)
      .sort((a, b) => distance(a) - distance(b))[0];
    assert(target, 'Expected a fully visible category with room to scroll.');
    return (items) => button(read(items), target.label).x;
  }

  compileTouchTrace(sdk, evidence);
  const remote = `/data/local/tmp/wz-reader-boundaries-${randomUUID()}.jar`;
  const results = [];
  /** @type {'unchanged' | 'collapse-required'} */
  let appearanceRestorePolicy = 'unchanged';
  /** @type {{ error: unknown } | undefined} */
  let businessFailure;
  try {
    adb('push', path.join(evidence, 'touch.jar'), remote);
    for (const surface of ['more', 'rail']) {
      if (surface === 'more') {
        device('press', 'id="main-tab-more"');
        appearanceRestorePolicy = snapshot().some((node) => node.label === '展开外观')
          ? 'collapse-required'
          : 'unchanged';
        if (appearanceRestorePolicy === 'collapse-required') device('press', 'label="展开外观"');
      } else {
        if (appearanceRestorePolicy === 'collapse-required') {
          device('press', 'label="收起外观"');
          appearanceRestorePolicy = 'unchanged';
        }
        device('press', 'id="main-tab-feed"');
        device('press', 'id="feed-source-v2ex"');
      }
      const nodes = snapshot();
      const horizontal = surface === 'rail';
      const rect = horizontal
        ? categoryRail(nodes).rect
        : nodes.find((node) => node.identifier === 'more-scroll' && node.type === 'android.widget.ScrollView')?.rect;
      assert(rect?.width > 0 && rect.height > 0, 'Expected the active reading surface.');
      const x = Math.round(horizontal ? rect.x + rect.width * 0.4 : rect.x + rect.width - 35);
      const y = Math.round(horizontal ? rect.y + rect.height / 2 : rect.y + rect.height * 0.35);
      const pan = (direction) =>
        device(
          'gesture',
          'pan',
          String(horizontal && direction > 0 ? Math.round(rect.x + rect.width * 0.15) : x),
          String(y),
          String(horizontal ? (direction > 0 ? Math.round(rect.width * 0.7) : -probeDistance) : 0),
          String(horizontal ? 0 : direction * 400),
          '700'
        );
      pan(1);
      pan(1);
      await setTimeout(800);
      const initial = snapshot();
      const anchor = horizontal ? trackCategory(initial, rect) : (items) => button(items, '收起外观').y;
      const start = anchor(initial);
      pan(-1);
      assert(anchor(snapshot()) < start - 20, `${surface} must actually have scrollable content.`);
      for (const terminal of [1, 3]) {
        pan(1);
        pan(1);
        await setTimeout(800);
        const before = anchor(snapshot());
        const points = [[0, 0, x, y]];
        const point = (time, distance) => [time, 2, x + (horizontal ? distance : 0), y + (horizontal ? 0 : distance)];
        for (let step = 1; step <= 6; step++) points.push(point(step * 30, Math.round((151 * step) / 6)));
        for (let step = 1; step <= 4; step++) points.push(point(180 + step * 30, 151 - Math.round((81 * step) / 4)));
        points.push(point(420, 70), [450, terminal, x + (horizontal ? 70 : 0), y + (horizontal ? 0 : 70)]);
        const delivered = adb(
          'shell',
          `CLASSPATH=${remote} app_process / TouchTrace '${points.map((p) => p.join(',')).join(';')}'`
        );
        const actualTimes = touchTraceTimes(delivered, points, 'Input drift exceeded 50 ms.');
        const after = snapshot();
        const movement = anchor(after) - before;
        results.push({ surface, terminal: terminal === 1 ? 'UP' : 'CANCEL', movement, expected: -81, actualTimes });
        writeFileSync(path.join(evidence, 'results.json'), JSON.stringify({ serial, results }, null, 2));
      }
    }
  } catch (error) {
    businessFailure = { error };
    throw error;
  } finally {
    runProofCleanup(businessFailure, 'Scroll proof and cleanup failed', [
      () => adb('shell', 'rm', '-f', remote),
      () => {
        if (appearanceRestorePolicy === 'collapse-required') device('press', 'label="收起外观"');
      }
    ]);
  }
  assert(
    results.every((result) => Math.abs(result.movement - result.expected) <= 4),
    `Edge reversal must move immediately: ${JSON.stringify(results.map(({ surface, terminal, movement }) => ({ surface, terminal, movement })))}`
  );
  console.log(`PASS: ${results.length} native reading surface reversals.`);
});
