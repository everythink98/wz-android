import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveAndroidDevice, resolveLoggedOutDevice, runDeviceReplay } from './run-device-replay.mjs';

const scriptPath = fileURLToPath(import.meta.url);
const rootDir = path.resolve(path.dirname(scriptPath), '..');

// Re-export the shared WZ_ANDROID_LOGGED_OUT_DEVICE isolation guard for direct tests and CLI entry.
export { resolveLoggedOutDevice };

export async function runLoggedOutDeviceReplay() {
  const device = resolveLoggedOutDevice(process.env, resolveAndroidDevice);
  await runDeviceReplay({
    selectedDevice: device.id,
    device,
    replayDirectory: path.join(rootDir, 'tests', 'device-logged-out')
  });
}

if (import.meta.main) {
  runLoggedOutDeviceReplay().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
