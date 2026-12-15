import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

export const readAndroidSdkVersion = (serial, { timeout } = {}) =>
  Number(
    execFileSync('adb', ['-s', serial, 'shell', 'getprop', 'ro.build.version.sdk'], {
      encoding: 'utf8',
      ...(timeout ? { timeout, stdio: ['ignore', 'pipe', 'pipe'] } : {})
    }).trim()
  );

export async function pollDeviceProofReceipt(adb, pkg, cacheFile, token, timeoutMs, pollMs, timeoutMessage, onReceipt) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let receipt;
    try {
      receipt = JSON.parse(adb('shell', 'run-as', pkg, 'cat', cacheFile));
    } catch {}
    if (receipt?.token === token) {
      const outcome = await onReceipt(receipt);
      if (outcome !== undefined) return outcome;
    }
    await delay(pollMs);
  }
  throw new Error(timeoutMessage);
}
