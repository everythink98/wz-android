import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { changedSince, fastPlan, snapshot } from './fast-check-plan.mjs';
import { nativeTestTasks } from './native-test-plan.mjs';
import { relatedNativeTasks } from './related-native-plan.mjs';
import { forumForks } from './native-test-runner.mjs';

test('a round compares content even for preexisting work and sees both sides of a rename', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'wz-fast-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  const write = (name, value) => writeFileSync(path.join(dir, name), value);
  write('edited.ts', 'one');
  write('same.ts', 'other work');
  write('old.ts', 'foo');
  execFileSync('git', ['add', 'edited.ts'], { cwd: dir });
  const before = snapshot(dir);
  write('edited.ts', 'two');
  renameSync(path.join(dir, 'old.ts'), path.join(dir, 'new.ts'));
  assert.deepEqual(changedSince(before, snapshot(dir)).sort(), ['edited.ts', 'new.ts', 'old.ts']);
});

test('source and capability routes include both JS runners and keep native ownership separate', () => {
  const bridge = 'src/platform/network/networkProxy.ts';
  const app = fastPlan([bridge], () => ['tests/ui/more/more-screen.test.tsx', 'tests/ui/more/more-screen.test.tsx']);
  assert.ok(app.ui.includes('tests/ui/more/network-proxy-controller.test.tsx'));
  assert.ok(app.unit.includes('src/platform/network/networkProxy.test.ts'));
  assert.equal(new Set(app.ui).size, app.ui.length);
  assert.deepEqual(app.native, relatedNativeTasks([bridge]));
  const file = 'src/platform/network/networkProxy.test.ts';
  assert.deepEqual(fastPlan([file, file]), { unit: [file], node: [], ui: [], native: [] });
});

test('unmapped inputs never turn into a partial pass, even next to a selected test', () => {
  const files = ['tests/ui/more/more-screen.test.tsx', 'src/deleted-component.tsx'];
  assert.ok(fastPlan(files).full);
  const shared = fastPlan(['package.json']);
  assert.ok(shared.full);
  assert.deepEqual(shared.native, Object.keys(nativeTestTasks));
  assert.throws(() => fastPlan(['../outside.ts']));
});

test('shared fixtures reach both UI and proof consumers without narrowing the global setup', (t) => {
  const scratch = path.join(import.meta.dirname, '../.codex-tmp');
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(path.join(scratch, 'wz-discovery-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (file, value) => {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), value);
  };
  write('src/data.ts', 'export const item = 1;');
  write('tests/ui/setup.ts', '');
  write('tests/ui/nativeEnvironment.ts', '');
  write('tests/ui/shared.tsx', "export { item } from '../../src/data';");
  write('tests/ui/order.test.tsx', "import './shared';");
  write('dev/proof.ts', "export * from '../tests/ui/shared';");
  write('scripts/runner.mjs', "export const load = () => import('../dev/proof');");
  write('tests/lifecycle.test.ts', "import '../scripts/runner.mjs';");
  const related = fastPlan(['tests/ui/shared.tsx'], undefined, dir);
  assert.deepEqual(related.ui, ['tests/ui/order.test.tsx']);
  assert.deepEqual(related.unit, ['tests/lifecycle.test.ts']);
  assert.ok(fastPlan(['tests/ui/setup.ts']).full);
});

test('script edits reach both static and dynamic importers, even with an existing capability owner', () => {
  const selected = fastPlan(['scripts/run-composer-device-proof.mjs']);
  assert.ok(selected.unit?.includes('tests/tooling/composer-device-proof.test.ts'));
  assert.ok(selected.unit.includes('tests/tooling/composer-proof-lifecycle.test.ts'));
});

test('native changes select the consuming host and the shared diagnostics contract', () => {
  const root = 'modules/forum-platform/android/src/main/java/com/wz/reader';
  assert.ok(fastPlan([root + '/storage/BackupExportModule.kt']).native.includes(':app:testReleaseUnitTest'));
  for (const file of [
    root + '/diagnostics/DiagnosticJournal.kt',
    root + '/network/ReadNetworkDiagnostics.kt',
    root + '/network/DohRanking.kt',
    'tests/fixtures/native-network-diagnostics.json'
  ]) {
    const plan = fastPlan([file]);
    assert.ok(plan.native.includes(':forum-platform:testDebugUnitTest'), file);
    assert.ok(plan.unit?.includes('tests/contracts/native-network-diagnostics.test.ts'), file);
  }
});

test('transport inputs flag checks outside both the native JVM plan and the offline fallback', () => {
  const source = 'modules/forum-platform/transport/core/dial.cpp';
  const fixture = 'modules/forum-platform/transport/tests/dial/dial_test.cpp';
  const lock = 'modules/forum-platform/android/transport-lock.json';
  assert.deepEqual(fastPlan([fixture]).transport, ['ctest']);
  for (const input of [[source], [lock], [fixture, source], [source, 'package.json']]) {
    const plan = fastPlan(input);
    assert.deepEqual(plan.transport, ['rebuild', 'ctest']);
    assert.ok(plan.native.includes(':forum-platform:testDebugUnitTest'));
  }
  assert.equal(fastPlan(['modules/forum-platform/transport/README.md']).transport, undefined);
  const preview = execFileSync(process.execPath, ['scripts/run-fast-check.mjs', '--plan', source], {
    encoding: 'utf8'
  });
  assert.match(preview, /NOT_VERIFIED.*prepare\.ps1 -Rebuild/);
  assert.match(preview, /NOT_VERIFIED.*CTest/);
});

test('only larger local hosts auto-increase concurrency and invalid overrides fail before Gradle', () => {
  const host = { ci: false, cpus: 24, memory: 32 * 2 ** 30, free: 12 * 2 ** 30 };
  assert.equal(forumForks(undefined, host), 6);
  for (const low of [{ cpus: 8 }, { free: 1024 }, { memory: 16 * 2 ** 30 }, { ci: true }])
    assert.equal(forumForks(undefined, { ...host, ...low }), undefined);
  assert.equal(forumForks('3', host), 3);
  for (const bad of ['0', '7', '1.2', '--all']) assert.throws(() => forumForks(bad, host));
});
