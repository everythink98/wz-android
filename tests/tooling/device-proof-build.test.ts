// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { XMLParser } from 'fast-xml-parser';
import { buildDeviceProof, deviceProofFixture } from '../../scripts/device-proof-build.mjs';
import { checkAndroidArtifact } from '../../scripts/android-artifact.mjs';
import { writeAndroidStartupFixture } from './androidStartupFixture.mjs';
import { temporaryDirectory } from './temporaryDirectory';

vi.mock('node:child_process', () => ({ execFileSync: vi.fn() }));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

it('refreshes stale web styles from Less before Gradle packages a visual proof', async () => {
  const scratch = path.resolve('.codex-tmp');
  mkdirSync(scratch, { recursive: true });
  const root = temporaryDirectory('proof-styles-', scratch);
  writeAndroidStartupFixture(root);
  for (const dir of ['scripts', 'src/ui/composer', 'src/platform/web']) {
    mkdirSync(path.join(root, dir), { recursive: true });
  }
  const script = 'scripts/build-composer-editor.mjs';
  copyFileSync(script, path.join(root, script));
  writeFileSync(path.join(root, 'src/ui/composer/editorRuntime.tsx'), "import './editor.less'; document.title='test';");
  writeFileSync(path.join(root, 'src/ui/composer/editor.less'), 'body {padding: 1px;}');
  writeFileSync(path.join(root, 'src/platform/web/_media.less'), '@color: red;');
  writeFileSync(path.join(root, 'src/platform/web/svgPoster.less'), "@import '_media'; body {color: @color;}");
  const styles = path.join(root, 'src/platform/web/styles.generated.json');
  writeFileSync(styles, JSON.stringify({ svgPoster: 'stale' }));
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  vi.mocked(execFileSync).mockImplementation((cmd, argv) => {
    if (cmd === process.execPath) {
      expect(argv).toEqual([script]);
      return actual.execFileSync(cmd, [script], { cwd: root });
    }
    expect(cmd).toBe('java');
    expect(JSON.parse(readFileSync(styles, 'utf8')).svgPoster).toContain('color: red');
    const build = (argv as string[])
      .find((arg) => arg.startsWith('-PwzProofBuildDir='))!
      .slice('-PwzProofBuildDir='.length);
    const output = path.join(build, 'outputs/apk/release/app-release.apk');
    mkdirSync(path.dirname(output), { recursive: true });
    writeFileSync(output, 'proof-apk');
    return Buffer.alloc(0);
  });
  buildDeviceProof(root, { name: 'visual', entryFile: 'dev/visual-gallery/index.ts', scheme: 'wzvisual' });
});

function mockProofBuild(root: string, apk: string) {
  writeAndroidStartupFixture(root);
  vi.mocked(execFileSync).mockImplementation((_cmd, argv) => {
    if (_cmd === process.execPath) return Buffer.alloc(0);
    const build = (argv as string[])
      .find((item) => item.startsWith('-PwzProofBuildDir='))!
      .slice('-PwzProofBuildDir='.length);
    expect(build.startsWith(path.join(root, '.codex-tmp'))).toBe(true);
    expect(path.basename(build)).toBe('build');
    const output = path.join(build, 'outputs/apk/release/app-release.apk');
    mkdirSync(path.dirname(output), { recursive: true });
    writeFileSync(output, apk);
    return Buffer.alloc(0);
  });
}

it('builds a normal proof with its own entry and identity, without signing credentials or a crash activity', () => {
  const root = temporaryDirectory('wz proof build-');
  vi.stubEnv('ENTRY_FILE', 'unexpected-entry.ts');
  vi.stubEnv('EXPO_OVERRIDE_METRO_CONFIG', 'unexpected-metro-config.cjs');
  vi.stubEnv('WZ_ANDROID_KEYSTORE_PASSWORD', 'fixture-secret');
  mockProofBuild(root, 'proof-apk');
  vi.stubEnv('EXPO_PUBLIC_USE_RN_FETCH', '0');
  const { apk, buildId, artifact } = buildDeviceProof(root, {
    name: 'composer-proof',
    entryFile: 'dev/composer-proof/index.tsx',
    scheme: 'wzcomposerproof'
  });
  const directory = path.dirname(apk);
  const manifest = readFileSync(path.join(directory, 'AndroidManifest.xml'), 'utf8');
  const init = readFileSync(path.join(directory, 'init.gradle'), 'utf8');
  expect(manifest).toContain('android:scheme="wzcomposerproof"');
  expect(manifest).not.toContain('DiagnosticsProofFaultActivity');
  expect(init).toContain('dev/composer-proof/index.tsx');
  expect(init).toContain(buildId);
  expect(init).not.toContain('diagnostics-proof');
  expect(readFileSync(apk, 'utf8')).toBe('proof-apk');
  expect(checkAndroidArtifact(root, apk, { entry: 'dev/composer-proof/index.tsx' })).toEqual({
    ...artifact,
    scope: 'current'
  });
  expect(artifact.buildId).toBe(buildId);
  expect(execFileSync).toHaveBeenCalledWith(
    'java',
    expect.arrayContaining(['-I', path.join(directory, 'init.gradle'), ':app:assembleRelease', '--no-daemon']),
    expect.objectContaining({
      cwd: path.join(root, 'android'),
      env: expect.objectContaining({ NODE_ENV: 'production' })
    })
  );
  for (const [, , options] of vi.mocked(execFileSync).mock.calls) {
    const { env } = options as { env: NodeJS.ProcessEnv };
    expect(env).not.toHaveProperty('ENTRY_FILE');
    expect(env).not.toHaveProperty('EXPO_OVERRIDE_METRO_CONFIG');
    expect(env.EXPO_PUBLIC_USE_RN_FETCH).toBe('1');
    expect(env).not.toHaveProperty('WZ_ANDROID_KEYSTORE_PASSWORD');
  }
  expect(process.env.ENTRY_FILE).toBe('unexpected-entry.ts');
});

it.each([
  'dev/reader-storage-proof/index.tsx',
  'dev/review-remediation-proof/index.tsx',
  'dev/visual-gallery/index.ts'
])('builds %s with the ordinary storage modules in the isolated app', (entryFile) => {
  const root = temporaryDirectory('wz-isolated-proof-');
  vi.stubEnv('EXPO_OVERRIDE_METRO_CONFIG', 'unexpected-metro-config.cjs');
  mockProofBuild(root, 'proof-apk');
  const { apk } = buildDeviceProof(root, { name: 'storage', entryFile, scheme: 'wzfixturev2' });
  const options = vi.mocked(execFileSync).mock.calls.find(([cmd]) => cmd === 'java')![2] as { env: NodeJS.ProcessEnv };
  expect(options.env).not.toHaveProperty('EXPO_OVERRIDE_METRO_CONFIG');
  const { manifest, init } = deviceProofFixture(path.join(root, 'android'), path.dirname(apk), {
    entryFile,
    scheme: 'wzfixturev2'
  });
  expect(init).toContain("applicationId = 'com.wz.reader.probe'");
  const host = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '' }).parse(manifest).manifest.application
    .activity;
  expect(host['android:name']).toBe('com.wz.reader.MainActivity');
  expect(host['tools:node']).toBe('mergeOnlyAttributes');
  expect(host['android:configChanges']).toBeUndefined();
  expect(
    host['intent-filter'].flatMap((filter: { data?: Record<string, string> }) => filter.data?.['android:scheme'] ?? [])
  ).toEqual(['wzfixturev2']);
});
