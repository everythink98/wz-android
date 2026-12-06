import { copyFileSync, readFileSync, readdirSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';

import {
  androidGestureCommands,
  assertCompleteDeviceReplay,
  deviceSelectionArgs,
  isVersionSupported,
  runAgentDevice,
  MIN_AGENT_DEVICE_VERSION
} from '../../scripts/agent-device-runtime.mjs';
import {
  parseBootedAndroidDevice,
  runApkSanity as executeApkSanity,
  withSmokeSession
} from '../../scripts/smoke-android.mjs';
import {
  isLoggedOutReplay,
  listReplayFiles,
  matchingAndroidDevices,
  normalizedAndroidDeviceName,
  parseAgentDeviceList,
  parseAndroidRecordingScratchPaths,
  parseAndroidPackageInfo,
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

function ordinaryReplayReport(file: string, session: string, replayed: number) {
  return (
    '<testsuites><testsuite name="agent-device replay suite" tests="1" failures="0" skipped="0">' +
    `<testcase name="${path.basename(file)}" file="${file}"><system-out>` +
    `status: passed\nattempts: 1\nsession: ${session}:test:controlled:attempt-1\n` +
    `replayed: ${replayed}\nhealed: 0</system-out></testcase></testsuite></testsuites>`
  );
}

function runApkSanity(options: {
  apkPath: string;
  device: { id: string; name: string };
  marker?: string;
  runAdbCommand: (args: string[]) => string;
  runAgentDeviceCommand: (args: string[]) => string;
  verifySessionLog: () => void;
}) {
  const digest = 'b'.repeat(64);
  return executeApkSanity({
    ...options,
    inspectApk: () => ({ package: 'com.wz.reader', versionCode: 42, certificate: 'a'.repeat(64), apkSha256: digest }),
    runAdbCommand: (args: string[]) => {
      if (args.includes('sha256sum')) return digest;
      if (args.includes('path') && args.includes('pm')) return 'package:/data/app/fixture/base.apk';
      if (args.includes('pull')) return '';
      const output = options.runAdbCommand(args);
      if (!args.includes('dumpsys')) return output;
      const uid = /(?:appId|userId)=/.test(output) ? '' : 'appId=10123\n';
      return `${output}\n${uid}User 0: installed=true hidden=false\n`;
    }
  });
}

function smokeTransportFixture() {
  const marker = 'smoke-controlled-launch';
  const agentCalls: string[][] = [];
  const adbCalls: string[][] = [];
  return {
    agentCalls,
    adbCalls,
    options: {
      apkPath: 'candidate.apk',
      device: { id: 'emulator-5554', name: 'WZ Pixel API 35' },
      marker,
      runAdbCommand: (args: string[]) => {
        adbCalls.push(args);
        if (args.includes('dumpsys')) return 'firstInstallTime=2026-07-26 16:51:37\n';
        if (args.includes('date')) return '1784102400.000\n';
        if (args.includes('pidof')) return '4321';
        if (args.includes('logcat')) {
          return [
            `07-15 16:00:00.000  2000  2000 I WZ_APK_SANITY: ${marker}`,
            '07-15 16:00:00.010  1000  1000 I ActivityManager: Start proc 4321:com.wz.reader/u0a123 for top-activity'
          ].join('\n');
        }
        return '';
      },
      runAgentDeviceCommand: (args: string[]) => {
        agentCalls.push(args);
        return args[0] === 'appstate' ? JSON.stringify({ data: { package: 'com.wz.reader' } }) : '';
      },
      verifySessionLog: () => undefined
    }
  };
}

describe('Android release evidence guards', () => {
  it('covers only the checked serial when another emulator appears under the same name', () => {
    const fixture = smokeTransportFixture();
    const { id: checkedSerial } = fixture.options.device;
    const otherSerial = 'emulator-5552';
    const previousHash = 'a'.repeat(64);
    const candidateHash = 'b'.repeat(64);
    const installed = new Map([
      [checkedSerial, previousHash],
      [otherSerial, previousHash]
    ]);
    const install = (serial: string) => {
      installed.set(serial, candidateHash);
      return 'Success';
    };
    const sanity = () =>
      executeApkSanity({
        ...fixture.options,
        inspectApk: (apk: string) => ({
          package: 'com.wz.reader',
          versionCode: apk === fixture.options.apkPath ? 42 : 41,
          certificate: 'c'.repeat(64),
          apkSha256: apk === fixture.options.apkPath ? candidateHash : previousHash
        }),
        runAdbCommand: (args: string[]) => {
          const [, serial, command] = args;
          if (command === 'install') return install(serial);
          if (command === 'pull') return '';
          if (args.includes('sha256sum')) return installed.get(serial) ?? '';
          if (args.includes('pm')) return 'package:/data/app/fixture/base.apk';
          if (args.includes('dumpsys')) {
            return 'appId=10123\nfirstInstallTime=2026-07-26 16:51:37\nUser 0: installed=true hidden=false';
          }
          return fixture.options.runAdbCommand(args);
        },
        runAgentDeviceCommand: (args: string[]) => {
          // The CLI selects the first matching name among attached emulators.
          if (args[0] === 'install') return install(otherSerial);
          return fixture.options.runAgentDeviceCommand(args);
        }
      });

    expect(sanity).not.toThrow();
    expect(installed.get(otherSerial)).toBe(previousHash);
    expect(installed.get(checkedSerial)).toBe(candidateHash);
    expect(fixture.agentCalls[0]).toContain('--serial');
    expect(fixture.agentCalls[0]).toContain(checkedSerial);
  });

  it('freezes before first launch when replacement changes UID while firstInstallTime stays equal', () => {
    const fixture = smokeTransportFixture();
    expect(() =>
      runApkSanity({
        ...fixture.options,
        runAdbCommand: (args: string[]) =>
          args.includes('dumpsys')
            ? `firstInstallTime=2026-07-26 16:51:37\nappId=${fixture.adbCalls.some((args) => args[2] === 'install') ? 10124 : 10123}\nversionCode=42`
            : fixture.options.runAdbCommand(args)
      })
    ).toThrow(/UID/);
    expect(fixture.agentCalls.some(([command]) => command === 'open')).toBe(false);
  });

  it('keeps logged-out testing outside the App and on an explicit isolated device', () => {
    const packageJson = JSON.parse(readProjectFile('package.json'));
    const moreScreen = readProjectFile('src', 'features', 'more', 'MoreScreen.tsx');
    const nativePlugin =
      readProjectFile('plugins', 'withForumPlatform.js') +
      readProjectFile(
        'modules',
        'forum-platform',
        'android',
        'src',
        'main',
        'java',
        'com',
        'wz',
        'reader',
        'network',
        'NetworkProxyRuntime.kt'
      ) +
      readProjectFile(
        'modules',
        'forum-platform',
        'android',
        'src',
        'main',
        'java',
        'com',
        'wz',
        'reader',
        'network',
        'NetworkProxyModule.kt'
      );

    expect(moreScreen).not.toContain('devAnonymous');
    expect(moreScreen).not.toContain('title="测试工具"');
    expect(nativePlugin).not.toContain('debugAnonymousAvailable');
    expect(nativePlugin).not.toContain('setManagedAnonymousMode');
    expect(packageJson.scripts['test:device:logged-out']).toBe('node scripts/run-logged-out-device-replay.mjs');
    expect(readProjectFile('scripts', 'run-logged-out-device-replay.mjs')).toContain('WZ_ANDROID_LOGGED_OUT_DEVICE');
    expect(normalizedAndroidDeviceName(' WZ_Pixel_API_35 ')).toBe('wz pixel api 35');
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

  it('captures CLI stdout and targets the requested serial for Android gesture commands and snapshots', () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'agent-device-command-'));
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
      const gesture = androidGestureCommands(serial);
      const target = ['--platform', 'android', '--serial', serial];
      expect(JSON.parse(gesture.run('press', 'id="feed-source-all"'))).toEqual([
        'press',
        'id="feed-source-all"',
        ...target
      ]);
      expect(gesture.snapshot()).toEqual(['snapshot', '--json', ...target]);
    } finally {
      process.env.PATH = originalPath;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('lets each Replay own its wall-clock budget', () => {
    const runner = readProjectFile('scripts', 'run-device-replay.mjs');
    const feedSourceControls = readProjectFile('tests', 'device', 'feed-source-controls.ad');

    expect(runner).not.toContain("'--timeout', '180000'");
    expect(feedSourceControls).toContain('context timeout=240000');
  });

  it('selects the explicit targeted Replay directory while retaining APK sanity', () => {
    const smokeScript = readProjectFile('scripts', 'smoke-android.mjs');
    expect(smokeScript).toContain("options: { 'replay-directory': { type: 'string' } }");
    expect(smokeScript).toContain("replayDirectory: path.resolve(rootDir, values['replay-directory'])");
    expect(smokeScript.indexOf('runApkSanity({ apkPath, device: smokeDevice })')).toBeLessThan(
      smokeScript.indexOf('await runDeviceReplay({')
    );
    expect(listReplayFiles(path.join(rootDir, 'tests', 'live')).map((file) => path.basename(file))).toEqual([
      'feed-source-reorder.ad'
    ]);
  });

  it('keeps boot and APK sanity on one session and releases it after failure', () => {
    const events: string[] = [];
    const failure = new Error('sanity failed');

    expect(() =>
      withSmokeSession(
        {
          selectedDevice: 'WZ Pixel API 35',
          runAgentDeviceCommand: (args: string[]) => {
            events.push(args.join(' '));
            return args[0] === 'devices' ? smokeAndroidDevicesOutput : bootedAndroidDeviceOutput;
          }
        },
        () => {
          events.push('sanity');
          throw failure;
        }
      )
    ).toThrow(failure);
    expect(events).toEqual([
      'devices --platform android --json',
      'boot --session wz-apk-sanity --platform android --device WZ Pixel API 35 --json',
      'sanity',
      'close --session wz-apk-sanity --platform android'
    ]);
  });

  it('rejects a name that matches multiple Android devices before starting Smoke', () => {
    const otherDevice = { ...smokeAndroidDevice, id: 'emulator-5556', name: 'WZ_Pixel_API_35' };
    const commands: string[] = [];
    const action = vi.fn();

    expect(() =>
      withSmokeSession(
        {
          selectedDevice: smokeAndroidDevice.name,
          runAgentDeviceCommand: ([command]: string[]) => {
            commands.push(command);
            return command === 'devices'
              ? JSON.stringify({ data: { devices: [smokeAndroidDevice, otherDevice] } })
              : bootedAndroidDeviceOutput;
          }
        },
        action
      )
    ).toThrow(/BLOCKED_BY_ENV.*唯一/);
    expect(action).not.toHaveBeenCalled();
    expect(commands).toEqual(['devices']);
  });

  it.each([
    ['booted', smokeAndroidDevicesOutput, 'emulator-5554', 'emulator-5556', /BLOCKED_BY_ENV.*序列/],
    [
      'stopped',
      JSON.stringify({ data: { devices: [{ ...smokeAndroidDevice, id: 'WZ_Pixel_API_35', booted: false }] } }),
      'WZ Pixel API 35',
      'Other AVD',
      /BLOCKED_BY_ENV.*设备名/
    ]
  ])('rejects a mismatched boot receipt for a uniquely matched %s device', (_, inventory, from, to, error) => {
    const action = vi.fn();

    expect(() =>
      withSmokeSession(
        {
          selectedDevice: smokeAndroidDevice.name,
          runAgentDeviceCommand: ([command]: string[]) =>
            command === 'devices' ? inventory : bootedAndroidDeviceOutput.replace(from, to)
        },
        action
      )
    ).toThrow(error);
    expect(action).not.toHaveBeenCalled();
  });

  it('resolves a booted emulator serial to its AVD name before starting Smoke', () => {
    const events: string[] = [];

    withSmokeSession(
      {
        selectedDevice: 'emulator-5554',
        runAdbCommand: (args: string[]) => {
          events.push(`adb:${args.join(' ')}`);
          return 'WZ_Pixel_API_35\nOK\n';
        },
        runAgentDeviceCommand: (args: string[]) => {
          events.push(`agent:${args.join(' ')}`);
          return args[0] === 'boot' ? bootedAndroidDeviceOutput : '';
        }
      },
      () => events.push('sanity')
    );

    expect(events).toEqual([
      'adb:-s emulator-5554 emu avd name',
      'agent:boot --session wz-apk-sanity --platform android --device WZ_Pixel_API_35 --json',
      'sanity',
      'agent:close --session wz-apk-sanity --platform android'
    ]);
  });

  it('rejects a boot receipt for another serial before sanity and only closes its own session', () => {
    const commands: string[][] = [];
    const action = vi.fn();
    const bootedDifferentSerial = bootedAndroidDeviceOutput.replace('emulator-5554', 'emulator-5556');

    expect(() =>
      withSmokeSession(
        {
          selectedDevice: 'emulator-5554',
          runAdbCommand: () => 'WZ_Pixel_API_35\nOK\n',
          runAgentDeviceCommand: (args: string[]) => {
            commands.push(args);
            return args[0] === 'boot' ? bootedDifferentSerial : '';
          }
        },
        action
      )
    ).toThrow(/BLOCKED_BY_ENV.*序列/);
    expect(action).not.toHaveBeenCalled();
    expect(commands.map(([command]) => command)).toEqual(['boot', 'close']);
    expect(commands.at(-1)).toEqual(['close', '--session', 'wz-apk-sanity', '--platform', 'android']);
  });

  it.each([undefined, null, false, 0, ''])('retains business %s when Smoke session cleanup fails', (business) => {
    const closeError = new Error('session close failed');
    let failure: unknown;
    try {
      withSmokeSession(
        {
          selectedDevice: 'WZ Pixel API 35',
          runAgentDeviceCommand: (args: string[]) => {
            if (args[0] === 'close') throw closeError;
            return args[0] === 'devices' ? smokeAndroidDevicesOutput : bootedAndroidDeviceOutput;
          }
        },
        () => {
          throw business;
        }
      );
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(AggregateError);
    if (failure instanceof AggregateError) expect(failure.errors).toEqual([business, closeError]);
  });

  it.each([undefined, null, false, 0, ''])('preserves business %s when Smoke session cleanup succeeds', (business) => {
    const commands: string[] = [];
    let caught = false;
    try {
      withSmokeSession(
        {
          selectedDevice: 'WZ Pixel API 35',
          runAgentDeviceCommand: (args: string[]) => {
            commands.push(args[0]);
            return args[0] === 'devices' ? smokeAndroidDevicesOutput : bootedAndroidDeviceOutput;
          }
        },
        () => {
          throw business;
        }
      );
    } catch (error) {
      caught = true;
      expect(error).toBe(business);
    }

    expect(caught).toBe(true);
    expect(commands).toEqual(['devices', 'boot', 'close']);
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
    let actionCalls = 0;
    let agentCalls = 0;
    let failure: unknown;

    try {
      withSmokeSession(
        {
          selectedDevice: 'emulator-5554',
          runAdbCommand: resolveAvdName,
          runAgentDeviceCommand: () => {
            agentCalls += 1;
            return '';
          }
        },
        () => {
          actionCalls += 1;
        }
      );
    } catch (error) {
      failure = error;
    }

    expect(String(failure)).toBe(
      'Error: BLOCKED_BY_ENV：无法将 Android emulator ID emulator-5554 解析为 AVD 名，未启动 Smoke。'
    );
    expect(String(failure)).not.toContain('raw-avd-payload');
    expect(String(failure)).not.toContain('raw-adb-payload');
    expect(agentCalls).toBe(0);
    expect(actionCalls).toBe(0);
  });

  it('opens the Android Smoke emulator in a visible window', () => {
    const events: string[] = [];

    withSmokeSession(
      {
        selectedDevice: 'WZ Pixel API 35',
        runAgentDeviceCommand: (args: string[]) => {
          events.push(args.join(' '));
          if (args[0] === 'devices') {
            const stoppedDevice = { ...smokeAndroidDevice, id: 'WZ_Pixel_API_35', booted: false };
            return JSON.stringify({ data: { devices: [stoppedDevice] } });
          }
          return bootedAndroidDeviceOutput;
        }
      },
      () => undefined
    );

    expect(events).toContain('boot --session wz-apk-sanity --platform android --device WZ Pixel API 35 --json');
  });

  it('maps the configured AVD name to the booted device display name', () => {
    const devices = parseAgentDeviceList(
      JSON.stringify({
        success: true,
        data: {
          devices: [{ id: 'emulator-5554', name: 'WZ Pixel API 35', platform: 'android', booted: true }]
        }
      })
    );
    expect(devices).toEqual([{ id: 'emulator-5554', name: 'WZ Pixel API 35', platform: 'android', booted: true }]);
    expect(deviceSelectionArgs(devices[0].name)).toEqual(['--device', 'WZ Pixel API 35']);
    expect(parseAndroidPackageInfo('versionCode=67 minSdk=24\nversionName=1.3.63\n')).toEqual({
      versionCode: 67,
      versionName: '1.3.63'
    });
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

  it('keeps Smoke on replacement install and delegates journeys to Replay', () => {
    const smokeScript = readProjectFile('scripts', 'smoke-android.mjs');

    expect(smokeScript).toContain(
      'selectedDeviceName(process.env.WZ_ANDROID_SMOKE_DEVICE || process.env.WZ_ANDROID_TEST_DEVICE)'
    );
    expect(smokeScript).toContain("['doctor', '--platform', 'android']");
    const bootIndex = smokeScript.indexOf('withSmokeSession({ selectedDevice }, (smokeDevice) => {');
    const sanityIndex = smokeScript.indexOf('runApkSanity({ apkPath, device: smokeDevice });');
    expect(bootIndex).toBeGreaterThan(0);
    expect(sanityIndex).toBeGreaterThan(bootIndex);
    expect(smokeScript).not.toContain('resolveAndroidDevice');
    expect(smokeScript).toContain('device: smokeDevice');
    expect(smokeScript).toContain("['logs', 'clear', '--restart'");
    expect(smokeScript).toContain(
      "['open', appPackage, '--session', smokeSession, '--platform', 'android', '--relaunch']"
    );
    expect(smokeScript).toContain('waitFor(\'id="main-tab-feed"\', 60_000, runAgentDeviceCommand);');
    expect(smokeScript).toContain("console.log('APK_SANITY');");
    expect(smokeScript).not.toContain('device-logged-out');
    expect(smokeScript).not.toMatch(/runAgentDevice\(\[['"](?:press|click|fill|type|back)['"]/);
    expect(smokeScript).not.toMatch(/\[['"](?:uninstall|reinstall)['"]\s*,/);
    expect(smokeScript).not.toContain("'--shutdown'");
    expect(smokeScript).not.toMatch(/['"]pm['"]\s*,\s*['"]clear['"]/);
  });

  it('freezes before first launch when replacement install changes firstInstallTime', () => {
    const events: string[] = [];
    const runAgentDeviceCommand = (args: string[]) => {
      events.push(`agent:${args.join(' ')}`);
      return '';
    };
    const runAdbCommand = (args: string[]) => {
      events.push(`adb:${args.join(' ')}`);
      if (args.includes('dumpsys')) {
        return events.some((event) => event.startsWith('adb:-s emulator-5554 install '))
          ? 'firstInstallTime=2026-08-20 12:00:00\n'
          : 'firstInstallTime=2026-07-26 16:51:37\n';
      }
      return '';
    };
    let failure: unknown;

    try {
      runApkSanity({
        apkPath: 'candidate.apk',
        device: { id: 'emulator-5554', name: 'WZ Pixel API 35' },
        runAdbCommand,
        runAgentDeviceCommand,
        verifySessionLog: () => undefined
      });
    } catch (error) {
      failure = error;
    }

    expect(String(failure)).toMatch(/BLOCKED_BY_ENV.*firstInstallTime/);
    const packageReadIndexes = events.flatMap((event, index) =>
      event.includes('shell dumpsys package com.wz.reader') ? [index] : []
    );
    const installIndex = events.findIndex((event) => event.startsWith('adb:-s emulator-5554 install '));
    expect(packageReadIndexes).toHaveLength(3);
    expect(packageReadIndexes[0]).toBeLessThan(installIndex);
    expect(packageReadIndexes[1]).toBeLessThan(installIndex);
    expect(packageReadIndexes[2]).toBeGreaterThan(installIndex);
    expect(events).not.toEqual(expect.arrayContaining([expect.stringMatching(/agent:(?:open|logs)\b/)]));
    expect(events).not.toEqual(expect.arrayContaining([expect.stringMatching(/shell (?:date|log)\b|logcat\b/)]));
  });

  it('requires one non-empty firstInstallTime before replacement install', () => {
    for (const readPackage of [
      () => 'firstInstallTime=\n',
      () => 'firstInstallTime=2026-07-26 16:51:37\nfirstInstallTime=2026-08-20 12:00:00\n',
      () => {
        throw new Error('raw-dumpsys-payload');
      }
    ]) {
      let installCalls = 0;

      expect(() =>
        runApkSanity({
          apkPath: 'candidate.apk',
          device: { id: 'emulator-5554', name: 'WZ Pixel API 35' },
          runAdbCommand: (args: string[]) => {
            if (args[2] === 'install') installCalls += 1;
            return readPackage();
          },
          runAgentDeviceCommand: () => '',
          verifySessionLog: () => undefined
        })
      ).toThrow(/^BLOCKED_BY_ENV：覆盖安装前无法读取 com\.wz\.reader 的 firstInstallTime，已停止设备变更。$/);
      expect(installCalls).toBe(0);
    }
  });

  it.each([
    ['missing', ''],
    ['duplicate', 'firstInstallTime=2026-07-26 16:51:37\nfirstInstallTime=2026-08-20 12:00:00\n'],
    ['changed', 'firstInstallTime=2026-08-20 12:00:00\n'],
    ['unreadable', new Error('raw-dumpsys-payload')]
  ])('prioritizes %s firstInstallTime over replacement install failure', (_, postInstallOutput) => {
    const events: string[] = [];
    let packageReads = 0;
    let installCalls = 0;
    const runAdbCommand = (args: string[]) => {
      events.push(`adb:${args.join(' ')}`);
      if (args[2] === 'install') {
        installCalls += 1;
        throw new Error('replacement install failed');
      }
      if (args.includes('dumpsys')) {
        packageReads += 1;
        if (!installCalls) return 'firstInstallTime=2026-07-26 16:51:37\n';
        if (postInstallOutput instanceof Error) throw postInstallOutput;
        return postInstallOutput;
      }
      return '';
    };
    let failure: unknown;

    try {
      runApkSanity({
        apkPath: 'candidate.apk',
        device: { id: 'emulator-5554', name: 'WZ Pixel API 35' },
        runAdbCommand,
        runAgentDeviceCommand: (args: string[]) => {
          events.push(`agent:${args.join(' ')}`);
          return '';
        },
        verifySessionLog: () => undefined
      });
    } catch (error) {
      failure = error;
    }

    expect(String(failure)).toMatch(/BLOCKED_BY_ENV.*firstInstallTime/);
    expect(String(failure)).not.toContain('replacement install failed');
    expect(String(failure)).not.toContain('raw-dumpsys-payload');
    expect(packageReads).toBe(3);
    expect(installCalls).toBe(1);
    expect(events).not.toEqual(expect.arrayContaining([expect.stringMatching(/agent:(?:open|logs)\b/)]));
    expect(events).not.toEqual(expect.arrayContaining([expect.stringMatching(/shell (?:date|log)\b|logcat\b/)]));
  });

  it.each([
    ['missing', 'raw-post-install-payload\n'],
    [
      'duplicate',
      'firstInstallTime=2026-07-26 16:51:37\nfirstInstallTime=2026-07-26 16:51:37\nraw-post-install-payload\n'
    ],
    ['unreadable', new Error('raw-post-install-payload')]
  ])('freezes after a successful replacement install when post-install identity is %s', (_, output) => {
    const events: string[] = [];
    let packageReads = 0;
    let installCalls = 0;
    const runAdbCommand = (args: string[]) => {
      events.push(`adb:${args.join(' ')}`);
      if (args[2] === 'install') installCalls += 1;
      if (!args.includes('dumpsys')) return '';
      packageReads += 1;
      if (!installCalls) return 'firstInstallTime=2026-07-26 16:51:37\n';
      if (output instanceof Error) throw output;
      return output;
    };
    let failure: unknown;

    try {
      runApkSanity({
        apkPath: 'candidate.apk',
        device: { id: 'emulator-5554', name: 'WZ Pixel API 35' },
        runAdbCommand,
        runAgentDeviceCommand: (args: string[]) => {
          events.push(`agent:${args.join(' ')}`);
          return '';
        },
        verifySessionLog: () => undefined
      });
    } catch (error) {
      failure = error;
    }

    expect(String(failure)).toBe(
      'Error: BLOCKED_BY_ENV：覆盖安装后无法读取 com.wz.reader 的 firstInstallTime，已停止设备变更。'
    );
    expect(String(failure)).not.toContain('raw-post-install-payload');
    expect(packageReads).toBe(3);
    expect(installCalls).toBe(1);
    expect(events).not.toEqual(expect.arrayContaining([expect.stringMatching(/agent:(?:open|logs)\b/)]));
    expect(events).not.toEqual(expect.arrayContaining([expect.stringMatching(/shell (?:date|log)\b|logcat\b/)]));
  });

  it('reports replacement install failure after unchanged firstInstallTime', () => {
    let packageReads = 0;
    let installCalls = 0;
    let failure: unknown;

    try {
      runApkSanity({
        apkPath: 'candidate.apk',
        device: { id: 'emulator-5554', name: 'WZ Pixel API 35' },
        runAdbCommand: (args: string[]) => {
          if (args[2] === 'install') {
            installCalls += 1;
            throw new Error('replacement install failed');
          }
          if (args.includes('dumpsys')) {
            packageReads += 1;
            return 'firstInstallTime=2026-07-26 16:51:37\n';
          }
          return '';
        },
        runAgentDeviceCommand: () => '',
        verifySessionLog: () => undefined
      });
    } catch (error) {
      failure = error;
    }

    expect(String(failure)).toContain('BLOCKED_BY_ENV：覆盖安装失败');
    expect(String(failure)).toContain('replacement install failed');
    expect(packageReads).toBe(3);
    expect(installCalls).toBe(1);
  });

  it('captures the first post-install launch before it can fail', () => {
    const marker = 'wz-apk-sanity-first-launch-test';
    const events: string[] = [];
    const runAgentDeviceCommand = (args: string[]) => {
      events.push(`agent:${args.join(' ')}`);
      return args[0] === 'appstate' ? JSON.stringify({ data: { package: 'com.wz.reader' } }) : '';
    };
    const runAdbCommand = (args: string[]) => {
      events.push(`adb:${args.join(' ')}`);
      if (args.includes('dumpsys')) {
        return 'firstInstallTime=2026-07-26 16:51:37\n';
      }
      if (args.includes('date')) {
        return '1784102400.000\n';
      }
      if (args.includes('logcat')) {
        return [
          `07-15 16:00:00.000  2000  2000 I WZ_APK_SANITY: ${marker}`,
          '07-15 16:00:00.010  1000  1000 I ActivityManager: Start proc 4321:com.wz.reader/u0a123 for top-activity',
          '07-15 16:00:00.020  4321  4321 E AndroidRuntime: FATAL EXCEPTION: main',
          '07-15 16:00:00.021  4321  4321 E AndroidRuntime: Process: com.wz.reader, PID: 4321'
        ].join('\n');
      }
      return '';
    };
    let failure: unknown;

    try {
      runApkSanity({
        apkPath: 'candidate.apk',
        device: { id: 'emulator-5554', name: 'WZ Pixel API 35' },
        marker,
        runAdbCommand,
        runAgentDeviceCommand,
        verifySessionLog: () => undefined
      });
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(AggregateError);
    expect((failure as AggregateError).errors.some((error) => String(error).includes('Android 崩溃'))).toBe(true);
    const packageReadIndexes = events.flatMap((event, index) =>
      event.includes('shell dumpsys package com.wz.reader') ? [index] : []
    );
    const installIndex = events.findIndex((event) => event.startsWith('adb:-s emulator-5554 install '));
    const timestampIndex = events.findIndex((event) => event.includes('shell date +%s.%3N'));
    const markerIndex = events.findIndex((event) => event.includes('shell log -p i -t WZ_APK_SANITY'));
    const firstOpenIndex = events.findIndex((event) => event.startsWith('agent:open '));
    const appStateIndex = events.findIndex((event) => event.startsWith('agent:appstate '));
    const dumpIndex = events.findIndex((event) => event.includes('logcat -d -v threadtime -T 1784102400.000'));
    expect(packageReadIndexes).toHaveLength(3);
    expect(packageReadIndexes[0]).toBeLessThan(installIndex);
    expect(packageReadIndexes[1]).toBeLessThan(installIndex);
    expect(packageReadIndexes[2]).toBeGreaterThan(installIndex);
    expect(packageReadIndexes[2]).toBeLessThan(timestampIndex);
    expect(installIndex).toBeGreaterThanOrEqual(0);
    expect(events.filter((event) => event.includes(' install '))).toEqual([
      'adb:-s emulator-5554 install -r candidate.apk'
    ]);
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
      const fixture = smokeTransportFixture();
      let failure: unknown;
      try {
        runApkSanity({
          ...fixture.options,
          runAdbCommand: (args: string[]) => {
            const output = fixture.options.runAdbCommand(args);
            if (args[2] === 'install') throw installError;
            return output;
          }
        });
      } catch (error) {
        failure = error;
      }

      expect(fixture.adbCalls.filter((args) => args.includes('dumpsys'))).toHaveLength(3);
      expect(fixture.adbCalls.filter((args) => args[2] === 'install')).toHaveLength(1);
      expect(fixture.agentCalls).toEqual([]);
      expect(failure).toBeInstanceOf(Error);
      if (failure instanceof Error) {
        expect(failure.message).toContain('BLOCKED_BY_ENV：覆盖安装失败');
        expect(failure.cause).toBe(installError);
      }
    }
  );

  it('stops and verifies the log stream even when the terminal marker fails', () => {
    const fixture = smokeTransportFixture();
    const markerError = new Error('end marker failed');
    const cleanup: string[] = [];
    let failure: unknown;
    try {
      runApkSanity({
        ...fixture.options,
        runAgentDeviceCommand: (args: string[]) => {
          const output = fixture.options.runAgentDeviceCommand(args);
          if (args[0] === 'logs' && args[1] === 'mark' && args[2] === 'wz-apk-sanity-end') {
            cleanup.push('mark');
            throw markerError;
          }
          if (args[0] === 'logs' && args[1] === 'stop') cleanup.push('stop');
          return output;
        },
        verifySessionLog: () => {
          cleanup.push('verify');
        }
      });
    } catch (error) {
      failure = error;
    }

    expect(cleanup).toEqual(['mark', 'stop', 'verify']);
    expect(failure).toBeInstanceOf(AggregateError);
    if (failure instanceof AggregateError) expect(failure.errors).toEqual([markerError]);
  });

  it('retains each terminal log cleanup failure while attempting every step', () => {
    const fixture = smokeTransportFixture();
    const markerError = new Error('end marker failed');
    const stopError = new Error('log stop failed');
    const verificationError = new Error('log read failed');
    let failure: unknown;
    try {
      runApkSanity({
        ...fixture.options,
        runAgentDeviceCommand: (args: string[]) => {
          const output = fixture.options.runAgentDeviceCommand(args);
          if (args[0] === 'logs' && args[1] === 'mark' && args[2] === 'wz-apk-sanity-end') throw markerError;
          if (args[0] === 'logs' && args[1] === 'stop') throw stopError;
          return output;
        },
        verifySessionLog: () => {
          throw verificationError;
        }
      });
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(AggregateError);
    if (failure instanceof AggregateError) expect(failure.errors).toEqual([markerError, stopError, verificationError]);
  });

  it('keeps normal and logged-out Replay journeys deterministic and isolated', () => {
    const deviceDir = path.join(rootDir, 'tests', 'device');
    const loggedOutDeviceDir = path.join(rootDir, 'tests', 'device-logged-out');
    const expected = [
      'feed-gesture-priority.ad',
      'feed-source-controls.ad',
      'library-return.ad',
      'more-readonly.ad',
      'notifications-readonly.ad',
      'search-multi-source.ad'
    ];
    expect(
      readdirSync(deviceDir)
        .filter((file) => file.endsWith('.ad'))
        .sort()
    ).toEqual(expected);
    expect(listReplayFiles(deviceDir).map((file) => path.basename(file))).toEqual(expected);
    expect(readdirSync(loggedOutDeviceDir).sort()).toEqual(['logged-out-readonly.ad']);
    expect(listReplayFiles(loggedOutDeviceDir).map((file) => path.basename(file))).toEqual(['logged-out-readonly.ad']);

    for (const replayPath of [
      ...expected.map((file) => path.join(deviceDir, file)),
      path.join(loggedOutDeviceDir, 'logged-out-readonly.ad')
    ]) {
      const replay = readFileSync(replayPath, 'utf8');
      expect(replay).toContain('context platform=android');
      expect(replay).toContain('context retries=0');
      expect(replay).toContain('open ${APP_ID} --relaunch');
      expect(replay).not.toMatch(/^close\s*$/m);
      expect(replay).not.toMatch(/@[a-z]\d+/i);
      expect(replay).not.toMatch(/\b(?:press|click|swipe|longpress)\s+\d+\s+\d+/);
      expect(replay).not.toMatch(/(?:清除登录|退出登录|清空历史|取消收藏|取消关注|删除回复|提交回复|保存 Key|签到)/);
      expect(replay).not.toMatch(/^\s*(?:uninstall|reinstall|settings reset|shutdown)\b/m);
    }
    expect(
      expected.reduce(
        (count, file) =>
          count +
          (readFileSync(path.join(deviceDir, file), 'utf8').match(/open \$\{APP_ID\} --relaunch/g)?.length || 0),
        0
      )
    ).toBe(6);
    const loggedOutReplay = readFileSync(path.join(loggedOutDeviceDir, 'logged-out-readonly.ad'), 'utf8');
    expect(loggedOutReplay.match(/open \$\{APP_ID\} --relaunch/g)).toHaveLength(2);
    expect(loggedOutReplay.match(/wait "text=\\"已登录 0\/3\\"/g)).toHaveLength(2);
    expect(loggedOutReplay).toContain('press label="刷新账号"');
    expect(loggedOutReplay).not.toContain('刷新账号状态');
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
    expect(loggedOutReplay).not.toContain('测试工具');
    expect(loggedOutReplay).toContain('press id="search-source-all"');
    expect(loggedOutReplay).toContain('fill id="search-query" codex');
    expect(loggedOutReplay.match(/press id="search-submit"/g)).toHaveLength(2);
    expect(loggedOutReplay).toContain('wait id="search-external-linuxdo" 10000');
    expect(loggedOutReplay).toContain('wait id="search-external-nodeseek" 10000');
    expect(loggedOutReplay).toContain('press id="search-source-yaohuo"\nwait label="关闭" 60000');
    expect(loggedOutReplay).toContain('press id="feed-source-yaohuo"');
    expect(loggedOutReplay.match(/press label="关闭"/g)).toHaveLength(3);
    expect(loggedOutReplay.match(/wait 8000/g)).toHaveLength(3);
    expect(loggedOutReplay).not.toContain('back --system');
    expect(loggedOutReplay).toContain('press id="main-tab-feed"');
    expect(loggedOutReplay.match(/press id="main-tab-feed"/g)).toHaveLength(1);
    expect(loggedOutReplay).not.toContain('wait label="检测登录"');
    expect(loggedOutReplay).not.toContain('wait label="刷新页面"');

    const feedSourceReplay = readFileSync(path.join(deviceDir, 'feed-source-controls.ad'), 'utf8').replace(
      /\r\n/g,
      '\n'
    );
    expect(feedSourceReplay).toContain(
      'wait "id=\\"feed-outcome-data-all-default\\" || id=\\"feed-outcome-empty-all-default\\" || id=\\"feed-outcome-partial-all-default\\" || id=\\"feed-outcome-error-all-default\\" || id=\\"feed-outcome-auth-all-default\\"" 60000'
    );
    for (const source of ['all', 'v2ex', 'linuxdo', 'nodeseek', 'yaohuo']) {
      expect(feedSourceReplay).toContain(`feed-source-${source}`);
    }
    expect(feedSourceReplay).not.toMatch(/feed-topic-first|topic-detail-loaded|scroll down|列表筛选/);

    const multiSourceSearchReplay = readFileSync(path.join(deviceDir, 'search-multi-source.ad'), 'utf8');
    expect(multiSourceSearchReplay).not.toContain('search-page-loaded-');
    expect(multiSourceSearchReplay).toContain('press label="清空搜索关键词"');
    expect(multiSourceSearchReplay).toContain('wait "label=\\"搜索最近记录 AI\\"" 10000');
    expect(multiSourceSearchReplay).not.toContain('press "label=\\"搜索最近记录 AI\\""');
    expect(multiSourceSearchReplay.match(/press id="search-submit"/g)).toHaveLength(1);
    expect(multiSourceSearchReplay).not.toMatch(
      /search-result-first|topic-detail-loaded|user-screen-loaded|back --system/
    );

    const moreReplay = readFileSync(path.join(deviceDir, 'more-readonly.ad'), 'utf8').replace(/\r\n/g, '\n');
    const notificationsReplay = readFileSync(path.join(deviceDir, 'notifications-readonly.ad'), 'utf8');
    const libraryReplay = readFileSync(path.join(deviceDir, 'library-return.ad'), 'utf8');
    expect(moreReplay).not.toContain('nodeseek-login-webview-settled');
    expect(moreReplay).not.toContain('wait label="刷新页面"');
    expect(moreReplay).not.toContain('nodeseek-login-webview-ready');
    expect(moreReplay).not.toMatch(/role=\\"(?:webview|image)\\"|label="新帖子"/);
    expect(moreReplay).not.toMatch(/查看等级|刷新等级|linuxdo-level-settled/);
    expect(moreReplay.match(/back --system/g)).toHaveLength(1);
    const defaultNodeSeekWait =
      'wait "id=\\"account-site-nodeseek\\" label=\\"NodeSeek，已登录，已选择\\" || id=\\"account-site-nodeseek\\" label=\\"NodeSeek，本次核对失败，可重试，已选择\\"" 60000';
    expect(moreReplay.indexOf(defaultNodeSeekWait)).toBeGreaterThan(-1);
    expect(moreReplay.indexOf(defaultNodeSeekWait)).toBeLessThan(moreReplay.indexOf('press id="account-site-'));
    expect(moreReplay).toContain(
      'press id="account-site-nodeseek"\npress label="站点设置"\nwait id="account-site-settings" 10000\nwait text="自动填入" 10000\nwait "label=\\"检测或重新登录\\" || label=\\"登录并填入\\"" 10000'
    );
    expect(moreReplay).toContain(
      'press id="account-site-linuxdo"\nwait "id=\\"account-site-linuxdo\\" label=\\"linux.do，已登录，已选择\\" || id=\\"account-site-linuxdo\\" label=\\"linux.do，本次核对失败，可重试，已选择\\"" 60000\nwait "text=\\"linux.do 等级\\"" 10000\npress label="站点设置"\nwait id="account-site-settings" 10000'
    );
    expect(moreReplay).toContain(
      'press id="account-site-yaohuo"\nwait "id=\\"account-site-yaohuo\\" label=\\"妖火，已登录，已选择\\" || id=\\"account-site-yaohuo\\" label=\\"妖火，本次核对失败，可重试，已选择\\"" 60000\npress label="站点设置"\nwait id="account-site-settings" 10000'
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
    expect(moreReplay).not.toMatch(/^find "(?:内容源|问题诊断|备份 \/ 恢复|外观)" click$/m);
    for (const label of ['V2EX', 'linux.do', 'NodeSeek', '妖火']) {
      expect(moreReplay).toContain(`wait "label=\\"${label} 内容源开关\\"" 10000`);
    }
    expect(moreReplay).toMatch(
      /scroll bottom\s+wait stable 500 10000\s+find "label=\\"展开外观\\"" click\s+wait label="收起外观" 10000\s+scroll down 0\.3\s+wait label="主题" 10000\s+wait id="appearance-interface-font-scale-slider" 10000\s+scroll down 0\.3\s+wait id="appearance-reading-font-scale-slider" 10000/
    );
    expect(notificationsReplay).toContain('press id="main-tab-notifications"');
    expect(libraryReplay).toContain('press "role=button label=\\"收藏\\""');
    for (const source of ['all', 'nodeseek', 'linuxdo', 'yaohuo']) {
      expect(notificationsReplay).toContain(`notification-source-${source}`);
      for (const outcome of ['data', 'empty', 'partial', 'error', 'auth']) {
        expect(notificationsReplay).toContain(`notification-outcome-${outcome}-${source}`);
      }
    }
    expect(notificationsReplay).not.toMatch(/全部标记为已读|全部已读|Android 消息通知/);
    expect(libraryReplay).toMatch(/library-favorites-ready[\s\S]*library-users-ready[\s\S]*library-history-ready/);
    expect(libraryReplay).not.toMatch(
      /library-user-first|library-history-first|topic-detail-loaded|user-screen-loaded/
    );
  });

  it('waits for the catalog-complete aggregate search outcome', () => {
    const loggedOutReplay = readFileSync(
      path.join(rootDir, 'tests', 'device-logged-out', 'logged-out-readonly.ad'),
      'utf8'
    );
    const multiSourceSearchReplay = readFileSync(
      path.join(rootDir, 'tests', 'device', 'search-multi-source.ad'),
      'utf8'
    );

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
      expect(commands.join('\n')).not.toMatch(/search-result-first|search-outcome-/);
    }
  });

  it('keeps transient account probe failures out of fixed Replay success requirements', () => {
    const moreReplay = readProjectFile('tests', 'device', 'more-readonly.ad');

    for (const [site, label] of [
      ['nodeseek', 'NodeSeek'],
      ['linuxdo', 'linux.do'],
      ['yaohuo', '妖火']
    ]) {
      const terminalSelector = `id=\\"account-site-${site}\\" label=\\"${label}，已登录，已选择\\" || id=\\"account-site-${site}\\" label=\\"${label}，本次核对失败，可重试，已选择\\"`;
      expect(moreReplay).toContain(`wait "${terminalSelector}" 60000`);
    }

    expect(moreReplay).not.toMatch(/(?:press|click|find)\b[^\r\n]*刷新账号状态/);
    expect(moreReplay).toContain('wait "label=\\"检测或重新登录\\" || label=\\"登录并填入\\"" 10000');
    expect(moreReplay).not.toMatch(/nodeseek-login-webview-settled|press label="检测或重新登录"|刷新页面/);
  });

  it('keeps dynamic LinuxDo level transport out of fixed Replay', () => {
    const moreReplay = readProjectFile('tests', 'device', 'more-readonly.ad').replace(/\r\n/g, '\n');

    expect(moreReplay).toContain(
      [
        'press id="account-site-linuxdo"',
        'wait "id=\\"account-site-linuxdo\\" label=\\"linux.do，已登录，已选择\\" || id=\\"account-site-linuxdo\\" label=\\"linux.do，本次核对失败，可重试，已选择\\"" 60000',
        'wait "text=\\"linux.do 等级\\"" 10000'
      ].join('\n')
    );
    expect(moreReplay).not.toMatch(/^(?:press|click|find)\b[^\r\n]*(?:查看等级|刷新等级)[^\r\n]*$/m);
    expect(moreReplay).not.toMatch(/linuxdo-level-settled|刷新等级/);
    expect(moreReplay).not.toMatch(/^(?:wait|sleep|delay)\s+\d+\s*$/m);
    expect(moreReplay).not.toContain('wait text="等级进度"');
  });

  it('keeps dynamic third-party success out of fixed Replay oracles', () => {
    const deviceDir = path.join(rootDir, 'tests', 'device');
    const replayFiles = [
      ...listReplayFiles(deviceDir),
      ...listReplayFiles(path.join(rootDir, 'tests', 'device-logged-out'))
    ];
    const forbidden = /search-result-first|user-screen-loaded|role=\\"image\\" label=\\"logo\\"|label="新帖子"/;

    for (const replayFile of replayFiles) {
      expect(readFileSync(replayFile, 'utf8')).not.toMatch(forbidden);
      // Native scrolling/navigation needs loaded Feed/Topic content; outcome replays also accept errors/empty data.
      if (path.basename(replayFile) !== 'feed-gesture-priority.ad') {
        expect(readFileSync(replayFile, 'utf8')).not.toMatch(/feed-topic-first|topic-detail-loaded/);
      }
    }

    const feedReplay = readProjectFile('tests', 'device', 'feed-source-controls.ad');
    const loggedOutReplay = readProjectFile('tests', 'device-logged-out', 'logged-out-readonly.ad');
    for (const replay of [feedReplay, loggedOutReplay]) {
      expect(replay).toContain('feed-outcome-data-all-default');
      expect(replay).toContain('feed-outcome-empty-all-default');
      expect(replay).toContain('feed-outcome-partial-all-default');
      expect(replay).toContain('feed-outcome-error-all-default');
      expect(replay).toContain('feed-outcome-auth-all-default');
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
      const replay = readProjectFile('tests', 'device', file);
      expect(replay).toContain(`wait id="main-tab-${tab}" 60000`);
      expect(replay).not.toMatch(/feed-list-ready-|feed-outcome-/);
    }
    expect(readProjectFile('scripts', 'smoke-android.mjs')).not.toContain('feed-list-ready-');
  });

  it('passes the isolated guest device and its own suite to the Replay runner through the logged-out entry', async () => {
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
      expect(resolve).toHaveBeenCalledExactlyOnceWith(device.name);
      expect(run).toHaveBeenCalledExactlyOnceWith({
        device,
        selectedDevice: device.id,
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
    let failure: unknown;

    try {
      await runReplayBatch(['first.ad', 'broken.ad', 'last.ad'], async (replayFile: string) => {
        attempted.push(replayFile);
        if (replayFile !== 'first.ad') {
          throw new Error(`${replayFile} failed`);
        }
      });
    } catch (error) {
      failure = error;
    }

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

  it.each(
    (['default', 'logged-out'] as const).flatMap((suite) =>
      (['success', 'selector-failure', 'cleanup-failure'] as const).map((outcome) => ({ suite, outcome }))
    )
  )(
    'runs $suite Replay without sensitive captures, recording or raw backend errors on $outcome',
    async ({ suite, outcome }) => {
      const directory = mkdtempSync(path.join(tmpdir(), 'wz-sensitive-replay-'));
      const apkPath = path.join(directory, 'candidate.apk');
      writeFileSync(apkPath, 'controlled APK');
      const artifacts = path.join(rootDir, 'tmp', 'agent-device');
      const files = new Map<string, string>();
      const canary = 'PRIVATE_PROXY_CANARY.invalid:38473';
      const sensitive =
        suite === 'logged-out'
          ? ['logged-out-readonly']
          : 'feed-gesture-priority,feed-source-controls,library-return,more-readonly,notifications-readonly,search-multi-source'.split(
              ','
            );
      const failureJourney = suite === 'logged-out' ? 'logged-out-readonly' : 'more-readonly';
      const testCalls: string[] = [];
      const atomicCalls: {
        args: string[];
        capture: unknown;
        echoCapture: unknown;
        inheritedCapture: boolean;
        timeout: number | undefined;
      }[] = [];
      const config = JSON.parse(readProjectFile('app.json')).expo;
      vi.resetModules();
      vi.doMock('node:fs', async (importOriginal) => {
        const actual = await importOriginal<typeof import('node:fs')>();
        return {
          ...actual,
          mkdirSync: (target: string, options?: Parameters<typeof mkdirSync>[1]) =>
            target.startsWith(artifacts) ? undefined : actual.mkdirSync(target, options),
          readFileSync: (target: string, encoding: BufferEncoding) =>
            files.get(target) ?? actual.readFileSync(target, encoding),
          writeFileSync: (target: string, data: string, options?: Parameters<typeof writeFileSync>[2]) => {
            if (target.startsWith(artifacts)) files.set(target, String(data));
            else actual.writeFileSync(target, data, options);
          }
        };
      });
      vi.doMock('node:child_process', () => ({
        spawnSync: (command: string, args: string[]) => {
          if (command === 'git') return { status: 0, stdout: args[0] === 'rev-parse' ? 'revision' : '' };
          if (command !== 'adb') throw new Error('Unexpected controlled command');
          if (args.includes('dumpsys'))
            return { status: 0, stdout: `versionCode=${config.android.versionCode}\nversionName=${config.version}\n` };
          if (args.includes('path')) return { status: 0, stdout: 'package:/data/app/controlled/base.apk\n' };
          if (args.includes('pull')) copyFileSync(apkPath, args[args.indexOf('pull') + 2]);
          return { status: args.includes('cat') ? 1 : 0, stdout: '' };
        }
      }));
      vi.doMock('../../scripts/agent-device-runtime.mjs', async (importOriginal) => ({
        ...(await importOriginal<typeof import('../../scripts/agent-device-runtime.mjs')>()),
        assertAgentDeviceVersion: () => '0.20.6',
        runAgentDevice: (
          args: string[],
          options?: { capture?: boolean; echoCapture?: boolean; env?: NodeJS.ProcessEnv; timeout?: number }
        ) => {
          if (args[0] === 'devices')
            return ok({
              devices: [{ id: 'controlled-device', name: 'Controlled device', platform: 'android', booted: true }]
            });
          if (args[0] === 'test') {
            testCalls.push(path.basename(args[1], '.ad'));
            return '';
          }
          atomicCalls.push({
            args,
            capture: options?.capture,
            echoCapture: options?.echoCapture,
            inheritedCapture: Object.hasOwn(options?.env || {}, 'AGENT_DEVICE_EXEC_TRACE'),
            timeout: options?.timeout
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
          ) {
            throw Object.assign(new Error(canary), {
              stdout: JSON.stringify({ success: false, error: { code: 'ELEMENT_NOT_FOUND', message: canary } })
            });
          }
          return JSON.stringify({ success: true, data: { targetEvidence: canary } });
        }
      }));
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      vi.stubEnv('AGENT_DEVICE_EXEC_TRACE', 'PRIVATE_TRACE_CANARY');
      if (suite === 'logged-out') {
        vi.stubEnv('WZ_ANDROID_LOGGED_OUT_DEVICE', 'Controlled device');
        vi.stubEnv('WZ_ANDROID_TEST_DEVICE', 'WZ Pixel API 35');
        vi.stubEnv('WZ_ANDROID_SMOKE_DEVICE', 'WZ Pixel API 35');
      }
      let failure: unknown;
      try {
        const { runDeviceReplay: controlledReplay } = await import('../../scripts/run-device-replay.mjs');
        try {
          await controlledReplay({
            apkPath,
            selectedDevice: 'Controlled device',
            device: { id: 'controlled-device', name: 'Controlled device' },
            ...(suite === 'logged-out' ? { replayDirectory: path.join(rootDir, 'tests', 'device-logged-out') } : {})
          });
        } catch (error) {
          failure = error;
        }
        expect(testCalls).toEqual([]);
        const executedSensitive =
          outcome === 'cleanup-failure' ? sensitive.slice(0, sensitive.indexOf(failureJourney) + 1) : sensitive;
        for (const name of executedSensitive) {
          const calls = atomicCalls.filter(({ args }) => args[args.indexOf('--session') + 1]?.endsWith(`-${name}`));
          expect(calls.length).toBeGreaterThan(2);
          expect(calls.at(-1)?.args[0]).toBe('close');
          expect(calls.every(({ capture, echoCapture }) => capture === true && echoCapture === false)).toBe(true);
          expect(calls.every(({ inheritedCapture }) => !inheritedCapture)).toBe(true);
          expect(calls.every(({ timeout }) => typeof timeout === 'number' && timeout > 0 && timeout <= 240000)).toBe(
            true
          );
          expect(calls.every(({ args }) => args.includes('--no-record') && args.includes('--json'))).toBe(true);
          expect(
            calls.every(
              ({ args }) => args.includes('--serial') && args[args.indexOf('--serial') + 1] === 'controlled-device'
            )
          ).toBe(true);
          expect(calls.every(({ args }) => files.get(args[args.indexOf('--config') + 1]) === '{}\n')).toBe(true);
          expect(
            calls.every(
              ({ args }) =>
                !args.some((arg) =>
                  ['test', 'replay', 'snapshot', 'screenshot', 'record', '--out', '--record-video'].includes(arg)
                )
            )
          ).toBe(true);
          expect(files.has(path.join(artifacts, `${name}.junit.xml`))).toBe(true);
        }
        expect([...files.keys()].some((file) => /\.(?:png|mp4)$|overflow|divergence/.test(file))).toBe(false);
        expect([...files.values()].join('\n')).not.toContain(canary);
        expect(String(failure)).not.toContain(canary);
        expect(failure instanceof AggregateError).toBe(outcome === 'selector-failure');
        if (outcome === 'cleanup-failure') expect((failure as Error).name).toBe('ReplayCleanupError');
        expect(files.get(path.join(artifacts, `${failureJourney}.junit.xml`))).toContain(
          `failures="${outcome === 'selector-failure' || outcome === 'cleanup-failure' ? 1 : 0}"`
        );
      } finally {
        log.mockRestore();
        vi.unstubAllEnvs();
        vi.doUnmock('node:fs');
        vi.doUnmock('node:child_process');
        vi.doUnmock('../../scripts/agent-device-runtime.mjs');
        vi.resetModules();
        rmSync(directory, { recursive: true, force: true });
      }
    }
  );

  const runSens = async (file: string, run: (a: string[], o?: { timeout?: number }) => string, extra?: string) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'wz-sens-'));
    const replayFile = extra === undefined ? path.join(rootDir, file) : path.join(dir, path.basename(file));
    if (extra !== undefined) writeFileSync(replayFile, `${readProjectFile(file)}${extra}\n`);
    const junitPath = path.join(dir, 'result.xml');
    try {
      const cfg = { replayFile, replaySession: 'c', deviceSerial: 'c', appPackage: 'com.wz.reader', artifactsDir: dir };
      const r = await runSensitiveReplay({ ...cfg, junitPath, runAgentDevice: run, cwd: rootDir });
      const code = (r.error as Error & { code?: string })?.code;
      const summary = JSON.parse(readFileSync(path.join(dir, 'result.json'), 'utf8'));
      const junit = readFileSync(junitPath, 'utf8');
      return { r, code, tuple: [code, r.panelState, r.verdict], junit, summary, files: readdirSync(dir) };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it('routes all 7 official sensitive replays and rejects non-allowlisted syntax', async () => {
    const devNames =
      'feed-gesture-priority,feed-source-controls,library-return,more-readonly,notifications-readonly,search-multi-source'.split(
        ','
      );
    const stepsOf = (f: string) => sensitiveReplayPlan(readProjectFile(f), 'com.wz.reader').steps;
    for (const f of [
      ...devNames.map((n) => `tests/device/${n}.ad`),
      'tests/device-logged-out/logged-out-readonly.ad'
    ]) {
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

  it.each([
    ['feed-source-controls', 5],
    ['feed-gesture-priority', 16],
    ['more-readonly', 5]
  ] as const)(
    'rechecks the covered assertion in %s at step %i after the panel closes itself',
    async (journey, step) => {
      const file = `tests/device/${journey}.ad`;
      const { steps } = sensitiveReplayPlan(readProjectFile(file), 'com.wz.reader');
      const target = steps[step - 1][1];
      let waits = 0;
      let visiblePolls = 0;
      const executedInputs: string[][] = [];
      const res = await runSens(file, (args) => {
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
      expect(res.tuple).toEqual([undefined, 'none', 'passed']);
      expect(res.summary.steps[step - 1].panelState).toBe('linuxdo-read-recovery-cleared');
      expect(res.junit).toContain('failures="0" skipped="0"');
      expect(waits).toBe(steps.filter(([command, selector]) => command === 'wait' && selector === target).length + 1);
      expect(executedInputs).toEqual(steps.filter(([command]) => ['press', 'gesture'].includes(command)));
    }
  );

  it('executes the original gesture once when a panel seen before dispatch closes itself', async () => {
    const file = 'tests/device/feed-gesture-priority.ad';
    const { steps } = sensitiveReplayPlan(readProjectFile(file), 'com.wz.reader');
    let panelReads = 0;
    let panelVisible = false;
    const gestures: string[][] = [];
    const res = await runSens(file, (args) => {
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
    expect(res.r.error).toBeUndefined();
    expect(gestures).toEqual(steps.filter(([command]) => command === 'gesture'));
  });

  it('fails the original assertion if it is still false after the panel closes', async () => {
    let checks = 0;
    let panelVisible = false;
    const result = await runSens('tests/device/search-multi-source.ad', ([command, predicate, selector]) => {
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
    expect(checks).toBe(2);
    expect(result.tuple).toEqual(['COMMAND_FAILED', 'linuxdo-read-recovery-cleared', '步骤未验完']);
  });

  it.each([
    [0, 30_000],
    [239_500, 500]
  ])(
    'bounds panel waiting after %i ms of the journey and leaves the covered input untouched',
    async (elapsed, budget) => {
      vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
      try {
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
      } finally {
        vi.useRealTimers();
      }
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

    const dir = mkdtempSync(path.join(tmpdir(), 'wz-ctrl-replay-'));
    const [apkPath, copiedDir, customDir, sharedDir] = ['candidate.apk', 'copied', 'custom', 'shared-out'].map((n) =>
      path.join(dir, n)
    );
    for (const d of [copiedDir, customDir]) mkdirSync(d, { recursive: true });
    writeFileSync(apkPath, 'controlled APK');
    const copiedLo = path.join(copiedDir, 'LOGGED-OUT-READONLY.AD');
    writeFileSync(copiedLo, readProjectFile('tests/device-logged-out/logged-out-readonly.ad'));
    writeFileSync(
      path.join(customDir, 'custom-ordinary.ad'),
      'context platform=android\nopen com.wz.reader --relaunch\nwait 1000\n'
    );
    expect(isLoggedOutReplay(copiedLo)).toBe(true);

    const { version, android } = JSON.parse(readProjectFile('app.json')).expo;
    const dev = (id: string, name: string) => ({ id, name, platform: 'android', booted: true });
    const [mainDev, guestDev, devB] = [
      dev('emulator-5554', 'WZ Pixel API 35'),
      dev('emulator-5556', 'WZ Logged Out API 35'),
      dev('emulator-5558', 'Device B')
    ];
    const [adbCalls, topWrites, subWrites] = [[] as string[][], [] as string[], [] as string[]];
    const defDir = path.join(rootDir, 'tmp', 'agent-device');
    const srDir = path.join(defDir, 'single-runs');
    let nestedDup: Promise<void> | undefined;
    let nestedOther: Promise<void> | undefined;
    let replayRef: typeof import('../../scripts/run-device-replay.mjs').runDeviceReplay | undefined;
    let triggerConcurrent = false;

    vi.resetModules();
    vi.doMock('node:fs', async (orig) => {
      const a = await orig<typeof import('node:fs')>();
      return {
        ...a,
        mkdirSync: (t: string, o?: Parameters<typeof mkdirSync>[1]) =>
          t.startsWith(srDir) ? undefined : a.mkdirSync(t, o),
        writeFileSync: (t: string, d: string, o?: Parameters<typeof writeFileSync>[2]) => {
          if (t.startsWith(srDir)) {
            subWrites.push(t);
            return;
          }
          if (t.startsWith(defDir)) topWrites.push(t);
          a.writeFileSync(t, d, o);
        }
      };
    });
    vi.doMock('node:child_process', () => ({
      spawnSync: (cmd: string, args: string[]) => {
        if (cmd === 'git') return { status: 0, stdout: args[0] === 'rev-parse' ? 'rev' : '' };
        if (cmd !== 'adb') throw new Error('Unexpected command');
        adbCalls.push(args);
        if (args.includes('dumpsys'))
          return { status: 0, stdout: `versionCode=${android.versionCode}\nversionName=${version}\n` };
        if (args.includes('path')) return { status: 0, stdout: 'package:/data/app/controlled/base.apk\n' };
        if (args.includes('pull')) copyFileSync(apkPath, args[args.indexOf('pull') + 2]);
        return { status: args.includes('cat') ? 1 : 0, stdout: '' };
      }
    }));
    vi.doMock('../../scripts/agent-device-runtime.mjs', async (orig) => ({
      ...(await orig<typeof import('../../scripts/agent-device-runtime.mjs')>()),
      assertAgentDeviceVersion: () => '0.20.6',
      runAgentDevice: (args: string[]) => {
        if (args[0] === 'devices') return ok({ devices: [mainDev, guestDev, devB] });
        if (args[0] === 'test') {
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
      }
    }));
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const { runDeviceReplay: replay } = await import('../../scripts/run-device-replay.mjs');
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
      expect(log).not.toHaveBeenCalledWith('DEVICE_REPLAY_PASS');

      const base = { apkPath, ...asMain, replayFile: 'tests/device/feed-gesture-priority.ad' };
      await expect(replay({ ...base, artifactsDir: 'tests/device' })).rejects.toThrow(
        'Replay 产物目录必须位于被忽略的'
      );
      await replay(base);
      expect([topWrites, subWrites.some((f) => f.endsWith('feed-gesture-priority.junit.xml'))]).toEqual([[], true]);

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
    } finally {
      log.mockRestore();
      vi.unstubAllEnvs();
      vi.doUnmock('node:fs');
      vi.doUnmock('node:child_process');
      vi.doUnmock('../../scripts/agent-device-runtime.mjs');
      vi.resetModules();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preserves the authored sensitive selectors, ordering and timeout without accepting arbitrary error codes', () => {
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
    expect(loggedOut.steps).not.toContainEqual(['press', 'label="展开账号中心"']);
    expect(loggedOut.steps).not.toContainEqual(['press', 'label="收起账号中心"']);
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

  it('bounds atomic waits by the remaining journey deadline and closes once without retrying', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'wz-sensitive-deadline-'));
    const replayFile = path.join(directory, 'more-readonly.ad');
    let now = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    const run = vi.fn((args: string[]) => {
      if (args[0] === 'open') now = 239990;
      if (args[0] === 'wait') {
        expect(args[2]).toBe('10');
        now = 240001;
        return JSON.stringify({ success: false, error: { code: 'TIMEOUT' } });
      }
      return JSON.stringify({ success: true });
    });
    try {
      writeFileSync(replayFile, readProjectFile('tests/device/more-readonly.ad'));
      const result = await runSensitiveReplay({
        replayFile,
        replaySession: 'controlled',
        deviceSerial: 'controlled-device',
        appPackage: 'com.wz.reader',
        artifactsDir: directory,
        junitPath: path.join(directory, 'result.xml'),
        runAgentDevice: run,
        cwd: rootDir
      });
      expect(result.error?.message).toContain('TIMEOUT');
      expect(run.mock.calls.map(([args]) => args[0])).toEqual(['open', 'wait', 'close']);
      expect(readFileSync(path.join(directory, 'result.xml'), 'utf8')).toContain('unreached step 3');
    } finally {
      clock.mockRestore();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each([
    { outcome: 'a confirmed account after 64 seconds', elapsed: 165_000, terminalAfter: 64_000, error: null },
    { outcome: 'a confirmed account after the deadline', elapsed: 181_000, terminalAfter: 64_000, error: 'TIMEOUT' },
    { outcome: 'an account that stays unknown', elapsed: 165_000, terminalAfter: Infinity, error: 'TIMEOUT' }
  ])('spends the remaining logged-out journey budget on $outcome', async ({ elapsed, terminalAfter, error }) => {
    const directory = mkdtempSync(path.join(tmpdir(), 'wz-sensitive-account-'));
    const junitPath = path.join(directory, 'result.xml');
    let now = 0;
    let refreshing = false;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    const run = vi.fn((args: string[]) => {
      if (args[0] === 'is' && args[1] === 'visible') return ok({ pass: false });
      if (args[0] === 'press' && args[1] === 'label="刷新账号"') {
        now = elapsed;
        refreshing = true;
      } else if (refreshing && args[0] === 'wait') {
        refreshing = false;
        const allowed = Number(args[2]);
        now += Math.min(terminalAfter, allowed);
        if (args[1] !== loggedOutNodeSeekTerminal || terminalAfter > allowed)
          return JSON.stringify({ success: false, error: { code: 'TIMEOUT' } });
      }
      return JSON.stringify({ success: true });
    });
    try {
      const result = await runSensitiveReplay({
        replayFile: path.join(rootDir, 'tests/device-logged-out/logged-out-readonly.ad'),
        replaySession: 'controlled',
        deviceSerial: 'controlled-device',
        appPackage: 'com.wz.reader',
        artifactsDir: directory,
        junitPath,
        runAgentDevice: run,
        cwd: rootDir
      });
      const commands = run.mock.calls.map(([args]) => args).filter(([command]) => command !== 'is');
      const refresh = commands.findIndex(
        ([command, selector]) => command === 'press' && selector === 'label="刷新账号"'
      );
      expect(refresh).toBeGreaterThanOrEqual(0);
      expect(commands[refresh + 1].slice(0, 3)).toEqual(['wait', loggedOutNodeSeekTerminal, String(240_000 - elapsed)]);
      expect(now).toBe(error ? 240_000 : elapsed + terminalAfter);
      const xml = readFileSync(junitPath, 'utf8');
      if (error) {
        expect(result.error?.message).toContain(error);
        expect(commands.slice(refresh + 2).map(([command]) => command)).toEqual(['close']);
        expect(xml).toContain('<testcase name="unreached step 11"><skipped/></testcase>');
      } else {
        expect(result.error).toBeUndefined();
        expect(commands[refresh + 2].slice(0, 2)).toEqual(['press', 'id="account-site-linuxdo"']);
        expect(xml).toContain('failures="0" skipped="0"');
      }
    } finally {
      clock.mockRestore();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('bounds the fixed logged-out delay by the remaining deadline without changing its command shape', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'wz-sensitive-delay-'));
    const replayFile = path.join(directory, 'logged-out-readonly.ad');
    let now = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    const run = vi.fn((args: string[]) => {
      if (args[0] === 'open') now = 239990;
      if (args[0] === 'wait') {
        expect(args.slice(0, 2)).toEqual(['wait', '10']);
        now = 240001;
      }
      return JSON.stringify({ success: true });
    });
    try {
      writeFileSync(
        replayFile,
        'context platform=android\ncontext timeout=240000\ncontext retries=0\nenv APP_ID=com.wz.reader\n' +
          'open ${APP_ID} --relaunch\nwait 8000\nkeyboard dismiss\n'
      );
      const result = await runSensitiveReplay({
        replayFile,
        replaySession: 'controlled',
        deviceSerial: 'controlled-device',
        appPackage: 'com.wz.reader',
        artifactsDir: directory,
        junitPath: path.join(directory, 'result.xml'),
        runAgentDevice: run,
        cwd: rootDir
      });
      expect(result.error?.message).toContain('TIMEOUT');
      expect(run.mock.calls.map(([args]) => args[0])).toEqual(['open', 'wait', 'close']);
    } finally {
      clock.mockRestore();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('stops before the next Replay when cleanup cannot restore isolation', async () => {
    const attempted: string[] = [];
    let failure: unknown;

    try {
      await runReplayBatch(['first.ad', 'cleanup-broken.ad', 'must-not-run.ad'], async (replayFile: string) => {
        attempted.push(replayFile);
        if (replayFile === 'cleanup-broken.ad') {
          throw new ReplayCleanupError(replayFile, new Error('recorder still running'));
        }
      });
    } catch (error) {
      failure = error;
    }

    expect(attempted).toEqual(['first.ad', 'cleanup-broken.ad']);
    expect(failure).toBeInstanceOf(ReplayCleanupError);
    expect((failure as Error).message).toContain('cleanup-broken.ad');
  });

  it.each([undefined, null, false, 0, '', new Error('controlled Replay failure')])(
    'retains Replay failure %s and stops on every recording cleanup failure',
    async (thrown) => {
      const directory = mkdtempSync(path.join(tmpdir(), 'wz-replay-outcome-'));
      const apkPath = path.join(directory, 'candidate.apk');
      const replayDirectory = path.join(directory, 'replays');
      const prefix = path.basename(directory);
      const names = [`${prefix}-first`, `${prefix}-last`];
      mkdirSync(replayDirectory);
      writeFileSync(apkPath, 'controlled APK identity');
      for (const name of names)
        writeFileSync(path.join(replayDirectory, `${name}.ad`), 'context timeout=1000\nwait 1\n');
      const config = JSON.parse(readProjectFile('app.json')).expo;
      let activeSession: string | undefined;
      const attempted: string[] = [];
      const stops: string[] = [];
      let scenario: 'body' | 'cleanup' | 'both' | 'success' = 'success';
      const cleanupError = new Error('controlled recording stop failure');
      vi.resetModules();
      vi.doMock('node:child_process', () => ({
        spawnSync: (command: string, args: string[]) => {
          if (command === 'git') return { status: 0, stdout: args[0] === 'rev-parse' ? 'revision' : '' };
          if (command !== 'adb') throw new Error(`Unexpected command: ${command}`);
          if (args.includes('dumpsys')) {
            return { status: 0, stdout: `versionCode=${config.android.versionCode}\nversionName=${config.version}\n` };
          }
          if (args.includes('path')) return { status: 0, stdout: 'package:/data/app/controlled/base.apk\n' };
          if (args.includes('pull')) {
            copyFileSync(apkPath, args[args.indexOf('pull') + 2]);
            return { status: 0, stdout: '' };
          }
          if (args.includes('cat')) {
            return activeSession && args[args.length - 1].startsWith('/sdcard/')
              ? {
                  status: 0,
                  stdout: JSON.stringify({
                    version: 1,
                    deviceId: 'controlled-device',
                    sessionName: `${activeSession}:test:1`,
                    recordingId: 'controlled-recording',
                    current: { remotePath: '/sdcard/agent-device-recording-123.mp4' }
                  })
                }
              : { status: 1, stdout: '' };
          }
          if (args.includes('ps') || args.includes('ls')) return { status: 0, stdout: '' };
          throw new Error(`Unexpected adb command: ${args.join(' ')}`);
        }
      }));
      vi.doMock('../../scripts/agent-device-runtime.mjs', async (importOriginal) => ({
        ...(await importOriginal<typeof import('../../scripts/agent-device-runtime.mjs')>()),
        assertAgentDeviceVersion: () => '0.20.6',
        runAgentDevice: (args: string[]) => {
          if (args[0] === 'devices')
            return ok({
              devices: [{ id: 'controlled-device', name: 'Controlled device', platform: 'android', booted: true }]
            });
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
        }
      }));
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      try {
        const { runDeviceReplay: runControlledReplay, ReplayCleanupError: CleanupError } =
          await import('../../scripts/run-device-replay.mjs');
        for (const current of ['body', 'cleanup', 'both', 'success'] as const) {
          scenario = current;
          activeSession = undefined;
          attempted.length = 0;
          stops.length = 0;
          let result: { kind: 'passed' } | { kind: 'failed'; error: unknown } = { kind: 'passed' };
          try {
            await runControlledReplay({
              apkPath,
              selectedDevice: 'Controlled device',
              device: { id: 'controlled-device', name: 'Controlled device' },
              replayDirectory
            });
          } catch (error) {
            result = { kind: 'failed', error };
          }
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
      } finally {
        log.mockRestore();
        vi.doUnmock('node:child_process');
        vi.doUnmock('../../scripts/agent-device-runtime.mjs');
        vi.resetModules();
        rmSync(directory, { recursive: true, force: true });
        for (const name of names) {
          rmSync(path.join(rootDir, 'tmp', 'agent-device', name), { recursive: true, force: true });
          rmSync(path.join(rootDir, 'tmp', 'agent-device', `${name}.junit.xml`), { force: true });
        }
      }
    }
  );

  it('requires explicit APK identity and writes Replay evidence only below ignored tmp', () => {
    const packageJson = JSON.parse(readProjectFile('package.json'));
    const replayScript = readProjectFile('scripts', 'run-device-replay.mjs');

    expect(packageJson.scripts['test:device']).toBe('node scripts/run-device-replay.mjs');
    expect(replayScript).toContain('WZ_ANDROID_TEST_APK');
    expect(replayScript).toContain("['-s', deviceId, 'shell', 'pm', 'path', appPackage]");
    expect(replayScript).toContain("['-s', deviceId, 'pull', installedApkPath, localInstalledApk]");
    expect(replayScript).toContain('expectedSha256 !== installedSha256');
    expect(replayScript).toContain("path.join(rootDir, 'tmp', 'agent-device')");
    expect(replayScript).toContain('for (const replayFile of replayFiles)');
    expect(replayScript).toMatch(/'test',\s*replayFile/);
    expect(replayScript).toMatch(/'--retries',\s*'0'/);
    expect(replayScript).toMatch(/'--reporter',\s*`junit:\$\{junitPath\}`/);
    expect(replayScript).toMatch(/'--session',\s*replaySession/);
    expect(replayScript).toContain('assertNoExistingAgentDeviceRecording(device.id)');
    expect(replayScript).toContain('androidRecordingScratchPaths(device.id)');
    expect(replayScript).toContain('recoverOwnedReplayRecording(device, replaySession)');
    expect(replayScript).toMatch(/'record',\s*'stop'/);
    expect(replayScript).not.toContain('closeDefaultReplaySession');
    expect(replayScript).not.toContain("'shell', 'kill'");
    expect(replayScript).not.toContain('rm -f /sdcard/agent-device-recording-');
    expect(replayScript).not.toContain('stopNewLocalAgentDeviceDaemons');
    expect(replayScript).toContain("console.log('DEVICE_REPLAY_PASS');");
  });

  it('initializes diagnostic logging before importing and registering the app', () => {
    const entry = readProjectFile('index.ts');

    const bootstrapImport = "import '@/platform/diagnostics/diagnosticBootstrap';";
    const bootstrap = readProjectFile('src', 'platform', 'diagnostics', 'diagnosticBootstrap.ts');
    const bootstrapCalls = (source: string) => {
      const calls: string[] = [];
      const execute = (input: string) => {
        const code = ts.transpileModule(input, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
        runInNewContext(code, {
          exports: {},
          require: (name: string) => {
            if (name.endsWith('/diagnosticBootstrap')) {
              execute(bootstrap);
              return {};
            }
            if (name === './App') {
              calls.push('app-import');
              return {};
            }
            if (name === 'expo') return { registerRootComponent: () => calls.push('register') };
            if (name.endsWith('/diagnosticFileStore'))
              return { initializeDiagnosticFileLogging: () => calls.push('diagnostics') };
            if (name.endsWith('/startupTiming'))
              return {
                setStartupTimingRecorder: () => calls.push('timing-installed'),
                recordStartupPhase: (phase: string) => calls.push(phase)
              };
            if (name.endsWith('/notificationSystem'))
              return { installMessageNotificationHandler: () => calls.push('notifications') };
            return {};
          }
        });
      };
      execute(source);
      return calls;
    };
    const expected = ['diagnostics', 'timing-installed', 'js-entry', 'app-import', 'notifications', 'register'];
    expect(bootstrapCalls(entry)).toEqual(expected);
    expect(bootstrapCalls(entry.replace(bootstrapImport, ''))).not.toEqual(expected);
    expect(
      bootstrapCalls(
        entry
          .replace(bootstrapImport, '')
          .replace("import App from './App';", `import App from './App'; ${bootstrapImport}`)
      )
    ).not.toEqual(expected);
  });
});
