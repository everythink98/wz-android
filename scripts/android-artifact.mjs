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
import { isDeepStrictEqual } from 'node:util';
import path from 'node:path';
import { XMLParser, XMLValidator } from 'fast-xml-parser';
import backupRules from '../plugins/readerBackupRules.js';
import { unsignedReleaseChildEnv } from './release-environment.mjs';

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
export const apkDigest = (apk) => digest(readFileSync(apk));

// Keep host gestures with the replay that consumed them.
export function recordReplayInput(root, inputs, file) {
  const name = path.relative(root, file).replaceAll('\\', '/');
  const hash = apkDigest(file);
  if (Object.hasOwn(inputs, name)) {
    if (hash !== inputs[name]) throw new Error('Replay 输入在验收期间发生变化：' + name);
  } else inputs[name] = hash;
}

export function checkReplayInputs(root, inputs) {
  for (const file of Object.keys(inputs)) recordReplayInput(root, inputs, path.join(root, file));
}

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
  'scripts/isolated-proof-avd.mjs',
  'scripts/android-release-apk.gradle',
  'scripts/android-test-build.gradle'
];
const dependencies = ['package.json', 'package-lock.json', 'patches'];

// Enumerate files on disk, including new files outside HEAD. Never scan device data, signing inputs or build outputs.
function fingerprint(root, inputs, required = []) {
  const hash = createHash('sha256');
  function add(file, location = path.join(root, file)) {
    hash.update(file).update('\0').update(apkDigest(location)).update('\n');
  }
  function visit(file) {
    if (file.startsWith('dev/') && file.endsWith('.ad')) return;
    const location = path.join(root, file);
    if (!existsSync(location) || /\/src\/(?:test|androidTest)$/.test(file)) return;
    if (statSync(location).isDirectory()) {
      if (['.gradle', '.cxx', 'build', 'generated', 'node_modules', '.git'].includes(path.basename(file))) return;
      for (const item of readdirSync(location).sort()) visit(file + '/' + item);
    } else if (!required.includes(file) && !/(\.test\.[^/]+|\.generated\.json|\.md|\.keystore|\.jks)$/i.test(file)) {
      add(file, location);
    }
  }
  for (const file of inputs) visit(file);
  for (const file of required) {
    try {
      add(file);
    } catch {
      throw new Error(`BLOCKED_BY_ENV 无法读取 ${file}，请重新生成 Android 工程并构建。`);
    }
  }
  return hash.digest('hex');
}

// Even a JVM test configures forum-platform, which consumes the generated SVG style.
export function generateAndroidAssets(root, env) {
  execFileSync(process.execPath, ['scripts/build-composer-editor.mjs'], {
    cwd: root,
    env,
    stdio: 'inherit',
    windowsHide: true
  });
}

function matchesPurpose(entry, purpose) {
  return entry === 'index.ts' ? ['local', 'release', 'smoke'].includes(purpose) : !!entry && purpose === 'proof';
}

// Compare XML structure without treating indentation, attribute order or include order as policy.
function backupScope(node) {
  if (Array.isArray(node)) return new Set(node.map(backupScope));
  if (!node || typeof node !== 'object') return node;
  return Object.fromEntries(
    Object.entries(node)
      .filter(([key, value]) => key !== '#text' || value.trim())
      .map(([key, value]) => [key, backupScope(value)])
  );
}

function assertBackupRules(root, allowBackup = true) {
  const parser = new XMLParser({
    ignoreAttributes: false,
    ignoreDeclaration: true,
    trimValues: false,
    parseTagValue: false
  });
  function invalid(file) {
    throw new Error(
      `BLOCKED_BY_ENV Android 备份规则不符或不可读（${path.relative(root, file)}），请重新生成 Android 工程。`
    );
  }
  function readXml(file) {
    try {
      const xml = readFileSync(file, 'utf8');
      if (XMLValidator.validate(xml) === true) return parser.parse(xml);
    } catch {
      // Missing or malformed generated files need the same recovery.
    }
    invalid(file);
  }

  const expected = backupRules.map((rule) => ({ ...rule, scope: backupScope(parser.parse(rule.xml)) }));
  for (const source of ['main', 'release']) {
    const directory = path.join(root, 'android/app/src', source);
    const manifest = path.join(directory, 'AndroidManifest.xml');
    if (source === 'main' || existsSync(manifest)) {
      const app = readXml(manifest).manifest?.application;
      const removed = app?.['@_tools:remove']?.split(',').map((name) => name.trim()) ?? [];
      if (Array.isArray(app) || ['remove', 'removeAll'].includes(app?.['@_tools:node'])) invalid(manifest);
      const required = source === 'main' || app?.['@_tools:node'] === 'replace';
      const enabled = app?.['@_android:allowBackup'];
      if ((required || enabled !== undefined) && (enabled ?? 'true') !== String(allowBackup)) invalid(manifest);
      for (const { attribute, resource } of expected) {
        const value = app?.['@_' + attribute];
        if (removed.includes(attribute) || ((required || value !== undefined) && value !== '@xml/' + resource))
          invalid(manifest);
      }
    }
    // A qualified resource or a release override can supersede the default XML.
    const res = path.join(directory, 'res');
    const folders = existsSync(res) ? readdirSync(res).filter((name) => name.startsWith('xml-')) : [];
    for (const folder of ['xml', ...folders]) {
      for (const { resource, scope } of expected) {
        const file = path.join(res, folder, resource + '.xml');
        if ((source !== 'main' || folder !== 'xml') && !existsSync(file)) continue;
        if (!isDeepStrictEqual(backupScope(readXml(file)), scope)) invalid(file);
      }
    }
  }
}

export function androidInputs(root, entry, purpose) {
  if (!matchesPurpose(entry, purpose)) throw new Error('BLOCKED_BY_ENV APK 用途与入口不符');
  const inputs =
    entry === 'index.ts'
      ? [...appInputs, 'dev/android-baseline-profile/app.gradle', 'dev/android-baseline-profile/profile']
      : [...appInputs, 'dev', 'tests/ui', 'tests/helpers', 'tests/fixtures'];
  // Local and proof builds reuse these Android sources. Release and smoke share a fresh prebuild.
  const required = [];
  if (purpose === 'local' || purpose === 'proof') {
    const { expo } = JSON.parse(readFileSync(path.join(root, 'app.json'), 'utf8'));
    assertBackupRules(root, expo.android.allowBackup);
    const main = 'android/app/src/main/java/' + expo.android.package.replaceAll('.', '/');
    required.push(main + '/MainApplication.kt', main + '/MainActivity.kt');
    inputs.push(
      'android/settings.gradle',
      'android/gradle.properties',
      'android/build.gradle',
      'android/app/build.gradle',
      'android/app/proguard-rules.pro',
      'android/app/src/main',
      'android/app/src/release'
    );
  }
  const media = '.codex-tmp/media-pressure-assets';
  if (entry === 'dev/media-pressure-proof/index.tsx') {
    for (const asset of [
      'video.mp4',
      'audio-0.wav',
      'audio-1.wav',
      'hls-video.mp4',
      'other.mp4',
      'hls-video.json',
      'manifest.json'
    ])
      inputs.push(`${media}/${asset}`);
  } else if (entry === 'dev/media-pressure-proof/image-cache-entry.tsx') {
    inputs.push(`${media}/topic-image-samples.json`);
  }
  return { entry, source: fingerprint(root, inputs, required), dependencies: fingerprint(root, dependencies) };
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
  assertSameInputs(inputs, androidInputs(root, inputs.entry, purpose));
  const identity = { ...inputs, ...checkout, purpose, buildId, sha256: apkDigest(apk) };
  recordAndroidArtifact(apk, identity);
  return identity;
}

const isSha256 = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value);

function checkReleaseManifest(release, root, apk, sha256, historical) {
  const { expo } = JSON.parse(readFileSync(path.join(root, 'app.json'), 'utf8'));
  const lock = path.join(root, 'package-lock.json');
  if (
    release?.apkName !== path.basename(apk) ||
    release.sha256 !== sha256 ||
    release.packageName !== expo.android.package ||
    release.versionName !== expo.version ||
    release.versionCode !== expo.android.versionCode ||
    typeof release.buildId !== 'string' ||
    !/^[a-f0-9]{32}$/i.test(release.buildId) ||
    typeof release.gitSha !== 'string' ||
    !/^[a-f0-9]{40}$/i.test(release.gitSha) ||
    !isSha256(release.signerSha256) ||
    !isSha256(release.packageLockSha256) ||
    (!historical && (!existsSync(lock) || release.packageLockSha256 !== apkDigest(lock)))
  )
    throw new Error('BLOCKED_BY_ENV 交付清单与目标应用、版本、依赖或 APK 不符');

  if (historical && !Object.hasOwn(release, 'artifact') && !Object.hasOwn(release, 'smokeArtifact')) return;
  const matchesBuild = (record, purpose) =>
    record?.purpose === purpose &&
    record.buildId === release.buildId &&
    record.revision === release.gitSha &&
    record.dirty === false &&
    isSha256(record.source) &&
    isSha256(record.dependencies) &&
    isSha256(record.sha256);
  const { artifact, smokeArtifact } = release;
  if (!matchesBuild(artifact, 'release')) throw new Error('BLOCKED_BY_ENV 正式包与交付清单构建身份不符');
  if (Object.hasOwn(release, 'smokeArtifact')) {
    if (!matchesBuild(smokeArtifact, 'smoke')) throw new Error('BLOCKED_BY_ENV 冒烟包与交付清单构建身份不符');
    assertSameInputs(artifact, smokeArtifact);
  }
}

export function checkAndroidArtifact(root, apk, { entry = 'index.ts', historical = false } = {}) {
  const sha256 = apkDigest(apk);
  const receipt = receiptPath(apk, sha256);
  const manifest = path.join(path.dirname(apk), 'release-manifest.json');
  let identity;
  if (existsSync(receipt)) {
    identity = JSON.parse(readFileSync(receipt, 'utf8'));
  } else if (entry === 'index.ts' && existsSync(manifest)) {
    const release = JSON.parse(readFileSync(manifest, 'utf8'));
    checkReleaseManifest(release, root, apk, sha256, historical);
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
    identity = release.artifact;
  } else {
    throw new Error(
      'BLOCKED_BY_ENV 缺少与 APK 内容匹配的构建记录。普通应用请用 npm run build:android:test，专项包请用对应构建入口。'
    );
  }
  if (!identity) throw new Error('BLOCKED_BY_ENV 旧构建缺少源码身份');
  if (
    identity.sha256 !== sha256 ||
    !identity.buildId ||
    !identity.source ||
    !identity.dependencies ||
    identity.entry !== entry ||
    !matchesPurpose(entry, identity.purpose)
  )
    throw new Error('BLOCKED_BY_ENV APK 用途、入口或摘要不符');
  if (!historical) assertSameInputs(identity, androidInputs(root, entry, identity.purpose));
  return { ...identity, scope: historical ? 'historical' : 'current' };
}
