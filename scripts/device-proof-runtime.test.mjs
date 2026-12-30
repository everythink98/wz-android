import assert from 'node:assert/strict';
import test from 'node:test';
import { pollDeviceProofReceipt } from './device-proof-runtime.mjs';

const poll = (read, accept = (receipt) => receipt.phase) =>
  pollDeviceProofReceipt(read, 'test.pkg', 'cache/proof.json', 'current', 5000, 1, 'business timeout', accept);

test('a pending file, partial writes, a stale token and intermediate state can precede the receipt', async () => {
  const inputs = [
    Object.assign(new Error('cat'), { stderr: 'cat: cache/proof.json: No such file or directory\n' }),
    '',
    '{',
    '{"state":"rea',
    '{"state":{"open":true}',
    '{"token":"previous","phase":"failed"}',
    '{"token":"current"}',
    '{"token":"current","phase":"passed"}'
  ];
  const phase = await poll((...args) => {
    assert.deepEqual(args, ['shell', 'run-as', 'test.pkg', 'cat', 'cache/proof.json']);
    const input = inputs.shift();
    if (input instanceof Error) throw input;
    return input;
  });
  assert.equal(phase, 'passed');
  assert.equal(inputs.length, 0);
});

test('a transport failure or malformed receipt stops polling without exposing adb output', async () => {
  for (const [input, reason] of [
    [new Error('device offline PRIVATE'), /BLOCKED_BY_ENV/],
    [Object.assign(new Error('PRIVATE'), { stderr: 'run-as: package not debuggable' }), /BLOCKED_BY_ENV/],
    [Object.assign(new Error('PRIVATE'), { code: 'ENOENT', syscall: 'spawnSync adb' }), /BLOCKED_BY_ENV/],
    ['{PRIVATE}', /Invalid device proof receipt/],
    ['[]', /Invalid device proof receipt/]
  ]) {
    let attempts = 0;
    await assert.rejects(
      poll(() => {
        attempts++;
        if (input instanceof Error) throw input;
        return input;
      }),
      (error) => {
        assert.match(error.message, reason);
        assert.doesNotMatch(error.message, /PRIVATE/);
        assert.equal(error.cause, undefined);
        return true;
      }
    );
    assert.equal(attempts, 1);
  }
  const failure = new Error('business rejection');
  await assert.rejects(
    poll(
      () => '{"token":"current"}',
      () => {
        throw failure;
      }
    ),
    (error) => error === failure
  );
});
