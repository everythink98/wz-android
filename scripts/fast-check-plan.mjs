import { execFileSync } from 'node:child_process';
import { statSync } from 'node:fs';
import path from 'node:path';
import jestConfig from '../jest.config.cjs';
import { capabilityActions } from '../tests/contracts/capabilities.mjs';
import { nativeTestTasks } from './native-test-plan.mjs';
import { relatedNativeTasks } from './related-native-plan.mjs';
import { workspaceDigests } from './verification-evidence.mjs';

export const root = path.resolve(import.meta.dirname, '..');
const isTest = (file) => /^(src|tests|scripts)\/.+\.test\.(?:tsx?|mjs)$/.test(file);

export function snapshot(directory = root) {
  return Object.fromEntries(Array.from(workspaceDigests(directory), ([file, hash]) => [file, hash.toString('hex')]));
}

export function changedSince(before, after) {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((file) => before[file] !== after[file]);
}

export function relativeFile(name) {
  const relative = path.relative(root, path.resolve(root, name)).replaceAll('\\', '/');
  if (
    !relative ||
    relative === '..' ||
    relative.startsWith('../') ||
    path.isAbsolute(relative) ||
    relative.startsWith('-')
  )
    throw new Error('需要项目内的文件路径 ' + name);
  return relative;
}

// Include setup as a discovery target so changes to its dependencies cannot narrow the suite.
const setup = [...(jestConfig.setupFiles ?? []), ...(jestConfig.setupFilesAfterEnv ?? [])]
  .filter((file) => file.startsWith('<rootDir>/'))
  .map((file) => file.slice('<rootDir>/'.length));

function importers(file, directory) {
  const result = execFileSync(
    process.execPath,
    [
      'node_modules/jest/bin/jest.js',
      '--config',
      'jest.config.cjs',
      '--rootDir',
      directory,
      '--roots',
      'src',
      'tests',
      'scripts',
      'dev',
      '--moduleFileExtensions',
      'ts',
      'tsx',
      'js',
      'jsx',
      'json',
      'cjs',
      'mjs',
      '--testMatch',
      '**/*.test.ts',
      '**/*.test.tsx',
      '**/*.test.mjs',
      ...setup.map((file) => '**/' + file),
      '--listTests',
      '--json',
      '--runInBand',
      '--findRelatedTests',
      path.join(directory, file)
    ],
    { cwd: root, encoding: 'utf8', windowsHide: true }
  );
  return JSON.parse(result).map((name) => relativeFile(path.relative(directory, name)));
}

export function fastPlan(files, discover = importers, directory = root) {
  const inputs = [...new Set(files.map(relativeFile))];
  const sources = inputs.filter((file) => !isTest(file));
  const native = relatedNativeTasks(sources);
  const allNative = native.length === Object.keys(nativeTestTasks).length;
  // JVM tasks use the locked AAR. Even the full offline fallback does not compile the transport sources.
  const transport = sources.filter(
    (file) =>
      file === 'modules/forum-platform/android/transport-lock.json' ||
      (file.startsWith('modules/forum-platform/transport/') && !file.endsWith('.md'))
  );
  const checks = { native };
  if (transport.length)
    checks.transport = transport.every((file) => file.startsWith('modules/forum-platform/transport/tests/'))
      ? ['ctest']
      : ['rebuild', 'ctest'];
  const full = (reason) => ({ full: reason, ...checks });
  if (allNative) return full('共享配置影响全部原生组');
  if (sources.length > 8) return full('涉及较多文件，改跑完整离线检查');
  const tests = new Set();
  for (const file of inputs) {
    if (!statSync(path.join(directory, file), { throwIfNoEntry: false })?.isFile())
      return full('文件已删除或无法定位 ' + file);
    if (isTest(file)) {
      tests.add(file);
      continue;
    }
    const known = capabilityActions
      .filter((route) => route.owners.includes(file))
      .flatMap((route) => route.tests.filter(isTest));
    if (setup.includes(file)) return full('共用测试环境 ' + file);
    const discoverable =
      /^(?:src|tests\/ui)\/.+\.(?:tsx?|[cm]?jsx?)$/.test(file) || (known.length && file.startsWith('scripts/'));
    const matches = discoverable ? [...known, ...discover(file, directory)] : known;
    if (matches.some((name) => setup.includes(name))) return full('共用测试环境依赖 ' + file);
    if (
      !matches.length &&
      !(relatedNativeTasks([file]).length && /^(modules|tests\/(?:native|androidUnit))\//.test(file))
    )
      return full('无法精确选测 ' + file);
    for (const test of matches) tests.add(test);
  }
  const ui = [],
    unit = [],
    node = [];
  for (const file of [...tests].sort()) {
    if (!isTest(file)) throw new Error('未识别的测试文件 ' + file);
    if (file.endsWith('.mjs')) node.push(file);
    else if (file.startsWith('tests/ui/')) ui.push(file);
    else unit.push(file);
  }
  return { node, unit, ui, ...checks };
}
