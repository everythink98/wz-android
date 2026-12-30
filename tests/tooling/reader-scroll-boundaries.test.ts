// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { expectProofCauses, type ProofOutcome } from './proofErrors';

type RailSample = {
  category: string;
  movement?: number;
  after?: 'renamed' | 'duplicate' | 'hidden' | 'different source';
};

function readerNodes(sample: RailSample, surface: 'more' | 'rail', offset: number, released: boolean) {
  const button = (label: string, x: number, y: number, width: number, parentIndex: number) => ({
    type: 'android.widget.Button',
    label,
    parentIndex,
    rect: { x, y, width, height: 126 },
    visibleToUser: true
  });
  if (surface === 'more')
    return [
      {
        identifier: 'more-scroll',
        type: 'android.widget.ScrollView',
        rect: { x: 0, y: 180, width: 1080, height: 1750 }
      },
      button('收起外观', 32, 600 + offset, 800, 0)
    ];
  const change = released && sample.after;
  const target = button(change === 'renamed' ? '摄影' : sample.category, 398 + offset, 283, 172, 2);
  return [
    { identifier: 'feed-source-v2ex', label: change === 'different source' ? 'V2EX' : 'V2EX，已选择' },
    { identifier: 'feed-secondary-v2ex', rect: { x: 0, y: 283, width: 1080, height: 127 } },
    { type: 'android.widget.HorizontalScrollView', parentIndex: 1, rect: { x: 16, y: 283, width: 887, height: 126 } },
    button('全部，已选择', 16, 283, 127 + offset, 2),
    { ...target, visibleToUser: change !== 'hidden' },
    button(change === 'duplicate' ? sample.category : '推广', 570 + offset, 283, 127, 2),
    button('分享创造', 856 + offset, 283, 47 - offset, 2),
    button(sample.category, 398, 640, 172, 1)
  ];
}

async function runFixture({
  expandedByRunner = true,
  runner = 'reader',
  avd = runner === 'reader' ? 'WZ_Pixel_API_35' : 'WZ_Performance_Isolated_20261201',
  push,
  body = new Error('snapshot failed'),
  remote,
  expand,
  appearance,
  sample
}: {
  expandedByRunner?: boolean;
  runner?: 'reader' | 'topic';
  avd?: string;
  push?: { error: unknown };
  body?: unknown;
  remote?: { error: unknown };
  expand?: { error: unknown };
  appearance?: { error: unknown };
  sample?: RailSample;
} = {}) {
  const originalArgv = process.argv;
  let snapshots = 0;
  let surface: 'more' | 'rail' = 'more';
  let offset = 0;
  let released = false;
  let results: unknown[] = [];
  const terminals: [string, number][] = [];
  const remoteFiles = new Set<string>();
  const exec = vi.fn((_command: string, args: readonly string[]) => {
    if (args.includes('emu')) return `${avd}\nOK\n`;
    if (args.includes('getprop')) return '35';
    const trace = args.at(-1)?.match(/ TouchTrace '([^']+)'$/);
    if (sample && trace) {
      const actions = trace[1].split(';').map((point) => Number(point.split(',')[1]));
      terminals.push([surface, actions.at(-1)!]);
      released = true;
      offset = surface === 'rail' ? (sample.movement ?? -81) : -81;
      return [0, 30, 60, 90, 120, 150, 180, 210, 240, 270, 300, 420, 450]
        .map((time, index) => `${time},${actions[index]},${time}`)
        .join(';');
    }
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
    if (sample && args[1] === 'id="feed-source-v2ex"') {
      surface = 'rail';
      released = false;
      offset = 0;
    }
    if (sample && args[0] === 'gesture') {
      offset = Number(args[surface === 'rail' ? 4 : 5]) < 0 ? -90 : 0;
      released = false;
    }
    if (args[0] === 'snapshot') {
      if (runner === 'topic')
        return JSON.stringify({ data: { nodes: [{ identifier: 'visual-frame-topic.replies.populated-dark-full' }] } });
      if (snapshots++ === 0)
        return JSON.stringify({ data: { nodes: [{ label: expandedByRunner ? '展开外观' : '收起外观' }] } });
      if (sample) {
        const nodes = readerNodes(sample, surface, offset, released).map((node, index) => ({ index, ...node }));
        return JSON.stringify({ data: { nodes } });
      }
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
  vi.doMock('node:timers/promises', () => ({ setTimeout: async () => {} }));
  vi.doMock('node:fs', () => ({
    writeFileSync: (_path: string, data: string) => {
      results = JSON.parse(data).results;
    }
  }));
  vi.doMock('../../scripts/agent-device-runtime.mjs', () => ({
    prepareDeviceEvidence: vi.fn(),
    withAndroidGestures: (_serial: string, action: (controls: { run: (...args: string[]) => string }) => unknown) =>
      action({ run: (...args) => device(args) })
  }));
  let outcome: ProofOutcome = { kind: 'passed' };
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
    vi.doUnmock('node:timers/promises');
    vi.doUnmock('node:fs');
    vi.doUnmock('../../scripts/agent-device-runtime.mjs');
    vi.resetModules();
  }
  return { outcome, exec, device, body, remoteFiles, results, terminals };
}

it.each([
  ['macOS', -81],
  ['程序员', -77],
  ['游戏', -85]
] as const)(
  'measures both reversals on the same visible %s category even when another row shares its label',
  async (category, movement) => {
    const result = await runFixture({ sample: { category, movement } });
    expect(result.outcome).toEqual({ kind: 'passed' });
    expect(result.terminals).toEqual([
      ['more', 1],
      ['more', 3],
      ['rail', 1],
      ['rail', 3]
    ]);
    expect(result.results).toMatchObject([
      { surface: 'more', terminal: 'UP', movement: -81 },
      { surface: 'more', terminal: 'CANCEL', movement: -81 },
      { surface: 'rail', terminal: 'UP', movement },
      { surface: 'rail', terminal: 'CANCEL', movement }
    ]);
  }
);

it.each(['renamed', 'duplicate', 'hidden', 'different source'] as const)(
  'keeps only the two measured vertical reversals when the category is ambiguous or unavailable (%s)',
  async (after) => {
    const result = await runFixture({ sample: { category: 'macOS', after } });
    expect(result.outcome).toMatchObject({ kind: 'failed', error: { code: 'ERR_ASSERTION' } });
    expect(result.results).toMatchObject([
      { surface: 'more', movement: -81 },
      { surface: 'more', movement: -81 }
    ]);
    expect(result.remoteFiles.size).toBe(0);
  }
);

it.each([-76, -86])('reports the measured %i px displacement and fails beyond the 4 px tolerance', async (movement) => {
  const result = await runFixture({ sample: { category: '程序员', movement } });
  expect(result.results.slice(2)).toMatchObject([
    { movement, expected: -81 },
    { movement, expected: -81 }
  ]);
  expect(result.outcome).toMatchObject({ kind: 'failed', error: { code: 'ERR_ASSERTION' } });
});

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
  expectProofCauses(result.outcome, result.body, remote);
});

it('retains the body and both cleanup errors, including falsy thrown values', async () => {
  const result = await runFixture({ body: null, remote: { error: false }, appearance: { error: undefined } });
  expect(result.exec.mock.calls.some(([, args]) => args.includes('rm'))).toBe(true);
  expect(result.device.mock.calls.some(([args]) => args[1] === 'label="收起外观"')).toBe(true);
  expectProofCauses(result.outcome, null, false, undefined);
});

it('preserves user-owned appearance and the exact body failure when cleanup succeeds', async () => {
  const body = new Error('snapshot failed');
  const result = await runFixture({ expandedByRunner: false, body });
  expect(result.exec.mock.calls.some(([, args]) => args.includes('rm'))).toBe(true);
  expect(result.device.mock.calls.some(([args]) => args[1] === 'label="收起外观"')).toBe(false);
  expect(result.outcome).toEqual({ kind: 'failed', error: body });
});
