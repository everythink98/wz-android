import { evidence, evidenceKey } from './verification-evidence.mjs';
import { unsignedReleaseChildEnv } from './release-environment.mjs';
import { spawnSync } from 'node:child_process';
import { apkDigest, checkAndroidArtifact } from './android-artifact.mjs';
import { guestReplayDirectory, isWithinCanonicalDirectory, selectReplayFiles } from './replay-selection.mjs';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { parseAndroidPackageInfo, projectRootFromScript, readAndroidAppConfig, runAdbCommand } from './adb-runtime.mjs';
import { readInstalledDeviceApk, recheckInstalledDeviceApk } from './device-apk-install.mjs';
import {
  assertAgentDeviceVersion,
  assertCompleteDeviceReplay,
  deviceBlockCode,
  runAgentDevice,
  selectedDeviceName
} from './agent-device-runtime.mjs';
import { runProofCleanup } from './proof-cleanup.mjs';
import { isSensitiveReplay, runSensitiveReplay } from './sensitive-replay.mjs';

const rootDir = projectRootFromScript(import.meta.url);
const {
  appPackage,
  versionName: expectedVersionName,
  versionCode: expectedVersionCode
} = readAndroidAppConfig(rootDir);

export function parseAgentDeviceList(output) {
  const parsed = JSON.parse(output);
  return Array.isArray(parsed?.data?.devices) ? parsed.data.devices : [];
}

function runAdb(args) {
  return runAdbCommand(args, { cwd: rootDir });
}

function hasAgentDeviceRecorder(deviceId) {
  const output = runAdb(['-s', deviceId, 'shell', 'ps', '-A', '-o', 'pid=,args=']);
  const recorder = /^\d+\s+.*\bscreenrecord\b.*\/(?:sdcard|data\/local\/tmp)\/agent-device-recording-\d+\.mp4(?:\s|$)/;
  return String(output)
    .split(/\r?\n/)
    .some((line) => recorder.test(line.trim()));
}

const androidRecordingScratchRoots = ['/sdcard', '/data/local/tmp'];
const androidRecordingManifestPaths = androidRecordingScratchRoots.map(
  (root) => `${root}/agent-device-recording-active.json`
);
export function parseAndroidRecordingScratchPaths(output, root) {
  if (!androidRecordingScratchRoots.includes(root)) {
    throw new Error(`不受支持的录屏 scratch 根目录：${root}`);
  }
  return String(output)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((name) => /^(?:agent-device-recording-\d+\.mp4|agent-device-recording-active\.json(?:\.tmp)?)$/.test(name))
    .map((name) => `${root}/${name}`);
}

function androidRecordingScratchPaths(deviceId) {
  return androidRecordingScratchRoots.flatMap((root) =>
    parseAndroidRecordingScratchPaths(runAdb(['-s', deviceId, 'shell', 'ls', '-1', root]), root)
  );
}

function readAndroidRecordingManifests(deviceId) {
  return androidRecordingManifestPaths.flatMap((manifestPath) => {
    const result = spawnSync('adb', ['-s', deviceId, 'shell', 'cat', manifestPath], {
      env: unsignedReleaseChildEnv(process.env, {}),
      cwd: rootDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    });
    if (result.error) {
      throw new Error(`adb 启动失败：${result.error.message}`);
    }
    return result.status === 0 && String(result.stdout || '').trim()
      ? [{ manifestPath, text: String(result.stdout).trim() }]
      : [];
  });
}

function isAndroidRecordingPath(value) {
  return typeof value === 'string' && /^\/(?:sdcard|data\/local\/tmp)\/agent-device-recording-\d+\.mp4$/.test(value);
}

export function replayRecordingRecoverySession(manifestText, deviceId, replaySession) {
  try {
    const manifest = JSON.parse(manifestText);
    const paths = [
      manifest?.current?.remotePath,
      manifest?.pending?.remotePath,
      ...(Array.isArray(manifest?.chunks) ? manifest.chunks.map((chunk) => chunk?.remotePath) : [])
    ].filter((value) => value !== undefined);
    if (
      manifest?.version !== 1 ||
      manifest?.deviceId !== deviceId ||
      typeof manifest?.sessionName !== 'string' ||
      !manifest.sessionName.startsWith(`${replaySession}:test:`) ||
      typeof manifest?.recordingId !== 'string' ||
      paths.length === 0 ||
      paths.some((recordingPath) => !isAndroidRecordingPath(recordingPath))
    ) {
      return undefined;
    }
    return manifest.sessionName;
  } catch {
    return undefined;
  }
}

function assertNoExistingAgentDeviceRecording(deviceId) {
  if (
    readAndroidRecordingManifests(deviceId).length > 0 ||
    hasAgentDeviceRecorder(deviceId) ||
    androidRecordingScratchPaths(deviceId).length > 0
  ) {
    throw new Error('BLOCKED_BY_ENV：设备已有无法归属于本次任务的 agent-device 录屏；未终止进程或删除 scratch。');
  }
}

function recoverOwnedReplayRecording(device, replaySession, checkInstallation) {
  const manifests = readAndroidRecordingManifests(device.id);
  const recoverySessions = manifests.map(({ text }) => replayRecordingRecoverySession(text, device.id, replaySession));
  if (recoverySessions.some((sessionName) => !sessionName)) {
    throw new Error('设备存在不属于本次 Replay 的录屏 manifest；已保留进程和 scratch。');
  }
  for (const sessionName of new Set(recoverySessions)) {
    checkInstallation();
    runAgentDevice(['record', 'stop', '--session', sessionName, '--platform', 'android', '--serial', device.id], {
      cwd: rootDir
    });
  }
  if (
    readAndroidRecordingManifests(device.id).length > 0 ||
    hasAgentDeviceRecorder(device.id) ||
    androidRecordingScratchPaths(device.id).length > 0
  ) {
    throw new Error('本次 Replay 的录屏恢复后仍有设备残留；已停止后续 Replay。');
  }
}

function resolveExpectedApkPath(value) {
  const candidate = value && !String(value).startsWith('-') ? value : process.env.WZ_ANDROID_TEST_APK;
  const apkPath = candidate ? path.resolve(rootDir, candidate) : '';
  if (!apkPath || path.extname(apkPath).toLowerCase() !== '.apk' || !existsSync(apkPath)) {
    throw new Error('必须通过参数或 WZ_ANDROID_TEST_APK 指定当前待验证 APK，Replay 不接受未声明身份的已安装 App。');
  }
  return apkPath;
}

function reserveReplayOutputSlot(artifactsDir, replayName) {
  const lower = replayName.toLowerCase();
  const claim = path.join(artifactsDir, `.${lower}.claim`);
  try {
    writeFileSync(claim, `${process.pid}:${Date.now()}\n`, { flag: 'wx' });
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error)?.code === 'EEXIST')
      throw new Error(`Replay 拒绝并发写入或覆盖已有槽位：${claim}`);
    throw error;
  }
  const release = () => rmSync(claim, { force: true });
  try {
    for (const entry of existsSync(artifactsDir) ? readdirSync(artifactsDir, { withFileTypes: true }) : []) {
      const name = entry.name.toLowerCase();
      const sub = entry.isDirectory() && name === lower ? path.join(artifactsDir, entry.name) : '';
      if (name === `${lower}.junit.xml`)
        throw new Error(`Replay 拒绝覆盖已有结果文件：${path.join(artifactsDir, entry.name)}`);
      if (sub && readdirSync(sub).some((item) => item.toLowerCase() === 'result.json'))
        throw new Error(`Replay 拒绝覆盖已有结果目录：${path.join(sub, 'result.json')}`);
    }
  } catch (error) {
    runProofCleanup({ error }, 'Replay 预占和释放槽位均失败', [release]);
    throw error;
  }
  return release;
}

export function parseDeviceReplayCliArgs(argv = process.argv.slice(2)) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      'logged-out': { type: 'boolean' },
      replay: { type: 'string' },
      'artifacts-dir': { type: 'string' },
      historical: { type: 'boolean' }
    }
  });
  if (positionals.length > 1) throw new Error('run-device-replay 仅接受最多一个位置参数 [apkPath]。');
  if (values['logged-out'] && (values.replay !== undefined || values.historical))
    throw new Error('游客整批回放不能改选单个文件或历史包。');
  return {
    ...(values['logged-out'] && { replayDirectory: guestReplayDirectory }),
    ...(values.historical && { historical: true }),
    apkPath: positionals[0],
    replayFile: values.replay,
    artifactsDir: values['artifacts-dir']
  };
}

function normalizedAndroidDeviceName(value) {
  return String(value)
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, ' ');
}

export function matchingAndroidDevices(devices, selectedDevice) {
  const normalizedSelectedDevice = normalizedAndroidDeviceName(selectedDevice);
  return devices.filter(
    (device) =>
      device.platform === 'android' &&
      (device.id === selectedDevice || normalizedAndroidDeviceName(device.name) === normalizedSelectedDevice)
  );
}

function resolveAndroidDevice(selectedDevice) {
  const output = runAgentDevice(['devices', '--platform', 'android', '--json'], {
    capture: true,
    cwd: rootDir,
    echoCapture: false
  });
  const matches = matchingAndroidDevices(parseAgentDeviceList(output), selectedDevice);
  if (matches.length !== 1) {
    throw new Error(`无法唯一匹配 Android 设备：${selectedDevice}`);
  }
  if (!matches[0].booted) {
    throw new Error(`BLOCKED_BY_ENV：指定设备尚未启动：${selectedDevice}`);
  }
  return matches[0];
}

/** @param {Record<string, string | undefined>} [environment] @param {typeof resolveAndroidDevice} [resolveDevice] */
export function resolveLoggedOutDevice(environment = process.env, resolveDevice = resolveAndroidDevice) {
  const selection = environment.WZ_ANDROID_LOGGED_OUT_DEVICE?.trim();
  if (!selection) throw new Error('必须设置 WZ_ANDROID_LOGGED_OUT_DEVICE；未登录验收不会使用主测试设备。');
  const device = resolveDevice(selection);
  for (const value of [environment.WZ_ANDROID_TEST_DEVICE, environment.WZ_ANDROID_SMOKE_DEVICE]) {
    if (value?.trim() && matchingAndroidDevices([device], value.trim()).length > 0)
      throw new Error('WZ_ANDROID_LOGGED_OUT_DEVICE 必须与主测试/Smoke 设备不同。');
  }
  return device;
}

function verifyInstalledApk(adb, expectedSha256) {
  const packageInfo = parseAndroidPackageInfo(adb('shell', 'dumpsys', 'package', appPackage));
  if (packageInfo.versionName !== expectedVersionName || packageInfo.versionCode !== expectedVersionCode) {
    throw new Error(
      `设备 App 身份不匹配：期望 ${expectedVersionName}/${expectedVersionCode}，实际 ${packageInfo.versionName}/${packageInfo.versionCode}。`
    );
  }

  const installed = readInstalledDeviceApk(adb, appPackage);
  if (expectedSha256 !== installed.apkSha256) throw new Error('BLOCKED_BY_ENV：设备 APK SHA-256 不匹配。');
  return installed;
}

export class ReplayCleanupError extends Error {
  constructor(replayFile, cause) {
    super(`Device Replay 清理失败，已停止后续文件：${path.basename(replayFile)}`, { cause });
    this.name = 'ReplayCleanupError';
  }
}

export async function runReplayBatch(replayFiles, executeReplay, onFailure = undefined) {
  const failures = [];
  for (const replayFile of replayFiles) {
    try {
      await executeReplay(replayFile);
    } catch (error) {
      const blocked = deviceBlockCode(error);
      onFailure?.(replayFile, blocked);
      if (blocked || error instanceof ReplayCleanupError) {
        if (failures.length === 0) {
          throw error;
        }
        throw new AggregateError(
          [...failures.map((failure) => failure.error), error],
          `Device Replay 在 ${path.basename(replayFile)} ${blocked ? '设备环境不可用' : '清理失败'}并停止；此前执行失败 ${failures.length} 个：${failures.map((failure) => path.basename(failure.replayFile)).join(', ')}`
        );
      }
      failures.push({ replayFile, error: error instanceof Error ? error : new Error(String(error)) });
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(
      failures.map((failure) => failure.error),
      `Device Replay 失败 ${failures.length}/${replayFiles.length}：${failures.map((failure) => path.basename(failure.replayFile)).join(', ')}`
    );
  }
}

/** @typedef {{historical?:boolean,apkPath?: string, selectedDevice?: string, device?: {id: string, name: string}, replayDirectory?: string, replayFile?: string, artifactsDir?: string}} DeviceReplayOptions */
/** @param {DeviceReplayOptions} [options] */
export async function runDeviceReplay(options = {}) {
  /** @type {Array<() => void>} */
  const slotReleases = [];
  let completed;
  let failure;
  try {
    completed = await runDeviceReplayCore(options, slotReleases);
  } catch (error) {
    failure = { error };
    throw error;
  } finally {
    runProofCleanup(failure, 'Replay 槽位清理失败', slotReleases.reverse());
  }
  writeReplayReport(completed.artifactsDir, completed.report);
  console.log(`DEVICE_REPLAY_PASS scope=${completed.scope} files=${completed.files}`);
}
function writeReplayReport(directory, report) {
  writeFileSync(path.join(directory, `replay-${randomUUID()}.json`), JSON.stringify(report, null, 2));
}
/** @param {DeviceReplayOptions} options @param {Array<() => void>} slotReleases */
async function runDeviceReplayCore(options, slotReleases) {
  const startedAt = Date.now();
  const { apkPath: apkValue, selectedDevice: selectedValue, device: providedDevice } = options;
  const apkPath = resolveExpectedApkPath(apkValue);
  const { replayDirectory, singlePath, replayFiles, needsGuest, scope } = selectReplayFiles(options);
  if (!replayFiles.length) throw new Error(`${path.relative(rootDir, replayDirectory)} 中没有可执行的 .ad Replay。`);
  const build = checkAndroidArtifact(rootDir, apkPath, { historical: options.historical });
  let device;
  if (needsGuest) {
    device = resolveLoggedOutDevice(process.env, (t) => (assertAgentDeviceVersion(rootDir), resolveAndroidDevice(t)));
    if (providedDevice && providedDevice.id !== device.id)
      throw new Error(
        `未登录 Replay 禁止使用非 WZ_ANDROID_LOGGED_OUT_DEVICE 设备：${providedDevice.id} !== ${device.id}。`
      );
    if (selectedValue?.trim() && !matchingAndroidDevices([device], selectedValue.trim()).length)
      throw new Error(`未登录 Replay 选择器与 WZ_ANDROID_LOGGED_OUT_DEVICE 不匹配：${selectedValue.trim()}。`);
  } else {
    assertAgentDeviceVersion(rootDir);
    device = providedDevice || resolveAndroidDevice(selectedDeviceName(selectedValue));
  }
  const baseDir = path.join(rootDir, 'tmp', 'agent-device');
  const singleId = singlePath
    ? `${path.basename(singlePath, path.extname(singlePath)).toLowerCase()}-${Date.now()}-${randomUUID().slice(0, 8)}`
    : '';
  const artifactsDir = options.artifactsDir
    ? path.resolve(rootDir, options.artifactsDir)
    : singleId
      ? path.join(baseDir, 'single-runs', singleId)
      : path.join(baseDir, 'batch-runs', randomUUID());
  const inAllowedTmp = ['tmp', '.codex-tmp'].some((d) =>
    isWithinCanonicalDirectory(path.join(rootDir, d), artifactsDir)
  );
  if (isWithinCanonicalDirectory(rootDir, artifactsDir) && !inAllowedTmp)
    throw new Error(`Replay 产物目录必须位于被忽略的 tmp/、.codex-tmp/ 或仓库外临时目录：${artifactsDir}`);
  mkdirSync(artifactsDir, { recursive: true });
  for (const file of replayFiles)
    slotReleases.push(reserveReplayOutputSlot(artifactsDir, path.basename(file, path.extname(file))));
  const adb = (...args) => runAdb(['-s', device.id, ...args]);
  const identity = verifyInstalledApk(adb, build.sha256);
  assertNoExistingAgentDeviceRecording(device.id);
  console.log(`Replay artifacts: ${artifactsDir}`);

  console.log(
    `Replay identity: scope=${build.scope} buildId=${build.buildId} revision=${build.revision} dirty=${build.dirty} version=${expectedVersionName} versionCode=${expectedVersionCode} apkSha256=${identity.apkSha256} device=${device.name}(${device.id})`
  );
  const checks = replayFiles.map((file) => ({ name: path.basename(file), digest: apkDigest(file) }));
  const context = {
    scope: 'replay/' + scope,
    startedAt,
    checks,
    inputs: {
      build,
      device: evidenceKey(device.id),
      installation: evidenceKey([identity.uid, identity.firstInstallTime])
    },
    historical: build.scope === 'historical'
  };
  const failed = [];
  let attempted = 0;
  let blocked = false;
  const executeReplay = async (replayFile) => {
    attempted++;
    const replayName = path.basename(replayFile, path.extname(replayFile));
    const replaySession = `wz-replay-${randomUUID()}-${replayName}`;
    const replayArtifactsDir = path.join(artifactsDir, replayName);
    const junitPath = path.join(artifactsDir, `${replayName}.junit.xml`);
    mkdirSync(replayArtifactsDir, { recursive: true });
    /** @type {{kind:'none'} | {kind:'failed', error:unknown}} */
    let replayOutcome = { kind: 'none' };
    /** @type {{kind:'none'} | {kind:'failed', error:unknown}} */
    let cleanupOutcome = { kind: 'none' };
    try {
      if (isSensitiveReplay(replayFile)) {
        const result = await runSensitiveReplay({
          replayFile,
          replaySession,
          deviceSerial: device.id,
          appPackage,
          artifactsDir: replayArtifactsDir,
          junitPath,
          runAgentDevice,
          cwd: rootDir
        });
        if (result.error) replayOutcome = { kind: 'failed', error: result.error };
        if (result.cleanupError) cleanupOutcome = { kind: 'failed', error: result.cleanupError };
      } else {
        runAgentDevice(
          [
            'test',
            replayFile,
            '--session',
            replaySession,
            '--serial',
            device.id,
            '--retries',
            '0',
            '--fail-fast',
            '--record-video',
            '--artifacts-dir',
            replayArtifactsDir,
            '--reporter',
            'default',
            '--reporter',
            `junit:${junitPath}`
          ],
          { cwd: rootDir, capture: true, timeout: 300000 }
        );
        assertCompleteDeviceReplay(readFileSync(junitPath, 'utf8'), replayFile, replaySession);
      }
    } catch (error) {
      replayOutcome = { kind: 'failed', error };
    }
    // Hash once per journey, plus before each recording recovery that would change the device.
    const checkInstallation = () => {
      try {
        recheckInstalledDeviceApk(adb, appPackage, identity);
      } catch (error) {
        const prior = [replayOutcome, cleanupOutcome].flatMap((outcome) =>
          outcome.kind === 'failed' ? [outcome.error] : []
        );
        if (prior.length) throw new AggregateError([...prior, error], error.message);
        throw error;
      }
    };
    try {
      recoverOwnedReplayRecording(device, replaySession, checkInstallation);
    } catch (error) {
      if (deviceBlockCode(error)) throw error;
      cleanupOutcome = {
        kind: 'failed',
        error:
          cleanupOutcome.kind === 'failed'
            ? new AggregateError([cleanupOutcome.error, error], 'Replay cleanup failed')
            : error
      };
    }
    checkInstallation();
    if (cleanupOutcome.kind === 'failed') {
      const cause =
        replayOutcome.kind === 'failed'
          ? new AggregateError([replayOutcome.error, cleanupOutcome.error], `${replayName} 执行和清理均失败`)
          : cleanupOutcome.error;
      throw new ReplayCleanupError(replayFile, cause);
    }
    if (replayOutcome.kind === 'failed') {
      throw replayOutcome.error;
    }
  };
  try {
    await runReplayBatch(replayFiles, executeReplay, (file, code) => {
      failed.push(path.basename(file));
      blocked = Boolean(code);
    });
    if (replayFiles.some((file, i) => apkDigest(file) !== checks[i].digest))
      throw new Error('BLOCKED_BY_ENV 回放期间脚本变化');
  } catch (error) {
    const status = blocked || deviceBlockCode(error) ? 'BLOCKED_BY_ENV' : 'FAIL';
    const skipped = checks.slice(attempted).map((check) => check.name);
    try {
      writeReplayReport(artifactsDir, evidence({ ...context, status, failed, skipped }));
    } catch (reportError) {
      throw new AggregateError([error, reportError], '回放和结果记录均失败');
    }
    throw error;
  }
  const report = evidence({ ...context, status: 'PASS' });
  return {
    report,
    artifactsDir,
    scope: build.scope === 'historical' ? 'historical/' + scope : scope,
    files: replayFiles.length
  };
}

if (import.meta.main) {
  runDeviceReplay(parseDeviceReplayCliArgs()).catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
