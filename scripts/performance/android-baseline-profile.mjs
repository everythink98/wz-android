import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { startupEvents, timingSummary } from '../check-cold-start.mjs';
import { inspectDeviceApk, readInstalledDeviceApk, readIsolatedDeviceApk } from '../device-apk-install.mjs';
import { aapt2FromApkSigner, findApkSignerJar, parseApkBadging } from '../device-apk-signer.mjs';
import { unsignedReleaseChildEnv } from '../release-environment.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const reader = 'com.wz.reader';
const testPackage = `${reader}.baselineprofile`;
const profileAvd = 'WZ_BaselineProfile_Test_API35';
const scenarios = [
  'startup',
  'startupLayout',
  'searchCold',
  'searchWarm',
  'historyCold',
  'historyScroll',
  'feedScroll',
  'longTopicScroll',
  'heavyTopicBack'
];

function command(executable, args, options = {}) {
  return execFileSync(executable, args, {
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
    ...options
  });
}

function outputDirectory(relative) {
  if (!relative) throw new Error('Specify --output under .codex-tmp');
  const directory = path.resolve(relative);
  const scratch = path.join(root, '.codex-tmp');
  if (!directory.startsWith(scratch + path.sep) || existsSync(directory))
    throw new Error('Use a new output directory under .codex-tmp');
  mkdirSync(directory, { recursive: true });
  return directory;
}

function fixture(output) {
  const history = {};
  for (let index = 0; index < 24; index++) {
    const id = String(9_900_000 + index);
    history[`v2ex:${id}`] = {
      savedAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
      visitCount: index + 1,
      topic: {
        source: 'v2ex',
        id,
        title: `Profile 测试历史 ${index + 1}`,
        author: 'fixture',
        category: '问与答',
        createdAt: '',
        url: `https://www.v2ex.com/t/${id}`,
        replyCount: index + 1,
        viewCount: 100 + index
      }
    };
  }
  const contentSources = ['v2ex', 'nodeseek', 'linuxdo', 'yaohuo'].map((source) => ({
    source,
    enabled: source === 'v2ex' || source === 'nodeseek'
  }));
  writeFileSync(
    path.join(output, 'reader-profile-fixture.json'),
    JSON.stringify({ version: 2, history, settings: { contentSources } })
  );
}

function generate(adb, serial, output, androidProject) {
  if (!/^emulator-\d+$/u.test(serial) || adb('emu', 'avd', 'name').split(/\r?\n/u)[0].trim() !== profileAvd) {
    throw new Error(`Generation requires the isolated ${profileAvd} AVD`);
  }
  if (adb('shell', 'getprop', 'ro.build.version.sdk').trim() !== '35') throw new Error('Expected Android API 35');
  const before = readInstalledDeviceApk(adb, reader);
  const android = androidProject ? path.resolve(androidProject) : path.join(root, 'android');
  const startedAt = Date.now();
  command(
    'java',
    [
      '-jar',
      'gradle/wrapper/gradle-wrapper.jar',
      '--no-daemon',
      '--max-workers=3',
      ':app:generateReleaseBaselineProfile',
      '-PreactNativeArchitectures=x86_64',
      '-PEX_DEV_CLIENT_NETWORK_INSPECTOR=false',
      '-PwzProfileTools=generate',
      '-PwzAppBaselineProfile=off',
      `-Pandroid.testInstrumentationRunnerArguments.class=${testPackage}.ReaderProfileGenerator`,
      '-Pandroid.injected.androidTest.leaveApksInstalledAfterRun=true',
      '-Pandroid.experimental.testOptions.uninstallIncompatibleApks=false'
    ],
    {
      cwd: android,
      stdio: 'inherit',
      env: unsignedReleaseChildEnv(process.env, { ANDROID_SERIAL: serial, NODE_ENV: 'production' })
    }
  );
  const after = readInstalledDeviceApk(adb, reader);
  if (before.uid !== after.uid || before.firstInstallTime !== after.firstInstallTime)
    throw new Error('Isolated app installation identity changed');
  const generated = path.join(android, 'app/build/outputs/wz-baseline-profile-generate');
  const rules = readFileSync(path.join(generated, 'baseline-prof.txt'), 'utf8');
  const startup = readFileSync(path.join(generated, 'startup-prof.txt'), 'utf8');
  if (!/^[HSP]*Lcom\/wz\/reader\//mu.test(rules) || !/^[HSP]*Lcom\/wz\/reader\//mu.test(startup)) {
    throw new Error('Generated rules did not cover Reader classes');
  }
  mkdirSync(path.join(output, 'profile'));
  copyFileSync(path.join(generated, 'baseline-prof.txt'), path.join(output, 'profile/baseline-prof.txt'));
  copyFileSync(path.join(generated, 'startup-prof.txt'), path.join(output, 'startup-prof.txt'));
  writeFileSync(
    path.join(output, 'generation.json'),
    JSON.stringify({ serial, startedAt, apkSha256: after.apkSha256 }, null, 2)
  );
}

function assertInstallation(adb, expected) {
  const current = readInstalledDeviceApk(adb, reader);
  if (
    current.uid !== expected.uid ||
    current.firstInstallTime !== expected.firstInstallTime ||
    current.apkSha256 !== expected.apkSha256
  ) {
    throw new Error('Reader APK or installation identity changed during measurement');
  }
}

function measure(adb, serial, output, flags) {
  const { apk, 'test-apk': testApk, scenario, compilation } = flags;
  const iterations = Number(flags.iterations);
  if (
    !apk ||
    !testApk ||
    !scenarios.includes(scenario) ||
    !['none', 'profile'].includes(compilation) ||
    !Number.isInteger(iterations) ||
    iterations < 1 ||
    iterations > 30
  ) {
    throw new Error('Specify --apk --test-apk --scenario --compilation and --iterations (1–30)');
  }
  const sdk = Number(adb('shell', 'getprop', 'ro.build.version.sdk').trim());
  if (!Number.isInteger(sdk) || sdk < 34) {
    throw new Error('Compilation control requires Android API 34 or later');
  }
  const emulator = /^emulator-\d+$/u.test(serial);
  if (emulator && adb('emu', 'avd', 'name').split(/\r?\n/u)[0].trim() !== profileAvd)
    throw new Error(`Emulator smoke measurements require ${profileAvd}`);
  const identity = readInstalledDeviceApk(adb, reader);
  const candidate = inspectDeviceApk(apk);
  if (candidate.package !== reader || identity.apkSha256 !== candidate.apkSha256)
    throw new Error('Install the matching Reader APK using the preserve-data installation procedure');
  const signer = findApkSignerJar();
  if (!signer) throw new Error('Android app inspection tools unavailable');
  const testBadging = command(aapt2FromApkSigner(signer), ['dump', 'badging', testApk]);
  if (parseApkBadging(testBadging)?.package !== testPackage)
    throw new Error('Unexpected standalone instrumentation APK');
  const testSha = createHash('sha256').update(readFileSync(testApk)).digest('hex');
  if (readIsolatedDeviceApk(adb, testPackage)?.apkSha256 !== testSha) {
    adb('install', '-r', '-t', path.resolve(testApk));
    if (readInstalledDeviceApk(adb, testPackage).apkSha256 !== testSha)
      throw new Error('Instrumentation APK did not match after installation');
  }
  assertInstallation(adb, identity);

  const remote = `/sdcard/Android/media/${testPackage}/wz-measure-${Date.now()}`;
  const args = [
    'shell',
    'am',
    'instrument',
    '-w',
    '-r',
    '-e',
    'class',
    `${testPackage}.ReaderBenchmark#${scenario}`,
    '-e',
    'wzCompilation',
    compilation,
    '-e',
    'wzIterations',
    String(iterations),
    '-e',
    'additionalTestOutputDir',
    remote
  ];
  if (emulator) args.push('-e', 'androidx.benchmark.suppressErrors', 'EMULATOR');
  let transcript;
  try {
    transcript = command('adb', ['-s', serial, ...args, `${testPackage}/androidx.test.runner.AndroidJUnitRunner`], {
      timeout: 60_000 + iterations * 65_000
    });
  } catch (error) {
    if (typeof error.stdout === 'string') writeFileSync(path.join(output, 'instrumentation.txt'), error.stdout);
    if (error.code === 'ETIMEDOUT') {
      assertInstallation(adb, identity);
      adb('shell', 'am', 'force-stop', testPackage);
      throw new Error('Benchmark timed out. Stopped the test package and retained the partial transcript.', {
        cause: error
      });
    }
    throw error;
  }
  writeFileSync(path.join(output, 'instrumentation.txt'), transcript);
  assertInstallation(adb, identity);
  const dexopt = adb('shell', 'pm', 'art', 'dump', reader);
  const observedFilter = /\[status=([a-z-]+)\] \[reason=[^\r\n]+?\] \[primary-abi\]/u.exec(dexopt)?.[1];
  const startup = [
    ...transcript.matchAll(
      /^INSTRUMENTATION_STATUS: wzStartupEvidence=(\d+) (?:(valid|verification-blocked|missing-feed) )?([\w+/=]*)\r?$/gmu
    )
  ].map(([, pid, validity, log]) => {
    const events = startupEvents(Buffer.from(log, 'base64').toString('utf8'));
    const sessions = new Set(events.map((event) => event.processSessionId));
    const phases = sessions.size === 1 ? Object.fromEntries(events.map((event) => [event.state, event.elapsedMs])) : {};
    const invalidReason = validity && validity !== 'valid' ? validity : undefined;
    return { pid, buildId: events[0]?.buildId, processSessionId: events[0]?.processSessionId, phases, invalidReason };
  });
  const startupSummary = Object.fromEntries(
    ['page-ready', 'feed-content', 'feed-terminal'].map((phase) => [
      phase,
      timingSummary(startup.filter((sample) => !sample.invalidReason).map((sample) => sample.phases[phase]))
    ])
  );
  const historyActions = [
    ...transcript.matchAll(/^INSTRUMENTATION_STATUS: wzHistoryAction=(\d+) (\d+) ([\w+/=]+)\s*$/gmu)
  ].map(([, pid, marker, frames]) => ({
    pid: Number(pid),
    markerNs: marker,
    frameStats: Buffer.from(frames, 'base64').toString('utf8')
  }));
  const searchActions = [
    ...transcript.matchAll(
      /^INSTRUMENTATION_STATUS: wzSearchAction=(feed-to-search|search-to-feed) (\d+) (\d+) ([\w+/=]+)\s*$/gmu
    )
  ].map(([, direction, pid, marker, frames]) => ({
    direction,
    pid: Number(pid),
    markerNs: marker,
    frameStats: Buffer.from(frames, 'base64').toString('utf8')
  }));
  const returnActions = [...transcript.matchAll(/^INSTRUMENTATION_STATUS: wzReturnAction=(\d+) (\d+)\r?$/gmu)].map(
    ([, pid, commandMarkerNs]) => ({ pid: Number(pid), commandMarkerNs })
  );
  const rejectedPreparations = [
    ...transcript.matchAll(/^INSTRUMENTATION_STATUS: wzRejectedPreparation=verification-blocked\r?$/gmu)
  ].length;
  const verificationBlocked =
    rejectedPreparations > 0 ||
    startup.some((sample) => sample.invalidReason === 'verification-blocked') ||
    transcript.includes('Site verification overlay blocked the Reader journey');
  const passed = !verificationBlocked && /\bOK \(1 test\)/u.test(transcript);
  const result = {
    serial,
    scenario,
    compilation,
    iterations,
    emulator,
    observedFilter,
    passed,
    verificationBlocked,
    rejectedPreparations,
    apkSha256: candidate.apkSha256,
    uid: identity.uid,
    firstInstallTime: identity.firstInstallTime,
    startup,
    startupSummary,
    historyActions,
    searchActions,
    returnActions
  };
  writeFileSync(path.join(output, 'measurement.json'), JSON.stringify(result, null, 2));
  if (verificationBlocked) {
    try {
      if (adb('shell', `if [ -d ${remote} ]; then echo present; fi`).trim() === 'present') adb('pull', remote, output);
    } catch {
      console.error(
        'Could not retrieve the partial Macrobenchmark traces. The local instrumentation report was saved.'
      );
    }
    console.error(
      'Site verification stopped the batch. Complete verification in Reader before starting another batch.'
    );
    process.exitCode = 2;
    return;
  }
  if (!passed) {
    if (transcript.includes('UiAutomationService') && transcript.includes('already registered!')) {
      throw new Error('Android UiAutomation is occupied. Close the UI inspection session before retrying.');
    }
    throw new Error('Macrobenchmark failed. Check the local instrumentation report');
  }
  adb('pull', remote, output);
  if (observedFilter !== (compilation === 'none' ? 'verify' : 'speed-profile'))
    throw new Error('ART compilation changed during the run');
  if (!readdirSync(path.join(output, path.posix.basename(remote))).some((name) => name.endsWith('-benchmarkData.json')))
    throw new Error('Missing Macrobenchmark metrics');
  if (scenario === 'historyCold' && historyActions.length !== iterations)
    throw new Error('Missing history action evidence');
  if (scenario === 'searchWarm' && searchActions.length !== 2 * iterations)
    throw new Error('Missing Search transition evidence');
  if (
    scenario === 'heavyTopicBack' &&
    (returnActions.length !== iterations || new Set(returnActions.map((sample) => sample.pid)).size !== 1)
  ) {
    throw new Error('Missing heavy-topic return actions in a single Reader process');
  }
  if (scenario === 'startup' || scenario === 'startupLayout') {
    const valid = startup.filter((sample) => !sample.invalidReason);
    if (
      startup.length !== iterations ||
      !valid.length ||
      startupSummary['page-ready'].count !== valid.length ||
      (scenario === 'startup' && startupSummary['feed-terminal'].count !== valid.length) ||
      new Set(startup.map((sample) => sample.pid)).size !== iterations ||
      new Set(valid.map((sample) => sample.processSessionId)).size !== valid.length ||
      new Set(valid.map((sample) => sample.buildId)).size !== 1
    ) {
      throw new Error('Invalid startup sample coverage. Check the local measurement report');
    }
  }
}

function main() {
  const [action, ...args] = process.argv.slice(2);
  const { values } = parseArgs({
    args,
    options: {
      serial: { type: 'string' },
      output: { type: 'string' },
      apk: { type: 'string' },
      'test-apk': { type: 'string' },
      scenario: { type: 'string' },
      compilation: { type: 'string' },
      'android-project': { type: 'string' },
      iterations: { type: 'string', default: '10' }
    }
  });
  if (!['fixture', 'generate', 'measure'].includes(action)) throw new Error('Use fixture, generate, or measure');
  if (action !== 'fixture' && (!values.serial || !/^[\w.:-]+$/u.test(values.serial)))
    throw new Error('An explicit --serial is required');
  if (values['android-project'] && action !== 'generate') throw new Error('--android-project requires generate');
  const adb = (...params) => command('adb', ['-s', values.serial, ...params], { timeout: 40 * 60_000 });
  const output = outputDirectory(values.output);
  if (action === 'fixture') fixture(output);
  if (action === 'generate') generate(adb, values.serial, output, values['android-project']);
  if (action === 'measure') measure(adb, values.serial, output, values);
}

try {
  main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
