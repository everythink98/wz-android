import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import {
  beginNativeTestReportRun,
  nativeTestTasks,
  nativeUnitTestCases,
  verifyNativeTestReports
} from './native-test-plan.mjs';

export const RELEASE_SIGNING_ENV_NAMES = Object.freeze([
  'WZ_ANDROID_KEYSTORE_PATH',
  'WZ_ANDROID_KEYSTORE_PASSWORD',
  'WZ_ANDROID_KEY_ALIAS',
  'WZ_ANDROID_KEY_PASSWORD'
]);

export const RELEASE_REQUIRED_PATCH_PACKAGES = Object.freeze([
  '@shopify/flash-list',
  'expo-image',
  'expo-video',
  'react-native-pager-view',
  'react-native',
  'react-native-webview'
]);

export const RELEASE_REQUIRED_TRACKED_INPUTS = Object.freeze(['.env', 'src/ui/composer/css.d.ts', 'vitest.config.mts']);

const BUILD_OVERRIDE_NAMES = [
  ...RELEASE_SIGNING_ENV_NAMES,
  'ENTRY_FILE',
  'EXPO_OVERRIDE_METRO_CONFIG',
  'EXPO_PUBLIC_USE_RN_FETCH'
];
const RELEASE_CHILD_EXCLUDED_ENV_NAMES = new Set(
  BUILD_OVERRIDE_NAMES.flatMap((name) => [name, `ORG_GRADLE_PROJECT_${name}`])
);
const JVM_OPTIONS = new Set([
  'JAVA_TOOL_OPTIONS',
  '_JAVA_OPTIONS',
  'JDK_JAVA_OPTIONS',
  'GRADLE_OPTS',
  'JAVA_OPTS',
  'DEFAULT_JVM_OPTS',
  'ORG_GRADLE_PROJECT_ORG.GRADLE.JVMARGS'
]);
const RELEASE_ENV_NAMES = new Set([...RELEASE_SIGNING_ENV_NAMES, 'WZ_ANDROID_SMOKE_DEVICE', 'WZ_ANDROID_SMOKE_ABI']);

export function sharedSmokeApkPath(rootDir, abi = 'x86_64') {
  return path.join(rootDir, 'dist/android/smoke', `app-${abi}-smoke-dev.apk`);
}

function parseEnvValue(value) {
  const trimmed = value.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

export function releaseEnvironment(inherited, fileContents = '') {
  const release = {};
  for (const name of RELEASE_ENV_NAMES) {
    if (typeof inherited[name] === 'string') {
      release[name] = inherited[name];
    }
  }
  for (const line of fileContents.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }
    const separator = trimmed.indexOf('=');
    const name = separator > 0 ? trimmed.slice(0, separator).trim() : '';
    if (RELEASE_ENV_NAMES.has(name)) {
      release[name] = parseEnvValue(trimmed.slice(separator + 1));
    }
  }
  return release;
}

export function unsignedReleaseChildEnv(inherited, release) {
  /** @type {Record<string, string | undefined>} */
  const child = { EXPO_PUBLIC_USE_RN_FETCH: '1' };
  for (const [name, value] of Object.entries({ ...inherited, ...release })) {
    const key = name.toUpperCase();
    if (RELEASE_CHILD_EXCLUDED_ENV_NAMES.has(key)) continue;
    if (JVM_OPTIONS.has(key) && typeof value === 'string') {
      // The JVM may print the entire option string. Drop a contaminated string intact,
      // including nested or quoted Gradle arguments. Preserve ordinary JVM settings.
      const options = value.toUpperCase().replace(/['"\\^]/g, '');
      if (BUILD_OVERRIDE_NAMES.some((field) => options.includes(field))) continue;
    }
    child[name] = value;
  }
  return child;
}

export function signingReleaseChildEnv(unsigned, release) {
  const child = unsignedReleaseChildEnv(unsigned, {});
  for (const name of RELEASE_SIGNING_ENV_NAMES) {
    if (typeof release[name] === 'string') {
      child[name] = release[name];
    }
  }
  return child;
}

const defaultPackageJsonPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json');

function readReleaseNodeEngineRange() {
  return JSON.parse(readFileSync(defaultPackageJsonPath, 'utf8'))?.engines?.node;
}

function parseStrictSemver(version) {
  if (typeof version !== 'string') {
    return null;
  }
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u.exec(version);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

function compareSemver(left, right) {
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) {
      return left[index] - right[index];
    }
  }
  return 0;
}

function parseNodeEngineComparator(token, range) {
  const match = /^(>=|<=|>|<|=)(0|[1-9]\d*)(?:\.(0|[1-9]\d*)(?:\.(0|[1-9]\d*))?)?$/u.exec(token);
  if (!match) {
    throw new Error(`无法解析 package.json 的 engines.node 范围：${range}`);
  }
  const op = match[1];
  const major = Number(match[2]);
  const minor = match[3] === undefined ? undefined : Number(match[3]);
  const patch = match[4] === undefined ? undefined : Number(match[4]);
  const lower = [major, minor ?? 0, patch ?? 0];
  if (op === '>=') return (version) => compareSemver(version, lower) >= 0;
  if (op === '<') return (version) => compareSemver(version, lower) < 0;
  if (op === '<=') {
    if (patch !== undefined) return (version) => compareSemver(version, lower) <= 0;
    const upper = minor !== undefined ? [major, minor + 1, 0] : [major + 1, 0, 0];
    return (version) => compareSemver(version, upper) < 0;
  }
  if (op === '>') {
    if (patch !== undefined) return (version) => compareSemver(version, lower) > 0;
    const next = minor !== undefined ? [major, minor + 1, 0] : [major + 1, 0, 0];
    return (version) => compareSemver(version, next) >= 0;
  }
  if (patch !== undefined) return (version) => compareSemver(version, lower) === 0;
  if (minor !== undefined) return (version) => version[0] === major && version[1] === minor;
  return (version) => version[0] === major;
}

function parseNodeEngineRange(range) {
  const branches = range.split('||').map((part) => part.trim());
  if (branches.length === 0 || branches.some((branch) => !branch)) {
    throw new Error(`无法解析 package.json 的 engines.node 范围：${range}`);
  }
  return branches.map((branch) => branch.split(/\s+/u).map((token) => parseNodeEngineComparator(token, range)));
}

export function assertReleaseNodeVersion(version, nodeRange = readReleaseNodeEngineRange()) {
  const range = typeof nodeRange === 'string' ? nodeRange.trim() : '';
  if (!range) {
    throw new Error('package.json 缺少 engines.node 版本范围。');
  }
  const branches = parseNodeEngineRange(range);
  const parsed = parseStrictSemver(version);
  if (!parsed || !branches.some((branch) => branch.every((matches) => matches(parsed)))) {
    throw new Error(`正式发布要求 Node ${range}（推荐 Node 24 LTS），当前为 ${version || 'unknown'}。`);
  }
}

export function assertCleanReleaseCheckout(status) {
  if (String(status).trim()) {
    throw new Error('正式发布要求 clean Git checkout；当前存在未提交改动。');
  }
}

/** @param {string} rootDir */
export function listDependencyPatches(rootDir) {
  /** @type {string[]} */
  const patches = [];
  /** @param {string} directory */
  function scan(directory) {
    for (const name of readdirSync(directory)) {
      const file = path.join(directory, name);
      if (statSync(file).isDirectory()) scan(file);
      else if (name.endsWith('.patch')) patches.push(path.relative(rootDir, file).split(path.sep).join('/'));
    }
  }
  scan(path.join(rootDir, 'patches'));

  // A patch can still apply cleanly to an unintended version. Resolve its identity
  // from the lock, and keep the required package names independent of discovery.
  const { packages } = JSON.parse(readFileSync(path.join(rootDir, 'package-lock.json'), 'utf8'));
  const locked = new Map();
  for (const [directory, pkg] of Object.entries(packages)) {
    if (!directory.startsWith('node_modules/') || !pkg.version) continue;
    const name = directory.slice('node_modules/'.length);
    const stem = name.replaceAll('/node_modules/', '++').replaceAll('/', '+');
    locked.set(`${stem}+${pkg.version}.patch`, { directory, name, version: pkg.version });
  }
  const missing = new Set(RELEASE_REQUIRED_PATCH_PACKAGES);
  for (const patch of patches) {
    const dependency = locked.get(path.basename(patch));
    if (!dependency) throw new Error(`补丁与 package-lock.json 不匹配：${patch}`);
    const { directory, name, version } = dependency;
    const installed = JSON.parse(readFileSync(path.join(rootDir, directory, 'package.json'), 'utf8'));
    if (installed.version !== version)
      throw new Error(`${name} 的安装版本与补丁不匹配：${installed.version} != ${version}`);
    if (path.dirname(patch) === 'patches') missing.delete(name);
  }
  if (missing.size) throw new Error(`缺少必需的依赖补丁：${[...missing].join(', ')}`);
  return patches.sort();
}

export function assertTrackedReleaseInputs(output, requiredInputs) {
  const tracked = new Set(String(output).split('\0'));
  const missing = requiredInputs.filter((file) => !tracked.has(file));
  if (missing.length) {
    throw new Error(`正式发布缺少已跟踪输入：${missing.join(', ')}`);
  }
}

export function parseJavaVersionOutput(output) {
  const matches = String(output)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^(?:openjdk|java) version "[^"\r\n]+"(?: .*)?$/.test(line));
  if (matches.length !== 1) {
    throw new Error('无法读取可信的 Java 版本。');
  }
  return matches[0];
}

export function resolveReleaseKeystorePath(rootDir, configuredPath) {
  const keystorePath = path.resolve(rootDir, String(configuredPath || ''));
  let isFile;
  try {
    isFile = statSync(keystorePath).isFile();
  } catch {
    throw new Error(`keystore 不存在：${keystorePath}`);
  }
  if (!isFile) {
    throw new Error(`keystore 不是普通文件：${keystorePath}`);
  }
  return keystorePath;
}

export function restorePackageJsonAfterPrebuild(packageJsonPath, originalContents) {
  const generatedContents = readFileSync(packageJsonPath, 'utf8');
  if (generatedContents === originalContents) return;
  const originalPackage = JSON.parse(originalContents);
  const generatedPackage = JSON.parse(generatedContents);
  if (!Object.hasOwn(originalPackage.scripts ?? {}, 'ios') && generatedPackage.scripts?.ios === 'expo run:ios') {
    delete generatedPackage.scripts.ios;
  }
  if (!isDeepStrictEqual(generatedPackage, originalPackage)) {
    throw new Error('预构建期间 package.json 出现额外修改，已保留文件并停止发布。');
  }
  writeFileSync(packageJsonPath, originalContents);
}

const releaseNativeTask = ':app:testReleaseUnitTest';

export function releaseVerification(root, options) {
  const standard = path.join(root, 'tests', 'device');
  const replayDir = path.resolve(root, options['replay-directory'] || standard);
  return {
    profile: 'release:android',
    offline: options['skip-verify'] ? 'patch-artifacts + build:composer' : 'verify',
    native: releaseNativeTask,
    smoke: 'install + startup',
    replay: path.relative(standard, replayDir) ? 'custom' : 'tests/device',
    agentLive: 'not-run',
    offlineDevice: 'not-run',
    visualBaseline: 'not-run'
  };
}

export function runReleaseBuildStages({ androidDir, appBuildDir, buildId, builtAbis, ordinaryEnv, releaseEnv, run }) {
  if (!path.isAbsolute(appBuildDir)) throw new Error('An absolute release build directory is required.');
  const nativeTest = nativeTestTasks[releaseNativeTask];
  const expected = nativeUnitTestCases(path.resolve(androidDir, '..'), nativeTest);
  const releaseBuildEnv = { ...ordinaryEnv, NODE_ENV: 'production' };
  const commonArgs = [
    `-PreactNativeArchitectures=${builtAbis.join(',')}`,
    '-Pandroid.enableShrinkResourcesInReleaseBuilds=true',
    '-Pandroid.enableMinifyInReleaseBuilds=true',
    '-PEX_DEV_CLIENT_NETWORK_INSPECTOR=false'
  ];
  const reports = path.resolve(androidDir, '..', nativeTest.reports);
  const reportRun = beginNativeTestReportRun(reports);
  run(
    'java',
    [
      '-jar',
      'gradle/wrapper/gradle-wrapper.jar',
      '--no-daemon',
      releaseNativeTask,
      '-I',
      nativeTest.initScript,
      ...commonArgs
    ],
    { cwd: androidDir, env: releaseBuildEnv }
  );
  verifyNativeTestReports(reports, reportRun, expected);
  run(
    'java',
    [
      '-jar',
      'gradle/wrapper/gradle-wrapper.jar',
      '--no-daemon',
      ':app:assembleRelease',
      '-I',
      '../scripts/android-release-apk.gradle',
      `-PwzReleaseBuildDir=${appBuildDir}`,
      `-PwzReleaseBuildId=${buildId}`,
      ...commonArgs,
      `-PreleaseApkAbis=${builtAbis.join(',')}`
    ],
    { cwd: androidDir, env: signingReleaseChildEnv(releaseBuildEnv, releaseEnv) }
  );
}
