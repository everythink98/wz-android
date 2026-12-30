import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { changedSince, fastPlan, root, snapshot } from './fast-check-plan.mjs';
import { changedFiles } from './related-native-plan.mjs';
import { runNativeTests } from './native-test-runner.mjs';
import { buildVerifyChildEnv, runVerify, runVerifyStep } from './run-verify.mjs';

const cache = path.join(root, 'node_modules/.cache/fast-check');
const baseline = path.join(cache, 'start.json');
const env = buildVerifyChildEnv(root);
function node(...args) {
  execFileSync(process.execPath, args, { cwd: root, stdio: 'inherit', windowsHide: true, env });
}

async function runFiles(name, files, ...args) {
  const result = await runVerifyStep({ name, files, args, cwd: root, env, stream: true });
  if (result.exitCode) throw new Error(`${name} 选测失败 ${result.stderr}`);
  console.log('[fast]', name, result.numPassedTests, '项通过');
}

async function run(files, preview) {
  const started = performance.now();
  const plan = fastPlan(files);
  console.log('[fast] 开发选测，未覆盖完整验收，不写入 verify 记录。输入文件数', files.length);
  if (!files.length) {
    console.log('[fast] NO_TESTS 没有变化，未执行测试');
    if (!preview) process.exitCode = 1;
    return;
  }
  if (plan.full) console.log('[fast] 扩大到完整离线检查，原因是', plan.full);
  for (const key of ['unit', 'ui', 'node', 'native']) {
    const names = plan[key] ?? [];
    if (names.length) console.log('[fast]', key, names.length, preview ? '\n' + names.join('\n') : '');
  }
  if (plan.transport?.includes('rebuild'))
    console.log(
      '[fast] NOT_VERIFIED 传输库仍使用锁定的 AAR，请另跑 pwsh -File modules/forum-platform/transport/prepare.ps1 -Rebuild'
    );
  if (plan.transport?.includes('ctest'))
    console.log(
      '[fast] NOT_VERIFIED 请按 modules/forum-platform/transport/README.md 构建 transport_tests 并执行 CTest'
    );
  if (preview) return;
  if (plan.full) {
    if (!(await runVerify()).ok) throw new Error('离线检查失败');
  } else {
    if (plan.unit.length || plan.ui.length || plan.node.length) node('scripts/build-composer-editor.mjs');
    if (plan.node.length) node('scripts/run-node-tests.mjs', ...plan.node);
    if (plan.unit.length)
      await runFiles('test', plan.unit, 'node_modules/vitest/vitest.mjs', 'run', '--sequence.shuffle');
    if (plan.ui.length)
      await runFiles(
        'test:ui',
        plan.ui,
        'node_modules/jest/bin/jest.js',
        '--config',
        'jest.config.cjs',
        '--maxWorkers=65%',
        '--workerIdleMemoryLimit=1GB',
        '--randomize',
        '--showSeed',
        '--runTestsByPath'
      );
  }
  if (plan.native.length) runNativeTests(plan.native);
  const status = plan.transport ? '已运行的选测通过，传输库仍有未覆盖项' : '本次选测通过';
  console.log('[fast]', status, '用时', ((performance.now() - started) / 1000).toFixed(2), '秒');
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    start: { type: 'boolean' },
    clear: { type: 'boolean' },
    plan: { type: 'boolean' }
  }
});
if (values.start || values.clear) {
  if (values.plan || positionals.length || (values.start && values.clear))
    throw new Error('--start 和 --clear 必须单独使用');
  if (values.start) {
    mkdirSync(cache, { recursive: true });
    writeFileSync(baseline, JSON.stringify(snapshot()));
    console.log('[fast] 已记录本轮起点，将比较新增、修改和删除的文件。');
  } else {
    rmSync(baseline, { force: true });
    console.log('[fast] 已清除起点，默认比较整个工作区。');
  }
} else {
  const files = positionals.length
    ? positionals
    : existsSync(baseline)
      ? changedSince(JSON.parse(readFileSync(baseline, 'utf8')), snapshot())
      : changedFiles(root).files;
  await run(files, values.plan);
}
