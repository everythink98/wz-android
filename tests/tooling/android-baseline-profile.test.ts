import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { temporaryDirectory } from './temporaryDirectory';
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
  return spawnSync(process.execPath, [scriptPath, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  });
}

const pkg = 'com.wz.reader.baselineprofile';

function writeBenchmark(directory: string, name: string, repeatIterations: number, measurements: object) {
  const benchmark = { className: `${pkg}.ReaderBenchmark`, name, repeatIterations, ...measurements };
  writeFileSync(path.join(directory, 'Reader-benchmarkData.json'), JSON.stringify({ benchmarks: [benchmark] }));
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
    const generate = async (mod: 'settingsGradle' | 'projectBuildGradle' | 'appBuildGradle', contents: string) => {
      const apply = config.mods.android[mod];
      const first = await apply({ ...config, modResults: { contents } });
      const generated = first.modResults.contents;
      expect((await apply(first)).modResults.contents).toBe(generated);
      return generated;
    };
    const settings = await generate('settingsGradle', "rootProject.name = 'wz-android'\n");
    expect(settings).toContain("providers.gradleProperty('wzProfileTools').isPresent()");
    expect(settings).toContain("include ':baselineprofile'");

    const project = await generate(
      'projectBuildGradle',
      "buildscript {\n  dependencies {\n    classpath('com.android.tools.build:gradle')\n  }\n}\n"
    );
    expect(project).toContain('benchmark-baseline-profile-gradle-plugin:1.5.0');
    expect(project).toContain("project.providers.gradleProperty('wzProfileTools').isPresent()");

    const application = await generate('appBuildGradle', "apply plugin: 'com.android.application'\n");
    expect(application).toContain("apply from: rootProject.file('../dev/android-baseline-profile/app.gradle')");

    await expect(
      config.mods.android.projectBuildGradle({ ...config, modResults: { contents: 'buildscript {}\n' } })
    ).rejects.toThrow('未找到 Expo Android Gradle 依赖块');
  });

  it('requires a startup timing value for each requested cold launch', () => {
    const directory = temporaryDirectory('wz-startup-metrics-');
    const writeRuns = (runs: unknown[]) =>
      writeBenchmark(directory, 'startup', 2, { metrics: { timeToInitialDisplayMs: { runs } } });
    writeRuns([310, 292]);
    expect(() => assertBenchmarkMetrics(directory, 'startup', 2)).not.toThrow();
    for (const runs of [[310], [310, null]]) {
      writeRuns(runs);
      expect(() => assertBenchmarkMetrics(directory, 'startup', 2)).toThrow('Macrobenchmark metrics');
    }
  });

  const final = 'INSTRUMENTATION_CODE: -1';
  const page = { buildId: 'a'.repeat(32), processSessionId: 'process-' + 'b'.repeat(32) };
  const startup = (elapsedMs: number, summaryBuild = page.buildId, includeSummary = true) => {
    const raw =
      'WzStartup: ' + JSON.stringify({ ...page, operation: 'startup-timing', state: 'page-ready', elapsedMs: 300 });
    if (summaryBuild !== page.buildId) {
      const other =
        'WzStartup: ' +
        JSON.stringify({
          ...page,
          buildId: summaryBuild,
          operation: 'startup-timing',
          state: 'feed-terminal',
          elapsedMs: 990
        });
      return Buffer.from(raw + '\n' + other).toString('base64');
    }
    const summary =
      'WzStartupSummary: ' +
      JSON.stringify({
        ...page,
        buildId: summaryBuild,
        operation: 'startup-timing-summary',
        phases: { 'page-ready': elapsedMs, 'feed-terminal': 990 }
      });
    return Buffer.from(includeSummary ? raw + '\n' + summary : raw).toString('base64');
  };
  it.each([
    ...[
      { evidence: 'valid summary', log: startup(300) },
      { evidence: 'layout only', log: startup(300, page.buildId, false), name: 'startupLayout' },
      { evidence: 'conflicting phase', log: startup(900), error: 'Invalid startup sample coverage' },
      { evidence: 'conflicting build', log: startup(300, 'c'.repeat(32)), error: 'Invalid startup sample coverage' }
    ].map(({ evidence, log, name = 'startup', error }) => ({
      evidence,
      log,
      name,
      error,
      actions: 0,
      runs: [[8, 9]],
      ending: [final]
    })),
    ...[
      { evidence: 'missing code', ending: [] },
      { evidence: 'failed code', ending: ['INSTRUMENTATION_CODE: 0'] },
      { evidence: 'repeated code', ending: [final, final] },
      { evidence: 'failure marker', ending: ['INSTRUMENTATION_FAILED: error', final] }
    ].map(({ evidence, ending }) => ({
      evidence,
      ending,
      actions: 1,
      name: 'historyCold',
      runs: [[8, 9]],
      error: 'Macrobenchmark failed'
    })),
    { evidence: 'complete', actions: 1, name: 'historyCold', runs: [[8, 9]], error: undefined },
    { evidence: 'missing action', actions: 0, name: 'historyCold', runs: [[8, 9]], error: 'Missing history action' },
    { evidence: 'wrong method', actions: 1, name: 'feedScroll', runs: [[8, 9]], error: 'Macrobenchmark metrics' },
    { evidence: 'missing frames', actions: 1, name: 'historyCold', runs: [[]], error: 'Macrobenchmark metrics' }
  ])('publishes a passed measurement only with complete evidence ($evidence)', async (sample) => {
    const { actions, name, runs, error } = sample;
    const ending = 'ending' in sample ? sample.ending : [final];
    const log = 'log' in sample ? sample.log : '';
    const scenario = log ? name : 'historyCold';
    const root = temporaryDirectory('wz-benchmark-evidence-');
    const testApk = path.join(root, 'test.apk');
    const testBytes = 'controlled instrumentation';
    writeFileSync(testApk, testBytes);
    const reader = { uid: '10001', firstInstallTime: 'existing', apkSha256: 'b'.repeat(64) };
    const dexopt = '[status=verify] [reason=cmdline] [primary-abi]';
    const adb = (...args: string[]) => {
      if (args.includes('getprop')) return '35';
      if (args.includes('art')) return dexopt;
      if (args[0] === 'pull') {
        const resultDirectory = path.join(root, path.posix.basename(args[1]));
        mkdirSync(resultDirectory);
        writeBenchmark(
          resultDirectory,
          name,
          1,
          log
            ? { metrics: { timeToInitialDisplayMs: { runs: [310] } } }
            : { sampledMetrics: { frameDurationCpuMs: { runs } } }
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
        if (command !== 'adb' || !args.includes(`${pkg}.ReaderBenchmark#${scenario}`))
          throw new Error('Unexpected command');
        return [
          `INSTRUMENTATION_STATUS: class=${pkg}.ReaderBenchmark`,
          'INSTRUMENTATION_STATUS: test=' + scenario,
          'INSTRUMENTATION_STATUS_CODE: 1',
          ...(actions
            ? ['INSTRUMENTATION_STATUS: wzHistoryAction=42 123 RlJBTUVT', 'INSTRUMENTATION_STATUS_CODE: 2']
            : []),
          ...(log
            ? ['INSTRUMENTATION_STATUS: wzStartupEvidence=42 valid ' + log, 'INSTRUMENTATION_STATUS_CODE: 2']
            : []),
          `INSTRUMENTATION_STATUS: class=${pkg}.ReaderBenchmark`,
          'INSTRUMENTATION_STATUS: test=' + scenario,
          'INSTRUMENTATION_STATUS_CODE: 0',
          'OK (1 test)',
          ...ending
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
            scenario,
            compilation: 'none',
            iterations: '1'
          },
          undefined
        );
      if (error) expect(measure).toThrow(error);
      else expect(measure).not.toThrow();
      const report = JSON.parse(readFileSync(path.join(root, 'measurement.json'), 'utf8'));
      expect(report.historyActions).toHaveLength(actions);
      if (log && !error) expect(report.startupSummary['page-ready']).toMatchObject({ count: 1, median: 300 });
      expect(report.passed).toBe(!error);
    } finally {
      vi.doUnmock('../../scripts/device-apk-install.mjs');
      vi.doUnmock('../../scripts/device-apk-signer.mjs');
      vi.doUnmock('node:child_process');
      vi.resetModules();
    }
  });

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
