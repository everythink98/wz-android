import * as artifacts from '../../scripts/android-artifact.mjs';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { parseAndroidPackageInfo } from '../../scripts/adb-runtime.mjs';
import { checkTabBar } from '../../scripts/check-tab-bar.mjs';

import {
  withAndroidGestures,
  assertCompleteDeviceReplay,
  replayStepCount,
  selectedDeviceName,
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
  replayRecordingRecoverySession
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
import { writeAndroidStartupFixture } from './androidStartupFixture.mjs';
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
  writeAndroidStartupFixture(directory);
  writeFileSync(path.join(directory, 'index.ts'), 'export {};');
  writeFileSync(apkPath, 'controlled APK');
  const inputs = artifacts.androidInputs(directory, 'index.ts', 'local');
  artifacts.finishAndroidBuild(directory, apkPath, inputs, 'fixture', 'local', {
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
    smokeSession: 'wz-apk-sanity-controlled',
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
  expect(reads).toHaveLength(3);
  expect(reads[0]).toBeLessThan(installIndex);
  expect(reads[1]).toBeLessThan(installIndex);
  expect(reads[2]).toBeGreaterThan(installIndex);
  if (!fault?.crash) {
    expect(agentCalls).toEqual([]);
    expect(events).not.toEqual(expect.arrayContaining([expect.stringMatching(/shell (?:date|log)\b|logcat\b/)]));
  }
  return { failure, events, lastRead: reads[2] };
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
        session: (_options, run) => run(device, 'wz-apk-sanity-test'),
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
    expect(() => selectedDeviceName('')).toThrow('WZ_ANDROID_TEST_DEVICE');
    expect(selectedDeviceName('  WZ Pixel API 35  ')).toBe('WZ Pixel API 35');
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
          session: (_options, run) => run(device, 'wz-apk-sanity-test'),
          sanity: ({ device: target, smokeSession }) => {
            expect(smokeSession).toBe('wz-apk-sanity-test');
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
  function bootSession(events: string[]) {
    const name = events.find((event) => event.startsWith('boot '))?.split(' ')[2];
    expect(name).toMatch(/^wz-apk-sanity-.+/);
    return name;
  }

  it('isolates overlapping Smoke sessions from boot through log collection and close', () => {
    const sessions: string[] = [];
    function runSanity(nested?: () => void) {
      const { options } = smokeTransportFixture();
      const logPath = path.join(temporaryDirectory('wz-smoke-logs-'), 'app.log');
      writeFileSync(logPath, 'ok');
      const calls: string[][] = [];
      const index = sessions.length;
      const runAgentDeviceCommand = (args: string[]) => {
        if (args[0] === 'devices') return smokeAndroidDevicesOutput;
        calls.push(args);
        if (args[0] === 'boot') return bootedAndroidDeviceOutput;
        if (args[0] === 'logs' && args[1] === 'path') return logPath;
        return options.runAgentDeviceCommand(args);
      };
      withSmokeSession(
        { selectedDevice: smokeAndroidDevice.name, runAgentDeviceCommand },
        (device: typeof smokeAndroidDevice, smokeSession: string) => {
          sessions.push(smokeSession);
          nested?.();
          runApkSanity({ ...options, device, smokeSession, runAgentDeviceCommand, verifySessionLog: undefined });
        }
      );
      expect(calls.map(([action, arg]) => (action === 'logs' ? arg : action))).toEqual([
        'boot',
        'open',
        'clear',
        'mark',
        'open',
        'wait',
        'appstate',
        'mark',
        'stop',
        'path',
        'close'
      ]);
      expect(new Set(calls.map((args) => args[args.indexOf('--session') + 1]))).toEqual(new Set([sessions[index]]));
    }
    runSanity(() => runSanity());
    expect(new Set(sessions).size).toBe(2);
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
      `boot --session ${bootSession(events)} --platform android --device WZ Pixel API 35 --json`,
      'sanity',
      `close --session ${bootSession(events)} --platform android`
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
      `boot --session ${bootSession(events)} --platform android --device WZ_Pixel_API_35 --json`,
      'sanity',
      `close --session ${bootSession(events)} --platform android`
    ]);
  });

  it('rejects a boot receipt for another serial before sanity and only closes its own session', () => {
    const boot = bootedAndroidDeviceOutput.replace('emulator-5554', 'emulator-5556');
    const { run, action, events } = sessionFixture({ selectedDevice: smokeAndroidDevice.id, boot });
    expect(run).toThrow(/BLOCKED_BY_ENV.*序列/);
    expect(action).not.toHaveBeenCalled();
    expect(events).toEqual([
      'adb:-s emulator-5554 emu avd name',
      `boot --session ${bootSession(events)} --platform android --device WZ_Pixel_API_35 --json`,
      `close --session ${bootSession(events)} --platform android`
    ]);
  });

  it('always closes a failed Smoke session and preserves both failures', () => {
    const closeError = new Error('session close failed');
    const { run } = sessionFixture({ businessError: undefined, closeError });
    expectCauses(thrownBy(run), undefined, closeError);
    expect(thrownBy(sessionFixture({ businessError: false }).run)).toBe(false);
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
    expect(events).toEqual(['adb:-s emulator-5554 emu avd name']);
    expect(action).not.toHaveBeenCalled();
  });

  it('opens the Android Smoke emulator in a visible window', () => {
    const { run, events } = sessionFixture({ inventory: stoppedInventory });
    run();
    expect(events).toContain(
      `boot --session ${bootSession(events)} --platform android --device WZ Pixel API 35 --json`
    );
  });

  it('maps the configured AVD name to the booted device display name', () => {
    const devices = parseAgentDeviceList(JSON.stringify({ success: true, data: { devices: [smokeAndroidDevice] } }));
    expect(devices).toEqual([{ id: 'emulator-5554', name: 'WZ Pixel API 35', platform: 'android', booted: true }]);
    expect(selectedDeviceName(devices[0].name)).toBe('WZ Pixel API 35');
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
    const { failure, events, lastRead } = failedReplacement({ crash: true });
    expect(failure).toBeInstanceOf(AggregateError);
    expect((failure as AggregateError).errors.some((error) => String(error).includes('Android 崩溃'))).toBe(true);
    const timestampIndex = events.findIndex((event) => event.includes('shell date +%s.%3N'));
    const markerIndex = events.findIndex((event) => event.includes('shell log -p i -t WZ_APK_SANITY'));
    const firstOpenIndex = events.findIndex((event) => event.startsWith('agent:open '));
    const appStateIndex = events.findIndex((event) => event.startsWith('agent:appstate '));
    const dumpIndex = events.findIndex((event) => event.includes('logcat -d -v threadtime -T 1784102400.000'));
    expect(lastRead).toBeLessThan(timestampIndex);
    expect(markerIndex).toBeGreaterThan(timestampIndex);
    expect(firstOpenIndex).toBeGreaterThan(markerIndex);
    expect(events[firstOpenIndex]).toContain('--session wz-apk-sanity');
    expect(events[firstOpenIndex]).toContain('--serial emulator-5554');
    expect(events[appStateIndex]).toContain('--serial emulator-5554');
    expect(dumpIndex).toBeGreaterThan(firstOpenIndex);
  });

  it('blocks first launch even if replacement install throws undefined', () => {
    const { failure } = failedReplacement({ installError: undefined });
    expect(failure).toMatchObject({
      message: expect.stringContaining('BLOCKED_BY_ENV：覆盖安装失败'),
      cause: undefined
    });
  });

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

  const deviceDir = path.join(rootDir, 'tests', 'device');
  const loggedOutDeviceDir = path.join(rootDir, 'tests', 'device-logged-out');
  const defaultJourneys = readdirSync(deviceDir)
    .filter((file) => path.extname(file).toLowerCase() === '.ad')
    .map((file) => path.parse(file).name)
    .sort((a, b) => a.localeCompare(b));
  const guestJourney = 'tests/device-logged-out/logged-out-readonly.ad';
  const stepsOf = (file: string): string[][] => sensitiveReplayPlan(readProjectFile(file), 'com.wz.reader').steps;

  it('keeps every main and guest journey read-only and sensitive even when copied out of its directory', () => {
    expect(listReplayFiles(loggedOutDeviceDir)).toEqual([path.join(rootDir, guestJourney)]);
    for (const file of [...defaultJourneys.map((name) => 'tests/device/' + name + '.ad'), guestJourney]) {
      expect(isSensitiveReplay(path.basename(file)), file).toBe(true);
      expect(isLoggedOutReplay(file), file).toBe(file === guestJourney);
      const steps = stepsOf(file);
      expect(steps[0], file).toEqual(['open', 'com.wz.reader', '--relaunch']);
      expect(steps, file).toHaveLength(replayStepCount(path.join(rootDir, file)));
      if (file !== guestJourney) expect(steps.filter(([action]) => action === 'open')).toHaveLength(1);
      for (const [action, target = ''] of steps) {
        expect(target, file).not.toMatch(/@[a-z]\d+/i);
        if (action === 'press' || action === 'find') {
          expect(target, file).not.toMatch(
            /清除登录|退出登录|清空历史|取消收藏|取消关注|删除回复|提交回复|保存 Key|签到|全部标记为已读|全部已读|Android 消息通知|"(?:重新)?登录"/
          );
          if (file !== guestJourney)
            expect(target, file).not.toMatch(
              /核对当前账号|核对账号|核对退出结果|重试读取|去验证|刷新账号|刷新页面|刷新等级/
            );
        }
        if (action === 'wait') {
          expect(target, file).not.toMatch(
            /search-result-first|search-page-loaded-|user-screen-loaded|role=(?:"image"|image) label="logo"|label="新帖子"|nodeseek-login-webview-settled/
          );
          if (file !== guestJourney && !file.startsWith('tests/device/feed-'))
            expect(target, file).not.toMatch(/feed-outcome-/);
          // Only this gesture journey needs a loaded topic to test navigation back to the list.
          if (!file.endsWith('feed-gesture-priority.ad'))
            expect(target, file).not.toMatch(/feed-topic-first|topic-detail-loaded/);
        }
      }
    }
  });

  const waitChoices = (steps: string[][]) =>
    steps.filter(([command]) => command === 'wait').map(([, target]) => target.split(' || ').sort());

  it('confirms a logged-out account before and after relaunch without going back through login', () => {
    const guest = stepsOf(guestJourney);
    expect(guest).not.toContainEqual(['back', '--system']);
    const states = waitChoices(guest);
    expect(states).toContainEqual(
      ['匿名可用', '已验证', '需要验证']
        .map((state) => `id="account-site-linuxdo" label="linux.do，${state}，已选择"`)
        .sort()
    );
    expect(states).toContainEqual(['id="account-site-yaohuo" label="妖火，未登录，已选择"']);
    const launches = guest.flatMap(([command], i) => (command === 'open' ? [i] : []));
    expect(launches).toHaveLength(2);
    const summaries = ['', '待处理 1 · ', '待处理 2 · ', '待处理 3 · ']
      .map((prefix) => `text="${prefix}已登录 0/3"`)
      .sort();
    for (const [i, start] of launches.entries()) {
      const choices = waitChoices(guest.slice(start, launches[i + 1]));
      expect(choices).toContainEqual(summaries);
      expect(choices).toContainEqual(loggedOutNodeSeekTerminal.split(' || ').sort());
      expectExcludes(choices.flat(), 'label="检测登录"', 'label="刷新页面"');
    }
  });

  it('accepts terminal results for the selected source before leaving it, including empty and failed reads', () => {
    const outcomes = ['data', 'empty', 'partial', 'error', 'auth'];
    const steps = stepsOf('tests/device/notifications-readonly.ad');
    for (const source of ['all', 'nodeseek', 'linuxdo', 'yaohuo']) {
      const action = source === 'all' ? 'wait' : 'press';
      const selected = steps.findIndex(
        ([command, target]) => command === action && target === `id="notification-source-${source}"`
      );
      expect(selected, source).toBeGreaterThanOrEqual(0);
      const remaining = steps.slice(selected + 1);
      const next = remaining.findIndex(([command]) => command === 'press' || command === 'back');
      const settled = outcomes.map((outcome) => `id="notification-outcome-${outcome}-${source}"`).sort();
      expect(waitChoices(next < 0 ? remaining : remaining.slice(0, next))).toContainEqual(settled);
    }
    for (const file of ['tests/device/feed-source-controls.ad', guestJourney]) {
      const expected = outcomes.map((outcome) => `id="feed-outcome-${outcome}-all-default"`).sort();
      expect(waitChoices(stepsOf(file)), file).toContainEqual(expected);
    }
  });

  it('waits for all selected search providers before changing sources in either account mode', () => {
    for (const file of [guestJourney, 'tests/device/search-multi-source.ad']) {
      const steps = stepsOf(file);
      const selected = steps.findIndex(([action, target]) => action === 'press' && target === 'id="search-source-all"');
      expect(selected).toBeGreaterThanOrEqual(0);
      const afterSelection = steps.slice(selected + 1);
      const nextSource = afterSelection.findIndex(
        ([action, target]) => action === 'press' && target.startsWith('id="search-source-')
      );
      expect(nextSource).toBeGreaterThan(0);
      const submit = 'id="search-submit"';
      const settled = 'id="search-all-sources-settled"';
      expect(
        afterSelection
          .slice(0, nextSource)
          .filter(([, target]) => target === submit || target === settled)
          .map(([action, target]) => [action, target])
      ).toEqual([
        ['press', submit],
        ['wait', settled]
      ]);
      expect(steps.filter(([action, target]) => action === 'press' && target === submit)).toHaveLength(
        file === guestJourney ? 2 : 1
      );
    }
  });

  it('keeps the signed-in smoke check independent of account verification and level refresh (RELEASE-02)', () => {
    const steps = stepsOf('tests/device/more-readonly.ad');
    const choices = waitChoices(steps);
    for (const [site, label] of [
      ['nodeseek', 'NodeSeek'],
      ['linuxdo', 'linux.do'],
      ['yaohuo', '妖火']
    ]) {
      const states = ['已登录', '暂时无法确认'].map(
        (state) => `id="account-site-${site}" label="${label}，${state}，已选择"`
      );
      expect(choices).toContainEqual(states.sort());
    }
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
    const selectIndex = commands.indexOf('press label="${TO}"');
    const loaded = commands.findIndex((line) => line.startsWith('wait label="#${FIRST_FLOOR}" '));
    expect(screenshots[0]).toBeLessThan(selectIndex);
    expect(selectIndex).toBeLessThan(loaded);
    expect(loaded).toBeLessThan(screenshots[1]);
    expect(screenshots.map((i) => commands[i])).toEqual(['screenshot "${BEFORE}"', 'screenshot "${AFTER}"']);
  });

  it('delegates guest device selection to Replay with the logged-out directory', async () => {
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
    const file = path.join(temporaryDirectory('wz-ordinary-replay-'), 'ordinary.ad');
    writeFileSync(file, 'context platform=android\nenv APP_ID=com.wz.reader\n\n# first step\nopen ${APP_ID}\nback\n');
    const report = ordinaryReplayReport(file, 'current-run', 2);
    expect(() => assertCompleteDeviceReplay(report, file, 'current-run')).not.toThrow();
    for (const incomplete of [
      ordinaryReplayReport(file, 'current-run', 1),
      ordinaryReplayReport(file, 'current-run', 3),
      report.replace('attempts: 1', 'attempts: 2'),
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
    const installed = { apk: apkPath, uid: '10123', firstInstallTime: firstInstall };
    const adbCalls: string[][] = [];
    const files = new Map<string, string>();
    const onRelease = vi.fn<(name: string) => void>();
    const processList = { text: '' };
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
        rmSync: (target: string, options?: Parameters<typeof actual.rmSync>[1]) => {
          if (target.endsWith('.claim')) onRelease(path.basename(target));
          if (target.startsWith(artifactsDir)) files.delete(target);
          else actual.rmSync(target, options);
        },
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
          return {
            status: 0,
            stdout: `versionCode=${android.versionCode}\nversionName=${version}\nappId=${installed.uid}\n${installed.firstInstallTime}User 0: installed=true\n`
          };
        if (args.includes('path')) return { status: 0, stdout: 'package:/data/app/controlled/base.apk\n' };
        if (args.includes('sha256sum')) return { status: 0, stdout: artifacts.apkDigest(installed.apk) };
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
        if (args.includes('ps')) return { status: 0, stdout: processList.text };
        if (!args.includes('ls')) throw new Error(`Unexpected adb command: ${args.join(' ')}`);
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
    return { replay, CleanupError, files, adbCalls, log, installed, onRelease, processList };
  }

  it.each(['b', 'c'])('releases every claim after reservation and %s cleanup both fail', async (slot) => {
    const { directory, apkPath } = prepareReplayApk('wz-replay-claims-');
    const replayDirectory = path.join(directory, 'replays');
    const output = path.join(directory, 'output');
    mkdirSync(replayDirectory);
    mkdirSync(output);
    for (const name of ['a', 'b', 'c']) writeFileSync(path.join(replayDirectory, name + '.ad'), 'wait 1\n');
    writeFileSync(path.join(output, 'c.junit.xml'), 'previous');
    const { replay, onRelease } = await replayFixture(apkPath, () => '');
    const cleanup = new Error('controlled claim failure');
    onRelease.mockImplementation((name) => {
      if (name === '.' + slot + '.claim') throw cleanup;
    });
    const error = await replay({ apkPath, ...replayTarget, replayDirectory, artifactsDir: output }).catch((e) => e);
    expect(error).toBeInstanceOf(AggregateError);
    expect(error.errors).toEqual([expect.objectContaining({ message: expect.stringContaining('拒绝覆盖') }), cleanup]);
    expect(onRelease.mock.calls.flat()).toEqual(['.c.claim', '.b.claim', '.a.claim']);
    expect(readdirSync(output).sort()).toEqual(['.' + slot + '.claim', 'c.junit.xml']);
    expect(readFileSync(path.join(output, 'c.junit.xml'), 'utf8')).toBe('previous');
  });

  it('keeps both result sets from concurrent default batches', async () => {
    const { apkPath } = prepareReplayApk('wz-replay-default-');
    const { replay, files } = await replayFixture(apkPath, (args) => ok({ pass: args[1] !== 'visible' }));
    await Promise.all([replay({ apkPath, ...replayTarget }), replay({ apkPath, ...replayTarget })]);
    const reports = [...files.keys()].filter((file) => /^replay-.*\.json$/.test(path.basename(file)));
    expect(new Set(reports.map((file) => path.dirname(file))).size).toBe(2);
    for (const file of reports) {
      for (const name of defaultJourneys) {
        expect(files.has(path.join(path.dirname(file), name + '.junit.xml')), name).toBe(true);
        expect(files.has(path.join(path.dirname(file), name, 'result.json')), name).toBe(true);
      }
    }
    expect([...files.keys()].some((file) => file.endsWith('.claim'))).toBe(false);
  });

  it.each(['/sdcard', '/data/local/tmp'])('detects a recorder in %s without an active manifest', async (root) => {
    const { apkPath } = prepareReplayApk('wz-replay-ps-');
    const command = vi.fn(() => '');
    const { replay, processList } = await replayFixture(apkPath, command);
    processList.text = '12 screenrecord /other.mp4\n  42 screenrecord ' + root + '/agent-device-recording-321.mp4\n';
    await expect(replay({ apkPath, ...replayTarget })).rejects.toThrow(/BLOCKED_BY_ENV/);
    expect(command).not.toHaveBeenCalled();
  });

  it('rejects a guest APK without a matching build receipt before querying devices', async () => {
    const { apkPath } = prepareReplayApk('wz-guest-replay-');
    writeFileSync(apkPath, 'changed after build');
    const command = vi.fn(() => ok({ devices: [controlledDevice] }));
    const { replay, adbCalls } = await replayFixture(apkPath, command);
    vi.stubEnv('WZ_ANDROID_LOGGED_OUT_DEVICE', controlledDevice.name);
    await expect(replay({ apkPath, replayFile: guestJourney })).rejects.toThrow('缺少与 APK 内容匹配的构建记录');
    expect(command).not.toHaveBeenCalled();
    expect(adbCalls).toEqual([]);
  });

  it.each([
    { suite: 'logged-out', outcome: 'success' },
    { suite: 'default', outcome: 'success' },
    { suite: 'default', outcome: 'selector-failure' },
    { suite: 'default', outcome: 'cleanup-failure' }
  ])(
    'runs $suite Replay without sensitive captures, recording or raw backend errors on $outcome',
    async ({ suite, outcome }) => {
      const { apkPath } = prepareReplayApk('wz-sensitive-replay-');
      const canary = 'PRIVATE_PROXY_CANARY.invalid:38473';
      const sensitive = suite === 'logged-out' ? ['logged-out-readonly'] : defaultJourneys;
      const failureJourney = suite === 'logged-out' ? 'logged-out-readonly' : 'more-readonly';
      const testCalls: string[] = [];
      const devices = vi.fn(() => ok({ devices: [controlledDevice] }));
      const atomicCalls: (Omit<CommandOptions, 'env'> & { args: string[]; inheritedTrace: boolean })[] = [];
      const { replay, files } = await replayFixture(apkPath, (args, options = {}) => {
        if (args[0] === 'devices') return devices();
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
            args[1] === (suite === 'logged-out' ? 'id="my-account"' : 'text="网络模式"')) ||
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
      if (suite === 'logged-out') expect(devices).toHaveBeenCalledTimes(1);
      expect(testCalls).toEqual([]);
      const report = [...files.keys()].find((file) => /^replay-.*\.json$/.test(path.basename(file)));
      expect(report).toBeDefined();
      const batchDir = path.dirname(report!);
      expect(path.dirname(batchDir)).toBe(path.join(artifactsDir, 'batch-runs'));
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
        expect(files.has(path.join(batchDir, `${name}.junit.xml`))).toBe(true);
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
      expect(files.get(path.join(batchDir, `${failureJourney}.junit.xml`))).toContain(
        `failures="${outcome === 'selector-failure' || outcome === 'cleanup-failure' ? 1 : 0}"`
      );
    }
  );

  const runSens = async (file: string, run: (a: string[], o?: { timeout?: number }) => string, contents?: string) => {
    const dir = temporaryDirectory('wz-sens-');
    const replayFile = contents === undefined ? path.join(rootDir, file) : path.join(dir, path.basename(file));
    if (contents !== undefined) writeFileSync(replayFile, contents);
    const junitPath = path.join(dir, 'result.xml');
    const cfg = { replayFile, replaySession: 'c', deviceSerial: 'c', appPackage: 'com.wz.reader', artifactsDir: dir };
    const r = await runSensitiveReplay({ ...cfg, junitPath, runAgentDevice: run, cwd: rootDir });
    const code = (r.error as Error & { code?: string })?.code;
    const summary = JSON.parse(readFileSync(path.join(dir, 'result.json'), 'utf8'));
    const junit = readFileSync(junitPath, 'utf8');
    return { r, code, tuple: [code, r.panelState, r.verdict], junit, summary, files: readdirSync(dir) };
  };

  const header = 'context platform=android\ncontext timeout=240000\ncontext retries=0\nenv APP_ID=com.wz.reader\n';
  const launch = 'open ${APP_ID} --relaunch\n';
  it('parses replay commands without splitting quoted selectors and substitutes only allowed variables', () => {
    expect(isSensitiveReplay('tests/live/feed-source-reorder.ad')).toBe(false);
    const source =
      header +
      'env RIGHT_X=850\n' +
      launch +
      [
        'gesture pan ${RIGHT_X} 2000 -650 -1100 250',
        'press role=switch label="只看未读"',
        'fill id="search-query" AI',
        'is text id="search-query" AI',
        'wait stable 1500 15000',
        'back'
      ].join('\n');
    expect(sensitiveReplayPlan(source, 'com.wz.reader')).toEqual({
      timeout: 240000,
      steps: [
        ['open', 'com.wz.reader', '--relaunch'],
        ['gesture', 'pan', '850', '2000', '-650', '-1100', '250'],
        ['press', 'role=switch label="只看未读"'],
        ['fill', 'id="search-query"', 'AI'],
        ['is', 'text', 'id="search-query"', 'AI'],
        ['wait', 'stable', '1500', '15000'],
        ['back']
      ]
    });
  });

  it('rejects unsafe headers and commands before launch', async () => {
    const headers = ['context recordVideo=true', 'env SECRET=p', 'env RIGHT_X=0', 'env RIGHT_X=abc'];
    const commands = [
      'screenshot x.png',
      'press label="${UNKNOWN}"',
      'press label="${RIGHT_X}"',
      'gesture pan 100 200 abc 0 250',
      'gesture swipe left',
      'is visible id="main-tab-feed"',
      'fill label="账号" p',
      'fill id="search-query" PRIVATE_CANARY',
      'fill id="account-site-linuxdo" codex',
      'fill text="search-query" codex',
      'keyboard show',
      'wait 9000',
      'env RIGHT_X=850'
    ];
    for (const source of [
      ...headers.map((line) => header + line + '\n' + launch),
      ...commands.map((line) => header + launch + line)
    ]) {
      const run = vi.fn();
      const res = await runSens('tests/device/more-readonly.ad', run, source);
      expect(res.code, source).toBe('INVALID_SCRIPT');
      expect(run).not.toHaveBeenCalled();
      expect(res.junit).toContain('failures="1"');
    }
  });

  function panelTimers() {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
  }

  it.each([
    ['feed-source-controls', 'id="feed-source-linuxdo"'],
    ['feed-gesture-priority', 'label="V2EX，已选择"'],
    ['more-readonly', 'stable']
  ] as const)('rechecks only the covered observation in %s after the panel closes itself', async (journey, prefix) => {
    panelTimers();
    const file = `tests/device/${journey}.ad`;
    const steps = stepsOf(file);
    const index = steps.findIndex(([action, target]) => action === 'wait' && target.startsWith(prefix));
    expect(index).toBeGreaterThanOrEqual(0);
    const target = steps[index][1];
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
    expect(res.summary.steps[index].panelState).toBe('linuxdo-read-recovery-cleared');
    expect(res.junit).toContain('failures="0" skipped="0"');
    expect(waits).toBe(steps.filter(([command, selector]) => command === 'wait' && selector === target).length + 1);
    expect(executedInputs).toEqual(steps.filter(([command]) => ['press', 'gesture'].includes(command)));
  });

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

  it.each([
    [ok({ pass: true }), ok({ pass: true }), 'BLOCKED_BY_ENV', 'linuxdo-read-recovery-intercepting'],
    [ok({ pass: true }), ok({ pass: false }), 'BLOCKED_BY_ENV', 'login-webview-modal-intercepting'],
    [ok({}), '', 'COMMAND_FAILED', 'unknown'],
    [errOut('DEVICE_NOT_FOUND'), '', 'DEVICE_NOT_FOUND', 'unknown'],
    [ok({ pass: true }), errOut('SESSION_NOT_FOUND'), 'SESSION_NOT_FOUND', 'unknown']
  ])('never dispatches a gesture through an unverified window (%s, %s)', async (content, close, code, panel) => {
    panelTimers();
    const run = vi.fn(([command, , target]: string[]) => {
      if (command !== 'is') return ok();
      return target === 'id="login-webview-content"' ? content : close;
    });
    const replay = runSens(
      'tests/device/feed-gesture-priority.ad',
      run,
      header + launch + 'gesture pan 300 800 0 -300 250'
    );
    await vi.runAllTimersAsync();
    expect((await replay).tuple).toEqual([code, panel, '手势未验完']);
    expect(run.mock.calls.some(([[command]]) => command === 'gesture')).toBe(false);
  });

  it.each([
    ['press id="account-site-linuxdo"', 'ELEMENT_NOT_FOUND', 'after-failure'],
    ['wait id="main-tab-more" 10000', 'TIMEOUT', 'after-timeout'],
    ['wait id="main-tab-more" 10000', 'INVALID_ARGS', 'after-failure']
  ])('retains %s failure when a panel appears afterwards (%s)', async (step, code, reason) => {
    panelTimers();
    let attempts = 0;
    const replay = runSens(
      'tests/device/more-readonly.ad',
      ([command, , target]) => {
        if (command === 'is') return ok({ pass: !!attempts && target === 'id="login-webview-content"' });
        if (command !== step.split(' ')[0]) return ok();
        attempts++;
        return failWith(code, 'PRIVATE_WEBVIEW_CANARY');
      },
      header + launch + step
    );
    await vi.runAllTimersAsync();
    const { tuple, junit, summary } = await replay;
    const panel = 'login-webview-modal-' + reason;
    expect(attempts).toBe(1);
    expect(tuple).toEqual([code, panel, '步骤未验完']);
    expect(summary).toMatchObject({ status: 'failed', panelState: panel });
    expect(junit).toContain(`message="${code}" type="${panel}"`);
    expect(junit + JSON.stringify(summary)).not.toContain('PRIVATE_WEBVIEW_CANARY');
  });

  it('requires an affirmative text predicate even when the command itself succeeds', async () => {
    const result = await runSens(
      'tests/device/search-multi-source.ad',
      () => ok({}),
      header + launch + 'is text id="search-query" AI'
    );
    expect(result.tuple).toEqual(['COMMAND_FAILED', 'unknown', '步骤未验完']);
  });

  it.each([700, 1000])('shares one deadline across panel probes after %i ms', (elapsed) => {
    const clock = journeyClock();
    const timeouts: number[] = [];
    const panel = probeVerificationPanel({
      flags: ['--json'],
      options: {},
      deadlineAt: 1000,
      runAgentDevice: (_, options) => {
        timeouts.push(Number(options?.timeout));
        clock.now = elapsed;
        return ok({ pass: true });
      }
    });
    expect(timeouts).toEqual(elapsed === 700 ? [1000, 300] : [1000]);
    expect(panel.kind).toBe(elapsed === 700 ? 'visible' : 'unknown');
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

  it('redacts unexpected backend error codes', () => {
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
    const run = vi.fn(command);
    const { r: result, junit: xml } = await runSens(journey, run, contents);
    return { result, xml, calls: run.mock.calls.map(([args]) => args) };
  }

  it.each([
    ['wait id="main-tab-more" 10000', errOut('TIMEOUT')],
    ['wait stable 500 10000', errOut('COMMAND_FAILED', 'expired', { reason: 'wait_deadline_exceeded' })],
    ['wait 8000', ok()]
  ])('caps %s at the remaining journey budget and closes without another action', async (step, response) => {
    const clock = journeyClock();
    const { result, calls, xml } = await runDeadline(
      guestJourney,
      (args) => {
        if (args[0] === 'open') clock.now = 239990;
        if (args[0] === 'wait') {
          clock.now = 240001;
          return response;
        }
        return ok();
      },
      header + launch + step + '\nkeyboard dismiss\n'
    );
    expect(result.error).toBeDefined();
    expect(calls.map(([command]) => command)).toEqual(['open', 'wait', 'close']);
    expect(calls[1].slice(0, calls[1].indexOf('--session')).at(-1)).toBe('10');
    expect(xml).toContain('failures="1"');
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
      expect(xml).toContain(`<testcase name="unreached step ${refresh + 3}"><skipped/></testcase>`);
    } else {
      expect(result.error).toBeUndefined();
      expect(commands[refresh + 2].slice(0, 2)).toEqual(['press', 'id="account-site-linuxdo"']);
      expect(xml).toContain('failures="0" skipped="0"');
    }
  });

  it.each(['success', 'body', 'cleanup', 'both'])(
    'recovers only the active recording and stops the batch on cleanup failure (%s)',
    async (scenario) => {
      const { directory, apkPath } = prepareReplayApk('wz-replay-outcome-');
      const replayDirectory = path.join(directory, 'replays');
      mkdirSync(replayDirectory);
      for (const name of ['first.ad', 'last.ad'])
        writeFileSync(path.join(replayDirectory, name), 'context timeout=1000\nwait 1\n');
      const bodyFailed = scenario === 'body' || scenario === 'both';
      const stopFailed = scenario === 'cleanup' || scenario === 'both';
      const sessions: string[] = [];
      const stopped: string[] = [];
      let activeSession: string | undefined;
      const { replay, CleanupError } = await replayFixture(
        apkPath,
        (args) => {
          const session = args[args.indexOf('--session') + 1];
          if (args[0] === 'devices') return ok({ devices: [controlledDevice] });
          if (args[0] === 'test') {
            activeSession = session;
            sessions.push(session);
            if (bodyFailed) throw undefined;
            const reporter = args.find((arg) => arg.startsWith('junit:'));
            if (!reporter) throw new Error('Missing Replay reporter');
            writeFileSync(reporter.slice(6), ordinaryReplayReport(args[1], session, 1));
            return '';
          }
          expect(args.slice(0, 2)).toEqual(['record', 'stop']);
          expect(args.slice(-2)).toEqual(['--serial', controlledDevice.id]);
          stopped.push(session);
          if (stopFailed) throw false;
          activeSession = undefined;
          return '';
        },
        () => activeSession
      );
      const result = replay({ apkPath, ...replayTarget, replayDirectory, artifactsDir: path.join(directory, 'out') });
      if (stopFailed) {
        const error = await rejectionOf(result);
        if (!(error instanceof CleanupError)) throw new Error('Missing cleanup failure');
        if (bodyFailed) expectCauses(error.cause, undefined, false);
        else expect(error.cause).toBe(false);
      } else if (bodyFailed) {
        await expect(result).rejects.toMatchObject({ errors: [new Error('undefined'), new Error('undefined')] });
      } else await result;
      expect(sessions).toHaveLength(stopFailed ? 1 : 2);
      expect(stopped).toEqual(sessions.map((name) => name + ':test:1'));
    }
  );

  it('stops before Replay when the installed APK has the right version but different contents', async () => {
    const { apkPath } = prepareReplayApk('wz-replay-mismatch-');
    const command = vi.fn(() => '');
    const { replay } = await replayFixture(smokeCandidate(), command);
    await expect(replay({ apkPath, ...replayTarget })).rejects.toThrow(/SHA-256/);
    expect(command).not.toHaveBeenCalled();
  });

  it.each([
    { after: 1, change: 'apk' },
    { after: 1, change: 'uid' },
    { after: 1, change: 'missing identity' },
    { after: defaultJourneys.length, change: 'firstInstallTime' }
  ])('blocks Replay on installation drift after journey $after ($change, RELEASE-02)', async ({ after, change }) => {
    const { apkPath } = prepareReplayApk('wz-replay-drift-');
    const replacement = smokeCandidate();
    let closed = 0;
    const subsequent: string[] = [];
    const { replay, files, installed } = await replayFixture(apkPath, (args) => {
      if (closed >= after) subsequent.push(args[0]);
      if (args[0] === 'close' && ++closed === after) {
        if (change === 'apk') installed.apk = replacement;
        else if (change === 'uid') installed.uid = '10234';
        else installed.firstInstallTime = change === 'missing identity' ? '' : laterInstall;
      }
      return ok({ pass: args[1] !== 'visible' });
    });
    await expect(replay({ apkPath, ...replayTarget })).rejects.toThrow(/BLOCKED_BY_ENV/);
    expect(closed).toBe(after);
    expect(subsequent).toEqual([]);
    const reports = [...files].filter(([file]) => /^replay-.*\.json$/.test(path.basename(file)));
    expect(reports.map(([, data]) => JSON.parse(data))).toEqual([
      expect.objectContaining({
        status: 'BLOCKED_BY_ENV',
        failed: [defaultJourneys[after - 1] + '.ad'],
        skipped: defaultJourneys.slice(after).map((name) => name + '.ad')
      })
    ]);
  });

  it.each(['before', 'during'])(
    'blocks Replay on installation drift %s recording recovery (RELEASE-02)',
    async (when) => {
      const { directory, apkPath } = prepareReplayApk('wz-replay-recording-drift-');
      const replayDirectory = path.join(directory, 'replays');
      mkdirSync(replayDirectory);
      writeFileSync(path.join(replayDirectory, 'recorded.ad'), 'context timeout=1000\nwait 1\n');
      let activeSession: string | undefined;
      const commands: string[] = [];
      const { replay, installed, files } = await replayFixture(
        apkPath,
        (args) => {
          commands.push(args[0]);
          if (args[0] === 'test') {
            activeSession = args[args.indexOf('--session') + 1];
            const reporter = args.find((arg) => arg.startsWith('junit:'));
            if (!reporter) throw new Error('Missing Replay reporter');
            files.set(reporter.slice(6), ordinaryReplayReport(args[1], activeSession, 1));
            if (when === 'before') installed.uid = '10234';
          } else if (args[0] === 'record' && args[1] === 'stop') {
            activeSession = undefined;
            installed.uid = '10234';
          }
          return '';
        },
        () => activeSession
      );
      await expect(replay({ apkPath, ...replayTarget, replayDirectory })).rejects.toThrow(/BLOCKED_BY_ENV/);
      expect(commands).toEqual(when === 'before' ? ['test'] : ['test', 'record']);
    }
  );

  it('leaves another session’s active recording untouched and does not start Replay', async () => {
    const { apkPath } = prepareReplayApk('wz-replay-occupied-');
    const command = vi.fn(() => '');
    const { replay } = await replayFixture(apkPath, command, () => 'other');
    await expect(replay({ apkPath, ...replayTarget })).rejects.toThrow(/BLOCKED_BY_ENV/);
    expect(command).not.toHaveBeenCalled();
  });
});
