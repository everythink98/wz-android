import { parseArgs } from 'node:util';
import path from 'node:path';
import { relatedNativePlan } from './related-native-plan.mjs';
import { nativeTestBatches } from './native-test-plan.mjs';
import { forumForks, runNativeTests } from './native-test-runner.mjs';

const root = path.resolve(import.meta.dirname, '..');
const { values } = parseArgs({
  options: {
    all: { type: 'boolean' },
    base: { type: 'string' },
    plan: { type: 'boolean' },
    forks: { type: 'string' },
    'allow-empty': { type: 'boolean' }
  }
});
const forks = forumForks(values.forks);
const selection = relatedNativePlan(root, values.base, values.all);
const { tasks } = selection;
const comparison = values.all
  ? ''
  : ` changed=${selection.changedFiles} excludedWorkingFiles=${selection.excludedWorkingFiles}`;
console.log(`[native] ${selection.scope}${comparison} groups=${tasks.length}`);
if (!tasks.length) {
  console.log('[native] NO_TESTS 未执行原生测试。检查比较范围，验证未提交改动请省略 --base。');
  if (!values.plan && (values.all || !values['allow-empty'])) process.exitCode = 1;
} else if (values.plan) {
  for (const batch of nativeTestBatches(tasks)) console.log('[native] PLAN', ...batch.tasks);
} else {
  runNativeTests(tasks, forks);
}
