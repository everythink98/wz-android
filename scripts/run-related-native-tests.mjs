import { execFileSync, spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  beginNativeTestReportRun,
  nativeTestTasks,
  nativeUnitTestCases,
  relatedNativeTasks,
  verifyNativeTestReports
} from './native-test-plan.mjs';
import { unsignedReleaseChildEnv } from './release-environment.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
if (args.length && (args.length !== 2 || args[0] !== '--base'))
  throw new Error('Usage: run-related-native-tests.mjs [--base revision]');
const env = unsignedReleaseChildEnv(process.env, {});
const git = (...args) =>
  execFileSync('git', args, { cwd: root, encoding: 'utf8', env }).trim().split(/\r?\n/u).filter(Boolean);
const base = args[1];
const files =
  base && !/^0+$/u.test(base)
    ? git('diff', '--name-only', base, 'HEAD', '--')
    : base
      ? git('ls-files')
      : [...git('diff', '--name-only', 'HEAD', '--'), ...git('ls-files', '--others', '--exclude-standard')];
for (const task of relatedNativeTasks(files)) {
  const plan = nativeTestTasks[task];
  const expected = nativeUnitTestCases(root, plan);
  const reports = path.join(root, plan.reports);
  const run = beginNativeTestReportRun(reports);
  const result = spawnSync(
    process.platform === 'win32' ? 'gradlew.bat' : './gradlew',
    [task, ...plan.args, '--rerun', '--no-daemon', '--console=plain'],
    { cwd: path.join(root, 'android'), env, stdio: 'inherit', shell: process.platform === 'win32' }
  );
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
  const count = verifyNativeTestReports(reports, run, expected, { exactCases: true });
  console.log(`${task}: ${count} tests (${((Date.now() - run.startedAt) / 1000).toFixed(1)}s)`);
}
