import { describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { temporaryDirectory } from './temporaryDirectory';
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

function archivedFixture(isolated = false, variant = '') {
  const root = temporaryDirectory('wz-diagnostic-symbols-');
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
    source: `app${variant}.ts`,
    name: 'loadTopic'
  });
  writeFileSync(path.join(sourceMapDirectory, 'index.android.bundle.map'), map.toString());
  writeFileSync(
    path.join(mappingDirectory, 'mapping.txt'),
    [
      '# compiler: R8',
      `com.wz.reader.CrashOrigin${variant} -> a.b:`,
      '# {"id":"sourceFile","fileName":"CrashOrigin.kt"}',
      '    1:1:void cause():42:42 -> a',
      '    1:1:void outer():99 -> a',
      ''
    ].join('\n')
  );
  const apk = path.join(root, 'test.apk');
  writeFileSync(apk, 'apk' + variant);
  const options = {
    rootDir: root,
    appBuildDir,
    buildId,
    apkPaths: [apk],
    gitSha: 'b'.repeat(40)
  };
  const { directory } = archiveDiagnosticSymbols(options);
  return { root, directory, buildId, options };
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
    const second = archivedFixture(false, 'Other');
    const rootDir = temporaryDirectory('wz-symbol-publish-');
    const published = path.join(rootDir, 'diagnostic-symbols', first.buildId);
    const barrier = new SharedArrayBuffer(2 * Int32Array.BYTES_PER_ELEMENT);
    const workerCode = `
      const { workerData, parentPort } = require('node:worker_threads');
      const fs = require('node:fs');
      const slots = new Int32Array(workerData.barrier);
      function meet(index) {
        if (Atomics.add(slots, index, 1) === 0) {
          if (Atomics.wait(slots, index, 1, 5000) === 'timed-out') throw Error('Missing competing publisher');
        } else Atomics.notify(slots, index);
      }
      const rename = fs.renameSync;
      fs.renameSync = (from, to) => {
        if (to === workerData.published) meet(0);
        return rename(from, to);
      };
      const exists = fs.existsSync;
      fs.existsSync = (file) => {
        const found = exists(file);
        if (!found && file === workerData.manifest) meet(1);
        return found;
      };
      require('node:module').syncBuiltinESMExports();
      import(workerData.module).then(({ archiveDiagnosticSymbols }) => {
        archiveDiagnosticSymbols(workerData.options);
        parentPort.postMessage('published');
      }).catch((error) => parentPort.postMessage(error.message));
    `;
    const archive = (source: typeof first) =>
      new Promise<string>((resolve, reject) => {
        const worker = new Worker(workerCode, {
          eval: true,
          workerData: {
            barrier,
            module: pathToFileURL(path.resolve('scripts/diagnostic-symbols.mjs')).href,
            published,
            manifest: path.join(published, 'manifest.json'),
            options: { ...source.options, rootDir, buildId: first.buildId }
          }
        });
        worker.on('message', resolve);
        worker.on('error', reject);
      });
    const results = await Promise.all([archive(first), archive(second)]);
    expect(new Int32Array(barrier)[0]).toBe(2);
    expect([...results].sort()).toEqual(['Diagnostic build identity already has different artifacts.', 'published']);
    const winner = results[0] === 'published' ? first : second;
    for (const file of ['manifest.json', 'index.android.bundle.map', 'mapping.txt']) {
      expect(readFileSync(path.join(published, file), 'utf8')).toBe(
        readFileSync(path.join(winner.directory, file), 'utf8')
      );
    }
  });
  it('sets a single Gradle build identity and replaces it on the next build', () => {
    const id = 'a'.repeat(32);
    const gradle = plugin.injectDiagnosticBuildId('android { defaultConfig { } }', id);
    expect(gradle).toContain(`'DIAGNOSTIC_BUILD_ID', '"${id}"'`);
    expect(plugin.injectDiagnosticBuildId(gradle, id)).toBe(gradle);
    expect(plugin.injectDiagnosticBuildId(gradle, 'b'.repeat(32))).toBe(gradle.replace(id, 'b'.repeat(32)));
    expect(() => plugin.injectDiagnosticBuildId('defaultConfig {}', 'PRIVATE_INVALID')).toThrow();
  });

  it('archives exact symbols and restores a bytecode offset without changing the column', () => {
    const { directory, buildId, options } = archivedFixture();
    const stack = 'TypeError\n    at [frame] (address at [bundle]:1:91827)';
    expect(symbolicateDiagnosticEvent({ buildId, stack }, directory)).toContain('loadTopic (app.ts:12:4)');
    const plain = { buildId, stack: stack.replace('address at ', '') };
    expect(symbolicateDiagnosticEvent({ ...plain, stackFormat: 'rn-parsed' }, directory)).toContain('app.ts:12:4');
    expect(symbolicateDiagnosticEvent(plain, directory)).toContain('wrong.ts:1:1');
    expect(() => symbolicateDiagnosticEvent({ buildId: 'c'.repeat(32), stack }, directory)).toThrow('does not match');
    expect(JSON.parse(readFileSync(path.join(directory, 'manifest.json'), 'utf8')).apks[0].sha256).toMatch(
      /^[a-f0-9]{64}$/
    );
    writeFileSync(path.join(directory, 'index.android.bundle.map'), 'damaged');
    expect(() => symbolicateDiagnosticEvent({ buildId, stack }, directory)).toThrow('checksum');
    expect(archiveDiagnosticSymbols(options).directory).toBe(directory);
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
