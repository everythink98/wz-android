import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { apkDigest, androidInputs, checkAndroidArtifact, finishAndroidBuild } from './android-artifact.mjs';

test('receipts bind the actual APK bytes, entry, untracked sources and patches even in the same checkout', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'wz-build-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const apk = path.join(root, 'app.apk');
  mkdirSync(path.join(root, 'src'));
  mkdirSync(path.join(root, 'patches'));
  const build = (input, purpose = 'local') =>
    finishAndroidBuild(root, apk, input, 'fixture', purpose, { revision: 'same', dirty: true });
  writeFileSync(apk, 'first');
  const inputs = androidInputs(root);
  assert.throws(() => checkAndroidArtifact(root, apk, { historical: true }), /缺少/);
  const identity = build(inputs);
  assert.deepEqual(checkAndroidArtifact(root, apk), { ...identity, scope: 'current' });
  writeFileSync(path.join(root, 'src/new.ts'), 'feature');
  assert.throws(() => build(inputs), /source/);
  assert.throws(() => checkAndroidArtifact(root, apk), /source/);
  assert.equal(checkAndroidArtifact(root, apk, { historical: true }).scope, 'historical');
  build(androidInputs(root));
  writeFileSync(path.join(root, 'patches/a.patch'), 'new patch');
  assert.throws(() => checkAndroidArtifact(root, apk), /dependencies/);
  writeFileSync(apk, 'second');
  assert.throws(() => checkAndroidArtifact(root, apk), /缺少/);
  const entry = 'dev/visual-gallery/index.ts';
  build(androidInputs(root, entry), 'proof');
  assert.equal(checkAndroidArtifact(root, apk, { entry }).entry, entry);
  assert.throws(() => checkAndroidArtifact(root, apk, { historical: true }), /用途/);
  assert.throws(() => checkAndroidArtifact(root, apk, { entry: 'dev/composer-proof/index.tsx' }), /用途/);
});

test('a legacy release is only a historical comparison of the same app and version with an exact digest', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'wz-legacy-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const apk = path.join(root, 'app.apk');
  const manifest = path.join(root, 'release-manifest.json');
  writeFileSync(apk, 'old build');
  const android = { versionCode: 5, package: 'app.test' };
  writeFileSync(path.join(root, 'app.json'), JSON.stringify({ expo: { version: '1.1', android } }));
  const release = {
    buildId: 'b'.repeat(32),
    gitSha: 'a'.repeat(40),
    apkName: 'app.apk',
    sha256: apkDigest(apk),
    packageName: android.package,
    versionCode: 5,
    versionName: '1.1',
    packageLockSha256: 'd'.repeat(64),
    signerSha256: 'f'.repeat(64)
  };
  const compare = () => checkAndroidArtifact(root, apk, { historical: true });
  writeFileSync(manifest, JSON.stringify(release));
  assert.throws(() => checkAndroidArtifact(root, apk), /BLOCKED_BY_ENV/);
  const result = compare();
  assert.equal(result.scope, 'historical');
  assert.equal(result.revision, release.gitSha);
  assert.equal(result.source, null);
  assert.equal(result.dirty, null);
  const artifact = { ...androidInputs(root), buildId: release.buildId, sha256: release.sha256, purpose: 'release' };
  writeFileSync(manifest, JSON.stringify({ ...release, artifact }));
  assert.equal(compare().source, artifact.source);
  for (const mismatch of [{ versionCode: 6 }, { versionName: '1.2' }, { packageName: 'other' }]) {
    writeFileSync(manifest, JSON.stringify({ ...release, artifact, ...mismatch }));
    assert.throws(compare, /BLOCKED_BY_ENV/);
  }
  writeFileSync(manifest, JSON.stringify(release));
  assert.throws(() => checkAndroidArtifact(root, apk, { historical: true, entry: 'dev/fixture.ts' }), /BLOCKED_BY_ENV/);
  for (const mismatch of [
    { versionCode: 4 },
    { versionName: '1.0' },
    { packageName: 'other' },
    { gitSha: '' },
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
