import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertCompleteRun, compareCoverage } from './test-coverage.mjs';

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
  assert.deepEqual(switched.losses, [[file, 'b:1:0:1:12:0:1:0:1:12']]);
  assert.throws(() => compareCoverage([file], before, new Map()), /Empty/);
  assert.throws(() => compareCoverage([file], new Map(), before), /Empty/);
  assert.deepEqual(compareCoverage([file], null, before).losses, []);
  assert.throws(() => compareCoverage([file], new Map([['other', before.get(file)]]), before), /Empty/);
});
