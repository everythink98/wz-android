import { checkAndroidArtifact, withCandidate } from './android-artifact.mjs';
import { requireSmokeReplays } from './replay-selection.mjs';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { projectRootFromScript, readAndroidAppConfig, runAdbCommand } from './adb-runtime.mjs';
import { assertAgentDeviceVersion, runAgentDevice, selectedDeviceName } from './agent-device-runtime.mjs';
import { inspectDeviceApk, installDeviceApk } from './device-apk-install.mjs';
import { sharedSmokeApkPath } from './release-environment.mjs';
import { matchingAndroidDevices, parseAgentDeviceList, runDeviceReplay } from './run-device-replay.mjs';

const rootDir = projectRootFromScript(import.meta.url);
const targetVersion = readAndroidAppConfig(rootDir);
const { appPackage } = targetVersion;

/** @typedef {{ kind: 'none' } | { kind: 'failed', error: unknown }} SmokeFailure */

const runtimeFailurePatterns = [
  ['Android 崩溃', /FATAL EXCEPTION|AndroidRuntime[^\n]*FATAL|keeps stopping|has stopped/i],
  ['Android ANR', /ANR in com\.wz\.reader|Application Not Responding(?:: com\.wz\.reader)?/i],
  [
    'React Native RedBox',
    /\bRedBox\b|Unhandled JS Exception|com\.facebook\.react\.common\.JavascriptException|Log \d+ of \d+/i
  ]
];

export function parseBootedAndroidDevice(output) {
  let device;
  try {
    device = JSON.parse(output)?.data;
  } catch {
    // The fail-closed error below intentionally omits raw CLI output.
  }
  if (
    device?.platform !== 'android' ||
    device?.booted !== true ||
    typeof device?.id !== 'string' ||
    typeof device?.device !== 'string'
  ) {
    throw new Error('agent-device boot 未返回可信的 Android 设备身份。');
  }
  return { ...device, name: device.device };
}

function assertNoRuntimeFailure(output, source) {
  const failure = runtimeFailurePatterns.find(([, pattern]) => pattern.test(output));
  if (failure) {
    throw new Error(`${source} 检测到${failure[0]}`);
  }
}

function waitFor(smokeSession, selector, timeout, runAgentDeviceCommand) {
  runAgentDeviceCommand(['wait', selector, String(timeout), '--session', smokeSession, '--platform', 'android'], {
    timeout: timeout + 10000,
    cwd: rootDir
  });
}

function appLogPath(output) {
  return output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => /app\.log$/i.test(line));
}

function verifyLogWindow(smokeSession, runAgentDeviceCommand) {
  const output = runAgentDeviceCommand(['logs', 'path', '--session', smokeSession, '--platform', 'android'], {
    capture: true,
    cwd: rootDir
  });
  const logPath = appLogPath(output);
  if (!logPath || !existsSync(logPath)) {
    throw new Error('agent-device 未返回可读取的 App 日志路径。');
  }
  assertNoRuntimeFailure(readFileSync(logPath, 'utf8'), 'App 日志');
}

function runAdb(args, { allowFailure = false } = {}) {
  return runAdbCommand(args, { cwd: rootDir, allowFailure, maxBuffer: 16 * 1024 * 1024 });
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function logcatProcessId(line) {
  return line.match(/^\S+\s+\S+\s+(\d+)\s+\d+\s+[A-Z]\s+/)?.[1];
}

function androidPackageLogWindow(output, packageName, marker, currentPids = '') {
  const lines = String(output).split(/\r?\n/);
  const markerIndex = lines.findIndex((line) => line.includes(marker));
  if (markerIndex < 0) {
    throw new Error('首次启动日志 marker 已从 logcat 窗口丢失，无法形成 APK_SANITY 证据。');
  }
  const windowLines = lines.slice(markerIndex + 1);
  const packagePattern = escapeRegex(packageName);
  const startProcessPattern = new RegExp(`\\bStart proc\\s+(\\d+):${packagePattern}(?:\\b|:)`);
  const crashProcessPattern = new RegExp(`\\bProcess:\\s*${packagePattern}(?::[^,\\s]+)?\\s*,\\s*PID:\\s*(\\d+)`);
  const packagePids = new Set(String(currentPids).match(/\b\d+\b/g) || []);
  for (const line of windowLines) {
    const processId = startProcessPattern.exec(line)?.[1] || crashProcessPattern.exec(line)?.[1];
    if (processId) {
      packagePids.add(processId);
    }
  }
  return windowLines
    .filter((line) => {
      const processId = logcatProcessId(line);
      return line.includes(packageName) || Boolean(processId && packagePids.has(processId));
    })
    .join('\n');
}

function verifyFirstLaunchLogWindow(deviceId, marker, logcatStart, runAdbCommand = runAdb) {
  const currentPids = runAdbCommand(['-s', deviceId, 'shell', 'pidof', appPackage], { allowFailure: true });
  const output = runAdbCommand(['-s', deviceId, 'logcat', '-d', '-v', 'threadtime', '-T', logcatStart]);
  assertNoRuntimeFailure(androidPackageLogWindow(output, appPackage, marker, currentPids), 'APK 首次启动日志');
}

export function resolveSmokeApkPath(value, project = rootDir) {
  const apkPath = value ? path.resolve(project, value) : sharedSmokeApkPath(project);
  if (path.extname(apkPath).toLowerCase() !== '.apk' || !existsSync(apkPath)) {
    throw new Error(`未找到待 Smoke 的 APK：${apkPath}`);
  }
  return apkPath;
}

export function withSmokeSession(
  { selectedDevice, runAdbCommand = runAdb, runAgentDeviceCommand = runAgentDevice },
  action
) {
  const configuredDevice = selectedDeviceName(selectedDevice);
  const smokeSession = `wz-apk-sanity-${randomUUID()}`;
  const configuredSerial = /^emulator-\d+$/.test(configuredDevice) ? configuredDevice : null;
  let deviceName = configuredDevice;
  let expectedSerial = configuredSerial;
  if (configuredSerial) {
    let avdOutput = '';
    try {
      avdOutput = runAdbCommand(['-s', configuredSerial, 'emu', 'avd', 'name']);
    } catch {
      // The fail-closed error below intentionally omits raw ADB output.
    }
    const [avdName = ''] = String(avdOutput).trim().split(/\r?\n/, 1);
    if (!avdName || avdName === 'OK' || avdName.startsWith('KO:')) {
      throw new Error(`BLOCKED_BY_ENV：无法将 Android emulator ID ${configuredDevice} 解析为 AVD 名，未启动 Smoke。`);
    }
    deviceName = avdName;
  } else {
    const inventory = runAgentDeviceCommand(['devices', '--platform', 'android', '--json'], {
      capture: true,
      cwd: rootDir,
      echoCapture: false
    });
    const matches = matchingAndroidDevices(parseAgentDeviceList(inventory), configuredDevice);
    if (matches.length !== 1) {
      throw new Error(`BLOCKED_BY_ENV：无法唯一匹配 Android Smoke 设备 ${configuredDevice}，未启动 Smoke。`);
    }
    if (matches[0].booted) expectedSerial = matches[0].id;
  }
  const bootOutput = runAgentDeviceCommand(
    ['boot', '--session', smokeSession, '--platform', 'android', '--device', deviceName, '--json'],
    { capture: true, cwd: rootDir }
  );
  /** @type {SmokeFailure} */
  let failure = { kind: 'none' };
  try {
    const device = parseBootedAndroidDevice(bootOutput);
    if (expectedSerial && device.id !== expectedSerial) {
      throw new Error(`BLOCKED_BY_ENV：启动回执序列与指定的 ${expectedSerial} 不一致，已停止 Smoke。`);
    }
    if (!expectedSerial && matchingAndroidDevices([device], configuredDevice).length === 0) {
      throw new Error(`BLOCKED_BY_ENV：启动回执设备名与指定的 ${configuredDevice} 不一致，已停止 Smoke。`);
    }
    return action(device, smokeSession);
  } catch (error) {
    failure = { kind: 'failed', error };
    throw error;
  } finally {
    try {
      runAgentDeviceCommand(['close', '--session', smokeSession, '--platform', 'android'], { cwd: rootDir });
    } catch (closeError) {
      if (failure.kind === 'failed') {
        throw new AggregateError([failure.error, closeError], 'Android Smoke session 清理失败');
      }
      throw closeError;
    }
  }
}

export function runApkSanity({
  apkPath,
  candidateSha256 = '',
  device,
  smokeSession,
  marker = `wz-apk-sanity-first-launch-${process.pid}-${Date.now()}`,
  runAdbCommand = runAdb,
  runAgentDeviceCommand = runAgentDevice,
  inspectApk = inspectDeviceApk,
  verifySessionLog
}) {
  installDeviceApk({
    adb: (...args) => runAdbCommand(['-s', device.id, ...args]),
    pkg: appPackage,
    targetVersion,
    apk: apkPath,
    candidateSha256,
    inspectApk
  });

  const logcatStart = runAdbCommand(['-s', device.id, 'shell', 'date', '+%s.%3N']).trim();
  if (!/^\d+\.\d+$/.test(logcatStart)) {
    throw new Error('无法读取设备 logcat 起始时间，未执行首次启动。');
  }
  runAdbCommand(['-s', device.id, 'shell', 'log', '-p', 'i', '-t', 'WZ_APK_SANITY', marker]);
  let logging = false;
  const errors = [];
  try {
    runAgentDeviceCommand(
      ['open', appPackage, '--session', smokeSession, '--platform', 'android', '--serial', device.id],
      { cwd: rootDir }
    );
    runAgentDeviceCommand(['logs', 'clear', '--restart', '--session', smokeSession, '--platform', 'android'], {
      cwd: rootDir
    });
    logging = true;
    runAgentDeviceCommand(['logs', 'mark', 'wz-apk-sanity-start', '--session', smokeSession, '--platform', 'android'], {
      cwd: rootDir
    });
    runAgentDeviceCommand(['open', appPackage, '--session', smokeSession, '--platform', 'android', '--relaunch'], {
      cwd: rootDir
    });
    waitFor(smokeSession, 'id="main-tab-feed"', 60_000, runAgentDeviceCommand);
    const appState = runAgentDeviceCommand(
      ['appstate', '--session', smokeSession, '--platform', 'android', '--serial', device.id, '--json'],
      {
        capture: true,
        cwd: rootDir,
        echoCapture: false
      }
    );
    if (JSON.parse(appState)?.data?.package !== appPackage) {
      throw new Error(`APK 启动后前台包名不是 ${appPackage}。`);
    }
  } catch (error) {
    errors.push(error);
  } finally {
    try {
      verifyFirstLaunchLogWindow(device.id, marker, logcatStart, runAdbCommand);
    } catch (error) {
      errors.push(error);
    }
    if (logging) {
      for (const cleanup of [
        () =>
          runAgentDeviceCommand(
            ['logs', 'mark', 'wz-apk-sanity-end', '--session', smokeSession, '--platform', 'android'],
            { cwd: rootDir }
          ),
        () =>
          runAgentDeviceCommand(['logs', 'stop', '--session', smokeSession, '--platform', 'android'], { cwd: rootDir }),
        verifySessionLog || (() => verifyLogWindow(smokeSession, runAgentDeviceCommand))
      ]) {
        try {
          cleanup();
        } catch (error) {
          errors.push(error);
        }
      }
    }
  }

  if (errors.length) {
    throw new AggregateError(errors, 'APK_SANITY 失败');
  }
}

export function smokeSelection(args = process.argv.slice(2)) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { 'replay-directory': { type: 'string' }, historical: { type: 'boolean' } }
  });
  if (positionals.length > 1) throw new Error('Smoke 仅接受一个 APK');
  const { replayDirectory, replayFiles } = requireSmokeReplays(rootDir, values['replay-directory']);
  return { apk: positionals[0], replayDirectory, replayFiles, historical: values.historical };
}

export async function runSmokeChecks(
  { apkPath, selectedDevice, build, replayDirectory, historical },
  { session = withSmokeSession, sanity = runApkSanity, replay = runDeviceReplay } = {}
) {
  const smokeDevice = session({ selectedDevice }, (device, smokeSession) => {
    withCandidate(rootDir, apkPath, build.sha256, (candidate) =>
      sanity({ apkPath: candidate, device, smokeSession, candidateSha256: build.sha256 })
    );
    return device;
  });
  console.log('APK_SANITY');
  await replay({ historical, apkPath, selectedDevice, device: smokeDevice, replayDirectory });
}
async function main() {
  const values = smokeSelection();
  const apkPath = resolveSmokeApkPath(values.apk);
  const build = checkAndroidArtifact(rootDir, apkPath, { historical: values.historical });
  console.log(`[smoke:android] ${build.scope} ${build.purpose} ${build.buildId}`);
  const selectedDevice = selectedDeviceName(process.env.WZ_ANDROID_SMOKE_DEVICE || process.env.WZ_ANDROID_TEST_DEVICE);
  assertAgentDeviceVersion(rootDir);
  runAgentDevice(['doctor', '--platform', 'android'], { cwd: os.tmpdir() });
  await runSmokeChecks({ ...values, apkPath, selectedDevice, build });
  console.log(`[smoke:android] PASS scope=${build.scope} install + startup + device replay`);
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
