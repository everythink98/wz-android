// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { replayStepCount } from '../../scripts/agent-device-runtime.mjs';
import { temporaryDirectory } from './temporaryDirectory';

const buildId = 'a'.repeat(32);
const boundaryRows = [999, 1000, 1001].flatMap((count) =>
  [1, 2, 3].flatMap((day) =>
    ['history', 'followedUsers', 'favorites'].map((collection) => ({ count, day, collection, present: day === 3 }))
  )
);
const checkpoint = { phase: 'restored' };
const entry = process.argv;

afterEach(() => {
  process.argv = entry;
  vi.doUnmock('node:child_process');
  vi.doUnmock('node:fs');
  vi.doUnmock('../../scripts/android-artifact.mjs');
  vi.doUnmock('../../scripts/agent-device-runtime.mjs');
  vi.doUnmock('../../scripts/review-proof-checkpoint.mjs');
  vi.resetModules();
});

function fixture(
  mode?: string,
  change: Record<string, unknown> = {},
  failure?: 'partial' | 'final-write' | 'both-writes' | 'first-write' | 'cancel' | 'missing-target' | 'duplicate-target'
) {
  vi.resetModules();
  const scratch = path.resolve('.codex-tmp');
  mkdirSync(scratch, { recursive: true });
  const output = path.join(temporaryDirectory('review-', scratch), 'proof.json');
  const cancel = failure === 'cancel' || failure === 'missing-target' || failure === 'duplicate-target';
  process.argv = [
    entry[0]!,
    'proof',
    '--serial',
    'mock',
    '--apk',
    'mock.apk',
    '--output',
    output,
    ...(mode ? ['--acceptance', mode] : []),
    ...(cancel ? ['--exercise-failure', 'cancel-import'] : [])
  ];
  let token = '';
  let commandReads = 0;
  const calls: string[] = [];
  const writes = new Error('interrupted receipt write');
  const report = new Error('failed final report');
  const replay = vi.fn((args: string[], _options?: { timeout?: number }) => {
    const file = args[1]!;
    const junit = args.find((arg) => arg.startsWith('junit:'))?.slice(6);
    if (!junit) return;
    const session = args[args.indexOf('--session') + 1];
    const steps = replayStepCount(file) - (failure === 'partial' ? 1 : 0);
    writeFileSync(
      junit,
      '<testsuites><testsuite tests="1" failures="0" skipped="0"><testcase file="' +
        file +
        '"><system-out>status: passed\nattempts: 1\nsession: ' +
        session +
        ':test:mock\nhealed: 0\nreplayed: ' +
        steps +
        '</system-out></testcase></testsuite></testsuites>'
    );
  });
  const adb = (...args: string[]) => {
    const command = args.join(' ');
    calls.push(command);
    if (command.includes('wzreviewproofv2:')) token = args.at(-1)!.split('/').at(-1)!;
    if (command.startsWith('shell dumpsys')) return 'android.permission.POST_NOTIFICATIONS: granted=true';
    if (command.endsWith('acceptance-valid.json') || command.endsWith('acceptance-invalid.json')) return '{}';
    if (command.includes(' cat cache/') && ++commandReads > 4) throw new Error('Unexpected extra poll');
    if (command.includes(' cat cache/'))
      return JSON.stringify({
        token,
        mode,
        buildId,
        isHermes: true,
        isDev: false,
        checkpoint: cancel ? (replay.mock.calls.length ? 'checked' : 'ready') : 'passed',
        results: mode === 'boundaries' ? boundaryRows : [],
        restored: true,
        invalidImports: cancel ? 0 : 1,
        notificationIntentChecks: 2,
        stages: cancel
          ? ['recovery-preserved', 'recovery-preserved']
          : ['recovery-preserved', 'invalid-import-preserved'],
        ...change,
        ...(change.checkpoint === 'grant-notifications' && commandReads > 1 ? { checkpoint: 'passed' } : {})
      });
    return '';
  };
  const identity = () => ({ uid: '10001', firstInstallTime: 'mock', apkSha256: 'verified' });
  vi.doMock('node:child_process', () => ({ execFileSync: () => Buffer.alloc(0) }));
  vi.doMock('node:fs', async (original) => ({
    ...(await original<typeof import('node:fs')>()),
    readFileSync: (...args: Parameters<typeof readFileSync>) => {
      if (String(args[0]).endsWith('recovery.ad') && failure?.endsWith('-target')) {
        const source = readFileSync(args[0], 'utf8');
        const target = 'press text="${INVALID_FILE}"';
        return source.replace(target, failure === 'missing-target' ? 'find "invalid" click' : target + '\n' + target);
      }
      return readFileSync(...args);
    },
    writeFileSync: (...args: Parameters<typeof writeFileSync>) => {
      if (args[0] === output) {
        const result = JSON.parse(String(args[1]));
        const final = Object.hasOwn(result, 'passed');
        if (
          failure === 'both-writes' ||
          (!final && failure === 'first-write') ||
          (result.passed && failure === 'final-write')
        ) {
          writeFileSync(output, '{');
          throw final ? report : writes;
        }
      }
      return writeFileSync(...args);
    }
  }));
  vi.doMock('../../scripts/android-artifact.mjs', async (original) => ({
    ...(await original<typeof import('../../scripts/android-artifact.mjs')>()),
    checkAndroidArtifact: () => ({ sha256: 'verified', buildId })
  }));
  vi.doMock('../../scripts/agent-device-runtime.mjs', async (original) => ({
    ...(await original<typeof import('../../scripts/agent-device-runtime.mjs')>()),
    runAgentDevice: replay
  }));
  vi.doMock('../../scripts/review-proof-checkpoint.mjs', () => ({
    proofDeviceForSerial: () => ({ avd: 'fixture', adb, identity, package: 'mock' }),
    withProofCheckpoint: async ({ run }: { run: () => Promise<unknown> }) => {
      try {
        return { result: await run(), checkpoint };
      } catch (error) {
        throw Object.assign(error as Error, { checkpoint });
      }
    }
  }));
  return {
    run: () => import('../../scripts/run-review-remediation-device-proof.mjs'),
    result: () => JSON.parse(readFileSync(output, 'utf8')),
    calls,
    replay,
    writes,
    report
  };
}

it.each([
  { buildId: 'b'.repeat(32) },
  { mode: 'notification' },
  { isHermes: 'true' },
  { restored: 'true' },
  { results: boundaryRows.with(26, boundaryRows[0]!) },
  { results: boundaryRows.with(26, { ...boundaryRows[26]!, present: false }) },
  { results: [...boundaryRows.slice(1), { ...boundaryRows[0]!, count: '999' }] }
])('rejects stale or incomplete deletion boundary evidence %#', async (change) => {
  const proof = fixture('boundaries', change);
  await expect(proof.run()).rejects.toThrow(/acceptance|identity/i);
  expect(proof.result()).toMatchObject({ passed: false, restoration: checkpoint });
});

it('accepts all 27 independent deletion outcomes in any order', async () => {
  const proof = fixture('boundaries', { results: boundaryRows.toReversed() });
  await proof.run();
  expect(proof.result()).toMatchObject({ passed: true, restoration: checkpoint });
});

it('checks the build before acting on a permission request', async () => {
  const proof = fixture(undefined, { buildId: undefined, checkpoint: 'grant-notifications' });
  await expect(proof.run()).rejects.toThrow(/identity/i);
  expect(proof.calls.filter((cmd) => cmd.includes('pm grant'))).toHaveLength(1); // restore only
});

it.each(['first-write', 'final-write', 'both-writes'] as const)(
  'preserves the result and restoration after %s',
  async (failure) => {
    const proof = fixture('boundaries', {}, failure);
    if (failure === 'both-writes') {
      await expect(proof.run()).rejects.toMatchObject({ errors: [proof.writes, proof.report], checkpoint });
      return;
    }
    await expect(proof.run()).rejects.toBe(failure === 'first-write' ? proof.writes : proof.report);
    expect(proof.result()).toMatchObject({
      passed: false,
      business: { checkpoint: 'passed', buildId },
      restoration: checkpoint
    });
  }
);

it.each(['missing-target', 'duplicate-target'] as const)(
  'rejects ambiguous cancellation replay (%s)',
  async (failure) => {
    const proof = fixture('recovery', {}, failure);
    await expect(proof.run()).rejects.toThrow(/cancel-import/);
    expect(proof.replay).not.toHaveBeenCalled();
  }
);

it('proves cancellation and the second preservation check before interrupting recovery', async () => {
  const proof = fixture('recovery', {}, 'cancel');
  await expect(proof.run()).rejects.toThrow(/Controlled import cancellation/);
  expect(proof.result()).toMatchObject({ passed: false, business: { invalidImports: 0, notificationIntentChecks: 2 } });
  expect(proof.replay.mock.calls[0]![1]?.timeout).toBeGreaterThan(180000);
});

it.each(['notification', undefined])(
  'rejects an incomplete successful replay for %s without acknowledging it',
  async (mode) => {
    const proof = fixture(
      mode,
      mode ? {} : { readingAction: { id: 'cold-1', from: 'oldest', to: 'newest' } },
      'partial'
    );
    await expect(proof.run()).rejects.toThrow('Incomplete Replay');
    expect(proof.calls.some((cmd) => cmd.includes('reading-proof-action-'))).toBe(false);
    if (mode) expect(proof.replay.mock.calls[0]![1]?.timeout).toBeGreaterThan(120000);
  }
);

it('publishes the notification proof with the consumed gesture', async () => {
  const proof = fixture('notification');
  await proof.run();
  expect(proof.result()).toMatchObject({ passed: true, business: { buildId }, restoration: checkpoint });
  expect(proof.result().replays).toEqual({
    'dev/review-remediation-proof/notification.ad': expect.stringMatching(/^[a-f0-9]{64}$/u)
  });
});

it('acknowledges the completed gesture without accepting an empty business run', async () => {
  const proof = fixture(undefined, { readingAction: { id: 'cold-1', from: 'oldest', to: 'newest' } });
  await expect(proof.run()).rejects.toThrow('Incomplete Release Hermes proof');
  expect(proof.calls.filter((cmd) => cmd.includes('reading-proof-action-'))).toHaveLength(1);
  expect(proof.result()).toMatchObject({ passed: false, restoration: checkpoint });
});
