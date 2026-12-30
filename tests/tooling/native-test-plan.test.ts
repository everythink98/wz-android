// @vitest-environment node
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync, utimesSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { expectProofCauses } from './proofErrors';

import { dirname, join, normalize } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { androidSdkRoot } from '../../scripts/android-sdk.mjs';
import {
  androidInstrumentationCases,
  beginNativeTestReportRun,
  nativeTestBatches,
  nativeTestTasks,
  selectedAndroidInstrumentationCases,
  verifyAndroidInstrumentation,
  verifyNativeTestReports
} from '../../scripts/native-test-plan.mjs';
import { relatedNativeTasks } from '../../scripts/related-native-plan.mjs';
import { temporaryDirectory } from './temporaryDirectory';
import { expectIncludes } from '../unit/checks';

const sdkBuildTools = [{ name: '35.0.0', isDirectory: () => true }];
const hostInstrumentation = [
  ...androidInstrumentationCases(join(process.cwd(), 'modules/forum-platform/android/src/hostTest/java')),
  ...androidInstrumentationCases(join(process.cwd(), 'tests/native/reanimated-settlement/androidTest'))
];

const instrumentationFailures = new Map([
  ['assumption', -4],
  ['skipped', -3],
  ['failed', -2]
]);

function instrumentationReceipt(ids: string[], failure?: string) {
  const methods = [...ids];
  if (failure === 'missing') methods.pop();
  if (failure === 'duplicate') methods.push(methods[0]);
  if (failure === 'wrong-owner') methods[methods.length - 1] = 'com.wz.reader.NeighborTest#other';
  const statuses =
    failure === 'summary-only'
      ? ''
      : methods
          .map((id, i) => {
            const [owner, method] = id.split('#');
            const fields = `INSTRUMENTATION_STATUS: class=${owner}\r\nINSTRUMENTATION_STATUS: test=${method}\r\n`;
            const progress =
              fields +
              'INSTRUMENTATION_STATUS_CODE: 1\r\n' +
              'INSTRUMENTATION_STATUS: stream=\r\nfixture progress\r\nINSTRUMENTATION_STATUS_CODE: 0\r\n' +
              'INSTRUMENTATION_STATUS: cookieProofCurrentPid=11\r\nINSTRUMENTATION_STATUS: cookieProofPreviousPid=10\r\nINSTRUMENTATION_STATUS: sessionCookieRetained=true\r\nINSTRUMENTATION_STATUS_CODE: 0\r\n';
            const defect = i === methods.length - 1 ? failure : undefined;
            if (defect === 'started') return progress;
            const partial =
              defect === 'partial-identity'
                ? 'INSTRUMENTATION_STATUS: id=AndroidJUnitRunner\r\nINSTRUMENTATION_STATUS: current=1\r\nINSTRUMENTATION_STATUS_CODE: 0\r\n'
                : '';
            const status = instrumentationFailures.get(defect ?? '') ?? 0;
            return progress + partial + fields + `INSTRUMENTATION_STATUS_CODE: ${status}\r\n`;
          })
          .join('');
  const final =
    failure === 'missing-final-code' ? '' : `INSTRUMENTATION_CODE: ${failure === 'failed-final-code' ? -2 : -1}\n`;
  const ok = `OK (${methods.length} tests)\n`;
  if (failure === 'early-summary') return ok + statuses + final;
  if (failure === 'early-final-code') return statuses + final + ok;
  if (failure === 'partial-tail') return statuses + ok + final + 'INSTRUMENTATION_STATUS: class=Other\n';
  if (failure === 'open-frame') return statuses + 'INSTRUMENTATION_STATUS: class=Other\n' + ok + final;
  return (
    statuses +
    ok +
    final +
    (failure === 'duplicate-final-code' ? final : '') +
    (failure === 'instrumentation-failed' ? 'INSTRUMENTATION_FAILED: failed to launch\n' : '')
  );
}

const sourceReads = {
  readdirSync: (directory: string) =>
    directory.endsWith('build-tools') ? sdkBuildTools : readdirSync(directory, { recursive: true }),
  readFileSync: (file: string) => {
    if (file.endsWith('BuildConfig.java')) return 'fixturebuildid';
    return /\.(kt|java)$/.test(file) ? readFileSync(file, 'utf8') : Buffer.from('fixture-apk');
  }
};
beforeEach(() => {
  vi.stubEnv('ANDROID_SERIAL', 'emulator-5556');
});
afterEach(() => {
  vi.unstubAllEnvs();
});

function instrumentationInstallTransport(permissionGranted = false) {
  const installed = new Set(['android']);
  const digest = createHash('sha256').update('fixture-apk').digest('hex');
  return (command: string, args: readonly string[]) => {
    const testPackage = args.at(-1)?.endsWith('androidTest.apk');
    const pkg = testPackage ? 'com.wz.reader.probe.host.test' : 'com.wz.reader.probe.host';
    if (/aapt2(?:\.exe)?$/.test(command)) return `package: name='${pkg}' versionCode='${testPackage ? '' : '42'}'`;
    if (command === 'java') return `Signer #1 certificate SHA-256 digest: ${'a'.repeat(64)}`;
    if (args.includes('packages')) return [...installed].map((name) => `package:${name}`).join('\n');
    if (args.includes('install')) {
      installed.add(pkg);
      return 'Success';
    }
    if (args.includes('path')) return `package:/data/app/${args.at(-1)}/base.apk`;
    if (args.includes('sha256sum')) return digest;
    if (args.includes('dumpsys'))
      return `userId=10042\nfirstInstallTime=2026-09-10 12:34:56\nUser 0: installed=true\nandroid.permission.READ_MEDIA_IMAGES: granted=${permissionGranted}`;
    return undefined;
  };
}

describe('Native behavior test selection', () => {
  it('does not schedule Native tests for unrelated content and includes all owners after dependency changes', () => {
    expect(relatedNativeTasks(['README.md', 'src/features/user/UserScreen.tsx'])).toEqual([]);
    expect(relatedNativeTasks(['patches/react-native-webview+14.0.1.patch'])).toEqual(
      expect.arrayContaining([':app:testReleaseUnitTest', ':forum-platform:testDebugUnitTest'])
    );
    expect(relatedNativeTasks(['package-lock.json'])).toEqual(Object.keys(nativeTestTasks));
  });
  it.each(['tests/fixtures/complex-svg-document.svg', 'tests/fixtures/native-network-diagnostics.json'])(
    'schedules only the platform suite when the shared test resource %s changes',
    (file) => {
      expect(statSync(file).isFile()).toBe(true);
      expect(relatedNativeTasks([file])).toEqual([':forum-platform:testDebugUnitTest']);
    }
  );
  it('reruns each selected task once with its own Gradle settings and source overlays', () => {
    const tasks = relatedNativeTasks(['package-lock.json']);
    const batches = nativeTestBatches(tasks);
    expect(batches.flatMap(({ tasks }) => tasks).sort()).toEqual([...tasks].sort());
    for (const batch of batches) {
      const { args } = batch;
      for (const task of batch.tasks) {
        expect(args.filter((arg) => arg === task)).toHaveLength(1);
        expect(args[args.indexOf(task) + 1], task).toBe('--rerun');
      }
      const scripts = args.flatMap((arg, index) => (arg === '-I' ? [args[index + 1]] : []));
      if (batch.tasks.includes(':app:testReleaseUnitTest')) {
        expect(batch.tasks).toEqual([':app:testReleaseUnitTest']);
        expect(args).toContain('-PreactNativeArchitectures=x86_64');
        expect(scripts).toContain('../tests/native/composer-keyboard.gradle');
      } else {
        expect(args.some((arg) => arg.startsWith('-PreactNativeArchitectures='))).toBe(false);
        if (batch.tasks.includes(':react-native-screens:testDebugUnitTest'))
          expect(scripts).toContain('../tests/native/screens/animation.gradle');
        if (
          Object.entries(nativeTestTasks).some(
            ([name, plan]) =>
              batch.tasks.includes(name) && plan.sourceRoots.some((dir) => dir.startsWith('tests/androidUnit/'))
          )
        )
          expect(scripts).toContain('../tests/androidUnit/dependencies.gradle');
      }
    }
    expect(nativeTestBatches([])).toEqual([]);
  });
  it('routes every test root, Gradle overlay and dependency patch to its own task', () => {
    for (const [name, task] of Object.entries(nativeTestTasks)) {
      for (const root of task.sourceRoots) {
        expect(relatedNativeTasks([root + '/NewTest.kt']), root).toContain(name);
        if (root.startsWith('tests/androidUnit/')) {
          const library = root.split('/')[2];
          expect(relatedNativeTasks(['patches/' + library + '+1.0.0.patch'])).toContain(name);
        }
      }
      if ('initScript' in task) expect(relatedNativeTasks([task.initScript.replace(/^\.\.\//, '')])).toContain(name);
    }
  });

  const platform = ':forum-platform:testDebugUnitTest';
  const app = ':app:testReleaseUnitTest';
  const react = ':react-native:packages:react-native:ReactAndroid:testDebugUnitTest';
  const screens = ':react-native-screens:testDebugUnitTest';
  const image = ':expo-image:testDebugUnitTest';
  it.each([
    ['modules/forum-platform/android/src/main/java/com/wz/reader/network/NewOwner.kt', [platform, react]],
    ['modules/forum-platform/android/src/main/java/com/wz/reader/composer/NewOwner.kt', [platform, app]],
    ['src/features/topic/selection/Surface.tsx', [':forum-content-selection:testDebugUnitTest']],
    ['src/platform/update/NewDownload.ts', [app, platform, ':expo-file-system:testDebugUnitTest']],
    ['src/platform/network/NewRequest.ts', [app, platform, react]],
    ['src/domain/forum/topicLinkIdentity.cjs', [platform]],
    ['src/ui/AppWebView.tsx', [platform, app]],
    ['src/platform/web/new-style.less', [platform]],
    ['src/ui/composer/ComposerKeyboardHost.tsx', [app]],
    ['src/features/topic/rendering/previewRenderers.tsx', [screens, image]],
    ['plugins/withForumPlatform.js', [platform, react, app]],
    ['patches/react-native-screens+1.0.0.patch', [screens, app]],
    ['patches/expo-image+1.0.0.patch', [platform, image, app]]
  ] as const)('covers the native dependencies of %s', (file, tasks) => {
    expect(relatedNativeTasks([file])).toEqual(expect.arrayContaining([...tasks]));
  });

  const success = '<testcase classname="Owner" name="success"/>';
  const skipped = '<testcase classname="Owner" name="success"><skipped/></testcase>';
  const missing = 'no fresh execution: Owner#success';
  const invalidSuite = 'invalid Native test suite: Owner';
  const invalidCase = 'invalid Native test case: Owner#success';
  it.each([
    ['wrong owner', 'tests="1"', success.replace('Owner', 'Neighbor'), missing],
    ['empty suite', 'tests="0"', '', missing],
    ['missing cases', 'tests="42"', '', invalidSuite],
    ['wrong total', 'tests="2"', success, invalidSuite],
    ['skipped count', 'tests="1" skipped="1"', success, invalidSuite],
    ['failure count', 'tests="1" failures="1"', success, invalidSuite],
    ['error count', 'tests="1" errors="1"', success, invalidSuite],
    ['failed method', 'tests="1"', '<testcase classname="Owner" name="success"><failure/></testcase>', invalidCase],
    ['errored method', 'tests="1"', '<testcase classname="Owner" name="success"><error/></testcase>', invalidCase],
    ['unreported skip', 'tests="1"', skipped, invalidSuite],
    ['skipped method', 'tests="1" skipped="1"', skipped, missing],
    ['duplicate method', 'tests="2"', success + success, invalidCase]
  ])('rejects a report that does not prove the requested owner: %s', (_defect, counts, cases, reason) => {
    const root = temporaryDirectory('native-owner-');
    const run = beginNativeTestReportRun(root);
    writeFileSync(join(root, 'TEST.xml'), `<testsuite name="Owner" ${counts}>${cases}</testsuite>`);
    expect(() => verifyNativeTestReports(root, run, ['Owner#success'])).toThrow(reason);
  });
  it('accepts fresh XML when the wall clock leads the filesystem and rejects missing, empty and stale reports', () => {
    const root = temporaryDirectory('native-reports-');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5000);
    onTestFinished(() => {
      clock.mockRestore();
    });
    const run = beginNativeTestReportRun(root);
    const methods = ['Owner#first', 'Owner#second'];
    expect(() => verifyNativeTestReports(root, run, methods)).toThrow();
    const file = join(root, 'TEST-owner.xml');
    writeFileSync(file, '<testsuite tests="0"/>');
    expect(() => verifyNativeTestReports(root, run, methods)).toThrow();
    writeFileSync(
      file,
      '<testsuite tests="2"><testcase classname="Owner" name="first"/><testcase classname="Owner" name="second"/></testsuite>'
    );
    expect(verifyNativeTestReports(root, run, methods)).toBe(2);
    expect(() => verifyNativeTestReports(root, run, [])).toThrow();
    expect(() => verifyNativeTestReports(root, run, [...methods, 'Owner#first'])).toThrow();
    expect(() => verifyNativeTestReports(root, run, ['Owner'])).toThrow('Owner');
    utimesSync(file, new Date(0), new Date(0));
    expect(() => verifyNativeTestReports(root, run, methods)).toThrow();
    writeFileSync(
      join(root, 'TEST-neighbor.xml'),
      '<testsuite name="Neighbor" tests="1"><testcase classname="Neighbor" name="success"/></testsuite>'
    );
    expect(() => verifyNativeTestReports(root, run, methods)).toThrow('Owner#first');
    writeFileSync(
      file,
      '<testsuite name="Combined" tests="3" skipped="1"><testcase classname="Owner" name="ran"/><testcase classname="Second" name="alsoRan"/><testcase classname="Owner" name="omitted"><skipped/></testcase></testsuite>'
    );
    const executed = ['Neighbor#success', 'Owner#ran', 'Second#alsoRan'];
    expect(() => verifyNativeTestReports(root, run, executed)).toThrow('Owner#omitted');
    expect(() => verifyNativeTestReports(root, run, [...executed, 'Owner#omitted'])).toThrow('Owner#omitted');
    expect(() => verifyNativeTestReports(root, run, ['Owner#missing'])).toThrow('Owner#missing');
  });
  it.each([-400, 5000])('does not reuse an unchanged XML whose timestamp is offset by %i ms', (offset) => {
    const root = temporaryDirectory('native-previous-run-');
    const xml = (method: string) => `<testsuite tests="1"><testcase classname="Owner" name="${method}"/></testsuite>`;
    const old = join(root, 'TEST-old.xml');
    writeFileSync(old, xml('earlier'));
    const stamp = new Date(Date.now() + offset);
    utimesSync(old, stamp, stamp);
    const started = beginNativeTestReportRun(root);
    writeFileSync(join(root, 'TEST-new.xml'), xml('current'));
    expect(() => verifyNativeTestReports(root, started, ['Owner#earlier', 'Owner#current'])).toThrow('Owner#earlier');
    expect(verifyNativeTestReports(root, started, ['Owner#current'])).toBe(1);
  });
});

type InstrumentationFailures = {
  unreadablePackage?: string;
  instrument?: { error: unknown };
  grant?: { error: unknown };
  revoke?: { error: unknown };
  fixture?: { error: unknown };
  permissionGranted?: boolean;
};

function runInstrumentation(mode: string | string[], receipt?: string, failures: InstrumentationFailures = {}) {
  const originalArgv = process.argv;
  const registry = mode === '--registry-settlement';
  const installTransport = instrumentationInstallTransport(failures.permissionGranted);
  const exec = vi.fn(
    (command: string, args: readonly string[], _options?: { timeout?: number; env?: NodeJS.ProcessEnv }) => {
      if (failures.unreadablePackage) {
        if (args.includes('packages')) return `package:android\npackage:${failures.unreadablePackage}`;
        if (args.includes('dumpsys') && args.at(-1) === failures.unreadablePackage) return '';
      }
      const installation = installTransport(command, args);
      if (installation !== undefined) return installation;
      if (args[0] === 'devices') return 'List of devices attached\nemulator-5556\tdevice\n';
      if (args.includes('emu'))
        return registry ? 'WZ_Performance_Isolated_20261201\nOK\n' : 'WZ_ImageRuntime_Test_API35\nOK\n';
      if (args.includes('getprop')) return receipt === 'wrong-sdk' ? '34' : '35';
      if (args.includes('grant') && failures.grant) throw failures.grant.error;
      if (args.includes('revoke') && failures.revoke) throw failures.revoke.error;
      if (args.includes('instrument')) {
        if (failures.instrument) throw failures.instrument.error;
        const selected = args[args.indexOf('class') + 1].split(',');
        const methods = hostInstrumentation.filter(
          (id) => selected.includes(id) || selected.includes(id.split('#')[0])
        );
        if (!methods.length) throw Error('Expected an Android test source for the fixture');
        return instrumentationReceipt(methods, receipt);
      }
      return '';
    }
  );
  const spawn = vi.fn((_command: string, _args: readonly string[], _options: { env: NodeJS.ProcessEnv }) => ({
    status: 0
  }));
  const write = vi.fn<(file: string, contents: string) => void>();
  const remove = vi.fn(() => {
    if (failures.fixture) throw failures.fixture.error;
  });
  vi.resetModules();
  vi.doMock('node:child_process', () => ({ execFileSync: exec, spawnSync: spawn }));
  vi.doMock('node:crypto', async (importOriginal) => ({
    ...(await importOriginal<typeof import('node:crypto')>()),
    randomUUID: () => 'fixture-build-id'
  }));
  vi.doMock('node:fs', async (importOriginal) => ({
    ...(await importOriginal<typeof import('node:fs')>()),
    existsSync: () => true,
    mkdirSync: vi.fn(),
    mkdtempSync: (prefix: string) => `${prefix}fixture`,
    ...sourceReads,
    rmSync: remove,
    writeFileSync: write
  }));
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  onTestFinished(() => {
    process.argv = originalArgv;
    log.mockRestore();
    output.mockRestore();
    vi.doUnmock('node:child_process');
    vi.doUnmock('node:crypto');
    vi.doUnmock('node:fs');
    vi.resetModules();
  });
  const args = Array.isArray(mode) ? mode : mode ? [mode] : [];
  process.argv = [process.execPath, 'scripts/run-network-image-instrumented-tests.mjs', ...args];
  const running = import('../../scripts/run-network-image-instrumented-tests.mjs');
  return { running, registry, exec, spawn, remove, write };
}

describe('image instrumentation runner mode isolation', () => {
  it.each([['--invalid'], ['--svg-only', '--topic-share'], ['--platform-exports', '--platform-exports']])(
    'rejects invalid or repeated modes starting with %s before device discovery',
    async (...args) => {
      const { running, exec, spawn } = runInstrumentation(args);
      await expect(running).rejects.toThrow('Usage: node scripts/run-network-image-instrumented-tests.mjs');
      expect(exec).not.toHaveBeenCalled();
      expect(spawn).not.toHaveBeenCalled();
    }
  );

  it('requires a completed AndroidJUnitRunner frame for each expected method and one final result', () => {
    const ids = ['fixture.Photo#decode', 'fixture.Photo#display'];
    expect(verifyAndroidInstrumentation(instrumentationReceipt(ids), ids)).toBe(2);
    for (const failure of [
      'missing',
      'started',
      'skipped',
      'duplicate',
      'wrong-owner',
      'failed',
      'assumption',
      'partial-identity',
      'summary-only',
      'missing-final-code',
      'failed-final-code',
      'duplicate-final-code',
      'instrumentation-failed',
      'early-summary',
      'early-final-code',
      'open-frame',
      'partial-tail'
    ])
      expect(() => verifyAndroidInstrumentation(instrumentationReceipt(ids, failure), ids), failure).toThrow(
        'instrumentation'
      );
  });

  it('rejects the wrong API before building or installing', async () => {
    const { running, spawn, exec } = runInstrumentation('--svg-only', 'wrong-sdk');
    await expect(running).rejects.toThrow('Expected Android API 35');
    expect(spawn).not.toHaveBeenCalled();
    expect(exec.mock.calls.some(([, args]) => args.includes('install'))).toBe(false);
  });

  it('does not accept a success summary without evidence of the selected methods', async () => {
    const { running } = runInstrumentation('--topic-share', 'summary-only');
    await expect(running).rejects.toThrow('instrumentation');
  });

  const modes = [
    ['--registry-settlement', ['AnimatedPropsRegistryInstrumentedTest'], 180_000],
    ['--hardware-pressure', ['NetworkImageHardwarePressureInstrumentedTest'], 300_000],
    ['--topic-share', ['TopicShareCaptureInstrumentedTest'], 300_000],
    ['--svg-only', ['SvgRendererInstrumentedTest'], 180_000],
    [
      '--platform-export-ui',
      [
        'PlatformExportInstrumentedTest#realBackupBridgeRejectsProviderWriteFailuresAndReleasesItsPendingOperation',
        'PlatformExportInstrumentedTest#safRoundTripCancellationRecreationAndDelayedSharingUseRealExpoBridges'
      ],
      300_000
    ],
    [
      '--platform-exports',
      [
        'ImageDownloadInstrumentedTest,com.wz.reader.PlatformExportInstrumentedTest#realBackupBridgeRejectsProviderWriteFailuresAndReleasesItsPendingOperation',
        'PlatformExportInstrumentedTest#safRoundTripCancellationRecreationAndDelayedSharingUseRealExpoBridges'
      ],
      300_000
    ],
    [
      '--platform-file-faults',
      [
        'PlatformFileFaultInstrumentedTest,com.wz.reader.PlatformExportInstrumentedTest#realBackupBridgeRejectsProviderWriteFailuresAndReleasesItsPendingOperation'
      ],
      300_000
    ],
    [
      '',
      [
        'NetworkImageRuntimeInstrumentedTest,com.wz.reader.PreviewRegionRenderingInstrumentedTest,com.wz.reader.ManagedCookieResponsesInstrumentedTest,com.wz.reader.SvgRendererInstrumentedTest',
        'ManagedCookieResponsesInstrumentedTest#persistRenewalBeforeProcessExit',
        'ManagedCookieResponsesInstrumentedTest#restartedProcessAuthenticatesWithPersistedRenewal',
        ...['complete', 'error', 'cancel'].flatMap(() => [
          'ManagedCookieResponsesInstrumentedTest#observeWebViewTerminalCookieBeforeProcessExit',
          'ManagedCookieResponsesInstrumentedTest#observeWebViewTerminalCookieAfterProcessRestart'
        ]),
        'NetworkImagePressureInstrumentedTest'
      ],
      180_000
    ]
  ] satisfies [string, readonly string[], number][];

  it('covers every host method except the separate NodeSeek browser fixture', () => {
    const planned = new Set(
      modes.flatMap(([, batches]) =>
        batches.flatMap((batch) => selectedAndroidInstrumentationCases(hostInstrumentation, 'com.wz.reader.' + batch))
      )
    );
    const expected = hostInstrumentation.filter(
      (id) => !id.startsWith('com.wz.reader.NodeSeekBrowserScriptInstrumentedTest#')
    );
    expect([...planned].sort()).toEqual(expected.sort());
  });

  it.each(modes)(
    'runs only the selected tests in %s with the proof build and unsigned environment',
    async (mode, owners, timeout) => {
      vi.stubEnv('EXPO_OVERRIDE_METRO_CONFIG', 'private-storage.cjs');
      vi.stubEnv('ENTRY_FILE', 'private-entry.ts');
      vi.stubEnv('ORG_GRADLE_PROJECT_WZ_ANDROID_KEY_ALIAS', 'fixture');
      vi.stubEnv('GRADLE_OPTS', '-Dorg.gradle.project.WZ_ANDROID_KEY_ALIAS=fixture');
      const { running, registry, exec, spawn, write } = runInstrumentation(mode);
      await running;
      const instruments = exec.mock.calls.filter(([, args]) => args.includes('instrument'));
      if (!mode) {
        expect(
          instruments.slice(1, -1).map(([, args]) => {
            const i = args.indexOf('cookieProofStage');
            const j = i < 0 ? args.indexOf('webViewCookieMode') : i;
            return args.slice(j, j + 2);
          })
        ).toEqual([
          ['cookieProofStage', 'write'],
          ['cookieProofStage', 'read'],
          ['webViewCookieMode', 'complete'],
          ['webViewCookieMode', 'complete'],
          ['webViewCookieMode', 'error'],
          ['webViewCookieMode', 'error'],
          ['webViewCookieMode', 'cancel'],
          ['webViewCookieMode', 'cancel']
        ]);
      }
      const selected = (selectors: string) =>
        selectedAndroidInstrumentationCases(hostInstrumentation, selectors).sort();
      const expected = owners.map((owner) => selected(`com.wz.reader.${owner}`));
      if (!mode) {
        // Process-restart checks run only in their own stages, outside the ordinary cookie cases.
        const separate = new Set(expected.slice(1).flat());
        expected[0] = expected[0].filter((id) => !separate.has(id));
      }
      expect(instruments.map(([, args]) => selected(args[args.indexOf('class') + 1]))).toEqual(expected);
      expect(instruments[0][2]?.timeout).toBe(timeout);
      const initWrite = write.mock.calls.find(([file]) => file.endsWith('init.gradle'));
      if (!initWrite) throw new Error('Expected generated instrumentation init script');
      const [initFile, init] = initWrite;
      if (registry) {
        expectIncludes(
          init,
          'tests/native/reanimated-settlement/registry-proof.cmake',
          'CMAKE_PROJECT_Reanimated_INCLUDE=',
          "p.dependencies.add('implementation', 'com.facebook.react:hermes-android')",
          "getByName('release').java.srcDir(new File(registry, 'java'))",
          "getByName('androidTest').java.srcDir(new File(registry, 'androidTest'))"
        );
        expect(init).not.toMatch(/entryFile|res\.srcDir/);
        expect(init).toContain("applicationId = 'com.wz.reader.probe.host'");
        expect(init).toContain('manifest.srcFile');
        expect(
          exec.mock.calls.some(([, args]) =>
            args.some((arg) => ['force-stop', 'cookieProofStage', 'grant', 'revoke'].includes(arg))
          )
        ).toBe(false);
        expect(instruments[0][1]).toEqual(expect.arrayContaining(['proofBuildId', 'fixturebuildid']));
      } else {
        expect(init).not.toMatch(/reanimated-settlement|CMAKE_PROJECT_Reanimated_INCLUDE|hermes-android/);
      }
      expect(spawn.mock.calls[0][1].some((arg) => arg.includes(initFile))).toBe(true);
      const build = spawn.mock.calls[0][1];
      expect(build).toContain(':app:assembleRelease');
      expect(build).toContain('../scripts/android-test-build.gradle');
      expect(build.some((arg) => arg.includes('wzProofBuildDir=') && arg.includes(dirname(initFile)))).toBe(true);
      const childEnvironments = [
        ...spawn.mock.calls.map(([, , options]) => options.env),
        ...exec.mock.calls.filter(([command]) => command === 'adb').map(([, , options]) => options?.env ?? process.env)
      ];
      for (const env of childEnvironments) {
        expect(env.NODE_ENV).toBe('production');
        expect(env.EXPO_OVERRIDE_METRO_CONFIG).toBeUndefined();
        expect(env.ENTRY_FILE).toBeUndefined();
        expect(env.ORG_GRADLE_PROJECT_WZ_ANDROID_KEY_ALIAS).toBeUndefined();
        expect(env.GRADLE_OPTS).toBeUndefined();
      }
      if (mode === '--hardware-pressure') {
        const forceStop = exec.mock.calls.findIndex(([, args]) => args.includes('force-stop'));
        expect(forceStop).toBeGreaterThan(-1);
        expect(forceStop).toBeLessThan(exec.mock.calls.findIndex(([, args]) => args.includes('instrument')));
        expect(instruments[0][1]).toEqual(expect.arrayContaining(['proofBuildId', 'fixturebuildid']));
      }
      expect(spawn).toHaveBeenCalledTimes(1);
    }
  );
  it('adds the registry proof source and Hermes link to Reanimated after project initialization', () => {
    const root = temporaryDirectory('registry-cmake-');
    const proof = join(process.cwd(), 'tests/native/reanimated-settlement');
    const sdk = androidSdkRoot();
    const versions = sdk && join(sdk, 'cmake');
    const bin =
      versions &&
      existsSync(versions) &&
      readdirSync(versions)
        .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
        .map((version) => join(versions, version, 'bin'))
        .find((dir) => existsSync(join(dir, process.platform === 'win32' ? 'cmake.exe' : 'cmake')));
    writeFileSync(join(root, 'hermes-engine-config.cmake'), 'add_library(hermes-engine::hermesvm INTERFACE IMPORTED)');
    writeFileSync(
      join(root, 'CMakeLists.txt'),
      `cmake_minimum_required(VERSION 3.19)
project(Reanimated NONE)
add_library(reanimated OBJECT)
set_target_properties(reanimated PROPERTIES LINKER_LANGUAGE CXX)
file(GENERATE OUTPUT "\${CMAKE_BINARY_DIR}/target.txt" CONTENT "$<TARGET_PROPERTY:reanimated,SOURCES>\\n$<TARGET_PROPERTY:reanimated,LINK_LIBRARIES>\\n")
`
    );
    const build = join(root, 'build');
    const result = spawnSync(
      bin ? join(bin, 'cmake') : 'cmake',
      [
        '-S',
        root,
        '-B',
        build,
        ...(bin
          ? ['-G', 'Ninja', `-DCMAKE_MAKE_PROGRAM=${join(bin, process.platform === 'win32' ? 'ninja.exe' : 'ninja')}`]
          : []),
        `-Dhermes-engine_DIR=${root}`,
        `-DCMAKE_PROJECT_Reanimated_INCLUDE=${join(proof, 'registry-proof.cmake')}`
      ],
      { encoding: 'utf8', windowsHide: true }
    );
    expect(result.status, result.error?.message ?? result.stderr).toBe(0);
    const [source, link] = readFileSync(join(build, 'target.txt'), 'utf8').trim().split(/\r?\n/);
    expect(normalize(source)).toBe(join(proof, 'registry-proof.cpp'));
    expect(link).toBe('hermes-engine::hermesvm');
  });
});

describe('image instrumentation permission lease cleanup', () => {
  it.each(['com.wz.reader.probe.host', 'com.wz.reader.probe.host.test'])(
    'releases the fixture without changing the device when %s identity is missing',
    async (unreadablePackage) => {
      const { running, exec, spawn, remove, write } = runInstrumentation('--platform-exports', undefined, {
        unreadablePackage
      });
      await expect(running).rejects.toThrow(`${unreadablePackage} 的 firstInstallTime`);
      expect(spawn).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
      expect(exec.mock.calls.some(([, args]) => args.some((arg) => ['install', 'grant', 'revoke'].includes(arg)))).toBe(
        false
      );
      expect(remove).toHaveBeenCalledExactlyOnceWith(join(process.cwd(), '.codex-tmp', 'network-image-test-fixture'), {
        recursive: true,
        force: true
      });
    }
  );

  async function runFixture(failures: InstrumentationFailures) {
    const { running, exec, spawn, remove } = runInstrumentation('--platform-exports', undefined, failures);
    const outcome = await running.then(
      () => ({ kind: 'passed' as const }),
      (error: unknown) => ({ kind: 'failed' as const, error })
    );
    expect(remove).toHaveBeenCalledOnce();
    expect(spawn).toHaveBeenCalledTimes(1);
    return { outcome, exec };
  }

  it('retains permission restoration responsibility when the temporary grant fails', async () => {
    const failure = new Error('Permission grant failed');
    const result = await runFixture({ grant: { error: failure } });
    expect(
      result.exec.mock.calls
        .filter(([, args]) => args.includes('grant') || args.includes('revoke'))
        .map(([, args]) => args.slice(2))
    ).toEqual([
      ['shell', 'pm', 'grant', 'com.wz.reader.probe.host', 'android.permission.READ_MEDIA_IMAGES'],
      ['shell', 'pm', 'revoke', 'com.wz.reader.probe.host', 'android.permission.READ_MEDIA_IMAGES']
    ]);
    expect(result.exec.mock.calls.some(([, args]) => args.includes('instrument'))).toBe(false);
    if (result.outcome.kind !== 'failed') throw new Error('Expected grant failure');
    expect(result.outcome.error).toBe(failure);
  });

  it('releases the isolated build even when permission restoration fails', async () => {
    const failure = new Error('permission restore');
    const result = await runFixture({ revoke: { error: failure } });
    expect(result.outcome).toEqual({ kind: 'failed', error: failure });
  });

  it('preserves the body and every cleanup failure, including falsy thrown values', async () => {
    const business = new Error('instrumentation');
    const permission = new Error('permission restore');
    const result = await runFixture({
      instrument: { error: business },
      revoke: { error: permission },
      fixture: { error: false }
    });
    expectProofCauses(result.outcome, business, permission, false);
  });

  it('preserves an existing image permission and still releases every local resource', async () => {
    const result = await runFixture({ permissionGranted: true });
    expect(result.outcome).toEqual({ kind: 'passed' });
    expect(result.exec.mock.calls.some(([, args]) => args.includes('grant') || args.includes('revoke'))).toBe(false);
  });
});
