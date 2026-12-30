import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withAndroidGestures } from './agent-device-runtime.mjs';

const absent = (code) => Object.assign(new Error(code), { stdout: JSON.stringify({ error: { code } }) });
function capture(options = {}) {
  const { borrowed, fail, closeError } = options;
  const calls = [];
  const context = {
    env: borrowed ? { AGENT_DEVICE_SESSION: 'user' } : {},
    preflight: (serial) => assert.equal(serial, 'emulator-5554'),
    execute: (args, { env }) => {
      calls.push({ args, env });
      if (args[0] === 'close') {
        if (closeError) throw closeError;
        return '';
      }
      if ('fail' in options) throw fail;
      return JSON.stringify({ data: { nodes: [1, 2] } });
    }
  };
  return { calls, run: () => withAndroidGestures('emulator-5554', async ({ snapshot }) => snapshot(), context) };
}

test('private gestures attach once to the foreground without launching an app or changing the keyboard', async () => {
  const { calls, run } = capture({ closeError: absent('SESSION_NOT_FOUND') });
  assert.deepEqual(await run(), [1, 2]);
  await run();
  assert.deepEqual(
    calls.map((c) => c.args[0]),
    ['open', 'snapshot', 'close', 'open', 'snapshot', 'close']
  );
  const names = calls.map(({ args }) => args[args.indexOf('--session') + 1]);
  assert.deepEqual(names, [names[0], names[0], names[0], names[3], names[3], names[3]]);
  assert.notEqual(names[0], names[3]);
  assert.deepEqual(calls[0].args, [
    'open',
    '--no-test-ime',
    '--no-record',
    '--json',
    '--session',
    names[0],
    '--platform',
    'android',
    '--serial',
    'emulator-5554'
  ]);
});

test('a stateless wait before pressing a control must not lose the private session', async () => {
  let active;
  const calls = [];
  await withAndroidGestures(
    'test',
    ({ run }) => {
      run('wait', 'id="main-tab-feed"', '5000');
      run('press', 'id="feed-source-v2ex"');
    },
    {
      preflight() {},
      env: {},
      execute(args) {
        const session = args[args.indexOf('--session') + 1];
        calls.push(args[0]);
        if (args[0] === 'open') active = session;
        if (args[0] === 'press' && active !== session) throw absent('SESSION_NOT_FOUND');
        if (args[0] === 'close' && active === session) active = undefined;
      }
    }
  );
  assert.deepEqual(calls, ['open', 'wait', 'press', 'close']);
  assert.equal(active, undefined);
});

test('a proof launching its own app does not first attach to the previous foreground', async () => {
  const calls = [];
  await withAndroidGestures(
    'test',
    ({ run }) => {
      run('open', 'app.test', '--no-test-ime');
      run('wait', 'id=ready', '5000');
    },
    { preflight() {}, env: {}, execute: (args) => calls.push(args[0]) }
  );
  assert.deepEqual(calls, ['open', 'wait', 'close']);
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

test('first-command failure still closes a private session and preserves both errors', async () => {
  const cleanup = Error('cleanup');
  const { calls, run } = capture({ fail: undefined, closeError: cleanup });
  await assert.rejects(run(), (error) => {
    assert.deepEqual(error.errors, [undefined, cleanup]);
    return true;
  });
  assert.deepEqual(
    calls.map(({ args }) => args[0]),
    ['open', 'close']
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
