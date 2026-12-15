import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const projectRootFromScript = (metaUrl) => path.resolve(path.dirname(fileURLToPath(metaUrl)), '..');

export function readAndroidAppConfig(rootDir) {
  const { expo } = JSON.parse(readFileSync(path.join(rootDir, 'app.json'), 'utf8'));
  return { appPackage: expo.android.package, versionName: expo.version, versionCode: expo.android.versionCode };
}

export function runAdbCommand(args, { cwd, allowFailure = false, maxBuffer } = {}) {
  const result = spawnSync('adb', args, {
    cwd,
    encoding: 'utf8',
    ...(maxBuffer ? { maxBuffer } : {}),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  if (result.error) throw new Error(`adb 启动失败：${result.error.message}`);
  if (result.status !== 0 && !allowFailure) {
    throw new Error(
      `adb ${args.join(' ')} 失败：${String(result.stderr || '').trim() || `退出码 ${result.status ?? 'unknown'}`}`
    );
  }
  return String(result.stdout || '');
}
