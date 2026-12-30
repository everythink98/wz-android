// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { buildDeviceProof } from '../../scripts/device-proof-build.mjs';
import { temporaryDirectory } from './temporaryDirectory';

vi.mock('node:child_process', () => ({ execFileSync: vi.fn() }));
vi.mock('../../scripts/android-artifact.mjs', async (original) => ({
  ...(await original<typeof import('../../scripts/android-artifact.mjs')>()),
  checkAndroidArtifact: (_root: string, apk: string) => ({
    buildId: 'a'.repeat(32),
    sha256: createHash('sha256').update(readFileSync(apk)).digest('hex')
  })
}));
vi.mock('../../scripts/device-proof-build.mjs', () => ({ buildDeviceProof: vi.fn() }));
vi.mock('node:util', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:util')>()),
  parseArgs: vi.fn()
}));

afterEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  vi.unstubAllEnvs();
});

const runProof = () => import('../../scripts/run-reader-storage-device-proof.mjs');

function proofCommand(output: string, options: Record<string, string | boolean>) {
  vi.mocked(parseArgs).mockReturnValue({ values: { serial: 'emulator-fixture', output, ...options }, positionals: [] });
}

function fixture(receiptOverrides: (launch: number) => Record<string, unknown> = () => ({})) {
  const parent = path.resolve('.codex-tmp');
  mkdirSync(parent, { recursive: true });
  const directory = temporaryDirectory('storage-device-tooling-', parent);
  const sdk = path.join(directory, 'sdk');
  const signer = path.join(sdk, 'build-tools/36.0.0/lib/apksigner.jar');
  mkdirSync(path.dirname(signer), { recursive: true });
  writeFileSync(signer, 'fixture signer');
  const aapt = path.join(path.dirname(path.dirname(signer)), process.platform === 'win32' ? 'aapt2.exe' : 'aapt2');
  writeFileSync(aapt, 'fixture aapt');
  vi.stubEnv('ANDROID_HOME', sdk);
  const apk = path.join(directory, 'proof.apk');
  const bytes = Buffer.from('installed fixture APK');
  writeFileSync(apk, bytes);
  const digest = createHash('sha256').update(bytes).digest('hex');
  const artifact = { buildId: 'a'.repeat(32), sha256: digest };
  vi.mocked(buildDeviceProof).mockReturnValue({ apk, buildId: artifact.buildId, artifact });
  const output = path.join(directory, 'receipt.json');
  proofCommand(output, { apk, 'seed-only': 'ordinary' });
  const state = {
    avd: 'WZ_ReaderStorage_API30_20260910',
    sdk: '30',
    apkPath: '/data/app/~~fixture/com.wz.reader.probe-fixture/base.apk',
    hash: digest,
    uid: '10167',
    packageUid: '10167',
    firstInstallTime: '2026-09-10 04:02:17',
    installed: true,
    activity: 'com.wz.reader.probe/com.wz.reader.MainActivity',
    signerMismatch: false,
    candidatePackage: 'com.wz.reader.probe',
    candidateVersion: 158,
    candidateBadging: true,
    replaceAfterPreflight: false,
    uidAfterInstall: '10167',
    hashAfterInstall: digest,
    scratch: '',
    token: '',
    mode: '',
    profile: '',
    pidResults: [] as (string | Error)[],
    installs: 0,
    launches: 0
  };
  let previousApk: string | undefined;
  vi.mocked(execFileSync).mockImplementation((command, args) => {
    const candidate = args?.at(-1) !== previousApk;
    if (command === 'java')
      return `Signer #1 certificate SHA-256 digest: ${(state.signerMismatch && candidate ? 'b' : 'a').repeat(64)}`;
    if (command === aapt) {
      if (candidate && !state.candidateBadging) return '';
      return `package: name='${candidate ? state.candidatePackage : 'com.wz.reader.probe'}' versionCode='${candidate ? state.candidateVersion : 155}' versionName='fixture'`;
    }
    const operation = args?.slice(2).join(' ');
    if (operation === 'emu avd name') return `${state.avd}\nOK\n`;
    if (operation === 'shell getprop ro.build.version.sdk') {
      if (state.replaceAfterPreflight) writeFileSync(apk, 'different signed proof');
      return state.sdk;
    }
    if (operation === 'shell pm path com.wz.reader.probe') return state.apkPath ? `package:${state.apkPath}\n` : '';
    if (operation === 'shell dumpsys package com.wz.reader.probe')
      return `${state.sdk === '30' ? 'userId' : 'appId'}=${state.packageUid}\nfirstInstallTime=${state.firstInstallTime}\nUser 0: installed=${state.installed} hidden=false\n`;
    if (operation === 'shell run-as com.wz.reader.probe id -u') return state.uid;
    if (operation?.startsWith('shell sha256sum ')) return `${state.hash}  ${state.apkPath}`;
    if (operation?.startsWith('shell cmd package resolve-activity ')) return state.activity;
    if (operation?.startsWith('pull ')) {
      const destination = args?.at(-1);
      if (!destination) throw new Error('Missing pull target');
      previousApk = destination;
      state.scratch = path.dirname(destination);
      writeFileSync(destination, bytes);
      return '';
    }
    if (operation?.startsWith('install -r ')) {
      state.installs++;
      state.uid = state.packageUid = state.uidAfterInstall;
      state.hash = state.hashAfterInstall;
      return 'Success';
    }
    if (operation === 'shell am force-stop com.wz.reader.probe') return '';
    if (operation?.startsWith('shell am start ')) {
      state.launches++;
      const launch = new URL(String(args?.at(-1)));
      state.mode = launch.hostname;
      [, state.profile, state.token] = launch.pathname.split('/');
      return '';
    }
    if (operation === 'shell pidof com.wz.reader.probe') {
      const result = state.pidResults.shift();
      if (result instanceof Error) throw result;
      return result ?? String(123 + state.launches);
    }
    if (operation === 'shell run-as com.wz.reader.probe cat cache/reader-storage-proof.json')
      return JSON.stringify({
        token: state.token,
        mode: state.mode,
        profile: state.profile,
        checkpoint: 'passed',
        buildId: 'a'.repeat(32),
        processSessionId: `process-${state.launches.toString(16).padStart(32, '0')}`,
        isDev: false,
        isHermes: true,
        elapsedMs: 1,
        ...receiptOverrides(state.launches)
      });
    throw new Error(`Unexpected fixture command: ${command} ${operation}`);
  });
  return { state, output, apk };
}

const exerciseTransport = { transportAttempts: 4, durableClaimObservedBeforeSend: true, pendingAtCheckpoint: true };
const reopenedTransport = { pendingTransportRetained: true, retryTransports: 0 };

function journalFixture(receiptOverrides: (launch: number) => Record<string, unknown> = () => ({})) {
  const proof = fixture((launch) => ({
    capability: 'WRITE-05',
    ...(launch === 1
      ? { actionTransport: exerciseTransport }
      : { actionTransport: reopenedTransport, ownFixtureRemoved: true }),
    ...receiptOverrides(launch)
  }));
  proofCommand(proof.output, { 'journal-only': true });
  return proof;
}

describe('reader storage proof installation boundary', () => {
  const noProcess = Object.assign(new Error('pidof: no process'), { status: 1, stdout: '', stderr: '' });

  it('never installs another APK substituted at the same path after checking its build receipt', async () => {
    const { state, output } = fixture();
    state.replaceAfterPreflight = true;
    await expect(runProof()).rejects.toThrow(/APK 已变化/);
    expect(state.installs).toBe(0);
    expect(state.launches).toBe(0);
    expect(existsSync(output)).toBe(false);
  });

  it('waits for the first PID after am start without launching the storage operation twice', async () => {
    const { state, output } = fixture();
    state.avd = 'WZ_ReaderRecovery_API29_20261119';
    state.sdk = '29';
    state.pidResults.push(noProcess, '812', '812');
    await runProof();
    expect(state.launches).toBe(1);
    expect(JSON.parse(readFileSync(output, 'utf8')).results).toMatchObject([{ pid: '812', checkpoint: 'passed' }]);
  });

  it.each([
    {
      name: 'a disconnected device',
      readings: [Object.assign(new Error('offline'), { status: 1, stdout: '', stderr: 'device offline' })]
    },
    { name: 'a command failure', readings: [Object.assign(new Error('error'), { status: 2, stdout: '', stderr: '' })] },
    { name: 'a process that never starts', readings: [noProcess, noProcess] },
    { name: 'multiple processes', readings: ['812 813'] },
    { name: 'a lost process', readings: ['812', noProcess, '812'] },
    { name: 'a replaced process', readings: ['812', '813'] }
  ])('rejects $name instead of accepting a stale storage receipt', async ({ readings }) => {
    const { state, output } = fixture();
    state.pidResults.push(...readings);
    await expect(runProof()).rejects.toThrow();
    expect(state.launches).toBe(1);
    expect(existsSync(output)).toBe(false);
  });

  it.each([
    ['wrong mode', { mode: 'seed' }],
    ['wrong profile', { profile: 'overbytes' }],
    ['missing build identity', { buildId: undefined }],
    ['different build', { buildId: 'b'.repeat(32) }],
    ['missing process identity', { processSessionId: undefined }],
    ['reused process', { processSessionId: `process-${'1'.padStart(32, '0')}` }]
  ] as const)('rejects a journal reopen with %s', async (_description, override) => {
    journalFixture((launch) => (launch === 2 ? override : {}));
    await expect(runProof()).rejects.toThrow(/receipt|process|build/i);
  });

  it.each([
    [1, 'generic passed checkpoint', { actionTransport: undefined }],
    [
      1,
      'only three of the four transport attempts',
      { actionTransport: { ...exerciseTransport, transportAttempts: 3 } }
    ],
    [
      1,
      'claim missing before dispatch',
      { actionTransport: { ...exerciseTransport, durableClaimObservedBeforeSend: false } }
    ],
    [1, 'request already settled', { actionTransport: { ...exerciseTransport, pendingAtCheckpoint: false } }],
    [2, 'generic passed checkpoint', { actionTransport: undefined, ownFixtureRemoved: undefined }],
    [2, 'lost pending request', { actionTransport: { ...reopenedTransport, pendingTransportRetained: false } }],
    [2, 'one duplicate transport', { actionTransport: { ...reopenedTransport, retryTransports: 1 } }],
    [2, 'fixture left behind', { ownFixtureRemoved: false }]
  ] as const)('rejects journal phase %i with %s before saving it', async (phase, _description, override) => {
    const { state, output } = journalFixture((launch) => (launch === phase ? override : {}));
    const mode = phase === 1 ? 'poll-journal-exercise' : 'poll-journal-reopen';
    await expect(runProof()).rejects.toThrow(mode);
    expect(state.launches).toBe(phase);
    if (phase === 1) expect(existsSync(output)).toBe(false);
    else expect(JSON.parse(readFileSync(output, 'utf8')).results).toMatchObject([{ mode: 'poll-journal-exercise' }]);
  });

  it('records an in-flight journal request and its recovery without a duplicate transport in the next process', async () => {
    const { output } = journalFixture();
    await runProof();
    const { results } = JSON.parse(readFileSync(output, 'utf8'));
    expect(results).toMatchObject([
      { mode: 'poll-journal-exercise', actionTransport: { pendingAtCheckpoint: true } },
      {
        mode: 'poll-journal-reopen',
        actionTransport: { pendingTransportRetained: true, retryTransports: 0 },
        ownFixtureRemoved: true
      }
    ]);
    expect(results[0].buildId).toBe(results[1].buildId);
    expect(results[0].processSessionId).not.toBe(results[1].processSessionId);
  });
  it.each([
    { name: 'missing APK', change: { apkPath: '' } },
    { name: 'missing first install time', change: { firstInstallTime: '' } },
    { name: 'uninstalled user', change: { installed: false } },
    { name: 'unreadable APK hash', change: { hash: 'sha256sum: missing APK' } },
    { name: 'changed APK during preflight', change: { hash: 'b'.repeat(64) } },
    { name: 'mismatched UID', change: { uid: '99999' } },
    { name: 'missing Activity', change: { activity: 'No activity found' } },
    { name: 'wrong actual SDK', change: { sdk: '35' } },
    { name: 'wrong signer', change: { signerMismatch: true } },
    { name: 'another APK package with the same signer', change: { candidatePackage: 'com.other.reader' } },
    { name: 'APK downgrade', change: { candidateVersion: 154 } },
    { name: 'missing APK metadata', change: { candidateBadging: false } }
  ])('refuses $name before installing or launching a fixture', async ({ change }) => {
    const { state } = fixture();
    Object.assign(state, change);
    await expect(runProof()).rejects.toThrow();
    expect(state.installs).toBe(0);
    expect(state.launches).toBe(0);
    if (state.scratch) expect(existsSync(state.scratch)).toBe(false);
  });

  it('applies the same package boundary to an artifact returned by the builder', async () => {
    const { state, output } = fixture();
    state.candidatePackage = 'com.other.reader';
    proofCommand(output, { build: true, 'seed-only': 'ordinary' });
    await expect(runProof()).rejects.toThrow();
    expect(buildDeviceProof).toHaveBeenCalledTimes(1);
    expect(state.installs).toBe(0);
    expect(state.launches).toBe(0);
  });

  it.each([
    ['a replacement changes the installation UID', { uidAfterInstall: '10168' }, 'identity'],
    ['PackageManager reports success with different APK bytes', { hashAfterInstall: 'b'.repeat(64) }, 'SHA-256']
  ] as const)('freezes fixture launches if %s', async (_reason, change, error) => {
    const { state } = fixture();
    Object.assign(state, change);
    await expect(runProof()).rejects.toThrow(error);
    expect(state.installs).toBe(1);
    expect(state.launches).toBe(0);
  });

  it.each([
    [30, 'ordinary'],
    [35, 'large']
  ] as const)(
    'replaces a matching API%s installation once and retains the explicit seed-only %s receipt',
    async (api, profile) => {
      const { state, output, apk } = fixture();
      proofCommand(output, { apk, 'seed-only': profile });
      state.avd = `WZ_ReaderStorage_API${api}_20260910`;
      state.sdk = String(api);
      await runProof();
      expect(state.installs).toBe(1);
      expect(state.launches).toBe(1);
      expect(state).toMatchObject({ mode: 'seed', profile });
      expect(JSON.parse(readFileSync(output, 'utf8'))).toMatchObject({
        avd: state.avd,
        api: state.sdk,
        uid: state.uid,
        firstInstallTime: state.firstInstallTime,
        apkSha256: state.hash,
        results: [{ checkpoint: 'passed', mode: 'seed', profile, token: state.token }]
      });
      expect(
        vi.mocked(execFileSync).mock.calls.some(([, args]) => args?.includes('uninstall') || args?.includes('clear'))
      ).toBe(false);
      expect(existsSync(state.scratch)).toBe(false);
    }
  );
});
