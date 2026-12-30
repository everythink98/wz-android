import { spawnSync } from 'node:child_process';
import { watch } from 'node:fs';
import path from 'node:path';
import { changedSince, root, snapshot } from './fast-check-plan.mjs';

if (process.argv.length !== 2) throw new Error('check:watch 从启动时开始监听整个工作区，无需文件参数');

// Serialize batches. Changes made during a run must be compared with the snapshot before that run.
let passed = snapshot();
let attempted = passed;
let pending;
function check() {
  try {
    const current = snapshot();
    if (!changedSince(attempted, current).length) return;
    attempted = current;
    const files = changedSince(passed, current);
    if (!files.length) return;
    const result = spawnSync(process.execPath, ['scripts/run-fast-check.mjs', '--', ...files], {
      cwd: root,
      stdio: 'inherit',
      windowsHide: true
    });
    if (result.status === 0) passed = current;
    else console.error('[fast] 本轮失败，下次修改将重试未通过的文件', result.error?.message ?? '');
  } catch (error) {
    console.error('[fast] 暂时无法读取工作区', error.message);
  }
}

watch(root, { recursive: true }, (_, file) => {
  if (
    file &&
    ['node_modules', '.git', '.build-cache', '.codex-tmp', 'android', 'dist'].includes(file.split(path.sep)[0])
  )
    return;
  clearTimeout(pending);
  pending = setTimeout(check, 350);
});
console.log('[fast] 正在监听后续改动。按 Ctrl+C 退出。');
