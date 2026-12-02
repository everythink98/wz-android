import path from 'node:path';

/** @typedef {{ ANDROID_HOME?: string, ANDROID_SDK_ROOT?: string }} AndroidSdkEnvironment */

/** @param {AndroidSdkEnvironment} env */
export function androidSdkRoot(env = process.env) {
  return env.ANDROID_HOME || env.ANDROID_SDK_ROOT;
}

/** @param {AndroidSdkEnvironment} env */
export function androidAdbPath(env = process.env) {
  const sdk = androidSdkRoot(env);
  if (!sdk) throw new Error('Set ANDROID_HOME or ANDROID_SDK_ROOT for Android device capture.');
  return path.join(sdk, 'platform-tools', process.platform === 'win32' ? 'adb.exe' : 'adb');
}
