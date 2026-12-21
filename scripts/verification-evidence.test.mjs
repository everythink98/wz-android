import test from 'node:test';
import assert from 'node:assert/strict';
import { evidence, reusable } from './verification-evidence.mjs';

test('reuse requires a complete success in the same scope with identical inputs and selection', () => {
  const expected = { scope: 'visual:device', inputs: { apk: 'a', baseline: 'one' }, checks: ['light', 'dark'] };
  const record = evidence({ ...expected, startedAt: Date.now(), status: 'PASS' });
  assert.equal(reusable(record, expected), true);
  for (const difference of [
    { status: 'NEEDS_REVIEW' },
    { status: 'APPROVED' },
    { status: 'FAIL' },
    { historical: true },
    { checks: ['light'] },
    { scope: 'offline' },
    { inputs: { apk: 'a', baseline: 'two' } },
    { failed: ['dark'] },
    { skipped: ['dark'] }
  ]) {
    assert.equal(reusable({ ...record, ...difference }, expected), false);
  }
  assert.throws(() => evidence({ ...record, checks: [] }), /Incomplete/);
});
