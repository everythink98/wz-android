import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { apkDigest, withCandidate } from '../../scripts/android-artifact.mjs';
import {
  assertSameInstalledApk,
  installDeviceApk,
  readInstalledDeviceApk,
  readIsolatedDeviceApk
} from '../../scripts/device-apk-install.mjs';
import { runProofCleanup } from '../../scripts/proof-cleanup.mjs';
import { unsignedReleaseChildEnv } from '../../scripts/release-environment.mjs';

const root = path.resolve(import.meta.dirname, '../..');
const pkg = 'com.wz.reader.trustprobe';

export async function checkCertificateProbe({ adb, apk, digest, foreign, identities, inspectApk, pause = wait }) {
  const previous = readIsolatedDeviceApk(adb, pkg);
  const gateway = foreign && readInstalledDeviceApk(adb, 'com.wz.reader.gatewayprobe.dual', '前');
  const current = withCandidate(root, apk, digest, (candidate) =>
    installDeviceApk({
      adb,
      pkg,
      apk: candidate,
      candidateSha256: digest,
      expected: previous,
      allowNew: previous === null,
      inspectApk,
      install: () => assert.match(adb('install', '-r', candidate), /Success/)
    })
  );
  if (gateway) assert(gateway.uid !== current.uid, 'Expected an independent gateway probe installation');
  let failure;
  try {
    let returning = Boolean(previous);
    for (const scenario of ['valid', 'wrong-host', 'no-client', 'revoked', 'valid']) {
      adb('shell', 'am', 'force-stop', pkg);
      adb('shell', 'am', 'start', '-W', '-n', pkg + '/.MainActivity', '--es', 'case', scenario);
      const pid = adb('shell', 'pidof', pkg);
      assert(/^\d+$/.test(pid));
      const valid = scenario === 'valid';
      let verified = false;
      for (let i = 0; i < 30; i++) {
        await pause(300);
        const events = adb('logcat', '--pid=' + pid, '-d', '-s', 'WzCertificateProof:I', '*:S');
        assert(!events.includes('FAIL'), 'Certificate probe failed: ' + scenario);
        if (valid) {
          const received = events.includes('mutual-tls-received case=' + scenario);
          const loaded = events.includes('page-finished case=' + scenario + ' title=device-certificate-ok');
          assert(!events.includes('ssl-rejected'), 'Unexpected certificate rejection');
          if (!received || !loaded || !events.includes('client-challenge matched=true')) continue;
        } else {
          assert(!/mutual-tls-received|title=device-certificate-ok/.test(events), 'Unexpected HTTP receipt or page');
          const webError =
            events.includes('ssl-rejected case=' + scenario) || events.includes('web-error case=' + scenario);
          if (!webError || !events.includes('handshake-rejected case=' + scenario)) continue;
          if (scenario === 'no-client' && !events.includes('client-challenge matched=false')) continue;
        }
        if (!events.includes('native-rejected-local') || !events.includes('identity-stable returning=' + returning))
          continue;
        verified = true;
        break;
      }
      assert(verified, 'Missing certificate evidence: ' + scenario);
      returning = true;
      console.log(scenario, 'passed');
    }
    if (foreign) {
      adb('shell', 'am', 'force-stop', pkg);
      adb('shell', 'am', 'start', '-W', '-n', pkg + '/.MainActivity', '--es', 'case', 'foreign');
      const pid = adb('shell', 'pidof', pkg);
      assert(/^\d+$/.test(pid));
      let events;
      for (let i = 0; i < 40; i++) {
        await pause(300);
        events = adb('logcat', '--pid=' + pid, '-d', '-s', 'WzCertificateProof:I', '*:S');
        if (/FAIL|mutual-tls-received/.test(events)) break;
        if (events.includes('foreign-offered') && events.includes('foreign-certificate-rejected')) break;
      }
      assert(!/FAIL|mutual-tls-received/.test(events), 'Foreign client received HTTP or the fixture failed');
      assert(
        events.includes('foreign-offered') && events.includes('foreign-certificate-rejected'),
        'Missing foreign certificate rejection'
      );
      console.log('foreign installation rejected before HTTP');
    }
    const state = adb('shell', 'run-as', pkg, 'cat', 'shared_prefs/MainActivity.xml');
    const fingerprint = state.match(/name="public-key">([^<]+)</)?.[1];
    assert(fingerprint && !identities.has(fingerprint), 'Unexpected shared signing identity');
    identities.add(fingerprint);
  } catch (error) {
    failure = { error };
    throw error;
  } finally {
    runProofCleanup(failure, 'Certificate proof and cleanup failed', [
      () => {
        assertSameInstalledApk(readInstalledDeviceApk(adb, pkg, '后'), current, pkg);
        adb('shell', 'am', 'force-stop', pkg);
      }
    ]);
  }
}

if (import.meta.main) {
  const [directory, ...devices] = process.argv.slice(2);
  const foreign = devices[0] === '--foreign';
  if (foreign) devices.shift();
  assert(directory && devices.length, 'Expected build directory and device serials');
  const apk = path.join(directory, 'build/outputs/apk/debug/certificate-trust-proof-debug.apk');
  const digest = apkDigest(apk);
  const identities = new Set();
  const env = unsignedReleaseChildEnv(process.env, {});
  for (const serial of devices) {
    const adb = (...args) => execFileSync('adb', ['-s', serial, ...args], { encoding: 'utf8', env }).trim();
    await checkCertificateProbe({ adb, apk, digest, foreign, identities });
  }
  console.log(devices.length, 'independent installation(s) verified');
}
