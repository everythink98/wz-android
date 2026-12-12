import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { prepareDeviceEvidence, runAgentDevice } from './agent-device-runtime.mjs';

export function prepareScrollBoundarySession() {
  const [session, output] = process.argv.slice(2);
  const serial = process.env.ANDROID_SERIAL;
  const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT;
  assert(session && output && serial && sdk, 'Pass session/output and set ANDROID_SERIAL/ANDROID_HOME.');
  const evidence = path.resolve(output);
  prepareDeviceEvidence(evidence);
  const adb = (...args) =>
    execFileSync(path.join(sdk, 'platform-tools/adb'), ['-s', serial, ...args], { encoding: 'utf8' });
  const device = (...args) =>
    runAgentDevice([...args, '--session', session, '--platform', 'android', '--serial', serial], {
      capture: true,
      echoCapture: false,
      timeout: 30000
    });
  return { sdk, serial, evidence, adb, device };
}

export function compileTouchTrace(sdk, evidence) {
  const java = (name) => (process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME, 'bin', name) : name);
  const androidJar = path.join(sdk, 'platforms/android-35/android.jar');
  execFileSync(java('javac'), ['-cp', androidJar, '-d', evidence, 'tests/device/TouchTrace.java']);
  execFileSync(java('java'), [
    '-cp',
    path.join(sdk, 'build-tools/36.0.0/lib/d8.jar'),
    'com.android.tools.r8.D8',
    '--lib',
    androidJar,
    '--output',
    path.join(evidence, 'touch.jar'),
    path.join(evidence, 'TouchTrace.class')
  ]);
}

export function touchTraceTimes(delivered, points, driftMessage, countMessage) {
  const timestamps = delivered
    .toString()
    .trim()
    .split(';')
    .filter(Boolean)
    .map((point) => point.split(',').map(Number));
  const actualTimes = timestamps.map(([time]) => time);
  assert.equal(actualTimes.length, points.length, countMessage);
  assert.deepEqual(
    timestamps.map(([, , sampleTime]) => sampleTime),
    points.map(([time]) => time),
    'Injected sample timestamps must preserve the requested trajectory.'
  );
  assert(
    actualTimes.every((time, index) => Math.abs(time - points[index][0]) <= 50),
    driftMessage
  );
  return actualTimes;
}
