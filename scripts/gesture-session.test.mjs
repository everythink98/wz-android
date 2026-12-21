import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withAndroidGestures } from './agent-device-runtime.mjs';

const absent = (code) => Object.assign(new Error(code), { stdout: JSON.stringify({ error: { code } }) });
function capture({ borrowed, fail, closeError } = {}) {
  const calls = [];
  const options = {
    env: borrowed ? { AGENT_DEVICE_SESSION: 'user' } : {},
    preflight: (serial) => assert.equal(serial, 'emulator-5554'),
    execute: (args, { env }) => {
      calls.push({ args, env });
      if (args[0] === 'close') {
        if (closeError) throw closeError;
        return '';
      }
      if (fail) throw fail;
      return JSON.stringify({ data: { nodes: [1, 2] } });
    }
  };
  return { calls, run: () => withAndroidGestures('emulator-5554', async ({ snapshot }) => snapshot(), options) };
}

test('one private gesture session per run; a wait/snapshot may leave no active session', async () => {
  const { calls, run } = capture({ closeError: absent('SESSION_NOT_FOUND') });
  assert.deepEqual(await run(), [1, 2]);
  await run();
  assert.deepEqual(
    calls.map((c) => c.args[0]),
    ['snapshot', 'close', 'snapshot', 'close']
  );
  const names = calls.map(({ args }) => args[args.indexOf('--session') + 1]);
  assert.equal(names[0], names[1]);
  assert.equal(names[2], names[3]);
  assert.notEqual(names[0], names[2]);
});

test('preserve borrowed sessions and fail before action on an ineligible device', async () => {
  const { calls, run } = capture({ borrowed: true, fail: absent('SESSION_CONFLICT') });
  await assert.rejects(run(), /BLOCKED_BY_ENV/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].env.AGENT_DEVICE_SESSION, 'user');
  assert(!calls[0].args.includes('--session'));
  await assert.rejects(
    withAndroidGestures('emulator-5554', () => assert.fail(), {
      preflight() {
        throw Error('offline');
      }
    }),
    /offline/
  );
});

test('cleanup is attempted once on first-command failure and preserves both errors', async () => {
  const { calls, run } = capture({ fail: Error('action'), closeError: Error('cleanup') });
  await assert.rejects(run(), (error) => {
    assert.deepEqual(
      error.errors.map((e) => e.message),
      ['action', 'cleanup']
    );
    return true;
  });
  assert.deepEqual(
    calls.map((c) => c.args[0]),
    ['snapshot', 'close']
  );
});

test('a conflict before the first gesture keeps the caller session intact and identifies a blocked environment', async () => {
  const actions = [];
  await assert.rejects(
    withAndroidGestures('emulator-5554', ({ run }) => run('wait', 'id="main-tab-feed"', '5000'), {
      env: { AGENT_DEVICE_SESSION: 'parent' },
      preflight: () => {},
      execute(args) {
        actions.push(args[0]);
        assert.ok(args.includes('--json'));
        throw Object.assign(Error('busy'), {
          stdout: 'notice',
          stderr: JSON.stringify({ error: { code: 'SESSION_BUSY' } })
        });
      }
    }),
    /BLOCKED_BY_ENV/
  );
  assert.deepEqual(actions, ['wait']);
});

test('explicitly borrowed sessions stay open and inconsistent ownership is rejected before any calls', async () => {
  const calls = [];
  const options = {
    sessionName: 'parent',
    preflight() {},
    execute: (args, opts) => calls.push({ args, timeout: opts.timeout }),
    env: {}
  };
  await withAndroidGestures('test', ({ run }) => run('wait', 'id=feed', '60000'), options);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].args.includes('parent'));
  assert.equal(calls[0].timeout, 70000);
  await assert.rejects(
    withAndroidGestures('test', () => assert.fail(), { ...options, env: { AGENT_DEVICE_SESSION: 'other' } }),
    /BLOCKED_BY_ENV/
  );
});
