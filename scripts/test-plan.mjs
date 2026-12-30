import { previousOfflineResult } from './verification-evidence.mjs';
import { existsSync } from 'node:fs';
import { replayStepCount } from './agent-device-runtime.mjs';
import { offlineStressSteps } from './run-offline-stress.mjs';
import { checkAndroidArtifact, checkoutIdentity } from './android-artifact.mjs';
import { resolveNewScratchOutput } from './scratch-output.mjs';
import { feedGestures } from './feed-gesture-plan.mjs';
import { composerPinyinInput, selectComposerCases, composerImeStressLimits } from './run-composer-device-proof.mjs';
import { visualFrames, visualRounds, loadApprovedVisualBaseline, baselineDirectory } from './run-visual-device.mjs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { projectRootFromScript } from './adb-runtime.mjs';
import { relatedNativePlan } from './related-native-plan.mjs';
import { sharedSmokeApkPath, releaseVerification } from './release-environment.mjs';
import { guestReplayDirectory, mainReplayDirectory, selectReplayFiles } from './replay-selection.mjs';
import { VERIFY_CHECKS as offline } from './run-verify.mjs';
import { offlineChecks } from './offline-device.mjs';
import { offlineEntry } from './device-proof-build.mjs';

const root = projectRootFromScript(import.meta.url);
const inputs = {
  'check-feed-gestures': '指定 ANDROID_SERIAL、SDK，打开首页。执行时传入由 Git 忽略的证据目录',
  verify: 'npm ci，离线。未覆盖 CI 的原生构建、设备、视觉或真站验收。代码、依赖、配置或用例变化后重跑受影响检查',
  'test:device': '指定设备并匹配已安装 APK。包、设备、登录态、起点或回放文件变化后重跑',
  'test:offline-device':
    '主模拟器 WZ_Pixel_API_35 上的独立离线包。预览传 --serial 和 --apk，执行用 check <apk> --serial <serial>，首次安装需单独授权',
  'test:coverage': '可选诊断。在相同产品源码和环境下查看各运行器的覆盖变化，按行为和反例复核减少的命中',
  'test:device:logged-out': '独立的 WZ_ANDROID_LOGGED_OUT_DEVICE，不能使用主设备',
  'test:visual:device': '视觉画廊 APK、指定模拟器及已批准的基线。主题、字号、环境或基线变化后重跑',
  'test:composer:device':
    '指定模拟器和隔离的编辑器验收包，提供 --serial、--output 和 --build 或 --apk。输入法、布局或构建变化后重跑',
  'test:native:forum-selection': 'Android prebuild、JDK、SDK。选择模块或原生依赖变化后重跑',
  'test:instrumented:forum-selection':
    '隔离 Android 测试设备、prebuild、JDK 和 SDK。选区、系统菜单或测试设备变化后重跑',
  'test:native:related': 'Android prebuild、JDK、SDK。默认用 Git 选组，--all 运行全部原生单测',
  'test:stress:offline': '离线压力用例，与 verify 部分重合。需要 Android 指标时单独采样',
  'smoke:android': '匹配签名的测试 APK 和可保留数据的目标设备。包含安装、启动和设备回放',
  'release:android': '明确发布授权、干净工作区、正确版本、签名和 Smoke 设备。每次新构建重新验收，不含 Agent Live'
};

// Local facts only. A plan never starts adb or infers login, signing permission or an approved comparison.
function prerequisites(task, options, tasks) {
  const { name, blockers } = task;
  const proof = {
    'test:composer:device': 'dev/composer-proof/index.tsx',
    'test:visual:device': 'dev/visual-gallery/index.ts',
    'test:offline-device': offlineEntry
  }[name];
  const guest = name === 'test:device:logged-out' || task.needsGuest;
  const smoke = name === 'smoke:android';
  const replay = guest || name === 'test:device';
  const env = process.env;
  if (proof) {
    if (!options.serial) blockers.push('--serial');
    if (name === 'test:offline-device') {
      if (!options.apk || options.build) blockers.push('已安装的独立包 --apk');
    } else if (Boolean(options.build) === Boolean(options.apk)) blockers.push('二选一 --apk 或 --build');
    if (name === 'test:composer:device') {
      if (!options.output) blockers.push('--output');
      else
        try {
          resolveNewScratchOutput(path.join(root, '.codex-tmp'), options.output);
        } catch {
          blockers.push('--output 须指向 .codex-tmp 内尚不存在的目录');
        }
    } else if (name === 'test:visual:device' && !options['capture-baseline']) {
      try {
        loadApprovedVisualBaseline(baselineDirectory);
      } catch {
        blockers.push('缺少完整且已批准的视觉基线');
      }
    }
  }
  if (name === 'check-feed-gestures') {
    if (!env.ANDROID_SERIAL) blockers.push('ANDROID_SERIAL');
    if (!env.ANDROID_HOME && !env.ANDROID_SDK_ROOT) blockers.push('ANDROID_HOME 或 ANDROID_SDK_ROOT');
  }
  if (name === 'release:android') {
    task.requires = ['发布授权', '干净工作区', '签名环境', 'Smoke 设备'];
    if (checkoutIdentity(root).dirty !== false) blockers.push('干净的 Git 工作区');
  }
  if (!proof && !smoke && !replay) return;
  if (guest) {
    const id = env.WZ_ANDROID_LOGGED_OUT_DEVICE?.trim();
    if (!id || [env.WZ_ANDROID_TEST_DEVICE?.trim(), env.WZ_ANDROID_SMOKE_DEVICE?.trim()].includes(id))
      blockers.push('独立 WZ_ANDROID_LOGGED_OUT_DEVICE');
  } else if (!proof && !env.WZ_ANDROID_TEST_DEVICE?.trim() && !env.WZ_ANDROID_SMOKE_DEVICE?.trim())
    blockers.push('WZ_ANDROID_TEST_DEVICE 或 WZ_ANDROID_SMOKE_DEVICE');
  if (!proof && !guest && tasks.has('release:android') && (smoke || task.includedBy.includes('smoke:android'))) return;
  if (replay && task.includedBy.includes('smoke:android')) return;
  const apk = options.apk || (smoke ? sharedSmokeApkPath(root) : replay ? env.WZ_ANDROID_TEST_APK : undefined);
  if (!apk && replay) blockers.push('APK 路径或 WZ_ANDROID_TEST_APK');
  if (apk) {
    if (!existsSync(apk)) blockers.push('找不到 APK');
    else
      try {
        const build = checkAndroidArtifact(root, path.resolve(apk), {
          entry: proof,
          historical: !proof && options.historical
        });
        task.artifact = { purpose: build.purpose, scope: build.scope, buildId: build.buildId };
      } catch (error) {
        blockers.push(error.message);
      }
  }
}

export function testPlan(names, options = {}) {
  const requested = [...new Set(names.length ? names : ['verify'])];
  const has = (name) => requested.includes(name);
  if (options['skip-verify'] && !has('release:android')) throw new Error('--skip-verify 仅用于发布计划');
  if (options.base !== undefined && !has('test:native:related')) throw new Error('--base 仅用于原生选组');
  if (options.all && !has('test:native:related')) throw new Error('--all 仅用于全量原生单测');
  if (options['replay-directory'] !== undefined && !(has('release:android') || has('smoke:android')))
    throw new Error('仅发布或 Smoke 可指定回放目录');
  if (options.replay !== undefined && !has('test:device')) throw new Error('--replay 仅用于单条设备回放');
  if (options.scenario !== undefined && !has('test:offline-device')) throw new Error('--scenario 仅用于独立包回放');
  if (options['capture-baseline'] && !has('test:visual:device')) throw new Error('--capture-baseline 仅用于视觉采集');
  if (options.cases !== undefined && !has('test:composer:device') && !has('check-feed-gestures'))
    throw new Error('--cases 适用于编辑器或首页手势');
  if (options.historical && (has('release:android') || !(has('smoke:android') || has('test:device'))))
    throw new Error('--historical 仅适用于明确的历史回放或 Smoke');
  const tasks = new Map();
  function replayChecks(task, options) {
    const { replayFiles, needsGuest, singlePath } = selectReplayFiles(options);
    if (replayFiles.length && !singlePath && needsGuest !== (task.name === 'test:device:logged-out'))
      throw new Error('回放目录与主设备或游客设备身份不匹配');
    if (singlePath && needsGuest) {
      task.needsGuest = true;
      task.inputs = inputs['test:device:logged-out'];
    }
    return replayFiles.map((file) => path.relative(root, file).replaceAll('\\', '/'));
  }
  const visit = (name, parent) => {
    const previous = tasks.get(name);
    if (previous) {
      if (parent) previous.includedBy.push(parent);
      return;
    }
    const task = {
      name,
      includedBy: parent ? [parent] : [],
      inputs: inputs[name] || inputs.verify,
      checks: [],
      blockers: []
    };
    tasks.set(name, task);
    switch (name) {
      case 'verify':
        task.checks = offline;
        task.previous = previousOfflineResult(root, offline);
        break;
      case 'release:android': {
        const plan = releaseVerification(root, options);
        if (plan.offline === 'verify') visit('verify', name);
        task.checks = [plan.offline, plan.native, 'build + sign', 'smoke:android'];
        visit('smoke:android', name);
        break;
      }
      case 'smoke:android': {
        const dir = path.resolve(root, options['replay-directory'] || mainReplayDirectory);
        if (options.replay || dir !== mainReplayDirectory) {
          // A custom Smoke batch cannot stand in for the separately requested default or single-file replay.
          const files = replayChecks(task, { replayDirectory: dir });
          task.checks = files.length ? ['install', 'startup', ...files] : [];
        } else {
          task.checks = ['install', 'startup', 'test:device'];
          visit('test:device', name);
        }
        break;
      }
      case 'test:device':
        task.checks = replayChecks(task, { replayFile: options.replay });
        break;
      case 'test:offline-device':
        task.checks = offlineChecks(options.scenario);
        if (options.scenario === 'frames') task.workload = { captures: visualFrames.length * 3 };
        break;
      case 'test:coverage':
        task.checks = ['vitest', 'jest'];
        break;
      case 'test:device:logged-out':
        task.checks = replayChecks(task, { replayDirectory: guestReplayDirectory });
        break;
      case 'test:composer:device':
        {
          const selected = selectComposerCases(options);
          try {
            composerPinyinInput(options, selected);
          } catch {
            task.blockers.push('拼音输入配置不存在或无效');
          }
          task.checks = selected.map((c) => c.id);
          const ime = selected.filter((c) => c.stress === 'ime-fast' || c.stress === 'ime-slow');
          const limits = composerImeStressLimits(options);
          task.workload = {
            scenarios: selected.length,
            imeStress: ime.length,
            ...(ime.length
              ? { cyclesEach: limits.cycles, chars: limits.chars, timeoutMinutesEach: limits.timeoutMs / 60000 }
              : {})
          };
        }
        break;
      case 'test:native:forum-selection':
        task.checks = [':forum-content-selection:testDebugUnitTest'];
        break;
      case 'test:instrumented:forum-selection':
        // Only the guarded runner may select the isolated device and invoke the instrumentation task.
        task.checks = ['node scripts/run-forum-selection-native-tests.mjs instrumented'];
        break;
      case 'test:native:related': {
        const { tasks: selected, ...comparison } = relatedNativePlan(root, options.base, options.all);
        task.comparison = comparison;
        task.checks = selected;
        break;
      }
      case 'test:visual:device':
        task.workload = {
          scenes: new Set(visualFrames.map((f) => f.scene)).size,
          frames: visualFrames.length,
          rounds: visualRounds(options),
          captures: visualFrames.length * visualRounds(options),
          mode: options['capture-baseline'] ? 'NEEDS_REVIEW' : 'compare'
        };
        task.checks = visualFrames.map((f) => f.name);
        break;
      case 'check-feed-gestures':
        task.checks = feedGestures(options.cases).map(({ kind, duration, direction }) =>
          [kind, duration, direction].join('/')
        );
        break;
      case 'test:stress:offline':
        task.checks = offlineStressSteps().flatMap((step) => step.files);
        break;
      default:
        if (!offline.includes(name)) throw new Error(`未知测试入口 ${name}`);
        task.checks = [name];
    }
  };
  for (const name of requested) visit(name);
  for (const task of tasks.values()) {
    const files = task.checks.filter((check) => check.toLowerCase().endsWith('.ad'));
    if (files.length)
      task.workload = {
        files: files.length,
        steps: files.reduce((sum, file) => sum + replayStepCount(path.resolve(root, file)), 0)
      };
    prerequisites(task, options, tasks);
  }
  for (const task of [...tasks.values()].reverse())
    for (const parent of task.includedBy) if (task.blockers.length) tasks.get(parent).blockers.push(task.name);
  const empty = new Set([...tasks.values()].filter((t) => !t.checks.length).map((t) => t.name));
  for (const name of empty) for (const parent of tasks.get(name).includedBy) empty.add(parent);
  return [...tasks.values()].map((task) => ({
    ...task,
    status: empty.has(task.name) ? 'NO_TESTS' : task.blockers.length ? 'BLOCKED_BY_ENV' : 'PLAN',
    redundant: has(task.name) && (task.includedBy.length > 0 || (tasks.has('verify') && offline.includes(task.name)))
  }));
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      json: { type: 'boolean' },
      all: { type: 'boolean' },
      ...Object.fromEntries(
        [
          'base',
          'cases',
          'scenario',
          'ime-cycles',
          'ime-chars',
          'ime-timeout-minutes',
          'pinyin-taps',
          'apk',
          'serial',
          'output'
        ].map((key) => [key, { type: 'string' }])
      ),
      'capture-baseline': { type: 'boolean' },
      build: { type: 'boolean' },
      historical: { type: 'boolean' },
      'skip-verify': { type: 'boolean' },
      'replay-directory': { type: 'string' },
      replay: { type: 'string' }
    }
  });
  const plan = testPlan(positionals, values);
  if (values.json) console.log(JSON.stringify(plan, null, 2));
  else {
    console.log('仅预览，未执行。以下重合判断要求输入和验收条件相同。');
    for (const item of plan) {
      const via = item.includedBy.join(', ') || (item.redundant ? 'verify' : '');
      console.log(`[${item.status}] ${item.name}${via ? `（${via} 已包含）` : ''} ${item.inputs}`);
      if (item.comparison) console.log(' ', item.comparison);
      if (item.previous) console.log('  上次离线执行（不自动跳过检查）', item.previous);
      if (item.workload) console.log('  工作量（超时上限不代表耗时）', item.workload);
      if (item.artifact) console.log('  构建', item.artifact);
      if (item.blockers.length) console.log('  缺少或不匹配', item.blockers.join('、'));
      if (item.requires) console.log('  执行前核实', item.requires.join('、'));
      console.log(
        `  ${item.checks.length} 项  ${item.checks.slice(0, 15).join('、')}${item.checks.length > 15 ? ' … 通过 --json 查看全部' : ''}`
      );
    }
  }
}
