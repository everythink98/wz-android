// @vitest-environment node
import { readFileSync, readdirSync, writeFileSync, utimesSync } from 'node:fs';
import { createHash } from 'node:crypto';

import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  androidInstrumentationCases,
  beginNativeTestReportRun,
  nativeTestTasks,
  relatedNativeTasks,
  verifyNativeTestReports
} from '../../scripts/native-test-plan.mjs';
import { temporaryDirectory } from './temporaryDirectory';
import { expectIncludes } from '../unit/checks';

const sdkBuildTools = [{ name: '35.0.0', isDirectory: () => true }];
const hostInstrumentation = [
  ...androidInstrumentationCases(join(process.cwd(), 'modules/forum-platform/android/src/hostTest/java')),
  ...androidInstrumentationCases(join(process.cwd(), 'tests/native/reanimated-settlement/androidTest'))
];

function instrumentationReceipt(selectors: string, failure?: string) {
  const selected = selectors.split(',');
  const methods = hostInstrumentation.filter((id) => selected.includes(id) || selected.includes(id.split('#')[0]));
  if (!methods.length) throw Error('Expected an Android test source for the fixture');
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
            const start = fields + 'INSTRUMENTATION_STATUS_CODE: 1\r\n';
            const progress = [
              'INSTRUMENTATION_STATUS: stream=\r\nfixture progress\r\nINSTRUMENTATION_STATUS_CODE: 0\r\n',
              'INSTRUMENTATION_STATUS: cookieProofCurrentPid=11\r\nINSTRUMENTATION_STATUS: cookieProofPreviousPid=10\r\nINSTRUMENTATION_STATUS: sessionCookieRetained=true\r\nINSTRUMENTATION_STATUS_CODE: 0\r\n'
            ].join('');
            if (failure === 'started' && i === methods.length - 1) return start + progress;
            if (failure === 'partial-identity' && i === methods.length - 1)
              return (
                start +
                progress +
                'INSTRUMENTATION_STATUS: id=AndroidJUnitRunner\r\nINSTRUMENTATION_STATUS: current=1\r\nINSTRUMENTATION_STATUS_CODE: 0\r\n' +
                fields +
                'INSTRUMENTATION_STATUS_CODE: 0\r\n'
              );
            const status =
              i !== methods.length - 1
                ? 0
                : failure === 'assumption'
                  ? -4
                  : failure === 'skipped'
                    ? -3
                    : failure === 'failed'
                      ? -2
                      : 0;
            return start + progress + fields + `INSTRUMENTATION_STATUS_CODE: ${status}\r\n`;
          })
          .join('');
  const final =
    failure === 'missing-final-code' ? '' : `INSTRUMENTATION_CODE: ${failure === 'failed-final-code' ? -2 : -1}\n`;
  return (
    statuses +
    `OK (${methods.length} tests)\n` +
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
    const pkg = testPackage ? 'com.wz.reader.test' : 'com.wz.reader';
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
    expect(relatedNativeTasks(['package-lock.json'])).toEqual(Object.keys(nativeTestTasks));
  });
  it('executes App and Composer together with the test source overlay', () => {
    const tasks = relatedNativeTasks([
      'tests/native/ComposerKeyboardTest.kt',
      'patches/react-native-reanimated+4.patch',
      'patches/react-native-webview+13.patch'
    ]);
    expect(tasks.filter((task) => task === ':app:testReleaseUnitTest')).toHaveLength(1);
    const app = nativeTestTasks[':app:testReleaseUnitTest'];
    expect(app.args).toEqual(['-I', '../tests/native/composer-keyboard.gradle', '-PreactNativeArchitectures=x86_64']);
    expect(app.classes).toEqual(
      expect.arrayContaining([
        'com.wz.reader.ComposerKeyboardTest',
        'com.wz.reader.ComposerKeyboardHostTest',
        'com.wz.reader.ComposerWebViewInsetsTest',
        'com.wz.reader.ComposerWebViewPrewarmTest',
        'com.wz.reader.CreditWebViewNavigationTest',
        'com.wz.reader.CustomLoginWebViewLockTest',
        'com.reactnativecommunity.slider.ReaderSliderGestureTest',
        'com.wz.reader.DocumentPickerThreadingTest',
        'com.wz.reader.SharingModuleTest'
      ])
    );
    const screens = ':react-native-screens:testDebugUnitTest';
    expect(relatedNativeTasks(['patches/react-native-screens+4.30.1.patch'])).toContain(screens);
    expect(nativeTestTasks[screens].classes).toContain('com.swmansion.rnscreens.FeedPopAnimationTest');
  });
  it('runs migrated platform behavior and bridge owners directly in the library', () => {
    const owners = [
      'ApkInstallerSigner',
      'ForumSearchCustomTabUrl',
      'NotificationDigestExecutor',
      'PreviewRegionImageMath',
      'TopicShareCapture',
      'NetworkProxyProfile',
      'NetworkUserAgent',
      'UserApiKeyCryptoModule',
      'StoreOrderJournal',
      'ReaderFontsModule',
      'ReaderFontRendering',
      'ForumPlatformPackage'
    ].map((name) => `com.wz.reader.${name}Test`);
    expect(nativeTestTasks[':forum-platform:testDebugUnitTest'].classes).toEqual(expect.arrayContaining(owners));
    for (const owner of owners) expect(nativeTestTasks[':app:testReleaseUnitTest'].classes).not.toContain(owner);
    expect(
      relatedNativeTasks(['modules/forum-platform/android/src/main/java/com/wz/reader/ForumPlatformPackage.kt'])
    ).toContain(':forum-platform:testDebugUnitTest');
  });
  it('runs both native networking suites for a newly extracted Kotlin file', () => {
    const file = 'modules/forum-platform/android/src/main/java/com/wz/reader/network/NewRequestOwner.kt';
    expect(relatedNativeTasks([file])).toEqual(
      expect.arrayContaining([
        ':forum-platform:testDebugUnitTest',
        ':react-native:packages:react-native:ReactAndroid:testDebugUnitTest'
      ])
    );
  });
  function taskCases(task: string, ...paths: string[]) {
    return paths.map((file): [string, string] => [file, task]);
  }

  it.each([
    ...taskCases(
      ':forum-content-selection:testDebugUnitTest',
      'modules/forum-content-selection/android/src/main/renamed.kt',
      'src/features/topic/selection/TopicSelectionSurface.tsx',
      'scripts/run-forum-selection-native-tests.mjs'
    ),
    ...taskCases(
      ':app:testReleaseUnitTest',
      'patches/react-native+0.88.1.patch',
      'patches/expo-document-picker+58.0.5.patch',
      'patches/expo-sharing+58.0.24.patch',
      'src/platform/network/request.ts'
    ),
    [
      'modules/forum-platform/android/src/main/java/com/wz/reader/svg/SvgRendererModule.kt',
      ':forum-platform:testDebugUnitTest'
    ],
    ['patches/react-native+0.88.1.patch', ':react-native:packages:react-native:ReactAndroid:testDebugUnitTest'],
    ['plugins/withForumPlatform.js', ':react-native:packages:react-native:ReactAndroid:testDebugUnitTest'],
    ...taskCases(
      ':forum-platform:testDebugUnitTest',
      'plugins/withForumPlatform.js',
      'src/platform/update/appUpdateDownload.ts',
      'src/platform/android/forumSearchCustomTab.ts',
      'src/platform/android/secureRandom.ts',
      'src/platform/storage/readerFonts.ts',
      'src/platform/storage/storeOrderJournal.ts',
      'src/domain/reader/readerFonts.ts',
      'src/platform/notifications/notificationSystem.ts',
      'src/ui/media/PreviewRegionImage.tsx',
      'src/features/topic/rendering/TerminalText.tsx',
      'src/features/topic/components/TopicContentBlock.tsx',
      'src/features/topic/rendering/TopicSplitDisclosure.tsx'
    ),
    ...taskCases(
      ':app:testReleaseUnitTest',
      'src/features/account/components/CaptchaOnlyWebView.tsx',
      'src/features/account/components/CleanAuthSubmitWebView.tsx',
      'src/features/account/components/useWebViewDocumentMount.ts',
      'src/domain/network/scriptEncoding.ts',
      'src/ui/sheets/ComposerBottomSheet.tsx',
      'src/ui/sheets/FixedComposerPanel.tsx',
      'src/ui/controls/useAndroidModalKeyboard.ts',
      'src/ui/hooks/useKeyboardHandoff.ts',
      'src/ui/composer/ComposerKeyboardHost.tsx',
      'modules/forum-platform/android/src/main/java/com/wz/reader/composer/ComposerKeyboardHost.kt',
      'src/ui/composer/StructuredReplyComposer.tsx',
      'src/ui/composer/composerDocumentLifecycle.ts',
      'src/ui/composer/useComposerHostActionBridge.ts'
    ),
    ['patches/expo-file-system+58.0.16.patch', ':expo-file-system:testDebugUnitTest'],
    ['src/platform/update/download.ts', ':expo-file-system:testDebugUnitTest'],
    ['patches/expo-image+58.0.19.patch', ':expo-image:testDebugUnitTest'],
    ['patches/expo-blur+58.0.6.patch', ':expo-blur:testDebugUnitTest'],
    ['patches/expo-image+58.0.19.patch', ':forum-platform:testDebugUnitTest'],
    ...taskCases(
      ':app:testReleaseUnitTest',
      'tests/native/ComposerKeyboardTest.kt',
      'tests/native/ComposerWebViewPrewarmTest.kt',
      'tests/native/CreditWebViewNavigationTest.kt',
      'tests/native/composer-keyboard.gradle',
      'patches/react-native-screens+4.30.1.patch'
    )
  ])('schedules the JVM task for %s including %s', (file, task) => {
    expect(relatedNativeTasks([file])).toContain(task);
  });
  it.each([
    '<testsuite name="Owner" tests="1"><testcase classname="Neighbor" name="success"/></testsuite>',
    '<testsuite name="Owner" tests="42" skipped="0" failures="0" errors="0"/>',
    '<testsuite name="Owner" tests="1"><testcase classname="Owner" name="failed"><failure/></testcase></testsuite>',
    '<testsuite name="Owner" tests="1"><testcase classname="Owner" name="errored"><error/></testcase></testsuite>',
    '<testsuite name="Owner" tests="1"><testcase classname="Owner" name="skipped"><skipped/></testcase></testsuite>',
    '<testsuite name="Owner" tests="2"><testcase classname="Owner" name="same"/><testcase classname="Owner" name="same"/></testsuite>',
    '<testsuite name="Owner" tests="0" skipped="0" failures="0" errors="0"/>',
    '<testsuite name="Owner" tests="3" skipped="3" failures="0" errors="0"/>',
    '<testsuite name="Owner" tests="3" skipped="0" failures="1" errors="0"/>',
    '<testsuite name="Owner" tests="3" skipped="0" failures="0" errors="1"/>'
  ])('rejects a report that does not prove the requested owner: %s', (xml) => {
    const root = temporaryDirectory('native-owner-');
    const run = beginNativeTestReportRun(root);
    writeFileSync(join(root, 'TEST.xml'), xml);
    expect(() => verifyNativeTestReports(root, run, ['Owner'])).toThrow();
  });
  it('accepts fresh XML when the wall clock leads the filesystem and rejects missing, empty and stale reports', () => {
    const root = temporaryDirectory('native-reports-');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5000);
    try {
      const run = beginNativeTestReportRun(root);
      expect(() => verifyNativeTestReports(root, run)).toThrow();
      const file = join(root, 'TEST-owner.xml');
      writeFileSync(file, '<testsuite tests="0"/>');
      expect(() => verifyNativeTestReports(root, run)).toThrow();
      writeFileSync(
        file,
        '<testsuite tests="2"><testcase classname="Owner" name="first"/><testcase classname="Owner" name="second"/></testsuite>'
      );
      expect(verifyNativeTestReports(root, run)).toBe(2);
      utimesSync(file, new Date(0), new Date(0));
      expect(() => verifyNativeTestReports(root, run)).toThrow();
      writeFileSync(
        join(root, 'TEST-neighbor.xml'),
        '<testsuite name="Neighbor" tests="1"><testcase classname="Neighbor" name="success"/></testsuite>'
      );
      expect(() => verifyNativeTestReports(root, run, ['Owner'])).toThrow('Owner');
      writeFileSync(
        file,
        '<testsuite name="Combined" tests="3" skipped="1"><testcase classname="Owner" name="ran"/><testcase classname="Second" name="alsoRan"/><testcase classname="Owner" name="omitted"><skipped/></testcase></testsuite>'
      );
      expect(verifyNativeTestReports(root, run, ['Owner', 'Second#alsoRan'])).toBe(3);
      expect(() => verifyNativeTestReports(root, run, ['Owner#omitted'])).toThrow('Owner#omitted');
      expect(() => verifyNativeTestReports(root, run, ['Owner#missing'])).toThrow('Owner#missing');
    } finally {
      clock.mockRestore();
    }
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
    expect(() =>
      verifyNativeTestReports(root, started, ['Owner#earlier', 'Owner#current'], { exactCases: true })
    ).toThrow('Owner#earlier');
    expect(verifyNativeTestReports(root, started, ['Owner#current'], { exactCases: true })).toBe(1);
  });
});

describe('image instrumentation runner mode isolation', () => {
  const fileFaultOwners = [
    'PlatformFileFaultInstrumentedTest#backupWriterRejectsProviderIoAndQuotaErrorsAfterPartialWrites',
    'PlatformFileFaultInstrumentedTest#managedImageDownloadPropagatesProviderEnospcAndRemovesItsPart',
    'PlatformFileFaultInstrumentedTest#backupWriterRejectsAnAlreadyReportedReliableDescriptorErrorAtClose',
    'PlatformExportInstrumentedTest#realBackupBridgeRejectsProviderWriteFailuresAndReleasesItsPendingOperation'
  ].map((owner) => `com.wz.reader.${owner}`);
  const topicShareOwners = [
    'singleLongPngIncludesAllRowsAndKeepsEveryBitmapUnder256Rows',
    'cancellationDiskFailureAndChangingLayoutDiscardThePartialPng',
    'realFabricScrollViewAndExpoImageCaptureThroughTheJsBridge',
    'realShareSheetPreservesOriginalImageDetailAndExportsOnePng'
  ].map((method) => `com.wz.reader.TopicShareCaptureInstrumentedTest#${method}`);
  const registryOwner =
    'com.wz.reader.AnimatedPropsRegistryInstrumentedTest#actualRegistrySettlesEvictsAndRefreshesInvalidatedProps';
  it.each([
    ['--registry-settlement', [registryOwner], 180_000],
    ['--hardware-pressure', ['NetworkImageHardwarePressureInstrumentedTest'], 300_000],
    ['--topic-share', [topicShareOwners.join(',')], 300_000],
    ['--svg-only', ['SvgRendererInstrumentedTest'], 180_000],
    ...['summary-only', 'wrong-sdk', 'assumption', 'partial-identity'].map(
      (failure): [string, string[], number, string] => ['--svg-only', ['SvgRendererInstrumentedTest'], 180_000, failure]
    ),
    ['--hardware-pressure', ['NetworkImageHardwarePressureInstrumentedTest'], 300_000, 'wrong-owner'],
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
    ['--platform-file-faults', [fileFaultOwners.join(',')], 300_000],
    ...['missing', 'started', 'skipped', 'duplicate', 'wrong-owner', 'failed', 'summary-only'].flatMap(
      (failure): [string, string[], number, string][] => [
        ['--platform-file-faults', [fileFaultOwners.join(',')], 300_000, failure],
        ['--topic-share', [topicShareOwners.join(',')], 300_000, failure],
        ['--registry-settlement', [registryOwner], 180_000, failure]
      ]
    ),
    ...['missing-final-code', 'failed-final-code', 'duplicate-final-code', 'instrumentation-failed'].map(
      (failure): [string, string[], number, string] => ['--registry-settlement', [registryOwner], 180_000, failure]
    ),
    [
      '',
      [
        'NetworkImageRuntimeInstrumentedTest,com.wz.reader.PreviewRegionRenderingInstrumentedTest,com.wz.reader.ManagedCookieResponsesInstrumentedTest#actualHttpUpdatesAndDeletionSurviveCancellationInThePlatformCookieStore,com.wz.reader.ManagedCookieResponsesInstrumentedTest#rawResponseAttributesAndExpiryFollowAndroidRules,com.wz.reader.SvgRendererInstrumentedTest',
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
  ] satisfies [string, readonly string[], number, string?][])(
    'keeps %s restricted to completed owners with %s at timeout %s and failure %s',
    async (mode, owners, timeout, failure?: string) => {
      const originalArgv = process.argv;
      const registry = mode === '--registry-settlement';
      const installTransport = instrumentationInstallTransport();
      const exec = vi.fn(
        (command: string, args: readonly string[], _options?: { timeout?: number; env?: NodeJS.ProcessEnv }) => {
          const installation = installTransport(command, args);
          if (installation !== undefined) return installation;
          if (args[0] === 'devices') return 'List of devices attached\nemulator-5556\tdevice\n';
          if (args.includes('emu'))
            return registry ? 'WZ_Performance_Isolated_20261201\nOK\n' : 'WZ_ImageRuntime_Test_API35\nOK\n';
          if (args.includes('getprop')) return failure === 'wrong-sdk' ? '34' : '35';
          if (args.includes('instrument')) return instrumentationReceipt(args[args.indexOf('class') + 1], failure);
          return '';
        }
      );
      const spawn = vi.fn((_command: string, _args: readonly string[], _options: { env: NodeJS.ProcessEnv }) => ({
        status: 0
      }));
      const write = vi.fn<(file: string, contents: string) => void>();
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
        rmSync: vi.fn(),
        writeFileSync: write
      }));
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      try {
        vi.stubEnv('EXPO_OVERRIDE_METRO_CONFIG', 'private-storage.cjs');
        vi.stubEnv('ENTRY_FILE', 'private-entry.ts');
        vi.stubEnv('ORG_GRADLE_PROJECT_WZ_ANDROID_KEY_ALIAS', 'fixture');
        vi.stubEnv('GRADLE_OPTS', '-Dorg.gradle.project.WZ_ANDROID_KEY_ALIAS=fixture');
        process.argv = [process.execPath, 'scripts/run-network-image-instrumented-tests.mjs', ...(mode ? [mode] : [])];
        const running = import('../../scripts/run-network-image-instrumented-tests.mjs');
        if (failure === 'wrong-sdk') {
          await expect(running).rejects.toThrow('Expected Android API 35');
          expect(spawn).not.toHaveBeenCalled();
          expect(exec.mock.calls.some(([, args]) => args.includes('install'))).toBe(false);
          return;
        }
        if (failure) await expect(running).rejects.toThrow('instrumentation');
        else await running;
        const instruments = exec.mock.calls.filter(([, args]) => args.includes('instrument'));
        if (!mode && !failure) {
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
        expect(instruments.map(([, args]) => args[args.indexOf('class') + 1])).toEqual(
          owners.map((owner) => (owner.startsWith('com.wz.reader.') ? owner : `com.wz.reader.${owner}`))
        );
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
          expect(init).not.toMatch(/entryFile|manifest\.srcFile|res\.srcDir/);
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
        expect(spawn.mock.calls.at(-1)?.[1]).toContain(':app:assembleRelease');
        expect(spawn.mock.calls.at(-1)?.[1].some((arg) => arg.includes(initFile))).toBe(false);
        const childEnvironments = [
          ...spawn.mock.calls.map(([, , options]) => options.env),
          ...exec.mock.calls
            .filter(([command]) => command === 'adb')
            .map(([, , options]) => options?.env ?? process.env)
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
        expect(spawn).toHaveBeenCalledTimes(2);
      } finally {
        vi.unstubAllEnvs();
        process.argv = originalArgv;
        log.mockRestore();
        output.mockRestore();
        vi.doUnmock('node:child_process');
        vi.doUnmock('node:crypto');
        vi.doUnmock('node:fs');
        vi.resetModules();
      }
    }
  );
  it('keeps the registry oracle in a stable deferred CMake asset', () => {
    const cmake = readFileSync(
      new URL('../native/reanimated-settlement/registry-proof.cmake', import.meta.url),
      'utf8'
    );
    expect(cmake).toContain('cmake_language(DEFER CALL wz_add_registry_proof)');
    expect(cmake).toContain('${CMAKE_CURRENT_FUNCTION_LIST_DIR}/registry-proof.cpp');
    expect(cmake).toContain('target_link_libraries(reanimated hermes-engine::hermesvm)');
    expect(cmake).not.toMatch(/\.codex-tmp|registry-bootstrap/);
  });
});

describe('image instrumentation permission lease cleanup', () => {
  async function runFixture(
    failures: {
      instrument?: { error: unknown };
      grant?: { error: unknown };
      revoke?: { error: unknown };
      fixture?: { error: unknown };
      restoreBuild?: { error: unknown };
      permissionGranted?: boolean;
    } = {}
  ) {
    const originalArgv = process.argv;
    const installTransport = instrumentationInstallTransport(failures.permissionGranted);
    const exec = vi.fn((command: string, args: readonly string[]) => {
      const installation = installTransport(command, args);
      if (installation !== undefined) return installation;
      if (args[0] === 'devices') return 'List of devices attached\nemulator-5556\tdevice\n';
      if (args.includes('emu')) return 'WZ_ImageRuntime_Test_API35\nOK\n';
      if (args.includes('grant') && failures.grant) throw failures.grant.error;
      if (args.includes('instrument')) {
        if (failures.instrument) throw failures.instrument.error;
        return instrumentationReceipt(args[args.indexOf('class') + 1]);
      }
      if (args.includes('getprop')) return '35';
      if (args.includes('revoke') && failures.revoke) throw failures.revoke.error;
      return '';
    });
    const spawn = vi.fn((): { status: number | null; error?: unknown } =>
      spawn.mock.calls.length === 2 && failures.restoreBuild
        ? { error: failures.restoreBuild.error, status: null }
        : { status: 0 }
    );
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
      writeFileSync: vi.fn()
    }));
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    let outcome: { kind: 'passed' } | { kind: 'failed'; error: unknown } = { kind: 'passed' };
    try {
      process.argv = [process.execPath, 'scripts/run-network-image-instrumented-tests.mjs', '--platform-exports'];
      await import('../../scripts/run-network-image-instrumented-tests.mjs');
    } catch (error) {
      outcome = { kind: 'failed', error };
    } finally {
      process.argv = originalArgv;
      log.mockRestore();
      output.mockRestore();
      vi.doUnmock('node:child_process');
      vi.doUnmock('node:crypto');
      vi.doUnmock('node:fs');
      vi.resetModules();
    }
    return { outcome, exec, spawn, remove };
  }

  it('retains permission restoration responsibility when the temporary grant fails', async () => {
    const failure = new Error('Permission grant failed');
    const result = await runFixture({ grant: { error: failure } });
    expect(
      result.exec.mock.calls
        .filter(([, args]) => args.includes('grant') || args.includes('revoke'))
        .map(([, args]) => args.slice(2))
    ).toEqual([
      ['shell', 'pm', 'grant', 'com.wz.reader', 'android.permission.READ_MEDIA_IMAGES'],
      ['shell', 'pm', 'revoke', 'com.wz.reader', 'android.permission.READ_MEDIA_IMAGES']
    ]);
    expect(result.exec.mock.calls.some(([, args]) => args.includes('instrument'))).toBe(false);
    expect(result.remove).toHaveBeenCalledOnce();
    expect(result.spawn).toHaveBeenCalledTimes(2);
    if (result.outcome.kind !== 'failed') throw new Error('Expected grant failure');
    expect(result.outcome.error).toBe(failure);
  });

  it('restores the normal build and releases the fixture even when permission restoration fails', async () => {
    const failure = new Error('permission restore');
    const result = await runFixture({ revoke: { error: failure } });
    expect(result.remove).toHaveBeenCalledOnce();
    expect(result.spawn).toHaveBeenCalledTimes(2);
    expect(result.outcome).toEqual({ kind: 'failed', error: failure });
  });

  it('preserves the body and every cleanup failure, including falsy thrown values', async () => {
    const business = new Error('instrumentation');
    const permission = new Error('permission restore');
    const restoreBuild = new Error('normal build restore');
    const result = await runFixture({
      instrument: { error: business },
      revoke: { error: permission },
      fixture: { error: false },
      restoreBuild: { error: restoreBuild }
    });
    expect(result.remove).toHaveBeenCalledOnce();
    expect(result.spawn).toHaveBeenCalledTimes(2);
    if (result.outcome.kind !== 'failed') throw new Error('Expected all causes');
    if (!(result.outcome.error instanceof AggregateError)) throw new Error('Expected compound failure');
    expect(result.outcome.error.errors).toEqual([business, permission, false, restoreBuild]);
  });

  it('preserves an existing image permission and still releases every local resource', async () => {
    const result = await runFixture({ permissionGranted: true });
    expect(result.outcome).toEqual({ kind: 'passed' });
    expect(result.exec.mock.calls.some(([, args]) => args.includes('grant') || args.includes('revoke'))).toBe(false);
    expect(result.remove).toHaveBeenCalledOnce();
    expect(result.spawn).toHaveBeenCalledTimes(2);
  });
});
