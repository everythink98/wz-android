// @vitest-environment node
import { expect, it, vi } from 'vitest';

async function runFixture({
  expandedByRunner = true,
  runner = 'reader',
  avd = runner === 'reader' ? 'WZ_Pixel_API_35' : 'WZ_Performance_Isolated_20261201',
  push,
  body = new Error('snapshot failed'),
  remote,
  expand,
  appearance
}: {
  expandedByRunner?: boolean;
  runner?: 'reader' | 'topic';
  avd?: string;
  push?: { error: unknown };
  body?: unknown;
  remote?: { error: unknown };
  expand?: { error: unknown };
  appearance?: { error: unknown };
} = {}) {
  const originalArgv = process.argv;
  let snapshots = 0;
  const remoteFiles = new Set<string>();
  const exec = vi.fn((_command: string, args: readonly string[]) => {
    if (args.includes('emu')) return `${avd}\nOK\n`;
    if (args.includes('getprop')) return '35';
    if (args.includes('push')) {
      remoteFiles.add(args.at(-1)!);
      if (push) throw push.error;
    }
    if (args.includes('rm')) {
      if (remote) throw remote.error;
      remoteFiles.delete(args.at(-1)!);
    }
    return '';
  });
  const device = vi.fn((args: readonly string[]) => {
    if (args[0] === 'snapshot') {
      if (runner === 'topic')
        return JSON.stringify({ data: { nodes: [{ identifier: 'visual-frame-topic.replies.populated-dark-full' }] } });
      if (snapshots++ === 0)
        return JSON.stringify({ data: { nodes: [{ label: expandedByRunner ? '展开外观' : '收起外观' }] } });
      throw body;
    }
    if (args[1] === 'label="展开外观"' && expand) throw expand.error;
    if (args[1] === 'label="收起外观"' && appearance) throw appearance.error;
    return '';
  });
  vi.resetModules();
  vi.stubEnv('ANDROID_SERIAL', 'emulator-5554');
  vi.stubEnv('ANDROID_HOME', 'fixture-sdk');
  vi.doMock('node:child_process', () => ({ execFileSync: exec }));
  vi.doMock('../../scripts/agent-device-runtime.mjs', () => ({
    prepareDeviceEvidence: vi.fn(),
    runAgentDevice: device
  }));
  let outcome: { kind: 'passed' } | { kind: 'failed'; error: unknown } = { kind: 'passed' };
  try {
    process.argv = [process.execPath, `scripts/check-${runner}-scroll-boundaries.mjs`, 'fixture', 'fixture-output'];
    if (runner === 'reader') await import('../../scripts/check-reader-scroll-boundaries.mjs');
    else await import('../../scripts/check-topic-scroll-boundaries.mjs');
  } catch (error) {
    outcome = { kind: 'failed', error };
  } finally {
    process.argv = originalArgv;
    vi.unstubAllEnvs();
    vi.doUnmock('node:child_process');
    vi.doUnmock('../../scripts/agent-device-runtime.mjs');
    vi.resetModules();
  }
  return { outcome, exec, device, body, remoteFiles };
}

it.each(['reader', 'topic'] as const)(
  '%s rejects an unrelated emulator before uploading or interacting with the app',
  async (runner) => {
    const result = await runFixture({ runner, avd: 'unrelated' });
    expect(result.outcome).toMatchObject({ kind: 'failed', error: { code: 'ERR_ASSERTION' } });
    expect(result.exec.mock.calls.some(([, args]) => args.includes('push'))).toBe(false);
    expect(result.device).not.toHaveBeenCalled();
  }
);

it.each(['reader', 'topic'] as const)(
  '%s cleans the partially pushed file after an ADB transfer failure',
  async (runner) => {
    const push = { error: new Error('ADB stopped after writing the first block') };
    const result = await runFixture({ runner, push });
    expect(result.outcome).toEqual({ kind: 'failed', error: push.error });
    expect(result.remoteFiles.size).toBe(0);
  }
);

it.each(['reader', 'topic'] as const)('%s uses distinct remote files when the clock repeats', async (runner) => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(0);
  try {
    const target = async () => {
      const result = await runFixture({ runner, push: { error: new Error('transfer interrupted') } });
      return result.exec.mock.calls.find(([, args]) => args.includes('push'))?.[1].at(-1);
    };
    const first = await target();
    const second = await target();
    expect(first).toBeTruthy();
    expect(second).toBeTruthy();
    expect(second).not.toBe(first);
  } finally {
    clock.mockRestore();
  }
});

it('retains collapse responsibility when the runner expansion command fails', async () => {
  const failure = new Error('appearance expansion');
  const result = await runFixture({ expand: { error: failure } });
  const remote = result.exec.mock.calls.findIndex(([, args]) => args.includes('rm'));
  const collapse = result.device.mock.calls.findIndex(([args]) => args[1] === 'label="收起外观"');
  expect(remote).toBeGreaterThanOrEqual(0);
  expect(collapse).toBeGreaterThanOrEqual(0);
  expect(result.exec.mock.invocationCallOrder[remote]).toBeLessThan(result.device.mock.invocationCallOrder[collapse]);
  if (result.outcome.kind !== 'failed') throw new Error('Expected expansion failure');
  expect(result.outcome.error).toBe(failure);
});

it('collapses runner-owned appearance even when removing its remote trace fails', async () => {
  const remote = new Error('remote cleanup');
  const result = await runFixture({ remote: { error: remote } });
  expect(result.device.mock.calls.some(([args]) => args[1] === 'label="收起外观"')).toBe(true);
  if (result.outcome.kind !== 'failed') throw new Error('Expected failures');
  if (!(result.outcome.error instanceof AggregateError)) throw new Error('Expected all causes');
  expect(result.outcome.error.errors).toEqual([result.body, remote]);
});

it('retains the body and both cleanup errors, including falsy thrown values', async () => {
  const result = await runFixture({ body: null, remote: { error: false }, appearance: { error: undefined } });
  expect(result.exec.mock.calls.some(([, args]) => args.includes('rm'))).toBe(true);
  expect(result.device.mock.calls.some(([args]) => args[1] === 'label="收起外观"')).toBe(true);
  if (result.outcome.kind !== 'failed') throw new Error('Expected failures');
  if (!(result.outcome.error instanceof AggregateError)) throw new Error('Expected all causes');
  expect(result.outcome.error.errors).toEqual([null, false, undefined]);
});

it('preserves user-owned appearance and the exact body failure when cleanup succeeds', async () => {
  const body = new Error('snapshot failed');
  const result = await runFixture({ expandedByRunner: false, body });
  expect(result.exec.mock.calls.some(([, args]) => args.includes('rm'))).toBe(true);
  expect(result.device.mock.calls.some(([args]) => args[1] === 'label="收起外观"')).toBe(false);
  expect(result.outcome).toEqual({ kind: 'failed', error: body });
});
