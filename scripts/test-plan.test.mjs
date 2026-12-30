import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { relatedNativePlan } from './related-native-plan.mjs';
import { nativeTestTasks } from './native-test-plan.mjs';
import { offlineCapabilities } from './offline-device.mjs';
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

test('the full native suite needs no Git history and schedules each registered task exactly once', () => {
  const expected = Object.keys(nativeTestTasks).sort();
  assert(expected.length > 0);
  assert.deepEqual(relatedNativePlan('missing-checkout', undefined, true).tasks.sort(), expected);
  const preview = testPlan(['test:native:related'], { all: true });
  assert.deepEqual(preview[0].checks.sort(), expected);
  const run = (...args) =>
    spawnSync(process.execPath, ['scripts/run-related-native-tests.mjs', '--all', '--plan', ...args], {
      encoding: 'utf8'
    });
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  const scheduled = result.stdout.split(/\r?\n/u).filter((line) => line.startsWith('[native] PLAN '));
  assert.deepEqual(scheduled.flatMap((line) => line.split(' ').slice(2)).sort(), expected);
  assert.notEqual(run('--base', 'HEAD').status, 0);
  assert.throws(() => testPlan(['test:native:related'], { all: true, base: 'HEAD' }));
  assert.throws(() => testPlan(['verify'], { all: true }));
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
  writeFileSync(path.join(directory, 'second.AD'), ' # comment\ncontext x=1\n env NAME=value\n\npress x\nwait 1\n');
  const plan = preview();
  assert.deepEqual(plan.find((entry) => entry.name === 'smoke:android').workload, { files: 2, steps: 3 });
  assert.deepEqual(testPlan(['test:device'], { replay: path.join(directory, 'second.AD') })[0].workload, {
    files: 1,
    steps: 2
  });
  assert.ok(plan.find((entry) => entry.name === 'smoke:android').checks.some((file) => file.endsWith('/custom.ad')));
  const standalone = plan.find((entry) => entry.name === 'test:device');
  assert.equal(standalone.redundant, false);
  assert.deepEqual(standalone.checks, testPlan(['test:device'])[0].checks);
});

test('single guest replay and Feed gestures expose their own missing local prerequisites', () => {
  const preview = (args, env = {}) =>
    JSON.parse(
      execFileSync(process.execPath, ['scripts/test-plan.mjs', '--json', ...args], {
        encoding: 'utf8',
        env: {
          ...process.env,
          WZ_ANDROID_TEST_APK: '',
          WZ_ANDROID_TEST_DEVICE: '',
          WZ_ANDROID_SMOKE_DEVICE: '',
          WZ_ANDROID_LOGGED_OUT_DEVICE: '',
          ANDROID_SERIAL: 'controlled',
          ANDROID_HOME: '',
          ANDROID_SDK_ROOT: '',
          ...env
        }
      })
    )[0];
  const guest = ['test:device', '--replay', 'tests/device-logged-out/logged-out-readonly.ad'];
  assert.deepEqual(preview(guest).blockers, ['独立 WZ_ANDROID_LOGGED_OUT_DEVICE', 'APK 路径或 WZ_ANDROID_TEST_APK']);
  assert.deepEqual(preview(guest, { WZ_ANDROID_LOGGED_OUT_DEVICE: 'guest' }).blockers, [
    'APK 路径或 WZ_ANDROID_TEST_APK'
  ]);
  assert.equal(preview(['check-feed-gestures']).status, 'BLOCKED_BY_ENV');
  assert.equal(preview(['check-feed-gestures'], { ANDROID_SDK_ROOT: 'sdk' }).status, 'PLAN');
});

test('only the performance subprocess receives the offline sampling request', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'wz-stress-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const runner = path.join(root, 'npm.mjs');
  writeFileSync(runner, 'console.log(JSON.stringify([process.argv[3],process.env.WZ_OFFLINE_STRESS]))');
  const stdout = execFileSync(process.execPath, ['scripts/run-offline-stress.mjs'], {
    encoding: 'utf8',
    env: { ...process.env, npm_execpath: runner, WZ_OFFLINE_STRESS: '' }
  });
  assert.deepEqual(
    stdout
      .trim()
      .split(/\r?\n/u)
      .map((line) => JSON.parse(line)),
    [
      ['test', '1'],
      ['test', ''],
      ['test:ui', '']
    ]
  );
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
  const offline = (scenario) => testPlan(['test:offline-device'], { scenario })[0];
  const defaults = offline().checks;
  assert(defaults.includes('guest'));
  for (const [scenario, { explicit }] of Object.entries(offlineCapabilities)) {
    assert.equal(defaults.includes(scenario), !explicit, scenario);
    assert.deepEqual(offline(scenario).checks, [scenario]);
  }
  assert.equal(offline('frames').workload.captures, visual.checks.length * 3);
  assert.throws(() => offline('missing'), /未知离线场景/);
  assert.equal(visual.workload.captures, visual.checks.length);
  assert.equal(testPlan([visual.name], { 'capture-baseline': true })[0].workload.captures, visual.checks.length * 3);
  assert.deepEqual(
    feed.checks,
    feedGestures().map(({ kind, duration, direction }) => [kind, duration, direction].join('/'))
  );
  assert.equal(replay.workload.files, replay.checks.length);
  assert.ok(replay.checks.includes('tests/device/feed-gesture-priority.ad'));
  assert.ok(replay.workload.steps > replay.checks.length);
  const steps = offlineStressSteps();
  assert.deepEqual(
    load.checks,
    steps.flatMap((step) => step.files)
  );
  assert.ok(load.checks.some((file) => file.startsWith('tests/integration/performance/')));
  assert.ok(load.checks.some((file) => file.startsWith('tests/ui/')));
  for (const { script, files } of steps)
    assert.ok(files.every((file) => file.startsWith('tests/ui/') === (script === 'test:ui')));
});
