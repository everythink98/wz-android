import { createHash } from 'node:crypto';
import {
  copyFileSync,
  mkdtempSync,
  rmSync,
  rmdirSync,
  existsSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
  mkdirSync
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { unsignedReleaseChildEnv } from './release-environment.mjs';

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
export const apkDigest = (apk) => digest(readFileSync(apk));

// Both aapt and adb consume the same private copy even if the build output is replaced.
export function withCandidate(root, file, sha256, action) {
  const scratch = path.join(root, '.codex-tmp');
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(path.join(scratch, 'apk-check-'));
  const apk = path.join(dir, 'candidate.apk');
  try {
    copyFileSync(file, apk);
    if (apkDigest(apk) !== sha256) throw new Error('BLOCKED_BY_ENV 验收前 APK 已变化');
    return action(apk);
  } finally {
    rmSync(apk, { force: true });
    rmdirSync(dir);
  }
}

const appInputs = [
  'app.json',
  'index.ts',
  'App.tsx',
  'babel.config.js',
  'tsconfig.json',
  'metro.config.js',
  'assets',
  'plugins',
  'modules',
  'src',
  'scripts/build-composer-editor.mjs',
  'scripts/release-environment.mjs',
  'scripts/device-proof-build.mjs',
  'scripts/android-release-apk.gradle',
  'scripts/android-test-build.gradle'
];
const dependencies = ['package.json', 'package-lock.json', 'patches'];

// Enumerate files on disk, including new files outside HEAD. Never scan device data, signing inputs or build outputs.
function fingerprint(root, inputs) {
  const hash = createHash('sha256');
  function visit(file) {
    const location = path.join(root, file);
    if (!existsSync(location) || /\/src\/(?:test|androidTest)$/.test(file)) return;
    if (statSync(location).isDirectory()) {
      if (['.gradle', '.cxx', 'build', 'generated', 'node_modules', '.git'].includes(path.basename(file))) return;
      for (const item of readdirSync(location).sort()) visit(file + '/' + item);
    } else if (!/(\.test\.[^/]+|\.generated\.json|\.md|\.keystore|\.jks)$/.test(file)) {
      hash.update(file).update('\0').update(apkDigest(location)).update('\n');
    }
  }
  for (const file of inputs) visit(file);
  return hash.digest('hex');
}

export function androidInputs(root, entry = 'index.ts') {
  const inputs = entry === 'index.ts' ? appInputs : [...appInputs, 'dev', 'tests/ui', 'tests/helpers'];
  if (entry === 'dev/e2e/index.tsx') inputs.push('tests/fixtures');
  return { entry, source: fingerprint(root, [...new Set(inputs)]), dependencies: fingerprint(root, dependencies) };
}

export function assertSameInputs(before, after) {
  for (const field of ['entry', 'source', 'dependencies']) {
    if (!before[field] || before[field] !== after[field])
      throw new Error(`BLOCKED_BY_ENV 构建输入不符（${field}），请重新构建。`);
  }
}

export function checkoutIdentity(root) {
  if (!existsSync(path.join(root, '.git'))) return { revision: 'unknown', dirty: null };
  const git = (...args) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8', env: unsignedReleaseChildEnv(process.env, {}) }).trim();
  return { revision: git('rev-parse', 'HEAD'), dirty: !!git('status', '--porcelain', '--untracked-files=normal') };
}

// Key by bytes so a later failed publication cannot relabel an existing APK.
function receiptPath(apk, sha) {
  return path.join(path.dirname(apk), '.wz-builds', sha + '.json');
}
export function recordAndroidArtifact(apk, identity) {
  const file = receiptPath(apk, identity.sha256);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(identity, null, 2) + '\n');
}
export function finishAndroidBuild(root, apk, inputs, buildId, purpose, checkout) {
  assertSameInputs(inputs, androidInputs(root, inputs.entry));
  const identity = { ...inputs, ...checkout, purpose, buildId, sha256: apkDigest(apk) };
  recordAndroidArtifact(apk, identity);
  return identity;
}

export function checkAndroidArtifact(root, apk, { entry = 'index.ts', historical = false } = {}) {
  const sha256 = apkDigest(apk);
  const receipt = receiptPath(apk, sha256);
  const manifest = path.join(path.dirname(apk), 'release-manifest.json');
  if (!existsSync(receipt) && !existsSync(manifest))
    throw new Error(
      'BLOCKED_BY_ENV 缺少与 APK 内容匹配的构建记录。普通应用请用 npm run build:android:test，专项包请用对应构建入口。'
    );
  const release = existsSync(receipt) ? null : JSON.parse(readFileSync(manifest, 'utf8'));
  if (historical && entry === 'index.ts' && release) {
    const { expo } = JSON.parse(readFileSync(path.join(root, 'app.json'), 'utf8'));
    if (
      release.apkName !== path.basename(apk) ||
      release.sha256 !== sha256 ||
      release.packageName !== expo.android.package ||
      release.versionName !== expo.version ||
      release.versionCode !== expo.android.versionCode ||
      !/^[a-f0-9]{32}$/i.test(release.buildId) ||
      !/^[a-f0-9]{40}$/i.test(release.gitSha) ||
      !/^[a-f0-9]{64}$/i.test(release.signerSha256) ||
      !/^[a-f0-9]{64}$/i.test(release.packageLockSha256)
    )
      throw new Error('BLOCKED_BY_ENV 历史交付清单与目标应用、版本或 APK 不符');
    if (!Object.hasOwn(release, 'artifact'))
      return {
        purpose: 'release',
        entry,
        sha256,
        scope: 'historical',
        buildId: release.buildId,
        revision: release.gitSha,
        dirty: null,
        source: null,
        dependencies: null
      };
  }
  const identity = release ? release.artifact : JSON.parse(readFileSync(receipt, 'utf8'));
  if (!identity) throw new Error('BLOCKED_BY_ENV 旧构建缺少源码身份');
  const allowed = entry === 'index.ts' ? ['smoke', 'local', 'release'] : ['proof'];
  if (
    identity.sha256 !== sha256 ||
    !identity.buildId ||
    !identity.source ||
    !identity.dependencies ||
    identity.entry !== entry ||
    !allowed.includes(identity.purpose)
  )
    throw new Error('BLOCKED_BY_ENV APK 用途、入口或摘要不符');
  if (!historical) assertSameInputs(identity, androidInputs(root, entry));
  return { ...identity, scope: historical ? 'historical' : 'current' };
}
