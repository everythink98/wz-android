import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runDeviceReplay } from './run-device-replay.mjs';

const scriptPath = fileURLToPath(import.meta.url);
const rootDir = path.resolve(path.dirname(scriptPath), '..');

export { resolveLoggedOutDevice } from './run-device-replay.mjs';
export async function runLoggedOutDeviceReplay() {
  await runDeviceReplay({
    replayDirectory: path.join(rootDir, 'tests', 'device-logged-out')
  });
}

if (import.meta.main) {
  runLoggedOutDeviceReplay().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
