import { execFileSync } from 'node:child_process';
import { capabilityActions } from '../tests/contracts/capabilities.mjs';
import { nativeTestTasks } from './native-test-plan.mjs';
import { unsignedReleaseChildEnv } from './release-environment.mjs';

export function changedFiles(root, base) {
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
  return { files, excludedWorkingFiles: base === undefined ? 0 : working.length };
}

export function relatedNativeTasks(files) {
  const changed = files.map((file) => file.replaceAll('\\', '/'));
  // A native producer can also be exercised by a different host's JVM suite.
  const native = new Set(changed.filter((file) => /\.(kt|java)$/.test(file)));
  for (const action of capabilityActions) {
    if (action.owners.some((file) => native.has(file)))
      changed.push(...action.tests.filter((file) => /\.(kt|java)$/.test(file)));
  }
  const shared = changed.some((file) =>
    [
      'app.json',
      'package.json',
      'package-lock.json',
      '.github/workflows/ci.yml',
      'scripts/native-test-plan.mjs',
      'tests/contracts/capabilities.mjs',
      'tests/contracts/capabilities.json',
      'scripts/native-test-runner.mjs',
      'scripts/run-related-native-tests.mjs',
      'scripts/related-native-plan.mjs',
      'tests/tooling/native-test-plan.test.ts',
      'tests/tooling/native-unit-cases.test.ts',
      'gradle.properties'
    ].includes(file)
  );
  return Object.keys(nativeTestTasks).filter((task) => shared || changed.some(nativeTestTasks[task].related));
}

export function relatedNativePlan(root, base, all = false) {
  if (all) {
    if (base !== undefined) throw new Error('--all 与 --base 不能同时使用');
    return { scope: '全部原生单测', tasks: Object.keys(nativeTestTasks) };
  }
  const { files, excludedWorkingFiles } = changedFiles(root, base);
  return {
    scope: base === undefined ? '工作区（含暂存、未暂存与未跟踪）' : `已提交 ${base}..HEAD`,
    changedFiles: files.length,
    excludedWorkingFiles,
    tasks: relatedNativeTasks(files)
  };
}
