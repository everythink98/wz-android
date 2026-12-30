import { readdirSync, statSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const canonicalPath = (targetPath) => {
  const resolved = path.resolve(targetPath);
  let physical;
  try {
    physical = realpathSync(resolved);
  } catch {
    try {
      physical = path.join(realpathSync(path.dirname(resolved)), path.basename(resolved));
    } catch {
      physical = resolved;
    }
  }
  return process.platform === 'win32' ? physical.toLowerCase() : physical;
};

export const isWithinCanonicalDirectory = (parentDir, targetPath) => {
  const rel = path.relative(canonicalPath(parentDir), canonicalPath(targetPath));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const mainReplayDirectory = path.join(rootDir, 'tests', 'device');
export const guestReplayDirectory = path.join(rootDir, 'tests', 'device-logged-out');
export const isLoggedOutReplay = (file) =>
  path.basename(file).toLowerCase() === 'logged-out-readonly.ad' ||
  isWithinCanonicalDirectory(guestReplayDirectory, path.resolve(rootDir, file));

export function listReplayFiles(deviceDir = mainReplayDirectory) {
  return readdirSync(deviceDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.ad'))
    .map((entry) => path.join(deviceDir, entry.name))
    .sort((left, right) => left.localeCompare(right));
}

/** @param {{replayDirectory?:string,replayFile?:string}} [options] */
export function selectReplayFiles({
  replayDirectory = mainReplayDirectory,
  replayFile: singleReplayFile = undefined
} = {}) {
  const singlePath = singleReplayFile ? path.resolve(rootDir, singleReplayFile) : '';
  if (
    singlePath &&
    (path.extname(singlePath).toLowerCase() !== '.ad' || !statSync(singlePath, { throwIfNoEntry: false })?.isFile())
  )
    throw new Error(`指定的单个 Replay 文件不存在或不是 .ad：${singleReplayFile}`);
  const replayFiles = singlePath ? [singlePath] : listReplayFiles(replayDirectory);
  const needsGuest = replayFiles.some(isLoggedOutReplay);
  if (needsGuest && replayFiles.some((file) => !isLoggedOutReplay(file)))
    throw new Error('不能在同一批 Replay 中混跑未登录设备脚本与主设备脚本。');
  return {
    scope: singlePath
      ? 'single'
      : needsGuest
        ? 'logged-out'
        : path.resolve(replayDirectory) === mainReplayDirectory
          ? 'default'
          : 'custom',
    replayDirectory,
    singlePath,
    replayFiles,
    needsGuest
  };
}

export function requireSmokeReplays(root, dir) {
  const selection = selectReplayFiles({ replayDirectory: path.resolve(root, dir || 'tests/device') });
  if (!selection.replayFiles.length) throw new Error('NO_TESTS 所选目录没有设备回放');
  if (selection.needsGuest) throw new Error('BLOCKED_BY_ENV 未登录回放只允许在独立游客设备执行');
  return selection;
}
