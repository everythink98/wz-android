import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkCertificateProbe } from '../../dev/certificate-trust-proof/check.mjs';
import { apkDigest } from '../../scripts/android-artifact.mjs';

const pkg = 'com.wz.reader.trustprobe';
const apk = import.meta.filename;
const digest = apkDigest(apk);
const identity = 'appId=10001\nfirstInstallTime=original\nUser 0: installed=true';

function certificateFixture({ retained = true, before = identity, after = identity, final = identity, sample } = {}) {
  let installed = false;
  let finished = false;
  let scenario;
  let round;
  let returning;
  let nextReturning = retained;
  const mutations = [];
  const identities = new Set();
  const adb = (...args) => {
    const command = args.join(' ');
    if (command === 'shell pm list packages -u') {
      return retained ? 'package:android\npackage:' + pkg : 'package:android';
    }
    if (command === 'shell dumpsys package ' + pkg) return finished ? final : installed ? after : before;
    if (command === 'shell pm path ' + pkg) return 'package:/data/app/probe/base.apk';
    if (command === 'shell sha256sum /data/app/probe/base.apk') return digest;
    if (args[0] === 'pull') return '';
    if (args[0] === 'install') {
      mutations.push('install');
      assert.equal(args[1], '-r');
      assert.notEqual(args[2], apk);
      assert.equal(apkDigest(args[2]), digest);
      installed = true;
      return 'Success';
    }
    if (args[1] === 'am') {
      mutations.push(args[2]);
      if (args[2] === 'start') {
        scenario = args.at(-1);
        round = 0;
        returning = nextReturning;
        nextReturning = true;
      }
      return '';
    }
    if (args[1] === 'pidof') return '1234';
    if (args[0] === 'logcat') {
      const status = 'native-rejected-local identity-stable returning=' + returning;
      const event =
        scenario === 'valid'
          ? 'page-finished case=valid title=device-certificate-ok mutual-tls-received case=valid client-challenge matched=true'
          : 'web-error case=' + scenario + ' client-challenge matched=false handshake-rejected case=' + scenario;
      return status + ' ' + (sample ? sample(scenario, ++round, event) : event);
    }
    if (args[1] === 'run-as') {
      finished = true;
      mutations.push('read-proof');
      return '<string name="public-key">fixture</string>';
    }
    assert.fail(command);
  };
  const inspectApk = () => ({ package: pkg, versionCode: 1, certificate: 'test', apkSha256: digest });
  return {
    mutations,
    identities,
    run: (extra = {}) =>
      checkCertificateProbe({ adb, apk, digest, identities, inspectApk, pause: async () => {}, ...extra })
  };
}

test('certificate probe allows a confirmed first installation and a verified replacement', async () => {
  for (const retained of [false, true]) {
    const fixture = certificateFixture({ retained });
    await fixture.run();
    assert.equal(fixture.mutations[0], 'install');
    assert.deepEqual(fixture.mutations.slice(-2), ['read-proof', 'force-stop']);
    assert.deepEqual([...fixture.identities], ['fixture']);
  }
});

test('certificate rejection waits for the independent handshake and web events in either order', async () => {
  const fixture = certificateFixture({
    sample(scenario, round, events) {
      if (round > 1) return events;
      if (scenario === 'wrong-host') return 'web-error case=wrong-host';
      if (scenario === 'no-client') return 'handshake-rejected case=no-client client-challenge matched=false';
      return events;
    }
  });
  await fixture.run();
  assert.deepEqual([...fixture.identities], ['fixture']);
});

test('certificate rejection requires both sides of the same trial and no HTTP receipt', async () => {
  for (const partial of [
    'web-error case=wrong-host',
    'handshake-rejected case=wrong-host',
    'web-error case=wrong-host handshake-rejected case=no-client',
    'web-error case=wrong-host handshake-rejected case=wrong-host mutual-tls-received case=wrong-host',
    'web-error case=wrong-host handshake-rejected case=wrong-host FAIL http-response'
  ]) {
    const fixture = certificateFixture({
      sample: (scenario, _round, events) => (scenario === 'wrong-host' ? partial : events)
    });
    await assert.rejects(fixture.run());
    assert.equal(fixture.mutations.at(-1), 'force-stop');
    assert.equal(fixture.identities.size, 0);
  }
});

test('an incomplete retained identity never permits an initial install', async () => {
  const fixture = certificateFixture({ before: 'appId=10001\nUser 0: installed=true' });
  await assert.rejects(fixture.run(), /firstInstallTime/);
  assert.deepEqual(fixture.mutations, []);
});

test('certificate probe rejects a different package or changed candidate before installation', async () => {
  const fixture = certificateFixture({ retained: false });
  const inspectApk = () => ({ package: 'com.example.other', apkSha256: digest });
  await assert.rejects(fixture.run({ inspectApk }), /package mismatch/);
  await assert.rejects(fixture.run({ digest: '0'.repeat(64) }), /APK 已变化/);
  assert.deepEqual(fixture.mutations, []);
});

test('certificate probe freezes device operations after installation or final identity drift', async () => {
  const replaced = certificateFixture({ after: identity.replace('10001', '10002') });
  await assert.rejects(replaced.run(), /identity changed/);
  assert.deepEqual(replaced.mutations, ['install']);
  const changed = certificateFixture({ final: identity.replace('original', 'new') });
  await assert.rejects(changed.run(), /identity changed/);
  assert.equal(changed.mutations.at(-1), 'read-proof');
});
