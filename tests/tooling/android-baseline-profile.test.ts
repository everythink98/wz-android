import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  assertBenchmarkMetrics,
  hasHeavyTopicEvidence,
  prepareHeavyTopicRun
} from '../../scripts/performance/android-baseline-profile.mjs';

const require = createRequire(import.meta.url);
const withAndroidBaselineProfile = require('../../plugins/withAndroidBaselineProfile');

const scriptPath = path.resolve('scripts/performance/android-baseline-profile.mjs');

function runProfileCli(args: string[]) {
  try {
    const stdout = execFileSync(process.execPath, [scriptPath, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    });
    return { status: 0, stdout, stderr: '' };
  } catch (error) {
    const failed = error as { status?: number; stdout?: string; stderr?: string };
    return {
      status: failed.status ?? 1,
      stdout: String(failed.stdout ?? ''),
      stderr: String(failed.stderr ?? '')
    };
  }
}

describe('Android Baseline Profile plugin and CLI', () => {
  it('carries a title with spaces and the selected topic in one remote argument', () => {
    const url = 'https://www.nodeseek.com/post-928562-1';
    const title = "新帖 With Spaces and 'quotes'";
    const run = prepareHeavyTopicRun({ 'heavy-topic-url': url, 'heavy-topic-title': title });
    expect(run.topic).toEqual({ source: 'nodeseek', id: '928562' });
    const [[argument, payload]] = run.runnerArgs;
    expect(argument).toBe('wzHeavyTopic');
    expect(payload).toMatch(/^[A-Za-z0-9_-]+$/u);
    expect(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))).toEqual({
      url,
      source: 'nodeseek',
      id: '928562',
      title
    });
  });

  it('uses a custom link identity without applying the built-in topic title', () => {
    const url = 'https://v2ex.com/t/1030787?p=1';
    const run = prepareHeavyTopicRun({ 'heavy-topic-url': url });
    expect(run.topic).toEqual({ source: 'v2ex', id: '1030787' });
    expect(JSON.parse(Buffer.from(run.runnerArgs[0][1], 'base64url').toString('utf8'))).toEqual({
      url,
      source: 'v2ex',
      id: '1030787'
    });
    expect(() => prepareHeavyTopicRun({ 'heavy-topic-url': 'https://example.invalid/post-928562-1' })).toThrow(
      /supported forum topic/u
    );
  });

  it('requires device confirmation of the same source and topic ID', () => {
    const { topic } = prepareHeavyTopicRun({ 'heavy-topic-url': 'https://linux.do/t/a-topic/42' });
    const confirmed = 'INSTRUMENTATION_STATUS: wzHeavyTopic=linuxdo 42\r\n';
    expect(topic).toEqual({ source: 'linuxdo', id: '42' });
    expect(hasHeavyTopicEvidence(`${confirmed}${confirmed}OK (1 test)`, topic)).toBe(true);
    expect(hasHeavyTopicEvidence('OK (1 test)', topic)).toBe(false);
    expect(hasHeavyTopicEvidence(`${confirmed}INSTRUMENTATION_STATUS: wzHeavyTopic=v2ex 42\n`, topic)).toBe(false);
    expect(hasHeavyTopicEvidence('INSTRUMENTATION_STATUS: wzHeavyTopic=linuxdo 43\n', topic)).toBe(false);
  });

  it('wires settings, project, and app Gradle hooks idempotently and gates tools on wzProfileTools', async () => {
    const app = require('../../app.json').expo;
    expect(app.plugins).toContain('./plugins/withAndroidBaselineProfile');

    const config = withAndroidBaselineProfile({ name: 'test', slug: 'test' });
    const settingsInput = { ...config, modResults: { contents: "rootProject.name = 'wz-android'\n" } };
    const settingsOnce = await config.mods.android.settingsGradle(settingsInput);
    const settingsTwice = await config.mods.android.settingsGradle(settingsOnce);
    expect(settingsTwice.modResults.contents).toBe(settingsOnce.modResults.contents);
    expect(settingsTwice.modResults.contents).toContain("providers.gradleProperty('wzProfileTools').isPresent()");
    expect(settingsTwice.modResults.contents).toContain("include ':baselineprofile'");

    const projectInput = {
      ...config,
      modResults: {
        contents: "buildscript {\n  dependencies {\n    classpath('com.android.tools.build:gradle')\n  }\n}\n"
      }
    };
    const projectOnce = await config.mods.android.projectBuildGradle(projectInput);
    const projectTwice = await config.mods.android.projectBuildGradle(projectOnce);
    expect(projectTwice.modResults.contents).toBe(projectOnce.modResults.contents);
    expect(projectTwice.modResults.contents).toContain('benchmark-baseline-profile-gradle-plugin:1.5.0');
    expect(projectTwice.modResults.contents).toContain(
      "project.providers.gradleProperty('wzProfileTools').isPresent()"
    );

    const appInput = { ...config, modResults: { contents: "apply plugin: 'com.android.application'\n" } };
    const appOnce = await config.mods.android.appBuildGradle(appInput);
    const appTwice = await config.mods.android.appBuildGradle(appOnce);
    expect(appTwice.modResults.contents).toBe(appOnce.modResults.contents);
    expect(appTwice.modResults.contents).toContain(
      "apply from: rootProject.file('../dev/android-baseline-profile/app.gradle')"
    );

    await expect(
      config.mods.android.projectBuildGradle({ ...config, modResults: { contents: 'buildscript {}\n' } })
    ).rejects.toThrow('未找到 Expo Android Gradle 依赖块');
  });

  it('requires a startup timing value for each requested cold launch', () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'wz-startup-metrics-'));
    const writeRuns = (runs: unknown[]) =>
      writeFileSync(
        path.join(directory, 'Reader-benchmarkData.json'),
        JSON.stringify({
          benchmarks: [
            {
              className: 'com.wz.reader.baselineprofile.ReaderBenchmark',
              name: 'startup',
              repeatIterations: 2,
              metrics: { timeToInitialDisplayMs: { runs } }
            }
          ]
        })
      );
    try {
      writeRuns([310, 292]);
      expect(() => assertBenchmarkMetrics(directory, 'startup', 2)).not.toThrow();
      writeRuns([310]);
      expect(() => assertBenchmarkMetrics(directory, 'startup', 2)).toThrow('Macrobenchmark metrics');
      writeRuns([310, null]);
      expect(() => assertBenchmarkMetrics(directory, 'startup', 2)).toThrow('Macrobenchmark metrics');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each([
    { evidence: 'complete', actions: 1, name: 'historyCold', runs: [[8, 9]], error: undefined },
    { evidence: 'missing action', actions: 0, name: 'historyCold', runs: [[8, 9]], error: 'Missing history action' },
    { evidence: 'wrong method', actions: 1, name: 'feedScroll', runs: [[8, 9]], error: 'Macrobenchmark metrics' },
    { evidence: 'missing frames', actions: 1, name: 'historyCold', runs: [[]], error: 'Macrobenchmark metrics' }
  ])(
    'publishes a passed history measurement only with complete evidence ($evidence)',
    async ({ actions, name, runs, error }) => {
      const root = mkdtempSync(path.join(tmpdir(), 'wz-benchmark-evidence-'));
      const testApk = path.join(root, 'test.apk');
      const testBytes = 'controlled instrumentation';
      writeFileSync(testApk, testBytes);
      const pkg = 'com.wz.reader.baselineprofile';
      const reader = { uid: '10001', firstInstallTime: 'existing', apkSha256: 'b'.repeat(64) };
      const dexopt = '[status=verify] [reason=cmdline] [primary-abi]';
      const adb = (...args: string[]) => {
        if (args.includes('getprop')) return '35';
        if (args.includes('art')) return dexopt;
        if (args[0] === 'pull') {
          const resultDirectory = path.join(root, path.posix.basename(args[1]));
          mkdirSync(resultDirectory);
          writeFileSync(
            path.join(resultDirectory, 'Reader-benchmarkData.json'),
            JSON.stringify({
              benchmarks: [
                {
                  className: `${pkg}.ReaderBenchmark`,
                  name,
                  repeatIterations: 1,
                  sampledMetrics: { frameDurationCpuMs: { runs } }
                }
              ]
            })
          );
          return '';
        }
        throw new Error('Unexpected adb operation');
      };
      vi.resetModules();
      vi.doMock('../../scripts/device-apk-install.mjs', async (original) => ({
        ...(await original<typeof import('../../scripts/device-apk-install.mjs')>()),
        inspectDeviceApk: () => ({ package: 'com.wz.reader', apkSha256: reader.apkSha256 }),
        readInstalledDeviceApk: () => reader,
        readIsolatedDeviceApk: () => ({ apkSha256: createHash('sha256').update(testBytes).digest('hex') })
      }));
      vi.doMock('../../scripts/device-apk-signer.mjs', async (original) => ({
        ...(await original<typeof import('../../scripts/device-apk-signer.mjs')>()),
        findApkSignerJar: () => 'signer',
        aapt2FromApkSigner: () => 'aapt2'
      }));
      vi.doMock('node:child_process', async (original) => ({
        ...(await original<typeof import('node:child_process')>()),
        execFileSync: (command: string, args: string[]) => {
          if (command === 'aapt2') return `package: name='${pkg}' versionCode='1' versionName='1'`;
          if (command !== 'adb' || !args.includes(`${pkg}.ReaderBenchmark#historyCold`))
            throw new Error('Unexpected command');
          return [
            `INSTRUMENTATION_STATUS: class=${pkg}.ReaderBenchmark`,
            'INSTRUMENTATION_STATUS: test=historyCold',
            'INSTRUMENTATION_STATUS_CODE: 1',
            ...(actions ? ['INSTRUMENTATION_STATUS: wzHistoryAction=42 123 RlJBTUVT'] : []),
            `INSTRUMENTATION_STATUS: class=${pkg}.ReaderBenchmark`,
            'INSTRUMENTATION_STATUS: test=historyCold',
            'INSTRUMENTATION_STATUS_CODE: 0',
            'OK (1 test)'
          ].join('\n');
        }
      }));
      try {
        const { measureAndroidBenchmark } = await import('../../scripts/performance/android-baseline-profile.mjs');
        const measure = () =>
          measureAndroidBenchmark(
            adb,
            'controlled',
            root,
            {
              apk: 'reader.apk',
              'test-apk': testApk,
              scenario: 'historyCold',
              compilation: 'none',
              iterations: '1'
            },
            undefined
          );
        if (error) expect(measure).toThrow(error);
        else expect(measure).not.toThrow();
        const report = JSON.parse(readFileSync(path.join(root, 'measurement.json'), 'utf8'));
        expect(report.historyActions).toHaveLength(actions);
        expect(report.passed).toBe(!error);
      } finally {
        vi.doUnmock('../../scripts/device-apk-install.mjs');
        vi.doUnmock('../../scripts/device-apk-signer.mjs');
        vi.doUnmock('node:child_process');
        vi.resetModules();
        rmSync(root, { recursive: true, force: true });
      }
    }
  );

  it('generates a v2 history fixture under .codex-tmp and rejects unsafe CLI arguments', () => {
    const relOutput = path.join('.codex-tmp', `test-baseline-fixture-${randomUUID()}`);
    const absOutput = path.resolve(relOutput);
    try {
      const ok = runProfileCli(['fixture', '--output', relOutput]);
      expect(ok.status).toBe(0);

      const generated = JSON.parse(readFileSync(path.join(absOutput, 'reader-profile-fixture.json'), 'utf8')) as {
        version: number;
        history: Record<string, { topic: { source: string; title: string } }>;
        settings: { contentSources: { source: string; enabled: boolean }[] };
      };
      expect(generated.version).toBe(2);
      expect(Object.keys(generated.history)).toHaveLength(24);
      expect(generated.settings.contentSources.filter((s) => s.enabled).map((s) => s.source)).toEqual([
        'v2ex',
        'nodeseek'
      ]);

      const existing = runProfileCli(['fixture', '--output', relOutput]);
      expect(existing.status).toBe(1);
      expect(existing.stderr).toContain('Use a new output directory under .codex-tmp');
    } finally {
      rmSync(absOutput, { recursive: true, force: true });
    }

    const outside = runProfileCli(['fixture', '--output', 'tmp-outside-baseline-test']);
    expect(outside.status).toBe(1);
    expect(outside.stderr).toContain('Use a new output directory under .codex-tmp');

    const missingSerial = runProfileCli(['measure', '--output', `.codex-tmp/test-missing-${randomUUID()}`]);
    expect(missingSerial.status).toBe(1);
    expect(missingSerial.stderr).toContain('An explicit --serial is required');

    const badUrl = runProfileCli([
      'generate',
      '--serial',
      'emulator-5554',
      '--heavy-topic-url',
      'http://example.invalid/post',
      '--output',
      `.codex-tmp/test-url-${randomUUID()}`
    ]);
    expect(badUrl.status).toBe(1);
    expect(badUrl.stderr).toContain('--heavy-topic-url must be an https URL');
  });
});
