import assert from 'node:assert/strict';
import { unsignedReleaseChildEnv } from './release-environment.mjs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { prepareDeviceEvidence, withAndroidGestures } from './agent-device-runtime.mjs';

export function withScrollBoundarySession(action) {
  const args = process.argv.slice(2);
  const sessionName = args.length === 2 ? args[0] : undefined;
  const output = args.at(-1);
  const serial = process.env.ANDROID_SERIAL;
  const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT;
  assert(args.length <= 2 && output && serial && sdk, 'Pass [session] output and set ANDROID_SERIAL/ANDROID_HOME.');
  const evidence = path.resolve(output);
  prepareDeviceEvidence(evidence);
  const adb = (...args) =>
    execFileSync(path.join(sdk, 'platform-tools/adb'), ['-s', serial, ...args], {
      env: unsignedReleaseChildEnv(process.env, {}),
      encoding: 'utf8'
    });
  return withAndroidGestures(serial, ({ run: device }) => action({ sdk, serial, evidence, adb, device }), {
    sessionName
  });
}

export function compileTouchTrace(sdk, evidence) {
  const java = (name) => (process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME, 'bin', name) : name);
  const androidJar = path.join(sdk, 'platforms/android-35/android.jar');
  const env = unsignedReleaseChildEnv(process.env, {});
  execFileSync(java('javac'), ['-cp', androidJar, '-d', evidence, 'tests/device/TouchTrace.java'], { env });
  execFileSync(
    java('java'),
    [
      '-cp',
      path.join(sdk, 'build-tools/36.0.0/lib/d8.jar'),
      'com.android.tools.r8.D8',
      '--lib',
      androidJar,
      '--output',
      path.join(evidence, 'touch.jar'),
      path.join(evidence, 'TouchTrace.class')
    ],
    { env }
  );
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
