// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import path from 'node:path';
import { buildDeviceProof, deviceProofFixture } from '../../scripts/device-proof-build.mjs';

vi.mock('node:child_process', () => ({ execFileSync: vi.fn() }));
const directories: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

it('builds a normal proof with its own entry and identity, without signing credentials or a crash activity', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'wz proof build-'));
  directories.push(root);
  vi.stubEnv('ENTRY_FILE', 'unexpected-entry.ts');
  vi.stubEnv('EXPO_OVERRIDE_METRO_CONFIG', 'unexpected-metro-config.cjs');
  vi.stubEnv('WZ_ANDROID_KEYSTORE_PASSWORD', 'fixture-secret');
  vi.mocked(execFileSync).mockImplementation((_cmd, argv) => {
    const build = (argv as string[])
      .find((item) => item.startsWith('-PwzProofBuildDir='))!
      .slice('-PwzProofBuildDir='.length);
    expect(build.startsWith(path.join(root, '.codex-tmp'))).toBe(true);
    expect(path.basename(build)).toBe('build');
    const output = path.join(build, 'outputs/apk/release/app-release.apk');
    mkdirSync(path.dirname(output), { recursive: true });
    writeFileSync(output, 'proof-apk');
    return Buffer.alloc(0);
  });
  const { apk, buildId } = buildDeviceProof(root, {
    name: 'composer-proof',
    entryFile: 'dev/composer-proof/index.tsx',
    scheme: 'wzcomposerproof'
  });
  const directory = path.dirname(apk);
  const manifest = readFileSync(path.join(directory, 'AndroidManifest.xml'), 'utf8');
  const init = readFileSync(path.join(directory, 'init.gradle'), 'utf8');
  expect(manifest).toContain('android:scheme="wzcomposerproof"');
  expect(manifest).not.toContain('DiagnosticsProofFaultActivity');
  expect(manifest).not.toContain('PRIVATE_STORAGE_PROOF');
  expect(init).toContain('dev/composer-proof/index.tsx');
  expect(init).toContain(buildId);
  expect(init).not.toContain('diagnostics-proof');
  expect(readFileSync(apk, 'utf8')).toBe('proof-apk');
  expect(execFileSync).toHaveBeenCalledWith(
    'java',
    expect.arrayContaining(['-I', path.join(directory, 'init.gradle'), ':app:assembleRelease', '--no-daemon']),
    expect.objectContaining({
      cwd: path.join(root, 'android'),
      env: expect.objectContaining({ NODE_ENV: 'production' })
    })
  );
  const options = vi.mocked(execFileSync).mock.calls[0][2] as { env: NodeJS.ProcessEnv };
  expect(options.env).not.toHaveProperty('ENTRY_FILE');
  expect(options.env).not.toHaveProperty('EXPO_OVERRIDE_METRO_CONFIG');
  expect(options.env).not.toHaveProperty('WZ_ANDROID_KEYSTORE_PASSWORD');
  expect(process.env.ENTRY_FILE).toBe('unexpected-entry.ts');
});

it('enables only the project storage override for a build with private storage', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'wz-private-proof-'));
  directories.push(root);
  vi.stubEnv('EXPO_OVERRIDE_METRO_CONFIG', 'unexpected-metro-config.cjs');
  vi.mocked(execFileSync).mockImplementation((_cmd, argv) => {
    const build = (argv as string[])
      .find((item) => item.startsWith('-PwzProofBuildDir='))!
      .slice('-PwzProofBuildDir='.length);
    expect(build.startsWith(path.join(root, '.codex-tmp'))).toBe(true);
    expect(path.basename(build)).toBe('build');
    const output = path.join(build, 'outputs/apk/release/app-release.apk');
    mkdirSync(path.dirname(output), { recursive: true });
    writeFileSync(output, 'private-proof-apk');
    return Buffer.alloc(0);
  });
  buildDeviceProof(root, {
    name: 'reader-storage-proof',
    entryFile: 'dev/reader-storage-proof/index.tsx',
    scheme: 'wzproof'
  });
  const options = vi.mocked(execFileSync).mock.calls[0][2] as { env: NodeJS.ProcessEnv };
  expect(options.env.EXPO_OVERRIDE_METRO_CONFIG).toBe(path.join(root, 'dev/reader-storage-proof/metro.config.cjs'));
  expect(process.env.EXPO_OVERRIDE_METRO_CONFIG).toBe('unexpected-metro-config.cjs');
});

it.each([
  'dev/reader-storage-proof/index.tsx',
  'dev/review-remediation-proof/index.tsx',
  'dev/visual-gallery/index.ts'
])('selects a private native sidecar and redirects SQLite for %s', (entryFile) => {
  const root = process.cwd();
  const fixture = deviceProofFixture(path.join(root, 'android'), path.join(root, '.codex-tmp/fixture'), {
    entryFile,
    scheme: 'wzfixturev2'
  });
  expect(fixture.privateStorage).toBe(true);
  expect(fixture.manifest).toContain('android:name="com.wz.reader.PRIVATE_STORAGE_PROOF" android:value="true"');
  const config = createRequire(import.meta.url)('../../dev/reader-storage-proof/metro.config.cjs');
  const native = { type: 'sourceFile', filePath: 'native-module' };
  // Metro shares a bare import's resolution between siblings in the same directory.
  const cache = new Map<string, typeof native>();
  const resolveFrom = (originModulePath: string, name: string) => {
    const key = path.join(path.dirname(originModulePath), name);
    if (!cache.has(key))
      cache.set(
        key,
        config.resolver.resolveRequest({ originModulePath, resolveRequest: () => native }, name, 'android')
      );
    return cache.get(key)!;
  };
  const binding = resolveFrom(path.join(root, 'dev/reader-storage-proof/bindings.ts'), 'expo-sqlite');
  const sql = resolveFrom(path.join(root, 'src/platform/storage/readerDataStore.ts'), 'expo-sqlite');
  expect(sql.filePath).toBe(realpathSync(path.join(root, 'dev/reader-storage-proof/sqlite/index.ts')));
  expect(binding).toEqual(sql);
  expect(resolveFrom(sql.filePath, 'expo-sqlite')).toEqual(native);
  expect(resolveFrom(path.join(root, entryFile), '@react-native-async-storage/async-storage')).toEqual(native);
});
