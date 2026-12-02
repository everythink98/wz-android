import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import pngjs from 'pngjs';

export function captureDeviceScreenshot(serial, evidence, name) {
  // A 4K RGBA frame is about 34 MiB before PNG encoding.
  const bytes = execFileSync('adb', ['-s', serial, 'exec-out', 'screencap', '-p'], {
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true
  });
  const image = pngjs.PNG.sync.read(bytes);
  writeFileSync(path.join(evidence, `${name}.png`), bytes);
  return image;
}
