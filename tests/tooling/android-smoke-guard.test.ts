import * as artifacts from '../../scripts/android-artifact.mjs';
import { createHash } from 'node:crypto';
import { copyFileSync, readFileSync, readdirSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { parseAndroidPackageInfo } from '../../scripts/adb-runtime.mjs';
import { checkTabBar } from '../../scripts/check-tab-bar.mjs';

import {
  withAndroidGestures,
  assertCompleteDeviceReplay,
  deviceSelectionArgs,
  isVersionSupported,
  runAgentDevice,
  MIN_AGENT_DEVICE_VERSION
} from '../../scripts/agent-device-runtime.mjs';
import {
  parseBootedAndroidDevice,
  smokeSelection,
  runSmokeChecks,
  resolveSmokeApkPath,
  runApkSanity,
  withSmokeSession
} from '../../scripts/smoke-android.mjs';
import {
  isLoggedOutReplay,
  listReplayFiles,
  matchingAndroidDevices,
  parseAgentDeviceList,
  parseAndroidRecordingScratchPaths,
  parseDeviceReplayCliArgs,
  replayRecordingRecoverySession,
  ReplayCleanupError,
  runReplayBatch
} from '../../scripts/run-device-replay.mjs';
import { resolveLoggedOutDevice } from '../../scripts/run-logged-out-device-replay.mjs';
import {
  isSensitiveReplay,
  probeVerificationPanel,
  runSensitiveReplay,
  sensitiveReplayErrorCode,
  sensitiveReplayPlan
} from '../../scripts/sensitive-replay.mjs';
import { expectExcludes, expectIncludes } from '../unit/checks';
import { expectCauses, rejectionOf, thrownBy } from './proofErrors';
import { temporaryDirectory } from './temporaryDirectory';

const rootDir = path.resolve(__dirname, '../..');

const loggedOutNodeSeekTerminal =
  'id="account-site-nodeseek" label="NodeSeek，未登录，已选择" || id="account-site-nodeseek" label="NodeSeek，已验证，已选择"';
const bootedAndroidDeviceOutput = JSON.stringify({
  success: true,
  data: {
    platform: 'android',
    target: 'mobile',
    device: 'WZ Pixel API 35',
    id: 'emulator-5554',
    kind: 'emulator',
    booted: true
  }
});
const smokeAndroidDevice = {
  id: 'emulator-5554',
  name: 'WZ Pixel API 35',
  platform: 'android',
  booted: true
};
const smokeAndroidDevicesOutput = JSON.stringify({ data: { devices: [smokeAndroidDevice] } });

function readProjectFile(...parts: string[]) {
  return readFileSync(path.join(rootDir, ...parts), 'utf8');
}

function prepareReplayApk(prefix: string) {
  const directory = temporaryDirectory(prefix);
  const apkPath = path.join(directory, 'candidate.apk');
  writeFileSync(path.join(directory, 'index.ts'), 'export {};');
  writeFileSync(apkPath, 'controlled APK');
  artifacts.finishAndroidBuild(directory, apkPath, artifacts.androidInputs(directory), 'fixture', 'local', {
    revision: 'fixture',
    dirty: true
  });
  // Replay still validates the build against its sources, scoped to this temporary project.
  const checkAndroidArtifact: typeof artifacts.checkAndroidArtifact = (_root, apk, options) =>
    artifacts.checkAndroidArtifact(directory, apk, options);
  vi.doMock('../../scripts/android-artifact.mjs', () => ({ ...artifacts, checkAndroidArtifact }));
  return { directory, apkPath };
}

function ordinaryReplayReport(file: string, session: string, replayed: number) {
  return (
    '<testsuites><testsuite name="agent-device replay suite" tests="1" failures="0" skipped="0">' +
    `<testcase name="${path.basename(file)}" file="${file}"><system-out>` +
    `status: passed\nattempts: 1\nsession: ${session}:test:controlled:attempt-1\n` +
    `replayed: ${replayed}\nhealed: 0</system-out></testcase></testsuite></testsuites>`
  );
}

const previousHash = 'a'.repeat(64);
const {
  version: versionName,
  android: { versionCode }
} = JSON.parse(readProjectFile('app.json')).expo;
const candidateBytes = 'checked Smoke candidate';
const candidateHash = createHash('sha256').update(candidateBytes).digest('hex');
function smokeCandidate() {
  const apk = path.join(temporaryDirectory('wz-candidate-'), 'fixture.apk');
  writeFileSync(apk, candidateBytes);
  return apk;
}
const firstInstall = 'firstInstallTime=2026-07-26 16:51:37\n';
const laterInstall = 'firstInstallTime=2026-08-20 12:00:00\n';

function smokeTransportFixture(
  fault: {
    before?: string | Error;
    after?: string | Error;
    installError?: unknown;
    crash?: boolean;
  } = {}
) {
  const marker = fault.crash ? 'wz-apk-sanity-first-launch-test' : 'smoke-controlled-launch';
  const events: string[] = [];
  const agentCalls: string[][] = [];
  let attempted = false;
  const options = {
    apkPath: 'candidate.apk',
    device: smokeAndroidDevice,
    marker,
    candidateSha256: candidateHash,
    inspectApk: () => ({
      package: 'com.wz.reader',
      versionCode,
      versionName,
      certificate: previousHash,
      apkSha256: candidateHash
    }),
    runAdbCommand: (args: string[]) => {
      events.push(`adb:${args.join(' ')}`);
      if (args.includes('sha256sum')) return candidateHash;
      if (args.includes('path') && args.includes('pm')) return 'package:/data/app/fixture/base.apk';
      if (args[2] === 'install') {
        attempted = true;
        if ('installError' in fault) throw fault.installError;
      }
      if (args.includes('dumpsys')) {
        const output = (attempted ? fault.after : fault.before) ?? firstInstall;
        if (output instanceof Error) throw output;
        const uid = /(?:appId|userId)=/.test(output) ? '' : 'appId=10123\n';
        return `${output}\n${uid}User 0: installed=true hidden=false\n`;
      }
      if (args.includes('date')) return '1784102400.000\n';
      if (args.includes('pidof')) return fault.crash ? '' : '4321';
      if (args.includes('logcat')) {
        const lines = [
          `07-15 16:00:00.000  2000  2000 I WZ_APK_SANITY: ${marker}`,
          '07-15 16:00:00.010  1000  1000 I ActivityManager: Start proc 4321:com.wz.reader/u0a123 for top-activity'
        ];
        if (fault.crash)
          lines.push(
            '07-15 16:00:00.020  4321  4321 E AndroidRuntime: FATAL EXCEPTION: main',
            '07-15 16:00:00.021  4321  4321 E AndroidRuntime: Process: com.wz.reader, PID: 4321'
          );
        return lines.join('\n');
      }
      return '';
    },
    runAgentDeviceCommand: (args: string[]) => {
      agentCalls.push(args);
      events.push(`agent:${args.join(' ')}`);
      return args[0] === 'appstate' ? JSON.stringify({ data: { package: 'com.wz.reader' } }) : '';
    },
    verifySessionLog: () => undefined
  };
  return { events, agentCalls, options };
}

function failedReplacement(fault: Parameters<typeof smokeTransportFixture>[0]) {
  const { options, events, agentCalls } = smokeTransportFixture(fault);
  const failure = thrownBy(() => runApkSanity(options));
  const reads = events.flatMap((event, i) => (event.includes('shell dumpsys package com.wz.reader') ? [i] : []));
  const install = 'adb:-s emulator-5554 install -r candidate.apk';
  expect(events.filter((event) => event.includes(' install '))).toEqual([install]);
  const installIndex = events.indexOf(install);
  expect(installIndex).toBeGreaterThanOrEqual(0);
  expect(reads).toHaveLength(3);
  expect(reads[0]).toBeLessThan(installIndex);
  expect(reads[1]).toBeLessThan(installIndex);
  expect(reads[2]).toBeGreaterThan(installIndex);
  if (!fault?.crash) {
    expect(agentCalls).toEqual([]);
    expect(events).not.toEqual(expect.arrayContaining([expect.stringMatching(/shell (?:date|log)\b|logcat\b/)]));
  }
  return { failure, events, installIndex, lastRead: reads[2] };
}

describe('LIVE-NAV-01 bottom tab hit areas', () => {
  const tabs = (height: number, left = 26, width = 257) =>
    ['feed', 'search', 'notifications', 'more'].map((name, index) => ({
      identifier: `main-tab-${name}`,
      rect: { x: left + width * index, width, height }
    }));

  it('uses 48 dp as a minimum at the effective density for every button', () => {
    const density = 'Physical density: 440\nOverride density: 420';
    const nodes = tabs(137);
    nodes[1].rect.height = 126;
    const result = checkTabBar(nodes, density);
    expect(result.minimum).toBe(126);
    expect(result.tabs.map((tab) => tab.height)).toEqual([137, 126, 137, 137]);
    nodes[1].rect.height = 125;
    expect(() => checkTabBar(nodes, density)).toThrow(/main-tab-search.*48 dp/);
    expect(() => checkTabBar(tabs(131), 'Physical density: 440')).toThrow(/132 px/);
  });

  it('assigns the 440 dpi narrow bar to four adjacent buttons', () => {
    const { tabs: buttons } = checkTabBar(tabs(143, 28, 206), 'Physical density: 440');
    expect(buttons.map(({ left, right }) => [left, right])).toEqual([
      [28, 234],
      [234, 440],
      [440, 646],
      [646, 852]
    ]);
  });

  it.each([-1, 1])('rejects a %i px offset between adjacent buttons even when tall enough', (offset) => {
    const nodes = tabs(143, 28, 206);
    nodes[2].rect.x += offset;
    expect(() => checkTabBar(nodes, 'Physical density: 440')).toThrow(/main-tab-search.*main-tab-notifications/);
  });
});

describe('Android release evidence guards', () => {
  it.each([{ versionCode: versionCode + 1 }, { versionCode: versionCode - 1 }, { versionName: '0.0.0' }])(
    'refuses a mismatched candidate before install %j',
    (wrong) => {
      const { options, events } = smokeTransportFixture();
      const inspectApk = () => ({ ...options.inspectApk(), ...wrong });
      expect(() => runApkSanity({ ...options, inspectApk })).toThrow(/版本/);
      expect(events.some((event) => event.includes(' install '))).toBe(false);
    }
  );

  it.each([
    ['upgrade on the checked serial only', candidateHash, previousHash, null],
    ['candidate changed after build', previousHash, previousHash, /验收前 APK 已变化/],
    ['pulled copy differs from device', candidateHash, candidateHash, /Installed APK changed during preflight/]
  ] as const)('checks each APK against its own digest for %s', async (_scenario, sha256, copyHash, failure) => {
    const fixture = smokeTransportFixture();
    const { id: checkedSerial } = fixture.options.device;
    const otherSerial = 'emulator-5552';
    const installed = new Map([
      [checkedSerial, previousHash],
      [otherSerial, previousHash]
    ]);
    const install = (serial: string) => {
      installed.set(serial, candidateHash);
      return 'Success';
    };
    const { device } = fixture.options;
    const apkPath = smokeCandidate();
    let pulled: string | undefined;
    const transport = {
      ...fixture.options,
      inspectApk: (file: string) => ({
        package: 'com.wz.reader',
        versionCode: file === pulled ? versionCode - 1 : versionCode,
        versionName: file === pulled ? 'older' : versionName,
        certificate: 'c'.repeat(64),
        apkSha256: file === pulled ? copyHash : artifacts.apkDigest(file)
      }),
      runAdbCommand: (args: string[]) => {
        const [, serial, command] = args;
        if (command === 'pull') {
          pulled = args.at(-1);
          writeFileSync(apkPath, 'another build');
        }
        if (command === 'install') {
          expect(artifacts.apkDigest(args.at(-1)!)).toBe(candidateHash);
          return install(serial);
        }
        if (args.includes('sha256sum')) return installed.get(serial) ?? '';
        if (args.includes('dumpsys')) return `appId=10123\n${firstInstall}User 0: installed=true hidden=false`;
        return fixture.options.runAdbCommand(args);
      },
      runAgentDeviceCommand: (args: string[]) => {
        // The CLI selects the first matching name among attached emulators.
        if (args[0] === 'install') return install(otherSerial);
        return fixture.options.runAgentDeviceCommand(args);
      }
    };
    const attempt = runSmokeChecks(
      { apkPath, selectedDevice: device.name, build: { sha256 }, replayDirectory: 'tests/device', historical: false },
      {
        session: (_options, run) => run(device),
        replay: async () => undefined,
        sanity: (options) => runApkSanity({ ...transport, ...options })
      }
    );
    if (failure) {
      await expect(attempt).rejects.toThrow(failure);
      expect([...installed.values()]).toEqual([previousHash, previousHash]);
      expect(fixture.agentCalls).toHaveLength(0);
      return;
    }
    await attempt;
    expect(installed.get(otherSerial)).toBe(previousHash);
    expect(installed.get(checkedSerial)).toBe(candidateHash);
    expect(fixture.agentCalls[0]).toContain('--serial');
    expect(fixture.agentCalls[0]).toContain(checkedSerial);
  });

  it('freezes before first launch when replacement changes UID while firstInstallTime stays equal', () => {
    const { failure } = failedReplacement({ after: `${firstInstall}appId=10124\nversionCode=42` });
    expect(String(failure)).toMatch(/UID/);
  });

  it('provides separate normal and logged-out Replay commands', () => {
    const packageJson = JSON.parse(readProjectFile('package.json'));
    expect(packageJson.scripts['test:device']).toBe('node scripts/run-device-replay.mjs');
    expect(packageJson.scripts['test:device:logged-out']).toBe('node scripts/run-logged-out-device-replay.mjs');
  });

  it('compares logged-out replay and protected device selectors against the resolved device', () => {
    const guest = { id: 'emulator-5556', name: 'WZ Logged Out API 35', platform: 'android', booted: true };
    const resolve = vi.fn(() => guest);
    expect(() => resolveLoggedOutDevice({}, resolve)).toThrow('必须设置 WZ_ANDROID_LOGGED_OUT_DEVICE');
    expect(resolve).not.toHaveBeenCalled();

    for (const env of [
      { WZ_ANDROID_LOGGED_OUT_DEVICE: guest.id, WZ_ANDROID_TEST_DEVICE: ' WZ_Logged_Out_API_35 ' },
      { WZ_ANDROID_LOGGED_OUT_DEVICE: guest.name, WZ_ANDROID_SMOKE_DEVICE: guest.id }
    ]) {
      expect(() => resolveLoggedOutDevice(env, resolve)).toThrow('必须与主测试/Smoke 设备不同');
    }

    expect(
      resolveLoggedOutDevice(
        { WZ_ANDROID_LOGGED_OUT_DEVICE: ` ${guest.id} `, WZ_ANDROID_TEST_DEVICE: 'WZ_Pixel_API_35' },
        resolve
      )
    ).toBe(guest);
    expect(resolve.mock.calls).toEqual([[guest.id], [guest.name], [guest.id]]);
    const unavailable = vi.fn(() => {
      throw new Error('无法唯一匹配 Android 设备');
    });
    expect(() => resolveLoggedOutDevice({ WZ_ANDROID_LOGGED_OUT_DEVICE: guest.name }, unavailable)).toThrow(
      '无法唯一匹配 Android 设备'
    );
  });

  it('requires the first agent-device version that supports Replay recording and reporters', () => {
    expect(MIN_AGENT_DEVICE_VERSION).toBe('0.19.0');
    expect(isVersionSupported('0.18.9')).toBe(false);
    expect(isVersionSupported('0.19.0-beta.1')).toBe(false);
    expect(isVersionSupported('0.19.0')).toBe(true);
    expect(isVersionSupported('0.20.0')).toBe(true);
  });

  it('requires one explicitly selected device', () => {
    expect(() => deviceSelectionArgs('')).toThrow('WZ_ANDROID_TEST_DEVICE');
    expect(deviceSelectionArgs('  WZ Pixel API 35  ')).toEqual(['--device', 'WZ Pixel API 35']);
  });

  it('captures CLI stdout and targets the requested serial for Android gesture commands and snapshots', async () => {
    const directory = temporaryDirectory('agent-device-command-');
    const originalPath = process.env.PATH;
    try {
      let cli = path.join(directory, 'agent-device');
      if (process.platform === 'win32') {
        const bin = path.join(directory, 'node_modules', 'agent-device', 'bin');
        mkdirSync(bin, { recursive: true });
        writeFileSync(path.join(directory, 'agent-device.ps1'), "throw 'Do not launch a PowerShell shim'");
        cli = path.join(bin, 'agent-device.mjs');
      }
      writeFileSync(
        cli,
        [
          '#!/usr/bin/env node',
          'const args = process.argv.slice(2);',
          'process.stderr.write("warning: backend probe timed out\\n");',
          'process.stdout.write(JSON.stringify(args[0] === "snapshot" ? { data: { nodes: args } } : args));'
        ].join('\n'),
        { mode: 0o755 }
      );
      process.env.PATH = [directory, path.dirname(process.execPath)].join(path.delimiter);
      const args = ['--device', 'WZ Pixel API 35', '带空格 " 引号'];
      expect(JSON.parse(runAgentDevice(args, { capture: true, echoCapture: false }))).toEqual(args);
      const serial = 'emulator-5560';
      await withAndroidGestures(
        serial,
        (gesture) => {
          const press = JSON.parse(gesture.run('press', 'id="feed-source-all"'));
          const session = press[press.indexOf('--session') + 1];
          expect(session).toMatch(/^wz-gesture-/);
          const target = ['--session', session, '--platform', 'android', '--serial', serial];
          expect(press).toEqual(['press', 'id="feed-source-all"', '--json', ...target]);
          expect(gesture.snapshot()).toEqual(['snapshot', '--json', ...target]);
        },
        { preflight: () => {}, env: { ...process.env, AGENT_DEVICE_SESSION: '' } }
      );
    } finally {
      process.env.PATH = originalPath;
    }
  });

  it('uses the persistent smoke APK by default and accepts an explicit local app-release.apk (RELEASE-01)', () => {
    const project = temporaryDirectory('wz-smoke-apk-');
    const smoke = path.join(project, 'dist/android/smoke/app-x86_64-smoke-dev.apk');
    const local = 'android/app/build/outputs/apk/release/app-release.apk';
    for (const file of [smoke, path.join(project, local)]) {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, 'fixture APK');
    }
    expect(resolveSmokeApkPath(local, project)).toBe(path.join(project, local));
    expect(resolveSmokeApkPath(undefined, project)).toBe(smoke);
  });

  it('runs startup and then exactly the selected directory on the same device', async () => {
    const selection = smokeSelection(['fixture.apk', '--replay-directory', 'tests/live', '--historical']);
    expect(selection.replayFiles.map((file) => path.basename(file))).toEqual(['feed-source-reorder.ad']);
    const calls: string[] = [];
    const device = { id: 'fixture', name: 'fixture' };
    const replay = vi.fn(async () => {
      calls.push('replay');
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      await runSmokeChecks(
        { ...selection, apkPath: smokeCandidate(), selectedDevice: device.name, build: { sha256: candidateHash } },
        {
          session: (_options, run) => run(device),
          sanity: ({ device: target }) => {
            expect(target).toBe(device);
            calls.push('startup');
          },
          replay
        }
      );
      expect(calls).toEqual(['startup', 'replay']);
      expect(replay).toHaveBeenCalledWith(
        expect.objectContaining({ device, historical: true, replayDirectory: path.join(rootDir, 'tests/live') })
      );
    } finally {
      log.mockRestore();
    }
  });

  const stoppedInventory = JSON.stringify({
    data: { devices: [{ ...smokeAndroidDevice, id: 'WZ_Pixel_API_35', booted: false }] }
  });
  function sessionFixture(options: {
    selectedDevice?: string;
    inventory?: string;
    boot?: string;
    readAvd?: () => string;
    closeError?: Error;
    businessError?: unknown;
  }) {
    const events: string[] = [];
    const action = vi.fn(() => {
      events.push('sanity');
      if ('businessError' in options) throw options.businessError;
    });
    const run = () =>
      withSmokeSession(
        {
          selectedDevice: options.selectedDevice ?? smokeAndroidDevice.name,
          runAdbCommand: (args: string[]) => {
            events.push(`adb:${args.join(' ')}`);
            return options.readAvd ? options.readAvd() : 'WZ_Pixel_API_35\nOK\n';
          },
          runAgentDeviceCommand: (args: string[]) => {
            events.push(args.join(' '));
            if (args[0] === 'devices') return options.inventory ?? smokeAndroidDevicesOutput;
            if (args[0] === 'close' && options.closeError) throw options.closeError;
            return options.boot ?? bootedAndroidDeviceOutput;
          }
        },
        action
      );
    return { run, action, events };
  }

  it('keeps boot and APK sanity on one session and releases it after failure', () => {
    const failure = new Error('sanity failed');
    const { events, run } = sessionFixture({ businessError: failure });
    expect(run).toThrow(failure);
    expect(events).toEqual([
      'devices --platform android --json',
      'boot --session wz-apk-sanity --platform android --device WZ Pixel API 35 --json',
      'sanity',
      'close --session wz-apk-sanity --platform android'
    ]);
  });

  it('rejects a name that matches multiple Android devices before starting Smoke', () => {
    const otherDevice = { ...smokeAndroidDevice, id: 'emulator-5556', name: 'WZ_Pixel_API_35' };
    const inventory = JSON.stringify({ data: { devices: [smokeAndroidDevice, otherDevice] } });
    const { run, action, events } = sessionFixture({ inventory });
    expect(run).toThrow(/BLOCKED_BY_ENV.*唯一/);
    expect(action).not.toHaveBeenCalled();
    expect(events).toEqual(['devices --platform android --json']);
  });

  it.each([
    ['booted', smokeAndroidDevicesOutput, 'emulator-5554', 'emulator-5556', /BLOCKED_BY_ENV.*序列/],
    ['stopped', stoppedInventory, 'WZ Pixel API 35', 'Other AVD', /BLOCKED_BY_ENV.*设备名/]
  ])('rejects a mismatched boot receipt for a uniquely matched %s device', (_, inventory, from, to, error) => {
    const { run, action } = sessionFixture({ inventory, boot: bootedAndroidDeviceOutput.replace(from, to) });
    expect(run).toThrow(error);
    expect(action).not.toHaveBeenCalled();
  });

  it('resolves a booted emulator serial to its AVD name before starting Smoke', () => {
    const { run, action, events } = sessionFixture({ selectedDevice: smokeAndroidDevice.id });
    run();
    expect(action).toHaveBeenCalledOnce();
    expect(events).toEqual([
      'adb:-s emulator-5554 emu avd name',
      'boot --session wz-apk-sanity --platform android --device WZ_Pixel_API_35 --json',
      'sanity',
      'close --session wz-apk-sanity --platform android'
    ]);
  });

  it('rejects a boot receipt for another serial before sanity and only closes its own session', () => {
    const boot = bootedAndroidDeviceOutput.replace('emulator-5554', 'emulator-5556');
    const { run, action, events } = sessionFixture({ selectedDevice: smokeAndroidDevice.id, boot });
    expect(run).toThrow(/BLOCKED_BY_ENV.*序列/);
    expect(action).not.toHaveBeenCalled();
    expect(events).toEqual([
      'adb:-s emulator-5554 emu avd name',
      'boot --session wz-apk-sanity --platform android --device WZ_Pixel_API_35 --json',
      'close --session wz-apk-sanity --platform android'
    ]);
  });

  it.each([undefined, null, false, 0, ''])('retains business %s when Smoke session cleanup fails', (business) => {
    const closeError = new Error('session close failed');
    const { run } = sessionFixture({ businessError: business, closeError });
    expectCauses(thrownBy(run), business, closeError);
  });

  it.each([undefined, null, false, 0, ''])('preserves business %s when Smoke session cleanup succeeds', (business) => {
    const { run, events } = sessionFixture({ businessError: business });
    expect(thrownBy(run)).toBe(business);
    expect(events.map((event) => event.split(' ')[0])).toEqual(['devices', 'boot', 'sanity', 'close']);
  });

  it.each([
    ['blank output', () => ' \n'],
    ['OK only', () => 'OK\n'],
    ['KO response', () => 'KO: raw-avd-payload\n'],
    [
      'ADB failure',
      () => {
        throw new Error('raw-adb-payload');
      }
    ]
  ])('refuses %s before booting an AVD session', (_, resolveAvdName) => {
    const { run, action, events } = sessionFixture({ selectedDevice: smokeAndroidDevice.id, readAvd: resolveAvdName });
    const failure = thrownBy(run);
    expect(String(failure)).toBe(
      'Error: BLOCKED_BY_ENV：无法将 Android emulator ID emulator-5554 解析为 AVD 名，未启动 Smoke。'
    );
    expect(String(failure)).not.toContain('raw-avd-payload');
    expect(String(failure)).not.toContain('raw-adb-payload');
    expect(events).toEqual(['adb:-s emulator-5554 emu avd name']);
    expect(action).not.toHaveBeenCalled();
  });

  it('opens the Android Smoke emulator in a visible window', () => {
    const { run, events } = sessionFixture({ inventory: stoppedInventory });
    run();
    expect(events).toContain('boot --session wz-apk-sanity --platform android --device WZ Pixel API 35 --json');
  });

  it('maps the configured AVD name to the booted device display name', () => {
    const devices = parseAgentDeviceList(JSON.stringify({ success: true, data: { devices: [smokeAndroidDevice] } }));
    expect(devices).toEqual([{ id: 'emulator-5554', name: 'WZ Pixel API 35', platform: 'android', booted: true }]);
    expect(deviceSelectionArgs(devices[0].name)).toEqual(['--device', 'WZ Pixel API 35']);
    expect(parseAndroidPackageInfo('versionCode=67 minSdk=24\nversionName=1.3.63\n')).toEqual({
      versionCode: 67,
      versionName: '1.3.63'
    });
    expect(() => parseAndroidPackageInfo('versionCode=67\nversionCode=68\nversionName=1.3.63\n')).toThrow(
      'versionCode'
    );
    expect(() => parseAndroidPackageInfo('versionCode=67\nversionName=1.3.63\nversionName=1.3.64\n')).toThrow(
      'versionName'
    );
    expect(parseBootedAndroidDevice(bootedAndroidDeviceOutput)).toMatchObject({
      id: 'emulator-5554',
      name: 'WZ Pixel API 35',
      platform: 'android',
      booted: true
    });
    expect(() => parseBootedAndroidDevice('{ malformed')).toThrow('未返回可信的 Android 设备身份');
    expect(matchingAndroidDevices(devices, 'WZ_Pixel_API_35')).toEqual(devices);
  });

  it('recovers only recording manifests owned by the current Replay session', () => {
    const sessionName = 'wz-replay-4321-search:test:suite:1-search:attempt-1';
    const manifest = JSON.stringify({
      version: 1,
      sessionName,
      recordingId: 'android-2321-1784023321348',
      deviceId: 'emulator-5554',
      startedAt: 1784023321348,
      showTouches: true,
      current: {
        remotePid: '2321',
        remotePath: '/sdcard/agent-device-recording-1784023321348.mp4',
        startedAt: 1784023321348
      },
      chunks: [{ index: 1, remotePath: '/sdcard/agent-device-recording-1784023321348.mp4' }]
    });

    expect(replayRecordingRecoverySession(manifest, 'emulator-5554', 'wz-replay-4321-search')).toBe(sessionName);
    expect(replayRecordingRecoverySession(manifest, 'emulator-5554', 'wz-replay-9999-search')).toBeUndefined();
    expect(replayRecordingRecoverySession(manifest, 'emulator-5556', 'wz-replay-4321-search')).toBeUndefined();
    expect(replayRecordingRecoverySession('{ malformed', 'emulator-5554', 'wz-replay-4321-search')).toBeUndefined();
  });

  it('treats active and atomic-temp recording manifests as occupied scratch', () => {
    expect(
      parseAndroidRecordingScratchPaths(
        [
          'agent-device-recording-1784023321348.mp4',
          'agent-device-recording-active.json',
          'agent-device-recording-active.json.tmp',
          'screenrecord-user.mp4',
          'agent-device-recording-not-a-timestamp.mp4'
        ].join('\n'),
        '/sdcard'
      )
    ).toEqual([
      '/sdcard/agent-device-recording-1784023321348.mp4',
      '/sdcard/agent-device-recording-active.json',
      '/sdcard/agent-device-recording-active.json.tmp'
    ]);
  });

  it('refuses a guest directory at Smoke selection before any installation', () => {
    expect(() => smokeSelection(['--replay-directory', 'tests/device-logged-out'])).toThrow(/未登录/);
  });

  it('freezes before first launch when replacement install changes firstInstallTime', () => {
    const { failure } = failedReplacement({ after: laterInstall });
    expect(String(failure)).toMatch(/BLOCKED_BY_ENV.*firstInstallTime/);
  });

  it('requires one non-empty firstInstallTime before replacement install', () => {
    for (const before of ['firstInstallTime=\n', firstInstall + laterInstall, new Error('raw-dumpsys-payload')]) {
      const { options, events } = smokeTransportFixture({ before });
      expect(() => runApkSanity(options)).toThrow(
        /^BLOCKED_BY_ENV：覆盖安装前无法读取 com\.wz\.reader 的 firstInstallTime，已停止设备变更。$/
      );
      expect(events.some((event) => event.includes(' install '))).toBe(false);
    }
  });

  it.each([
    ['missing', ''],
    ['duplicate', firstInstall + laterInstall],
    ['changed', laterInstall],
    ['unreadable', new Error('raw-dumpsys-payload')]
  ])('prioritizes %s firstInstallTime over replacement install failure', (_, postInstallOutput) => {
    const { failure } = failedReplacement({
      after: postInstallOutput,
      installError: new Error('replacement install failed')
    });
    expect(String(failure)).toMatch(/BLOCKED_BY_ENV.*firstInstallTime/);
    expect(String(failure)).not.toContain('replacement install failed');
    expect(String(failure)).not.toContain('raw-dumpsys-payload');
  });

  it.each([
    ['missing', 'raw-post-install-payload\n'],
    ['duplicate', firstInstall + firstInstall + 'raw-post-install-payload\n'],
    ['unreadable', new Error('raw-post-install-payload')]
  ])('freezes after a successful replacement install when post-install identity is %s', (_, output) => {
    const { failure } = failedReplacement({ after: output });
    expect(String(failure)).toBe(
      'Error: BLOCKED_BY_ENV：覆盖安装后无法读取 com.wz.reader 的 firstInstallTime，已停止设备变更。'
    );
    expect(String(failure)).not.toContain('raw-post-install-payload');
  });

  it('reports replacement install failure after unchanged firstInstallTime', () => {
    const { failure } = failedReplacement({
      after: firstInstall,
      installError: new Error('replacement install failed')
    });
    expect(String(failure)).toContain('BLOCKED_BY_ENV：覆盖安装失败');
    expect(String(failure)).toContain('replacement install failed');
  });

  it('captures the first post-install launch before it can fail', () => {
    const { failure, events, installIndex, lastRead } = failedReplacement({ crash: true });
    expect(failure).toBeInstanceOf(AggregateError);
    expect((failure as AggregateError).errors.some((error) => String(error).includes('Android 崩溃'))).toBe(true);
    const timestampIndex = events.findIndex((event) => event.includes('shell date +%s.%3N'));
    const markerIndex = events.findIndex((event) => event.includes('shell log -p i -t WZ_APK_SANITY'));
    const firstOpenIndex = events.findIndex((event) => event.startsWith('agent:open '));
    const appStateIndex = events.findIndex((event) => event.startsWith('agent:appstate '));
    const dumpIndex = events.findIndex((event) => event.includes('logcat -d -v threadtime -T 1784102400.000'));
    expect(lastRead).toBeLessThan(timestampIndex);
    expect(timestampIndex).toBeGreaterThan(installIndex);
    expect(markerIndex).toBeGreaterThan(timestampIndex);
    expect(firstOpenIndex).toBeGreaterThan(markerIndex);
    expect(events[firstOpenIndex]).toContain('--session wz-apk-sanity');
    expect(events[firstOpenIndex]).toContain('--serial emulator-5554');
    expect(events[appStateIndex]).toContain('--serial emulator-5554');
    expect(dumpIndex).toBeGreaterThan(firstOpenIndex);
  });

  it.each([undefined, null, false, 0, ''])(
    'blocks first launch after replacement install throws %s',
    (installError) => {
      const { failure } = failedReplacement({ installError });
      expect(failure).toBeInstanceOf(Error);
      if (failure instanceof Error) {
        expect(failure.message).toContain('BLOCKED_BY_ENV：覆盖安装失败');
        expect(failure.cause).toBe(installError);
      }
    }
  );

  for (const { name, allFail } of [
    { name: 'stops and verifies the log stream even when the terminal marker fails', allFail: false },
    { name: 'retains each terminal log cleanup failure while attempting every step', allFail: true }
  ]) {
    it(name, () => {
      const { options } = smokeTransportFixture();
      const markerError = new Error('end marker failed');
      const stopError = new Error('log stop failed');
      const verificationError = new Error('log read failed');
      const cleanup: string[] = [];
      const failure = thrownBy(() =>
        runApkSanity({
          ...options,
          runAgentDeviceCommand: (args: string[]) => {
            const output = options.runAgentDeviceCommand(args);
            if (args[0] === 'logs' && args[1] === 'mark' && args[2] === 'wz-apk-sanity-end') {
              cleanup.push('mark');
              throw markerError;
            }
            if (args[0] === 'logs' && args[1] === 'stop') {
              cleanup.push('stop');
              if (allFail) throw stopError;
            }
            return output;
          },
          verifySessionLog: () => {
            cleanup.push('verify');
            if (allFail) throw verificationError;
          }
        })
      );
      expect(cleanup).toEqual(['mark', 'stop', 'verify']);
      if (allFail) expectCauses(failure, markerError, stopError, verificationError);
      else expectCauses(failure, markerError);
    });
  }

  const defaultJourneys = [
    'feed-gesture-priority',
    'feed-source-controls',
    'library-return',
    'more-readonly',
    'notifications-readonly',
    'search-multi-source'
  ];
  const guestJourney = 'tests/device-logged-out/logged-out-readonly.ad';
  const deviceDir = path.join(rootDir, 'tests', 'device');
  const loggedOutDeviceDir = path.join(rootDir, 'tests', 'device-logged-out');
  const feedOutcomes = ['data', 'empty', 'partial', 'error', 'auth'].map(
    (value) => `feed-outcome-${value}-all-default`
  );
  const terminal = (site: string, label: string) => {
    const states = ['已登录', '本次核对失败，可重试'].map(
      (state) => `id="account-site-${site}" label="${label}，${state}，已选择"`
    );
    return 'wait ' + JSON.stringify(states.join(' || ')) + ' 60000';
  };
  const level = [
    'press id="account-site-linuxdo"',
    terminal('linuxdo', 'linux.do'),
    'wait "text=\\"linux.do 等级\\"" 10000'
  ].join('\n');
  const accountActions = ['核对当前账号', '核对账号', '核对退出结果', '重试读取', '去验证', '重新登录', '登录'];
  const loginChoice =
    'wait ' + JSON.stringify(accountActions.map((action) => `label="${action}"`).join(' || ')) + ' 10000';

  it('keeps normal and logged-out Replay journeys deterministic and isolated', () => {
    const expected = defaultJourneys.map((name) => name + '.ad');
    expect(
      readdirSync(deviceDir)
        .filter((file) => file.endsWith('.ad'))
        .sort()
    ).toEqual(expected);
    expect(listReplayFiles(deviceDir).map((file) => path.basename(file))).toEqual(expected);
    expect(readdirSync(loggedOutDeviceDir).sort()).toEqual(['logged-out-readonly.ad']);
    expect(listReplayFiles(loggedOutDeviceDir).map((file) => path.basename(file))).toEqual(['logged-out-readonly.ad']);

    const journeys = expected.map((file) => readProjectFile('tests/device', file));
    const loggedOutReplay = readProjectFile(guestJourney);
    const launch = 'open ${APP_ID} --relaunch';
    for (const replay of [...journeys, loggedOutReplay]) {
      expectIncludes(replay, 'context platform=android', 'context retries=0', launch);
      expect(replay).not.toMatch(/^close\s*$/m);
      expect(replay).not.toMatch(/@[a-z]\d+/i);
      expect(replay).not.toMatch(/\b(?:press|click|swipe|longpress)\s+\d+\s+\d+/);
      expect(replay).not.toMatch(/(?:清除登录|退出登录|清空历史|取消收藏|取消关注|删除回复|提交回复|保存 Key|签到)/);
      expect(replay).not.toMatch(/^\s*(?:uninstall|reinstall|settings reset|shutdown)\b/m);
    }
    for (const replay of journeys) expect(replay.split(launch)).toHaveLength(2);
    expect(loggedOutReplay.match(/open \$\{APP_ID\} --relaunch/g)).toHaveLength(2);
    expect(loggedOutReplay.match(/wait "text=\\"已登录 0\/3\\"/g)).toHaveLength(2);
    expect(loggedOutReplay).toContain('press label="刷新账号"');
    expect(loggedOutReplay).toContain('press "id=\\"main-tab-more\\" || label=\\"关闭\\""');
    expect(
      sensitiveReplayPlan(loggedOutReplay, 'com.wz.reader')
        .steps.filter(([command, selector]) => command === 'wait' && selector === loggedOutNodeSeekTerminal)
        .map(([, , timeout]) => timeout)
    ).toEqual(['240000', '60000']);
    expect(loggedOutReplay).toContain(
      'wait "id=\\"account-site-linuxdo\\" label=\\"linux.do，匿名可用，已选择\\" || id=\\"account-site-linuxdo\\" label=\\"linux.do，已验证，已选择\\" || id=\\"account-site-linuxdo\\" label=\\"linux.do，需要验证，已选择\\"" 60000'
    );
    expect(loggedOutReplay).toContain('wait "id=\\"account-site-yaohuo\\" label=\\"妖火，未登录，已选择\\"" 60000');
    expectIncludes(loggedOutReplay, 'press id="search-source-all"', 'fill id="search-query" codex');
    expect(loggedOutReplay.match(/press id="search-submit"/g)).toHaveLength(2);
    expect(loggedOutReplay).toContain('wait id="search-external-linuxdo" 10000');
    expect(loggedOutReplay).toContain('wait id="search-external-nodeseek" 10000');
    expect(loggedOutReplay).toContain('press id="search-source-yaohuo"\nwait label="关闭" 60000');
    expect(loggedOutReplay).toContain('press id="feed-source-yaohuo"');
    expect(loggedOutReplay.match(/press label="关闭"/g)).toHaveLength(3);
    expect(loggedOutReplay).not.toContain('back --system');
    expect(loggedOutReplay.match(/press id="main-tab-feed"/g)).toHaveLength(1);
    expectExcludes(loggedOutReplay, 'wait label="检测登录"', 'wait label="刷新页面"');

    const feedSourceReplay = readProjectFile('tests/device', 'feed-source-controls.ad').replace(/\r\n/g, '\n');
    const feedSelectors = feedOutcomes.map((id) => `id="${id}"`).join(' || ');
    expect(feedSourceReplay).toContain('wait ' + JSON.stringify(feedSelectors) + ' 60000');
    for (const source of ['all', 'v2ex', 'linuxdo', 'nodeseek', 'yaohuo']) {
      expect(feedSourceReplay).toContain(`feed-source-${source}`);
    }

    const multiSourceSearchReplay = readFileSync(path.join(deviceDir, 'search-multi-source.ad'), 'utf8');
    expect(multiSourceSearchReplay).not.toContain('search-page-loaded-');
    expectIncludes(multiSourceSearchReplay, 'press label="清空搜索关键词"', 'wait "label=\\"搜索最近记录 AI\\"" 10000');
    expect(multiSourceSearchReplay).not.toContain('press "label=\\"搜索最近记录 AI\\""');
    expect(multiSourceSearchReplay.match(/press id="search-submit"/g)).toHaveLength(1);

    const moreReplay = readFileSync(path.join(deviceDir, 'more-readonly.ad'), 'utf8').replace(/\r\n/g, '\n');
    const libraryReplay = readFileSync(path.join(deviceDir, 'library-return.ad'), 'utf8');
    expect(moreReplay.match(/back --system/g)).toHaveLength(1);
    const status = moreReplay.indexOf(terminal('nodeseek', 'NodeSeek'));
    expect(status).toBeGreaterThan(-1);
    expect(status).toBeLessThan(moreReplay.indexOf('press id="account-site-'));
    const settings = 'press label="站点设置"\nwait id="account-site-settings" 10000';
    expectIncludes(
      moreReplay,
      ['press id="account-site-nodeseek"', settings, 'wait text="登录信息" 10000', loginChoice].join('\n'),
      [level, settings].join('\n'),
      ['press id="account-site-yaohuo"', terminal('yaohuo', '妖火'), settings].join('\n')
    );
    expect(moreReplay.match(/press label="站点设置"/g)).toHaveLength(6);
    expect(moreReplay).toMatch(
      /内容源[\s\S]*content-source-drag-v2ex[\s\S]*网络设置[\s\S]*问题诊断[\s\S]*备份 \/ 恢复[\s\S]*外观/
    );
    expect(moreReplay).toContain('press "label=\\"展开内容源\\""');
    expect(moreReplay).toContain('wait id="more-diagnostics" 10000');
    expect(moreReplay).toContain('wait label="问题诊断" 10000');
    for (const title of ['备份 / 恢复', '外观']) {
      expect(moreReplay).toContain(`find "label=\\"展开${title}\\"" click`);
    }
    for (const label of ['V2EX', 'linux.do', 'NodeSeek', '妖火']) {
      expect(moreReplay).toContain(`wait "label=\\"${label} 内容源开关\\"" 10000`);
    }
    expect(moreReplay).toMatch(
      /scroll bottom\s+wait stable 500 10000\s+find "label=\\"展开外观\\"" click\s+wait label="收起外观" 10000\s+scroll down 0\.3\s+wait label="主题" 10000\s+wait id="appearance-interface-font-scale-slider" 10000\s+scroll down 0\.3\s+wait id="appearance-reading-font-scale-slider" 10000/
    );
    expect(libraryReplay).toContain('press "role=button label=\\"收藏\\""');
    expect(libraryReplay).toMatch(/library-favorites-ready[\s\S]*library-users-ready[\s\S]*library-history-ready/);
  });

  it('waits for the selected notification source to settle without marking messages read', () => {
    const { steps } = sensitiveReplayPlan(readProjectFile('tests/device/notifications-readonly.ad'), 'com.wz.reader');
    for (const source of ['all', 'nodeseek', 'linuxdo', 'yaohuo']) {
      const action = source === 'all' ? 'wait' : 'press';
      const target = `id="notification-source-${source}"`;
      const selected = steps.findIndex(([command, selector]) => command === action && selector === target);
      expect(selected, target).toBeGreaterThanOrEqual(0);
      const [command, selector] = steps[selected + 1] ?? [];
      expect(command, target).toBe('wait');
      const outcomes = ['data', 'empty', 'partial', 'error', 'auth'].map(
        (outcome) => `id="notification-outcome-${outcome}-${source}"`
      );
      expect(selector.split(' || ').sort()).toEqual(outcomes.sort());
    }
    for (const step of steps) expect(step.join(' ')).not.toMatch(/全部标记为已读|全部已读|Android 消息通知/);
  });

  it('waits for the catalog-complete aggregate search outcome', () => {
    const loggedOutReplay = readProjectFile(guestJourney);
    const multiSourceSearchReplay = readProjectFile('tests/device/search-multi-source.ad');

    for (const replay of [loggedOutReplay, multiSourceSearchReplay]) {
      const commands = replay
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith('#'));
      const select = 'press id="search-source-all"';
      const submit = 'press id="search-submit"';
      const settled = 'wait id="search-all-sources-settled" 60000';
      const selected = commands.indexOf(select);
      expect(selected).toBeGreaterThanOrEqual(0);
      const afterSelection = commands.slice(selected + 1);
      const nextSource = afterSelection.findIndex((line) => line.startsWith('press id="search-source-'));
      expect(nextSource).toBeGreaterThan(0);
      expect(afterSelection.slice(0, nextSource).filter((line) => line === submit || line === settled)).toEqual([
        submit,
        settled
      ]);
    }
  });

  it('keeps More read-only without requiring login or level refresh to succeed', () => {
    const { steps } = sensitiveReplayPlan(readProjectFile('tests/device/more-readonly.ad'), 'com.wz.reader');
    const actions = [...accountActions, '刷新账号', '刷新页面', '刷新等级'];
    for (const [command, selector, timeout] of steps) {
      if (command === 'press' || command === 'find') {
        for (const action of actions) expect(selector).not.toContain(`"${action}"`);
      }
      if (command === 'wait') {
        expect(timeout).toBeDefined();
        expect(selector).not.toContain('nodeseek-login-webview-settled');
      }
    }
  });

  it('keeps dynamic third-party success out of fixed Replay oracles', () => {
    const replayFiles = [...listReplayFiles(deviceDir), ...listReplayFiles(loggedOutDeviceDir)];
    const forbidden = /search-result-first|user-screen-loaded|role=\\"image\\" label=\\"logo\\"|label="新帖子"/;

    for (const replayFile of replayFiles) {
      const replay = readFileSync(replayFile, 'utf8');
      expect(replay).not.toMatch(forbidden);
      // Native scrolling/navigation needs loaded Feed/Topic content; outcome replays also accept errors/empty data.
      if (path.basename(replayFile) !== 'feed-gesture-priority.ad') {
        expect(replay).not.toMatch(/feed-topic-first|topic-detail-loaded/);
      }
    }

    for (const file of ['tests/device/feed-source-controls.ad', guestJourney])
      expectIncludes(readProjectFile(file), ...feedOutcomes);
  });

  it('binds the ongoing reading proof app before screenshots without restarting it', () => {
    const replay = readProjectFile('dev', 'review-remediation-proof', 'reading-order.ad');
    const commands = replay
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#') && !line.startsWith('context '));
    const opens = commands.filter((line) => line.startsWith('open '));
    expect(opens).toEqual(['open com.wz.reader']);
    const openIndex = commands.indexOf(opens[0]);
    const screenshots = commands.flatMap((line, index) => (line.startsWith('screenshot ') ? [index] : []));
    expect(screenshots).toHaveLength(2);
    expect(screenshots.every((index) => index > openIndex)).toBe(true);
    expect(commands.some((line) => line.startsWith('close'))).toBe(false);
    const selectIndex = commands.findIndex((line) => line.startsWith('press '));
    expect(commands.slice(selectIndex - 1, selectIndex + 1)).toEqual([
      'wait label="${TO}" 10000',
      'press label="${TO}"'
    ]);
    expect(commands.slice(selectIndex + 1)).toEqual(['wait label="#${FIRST_FLOOR}" 15000', 'screenshot "${AFTER}"']);
  });

  it('starts independent journeys from their own App tab', () => {
    const targets = {
      'library-return.ad': 'more',
      'more-readonly.ad': 'more',
      'notifications-readonly.ad': 'notifications',
      'search-multi-source.ad': 'search'
    } as const;

    for (const [file, tab] of Object.entries(targets)) {
      const { steps } = sensitiveReplayPlan(readProjectFile('tests', 'device', file), 'com.wz.reader');
      const target = `id="main-tab-${tab}"`;
      expect(steps.slice(1, 3)).toEqual([
        ['wait', target, '60000'],
        ['press', target]
      ]);
      for (const step of steps) expect(step.join(' ')).not.toContain('feed-outcome-');
    }
  });

  it('lets Replay resolve the isolated guest device once after checking the APK', async () => {
    const device = { ...smokeAndroidDevice, id: 'emulator-5556', name: 'Guest' };
    const resolve = vi.fn(() => device);
    const run = vi.fn().mockResolvedValue(undefined);
    const argv = process.argv;
    vi.resetModules();
    try {
      vi.stubEnv('WZ_ANDROID_LOGGED_OUT_DEVICE', device.name);
      vi.stubEnv('WZ_ANDROID_TEST_DEVICE', 'Main');
      vi.stubEnv('WZ_ANDROID_SMOKE_DEVICE', 'Smoke');
      vi.doMock('../../scripts/run-device-replay.mjs', async (importOriginal) => ({
        ...(await importOriginal<typeof import('../../scripts/run-device-replay.mjs')>()),
        resolveAndroidDevice: resolve,
        runDeviceReplay: run
      }));
      process.argv = [process.execPath, path.join(rootDir, 'scripts', 'run-logged-out-device-replay.mjs')];
      const { runLoggedOutDeviceReplay } = await import('../../scripts/run-logged-out-device-replay.mjs');
      await runLoggedOutDeviceReplay();
      expect(resolve).not.toHaveBeenCalled();
      expect(run).toHaveBeenCalledExactlyOnceWith({
        replayDirectory: path.join(rootDir, 'tests', 'device-logged-out')
      });
    } finally {
      process.argv = argv;
      vi.doUnmock('../../scripts/run-device-replay.mjs');
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  it('requires the selected file, current session and all authored steps in the ordinary CLI report', () => {
    const file = path.join(rootDir, 'tests/device/library-return.ad');
    const report = ordinaryReplayReport(file, 'current-run', 42);
    expect(() => assertCompleteDeviceReplay(report, file, 'current-run')).not.toThrow();
    for (const incomplete of [
      report.replace('replayed: 42', 'replayed: 0'),
      report.replace('skipped="0"', 'skipped="1"'),
      report.replace('<system-out>', '<skipped/><system-out>'),
      report.replace('current-run:test:', 'previous-run:test:'),
      report.replace(file, path.join(rootDir, 'tests/device/search-multi-source.ad')),
      report.replace('healed: 0', 'healed: 1'),
      '<testsuites/>'
    ]) {
      expect(() => assertCompleteDeviceReplay(incomplete, file, 'current-run')).toThrow(/Incomplete Replay/);
    }
  });

  it('continues independent Replay files and reports all failures together', async () => {
    const attempted: string[] = [];
    const failure = await rejectionOf(
      runReplayBatch(['first.ad', 'broken.ad', 'last.ad'], async (replayFile: string) => {
        attempted.push(replayFile);
        if (replayFile !== 'first.ad') {
          throw new Error(`${replayFile} failed`);
        }
      })
    );

    expect(attempted).toEqual(['first.ad', 'broken.ad', 'last.ad']);
    expect(failure).toBeInstanceOf(AggregateError);
    expect((failure as AggregateError).errors).toHaveLength(2);
    expect((failure as Error).message).toContain('broken.ad');
    expect((failure as Error).message).toContain('last.ad');
  });

  const ok = (data?: Record<string, unknown>) => JSON.stringify(data ? { success: true, data } : { success: true });
  const errOut = (code: string, message = 'err', details?: Record<string, unknown>) =>
    JSON.stringify({ success: false, error: details ? { code, message, details } : { code, message } });
  const failWith = (code: string, message = 'err', details?: Record<string, unknown>): never => {
    throw Object.assign(new Error(message), { stdout: errOut(code, message, details) });
  };

  const controlledDevice = { id: 'controlled-device', name: 'Controlled device', platform: 'android', booted: true };
  const replayTarget = { device: controlledDevice, selectedDevice: controlledDevice.name };
  const artifactsDir = path.join(rootDir, 'tmp', 'agent-device');
  type CommandOptions = { capture?: boolean; echoCapture?: boolean; env?: NodeJS.ProcessEnv; timeout?: number };

  async function replayFixture(
    apkPath: string,
    command: (args: string[], options?: CommandOptions) => string,
    recording?: () => string | undefined
  ) {
    const { version, android } = JSON.parse(readProjectFile('app.json')).expo;
    const adbCalls: string[][] = [];
    const files = new Map<string, string>();
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.resetModules();
    onTestFinished(() => {
      log.mockRestore();
      vi.unstubAllEnvs();
      vi.doUnmock('node:fs');
      vi.doUnmock('node:child_process');
      vi.doUnmock('../../scripts/agent-device-runtime.mjs');
      vi.doUnmock('../../scripts/android-artifact.mjs');
      vi.resetModules();
    });
    // Intercept only the default output directory. Atomic reservations still use the real temporary project.
    vi.doMock('node:fs', async (original) => {
      const actual = await original<typeof import('node:fs')>();
      return {
        ...actual,
        mkdirSync: (target: string, options?: Parameters<typeof mkdirSync>[1]) =>
          target.startsWith(artifactsDir) ? undefined : actual.mkdirSync(target, options),
        readFileSync: (target: string, encoding: BufferEncoding) =>
          files.get(target) ?? actual.readFileSync(target, encoding),
        writeFileSync: (target: string, data: string, options?: Parameters<typeof writeFileSync>[2]) => {
          if (target.startsWith(artifactsDir)) files.set(target, String(data));
          else actual.writeFileSync(target, data, options);
        }
      };
    });
    vi.doMock('node:child_process', () => ({
      spawnSync: (name: string, args: string[]) => {
        if (name === 'git') return { status: 0, stdout: args[0] === 'rev-parse' ? 'revision' : '' };
        if (name !== 'adb') throw new Error(`Unexpected command: ${name}`);
        adbCalls.push(args);
        if (args.includes('dumpsys'))
          return { status: 0, stdout: `versionCode=${android.versionCode}\nversionName=${version}\n` };
        if (args.includes('path')) return { status: 0, stdout: 'package:/data/app/controlled/base.apk\n' };
        if (args.includes('cat')) {
          const session = recording?.();
          if (!session || !args[args.length - 1].startsWith('/sdcard/')) return { status: 1, stdout: '' };
          const manifest = {
            version: 1,
            deviceId: controlledDevice.id,
            sessionName: `${session}:test:1`,
            recordingId: 'controlled-recording',
            current: { remotePath: '/sdcard/agent-device-recording-123.mp4' }
          };
          return { status: 0, stdout: JSON.stringify(manifest) };
        }
        if (args.includes('pull')) copyFileSync(apkPath, args[args.indexOf('pull') + 2]);
        else if (!args.includes('ps') && !args.includes('ls'))
          throw new Error(`Unexpected adb command: ${args.join(' ')}`);
        return { status: 0, stdout: '' };
      }
    }));
    vi.doMock('../../scripts/agent-device-runtime.mjs', async (original) => ({
      ...(await original<typeof import('../../scripts/agent-device-runtime.mjs')>()),
      assertAgentDeviceVersion: () => '0.20.6',
      runAgentDevice: command
    }));
    const { runDeviceReplay: replay, ReplayCleanupError: CleanupError } =
      await import('../../scripts/run-device-replay.mjs');
    return { replay, CleanupError, files, adbCalls, log };
  }

  it.each(
    (['default', 'logged-out'] as const).flatMap((suite) =>
      (['success', 'selector-failure', 'cleanup-failure'] as const).map((outcome) => ({ suite, outcome }))
    )
  )(
    'runs $suite Replay without sensitive captures, recording or raw backend errors on $outcome',
    async ({ suite, outcome }) => {
      const { apkPath } = prepareReplayApk('wz-sensitive-replay-');
      const canary = 'PRIVATE_PROXY_CANARY.invalid:38473';
      const sensitive = suite === 'logged-out' ? ['logged-out-readonly'] : defaultJourneys;
      const failureJourney = suite === 'logged-out' ? 'logged-out-readonly' : 'more-readonly';
      const testCalls: string[] = [];
      const atomicCalls: (Omit<CommandOptions, 'env'> & { args: string[]; inheritedTrace: boolean })[] = [];
      const { replay, files } = await replayFixture(apkPath, (args, options = {}) => {
        if (args[0] === 'devices') return ok({ devices: [controlledDevice] });
        if (args[0] === 'test') {
          testCalls.push(path.basename(args[1], '.ad'));
          return '';
        }
        const { capture, echoCapture, timeout, env } = options;
        atomicCalls.push({
          args: [...args],
          capture,
          echoCapture,
          timeout,
          inheritedTrace: Object.hasOwn(env ?? {}, 'AGENT_DEVICE_EXEC_TRACE')
        });
        if (args[0] === 'is' && args[1] === 'visible')
          failWith('COMMAND_FAILED', canary, { command: 'is', reason: 'selector_not_found' });
        if (args[0] === 'is') return ok({ predicate: args[1], pass: true, targetEvidence: canary });
        if (
          (outcome === 'selector-failure' &&
            args[0] === 'wait' &&
            args[1] === (suite === 'logged-out' ? '8000' : 'text="网络模式"')) ||
          (outcome === 'cleanup-failure' &&
            args[0] === 'close' &&
            args[args.indexOf('--session') + 1].endsWith(`-${failureJourney}`))
        )
          failWith('ELEMENT_NOT_FOUND', canary);
        return ok({ targetEvidence: canary });
      });
      vi.stubEnv('AGENT_DEVICE_EXEC_TRACE', 'PRIVATE_TRACE_CANARY');
      if (suite === 'logged-out') {
        vi.stubEnv('WZ_ANDROID_LOGGED_OUT_DEVICE', 'Controlled device');
        vi.stubEnv('WZ_ANDROID_TEST_DEVICE', 'WZ Pixel API 35');
        vi.stubEnv('WZ_ANDROID_SMOKE_DEVICE', 'WZ Pixel API 35');
      }
      const failure: unknown = await replay({
        apkPath,
        ...replayTarget,
        ...(suite === 'logged-out' ? { replayDirectory: path.join(rootDir, 'tests', 'device-logged-out') } : {})
      }).catch((error: unknown) => error);
      if (outcome === 'success') expect(failure).toBeUndefined();
      expect(testCalls).toEqual([]);
      const executedSensitive =
        outcome === 'cleanup-failure' ? sensitive.slice(0, sensitive.indexOf(failureJourney) + 1) : sensitive;
      for (const name of executedSensitive) {
        const calls = atomicCalls.filter(({ args }) => args[args.indexOf('--session') + 1]?.endsWith(`-${name}`));
        expect(calls.length).toBeGreaterThan(2);
        expect(calls.at(-1)?.args[0]).toBe('close');
        for (const { args, ...options } of calls) {
          expect(options).toMatchObject({ capture: true, echoCapture: false, inheritedTrace: false });
          expect(options.timeout).toBeGreaterThan(0);
          expect(options.timeout).toBeLessThanOrEqual(240000);
          expectIncludes(args, '--no-record', '--json', '--serial');
          expect(args[args.indexOf('--serial') + 1]).toBe('controlled-device');
          expect(files.get(args[args.indexOf('--config') + 1])).toBe('{}\n');
          expectExcludes(args, 'test', 'replay', 'snapshot', 'screenshot', 'record', '--out', '--record-video');
        }
        expect(files.has(path.join(artifactsDir, `${name}.junit.xml`))).toBe(true);
      }
      expect([...files.keys()].some((file) => /\.(?:png|mp4)$|overflow|divergence/.test(file))).toBe(false);
      expect([...files.values()].join('\n')).not.toContain(canary);
      expect(String(failure)).not.toContain(canary);
      expect(failure instanceof AggregateError).toBe(outcome === 'selector-failure');
      const summaries = [...files.entries()].filter(
        ([file]) => path.basename(file).startsWith('replay-') && file.endsWith('.json')
      );
      expect(summaries).toHaveLength(1);
      expect(JSON.parse(summaries[0][1])).toMatchObject({
        status: outcome === 'success' ? 'PASS' : 'FAIL',
        failed: outcome === 'success' ? [] : [failureJourney + '.ad'],
        skipped: sensitive.slice(executedSensitive.length).map((name) => name + '.ad')
      });
      if (outcome === 'cleanup-failure') expect((failure as Error).name).toBe('ReplayCleanupError');
      expect(files.get(path.join(artifactsDir, `${failureJourney}.junit.xml`))).toContain(
        `failures="${outcome === 'selector-failure' || outcome === 'cleanup-failure' ? 1 : 0}"`
      );
    }
  );

  const runSens = async (file: string, run: (a: string[], o?: { timeout?: number }) => string, extra?: string) => {
    const dir = temporaryDirectory('wz-sens-');
    const replayFile = extra === undefined ? path.join(rootDir, file) : path.join(dir, path.basename(file));
    if (extra !== undefined) writeFileSync(replayFile, `${readProjectFile(file)}${extra}\n`);
    const junitPath = path.join(dir, 'result.xml');
    const cfg = { replayFile, replaySession: 'c', deviceSerial: 'c', appPackage: 'com.wz.reader', artifactsDir: dir };
    const r = await runSensitiveReplay({ ...cfg, junitPath, runAgentDevice: run, cwd: rootDir });
    const code = (r.error as Error & { code?: string })?.code;
    const summary = JSON.parse(readFileSync(path.join(dir, 'result.json'), 'utf8'));
    const junit = readFileSync(junitPath, 'utf8');
    return { r, code, tuple: [code, r.panelState, r.verdict], junit, summary, files: readdirSync(dir) };
  };

  it('routes all 7 official sensitive replays and rejects non-allowlisted syntax', async () => {
    const stepsOf = (f: string) => sensitiveReplayPlan(readProjectFile(f), 'com.wz.reader').steps;
    for (const f of [...defaultJourneys.map((name) => `tests/device/${name}.ad`), guestJourney]) {
      expect(isSensitiveReplay(f)).toBe(true);
      const s = stepsOf(f);
      expect([s[0], s.length > 5]).toEqual([['open', 'com.wz.reader', '--relaunch'], true]);
    }
    expect(isSensitiveReplay('tests/live/feed-source-reorder.ad')).toBe(false);
    const stepSamples: [string, string[]][] = [
      ['feed-gesture-priority', ['gesture', 'pan', '850', '2000', '-650', '-1100', '250']],
      ['feed-gesture-priority', ['gesture', 'pan', '850', '1300', '-100', '0', '800']],
      ['feed-gesture-priority', ['back']],
      ['search-multi-source', ['fill', 'id="search-query"', 'AI']],
      ['search-multi-source', ['is', 'text', 'id="search-query"', 'AI']],
      ['search-multi-source', ['is', 'editable', 'id="search-filter-input-v2ex-author"']],
      ['search-multi-source', ['fill', 'id="search-filter-input-v2ex-author"', 'handfeel']],
      ['search-multi-source', ['is', 'text', 'id="search-filter-input-v2ex-author"', 'handfeel']],
      ['notifications-readonly', ['press', 'role=switch label="只看未读"']],
      ['library-return', ['press', 'role=button label="关注"']]
    ];
    for (const [n, step] of stepSamples) expect(stepsOf(`tests/device/${n}.ad`)).toContainEqual(step);
    const bads =
      'screenshot x.png|press label="${UNKNOWN}"|press label="${RIGHT_X}"|context recordVideo=true|env SECRET=p|env RIGHT_X=0|env RIGHT_X=abc|gesture pan 100 200 abc 0 250|gesture swipe left|is visible id="main-tab-feed"|fill label="账号" p|fill id="search-query" PRIVATE_CANARY|fill id="account-site-linuxdo" codex|fill text="search-query" codex|keyboard show|wait 9000';
    for (const bad of bads.split('|')) {
      const run = vi.fn();
      const res = await runSens('tests/device/more-readonly.ad', run, `\n${bad}`);
      expect([res.code, run.mock.calls.length, res.junit.includes('failures="1"')]).toEqual([
        'INVALID_SCRIPT',
        0,
        true
      ]);
    }
  });

  function panelTimers() {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
  }

  it.each([
    ['feed-source-controls', 5],
    ['feed-gesture-priority', 16],
    ['more-readonly', 5]
  ] as const)(
    'rechecks the covered assertion in %s at step %i after the panel closes itself',
    async (journey, step) => {
      panelTimers();
      const file = `tests/device/${journey}.ad`;
      const { steps } = sensitiveReplayPlan(readProjectFile(file), 'com.wz.reader');
      const target = steps[step - 1][1];
      let waits = 0;
      let visiblePolls = 0;
      const executedInputs: string[][] = [];
      const replay = runSens(file, (args) => {
        if (args[0] === 'is' && args[1] === 'visible') {
          return ok({ pass: args[2] === 'id="login-webview-content"' ? visiblePolls-- > 0 : true });
        }
        if (args[0] === 'wait' && args[1] === target && ++waits === 1) {
          visiblePolls = 2;
          return errOut('COMMAND_FAILED', 'covered', {
            reason: target === 'stable' ? 'wait_stable_timeout' : 'wait_deadline_exceeded'
          });
        }
        if (['press', 'gesture'].includes(args[0])) executedInputs.push(args.slice(0, args.indexOf('--session')));
        return ok({ pass: true });
      });
      await vi.runAllTimersAsync();
      const res = await replay;
      expect(res.tuple).toEqual([undefined, 'none', 'passed']);
      expect(res.summary.steps[step - 1].panelState).toBe('linuxdo-read-recovery-cleared');
      expect(res.junit).toContain('failures="0" skipped="0"');
      expect(waits).toBe(steps.filter(([command, selector]) => command === 'wait' && selector === target).length + 1);
      expect(executedInputs).toEqual(steps.filter(([command]) => ['press', 'gesture'].includes(command)));
    }
  );

  it('executes the original gesture once when a panel seen before dispatch closes itself', async () => {
    panelTimers();
    const file = 'tests/device/feed-gesture-priority.ad';
    const { steps } = sensitiveReplayPlan(readProjectFile(file), 'com.wz.reader');
    let panelReads = 0;
    let panelVisible = false;
    const gestures: string[][] = [];
    const replay = runSens(file, (args) => {
      if (args[0] === 'is' && args[1] === 'visible') {
        if (args[2] === 'id="login-webview-content"') panelVisible = panelReads-- > 0;
        return ok({ pass: panelVisible });
      }
      if (args[0] === 'wait' && args[1] === 'id="feed-outcome-data-v2ex-all"') panelReads = 1;
      if (args[0] === 'gesture') {
        expect(panelVisible).toBe(false);
        gestures.push(args.slice(0, args.indexOf('--session')));
      }
      return ok({ pass: true });
    });
    await vi.runAllTimersAsync();
    const res = await replay;
    expect(res.r.error).toBeUndefined();
    expect(gestures).toEqual(steps.filter(([command]) => command === 'gesture'));
  });

  it('fails the original assertion if it is still false after the panel closes', async () => {
    panelTimers();
    let checks = 0;
    let panelVisible = false;
    const replay = runSens('tests/device/search-multi-source.ad', ([command, predicate, selector]) => {
      if (command === 'is' && predicate === 'text') {
        panelVisible = ++checks === 1;
        return ok({ pass: false });
      }
      if (command === 'is' && predicate === 'visible') {
        if (selector === 'id="linuxdo-read-recovery-close"') {
          panelVisible = false;
          return ok({ pass: true });
        }
        return ok({ pass: panelVisible });
      }
      return ok();
    });
    await vi.runAllTimersAsync();
    const result = await replay;
    expect(checks).toBe(2);
    expect(result.tuple).toEqual(['COMMAND_FAILED', 'linuxdo-read-recovery-cleared', '步骤未验完']);
  });

  it.each([
    [0, 30_000],
    [239_500, 500]
  ])(
    'bounds panel waiting after %i ms of the journey and leaves the covered input untouched',
    async (elapsed, budget) => {
      panelTimers();
      const run = vi.fn(([command]: string[]) => {
        if (command === 'open') vi.advanceTimersByTime(elapsed);
        return ok({ pass: true });
      });
      const replay = runSens('tests/device/more-readonly.ad', run);
      await vi.runAllTimersAsync();
      const result = await replay;
      expect(performance.now()).toBe(elapsed + budget);
      expect(result.code).toBe('BLOCKED_BY_ENV');
      expect(run.mock.calls.some(([[command]]) => command === 'press')).toBe(false);
    }
  );

  it('classifies panel causality, tri-state probes, wait reasons, strict is checks and shared deadlineAt', async () => {
    const canaries = ['cf-chl-widget-CANARY', 'Verifying...', 'PRIVATE_WEBVIEW_CANARY'];
    const ct = canaries.join(' ');
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const errLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const [gest, more, search, ctrl] = [
      'feed-gesture-priority',
      'more-readonly',
      'search-multi-source',
      'feed-source-controls'
    ].map((n) => `tests/device/${n}.ad`);
    const lo = 'tests/device-logged-out/logged-out-readonly.ad';
    const cSel = 'id="login-webview-content"';
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    try {
      const panelRes = (kind: string, sel: string, hit: boolean) => {
        if (kind === 'inline' || (kind === 'after-in' && hit)) return ok({ pass: true, details: ct });
        if (kind === 'modal' || (kind === 'after-mod' && hit))
          return sel === cSel
            ? ok({ pass: true, details: ct })
            : failWith('COMMAND_FAILED', ct, { reason: 'selector_not_found' });
        if (kind === 'off') return failWith('DEVICE_NOT_FOUND', 'off');
        if (kind === 'half') return sel === cSel ? ok({ pass: true }) : failWith('SESSION_NOT_FOUND', 'lost');
        if (kind === 'empty') return ok({});
        if (kind === 'hidden') return failWith('COMMAND_FAILED', ct, { reason: 'selector_not_found' });
        return ok({ pass: false });
      };
      const stepRes = (kind: string, a: string[], s: { touched: boolean; hit: boolean }) => {
        if (a[0] === 'gesture') s.touched = true;
        if (kind === 'waitTo' && a[0] === 'wait' && s.touched) return ((s.hit = true), failWith('TIMEOUT', ct));
        if (kind === 'deadline' && a[0] === 'wait' && s.touched)
          return ((s.hit = true), failWith('COMMAND_FAILED', ct, { reason: 'wait_deadline_exceeded' }));
        if (kind === 'invalidWait' && a[0] === 'wait') return ((s.hit = true), failWith('INVALID_ARGS', 'bad'));
        if (kind === 'press' && a[0] === 'press' && a[1] === 'id="account-site-linuxdo"') {
          s.hit = true;
          return failWith('ELEMENT_NOT_FOUND', ct);
        }
        if (kind === 'isFail' && a[0] === 'is' && a[1] === 'text') {
          s.hit = true;
          return failWith('COMMAND_FAILED', ct, { reason: 'predicate_failed' });
        }
        if (kind === 'isEmpty' && a[0] === 'is' && a[1] === 'text') return ok({});
        return ok({ raw: ct });
      };
      const [inP, modP] = ['linuxdo-read-recovery', 'login-webview-modal'];
      const cases: [string, string | null, boolean, string, string, (string | undefined)[]][] = [
        [gest, 'gesture', true, 'hidden', 'waitTo', ['TIMEOUT', 'none', '手势未验完']],
        [gest, 'gesture', false, 'inline', 'waitTo', ['BLOCKED_BY_ENV', `${inP}-intercepting`, '手势未验完']],
        [gest, 'gesture', false, 'modal', 'waitTo', ['BLOCKED_BY_ENV', `${modP}-intercepting`, '手势未验完']],
        [gest, 'gesture', true, 'after-in', 'waitTo', ['TIMEOUT', `${inP}-after-timeout`, '手势未验完']],
        [gest, 'gesture', true, 'after-mod', 'waitTo', ['TIMEOUT', `${modP}-after-timeout`, '手势未验完']],
        [more, null, false, 'after-mod', 'press', ['ELEMENT_NOT_FOUND', `${modP}-after-failure`, '步骤未验完']],
        [search, null, false, 'after-in', 'isFail', ['COMMAND_FAILED', `${inP}-after-failure`, '步骤未验完']],
        [lo, null, false, 'none', 'ok', [undefined, 'none', 'passed']],
        [gest, 'gesture', true, 'after-in', 'deadline', ['COMMAND_FAILED', `${inP}-after-timeout`, '手势未验完']],
        [ctrl, null, false, 'after-in', 'invalidWait', ['INVALID_ARGS', `${inP}-after-failure`, '步骤未验完']],
        [gest, 'gesture', false, 'off', 'ok', ['DEVICE_NOT_FOUND', 'unknown', '手势未验完']],
        [gest, 'gesture', false, 'half', 'ok', ['SESSION_NOT_FOUND', 'unknown', '手势未验完']],
        [more, 'scroll', false, 'inline', 'ok', ['BLOCKED_BY_ENV', `${inP}-intercepting`, '步骤未验完']],
        [more, 'scroll', false, 'empty', 'ok', ['COMMAND_FAILED', 'unknown', '步骤未验完']],
        [search, null, false, 'none', 'isEmpty', ['COMMAND_FAILED', 'none', '步骤未验完']]
      ];
      for (const [file, touchCmd, expTouch, pKind, sKind, exp] of cases) {
        const s = { touched: false, hit: false };
        const probes: string[] = [];
        let sawTouch = false;
        let failedPresses = 0;
        const replay = runSens(file, (a) => {
          if (a[0] === 'is' && a[1] === 'visible') return (probes.push(a[2]), panelRes(pKind, a[2], s.hit));
          if (touchCmd && a[0] === touchCmd) sawTouch = true;
          if (sKind === 'press' && a[0] === 'press' && a[1] === 'id="account-site-linuxdo"') failedPresses++;
          return stepRes(sKind, a, s);
        });
        await vi.runAllTimersAsync();
        const res = await replay;
        if (sKind === 'press') expect(failedPresses).toBe(1);
        if (touchCmd) expect(sawTouch).toBe(expTouch);
        expect([probes.includes('id="linuxdo-read-recovery"'), ...res.tuple]).toEqual([false, ...exp]);
        if (exp[0]) expect(res.junit).toContain(`message="${exp[0]}" type="${exp[1]}">verdict=${exp[2]}`);
        const sum = [res.summary.status, res.summary.verdict, res.summary.panelState];
        expect(sum).toEqual([exp[0] ? 'failed' : 'passed', exp[2], exp[1]]);
        const leak = `${res.junit}\n${JSON.stringify(res.summary)}\n${res.r.error?.message}\n${log.mock.calls}\n${errLog.mock.calls}`;
        expect(canaries.some((c) => leak.includes(c))).toBe(false);
        expect(res.files.some((f) => /\.(?:png|mp4)$|overflow|divergence/.test(f))).toBe(false);
      }

      let now = 0;
      vi.spyOn(performance, 'now').mockImplementation(() => now);
      const opts = { cwd: rootDir, capture: true, echoCapture: false, env: {} };
      const probeAt = (run: (a: string[], o?: { timeout?: number }) => string) =>
        probeVerificationPanel({ flags: ['--json'], options: opts, deadlineAt: 1000, runAgentDevice: run });
      const [timeouts, calls] = [[] as number[], [] as string[]];
      const first = probeAt(
        (a, o) => (timeouts.push(o?.timeout ?? -1), a[2] === cSel && (now = 700), ok({ pass: true }))
      );
      expect([first, timeouts]).toEqual([{ kind: 'visible', panel: 'linuxdo-read-recovery' }, [1000, 300]]);
      now = 0;
      const second = probeAt((a) => (calls.push(a[2]), (now = 1000), ok({ pass: true })));
      expect([second, calls]).toEqual([{ kind: 'unknown', code: 'TIMEOUT' }, [cSel]]);
      const dlOut = errOut('COMMAND_FAILED', 'e', { reason: 'wait_deadline_exceeded' });
      for (const [expCode, openAt, waitOut, expCalls] of [
        ['TIMEOUT', 239990, errOut('TIMEOUT'), ['open', 'wait', 'close']],
        ['COMMAND_FAILED', 239990, dlOut, ['open', 'wait', 'close']],
        ['TIMEOUT', 240000, '', ['open', 'close']]
      ] as const) {
        now = 0;
        const run = vi.fn((a: string[]) =>
          a[0] === 'open' ? ((now = openAt), ok()) : a[0] === 'wait' && waitOut ? ((now = 240001), waitOut) : ok()
        );
        const res = await runSens(more, run);
        const seen = run.mock.calls.map(([a]) => a[0]);
        expect([res.code, res.r.panelState, res.summary.panelState, seen]).toEqual([
          expCode,
          'unknown',
          'unknown',
          expCalls
        ]);
        expect(res.junit).toContain('type="unknown"');
      }
    } finally {
      vi.useRealTimers();
      log.mockRestore();
      errLog.mockRestore();
    }
  });

  it('enforces ordinary fallback, ownership, logged-out isolation without bypass, and atomic output slots', async () => {
    const owned = [
      'tests/device/Feed-Gesture-Priority.ad',
      'tests/device/MORE-READONLY.AD',
      'tests/device-logged-out/Logged-Out-Readonly.AD'
    ];
    expect(owned.every(isSensitiveReplay)).toBe(true);
    const m = 'tests/device/more-readonly.ad';
    expect([
      parseDeviceReplayCliArgs(['a.apk', '--replay', m, '--artifacts-dir', '.codex-tmp/x']),
      parseDeviceReplayCliArgs(['--replay', m, '--artifacts-dir', 'tmp/agent-device/sub'])
    ]).toEqual([
      { apkPath: 'a.apk', replayFile: m, artifactsDir: '.codex-tmp/x' },
      { apkPath: undefined, replayFile: m, artifactsDir: 'tmp/agent-device/sub' }
    ]);

    const { directory: dir, apkPath } = prepareReplayApk('wz-ctrl-replay-');
    const [copiedDir, customDir, sharedDir] = ['copied', 'custom', 'shared-out'].map((n) => path.join(dir, n));
    for (const d of [copiedDir, customDir]) mkdirSync(d, { recursive: true });
    const copiedLo = path.join(copiedDir, 'LOGGED-OUT-READONLY.AD');
    writeFileSync(copiedLo, readProjectFile('tests/device-logged-out/logged-out-readonly.ad'));
    writeFileSync(
      path.join(customDir, 'custom-ordinary.ad'),
      'context platform=android\nopen com.wz.reader --relaunch\nwait 1000\n'
    );
    expect(isLoggedOutReplay(copiedLo)).toBe(true);

    const dev = (id: string, name: string) => ({ id, name, platform: 'android', booted: true });
    const [mainDev, guestDev, devB] = [
      dev('emulator-5554', 'WZ Pixel API 35'),
      dev('emulator-5556', 'WZ Logged Out API 35'),
      dev('emulator-5558', 'Device B')
    ];
    let nestedDup: Promise<void> | undefined;
    let nestedOther: Promise<void> | undefined;
    let replayRef: typeof import('../../scripts/run-device-replay.mjs').runDeviceReplay | undefined;
    let triggerConcurrent = false;

    const { replay, adbCalls, log, files } = await replayFixture(apkPath, (args) => {
      if (args[0] === 'devices') return ok({ devices: [mainDev, guestDev, devB] });
      if (args[0] === 'test') {
        expect(args[args.indexOf('--retries') + 1]).toBe('0');
        const rep = args.find((x) => x.startsWith('junit:'));
        if (rep) writeFileSync(rep.slice(6), ordinaryReplayReport(args[1], args[args.indexOf('--session') + 1], 1));
        return '';
      }
      if (
        triggerConcurrent &&
        args[0] === 'open' &&
        args[args.indexOf('--serial') + 1] === mainDev.id &&
        !nestedDup &&
        replayRef
      ) {
        const bBase = { apkPath, selectedDevice: devB.name, device: devB, artifactsDir: sharedDir };
        nestedDup = replayRef({ ...bBase, replayFile: 'tests/device/feed-gesture-priority.ad' });
        void nestedDup.catch(() => undefined);
        nestedOther = replayRef({ ...bBase, replayFile: 'tests/device/feed-source-controls.ad' });
      }
      return args[0] === 'is' && args[1] === 'visible' ? ok({ pass: false }) : ok();
    });
    replayRef = replay;
    const loDir = path.join(rootDir, 'tests', 'device-logged-out');
    const loFile = 'tests/device-logged-out/logged-out-readonly.ad';
    const asMain = { selectedDevice: mainDev.name, device: mainDev };
    vi.stubEnv('WZ_ANDROID_TEST_DEVICE', mainDev.name);
    vi.stubEnv('WZ_ANDROID_SMOKE_DEVICE', mainDev.name);
    const rejects: [string, Record<string, unknown>, string][] = [
      ['', { replayFile: loFile }, '必须设置 WZ_ANDROID_LOGGED_OUT_DEVICE'],
      ['', { ...asMain, replayDirectory: loDir }, '必须设置 WZ_ANDROID_LOGGED_OUT_DEVICE'],
      [mainDev.id, { replayFile: loFile }, '必须与主测试/Smoke 设备不同'],
      [guestDev.id, { ...asMain, replayDirectory: loDir }, 'WZ_ANDROID_LOGGED_OUT_DEVICE'],
      [guestDev.id, { ...asMain, replayDirectory: copiedDir }, 'WZ_ANDROID_LOGGED_OUT_DEVICE'],
      [guestDev.id, { selectedDevice: mainDev.name, replayDirectory: loDir }, 'WZ_ANDROID_LOGGED_OUT_DEVICE']
    ];
    for (const [idx, [guestEnv, opts, msg]] of rejects.entries()) {
      vi.stubEnv('WZ_ANDROID_LOGGED_OUT_DEVICE', guestEnv);
      await expect(replay({ apkPath, artifactsDir: path.join(dir, `lo-${idx}`), ...opts })).rejects.toThrow(msg);
    }
    expect(adbCalls).toEqual([]);

    const ordOpts = { apkPath, ...asMain, replayDirectory: customDir, artifactsDir: path.join(dir, 'ord') };
    const ordErr = await replay(ordOpts).catch((e) => e);
    expect(ordErr).toBeInstanceOf(AggregateError);
    expect((ordErr as AggregateError).errors[0].message).toMatch(/custom-ordinary\.ad.*1\/2/);
    expect(log).not.toHaveBeenCalledWith(expect.stringContaining('DEVICE_REPLAY_PASS'));

    const base = { apkPath, ...asMain, replayFile: 'tests/device/feed-gesture-priority.ad' };
    await expect(replay({ ...base, artifactsDir: 'tests/device' })).rejects.toThrow('Replay 产物目录必须位于被忽略的');
    await replay(base);
    expect(log).toHaveBeenCalledWith('DEVICE_REPLAY_PASS scope=single files=1');
    const paths = [...files.keys()];
    expect(paths.every((file) => file.startsWith(path.join(artifactsDir, 'single-runs')))).toBe(true);
    expect(paths.some((file) => file.endsWith('feed-gesture-priority.junit.xml'))).toBe(true);

    triggerConcurrent = true;
    await replay({ ...base, artifactsDir: sharedDir });
    await expect(nestedDup).rejects.toThrow('拒绝并发写入或覆盖');
    await expect(nestedOther).resolves.toBeUndefined();
    for (const f of ['feed-gesture-priority.junit.xml', 'feed-source-controls.junit.xml'])
      expect(readFileSync(path.join(sharedDir, f), 'utf8')).toContain('failures="0" skipped="0"');
    const resJson = JSON.parse(readFileSync(path.join(sharedDir, 'feed-gesture-priority', 'result.json'), 'utf8'));
    const gotMeta = [resJson.mode, resJson.status, resJson.verdict, resJson.panelState];
    expect(gotMeta).toEqual(['sensitive-atomic', 'passed', 'passed', 'none']);
    expect(readdirSync(sharedDir).some((n) => n.endsWith('.claim'))).toBe(false);
    await expect(replay({ ...base, artifactsDir: sharedDir })).rejects.toThrow('拒绝覆盖已有结果');
  });

  it('preserves the authored sensitive selectors, ordering and timeout without accepting arbitrary error codes', () => {
    const feed = sensitiveReplayPlan(readProjectFile('tests/device/feed-source-controls.ad'), 'com.wz.reader');
    expect(feed.timeout).toBe(240000);
    const more = sensitiveReplayPlan(readProjectFile('tests/device/more-readonly.ad'), 'com.wz.reader');
    expect(more.timeout).toBe(240000);
    expect(more.steps[0]).toEqual(['open', 'com.wz.reader', '--relaunch']);
    expect(more.steps[6]).toEqual([
      'wait',
      'id="account-site-nodeseek" label="NodeSeek，已登录，已选择" || id="account-site-nodeseek" label="NodeSeek，本次核对失败，可重试，已选择"',
      '60000'
    ]);
    expect(more.steps[7]).toEqual(['press', 'id="account-site-nodeseek"']);
    expect(more.steps).toContainEqual(['find', 'label="展开备份 / 恢复"', 'click']);
    expect(more.steps).toContainEqual(['wait', 'stable', '1500', '15000']);
    const loggedOut = sensitiveReplayPlan(
      readProjectFile('tests/device-logged-out/logged-out-readonly.ad'),
      'com.wz.reader'
    );
    expect(loggedOut.timeout).toBe(240000);
    expect(loggedOut.steps.filter(([command]) => command === 'open')).toHaveLength(2);
    expect(
      loggedOut.steps.filter((step, index) => {
        if (step[0] !== 'wait' || !step[1].startsWith('text="已登录 0/3"')) return false;
        expect(loggedOut.steps[index - 1]).toEqual(['wait', 'id="my-account"', '10000']);
        return true;
      })
    ).toHaveLength(2);
    expect(loggedOut.steps.filter(([command]) => command === 'fill')).toEqual([['fill', 'id="search-query"', 'codex']]);
    expect(loggedOut.steps.filter(([command]) => command === 'keyboard')).toEqual([
      ['keyboard', 'dismiss'],
      ['keyboard', 'dismiss']
    ]);
    expect(loggedOut.steps.filter(([command, value]) => command === 'wait' && value === '8000')).toHaveLength(3);
    expect(sensitiveReplayErrorCode({ stdout: JSON.stringify({ error: { code: 'PRIVATE_VALUE_CANARY' } }) })).toBe(
      'COMMAND_FAILED'
    );
  });

  function journeyClock() {
    const clock = { now: 0 };
    const spy = vi.spyOn(performance, 'now').mockImplementation(() => clock.now);
    onTestFinished(() => {
      spy.mockRestore();
    });
    return clock;
  }

  async function runDeadline(journey: string, command: (args: string[]) => string, contents?: string) {
    const artifactsDir = temporaryDirectory('wz-sensitive-deadline-');
    const replayFile =
      contents === undefined ? path.join(rootDir, journey) : path.join(artifactsDir, path.basename(journey));
    const junitPath = path.join(artifactsDir, 'result.xml');
    if (contents !== undefined) writeFileSync(replayFile, contents);
    const run = vi.fn(command);
    const result = await runSensitiveReplay({
      replayFile,
      replaySession: 'controlled',
      deviceSerial: 'controlled-device',
      appPackage: 'com.wz.reader',
      artifactsDir,
      junitPath,
      runAgentDevice: run,
      cwd: rootDir
    });
    return { result, xml: readFileSync(junitPath, 'utf8'), calls: run.mock.calls.map(([args]) => args) };
  }

  it('bounds atomic waits by the remaining journey deadline and closes once without retrying', async () => {
    const clock = journeyClock();
    const replay = 'tests/device/more-readonly.ad';
    const { result, calls, xml } = await runDeadline(
      replay,
      (args) => {
        if (args[0] === 'open') clock.now = 239990;
        if (args[0] === 'wait') {
          expect(args[2]).toBe('10');
          clock.now = 240001;
          return JSON.stringify({ success: false, error: { code: 'TIMEOUT' } });
        }
        return ok();
      },
      readProjectFile(replay)
    );
    expect(result.error?.message).toContain('TIMEOUT');
    expect(calls.map(([command]) => command)).toEqual(['open', 'wait', 'close']);
    expect(xml).toContain('unreached step 3');
  });

  it.each([
    { outcome: 'a confirmed account after 64 seconds', elapsed: 165_000, terminalAfter: 64_000, error: null },
    { outcome: 'a confirmed account after the deadline', elapsed: 181_000, terminalAfter: 64_000, error: 'TIMEOUT' },
    { outcome: 'an account that stays unknown', elapsed: 165_000, terminalAfter: Infinity, error: 'TIMEOUT' }
  ])('spends the remaining logged-out journey budget on $outcome', async ({ elapsed, terminalAfter, error }) => {
    const clock = journeyClock();
    let refreshing = false;
    const { result, calls, xml } = await runDeadline(guestJourney, (args) => {
      if (args[0] === 'is' && args[1] === 'visible') return ok({ pass: false });
      if (args[0] === 'press' && args[1] === 'label="刷新账号"') {
        clock.now = elapsed;
        refreshing = true;
      } else if (refreshing && args[0] === 'wait') {
        refreshing = false;
        const allowed = Number(args[2]);
        clock.now += Math.min(terminalAfter, allowed);
        if (args[1] !== loggedOutNodeSeekTerminal || terminalAfter > allowed)
          return JSON.stringify({ success: false, error: { code: 'TIMEOUT' } });
      }
      return JSON.stringify({ success: true });
    });
    const commands = calls.filter(([command]) => command !== 'is');
    const refresh = commands.findIndex(([command, selector]) => command === 'press' && selector === 'label="刷新账号"');
    expect(refresh).toBeGreaterThanOrEqual(0);
    expect(commands[refresh + 1].slice(0, 3)).toEqual(['wait', loggedOutNodeSeekTerminal, String(240_000 - elapsed)]);
    expect(clock.now).toBe(error ? 240_000 : elapsed + terminalAfter);
    if (error) {
      expect(result.error?.message).toContain(error);
      expect(commands.slice(refresh + 2).map(([command]) => command)).toEqual(['close']);
      expect(xml).toContain('<testcase name="unreached step 11"><skipped/></testcase>');
    } else {
      expect(result.error).toBeUndefined();
      expect(commands[refresh + 2].slice(0, 2)).toEqual(['press', 'id="account-site-linuxdo"']);
      expect(xml).toContain('failures="0" skipped="0"');
    }
  });

  it('bounds the fixed logged-out delay by the remaining deadline without changing its command shape', async () => {
    const clock = journeyClock();
    const delay =
      'context platform=android\ncontext timeout=240000\ncontext retries=0\nenv APP_ID=com.wz.reader\n' +
      'open ${APP_ID} --relaunch\nwait 8000\nkeyboard dismiss\n';
    const { result, calls } = await runDeadline(
      guestJourney,
      (args) => {
        if (args[0] === 'open') clock.now = 239990;
        if (args[0] === 'wait') {
          expect(args.slice(0, 2)).toEqual(['wait', '10']);
          clock.now = 240001;
        }
        return ok();
      },
      delay
    );
    expect(result.error?.message).toContain('TIMEOUT');
    expect(calls.map(([command]) => command)).toEqual(['open', 'wait', 'close']);
  });

  it('stops before the next Replay when cleanup cannot restore isolation', async () => {
    const attempted: string[] = [];
    const failure = await rejectionOf(
      runReplayBatch(['first.ad', 'cleanup-broken.ad', 'must-not-run.ad'], async (replayFile: string) => {
        attempted.push(replayFile);
        if (replayFile === 'cleanup-broken.ad') {
          throw new ReplayCleanupError(replayFile, new Error('recorder still running'));
        }
      })
    );

    expect(attempted).toEqual(['first.ad', 'cleanup-broken.ad']);
    expect(failure).toBeInstanceOf(ReplayCleanupError);
    expect((failure as Error).message).toContain('cleanup-broken.ad');
  });

  it.each([undefined, null, false, 0, '', new Error('controlled Replay failure')])(
    'retains Replay failure %s and stops on every recording cleanup failure',
    async (thrown) => {
      const { directory, apkPath } = prepareReplayApk('wz-replay-outcome-');
      const replayDirectory = path.join(directory, 'replays');
      const prefix = path.basename(directory);
      const names = [`${prefix}-first`, `${prefix}-last`];
      mkdirSync(replayDirectory);
      for (const name of names)
        writeFileSync(path.join(replayDirectory, `${name}.ad`), 'context timeout=1000\nwait 1\n');
      let activeSession: string | undefined;
      const attempted: string[] = [];
      const stops: string[] = [];
      let scenario: 'body' | 'cleanup' | 'both' | 'success' = 'success';
      const cleanupError = new Error('controlled recording stop failure');
      const { replay, CleanupError } = await replayFixture(
        apkPath,
        (args) => {
          if (args[0] === 'devices') return ok({ devices: [controlledDevice] });
          if (args[0] === 'test') {
            attempted.push(path.basename(args[1], '.ad'));
            activeSession = args[args.indexOf('--session') + 1];
            if (scenario === 'body' || scenario === 'both') throw thrown;
            const reporter = args.find((arg) => arg.startsWith('junit:'));
            if (!reporter) throw new Error('Missing Replay reporter');
            writeFileSync(reporter.slice(6), ordinaryReplayReport(args[1], activeSession, 1));
            return '';
          }
          if (args[0] === 'record' && args[1] === 'stop') {
            expect(args.slice(-2)).toEqual(['--serial', 'controlled-device']);
            stops.push(args[args.indexOf('--session') + 1]);
            if (scenario === 'cleanup') throw thrown;
            if (scenario === 'both') throw cleanupError;
            activeSession = undefined;
            return '';
          }
          throw new Error(`Unexpected agent-device command: ${args.join(' ')}`);
        },
        () => activeSession
      );
      for (const current of ['body', 'cleanup', 'both', 'success'] as const) {
        scenario = current;
        activeSession = undefined;
        attempted.length = 0;
        stops.length = 0;
        const result = await replay({
          apkPath,
          ...replayTarget,
          replayDirectory,
          artifactsDir: path.join(directory, current)
        }).then(
          () => ({ kind: 'passed' as const }),
          (error: unknown) => ({ kind: 'failed' as const, error })
        );
        expect(attempted, current).toEqual(current === 'cleanup' || current === 'both' ? [names[0]] : names);
        expect(stops, current).toHaveLength(attempted.length);
        if (current === 'success') {
          expect(result).toEqual({ kind: 'passed' });
        } else {
          expect(result.kind, current).toBe('failed');
          if (result.kind !== 'failed') throw new Error(`${current} incorrectly passed`);
          if (current === 'body') {
            if (!(result.error instanceof AggregateError)) throw new Error('Missing Replay failures');
            expect(result.error.errors.map((error: Error) => error.message)).toEqual([
              thrown instanceof Error ? thrown.message : String(thrown),
              thrown instanceof Error ? thrown.message : String(thrown)
            ]);
            if (thrown instanceof Error) {
              expect(result.error.errors[0]).toBe(thrown);
              expect(result.error.errors[1]).toBe(thrown);
            }
          } else {
            if (!(result.error instanceof CleanupError)) throw new Error('Missing cleanup failure');
            if (current === 'cleanup') expect(result.error.cause).toBe(thrown);
            else {
              if (!(result.error.cause instanceof AggregateError)) throw new Error('Missing combined causes');
              expect(result.error.cause.errors).toHaveLength(2);
              expect(result.error.cause.errors[0]).toBe(thrown);
              expect(result.error.cause.errors[1]).toBe(cleanupError);
            }
          }
        }
      }
    }
  );

  it('stops before Replay when the installed APK has the right version but different contents', async () => {
    const { apkPath } = prepareReplayApk('wz-replay-mismatch-');
    const command = vi.fn(() => '');
    const { replay } = await replayFixture(smokeCandidate(), command);
    await expect(replay({ apkPath, ...replayTarget })).rejects.toThrow(/SHA-256/);
    expect(command).not.toHaveBeenCalled();
  });

  it('leaves another session’s active recording untouched and does not start Replay', async () => {
    const { apkPath } = prepareReplayApk('wz-replay-occupied-');
    const command = vi.fn(() => '');
    const { replay } = await replayFixture(apkPath, command, () => 'other');
    await expect(replay({ apkPath, ...replayTarget })).rejects.toThrow(/BLOCKED_BY_ENV/);
    expect(command).not.toHaveBeenCalled();
  });
});
