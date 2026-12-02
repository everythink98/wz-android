import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { readInstalledDeviceApk, readIsolatedDeviceApk } from './device-apk-install.mjs';
import {
  androidInstrumentationCases,
  beginNativeTestReportRun,
  nativeTestTasks,
  nativeUnitTestCases,
  verifyNativeTestReports
} from './native-test-plan.mjs';
import { selectConnectedProofDevice } from './isolated-proof-avd.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const mode = process.argv[2];
if (mode !== 'unit' && mode !== 'instrumented') {
  throw new Error('Usage: node scripts/run-forum-selection-native-tests.mjs <unit|instrumented>');
}

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const androidRoot = path.join(projectRoot, 'android');
const moduleBuild = path.join(projectRoot, 'modules/forum-content-selection/android/build');
const gradleWrapper = path.join(androidRoot, process.platform === 'win32' ? 'gradlew.bat' : 'gradlew');
if (!existsSync(gradleWrapper)) {
  throw new Error('Missing generated Android project. Run `npx expo prebuild --platform android` first.');
}

const gradleArgs = [
  mode === 'unit' ? ':forum-content-selection:testDebugUnitTest' : ':forum-content-selection:connectedDebugAndroidTest',
  '--rerun',
  '--no-daemon'
];
const childEnvironment = { ...process.env };
let verifyDevice;

if (mode === 'instrumented') {
  const adb = (...args) => execFileSync('adb', args, { encoding: 'utf8' });
  const device = selectConnectedProofDevice(
    adb('devices'),
    (serial) => adb('-s', serial, 'emu', 'avd', 'name'),
    'WZ_ForumSelection_Test_API35',
    process.env.ANDROID_SERIAL
  );
  const onDevice = (...args) => adb('-s', device.serial, ...args);
  if (onDevice('shell', 'getprop', 'ro.build.version.sdk').trim() !== '35')
    throw new Error(`Expected Android API 35 on ${device.avd}`);
  const testPackage = 'expo.modules.forumcontentselection.test';
  const readerPackage = 'com.wz.reader';
  const beforeTest = readInstalledDeviceApk(onDevice, testPackage, '前');
  const beforeReader = readIsolatedDeviceApk(onDevice, readerPackage);
  childEnvironment.ANDROID_SERIAL = device.serial;
  gradleArgs.push(
    '-PreactNativeArchitectures=x86_64',
    '-Pandroid.experimental.testOptions.uninstallIncompatibleApks=false',
    '-Pandroid.injected.androidTest.leaveApksInstalledAfterRun=true'
  );
  verifyDevice = (succeeded) => {
    const afterTest = readInstalledDeviceApk(onDevice, testPackage, '后');
    if (afterTest.uid !== beforeTest.uid || afterTest.firstInstallTime !== beforeTest.firstInstallTime)
      throw new Error(
        `Installation identity changed for ${testPackage} (UID / firstInstallTime); device changes frozen`
      );
    const afterReader = readIsolatedDeviceApk(onDevice, readerPackage);
    if (
      afterReader?.uid !== beforeReader?.uid ||
      afterReader?.firstInstallTime !== beforeReader?.firstInstallTime ||
      afterReader?.apkSha256 !== beforeReader?.apkSha256
    )
      throw new Error(`Installation identity changed for ${readerPackage}; device changes frozen`);
    if (succeeded || afterTest.apkSha256 !== beforeTest.apkSha256) {
      const apk = path.join(moduleBuild, 'outputs/apk/androidTest/debug/forum-content-selection-debug-androidTest.apk');
      const expectedHash = createHash('sha256').update(readFileSync(apk)).digest('hex');
      if (afterTest.apkSha256 !== expectedHash)
        throw new Error(`Installed ${testPackage} does not match the instrumentation APK; device changes frozen`);
    }
  };
}

const resultsRoot = path.join(
  moduleBuild,
  ...(mode === 'unit'
    ? ['test-results', 'testDebugUnitTest']
    : ['outputs', 'androidTest-results', 'connected', 'debug'])
);
const expected =
  mode === 'unit'
    ? nativeUnitTestCases(projectRoot, nativeTestTasks[':forum-content-selection:testDebugUnitTest'])
    : androidInstrumentationCases(
        path.join(projectRoot, 'modules/forum-content-selection/android/src/androidTest/java')
      );
const reportRun = beginNativeTestReportRun(resultsRoot);
let result;
try {
  result = spawnSync(gradleWrapper, gradleArgs, {
    cwd: androidRoot,
    env: childEnvironment,
    shell: process.platform === 'win32',
    stdio: 'inherit'
  });
} finally {
  verifyDevice?.(result?.status === 0);
}
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status ?? 1);

const count = verifyNativeTestReports(resultsRoot, reportRun, expected, { exactCases: true });
console.log(`Forum selection ${mode}: ${count} tests`);
