import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertCompleteRun } from './verification-evidence.mjs';
import { compareCoverage } from './test-coverage.mjs';

const file = 'src/platform/session.ts';
const loc = { start: { line: 1, column: 0 }, end: { line: 1, column: 12 } };
function run(branches) {
  return new Map([
    [
      file,
      {
        s: { 0: 1 },
        statementMap: { 0: loc },
        f: { 0: 1 },
        fnMap: { 0: { loc } },
        b: { 0: branches },
        branchMap: { 0: { loc, locations: branches.map(() => loc) } }
      }
    ]
  ]);
}

test('a passing total must be backed by individual results with no retries', () => {
  const check = (...testResults) =>
    assertCompleteRun('jest', { success: true, numTotalTests: 1, numPassedTests: 1, testResults });
  const suite = (...assertionResults) => ({ status: 'passed', assertionResults });
  const ok = suite({ status: 'passed', invocations: 1 });
  check(ok);
  for (const rows of [
    [],
    [suite()],
    [ok, suite()],
    [ok, ok],
    [suite({ status: 'passed', invocations: 2 })],
    [suite({ status: 'passed', failureMessages: ['first attempt failed'] })],
    [suite({ status: 'pending' })]
  ])
    assert.throws(() => check(...rows), /did not complete/);
});

test('instrumented files alone do not establish a product baseline', () => {
  const empty = run([0, 0]);
  empty.get(file).s[0] = 0;
  assert.throws(() => compareCoverage([file], null, empty), /Empty/);
  assert.throws(() => compareCoverage([file], empty, run([1, 0])), /Empty/);
});

test('an unchanged percentage cannot hide lost branch coverage', () => {
  const before = run([1, 0]);
  assert.deepEqual(compareCoverage([file], before, run([2, 1])).losses, []);
  const switched = compareCoverage([file], before, run([0, 1]));
  assert.deepEqual(switched.summary.total.b, [
    [1, 2],
    [1, 2]
  ]);
  assert.equal(switched.losses.length, 1);
  assert.equal(switched.gains.length, 1);
  assert.notDeepEqual(switched.gains, switched.losses);
  assert.throws(() => compareCoverage([file], before, new Map()), /Empty/);
  assert.throws(() => compareCoverage([file], new Map(), before), /Empty/);
  assert.deepEqual(compareCoverage([file], null, before).losses, []);
  assert.throws(() => compareCoverage([file], new Map([['other', before.get(file)]]), before), /Empty/);
});

test('coverage receipts bind the runtime inputs and the two reports actually compared', async (t) => {
  const scratch = mkdtempSync(path.join(tmpdir(), 'wz-coverage-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  let root = path.join(scratch, 'before');
  mkdirSync(root);
  const write = (file, content = '') => {
    const target = path.join(root, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
  };
  execFileSync('git', ['init', '-q'], { cwd: root });
  const generated = [
    'src/platform/web/styles.generated.json',
    'src/platform/web/nodeSeekIntegrity.generated.json',
    'src/ui/composer/generated/editorDocument.js'
  ];
  write('.gitignore', ['coverage/', 'node_modules/', ...generated, ''].join('\n'));
  mkdirSync(path.join(root, 'scripts'));
  for (const name of ['test-coverage.mjs', 'verification-evidence.mjs'])
    copyFileSync(new URL(name, import.meta.url), path.join(root, 'scripts', name));
  for (const name of ['vitest', '@vitest/coverage-v8', 'jest', 'babel-jest', 'jest-expo'])
    write(`node_modules/${name}/package.json`, '{"version":"1","type":"module"}');
  const inputs = ['app.json', 'package.json', 'package-lock.json', 'src/platform/web/test.less', 'patches/local.patch'];
  for (const name of [
    ...inputs,
    'index.ts',
    'App.tsx',
    'vitest.config.mts',
    'jest.config.cjs',
    'babel.config.js',
    'tsconfig.json'
  ])
    write(name, '{}');
  write(
    'scripts/build-composer-editor.mjs',
    `import {mkdirSync,writeFileSync} from 'node:fs';
     import path from 'node:path';
     const scenario = process.env.WZ_COVERAGE_FIXTURE;
     if (scenario === 'build-race') writeFileSync('App.tsx','changed');
     for (const file of ${JSON.stringify(generated)}) {
       mkdirSync(path.dirname(file), { recursive: true });
       writeFileSync(file, scenario === 'different-build' ? 'changed' : 'generated');
     }`
  );
  const results = {
    success: true,
    numTotalTests: 1,
    numPassedTests: 1,
    testResults: [{ status: 'passed', assertionResults: [{ status: 'passed' }] }]
  };
  write(file, 'export const value = 1;');
  const runner = `
    import {mkdirSync,writeFileSync} from 'node:fs';
    import path from 'node:path';
    const option = (key) => process.argv.find(s=>s.startsWith(key)).slice(key.length);
    const out = option('--outputFile=');
    const report = path.join(path.dirname(out),path.basename(out,'-results.json'),'coverage-final.json');
    mkdirSync(path.dirname(report), {recursive:true});
    writeFileSync(out,${JSON.stringify(JSON.stringify(results))});
    const vitest = out.endsWith('vitest-results.json');
    const scenario = process.env.WZ_COVERAGE_FIXTURE;
    const checkout = scenario === 'other-checkout' ? path.resolve('../other') : process.cwd();
    const files = [${JSON.stringify(file)}];
    if (!vitest || scenario === 'other-checkout') files.push('App.tsx');
    const records = files.map(f => ({path: path.join(checkout, f), ...${JSON.stringify(run([1, 0]).get(file))}}));
    if (scenario === 'moved-test' && vitest) records[0].b[0] = [0, 1];
    writeFileSync(report, JSON.stringify(Object.fromEntries(records.map(r => [r.path, r]))));
    if (scenario === 'temporary-edit') writeFileSync('App.tsx', vitest ? 'changed' : '{}');
    if (vitest && scenario === 'style-race') writeFileSync(${JSON.stringify(generated[0])}, 'changed');
    if (vitest && scenario === 'editor-race') writeFileSync(${JSON.stringify(generated[1])}, 'changed');
    if (vitest && scenario === 'report-race')
      writeFileSync('coverage/base/jest-results.json', ${JSON.stringify(JSON.stringify(results) + ' ')});
    if (!vitest && scenario === 'measured-race')
      writeFileSync(path.join(path.dirname(out), 'vitest-results.json'), ${JSON.stringify(JSON.stringify(results) + ' ')});
  `;
  write('node_modules/vitest/vitest.mjs', runner);
  write('node_modules/jest/bin/jest.js', runner);
  const measure = (name) =>
    spawnSync(process.execPath, ['scripts/test-coverage.mjs', name, ...(name === 'base' ? [] : ['base'])], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, WZ_COVERAGE_FIXTURE: name }
    });
  const baseline = measure('base');
  assert.equal(baseline.status, 0, baseline.stderr);
  const expectRejected = (name, error) => {
    const result = measure(name);
    assert.notEqual(result.status, 0, name);
    assert.match(result.stderr, error);
    assert.equal(existsSync(path.join(root, 'coverage', name, 'identity.json')), false);
  };
  write('src/platform/session.test.ts', 'test only');
  const same = measure('test-only');
  assert.equal(same.status, 0, same.stderr);
  const movedTest = measure('moved-test');
  assert.equal(movedTest.status, 0, movedTest.stderr);
  assert.match(movedTest.stdout + movedTest.stderr, /REVIEW.*src\/platform\/session\.ts/);
  const delta = JSON.parse(readFileSync(path.join(root, 'coverage/moved-test/vitest-comparison.json'), 'utf8'));
  assert.equal(delta.losses.length, 1);
  assert.equal(delta.gains.length, 1);
  for (const [i, name] of inputs.entries()) {
    write(name, '{"changed":true}');
    expectRejected('changed-' + i, /Different product/);
    write(name, '{}');
  }
  for (const [scenario, error] of [
    ['build-race', /Workspace changed/],
    ['temporary-edit', /Workspace changed/],
    ['style-race', /Generated assets changed/],
    ['editor-race', /Generated assets changed/],
    ['different-build', /Different generated assets/],
    ['other-checkout', /Empty product coverage/],
    ['measured-race', /Coverage reports changed/]
  ]) {
    await t.test(scenario, () => expectRejected(scenario, error));
    write('App.tsx', '{}');
  }
  const identity = path.join(root, 'coverage/base/identity.json');
  const original = readFileSync(identity, 'utf8');
  const { inputs: previousInputs, reports } = JSON.parse(original);
  writeFileSync(identity, JSON.stringify({ inputs: previousInputs, reports }));
  await t.test('legacy receipt needs a fresh baseline', () =>
    expectRejected('legacy', /new baseline.*npm run test:coverage/)
  );
  writeFileSync(identity, original);
  const relocated = path.join(scratch, 'after');
  renameSync(root, relocated);
  root = relocated;
  await t.test('compares the same product from a relocated checkout even without a Vitest App.tsx', () => {
    const moved = measure('relocated');
    assert.equal(moved.status, 0, moved.stderr);
    for (const engine of ['vitest', 'jest']) {
      const comparison = readFileSync(path.join(root, 'coverage/relocated', engine + '-comparison.json'), 'utf8');
      assert.deepEqual(JSON.parse(comparison).losses, []);
    }
  });
  expectRejected('report-race', /Baseline reports changed/);
});
