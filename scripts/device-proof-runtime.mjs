import { execFileSync } from 'node:child_process';
import { unsignedReleaseChildEnv } from './release-environment.mjs';
import { setTimeout as delay } from 'node:timers/promises';

export const readAndroidSdkVersion = (serial, { timeout } = {}) =>
  Number(
    execFileSync('adb', ['-s', serial, 'shell', 'getprop', 'ro.build.version.sdk'], {
      env: unsignedReleaseChildEnv(process.env, {}),
      encoding: 'utf8',
      ...(timeout ? { timeout, stdio: ['ignore', 'pipe', 'pipe'] } : {})
    }).trim()
  );

export function readDeviceProofReceipt(read, overflowMessage = 'Device proof receipt exceeded the output limit') {
  let text;
  try {
    text = String(read());
  } catch (error) {
    if (error?.code === 'ENOBUFS' || error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')
      throw new Error(overflowMessage);
    // Only the receipt itself may be missing. A missing adb executable is a transport failure.
    if (
      (error?.code === 'ENOENT' && !error.syscall) ||
      /^cat: .+: No such file or directory\s*$/mu.test(String(error?.stderr || error?.message))
    )
      return null;
    throw new Error('BLOCKED_BY_ENV: cannot read the device proof receipt through adb run-as');
  }
  let receipt;
  try {
    receipt = JSON.parse(text);
  } catch (error) {
    // An interrupted write can end even after a complete nested object. Reject errors before EOF.
    const position = / at position (\d+)\b/u.exec(error.message);
    if (error.message === 'Unexpected end of JSON input' || (position && Number(position[1]) === text.length))
      return null;
    throw new Error('Invalid device proof receipt');
  }
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt))
    throw new Error('Invalid device proof receipt');
  return receipt;
}

export async function pollDeviceProofReceipt(adb, pkg, cacheFile, token, timeoutMs, pollMs, timeoutMessage, onReceipt) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const receipt = readDeviceProofReceipt(() => adb('shell', 'run-as', pkg, 'cat', cacheFile));
    if (receipt?.token === token) {
      const outcome = await onReceipt(receipt);
      if (outcome !== undefined) return outcome;
    }
    await delay(pollMs);
  }
  throw new Error(timeoutMessage);
}
