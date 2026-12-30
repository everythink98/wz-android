import { spawnSync } from 'node:child_process';
import { unsignedReleaseChildEnv } from './release-environment.mjs';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const projectRootFromScript = (metaUrl) => path.resolve(path.dirname(fileURLToPath(metaUrl)), '..');

export function readAndroidAppConfig(rootDir) {
  const { expo } = JSON.parse(readFileSync(path.join(rootDir, 'app.json'), 'utf8'));
  return { appPackage: expo.android.package, versionName: expo.version, versionCode: expo.android.versionCode };
}

export function parseAndroidVersionCode(dump) {
  const codes = [...dump.matchAll(/^[ \t]*versionCode=(\d+)(?=\s|$)/gmu)];
  const versionCode = Number(codes[0]?.[1]);
  if (codes.length !== 1 || !Number.isSafeInteger(versionCode) || versionCode <= 0) {
    throw new Error('无法从设备读取唯一的 App versionCode。');
  }
  return versionCode;
}

export function parseAndroidPackageInfo(dump) {
  const names = [...dump.matchAll(/^[ \t]*versionName=([^\r\n]*)$/gmu)];
  const versionName = names[0]?.[1].trim();
  if (names.length !== 1 || !versionName) throw new Error('无法从设备读取唯一的 App versionName。');
  return { versionCode: parseAndroidVersionCode(dump), versionName };
}

export function parseInstalledBaseApkPath(output) {
  const path = /^package:(\/data\/app\/[^\s]+\/base\.apk)$/u.exec(output.trim())?.[1];
  if (!path) throw new Error('Expected one installed base.apk; device changes frozen');
  return path;
}

export function parseRetainedInstallation(dump, pkg, phase = '') {
  const times = [...dump.matchAll(/^[ \t]*firstInstallTime=([^\r\n]*)$/gmu)];
  const firstInstallTime = times[0]?.[1].trim();
  if (times.length !== 1 || !firstInstallTime)
    throw new Error(`BLOCKED_BY_ENV：覆盖安装${phase}无法读取 ${pkg} 的 firstInstallTime，已停止设备变更。`);
  const uids = new Set([...dump.matchAll(/^[ \t]*(?:appId|userId)=(\d+)\b/gmu)].map((match) => match[1]));
  const users = [...dump.matchAll(/^[ \t]*User 0:([^\r\n]*)/gmu)].filter((match) => /\binstalled=/.test(match[1]));
  const user = users[0]?.[1] ?? '';
  if (
    uids.size !== 1 ||
    users.length !== 1 ||
    !/\binstalled=true\b/u.test(user) ||
    /\b(?:hidden|suspended)=true\b/u.test(user)
  )
    throw new Error('Incomplete installation identity (UID or user 0); device changes frozen');
  const [uid] = uids;
  return { uid, firstInstallTime };
}

export function runAdbCommand(args, { cwd, allowFailure = false, maxBuffer } = {}) {
  const result = spawnSync('adb', args, {
    env: unsignedReleaseChildEnv(process.env, {}),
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
