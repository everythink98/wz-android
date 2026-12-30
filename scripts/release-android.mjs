import { androidInputs, assertSameInputs, recordAndroidArtifact } from './android-artifact.mjs';
import { requireSmokeReplays } from './replay-selection.mjs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import apkSigning from './apk-signing.cjs';
import { aapt2FromApkSigner, findApkSignerJar, parseApkBadging } from './device-apk-signer.mjs';
import { archiveDiagnosticSymbols, diagnosticSymbolDirectory } from './diagnostic-symbols.mjs';
import {
  RELEASE_SIGNING_ENV_NAMES,
  RELEASE_REQUIRED_TRACKED_INPUTS,
  assertCleanReleaseCheckout,
  assertReleaseNodeVersion,
  assertTrackedReleaseInputs,
  listDependencyPatches,
  parseJavaVersionOutput,
  releaseEnvironment,
  releaseVerification,
  resolveReleaseKeystorePath,
  restorePackageJsonAfterPrebuild,
  runReleaseBuildStages,
  sharedSmokeApkPath,
  unsignedReleaseChildEnv
} from './release-environment.mjs';

const { normalizeSignerSha256, singleApkSignerSha256 } = apkSigning;
const { values: releaseOptions } = parseArgs({
  options: {
    'skip-verify': { type: 'boolean', default: false },
    'replay-directory': { type: 'string' }
  }
});

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const androidDir = path.join(rootDir, 'android');
const packageJsonPath = path.join(rootDir, 'package.json');
const releaseAbi = 'arm64-v8a';
const releaseApkName = (abi) => `app-${abi}-release.apk`;
const supportedSmokeApkAbis = new Set(['arm64-v8a', 'x86_64']);
const developmentKeystorePath = path.join(androidDir, 'app', 'debug.keystore');
const releaseManifestFileName = 'release-manifest.json';
const deliveryRoot = path.join(rootDir, 'dist', 'android');
const releaseEnvPath = path.join(rootDir, '.env.release.local');
const appConfig = JSON.parse(readFileSync(path.join(rootDir, 'app.json'), 'utf8'));
const expectedReleaseSignerSha256 = normalizeSignerSha256(appConfig.expo?.extra?.releaseSignerSha256);
const requiredSigningEnv = [...RELEASE_SIGNING_ENV_NAMES];
const requiredSmokeEnv = ['WZ_ANDROID_SMOKE_DEVICE', 'WZ_ANDROID_SMOKE_ABI'];
const windowsNodeCliCommands = new Map([
  ['npm', 'npm-cli.js'],
  ['npx', 'npx-cli.js']
]);

function requestedSmokeApkAbi(value) {
  const abi = String(value || 'arm64-v8a').trim();
  if (!supportedSmokeApkAbis.has(abi)) {
    console.error(`WZ_ANDROID_SMOKE_ABI 仅支持：${[...supportedSmokeApkAbis].join(', ')}`);
    process.exit(1);
  }
  return abi;
}

function commandForCurrentPlatform(command, args) {
  const nodeCli = windowsNodeCliCommands.get(command);
  if (process.platform !== 'win32' || !nodeCli) {
    return { command, args };
  }
  return {
    command: process.execPath,
    args: [path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', nodeCli), ...args]
  };
}

function run(command, args, options = {}) {
  const executable = commandForCurrentPlatform(command, args);
  const result = spawnSync(executable.command, executable.args, {
    cwd: rootDir,
    stdio: 'inherit',
    env: ordinaryChildEnv,
    ...options
  });

  if (result.error) {
    console.error(`命令启动失败：${command} ${args.join(' ')}\n${result.error.message}`);
    process.exit(1);
  }
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

function runCapture(command, args, options = {}) {
  const { failureMessage, ...spawnOptions } = options;
  const executable = commandForCurrentPlatform(command, args);
  const result = spawnSync(executable.command, executable.args, {
    cwd: rootDir,
    encoding: 'utf8',
    env: ordinaryChildEnv,
    ...spawnOptions
  });

  if (result.error) {
    if (failureMessage) {
      failReleasePreflight(new Error(failureMessage));
    }
    console.error(`命令启动失败：${command} ${args.join(' ')}\n${result.error.message}`);
    process.exit(1);
  }
  if (result.status !== 0) {
    if (failureMessage) {
      failReleasePreflight(new Error(failureMessage));
    }
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    process.exit(result.status ?? 1);
  }
  return `${result.stdout || ''}${result.stderr || ''}`;
}

function verifyReleaseApk(apkPath, apkSignerJar, abi) {
  if (!existsSync(apkPath)) {
    console.error(`未找到 release APK：${apkPath}`);
    process.exit(1);
  }
  const aapt = aapt2FromApkSigner(apkSignerJar);
  const metadata = parseApkBadging(
    runCapture(aapt, ['dump', 'badging', apkPath], {
      failureMessage: `无法读取 APK 身份：${path.basename(apkPath)}`
    })
  );
  if (
    !metadata ||
    metadata.package !== appConfig.expo.android.package ||
    metadata.versionCode !== appConfig.expo.android.versionCode ||
    metadata.versionName !== appConfig.expo.version ||
    metadata.abis.length !== 1 ||
    metadata.abis[0] !== abi
  ) {
    failReleasePreflight(new Error(`APK 包名、版本或 ABI 与发布配置不一致：${path.basename(apkPath)}`));
  }
  const tree = runCapture(aapt, ['dump', 'xmltree', apkPath, '--file', 'AndroidManifest.xml'], {
    failureMessage: `无法读取 APK 清单 ${path.basename(apkPath)}`
  });
  if (
    !/^\s*E: manifest\b/mu.test(tree) ||
    !/^\s*E: application\b/mu.test(tree) ||
    tree.includes('com.wz.reader.PRIVATE_STORAGE_PROOF')
  ) {
    failReleasePreflight(new Error(`APK 清单无效或包含私有存储验收标记 ${path.basename(apkPath)}`));
  }
}

function verifyReleaseApkSignature(apkPath, apkSignerJar) {
  const output = runCapture('java', ['-jar', apkSignerJar, 'verify', '--verbose', '--print-certs', apkPath]);
  const signerSha256 = singleApkSignerSha256(output);
  if (!signerSha256) {
    console.error('无法从 apksigner 输出读取唯一 APK signer 的 SHA-256。');
    process.exit(1);
  }
  return signerSha256;
}

function signDevelopmentSmokeApk(inputPath, outputPath, apkSignerJar) {
  if (!existsSync(developmentKeystorePath)) {
    console.error('未找到 Android debug keystore 或 apksigner，无法生成开发签名 smoke APK。');
    process.exit(1);
  }
  run('java', [
    '-jar',
    apkSignerJar,
    'sign',
    '--ks',
    developmentKeystorePath,
    '--ks-key-alias',
    'androiddebugkey',
    '--ks-pass',
    'pass:android',
    '--key-pass',
    'pass:android',
    '--out',
    outputPath,
    inputPath
  ]);
}

function verifyExpectedReleaseSigner(signerSha256) {
  if (!expectedReleaseSignerSha256) {
    console.error('app.json 缺少固定的正式签名 SHA-256：expo.extra.releaseSignerSha256。');
    process.exit(1);
  }
  if (signerSha256 !== expectedReleaseSignerSha256) {
    console.error(`release APK 签名不是已固定的正式签名：${signerSha256}`);
    process.exit(1);
  }
}

function fileSha256(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function requireUnchangedApk(file, digest) {
  if (!existsSync(file) || fileSha256(file) !== digest)
    failReleasePreflight(new Error(`验证期间构建产物已变化，已停止发布 ${path.basename(file)}`));
}

function writeReleaseManifest(
  directory,
  { buildId, sha256, signerSha256, gitSha, packageLockSha256, npmVersion, javaVersion, gradleVersion, builtAbis }
) {
  const manifest = {
    buildId,
    apkName: releaseApkName(releaseAbi),
    sha256,
    artifact: { ...origin, purpose: 'release', sha256 },
    smokeArtifact: smokeIdentity,
    packageName: appConfig.expo.android.package,
    versionName: appConfig.expo.version,
    versionCode: appConfig.expo.android.versionCode,
    signerSha256,
    gitSha,
    packageLockSha256,
    nodeVersion: process.versions.node,
    npmVersion,
    javaVersion,
    gradleVersion,
    builtAbis,
    verification,
    verificationScope: verification.offline === 'verify' && verification.replay === 'tests/device' ? 'full' : 'targeted'
  };
  writeFileSync(path.join(directory, releaseManifestFileName), `${JSON.stringify(manifest, null, 2)}\n`);
}

function publishRelease({ buildId, delivery, symbols, smokeApk, sharedSmoke }) {
  const published = path.join(deliveryRoot, `${appConfig.expo.android.versionCode}-${buildId}`);
  const archive = diagnosticSymbolDirectory(rootDir, buildId);
  mkdirSync(path.dirname(archive), { recursive: true });
  mkdirSync(path.dirname(sharedSmoke), { recursive: true });
  // Only build-specific directories can be rolled back. Replace the shared smoke APK last.
  const moved = [];
  try {
    for (const [source, target] of [
      [symbols, archive],
      [delivery, published]
    ]) {
      renameSync(source, target);
      moved.push([source, target]);
    }
    recordAndroidArtifact(sharedSmoke, smokeIdentity);
    renameSync(smokeApk, sharedSmoke);
    return published;
  } catch (error) {
    const errors = [error];
    for (const [source, target] of moved.reverse()) {
      try {
        renameSync(target, source);
      } catch (rollbackError) {
        errors.push(rollbackError);
      }
    }
    if (errors.length > 1) throw new AggregateError(errors, '发布失败，未能完整撤回本次构建产物。');
    throw error;
  }
}

function loadReleaseEnvFile() {
  const fileContents = existsSync(releaseEnvPath) ? readFileSync(releaseEnvPath, 'utf8') : '';
  return releaseEnvironment(process.env, fileContents);
}

function verifyReleaseSigningEnv(releaseEnv) {
  const missing = requiredSigningEnv.filter((name) => !releaseEnv[name]);
  if (missing.length) {
    console.error(`正式发布缺少签名环境变量：${missing.join(', ')}`);
    process.exit(1);
  }
  let keystorePath = '';
  try {
    keystorePath = resolveReleaseKeystorePath(rootDir, releaseEnv.WZ_ANDROID_KEYSTORE_PATH);
  } catch (error) {
    failReleasePreflight(error);
  }
  const verified = { ...releaseEnv, WZ_ANDROID_KEYSTORE_PATH: keystorePath };
  const debugDefaults = [];
  if (verified.WZ_ANDROID_KEY_ALIAS === 'androiddebugkey') {
    debugDefaults.push('WZ_ANDROID_KEY_ALIAS=androiddebugkey');
  }
  if (path.basename(verified.WZ_ANDROID_KEYSTORE_PATH || '').toLowerCase() === 'debug.keystore') {
    debugDefaults.push('WZ_ANDROID_KEYSTORE_PATH=debug.keystore');
  }
  if (verified.WZ_ANDROID_KEYSTORE_PASSWORD === 'android') {
    debugDefaults.push('WZ_ANDROID_KEYSTORE_PASSWORD=android');
  }
  if (verified.WZ_ANDROID_KEY_PASSWORD === 'android') {
    debugDefaults.push('WZ_ANDROID_KEY_PASSWORD=android');
  }
  if (debugDefaults.length) {
    console.error(`正式发布不能使用 Android debug 签名默认值：${debugDefaults.join(', ')}`);
    process.exit(1);
  }
  return verified;
}

function verifySmokeEnv(releaseEnv) {
  const missing = requiredSmokeEnv.filter((name) => !releaseEnv[name]);
  if (missing.length) {
    console.error(`发布 smoke 缺少环境变量：${missing.join(', ')}`);
    process.exit(1);
  }
}

function failReleasePreflight(error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}

function cleanGitSha() {
  const status = runCapture('git', ['status', '--porcelain=v1', '--untracked-files=normal']);
  try {
    assertCleanReleaseCheckout(status);
    const requiredInputs = [...new Set([...RELEASE_REQUIRED_TRACKED_INPUTS, ...listDependencyPatches(rootDir)])];
    assertTrackedReleaseInputs(runCapture('git', ['ls-files', '-z', '--', ...requiredInputs]), requiredInputs);
  } catch (error) {
    failReleasePreflight(error);
  }
  const sha = runCapture('git', ['rev-parse', 'HEAD']).trim().toLowerCase();
  if (!/^[a-f0-9]{40,64}$/.test(sha)) {
    failReleasePreflight(new Error('无法读取可信的 Git revision。'));
  }
  return sha;
}

function firstOutputLine(output, tool) {
  const line = output
    .split(/\r?\n/)
    .map((value) => value.trim())
    .find(Boolean);
  if (!line) {
    failReleasePreflight(new Error(`无法读取 ${tool} 版本。`));
  }
  return line;
}

function gradleWrapperVersion() {
  const wrapper = readFileSync(path.join(androidDir, 'gradle', 'wrapper', 'gradle-wrapper.properties'), 'utf8');
  const version = /gradle-([0-9][^-\\/]*)-(?:bin|all)\.zip/.exec(wrapper)?.[1];
  if (!version) {
    failReleasePreflight(new Error('无法读取 Gradle wrapper 版本。'));
  }
  return version;
}

const configuredReleaseEnv = loadReleaseEnvFile();
const ordinaryChildEnv = unsignedReleaseChildEnv(process.env, configuredReleaseEnv);
try {
  assertReleaseNodeVersion(process.versions.node);
} catch (error) {
  failReleasePreflight(error);
}
const gitSha = cleanGitSha();
const releaseEnv = verifyReleaseSigningEnv(configuredReleaseEnv);
const packageLockSha256 = fileSha256(path.join(rootDir, 'package-lock.json'));
const npmVersion = firstOutputLine(runCapture('npm', ['--version']), 'npm');
let javaVersion;
try {
  javaVersion = parseJavaVersionOutput(
    runCapture('java', ['-version'], {
      failureMessage: '无法读取可信的 Java 版本。'
    })
  );
} catch (error) {
  failReleasePreflight(error);
}
run('node', ['scripts/check-version.mjs', '--require-previous-release']);
verifySmokeEnv(releaseEnv);
const smokeApkAbi = requestedSmokeApkAbi(releaseEnv.WZ_ANDROID_SMOKE_ABI);
const releaseApkAbis = [...new Set([releaseAbi, smokeApkAbi])];

const verification = releaseVerification(rootDir, releaseOptions);
requireSmokeReplays(rootDir, releaseOptions['replay-directory']);
const inputs = androidInputs(rootDir, 'index.ts', 'release');
function assertReleaseInputs() {
  if (cleanGitSha() !== gitSha) failReleasePreflight(new Error('发布期间 Git revision 已变化。'));
  assertSameInputs(inputs, androidInputs(rootDir, 'index.ts', 'release'));
}
if (verification.offline !== 'verify') {
  console.log('Explicit --skip-verify: using separately completed targeted regression; full verify is not run.');
  run('npm', ['test', '--', 'tests/tooling/patch-artifacts.test.ts']);
  run('npm', ['run', 'build:composer']);
} else {
  run('npm', ['run', 'verify', '--', '--require-current']);
}
assertReleaseInputs();

const packageJsonBeforePrebuild = readFileSync(packageJsonPath, 'utf8');
const restorePackageJson = () => restorePackageJsonAfterPrebuild(packageJsonPath, packageJsonBeforePrebuild);
process.once('exit', restorePackageJson);
run('npx', ['expo', 'prebuild', '--platform', 'android', '--clean', '--no-install']);
process.removeListener('exit', restorePackageJson);
try {
  restorePackageJson();
} catch (error) {
  failReleasePreflight(error);
}
const gradleVersion = gradleWrapperVersion();

// Own the outputs before assembly. Neither ABI nor its symbols may come from a concurrent build.
mkdirSync(deliveryRoot, { recursive: true });
const stagingPrefix = path.join(deliveryRoot, '.verify-');
const staging = mkdtempSync(stagingPrefix);
process.once('exit', () => rmSync(staging, { recursive: true, force: true }));
const appBuildDir = path.join(staging, 'app');
const buildId = randomUUID().replaceAll('-', '');
const releaseDir = path.join(appBuildDir, 'outputs', 'apk', 'release');
runReleaseBuildStages({
  androidDir,
  appBuildDir,
  buildId,
  builtAbis: releaseApkAbis,
  ordinaryEnv: ordinaryChildEnv,
  releaseEnv,
  run
});

const apkSignerJar = findApkSignerJar();
if (!apkSignerJar) {
  console.error('未找到 apksigner，请确认 ANDROID_HOME 或 ANDROID_SDK_ROOT 指向 Android SDK。');
  process.exit(1);
}
const delivery = path.join(staging, 'package');
mkdirSync(delivery);
const snapshots = releaseApkAbis.map((abi) => {
  const output = path.join(releaseDir, releaseApkName(abi));
  const snapshot = path.join(abi === releaseAbi ? delivery : staging, releaseApkName(abi));
  copyFileSync(output, snapshot);
  return { abi, output, snapshot, sha256: fileSha256(snapshot) };
});
const artifacts = snapshots.map(({ abi, output, snapshot, sha256 }) => {
  verifyReleaseApk(snapshot, apkSignerJar, abi);
  const signerSha256 = verifyReleaseApkSignature(snapshot, apkSignerJar);
  verifyExpectedReleaseSigner(signerSha256);
  requireUnchangedApk(snapshot, sha256);
  return { abi, output, snapshot, sha256, signerSha256 };
});
const release = artifacts.find(({ abi }) => abi === releaseAbi);
const smoke = artifacts.find(({ abi }) => abi === smokeApkAbi);
const sharedSmoke = sharedSmokeApkPath(rootDir, smokeApkAbi);
const smokeApkPath = path.join(staging, path.basename(sharedSmoke));
signDevelopmentSmokeApk(smoke.snapshot, smokeApkPath, apkSignerJar);
const smokeSha256 = fileSha256(smokeApkPath);
const origin = { ...inputs, buildId, revision: gitSha, dirty: false };
const smokeIdentity = { ...origin, purpose: 'smoke', sha256: smokeSha256 };
assertReleaseInputs();
recordAndroidArtifact(smokeApkPath, smokeIdentity);
verifyReleaseApk(smokeApkPath, apkSignerJar, smokeApkAbi);
const smokeSignerSha256 = verifyReleaseApkSignature(smokeApkPath, apkSignerJar);
if (smokeSignerSha256 === expectedReleaseSignerSha256) {
  console.error('smoke APK 仍是正式签名，拒绝安装到开发模拟器。');
  process.exit(1);
}
requireUnchangedApk(smokeApkPath, smokeSha256);
function verifyStagedApks() {
  requireUnchangedApk(smokeApkPath, smokeSha256);
  for (const { snapshot, output, sha256 } of artifacts) {
    requireUnchangedApk(snapshot, sha256);
    requireUnchangedApk(output, sha256);
  }
}
run('npm', [
  'run',
  'smoke:android',
  '--',
  smokeApkPath,
  ...(releaseOptions['replay-directory'] ? ['--replay-directory', releaseOptions['replay-directory']] : [])
]);
verifyStagedApks();
const symbols = archiveDiagnosticSymbols({
  rootDir: staging,
  buildId,
  appBuildDir,
  apkPaths: artifacts.map(({ snapshot }) => snapshot),
  gitSha
});
writeReleaseManifest(delivery, {
  buildId,
  sha256: release.sha256,
  signerSha256: release.signerSha256,
  gitSha,
  packageLockSha256,
  npmVersion,
  javaVersion,
  gradleVersion,
  builtAbis: releaseApkAbis
});
verifyStagedApks();
assertReleaseInputs();
const published = publishRelease({
  buildId,
  delivery,
  symbols: symbols.directory,
  smokeApk: smokeApkPath,
  sharedSmoke
});
console.log(`release APK: ${path.join(published, releaseApkName(releaseAbi))}`);
console.log(`release manifest: ${path.join(published, releaseManifestFileName)}`);
console.log('[release:android] PASS', verification);
console.log(`release APK SHA-256: ${release.sha256}`);
