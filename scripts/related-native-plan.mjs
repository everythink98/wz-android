import { execFileSync } from 'node:child_process';
import { relatedNativeTasks } from './native-test-plan.mjs';
import { unsignedReleaseChildEnv } from './release-environment.mjs';

export function relatedNativePlan(root, base) {
  const git = (...args) =>
    execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      env: unsignedReleaseChildEnv(process.env, {})
    })
      .split('\0')
      .filter(Boolean);
  // Include deletions as well as additions when a file crosses a module boundary.
  const diff = (...refs) => git('diff', '--no-renames', '--name-only', '-z', '--end-of-options', ...refs, '--');
  const working = [...diff('HEAD'), ...git('ls-files', '-z', '--others', '--exclude-standard')];
  if (base !== undefined && (!base.trim() || base.startsWith('-'))) throw new Error('Invalid --base revision');
  const files =
    base === undefined
      ? working
      : /^0+$/u.test(base)
        ? git('ls-tree', '-r', '--name-only', '-z', 'HEAD')
        : diff(base, 'HEAD');
  const tasks = relatedNativeTasks(files);
  return {
    scope: base === undefined ? '工作区（含暂存、未暂存与未跟踪）' : `已提交 ${base}..HEAD`,
    changedFiles: files.length,
    excludedWorkingFiles: base === undefined ? 0 : working.length,
    tasks
  };
}
