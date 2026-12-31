import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { collectModuleImports } from './check-architecture.mjs';
import { writeAndroidStartupFixture } from '../tests/tooling/androidStartupFixture.mjs';
import { evidence, reusable } from './verification-evidence.mjs';
import {
  apkDigest,
  androidInputs,
  checkAndroidArtifact,
  checkReplayInputs,
  finishAndroidBuild,
  recordReplayInput,
  recordAndroidArtifact
} from './android-artifact.mjs';

function localProject(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'wz-build-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const startup = writeAndroidStartupFixture(root);
  const apk = path.join(root, 'app.apk');
  writeFileSync(apk, 'fixture');
  return { root, startup, apk };
}

for (const [purpose, entry] of [
  ['local', 'index.ts'],
  ['proof', 'dev/e2e/index.tsx']
]) {
  for (const file of ['MainActivity.kt', 'MainApplication.kt']) {
    test(`${purpose} rejects a changed ${file} during assembly and before reuse (RELEASE-01)`, (t) => {
      const { root, startup, apk } = localProject(t);
      const inputs = androidInputs(root, entry, purpose);
      const build = () => finishAndroidBuild(root, apk, inputs, 'fixture', purpose, {});
      const check = () => checkAndroidArtifact(root, apk, { entry });
      build();
      assert.equal(check().scope, 'current');
      writeFileSync(path.join(startup, file), 'changed');
      assert.throws(check, /source/);
      writeFileSync(apk, 'new candidate');
      assert.throws(build, /source/);
      assert.throws(check, /缺少/);
      rmSync(path.join(startup, file));
      assert.throws(() => androidInputs(root, entry, purpose), /BLOCKED_BY_ENV/);
    });
  }

  test(`${purpose} checks the reused prebuild at assembly and before reuse (RELEASE-01)`, (t) => {
    const { root, apk } = localProject(t);
    for (const file of [
      'android/settings.gradle',
      'android/gradle.properties',
      'android/build.gradle',
      'android/app/build.gradle',
      'android/app/proguard-rules.pro',
      'android/app/src/main/AndroidManifest.xml',
      'android/app/src/main/res/xml/reader_backup_rules.xml',
      'android/app/src/main/java/example/fixture/Example.kt',
      'android/app/src/release/AndroidManifest.xml'
    ]) {
      const source = path.join(root, file);
      mkdirSync(path.dirname(source), { recursive: true });
      if (!existsSync(source)) writeFileSync(source, file.endsWith('.xml') ? '<manifest/>' : 'original');
      const inputs = androidInputs(root, entry, purpose);
      const build = () => finishAndroidBuild(root, apk, inputs, 'fixture', purpose, {});
      build();
      appendFileSync(source, '\n');
      assert.throws(build, /source/, file);
      assert.throws(() => checkAndroidArtifact(root, apk, { entry }), /source/, file);
      assert.equal(checkAndroidArtifact(root, apk, { entry, historical: true }).scope, 'historical');
    }
  });

  test(`${purpose} rejects stale generated backup rules before assembly, registration and reuse (RELEASE-01)`, (t) => {
    const { root, apk } = localProject(t);
    const main = path.join(root, 'android/app/src/main');
    const inputs = () => androidInputs(root, entry, purpose);
    const original = inputs();
    finishAndroidBuild(root, apk, original, 'fixture', purpose, {});
    const stale = /BLOCKED_BY_ENV.*备份.*重新生成/;
    const oldRule = '<include domain="sharedpref" path="."/>';
    const legacy = 'res/xml/reader_backup_rules.xml';
    const modern = 'res/xml/reader_data_extraction_rules.xml';
    for (const [file, before, after] of [
      ['AndroidManifest.xml', '@xml/reader_backup_rules', '@xml/obsolete'],
      ['AndroidManifest.xml', 'android:dataExtractionRules', 'android:unrelated'],
      ['AndroidManifest.xml', '<application ', '<application android:allowBackup="false" '],
      [legacy, '</full-backup-content>', oldRule + '</full-backup-content>'],
      [modern, '</cloud-backup>', oldRule + '</cloud-backup>'],
      [modern, '</device-transfer>', oldRule + '</device-transfer>'],
      [modern, 'SQLite/reader-data.db-wal', 'SQLite/reader-data.db'],
      [legacy, '</full-backup-content>', ''],
      [legacy, 'domain="file"', 'domain="database"']
    ]) {
      const target = path.join(main, file);
      const valid = readFileSync(target, 'utf8');
      writeFileSync(target, valid.replace(before, after));
      assert.throws(inputs, stale, file);
      assert.throws(() => finishAndroidBuild(root, apk, original, 'fixture', purpose, {}), stale);
      assert.throws(() => checkAndroidArtifact(root, apk, { entry }), stale);
      writeFileSync(target, valid);
    }
    assert.equal(checkAndroidArtifact(root, apk, { entry }).scope, 'current');
    rmSync(path.join(main, modern));
    assert.throws(inputs, stale);
  });

  test(`${purpose} receipts without startup inputs are historical only (RELEASE-02)`, (t) => {
    const { root, apk } = localProject(t);
    // This minimal project has no dev or baseline files. Its old source set was identical to release.
    const old = androidInputs(root, 'index.ts', 'release');
    recordAndroidArtifact(apk, { ...old, entry, purpose, buildId: 'old', sha256: apkDigest(apk) });
    assert.throws(() => checkAndroidArtifact(root, apk, { entry }), /source/);
    assert.equal(checkAndroidArtifact(root, apk, { entry, historical: true }).scope, 'historical');
  });
}

test('checks release manifest and qualified XML overrides of the default backup scope (RELEASE-01)', (t) => {
  const { root } = localProject(t);
  const inputs = () => androidInputs(root, 'index.ts', 'local');
  const src = path.join(root, 'android/app/src');
  const rule = 'reader_backup_rules.xml';
  const valid = readFileSync(path.join(src, 'main/res/xml', rule), 'utf8');
  for (const folder of ['main/res/xml-v30', 'release/res/xml']) {
    const target = path.join(src, folder, rule);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, valid.replace('domain="file"', 'domain="sharedpref"'));
    assert.throws(inputs, /备份/);
    writeFileSync(target, valid);
    assert.doesNotThrow(inputs);
  }
  const manifest = path.join(src, 'release/AndroidManifest.xml');
  writeFileSync(
    manifest,
    '<manifest xmlns:tools="http://schemas.android.com/tools"><application tools:remove="android:fullBackupContent"/></manifest>'
  );
  assert.throws(inputs, /备份/);
});

test('release and smoke sample the same inputs independently of an existing prebuild (RELEASE-01)', (t) => {
  const { root, apk, startup } = localProject(t);
  const inputs = androidInputs(root, 'index.ts', 'release');
  recordAndroidArtifact(apk, { ...inputs, purpose: 'smoke', buildId: 'release', sha256: apkDigest(apk) });
  writeFileSync(path.join(startup, 'MainActivity.kt'), 'regenerated');
  writeFileSync(path.join(root, 'android/app/src/main/AndroidManifest.xml'), 'regenerated');
  writeFileSync(path.join(root, 'android/app/build.gradle'), 'regenerated');
  rmSync(path.join(startup, 'MainApplication.kt'));
  assert.deepEqual(androidInputs(root, 'index.ts', 'release'), inputs);
  assert.equal(checkAndroidArtifact(root, apk).scope, 'current');
});

test('receipts bind the actual APK bytes, entry, untracked sources and patches even in the same checkout', (t) => {
  const { root, apk } = localProject(t);
  mkdirSync(path.join(root, 'src'));
  mkdirSync(path.join(root, 'patches'));
  const build = (input, purpose = 'local') =>
    finishAndroidBuild(root, apk, input, 'fixture', purpose, { revision: 'same', dirty: true });
  const inputs = androidInputs(root, 'index.ts', 'local');
  assert.throws(() => checkAndroidArtifact(root, apk, { historical: true }), /缺少/);
  const identity = build(inputs);
  assert.deepEqual(checkAndroidArtifact(root, apk), { ...identity, scope: 'current' });
  writeFileSync(path.join(root, 'src/new.ts'), 'feature');
  assert.throws(() => build(inputs), /source/);
  assert.throws(() => checkAndroidArtifact(root, apk), /source/);
  assert.equal(checkAndroidArtifact(root, apk, { historical: true }).scope, 'historical');
  build(androidInputs(root, 'index.ts', 'local'));
  writeFileSync(path.join(root, 'patches/a.patch'), 'new patch');
  assert.throws(() => checkAndroidArtifact(root, apk), /dependencies/);
  writeFileSync(apk, 'second');
  assert.throws(() => checkAndroidArtifact(root, apk), /缺少/);
  const entry = 'dev/visual-gallery/index.ts';
  build(androidInputs(root, entry, 'proof'), 'proof');
  assert.equal(checkAndroidArtifact(root, apk, { entry }).entry, entry);
  assert.throws(() => checkAndroidArtifact(root, apk, { historical: true }), /用途/);
  assert.throws(() => checkAndroidArtifact(root, apk, { entry: 'dev/composer-proof/index.tsx' }), /用途/);
});

test('ordinary APK receipts follow the approved profile and its Gradle configuration only (RELEASE-01)', (t) => {
  const { root, apk } = localProject(t);
  const dir = path.join(root, 'dev/android-baseline-profile');
  mkdirSync(path.join(dir, 'profile'), { recursive: true });
  for (const file of ['app.gradle', 'profile/baseline-prof.txt', 'profile/startup-prof.txt']) {
    writeFileSync(path.join(dir, file), 'initial');
    const inputs = androidInputs(root, 'index.ts', 'local');
    finishAndroidBuild(root, apk, inputs, 'fixture', 'local', { revision: 'same', dirty: false });
    writeFileSync(path.join(dir, 'notes.txt'), file);
    assert.equal(checkAndroidArtifact(root, apk).scope, 'current');
    writeFileSync(path.join(dir, file), 'new');
    assert.throws(() => checkAndroidArtifact(root, apk), /source/);
  }
});

function releaseFixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'wz-legacy-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const apk = path.join(root, 'app.apk');
  const manifest = path.join(root, 'release-manifest.json');
  writeFileSync(apk, 'old build');
  const android = { versionCode: 5, package: 'app.test' };
  writeFileSync(path.join(root, 'app.json'), JSON.stringify({ expo: { version: '1.1', android } }));
  const lock = path.join(root, 'package-lock.json');
  writeFileSync(lock, '{}');
  const release = {
    buildId: 'b'.repeat(32),
    gitSha: 'a'.repeat(40),
    apkName: 'app.apk',
    sha256: apkDigest(apk),
    packageName: android.package,
    versionCode: 5,
    versionName: '1.1',
    packageLockSha256: apkDigest(lock),
    signerSha256: 'f'.repeat(64)
  };
  return { root, apk, manifest, release };
}

test('a legacy release is only a historical comparison of the same app and version with an exact digest', (t) => {
  const { root, apk, manifest, release } = releaseFixture(t);
  const compare = () => checkAndroidArtifact(root, apk, { historical: true });
  writeFileSync(manifest, JSON.stringify(release));
  assert.throws(() => checkAndroidArtifact(root, apk), /BLOCKED_BY_ENV/);
  const result = compare();
  assert.equal(result.scope, 'historical');
  assert.equal(result.revision, release.gitSha);
  assert.equal(result.source, null);
  assert.equal(result.dirty, null);
  assert.throws(() => checkAndroidArtifact(root, apk, { historical: true, entry: 'dev/fixture.ts' }), /BLOCKED_BY_ENV/);
  for (const mismatch of [
    { versionCode: 4 },
    { versionName: '1.0' },
    { packageName: 'other' },
    { gitSha: '' },
    { gitSha: [release.gitSha] },
    { apkName: 'another.apk' },
    { artifact: null }
  ]) {
    writeFileSync(manifest, JSON.stringify({ ...release, ...mismatch }));
    assert.throws(compare, /BLOCKED_BY_ENV/);
  }
  writeFileSync(manifest, JSON.stringify(release));
  writeFileSync(apk, 'different build');
  assert.throws(compare, /BLOCKED_BY_ENV/);
});

for (const historical of [false, true]) {
  test(`matches release metadata to the selected APK and its build (historical=${historical}, RELEASE-01)`, (t) => {
    const { root, apk, manifest, release } = releaseFixture(t);
    const artifact = {
      ...androidInputs(root, 'index.ts', 'release'),
      buildId: release.buildId,
      revision: release.gitSha,
      dirty: false,
      sha256: release.sha256,
      purpose: 'release'
    };
    const smokeArtifact = { ...artifact, purpose: 'smoke', sha256: 'e'.repeat(64) };
    const check = (override = {}) => {
      writeFileSync(manifest, JSON.stringify({ ...release, artifact, smokeArtifact, ...override }));
      return checkAndroidArtifact(root, apk, { historical });
    };
    assert.deepEqual(check(), { ...artifact, scope: historical ? 'historical' : 'current' });
    for (const conflict of [
      { versionCode: 6 },
      { versionName: '1.2' },
      { packageName: 'other' },
      { apkName: 'other.apk' },
      { sha256: '9'.repeat(64) },
      { gitSha: 'c'.repeat(40) },
      { buildId: 'f'.repeat(32) },
      { artifact: undefined },
      { signerSha256: [release.signerSha256] },
      { artifact: { ...artifact, source: 'invalid' }, smokeArtifact: undefined },
      { artifact: { ...artifact, revision: undefined } },
      { artifact: { ...artifact, sha256: smokeArtifact.sha256 } },
      { artifact: { ...artifact, purpose: 'local' } },
      { artifact: { ...artifact, dirty: true } },
      { smokeArtifact: { ...smokeArtifact, buildId: 'a'.repeat(32) } },
      { smokeArtifact: { ...smokeArtifact, purpose: 'release' } },
      { smokeArtifact: { ...smokeArtifact, sha256: [smokeArtifact.sha256] } },
      { smokeArtifact: { ...smokeArtifact, source: 'b'.repeat(64) } }
    ]) {
      assert.throws(() => check(conflict), /BLOCKED_BY_ENV/, JSON.stringify(conflict));
    }
    const differentLock = { packageLockSha256: 'd'.repeat(64) };
    if (historical) assert.equal(check(differentLock).scope, 'historical');
    else assert.throws(() => check(differentLock), /BLOCKED_BY_ENV/);
    writeFileSync(path.join(root, 'index.ts'), 'changed');
    if (historical) assert.equal(check().source, artifact.source);
    else assert.throws(() => check(), /source/);
  });
}

test('proof APKs track native code, resources and build scripts, excluding test and generated files', (t) => {
  const { root } = localProject(t);
  const source = () => androidInputs(root, 'dev/composer-proof/index.tsx', 'proof').source;
  function write(file) {
    const target = path.join(root, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, 'changed');
  }
  for (const file of [
    'modules/forum-platform/android/src/main/Example.kt',
    'modules/forum-platform/android/src/main/AndroidManifest.xml',
    'modules/forum-platform/android/src/main/res/xml/provider.xml',
    'modules/forum-platform/android/src/main/assets/bundled.ad',
    'modules/forum-content-selection/android/src/main/Selection.kt',
    'scripts/device-proof-build.mjs'
  ]) {
    const previous = source();
    write(file);
    assert.notEqual(source(), previous, file);
  }
  const previous = source();
  write('modules/forum-platform/android/build/generated/output.kt');
  write('modules/forum-platform/android/src/test/ExampleTest.kt');
  write('modules/forum-platform/android/src/androidTest/ExampleInstrumentedTest.kt');
  assert.equal(source(), previous);
});

test('a changed host gesture invalidates its replay result without rebuilding any APK', (t) => {
  const { root } = localProject(t);
  const file = 'dev/composer-proof/submit.ad';
  const input = path.join(root, file);
  mkdirSync(path.dirname(input), { recursive: true });
  writeFileSync(input, 'press label="Send"');
  const proofs = () =>
    ['dev/composer-proof/index.tsx', 'dev/e2e/index.tsx', 'dev/media-pressure-proof/index.tsx'].map((entry) =>
      androidInputs(root, entry, 'proof')
    );
  const before = proofs();
  const replays = {};
  writeFileSync(input, 'press label="Cancel"');
  assert.deepEqual(proofs(), before);
  recordReplayInput(root, replays, input);
  const plan = { scope: 'composer:device', checks: ['submit'], inputs: { artifact: before[0], replays } };
  const result = evidence({ ...plan, status: 'PASS', startedAt: Date.now() });
  assert.ok(reusable(result, plan));
  writeFileSync(input, 'press label="Send"');
  assert.throws(() => checkReplayInputs(root, replays), /Replay/);
  const current = {};
  recordReplayInput(root, current, input);
  assert.equal(reusable(result, { ...plan, inputs: { ...plan.inputs, replays: current } }), false);
});

const proofFixtures = [
  ['dev/composer-proof/index.tsx', 'dev/composer-proof/index.tsx'],
  ['dev/composer-proof/index.tsx', 'tests/helpers/jsonResponse.ts'],
  ['dev/e2e/index.tsx', 'tests/fixtures/v2exRead.ts'],
  ['dev/review-remediation-proof/index.tsx', 'tests/helpers/notificationState.ts'],
  ['dev/visual-gallery/index.ts', 'tests/fixtures/linuxDoConnectEvidence.ts']
];
for (const entry of ['dev/media-pressure-proof/index.tsx', 'dev/media-pressure-proof/image-cache-entry.tsx']) {
  const source = readFileSync(path.resolve(import.meta.dirname, '..', entry), 'utf8');
  const imports = collectModuleImports(ts.createSourceFile(entry, source, ts.ScriptTarget.Latest));
  const assets = [...imports]
    .map((specifier) => path.posix.join(path.posix.dirname(entry), specifier))
    .filter((file) => file.startsWith('.codex-tmp/media-pressure-assets/'));
  assert.ok(assets.length, entry);
  for (const file of assets) proofFixtures.push([entry, file]);
}

for (const [entry, fixture] of proofFixtures) {
  test(`changing ${fixture} invalidates the ${entry} APK at build and reuse`, (t) => {
    const { root, apk } = localProject(t);
    const input = path.join(root, fixture);
    mkdirSync(path.dirname(input), { recursive: true });
    writeFileSync(input, 'old');
    const ordinary = androidInputs(root, 'index.ts', 'local');
    const proof = androidInputs(root, entry, 'proof');
    const build = () => finishAndroidBuild(root, apk, proof, 'fixture', 'proof', {});
    build();
    assert.equal(checkAndroidArtifact(root, apk, { entry }).scope, 'current');
    if (fixture.startsWith('.codex-tmp/')) {
      writeFileSync(path.join(path.dirname(input), 'scratch.m3u8'), 'not bundled');
      assert.equal(checkAndroidArtifact(root, apk, { entry }).scope, 'current');
    }
    writeFileSync(input, 'changed');
    assert.deepEqual(androidInputs(root, 'index.ts', 'local'), ordinary);
    assert.throws(build, /source/);
    assert.throws(() => checkAndroidArtifact(root, apk, { entry }), /source/);
  });
}
