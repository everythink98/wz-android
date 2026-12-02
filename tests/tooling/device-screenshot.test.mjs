import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import pngjs from 'pngjs';
import { captureDeviceScreenshot } from '../../scripts/device-screenshot.mjs';

test('captures a small and a large PNG intact and leaves no evidence file on failure', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'wz-screenshot-'));
  const source = path.join(dir, 'screen');
  const exec = childProcess.execFileSync;
  const mock = t.mock.method(childProcess, 'execFileSync', (command, args, options) => {
    assert.equal(command, 'adb');
    assert.deepEqual(args, ['-s', 'fixture', 'exec-out', 'screencap', '-p']);
    return exec(
      process.execPath,
      ['-e', 'process.stdout.write(require("node:fs").readFileSync(process.argv[1]))', source],
      {
        ...options,
        stdio: ['ignore', 'pipe', 'pipe']
      }
    );
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
    rmSync(dir, { recursive: true, force: true });
  });
  for (const size of [2, 640]) {
    const png = pngjs.PNG.sync.write({ width: size, height: size, data: randomBytes(size * size * 4) });
    if (size === 640) assert.ok(png.length > 1024 * 1024);
    writeFileSync(source, png);
    const result = captureDeviceScreenshot('fixture', dir, String(size));
    assert.equal(result.width, size);
    assert.deepEqual(readFileSync(path.join(dir, size + '.png')), png);
  }
  writeFileSync(source, 'incomplete PNG');
  assert.throws(() => captureDeviceScreenshot('fixture', dir, 'invalid'));
  assert.equal(existsSync(path.join(dir, 'invalid.png')), false);
  rmSync(source);
  assert.throws(() => captureDeviceScreenshot('fixture', dir, 'failed'));
  assert.equal(existsSync(path.join(dir, 'failed.png')), false);
});
