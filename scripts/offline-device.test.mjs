import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { apkDigest, withCandidate } from './android-artifact.mjs';
import { projectRootFromScript, readAndroidAppConfig } from './adb-runtime.mjs';
import { assertOfflineApk, checkGuestRow, installOffline, requireOfflineFocus } from './offline-device.mjs';
import { offlinePackage } from './device-proof-build.mjs';

test('an old read marker cannot substitute for opening a fresh guest topic', () => {
  const read = [{ identifier: 'feed-topic-first', label: 'V2EX latest，已读，neo' }];
  assert.throws(() => checkGuestRow(read, '未读'), /未读/);
  checkGuestRow(read, '已读');
});

test('changing the original after preflight does not change the bytes sent to Android', () => {
  const root = projectRootFromScript(import.meta.url);
  const sha = apkDigest(import.meta.filename);
  let copy;
  withCandidate(root, import.meta.filename, sha, (original) => {
    withCandidate(root, original, sha, (candidate) => {
      copy = candidate;
      writeFileSync(original, 'changed build output');
      assert.equal(apkDigest(candidate), sha);
    });
    assert.throws(() => withCandidate(root, original, sha, assert.fail), /验收前 APK 已变化/);
  });
  assert.equal(existsSync(copy), false);
});

test('only the verified launcher can receive gestures, even across a foreground change', () => {
  const line = 'topResumedActivity=ActivityRecord{uuid u0 com.wz.reader.e2e/com.wz.reader.MainActivity t3}';
  requireOfflineFocus(() => line);
  for (const bad of ['', line.replace('.e2e', ''), line.replace('MainActivity', 'Other'), line + '\n' + line])
    assert.throws(() => requireOfflineFocus(() => bad), /前台/);
});

test('the installed launcher must be offline and independent of account callbacks', () => {
  const { versionName, versionCode } = readAndroidAppConfig(projectRootFromScript(import.meta.url));
  const badge = `package: name='com.wz.reader.e2e' versionCode='${versionCode}' versionName='${versionName}'
launchable-activity: name='com.wz.reader.MainActivity'`;
  const xml =
    'E: manifest\n  A: package="com.wz.reader.e2e"\n  E: queries\n    E: intent\n      A: android:name="android.intent.action.VIEW"\n  E: application\n    E: activity';
  assertOfflineApk(badge, xml);
  for (const invalid of [
    'android.permission.INTERNET',
    'android.intent.action.VIEW',
    'android:sharedUserId',
    'android:scheme'
  ])
    assert.throws(() => assertOfflineApk(badge, xml + '\n      A: ' + invalid));
  for (const invalid of [
    badge.replace('.e2e', ''),
    badge.replace('MainActivity', 'Login'),
    badge.replace(versionName, '0.0.0'),
    badge.replace(String(versionCode), String(versionCode - 1)),
    badge.replace(String(versionCode), String(versionCode + 1)),
    badge + "\nuses-permission: name='android.permission.INTERNET'"
  ])
    assert.throws(() => assertOfflineApk(invalid, xml));
  assert.throws(() => assertOfflineApk(badge, 'com.wz.reader.e2e'));
});

test('first installation requires the primary emulator and explicit consent, even if its serial is reused', () => {
  const commands = [];
  let avd = 'WZ_Pixel_API_35';
  const adb = (...args) => {
    if (args[0] === 'install') commands.push(args);
    return (
      {
        name: `${avd}\r\r\nOK\r\r\n`,
        'ro.build.version.sdk': '35',
        'com.wz.reader':
          args[2] === 'path'
            ? 'package:/data/app/reader/base.apk'
            : 'appId=10123\nfirstInstallTime=2026-01-01\nUser 0: installed=true',
        '/data/app/reader/base.apk': 'a'.repeat(64),
        '-u': 'package:android\npackage:com.wz.reader'
      }[args.at(-1)] ?? ''
    );
  };
  const options = {
    serial: 'emulator-5554',
    adb,
    apk: { path: 'offline.apk', sha256: 'b'.repeat(64) },
    firstInstall: true,
    install: ({ pkg, install }) => {
      assert.equal(pkg, offlinePackage);
      install();
      return { uid: '10124' };
    }
  };
  assert.throws(() => installOffline({ ...options, firstInstall: false }), /首次安装/);
  assert.throws(
    () =>
      installOffline({
        ...options,
        install: (params) => {
          avd = 'another';
          return options.install(params);
        }
      }),
    /主模拟器/
  );
  assert.deepEqual(commands, []);
  avd = 'WZ_Pixel_API_35';
  installOffline(options);
  assert.deepEqual(commands, [['install', '-r', 'offline.apk']]);
});
