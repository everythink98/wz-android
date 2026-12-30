import { existsSync } from 'node:fs';
import { generateAndroidAssets } from './android-artifact.mjs';
import { spawnSync } from 'node:child_process';
import { availableParallelism, freemem, totalmem } from 'node:os';
import path from 'node:path';
import {
  beginNativeTestReportRun,
  nativeTestBatches,
  nativeTestTasks,
  nativeUnitTestCases,
  verifyNativeTestReports
} from './native-test-plan.mjs';
import { unsignedReleaseChildEnv } from './release-environment.mjs';

const root = path.resolve(import.meta.dirname, '..');
export function forumForks(
  requested,
  host = {
    ci: process.env.CI,
    cpus: availableParallelism(),
    memory: totalmem(),
    free: freemem()
  }
) {
  if (requested !== undefined) {
    if (!/^[1-6]$/.test(requested)) throw new Error('--forks 只接受 1 到 6 的整数');
    return Number(requested);
  }
  // Only raise the existing Gradle limit on hosts comparable to the measured workstation.
  return !host.ci && host.cpus >= 24 && host.memory >= 30 * 2 ** 30 && host.free >= 8 * 2 ** 30 ? 6 : undefined;
}

export function runNativeTests(tasks, forks = forumForks()) {
  if (!tasks.length) throw new Error('[native] NO_TESTS');
  if (!existsSync(path.join(root, 'android', 'gradlew')))
    throw new Error('[native] BLOCKED_BY_ENV 缺少 prebuild 生成的 Android 工程');
  const batches = nativeTestBatches(tasks);
  const env = unsignedReleaseChildEnv(process.env, {});
  const startedAt = performance.now();
  generateAndroidAssets(root, env);
  let passed = 0;
  for (const batch of batches) {
    const checks = batch.tasks.map((task) => {
      const plan = nativeTestTasks[task];
      const expected = nativeUnitTestCases(root, plan);
      const reports = path.join(root, plan.reports);
      return { task, expected, reports, run: beginNativeTestReportRun(reports) };
    });
    const args = [...batch.args];
    if (forks && batch.tasks.includes(':forum-platform:testDebugUnitTest')) {
      args.unshift(`-PwzForumTestForks=${forks}`);
      console.log(`[native] forum-platform maxParallelForks=${forks}`);
    }
    const result = spawnSync(process.platform === 'win32' ? 'gradlew.bat' : './gradlew', args, {
      cwd: path.join(root, 'android'),
      env,
      stdio: 'inherit',
      shell: process.platform === 'win32'
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`[native] FAIL ${batch.tasks.join(' ')} (exit ${result.status})`);
    for (const { task, expected, reports, run } of checks) {
      const count = verifyNativeTestReports(reports, run, expected);
      passed += count;
      console.log(`${task}: ${count} tests`);
    }
  }
  const seconds = ((performance.now() - startedAt) / 1000).toFixed(1);
  console.log(`[native] PASS groups=${tasks.length} tests=${passed} batches=${batches.length} (${seconds}s)`);
}
