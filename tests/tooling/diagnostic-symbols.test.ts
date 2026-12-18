import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import {
  archiveDiagnosticSymbols,
  retraceNativeDiagnosticEvent,
  symbolicateDiagnosticEvent
} from '../../scripts/diagnostic-symbols.mjs';

const require = createRequire(import.meta.url);
const { SourceMapGenerator } = require('source-map');
const plugin = require('../../plugins/withDiagnosticJournal');
const fixtures: string[] = [];
afterEach(() => fixtures.splice(0).forEach((directory) => rmSync(directory, { recursive: true, force: true })));

function archivedFixture(isolated = false) {
  const root = mkdtempSync(path.join(tmpdir(), 'wz-diagnostic-symbols-'));
  fixtures.push(root);
  const androidDir = path.join(root, 'android');
  mkdirSync(androidDir, { recursive: true });
  const appBuildDir = isolated ? path.join(root, 'isolated') : path.join(androidDir, 'app/build');
  const sourceMapDirectory = path.join(appBuildDir, 'generated/sourcemaps/react/release');
  const mappingDirectory = path.join(appBuildDir, 'outputs/mapping/release');
  mkdirSync(sourceMapDirectory, { recursive: true });
  mkdirSync(mappingDirectory, { recursive: true });
  const buildId = 'a'.repeat(32);
  writeFileSync(path.join(androidDir, 'diagnostic-build.json'), JSON.stringify({ buildId: 'b'.repeat(32) }));
  const map = new SourceMapGenerator({ file: 'index.android.bundle' });
  map.addMapping({
    generated: { line: 1, column: 91826 },
    original: { line: 1, column: 1 },
    source: 'wrong.ts',
    name: 'wrong'
  });
  map.addMapping({
    generated: { line: 1, column: 91827 },
    original: { line: 12, column: 4 },
    source: 'app.ts',
    name: 'loadTopic'
  });
  writeFileSync(path.join(sourceMapDirectory, 'index.android.bundle.map'), map.toString());
  writeFileSync(
    path.join(mappingDirectory, 'mapping.txt'),
    [
      '# compiler: R8',
      'com.wz.reader.CrashOrigin -> a.b:',
      '# {"id":"sourceFile","fileName":"CrashOrigin.kt"}',
      '    1:1:void cause():42:42 -> a',
      '    1:1:void outer():99 -> a',
      ''
    ].join('\n')
  );
  const apk = path.join(root, 'test.apk');
  writeFileSync(apk, 'apk');
  const { directory } = archiveDiagnosticSymbols({
    rootDir: root,
    appBuildDir,
    buildId,
    apkPaths: [apk],
    gitSha: 'b'.repeat(40)
  });
  return { root, directory, buildId };
}

describe('diagnostic build evidence', () => {
  it('keeps inherited signing options out of both proof APK inspection and R8 Retrace (RELEASE-01)', async () => {
    const { directory, buildId } = archivedFixture();
    const received: [string | undefined, string | undefined][] = [];
    const recordChild = (env = process.env) => received.push([env.JAVA_OPTS, env._JAVA_OPTIONS]);
    vi.stubEnv('_JAVA_OPTIONS', '-Dorg.gradle.project.WZ_ANDROID_KEY_ALIAS=fixture');
    vi.stubEnv('JAVA_OPTS', '-Xmx1g');
    vi.resetModules();
    vi.doMock('node:child_process', () => ({
      execFileSync: (_command: string, _args: string[], options: { env?: NodeJS.ProcessEnv }) => {
        recordChild(options.env);
        return `Signer #1 certificate SHA-256 digest: ${'a'.repeat(64)}`;
      },
      spawnSync: (_command: string, _args: string[], options: { env?: NodeJS.ProcessEnv }) => {
        recordChild(options.env);
        return { status: 0, stdout: 'fixture result' };
      }
    }));
    try {
      const { deviceApkSignerSha256 } = await import('../../scripts/device-apk-signer.mjs');
      const { retraceNativeDiagnosticEvent } = await import('../../scripts/diagnostic-symbols.mjs');
      expect(deviceApkSignerSha256('fixture.jar', 'fixture.apk')).toBe('a'.repeat(64));
      expect(
        retraceNativeDiagnosticEvent({ buildId, stack: 'fixture' }, directory, {
          retraceJar: path.join(directory, 'mapping.txt')
        })
      ).toBe('fixture result');
      expect(received).toEqual([
        ['-Xmx1g', undefined],
        ['-Xmx1g', undefined]
      ]);
    } finally {
      vi.doUnmock('node:child_process');
      vi.resetModules();
      vi.unstubAllEnvs();
    }
  });

  it('archives both maps from the same private application build as the release APK (RELEASE-01)', () => {
    const { directory, buildId } = archivedFixture(true);
    const manifest = JSON.parse(readFileSync(path.join(directory, 'manifest.json'), 'utf8'));
    expect(manifest.buildId).toBe(buildId);
    expect(manifest.mappingSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(manifest.sourceMapSha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it('publishes a single consistent artifact set when conflicting archives race for a new build ID', async () => {
    const first = archivedFixture();
    const second = archivedFixture();
    writeFileSync(path.join(second.root, 'test.apk'), 'different APK');
    const rootDir = mkdtempSync(path.join(tmpdir(), 'wz-symbol-publish-'));
    fixtures.push(rootDir);
    const barrier = new SharedArrayBuffer(2 * Int32Array.BYTES_PER_ELEMENT);
    const workerCode = `
      const { workerData, parentPort } = require('node:worker_threads');
      const fs = require('node:fs');
      const slots = new Int32Array(workerData.barrier);
      function meet(index) {
        if (Atomics.add(slots, index, 1) === 0) Atomics.wait(slots, index, 1, 5000);
        else Atomics.notify(slots, index);
      }
      const exists = fs.existsSync;
      fs.existsSync = (file) => {
        const found = exists(file);
        if (!found && file === workerData.manifest) meet(1);
        return found;
      };
      require('node:module').syncBuiltinESMExports();
      import(workerData.module).then(({ archiveDiagnosticSymbols }) => {
        meet(0);
        archiveDiagnosticSymbols(workerData.options);
        parentPort.postMessage('published');
      }).catch((error) => parentPort.postMessage(error.message));
    `;
    const archive = (source: string) =>
      new Promise<string>((resolve, reject) => {
        const worker = new Worker(workerCode, {
          eval: true,
          workerData: {
            barrier,
            module: pathToFileURL(path.resolve('scripts/diagnostic-symbols.mjs')).href,
            manifest: path.join(rootDir, 'diagnostic-symbols', first.buildId, 'manifest.json'),
            options: {
              rootDir,
              appBuildDir: path.join(source, 'android/app/build'),
              buildId: first.buildId,
              apkPaths: [path.join(source, 'test.apk')],
              gitSha: 'b'.repeat(40)
            }
          }
        });
        worker.on('message', resolve);
        worker.on('error', reject);
      });
    const results = await Promise.all([archive(first.root), archive(second.root)]);
    expect(results.sort()).toEqual(['Diagnostic build identity already has different artifacts.', 'published']);
  });
  it('registers before application initialization and keeps the build identity stable on repeated injection', () => {
    const template =
      'PackageList(this).packages.apply {\n}\noverride fun onCreate() {\n super.onCreate()\n loadReactNative(this)\n}';
    const first = plugin.injectDiagnosticStartup(template);
    expect(plugin.injectDiagnosticStartup(first)).toBe(first);
    expect(first.indexOf('DiagnosticJournal.install(this,')).toBeLessThan(first.indexOf('loadReactNative(this)'));
    const gradle = plugin.injectDiagnosticBuildId('android { defaultConfig { } }', 'a'.repeat(32));
    expect(plugin.injectDiagnosticBuildId(gradle, 'a'.repeat(32))).toBe(gradle);
    expect(() => plugin.injectDiagnosticBuildId('defaultConfig {}', 'PRIVATE_INVALID')).toThrow();
  });

  it('archives exact symbols and restores a bytecode offset without changing the column', () => {
    const { directory, buildId, root } = archivedFixture();
    const stack = 'TypeError\n    at [frame] (address at [bundle]:1:91827)';
    expect(symbolicateDiagnosticEvent({ buildId, stack }, directory)).toContain('loadTopic (app.ts:12:4)');
    expect(
      symbolicateDiagnosticEvent(
        { buildId, stack: stack.replace('address at ', ''), stackFormat: 'rn-parsed' },
        directory
      )
    ).toContain('app.ts:12:4');
    expect(symbolicateDiagnosticEvent({ buildId, stack: stack.replace('address at ', '') }, directory)).toContain(
      'wrong.ts:1:1'
    );
    expect(() => symbolicateDiagnosticEvent({ buildId: 'c'.repeat(32), stack }, directory)).toThrow('does not match');
    expect(JSON.parse(readFileSync(path.join(directory, 'manifest.json'), 'utf8')).apks[0].sha256).toMatch(
      /^[a-f0-9]{64}$/
    );
    writeFileSync(path.join(directory, 'index.android.bundle.map'), 'damaged');
    expect(() => symbolicateDiagnosticEvent({ buildId, stack }, directory)).toThrow('checksum');
    expect(
      archiveDiagnosticSymbols({
        rootDir: root,
        appBuildDir: path.join(root, 'android/app/build'),
        buildId,
        apkPaths: [path.join(root, 'test.apk')],
        gitSha: 'b'.repeat(40)
      }).directory
    ).toBe(directory);
    expect(symbolicateDiagnosticEvent({ buildId, stack }, directory)).toContain('loadTopic (app.ts:12:4)');
  });

  // The real Java/R8 process has a 30s limit, plus test-runner overhead.
  it('uses official Retrace to recover class, source line and inlined frames from a sanitized native stack', () => {
    const { directory, buildId } = archivedFixture();
    const stack =
      'java.lang.IllegalStateException\n    at a.b.a([source]:1)\n    at android.app.Activity.performCreate([source]:9000)';
    const restored = retraceNativeDiagnosticEvent({ buildId, stack }, directory);
    expect(restored).toContain('com.wz.reader.CrashOrigin.cause(CrashOrigin.kt:42)');
    expect(restored).toContain('com.wz.reader.CrashOrigin.outer(CrashOrigin.kt:99)');
    expect(restored).toContain('android.app.Activity.performCreate');
    expect(() => retraceNativeDiagnosticEvent({ buildId: 'c'.repeat(32), stack }, directory)).toThrow('does not match');
    writeFileSync(path.join(directory, 'mapping.txt'), 'damaged');
    expect(() => retraceNativeDiagnosticEvent({ buildId, stack }, directory)).toThrow('checksum');
  }, 35_000);

  it('continues past older sessions and reports every skipped build while symbolizing matching JS and native events', () => {
    const { directory, buildId, root } = archivedFixture();
    const old = 'c'.repeat(32);
    const log = path.join(root, 'synthetic-export.jsonl');
    const stack = 'Error\n    at [frame] (address at [bundle]:1:91827)';
    writeFileSync(
      log,
      [
        { operation: 'js-error', buildId: old, stack },
        { operation: 'native-crash', buildId: old, stack: 'a.b' },
        { operation: 'unhandled-rejection', stack },
        { operation: 'js-error', buildId, stack },
        { operation: 'native-crash', buildId, stack: 'java.lang.IllegalStateException\n    at a.b.a([source]:1)' }
      ]
        .map((event) => JSON.stringify(event))
        .join('\n')
    );
    const result = spawnSync(
      process.execPath,
      [path.join(process.cwd(), 'scripts/symbolicate-diagnostic.mjs'), '--log', log, '--symbols', directory],
      { encoding: 'utf8' }
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('loadTopic (app.ts:12:4)');
    expect(result.stdout).toContain('CrashOrigin.cause(CrashOrigin.kt:42)');
    const summary = JSON.parse(result.stderr.trim());
    expect(summary).toMatchObject({ buildId, symbolicated: 2, skipped: 3, skippedBuilds: { [old]: 2, unknown: 1 } });
  }, 35_000);
});
