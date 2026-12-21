import { existsSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { relatedNativePlan } from './related-native-plan.mjs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  beginNativeTestReportRun,
  nativeTestTasks,
  nativeUnitTestCases,
  verifyNativeTestReports
} from './native-test-plan.mjs';
import { unsignedReleaseChildEnv } from './release-environment.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { values } = parseArgs({
  options: { base: { type: 'string' }, plan: { type: 'boolean' }, 'allow-empty': { type: 'boolean' } }
});
const env = unsignedReleaseChildEnv(process.env, {});
const selection = relatedNativePlan(root, values.base);
const { tasks } = selection;
console.log(
  `[native] ${selection.scope} changed=${selection.changedFiles} excludedWorkingFiles=${selection.excludedWorkingFiles} groups=${tasks.length}`
);
if (!tasks.length) {
  console.log('[native] NO_TESTS 未执行原生测试。检查比较范围，验证未提交改动请省略 --base。');
  if (!values.plan && !values['allow-empty']) process.exitCode = 1;
} else if (values.plan) {
  console.log('[native] PLAN', ...tasks);
} else if (!existsSync(path.join(root, 'android', 'gradlew'))) {
  console.error('[native] BLOCKED_BY_ENV 缺少 prebuild 生成的 Android 工程');
  process.exitCode = 1;
} else {
  let passed = 0;
  for (const task of tasks) {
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
    if (result.status !== 0) throw new Error(`[native] FAIL ${task} (exit ${result.status})`);
    const count = verifyNativeTestReports(reports, run, expected);
    passed += count;
    console.log(`${task}: ${count} tests (${((Date.now() - run.startedAt) / 1000).toFixed(1)}s)`);
  }
  console.log(`[native] PASS groups=${tasks.length} tests=${passed}`);
}
