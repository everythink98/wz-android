import { proofTestPackage } from './isolated-proof-avd.mjs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseInstalledBaseApkPath, parseRetainedInstallation } from './adb-runtime.mjs';
import { withCandidate } from './android-artifact.mjs';
import { aapt2FromApkSigner, deviceApkSignerSha256, findApkSignerJar, parseApkBadging } from './device-apk-signer.mjs';
import { unsignedReleaseChildEnv } from './release-environment.mjs';

export function inspectDeviceApk(apk, signer = findApkSignerJar()) {
  if (!signer) throw new Error('Android apksigner unavailable');
  const badging = execFileSync(aapt2FromApkSigner(signer), ['dump', 'badging', apk], {
    env: unsignedReleaseChildEnv(process.env, {}),
    encoding: 'utf8',
    windowsHide: true
  });
  const metadata = parseApkBadging(badging);
  const certificate = deviceApkSignerSha256(signer, apk);
  // AGP omits versionCode in the instrumentation manifest. PackageManager treats it as 0.
  if (
    !metadata ||
    !Number.isSafeInteger(metadata.versionCode) ||
    (metadata.versionCode === 0 && metadata.package !== proofTestPackage) ||
    !certificate
  )
    throw new Error('Missing APK package, versionCode or signer; installation frozen');
  return {
    package: metadata.package,
    versionCode: metadata.versionCode,
    ...(metadata.versionName ? { versionName: metadata.versionName } : {}),
    certificate,
    apkSha256: createHash('sha256').update(readFileSync(apk)).digest('hex')
  };
}

export function readInstalledDeviceApk(adb, pkg, phase = '') {
  let dump = '';
  try {
    dump = adb('shell', 'dumpsys', 'package', pkg);
  } catch {
    // Avoid attaching dumpsys output to errors returned by the proof runners.
  }
  const { uid, firstInstallTime } = parseRetainedInstallation(dump, pkg, phase);
  const apkPath = parseInstalledBaseApkPath(adb('shell', 'pm', 'path', pkg));
  const apkSha256 = adb('shell', 'sha256sum', apkPath).trim().split(/\s/u)[0];
  if (!/^[a-f0-9]{64}$/u.test(apkSha256)) throw new Error('Missing installed APK SHA-256; device changes frozen');
  return { uid, firstInstallTime, apkPath, apkSha256 };
}

function installationChange(reason, pkg) {
  return new Error(`${reason}${pkg ? ` (${pkg})` : ''}; device changes frozen`);
}

export function assertRetainedInstallation(actual, expected, pkg = '') {
  if (actual.firstInstallTime !== expected.firstInstallTime || actual.uid !== expected.uid)
    throw installationChange('BLOCKED_BY_ENV：Installation identity changed (UID / firstInstallTime)', pkg);
}

export function assertSameInstalledApk(actual, expected, pkg = '') {
  if (!expected) {
    if (actual) throw installationChange('A new installation appeared', pkg);
    return;
  }
  if (!actual) throw installationChange('Expected installation disappeared', pkg);
  assertRetainedInstallation(actual, expected, pkg);
  if (actual.apkSha256 !== expected.apkSha256) throw installationChange('Installed APK SHA-256 mismatch', pkg);
}

// A batch must also stop when the next identity cannot be read, even if the last case passed.
export function recheckInstalledDeviceApk(adb, pkg, expected) {
  try {
    const current = readInstalledDeviceApk(adb, pkg);
    assertSameInstalledApk(current, expected, pkg);
    return current;
  } catch (cause) {
    throw new Error(
      `BLOCKED_BY_ENV：Installation identity changed or unavailable (UID / firstInstallTime / APK SHA-256) for ${pkg}`,
      { cause }
    );
  }
}

export function readIsolatedDeviceApk(adb, pkg) {
  const packages = adb('shell', 'pm', 'list', 'packages', '-u')
    .trim()
    .split(/[\r\n]+/u);
  if (!packages.includes('package:android') || packages.some((name) => !/^package:[\w.]+$/u.test(name)))
    throw new Error('Unknown package installation state');
  return packages.includes(`package:${pkg}`) ? readInstalledDeviceApk(adb, pkg, '前') : null;
}

/**
 * Only dedicated instrumentation devices admit an initial install. A package with retained data
 * is still known to PackageManager and must pass the ordinary replacement checks.
 * @param {{
 *   adb: (...args: string[]) => string, pkg: string, apk: string, candidateSha256?: string, previousApk?: string,
 *   targetVersion?: {versionCode: number, versionName: string},
 *   expected?: Pick<ReturnType<typeof readInstalledDeviceApk>, 'uid' | 'firstInstallTime' | 'apkSha256'> | null,
 *   allowNew?: boolean, inspectApk?: typeof inspectDeviceApk, install?: () => unknown
 * }} options
 */
export function installDeviceApk({
  adb,
  pkg,
  apk,
  candidateSha256,
  targetVersion,
  previousApk,
  expected,
  allowNew = false,
  inspectApk = inspectDeviceApk,
  install = () => adb('install', '-r', apk)
}) {
  const readBeforeInstall = () => (allowNew ? readIsolatedDeviceApk(adb, pkg) : readInstalledDeviceApk(adb, pkg, '前'));
  const before = readBeforeInstall();
  if (expected !== undefined) assertSameInstalledApk(before, expected);
  const candidate = inspectApk(apk);
  if (candidateSha256 !== undefined && candidate.apkSha256 !== candidateSha256)
    throw new Error('BLOCKED_BY_ENV 验收前 APK 已变化');
  if (candidate.package !== pkg) throw new Error('APK package mismatch; installation frozen');
  if (
    targetVersion &&
    (candidate.versionCode !== targetVersion.versionCode || candidate.versionName !== targetVersion.versionName)
  )
    throw new Error('BLOCKED_BY_ENV 验收包版本与当前应用不符');
  if (before) {
    const scratch = previousApk ? undefined : mkdtempSync(path.join(os.tmpdir(), 'wz-device-apk-'));
    try {
      const copy = previousApk ?? path.join(scratch, 'previous.apk');
      adb('pull', before.apkPath, copy);
      const previous = inspectApk(copy);
      if (previous.apkSha256 !== before.apkSha256) throw new Error('Installed APK changed during preflight');
      if (previous.package !== pkg || candidate.versionCode < previous.versionCode)
        throw new Error('APK package mismatch or downgrade; installation frozen');
      if (previous.certificate !== candidate.certificate) throw new Error('APK signer mismatch; installation frozen');
    } finally {
      if (scratch) rmSync(scratch, { recursive: true, force: true });
    }
  }
  assertSameInstalledApk(readBeforeInstall(), before);
  try {
    install();
  } catch (error) {
    if (before) {
      const after = readInstalledDeviceApk(adb, pkg, '后');
      assertSameInstalledApk(after, before);
    }
    throw new Error(`BLOCKED_BY_ENV：覆盖安装失败。${error instanceof Error ? ` ${error.message}` : ''}`, {
      cause: error
    });
  }
  const after = readInstalledDeviceApk(adb, pkg, '后');
  assertSameInstalledApk(after, { ...(before ?? after), apkSha256: candidate.apkSha256 });
  return { ...after, certificate: candidate.certificate };
}

/**
 * Bind the preflight build receipt, signer inspection and device install to one APK.
 * @param {string} root
 * @param {{ sha256: string }} artifact
 * @param {Omit<Parameters<typeof installDeviceApk>[0], 'candidateSha256' | 'install'>} options
 */
export function installCheckedDeviceApk(root, artifact, options) {
  const { sha256 } = artifact;
  return withCandidate(root, options.apk, sha256, (apk) =>
    installDeviceApk({ ...options, apk, candidateSha256: sha256 })
  );
}
