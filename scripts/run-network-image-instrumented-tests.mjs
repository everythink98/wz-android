import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installDeviceApk, readIsolatedDeviceApk } from './device-apk-install.mjs';
import { readProofAvd, selectConnectedProofDevice } from './isolated-proof-avd.mjs';
import {
  androidInstrumentationCases,
  selectedAndroidInstrumentationCases,
  verifyAndroidInstrumentation
} from './native-test-plan.mjs';

const usage =
  'Usage: node scripts/run-network-image-instrumented-tests.mjs [--platform-exports | --platform-export-ui | --platform-file-faults | --topic-share | --svg-only | --hardware-pressure | --registry-settlement]';
if (process.argv.length === 3 && process.argv[2] === '--help') {
  console.log(usage);
  process.exit(0);
}
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const android = path.join(root, 'android');
const svgOnly = process.argv.includes('--svg-only');
const hardwarePressure = process.argv.includes('--hardware-pressure');
const platformExportUi = process.argv.includes('--platform-export-ui');
const platformExports = platformExportUi || process.argv.includes('--platform-exports');
const platformFileFaults = process.argv.includes('--platform-file-faults');
const topicShare = process.argv.includes('--topic-share');
const registrySettlement = process.argv.includes('--registry-settlement');
const platformProof = platformExports || platformFileFaults;
if (
  process.argv.length > 3 ||
  process.argv
    .slice(2)
    .some(
      (arg) =>
        ![
          '--platform-exports',
          '--platform-export-ui',
          '--platform-file-faults',
          '--topic-share',
          '--svg-only',
          '--hardware-pressure',
          '--registry-settlement'
        ].includes(arg)
    )
)
  throw new Error(usage);
const runAdb = (...args) => execFileSync('adb', args, { encoding: 'utf8' });
const { serial, avd } = selectConnectedProofDevice(
  runAdb('devices'),
  (candidate) => readProofAvd((...args) => runAdb('-s', candidate, ...args)),
  'WZ_ImageRuntime_Test_API35',
  process.env.ANDROID_SERIAL
);
const adb = (...args) => runAdb('-s', serial, ...args);
if (adb('shell', 'getprop', 'ro.build.version.sdk').trim() !== '35')
  throw new Error(`Expected Android API 35 on ${avd}`);
const sourceCases = androidInstrumentationCases(
  path.join(
    root,
    registrySettlement
      ? 'tests/native/reanimated-settlement/androidTest'
      : 'modules/forum-platform/android/src/hostTest/java'
  )
);
const cookieClass = 'com.wz.reader.ManagedCookieResponsesInstrumentedTest';
const cookieStages = [
  ['cookieProofStage', 'write', 'persistRenewalBeforeProcessExit'],
  ['cookieProofStage', 'read', 'restartedProcessAuthenticatesWithPersistedRenewal'],
  ...['complete', 'error', 'cancel'].flatMap((mode) => [
    ['webViewCookieMode', mode, 'observeWebViewTerminalCookieBeforeProcessExit'],
    ['webViewCookieMode', mode, 'observeWebViewTerminalCookieAfterProcessRestart']
  ])
];

function runInstrumentation(classes, args, timeout) {
  const expected = selectedAndroidInstrumentationCases(sourceCases, classes);
  const output = execFileSync(
    'adb',
    [
      '-s',
      serial,
      'shell',
      'am',
      'instrument',
      '-w',
      '-r',
      ...args,
      '-e',
      'class',
      classes,
      'com.wz.reader.test/androidx.test.runner.AndroidJUnitRunner'
    ],
    { encoding: 'utf8', timeout }
  );
  process.stdout.write(output);
  verifyAndroidInstrumentation(output, expected);
}
const packages = [
  { pkg: 'com.wz.reader', apk: path.join(android, 'app/build/outputs/apk/release/app-release.apk') },
  {
    pkg: 'com.wz.reader.test',
    apk: path.join(android, 'app/build/outputs/apk/androidTest/release/app-release-androidTest.apk')
  }
].map((artifact) => ({ ...artifact, expected: readIsolatedDeviceApk(adb, artifact.pkg) }));
const scratchRoot = path.join(root, '.codex-tmp');
mkdirSync(scratchRoot, { recursive: true });
const fixture = mkdtempSync(path.join(scratchRoot, 'network-image-test-'));
const proofBuildId = randomUUID().replaceAll('-', '');
const initScript = path.join(fixture, 'init.gradle');
/** @type {'unchanged' | 'revoke-required'} */
let imagePermissionPolicy = 'unchanged';
/** @type {{ kind: 'none' } | { kind: 'failed', error: unknown }} */
let businessFailure = { kind: 'none' };

function gradle(args) {
  const wrapper = path.join(android, process.platform === 'win32' ? 'gradlew.bat' : 'gradlew');
  const result = spawnSync(
    wrapper,
    [
      ...args,
      '-I',
      '../tests/native/forum-platform.gradle',
      '-PreactNativeArchitectures=x86_64',
      '--max-workers=4',
      '--no-daemon'
    ],
    {
      cwd: android,
      env: Object.fromEntries(
        Object.entries({ ...process.env, NODE_ENV: 'production' }).filter(
          ([name]) => !name.startsWith('WZ_ANDROID_KEY')
        )
      ),
      shell: process.platform === 'win32',
      stdio: 'inherit'
    }
  );
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Gradle failed: ${result.status}`);
}

try {
  mkdirSync(path.join(fixture, 'res', 'xml'), { recursive: true });
  writeFileSync(
    path.join(fixture, 'res', 'xml', 'image_runtime_test_network_config.xml'),
    '<network-security-config><base-config cleartextTrafficPermitted="false"/>' +
      '<domain-config cleartextTrafficPermitted="true"><domain includeSubdomains="false">127.0.0.1</domain>' +
      (platformFileFaults ? '' : '<domain includeSubdomains="false">localhost</domain>') +
      '</domain-config></network-security-config>'
  );
  writeFileSync(
    path.join(fixture, 'AndroidManifest.xml'),
    '<manifest xmlns:android="http://schemas.android.com/apk/res/android">' +
      '<application android:networkSecurityConfig="@xml/image_runtime_test_network_config">' +
      (platformProof
        ? '<activity android:name="com.wz.reader.MainActivity"><intent-filter><action android:name="android.intent.action.VIEW"/><category android:name="android.intent.category.DEFAULT"/><category android:name="android.intent.category.BROWSABLE"/><data android:scheme="wzreviewproof"/></intent-filter></activity>'
        : '') +
      '</application></manifest>'
  );
  // Only this invocation overlays the local fixture; app.json and production manifests stay unchanged.
  const relativeFixture = path.relative(android, fixture).replaceAll('\\', '/').replaceAll("'", "\\'");
  writeFileSync(
    initScript,
    `beforeProject { p ->
${
  registrySettlement
    ? `
  p.plugins.withId('com.android.library') {
    if (p.name == 'react-native-reanimated') {
      p.dependencies.add('implementation', 'com.facebook.react:hermes-android')
      p.extensions.getByName('android').defaultConfig.externalNativeBuild.cmake.arguments(
        '-DCMAKE_PROJECT_Reanimated_INCLUDE=' + new File(p.rootDir.parentFile, 'tests/native/reanimated-settlement/registry-proof.cmake').absolutePath.replace(File.separator, '/'))
    }
  }
`
    : ''
}
  p.plugins.withId('com.android.application') {
    def config = p.extensions.getByName('android')
    config.testBuildType = 'release'
    p.extensions.getByName('androidComponents').finalizeDsl { dsl ->
      dsl.defaultConfig.buildConfigField('String', 'DIAGNOSTIC_BUILD_ID', '"${proofBuildId}"')
    }
    def fixture = new File(p.rootDir, '${relativeFixture}')
${
  registrySettlement
    ? `
    def registry = new File(p.rootDir.parentFile, 'tests/native/reanimated-settlement')
    config.sourceSets.getByName('release').java.srcDir(new File(registry, 'java'))
    config.sourceSets.getByName('androidTest').java.srcDir(new File(registry, 'androidTest'))
`
    : `
    config.sourceSets.getByName('release').manifest.srcFile(new File(fixture, 'AndroidManifest.xml'))
    config.sourceSets.getByName('release').res.srcDir(new File(fixture, 'res'))
    p.afterEvaluate { p.extensions.getByName('react').entryFile.set(new File(p.rootDir.parentFile, '${platformProof ? 'dev/review-remediation-proof/index.tsx' : topicShare ? 'dev/topic-share-capture-proof/index.tsx' : 'dev/image-runtime-proof/index.tsx'}')) }
`
}
  }
}
`
  );
  gradle([
    '-I',
    process.platform === 'win32' ? `"${initScript}"` : initScript,
    ':app:assembleRelease',
    ':app:assembleReleaseAndroidTest',
    '-Pandroid.enableMinifyInReleaseBuilds=false',
    '-Pandroid.enableShrinkResourcesInReleaseBuilds=false'
  ]);
  const builtApk = packages[0].apk;
  if (
    !readFileSync(
      path.join(android, 'app/build/generated/source/buildConfig/release/com/wz/reader/BuildConfig.java'),
      'utf8'
    ).includes(proofBuildId)
  )
    throw new Error('Proof build identity override was not applied');
  console.log(
    `IMAGE_PROOF_APK buildId=${proofBuildId} sha256=${createHash('sha256').update(readFileSync(builtApk)).digest('hex')} mode=${registrySettlement ? 'registry-settlement' : topicShare ? 'topic-share' : hardwarePressure ? 'hardware-pressure' : platformFileFaults ? 'platform-file-faults' : platformExports ? 'platform-exports' : svgOnly ? 'svg' : 'network-svg'} avd=${avd}`
  );
  for (const artifact of packages) {
    installDeviceApk({ adb, ...artifact, allowNew: true });
  }
  if (platformExports) {
    const packageState = execFileSync('adb', ['-s', serial, 'shell', 'dumpsys', 'package', 'com.wz.reader'], {
      encoding: 'utf8'
    });
    imagePermissionPolicy = /android\.permission\.READ_MEDIA_IMAGES: granted=true/.test(packageState)
      ? 'unchanged'
      : 'revoke-required';
    if (imagePermissionPolicy === 'revoke-required')
      execFileSync('adb', [
        '-s',
        serial,
        'shell',
        'pm',
        'grant',
        'com.wz.reader',
        'android.permission.READ_MEDIA_IMAGES'
      ]);
  }
  const primaryClasses = topicShare
    ? [
        'com.wz.reader.TopicShareCaptureInstrumentedTest#singleLongPngIncludesAllRowsAndKeepsEveryBitmapUnder256Rows',
        'com.wz.reader.TopicShareCaptureInstrumentedTest#cancellationDiskFailureAndChangingLayoutDiscardThePartialPng',
        'com.wz.reader.TopicShareCaptureInstrumentedTest#realFabricScrollViewAndExpoImageCaptureThroughTheJsBridge',
        'com.wz.reader.TopicShareCaptureInstrumentedTest#realShareSheetPreservesOriginalImageDetailAndExportsOnePng'
      ].join(',')
    : hardwarePressure
      ? 'com.wz.reader.NetworkImageHardwarePressureInstrumentedTest'
      : platformFileFaults
        ? [
            'com.wz.reader.PlatformFileFaultInstrumentedTest#backupWriterRejectsProviderIoAndQuotaErrorsAfterPartialWrites',
            'com.wz.reader.PlatformFileFaultInstrumentedTest#managedImageDownloadPropagatesProviderEnospcAndRemovesItsPart',
            'com.wz.reader.PlatformFileFaultInstrumentedTest#backupWriterRejectsAnAlreadyReportedReliableDescriptorErrorAtClose',
            'com.wz.reader.PlatformExportInstrumentedTest#realBackupBridgeRejectsProviderWriteFailuresAndReleasesItsPendingOperation'
          ].join(',')
        : platformExports
          ? [
              ...(!platformExportUi ? ['com.wz.reader.ImageDownloadInstrumentedTest'] : []),
              'com.wz.reader.PlatformExportInstrumentedTest#realBackupBridgeRejectsProviderWriteFailuresAndReleasesItsPendingOperation'
            ].join(',')
          : svgOnly
            ? 'com.wz.reader.SvgRendererInstrumentedTest'
            : [
                'com.wz.reader.NetworkImageRuntimeInstrumentedTest',
                'com.wz.reader.PreviewRegionRenderingInstrumentedTest',
                ...sourceCases.filter(
                  (id) =>
                    id.startsWith(`${cookieClass}#`) &&
                    !cookieStages.some(([, , method]) => id === `${cookieClass}#${method}`)
                ),
                'com.wz.reader.SvgRendererInstrumentedTest'
              ].join(',');
  const batches = [
    registrySettlement
      ? 'com.wz.reader.AnimatedPropsRegistryInstrumentedTest#actualRegistrySettlesEvictsAndRefreshesInvalidatedProps'
      : primaryClasses
  ];
  // The system-export owner deliberately destroys BackupExport. Give it its own RN module registry.
  if (platformExports)
    batches.push(
      'com.wz.reader.PlatformExportInstrumentedTest#safRoundTripCancellationRecreationAndDelayedSharingUseRealExpoBridges'
    );
  for (const classes of batches) {
    if (platformExports || hardwarePressure)
      execFileSync('adb', ['-s', serial, 'shell', 'am', 'force-stop', 'com.wz.reader']);
    runInstrumentation(
      classes,
      ['-e', 'proofBuildId', proofBuildId],
      platformProof || hardwarePressure || topicShare ? 300_000 : 180_000
    );
  }
  if (!platformProof && !svgOnly && !hardwarePressure && !topicShare && !registrySettlement) {
    const webViewFailures = [];
    for (const [argument, value, method] of cookieStages) {
      // These stages must run in separate processes against the same synthetic origin.
      execFileSync('adb', ['-s', serial, 'shell', 'am', 'force-stop', 'com.wz.reader']);
      try {
        runInstrumentation(`${cookieClass}#${method}`, ['-e', argument, value], 60_000);
      } catch (error) {
        if (argument !== 'webViewCookieMode') throw error;
        webViewFailures.push(new Error(`${value}: ${method}`, { cause: error }));
      }
    }
    if (webViewFailures.length)
      throw new AggregateError(webViewFailures, 'WebView cookie restart instrumentation failed');
    // Isolate real decode pressure from the identity owner's late-registered decoder and cached Glide LoadPaths.
    execFileSync('adb', ['-s', serial, 'shell', 'am', 'force-stop', 'com.wz.reader']);
    runInstrumentation('com.wz.reader.NetworkImagePressureInstrumentedTest', [], 180_000);
  }
} catch (error) {
  businessFailure = { kind: 'failed', error };
  throw error;
} finally {
  /** @type {unknown[]} */
  const errors = [];
  for (const cleanup of [
    () => {
      if (imagePermissionPolicy === 'revoke-required')
        execFileSync('adb', [
          '-s',
          serial,
          'shell',
          'pm',
          'revoke',
          'com.wz.reader',
          'android.permission.READ_MEDIA_IMAGES'
        ]);
    },
    () => {
      if (path.dirname(path.resolve(fixture)) !== path.resolve(scratchRoot))
        throw new Error('Invalid fixture cleanup path.');
      rmSync(fixture, { recursive: true, force: true });
    },
    // Never leave a loopback-enabled test APK in the normal release output location.
    () => gradle([':app:assembleRelease'])
  ]) {
    try {
      cleanup();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length) {
    if (businessFailure.kind === 'failed') errors.unshift(businessFailure.error);
    if (errors.length === 1) throw errors[0];
    throw new AggregateError(errors, 'Image proof and cleanup failed');
  }
}
