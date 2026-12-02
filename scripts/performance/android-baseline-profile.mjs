import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { forumTopicIdentity } from '../../src/domain/forum/topicLinkIdentity.cjs';
import { resolveNewScratchOutput } from '../scratch-output.mjs';
import { startupEvents, timingSummary } from '../check-cold-start.mjs';
import { inspectDeviceApk, readInstalledDeviceApk, readIsolatedDeviceApk } from '../device-apk-install.mjs';
import { aapt2FromApkSigner, findApkSignerJar, parseApkBadging } from '../device-apk-signer.mjs';
import { unsignedReleaseChildEnv } from '../release-environment.mjs';
import { sharedApi35Avd } from '../isolated-proof-avd.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const reader = 'com.wz.reader';
const testPackage = `${reader}.baselineprofile`;
const profileAvds = ['WZ_BaselineProfile_Test_API35', sharedApi35Avd];
const defaultHeavyTopicUrl = 'https://www.nodeseek.com/post-863650-1';
const heavyTopicScenarios = ['longTopicScroll', 'heavyTopicBack'];
const scenarios = [
  'startup',
  'startupLayout',
  'searchCold',
  'searchWarm',
  'historyCold',
  'historyScroll',
  'feedScroll',
  ...heavyTopicScenarios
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
  const directory = resolveNewScratchOutput(
    path.join(root, '.codex-tmp'),
    relative,
    'Use a new output directory under .codex-tmp'
  );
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

export function prepareHeavyTopicRun(flags) {
  const customUrl = flags['heavy-topic-url'];
  const url = URL.parse(customUrl ?? defaultHeavyTopicUrl);
  if (url?.protocol !== 'https:' || url.username || url.password) {
    throw new Error('--heavy-topic-url must be an https URL without credentials');
  }
  const topic = forumTopicIdentity(url);
  if (!topic) throw new Error('--heavy-topic-url must identify a supported forum topic');
  const title = flags['heavy-topic-title'] ?? (customUrl === undefined ? '整活帖' : undefined);
  // adb shell joins its arguments before the device shell parses them.
  const payload = Buffer.from(JSON.stringify({ url: url.href, ...topic, title }), 'utf8').toString('base64url');
  return { topic, runnerArgs: [['wzHeavyTopic', payload]] };
}

export function hasHeavyTopicEvidence(transcript, topic) {
  const observed = [...transcript.matchAll(/^INSTRUMENTATION_STATUS: wzHeavyTopic=([^\r\n]*)\r?$/gmu)];
  const expected = `${topic.source} ${topic.id}`;
  return observed.length > 0 && observed.every(([, value]) => value === expected);
}

function generate(adb, serial, output, flags, heavyTopicRun) {
  const androidProject = flags['android-project'];
  if (!/^emulator-\d+$/u.test(serial) || !profileAvds.includes(adb('emu', 'avd', 'name').split(/\r?\n/u)[0].trim())) {
    throw new Error(`Generation requires an isolated AVD: ${profileAvds.join(' or ')}`);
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
      ...heavyTopicRun.runnerArgs.map(([key, value]) => `-Pandroid.testInstrumentationRunnerArguments.${key}=${value}`),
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
    JSON.stringify({ serial, startedAt, apkSha256: after.apkSha256, heavyTopic: heavyTopicRun.topic }, null, 2)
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

export function assertBenchmarkMetrics(directory, scenario, iterations) {
  const files = readdirSync(directory).filter((name) => name.endsWith('-benchmarkData.json'));
  const results = files.flatMap(
    (file) => JSON.parse(readFileSync(path.join(directory, file), 'utf8')).benchmarks ?? []
  );
  const benchmark = results[0];
  const startup = scenario === 'startup' || scenario === 'startupLayout';
  const runs = startup
    ? benchmark?.metrics?.timeToInitialDisplayMs?.runs
    : benchmark?.sampledMetrics?.frameDurationCpuMs?.runs;
  const duration = (value) => Number.isFinite(value) && value >= 0;
  if (
    results.length !== 1 ||
    benchmark.className !== `${testPackage}.ReaderBenchmark` ||
    benchmark.name !== scenario ||
    benchmark.repeatIterations !== iterations ||
    !Array.isArray(runs) ||
    runs.length !== iterations ||
    !runs.every((run) => (startup ? duration(run) : Array.isArray(run) && run.length > 0 && run.every(duration)))
  )
    throw new Error('Missing or mismatched Macrobenchmark metrics for ' + scenario);
}

export function measureAndroidBenchmark(adb, serial, output, flags, heavyTopicRun) {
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
  if (emulator) {
    const avd = adb('emu', 'avd', 'name').split(/\r?\n/u)[0].trim();
    if (!profileAvds.includes(avd) || (avd === sharedApi35Avd && sdk !== 35))
      throw new Error(`Emulator smoke measurements require an isolated AVD: ${profileAvds.join(' or ')}`);
  }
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
    remote,
    ...(heavyTopicRun?.runnerArgs ?? []).flatMap(([key, value]) => ['-e', key, value])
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
  const testPassed = !verificationBlocked && /\bOK \(1 test\)/u.test(transcript);
  const heavyTopicEvidence = heavyTopicRun && {
    heavyTopic: heavyTopicRun.topic,
    heavyTopicVerified: hasHeavyTopicEvidence(transcript, heavyTopicRun.topic)
  };
  const passed = testPassed && heavyTopicEvidence?.heavyTopicVerified !== false;
  const result = {
    serial,
    scenario,
    compilation,
    iterations,
    emulator,
    observedFilter,
    ...heavyTopicEvidence,
    passed: false,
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
  const measurementFile = path.join(output, 'measurement.json');
  writeFileSync(measurementFile, JSON.stringify(result, null, 2));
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
    if (testPassed)
      throw new Error('The device did not confirm the selected heavy topic. Check the instrumentation APK and report.');
    if (transcript.includes('UiAutomationService') && transcript.includes('already registered!')) {
      throw new Error('Android UiAutomation is occupied. Close the UI inspection session before retrying.');
    }
    throw new Error('Macrobenchmark failed. Check the local instrumentation report');
  }
  adb('pull', remote, output);
  if (observedFilter !== (compilation === 'none' ? 'verify' : 'speed-profile'))
    throw new Error('ART compilation changed during the run');
  assertBenchmarkMetrics(path.join(output, path.posix.basename(remote)), scenario, iterations);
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
  writeFileSync(measurementFile, JSON.stringify({ ...result, passed: true }, null, 2));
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
      'heavy-topic-url': { type: 'string' },
      'heavy-topic-title': { type: 'string' },
      iterations: { type: 'string', default: '10' }
    }
  });
  if (!['fixture', 'generate', 'measure'].includes(action)) throw new Error('Use fixture, generate, or measure');
  if (action !== 'fixture' && (!values.serial || !/^[\w.:-]+$/u.test(values.serial)))
    throw new Error('An explicit --serial is required');
  if (values['android-project'] && action !== 'generate') throw new Error('--android-project requires generate');
  const runsHeavyTopic =
    action === 'generate' || (action === 'measure' && heavyTopicScenarios.includes(values.scenario));
  const heavyTopicRun = runsHeavyTopic ? prepareHeavyTopicRun(values) : undefined;
  const adb = (...params) => command('adb', ['-s', values.serial, ...params], { timeout: 40 * 60_000 });
  const output = outputDirectory(values.output);
  if (action === 'fixture') fixture(output);
  if (action === 'generate') generate(adb, values.serial, output, values, heavyTopicRun);
  if (action === 'measure') measureAndroidBenchmark(adb, values.serial, output, values, heavyTopicRun);
}

if (import.meta.main) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
