import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { relatedNativePlan } from './related-native-plan.mjs';
import { offlineStressSteps } from './run-offline-stress.mjs';
import { selectComposerCases } from './run-composer-device-proof.mjs';
import { feedGestures } from './feed-gesture-plan.mjs';
import { testPlan } from './test-plan.mjs';

test('release covers the offline gates and the selected replay batch once, never the guest or visual suite', () => {
  const plan = testPlan(['test:device', 'release:android', 'smoke:android', 'verify', 'test:ui']);
  assert.deepEqual(
    plan
      .filter((task) => task.redundant)
      .map((task) => task.name)
      .sort(),
    ['smoke:android', 'test:device', 'test:ui', 'verify']
  );
  const batch = plan.find((task) => task.name === 'test:device');
  assert(batch.checks.length > 0 && batch.checks.every((file) => file.startsWith('tests/device/')));
  assert.deepEqual(batch.includedBy, ['smoke:android']);
  assert.deepEqual(
    testPlan(['release:android'], { 'skip-verify': true }).map((t) => t.name),
    ['release:android', 'smoke:android', 'test:device']
  );
  assert.throws(() => testPlan(['verify'], { base: 'HEAD' }));
  assert.throws(() => testPlan(['smoke:android'], { 'replay-directory': 'tests/device-logged-out' }));
});

test('committed history and an untracked native file describe distinct work', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'wz-plan-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'ignore' });
  git('init', '-q');
  git('-c', 'user.name=fixture', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'fixture');
  writeFileSync(path.join(root, 'app.json'), '{}');
  const current = relatedNativePlan(root);
  assert(current.tasks.length > 0);
  const committed = relatedNativePlan(root, 'HEAD');
  assert.deepEqual(committed.tasks, []);
  assert.equal(committed.excludedWorkingFiles, 1);
  git('add', 'app.json');
  assert.deepEqual(relatedNativePlan(root).tasks, current.tasks);
});

test('a zero-group native run is not a pass, even when CI explicitly allows it', () => {
  for (const [args, status] of [
    [[], 1],
    [['--allow-empty'], 0],
    [['--plan'], 0]
  ]) {
    const result = spawnSync(process.execPath, ['scripts/run-related-native-tests.mjs', '--base', 'HEAD', ...args], {
      encoding: 'utf8'
    });
    assert.equal(result.status, status, result.stderr);
    assert.match(result.stdout, /NO_TESTS/);
    assert.doesNotMatch(result.stdout, /\bPASS\b/);
  }
});

test('a custom smoke selection cannot hide a requested default replay, even when empty', (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), 'wz-smoke-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const preview = () => testPlan(['release:android', 'test:device'], { 'replay-directory': directory });
  const empty = preview();
  assert.deepEqual(
    empty.filter((entry) => entry.status === 'NO_TESTS').map((entry) => entry.name),
    ['release:android', 'smoke:android']
  );
  writeFileSync(path.join(directory, 'custom.ad'), 'wait 10');
  const plan = preview();
  assert.ok(plan.find((entry) => entry.name === 'smoke:android').checks.some((file) => file.endsWith('/custom.ad')));
  const standalone = plan.find((entry) => entry.name === 'test:device');
  assert.equal(standalone.redundant, false);
  assert.ok(standalone.checks.every((file) => file.startsWith('tests/device/')));
});

test('every package test runner can be previewed without starting a build or connecting to a device', () => {
  const names = Object.keys(
    JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).scripts
  ).filter((name) => (name === 'test' || name.startsWith('test:')) && !['test:plan', 'test:impact'].includes(name));
  const plan = testPlan(names);
  assert.deepEqual(
    plan.map((entry) => entry.name),
    names
  );
});

test('device preview uses the executed selection and gives work units, not elapsed estimates', () => {
  const [composer, visual, feed, replay, load] = testPlan([
    'test:composer:device',
    'test:visual:device',
    'check-feed-gestures',
    'test:device',
    'test:stress:offline'
  ]);
  for (const { checks } of [composer, visual, feed, replay, load]) assert.equal(new Set(checks).size, checks.length);
  assert.deepEqual(
    composer.checks,
    selectComposerCases().map((c) => c.id)
  );
  for (const id of [
    'submission-lock-nodeseek-rich',
    'submission-lock-linuxdo-source',
    'stress-ime-fast',
    'stress-ime-slow',
    'fullscreen-dark'
  ])
    assert.ok(composer.checks.includes(id), id);
  assert.deepEqual(composer.workload, {
    scenarios: composer.checks.length,
    imeStress: 2,
    cyclesEach: 20,
    chars: 512,
    timeoutMinutesEach: 20
  });
  assert.equal(composer.status, 'BLOCKED_BY_ENV');
  const planProof = (output) =>
    testPlan([composer.name], { cases: composer.checks[0], build: true, serial: 'fixture', output })[0];
  assert.equal(planProof(process.cwd()).status, 'BLOCKED_BY_ENV');
  assert.equal(planProof(path.join('.codex-tmp', 'preview-only-' + process.pid)).status, 'PLAN');
  assert.deepEqual(testPlan([composer.name], { cases: composer.checks[0] })[0].checks, composer.checks.slice(0, 1));
  assert.throws(() => testPlan([composer.name], { cases: 'misspelled' }), /Unknown composer/);
  assert.throws(
    () => testPlan([composer.name], { cases: [composer.checks[0], composer.checks[0]].join(',') }),
    /Duplicate/
  );
  assert.ok(visual.checks.includes('topic.content.structured-light-1.png'));
  const offline = (scenario) => testPlan(['test:offline-device'], { scenario })[0];
  assert.deepEqual(offline().checks, ['guest', 'private', 'gallery', 'upload']);
  assert.deepEqual(offline('upload').checks, ['upload']);
  assert.equal(offline('frames').workload.captures, visual.checks.length * 3);
  assert.throws(() => offline('missing'), /未知离线场景/);
  assert.equal(visual.workload.captures, visual.checks.length);
  assert.equal(testPlan([visual.name], { 'capture-baseline': true })[0].workload.captures, visual.checks.length * 3);
  assert.deepEqual(
    feed.checks,
    feedGestures().map(({ kind, duration, direction }) => [kind, duration, direction].join('/'))
  );
  for (const gesture of [
    'settling-vertical/120/1',
    'short-horizontal/80/-1',
    'handoff-diagonal-short-horizontal/120/1',
    'cancel/800/-1'
  ])
    assert.ok(feed.checks.includes(gesture), gesture);
  assert.equal(replay.workload.files, replay.checks.length);
  assert.ok(replay.checks.includes('tests/device/feed-gesture-priority.ad'));
  assert.ok(replay.workload.steps > replay.checks.length);
  const steps = offlineStressSteps();
  assert.deepEqual(
    load.checks,
    steps.flatMap((step) => step.files)
  );
  assert.deepEqual(
    steps.map((step) => step.script),
    ['test', 'test', 'test:ui']
  );
  for (const required of [
    'tests/integration/performance/list-stress.test.ts',
    'src/platform/query/discourseReadingRuntime.test.ts',
    'tests/ui/topic/media-pressure.test.tsx'
  ])
    assert.ok(load.checks.includes(required), required);
});
