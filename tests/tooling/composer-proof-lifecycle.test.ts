// @vitest-environment node
import { createHash } from 'node:crypto';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { expectUnsignedEnvironment, stubSigningEnvironment } from './proofEnvironment';
import { expectProofCauses, type ProofOutcome } from './proofErrors';

afterEach(() => {
  vi.unstubAllEnvs();
});

async function runFixture(
  failures: {
    close?: { error: unknown };
    ime?: { error: unknown };
    animation?: { error: unknown };
    persist?: { error: unknown };
    build?: boolean;
    pair?: boolean;
    blocked?: boolean;
    oracle?: string;
    uid?: string;
    installedAt?: string;
  } = {}
) {
  const originalArgv = process.argv;
  const originalExitCode = process.exitCode;
  const source = path.resolve('scripts/run-composer-device-proof.mjs');
  const apk = path.resolve('.codex-tmp/composer-lifecycle-fixture.apk');
  const bytes = Buffer.from('synthetic fixture bytes');
  const artifact = { buildId: 'fixture-build', sha256: createHash('sha256').update(bytes).digest('hex') };
  const image = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4AWMAAQAABQABNtCI3QAAAABJRU5ErkJggg==',
    'base64'
  );
  const launchFailure = new Error('fixture launch failed');
  let summary: { status: string; failed: string[]; skipped: string[]; inputs: Record<string, unknown> } | undefined;
  if (failures.blocked) Object.assign(launchFailure, { code: 'DEVICE_OFFLINE' });
  let report: { results: { error?: string }[] } | undefined;
  let animation = '1';
  const exec = vi.fn((_command: string, args: readonly string[], _options: { env?: NodeJS.ProcessEnv }) => {
    if (_command.endsWith('aapt2') || _command.endsWith('aapt2.exe'))
      return "package: name='com.wz.reader.probe' versionCode='42' versionName='fixture'";
    const command = args.slice(2).join(' ');
    if (command === 'get-state') return 'device';
    if (command.startsWith('shell sha256sum')) return createHash('sha256').update(bytes).digest('hex');
    if (args.includes('screencap')) return image;
    if (command === 'emu avd name') return 'WZ_ComposerInsets_0916\nOK\n';
    if (command === 'shell dumpsys package com.wz.reader.probe')
      return `firstInstallTime=${failures.installedAt ?? '2026-01-01 00:00:00'}\nappId=${failures.uid ?? '10123'}\nUser 0: installed=true\n`;
    if (command === 'shell settings get secure default_input_method') return 'fixture.RealIME';
    if (command === 'shell settings get global window_animation_scale') return animation;
    if (command === 'shell pm path com.wz.reader.probe') return 'package:/data/app/fixture/base.apk';
    if (command.startsWith('shell am start')) throw launchFailure;
    if (command === 'shell ime set fixture.RealIME' && failures.ime) throw failures.ime.error;
    if (command.startsWith('shell settings put global window_animation_scale ')) {
      const value = args.at(-1)!;
      if (value === '1' && failures.animation) throw failures.animation.error;
      animation = value;
    }
    if (command.includes('run-as')) return '{}';
    return '';
  });
  const agent = vi.fn((args: readonly string[], _options: { env?: NodeJS.ProcessEnv }) => {
    if (args[0] === 'close' && failures.close) throw failures.close.error;
    return '';
  });
  vi.resetModules();
  vi.doMock('node:child_process', () => ({ execFileSync: exec }));
  vi.doMock('../../scripts/release-environment.mjs', async (original) => ({
    ...(await original<typeof import('../../scripts/release-environment.mjs')>()),
    listDependencyPatches: () => ['patches/fixture.patch']
  }));
  vi.doMock('node:fs', async (importOriginal) => ({
    ...(await importOriginal<typeof import('node:fs')>()),
    mkdirSync: vi.fn(),
    readFileSync: (file: string | URL, encoding?: string) => {
      if (String(file).endsWith('composer-expression-geometry.mjs'))
        return Buffer.from(failures.oracle ?? 'original oracle');
      return encoding ? bytes.toString() : bytes;
    },
    writeFileSync: (file: string, value: string) => {
      if (file.endsWith('summary.json')) summary = JSON.parse(value);
      if (file.endsWith('results.json')) {
        if (failures.persist) throw failures.persist.error;
        report = JSON.parse(value);
      }
    }
  }));
  vi.doMock('../../scripts/agent-device-runtime.mjs', async (original) => ({
    ...(await original<typeof import('../../scripts/agent-device-runtime.mjs')>()),
    assertAgentDeviceVersion: () => '0.20.6',
    runAgentDevice: agent
  }));
  vi.doMock('../../scripts/android-artifact.mjs', () => ({
    checkAndroidArtifact: () => artifact,
    withCandidate: (_root: string, file: string, sha256: string, action: (candidate: string) => unknown) => {
      expect(sha256).toBe(artifact.sha256);
      return action(file);
    }
  }));
  vi.doMock('../../scripts/device-proof-build.mjs', () => ({
    buildDeviceProof: () => ({ apk, buildId: artifact.buildId, artifact })
  }));
  vi.doMock('../../scripts/device-apk-signer.mjs', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../scripts/device-apk-signer.mjs')>()),
    findApkSignerJar: () => 'fixture-signer',
    deviceApkSignerSha256: () => 'a'.repeat(64)
  }));
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  let outcome: ProofOutcome = { kind: 'passed' };
  let exitCode: typeof process.exitCode;
  try {
    const subject = await import('../../scripts/run-composer-device-proof.mjs');
    const scenario = subject.composerCases.find((value) => 'stress' in value && value.stress === 'ime-fast')!;
    process.argv = [
      process.execPath,
      source,
      '--serial',
      'emulator-fixture',
      '--output',
      path.resolve('.codex-tmp/composer-lifecycle-output'),
      ...(failures.build ? ['--build'] : ['--apk', apk]),
      '--cases',
      failures.pair
        ? subject.composerCases
            .slice(0, 2)
            .map((c) => c.id)
            .join(',')
        : scenario.id
    ];
    await subject.runComposerDeviceProof();
    exitCode = process.exitCode;
  } catch (error) {
    outcome = { kind: 'failed', error };
  } finally {
    process.argv = originalArgv;
    process.exitCode = originalExitCode;
    log.mockRestore();
    vi.doUnmock('node:child_process');
    vi.doUnmock('../../scripts/release-environment.mjs');
    vi.doUnmock('node:fs');
    vi.doUnmock('../../scripts/agent-device-runtime.mjs');
    vi.doUnmock('../../scripts/device-proof-build.mjs');
    vi.doUnmock('../../scripts/android-artifact.mjs');
    vi.doUnmock('../../scripts/device-apk-signer.mjs');
    vi.resetModules();
  }
  return { outcome, exec, agent, animation, report, summary, exitCode, launchFailure };
}

it('binds composer evidence to the geometry oracle and the retained installation', async () => {
  const inputs = async (changes = {}) => {
    const { summary, outcome } = await runFixture(changes);
    if (outcome.kind === 'failed') throw outcome.error;
    expect(summary?.inputs).toBeDefined();
    return summary!.inputs;
  };
  const original = await inputs();
  expect(await inputs()).toEqual(original);
  expect(await inputs({ oracle: 'changed geometry' })).not.toEqual(original);
  expect(await inputs({ uid: '10456' })).not.toEqual(original);
  expect(await inputs({ installedAt: '2026-01-02 00:00:00' })).not.toEqual(original);
});

it('keeps signing inputs out of the composer build, inspection and device commands (RELEASE-01)', async () => {
  stubSigningEnvironment();
  const { exec, agent, outcome } = await runFixture({ build: true });
  expect(outcome.kind).toBe('passed');
  expect(exec.mock.calls.map(([command]) => command)).toEqual(expect.arrayContaining(['adb', 'git']));
  expect(agent).toHaveBeenCalledOnce();
  for (const options of [...exec.mock.calls.map((call) => call[2]), ...agent.mock.calls.map((call) => call[1])]) {
    expectUnsignedEnvironment(options?.env);
  }
});

it('restores window animation even when restoring the real IME fails', async () => {
  const failure = new Error('IME restoration failed');
  const result = await runFixture({ ime: { error: failure } });
  expect(
    result.exec.mock.calls.some(
      ([, args]) => args.slice(2).join(' ') === 'shell settings put global window_animation_scale 1'
    )
  ).toBe(true);
  if (result.outcome.kind !== 'failed') throw new Error('Expected IME restoration failure');
  expect(result.outcome.error).toBe(failure);
});

it('retains every cleanup failure including falsy throws', async () => {
  const close = new Error('session close failed');
  const result = await runFixture({ close: { error: close }, ime: { error: false }, animation: { error: undefined } });
  expectProofCauses(result.outcome, close, false, undefined);
});

it('preserves a primary persistence failure alongside every independent cleanup failure', async () => {
  const close = new Error('session close failed');
  const animation = new Error('window restoration failed');
  const result = await runFixture({
    persist: { error: false },
    close: { error: close },
    ime: { error: undefined },
    animation: { error: animation }
  });
  expectProofCauses(result.outcome, false, close, undefined, animation);
});

it.each([null, undefined])('preserves a %s session-close failure while restoring both settings', async (error) => {
  const result = await runFixture({ close: { error } });
  expect(result.outcome).toEqual({ kind: 'failed', error });
  expect(result.animation).toBe('1');
  expect(
    result.exec.mock.calls.filter(([, args]) => args.slice(2).join(' ') === 'shell ime set fixture.RealIME')
  ).toHaveLength(1);
});

it('accepts an already absent owned session while restoring both settings', async () => {
  const result = await runFixture({ close: { error: { stderr: 'SESSION_NOT_FOUND' } } });
  expect(result.outcome).toEqual({ kind: 'passed' });
  expect(result.animation).toBe('1');
  expect(result.exitCode).toBe(1);
});

it('keeps the failed scenario receipt and restores every borrowed setting exactly once', async () => {
  const result = await runFixture();
  expect(result.outcome).toEqual({ kind: 'passed' });
  expect(result.exitCode).toBe(1);
  expect(result.report?.results).toHaveLength(1);
  expect(result.report?.results[0].error).toBe(result.launchFailure.message);
  expect(result.animation).toBe('1');
  expect(result.agent).toHaveBeenCalledOnce();
  expect(
    result.exec.mock.calls.filter(([, args]) => args.slice(2).join(' ') === 'shell ime set fixture.RealIME')
  ).toHaveLength(1);
});

it.each([true, false])(
  'records attempted and skipped cases when the shared composer device is blocked=%s',
  async (blocked) => {
    const run = await runFixture({ pair: true, blocked });
    expect(run.exitCode).toBe(1);
    expect(run.summary?.status).toBe(blocked ? 'BLOCKED_BY_ENV' : 'FAIL');
    expect(run.summary?.failed).toHaveLength(blocked ? 1 : 2);
    expect(run.summary?.skipped).toHaveLength(blocked ? 1 : 0);
    expect(run.report?.results).toHaveLength(blocked ? 1 : 2);
    expect(run.animation).toBe('1');
  }
);
