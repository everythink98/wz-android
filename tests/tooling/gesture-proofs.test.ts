import { afterEach, expect, it, vi } from 'vitest';
import { temporaryDirectory } from './temporaryDirectory';

const argv = process.argv;
afterEach(() => {
  process.argv = argv;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.doUnmock('node:child_process');
  vi.doUnmock('node:fs');
  vi.doUnmock('node:timers/promises');
  vi.doUnmock('../../scripts/agent-device-runtime.mjs');
  vi.doUnmock('../../scripts/feed-gesture-plan.mjs');
  vi.doUnmock('../../scripts/feed-gesture-helpers.mjs');
  vi.doUnmock('../../scripts/device-screenshot.mjs');
  vi.doUnmock('../../scripts/touch-trace.mjs');
  vi.doUnmock('../../scripts/isolated-proof-avd.mjs');
  vi.doUnmock('../../scripts/android-artifact.mjs');
  vi.doUnmock('../../scripts/device-apk-install.mjs');
  vi.doUnmock('../../scripts/device-proof-build.mjs');
  vi.resetModules();
});

function fixture() {
  vi.stubEnv('ANDROID_HOME', 'fixture');
  vi.stubEnv('ANDROID_SERIAL', 'fixture');
  vi.spyOn(console, 'log').mockImplementation(() => {});
  process.argv = [process.execPath, 'fixture', temporaryDirectory('wz-gesture-')];
  const run = vi.fn<(...args: string[]) => void>();
  const snapshot = vi.fn<() => unknown[]>();
  const adb = vi.fn<(...args: string[]) => string>();
  vi.doMock('node:timers/promises', () => ({ setTimeout: async () => undefined }));
  vi.doMock('node:child_process', () => ({
    execFileSync(command: string, args: string[]) {
      expect([command, ...args.slice(0, 2)]).toEqual(['adb', '-s', 'fixture']);
      return adb(...args.slice(2));
    }
  }));
  vi.doMock('../../scripts/agent-device-runtime.mjs', () => ({
    prepareDeviceEvidence() {},
    runAgentDevice: (args: string[]) => run(...args),
    withAndroidGestures: (_serial: string, action: (entry: unknown) => unknown) => action({ run, snapshot })
  }));
  vi.doMock('../../scripts/touch-trace.mjs', async (original) => ({
    ...(await original<typeof import('../../scripts/touch-trace.mjs')>()),
    compileTouchTrace() {}
  }));
  return { run, snapshot, adb };
}

const rect = { x: 0, y: 0, width: 1000, height: 1000 };
function page(selected: string, offset = 0, minutes = 1, series = selected) {
  return [
    ...['yaohuo', 'linuxdo', 'all', 'v2ex'].map((name, i) => ({
      identifier: 'feed-source-' + name,
      label: name === selected ? '已选择' : name,
      rect: { ...rect, x: [750, 500, 0, 250][i], width: 250 }
    })),
    { identifier: 'feed-secondary-' + selected, rect },
    { identifier: 'feed-outcome-data-' + selected + '-default', rect },
    { identifier: 'notification-outcome-data-all', rect },
    ...(selected === 'v2ex' ? [] : [{ label: '发帖' }]),
    ...Array.from({ length: 32 }, (_, i) => ({
      type: 'android.widget.Button',
      identifier: `feed-row-${series}:${i}`,
      label: `Visible topic ${i}，${minutes} 分钟前`,
      rect: { ...rect, y: 180 + i * 100 - offset, height: 80 }
    }))
  ];
}

function feedTrace(source: string, kind: string, after: string, direction = -1, motion = 'stopped') {
  const { run, snapshot, adb } = fixture();
  process.argv.push(source);
  vi.doMock('../../scripts/feed-gesture-plan.mjs', () => ({
    feedGestures: () => [{ kind, direction, duration: kind === 'settling-vertical' ? 120 : 800 }]
  }));
  const traces: string[][] = [];
  let active = false;
  let samples = 0;
  let starts = 0;
  let steps = -1;
  let frames = 0;
  vi.doMock('../../scripts/device-screenshot.mjs', () => ({
    captureDeviceScreenshot() {
      // A late hierarchy dump may see both positions at rest even though the first screen frame was moving.
      const value = motion === 'no momentum' || frames++ ? 255 : 0;
      return { width: 100, height: 200, data: Buffer.alloc(100 * 200 * 4, value) };
    }
  }));
  run.mockImplementation((action) => {
    if (action === 'press') {
      active = false;
      steps = -1;
    }
  });
  snapshot.mockImplementation(() => {
    if (!active) return page(source, motion === 'bad start' && starts > 1 ? 24 : Math.max(steps, 0) * 350);
    if (kind === 'settling-vertical')
      return page(after, motion === 'stopped' ? 0 : 1500, 2, motion === 'lost rows' ? 'other' : after);
    if (kind !== 'fling-tap') return page(after);
    const tapped = traces.at(-1)!.filter((point) => point.split(',')[1] === '0').length === 2;
    if (tapped) {
      if (motion === 'lost rows') return page(source, 120, 2, 'other');
      if (motion === 'ignored') return page(source, 500, 2);
      return page(source, motion === 'drifting' && samples++ ? 123 : 120, 2);
    }
    return page(source, motion === 'slow tree' ? 1500 : 500);
  });
  adb.mockImplementation((command, payload) => {
    if (command !== 'shell' || !payload.includes('TouchTrace')) return '';
    samples = 0;
    const points = payload.split("'")[1].split(';');
    const path = points.map((point) => point.split(',').map(Number));
    const [end, , x, y] = path.at(-1)!;
    const restedDrag =
      path[0][3] > y && path.every((p) => p[2] === x) && path.some(([time, , , row]) => row === y && end - time > 100);
    if (restedDrag) {
      if (++steps === 0) starts++;
      active = false;
    } else {
      active = true;
      traces.push(points);
    }
    return points
      .map((point) => {
        const [time, action] = point.split(',');
        return [time, action, time].join(',');
      })
      .join(';');
  });
  return { adb, traces, execute: () => import('../../scripts/check-feed-gestures.mjs') };
}

it.each([
  ['beyond viewport', undefined],
  ['stopped', /actually scroll/],
  ['bad start', /BLOCKED_BY_ENV.*starting/],
  ['lost rows', /BLOCKED_BY_ENV/]
] as const)('measures vertical handoff by shared rows despite changes in relative time (%s)', async (motion, error) => {
  const { execute } = feedTrace('v2ex', 'settling-vertical', 'v2ex', 1, motion);
  if (error) await expect(execute()).rejects.toThrow(error);
  else await execute();
});

it('rejects an unintended page change during a short slow drag', async () => {
  await expect(feedTrace('v2ex', 'short-slow-horizontal', 'linuxdo').execute()).rejects.toThrow(/keep the source/);
});

it.each([
  ['v2ex', 'linuxdo', -1, true],
  ['v2ex', 'all', -1, false],
  ['v2ex', 'yaohuo', -1, false],
  ['yaohuo', 'yaohuo', -1, true],
  ['yaohuo', 'linuxdo', -1, false],
  ['linuxdo', 'v2ex', 1, true],
  ['linuxdo', 'yaohuo', 1, false]
] as const)('checks source order from %s to %s in direction %s', async (from, to, direction, valid) => {
  const { execute } = feedTrace(from, 'horizontal', to, direction);
  if (valid) await execute();
  else await expect(execute()).rejects.toThrow(/selected source/);
});

it.each([
  ['slow tree', undefined],
  ['ignored', /natural/i],
  ['bad start', /BLOCKED_BY_ENV.*starting/],
  ['lost rows', /BLOCKED_BY_ENV/],
  ['drifting', /stop the list momentum/i],
  ['no momentum', /BLOCKED_BY_ENV/]
] as const)('compares the same fling with and without a tap (%s)', async (motion, failure) => {
  const { execute, traces } = feedTrace('v2ex', 'fling-tap', 'v2ex', -1, motion);
  if (failure) await expect(execute()).rejects.toThrow(failure);
  else await execute();
  if (motion === 'no momentum' || motion === 'bad start') {
    expect(traces).toHaveLength(1);
    return;
  }
  expect(traces).toHaveLength(2);
  expect(traces[1].slice(0, traces[0].length)).toEqual(traces[0]);
});

it.each(['push', 'inject'])('releases the Feed jar after %s failure, even when cancellation fails', async (stage) => {
  const { adb, execute } = feedTrace('v2ex', 'horizontal', 'linuxdo');
  const primary = new Error(stage);
  const cancel = new Error('cancel');
  adb.mockImplementation((action, cmd) => {
    if ((stage === 'push' && action === 'push') || (action === 'shell' && cmd.includes('TouchTrace'))) throw primary;
    if (cmd === 'input') throw cancel;
    return '';
  });
  if (stage === 'push') await expect(execute()).rejects.toBe(primary);
  else await expect(execute()).rejects.toMatchObject({ errors: [primary, cancel] });
  const calls = adb.mock.calls;
  expect(calls.at(-1)).toEqual(['shell', 'rm', '-f', calls[0].at(-1)]);
  expect(calls.some((args) => args.includes('CANCEL'))).toBe(stage === 'inject');
});

it.each(['feed', 'notification'])(
  '%s requires visible pending and retraction on the first ordinary pull after CANCEL',
  async (screen) => {
    const { snapshot } = fixture();
    snapshot.mockReturnValue(page('yaohuo'));
    let starts = false;
    const sampled: string[] = [];
    vi.doMock('../../scripts/feed-gesture-helpers.mjs', async (original) => ({
      ...(await original<typeof import('../../scripts/feed-gesture-helpers.mjs')>()),
      captureRefreshIndicatorBlue(_serial: string, _out: string, name: string) {
        sampled.push(name);
        return { ...rect, blue: name.endsWith('pulling') || (name.endsWith('refreshing') && starts) ? 100 : 0 };
      }
    }));
    const run = () =>
      screen === 'feed'
        ? import('../../scripts/check-feed-refresh.mjs')
        : import('../../scripts/check-notification-refresh-cancel.mjs');
    await expect(run()).rejects.toThrow(/BLOCKED_BY_ENV/);
    vi.resetModules();
    starts = true;
    sampled.length = 0;
    await run();
    expect(sampled.at(-2)).toMatch(/refreshing$/);
    expect(sampled.at(-1)).toMatch(/settled$|refreshed$/);
  }
);

it('restores the input method and keeps all failures when the table report and jar removal fail', async () => {
  const { run, adb } = fixture();
  const directory = process.argv[2];
  process.argv = [process.execPath, 'fixture', '--serial', 'fixture', '--apk', 'fixture.apk'];
  const wait = new Error('wait');
  const report = new Error('report');
  const remove = new Error('remove');
  vi.doMock('../../scripts/isolated-proof-avd.mjs', () => ({
    readProofAvd: () => 'WZ_ForumSelection_Test_API35',
    sharedApi35Avd: 'shared'
  }));
  vi.doMock('../../scripts/android-artifact.mjs', () => ({ checkAndroidArtifact: () => ({}) }));
  vi.doMock('../../scripts/device-apk-install.mjs', () => ({
    readInstalledDeviceApk: () => ({}),
    installCheckedDeviceApk: () => ({ apkSha256: 'fixture' })
  }));
  vi.doMock('../../scripts/device-proof-build.mjs', () => ({ buildDeviceProof: vi.fn() }));
  vi.doMock('node:fs', () => ({
    mkdirSync() {},
    mkdtempSync: () => directory,
    writeFileSync() {
      throw report;
    }
  }));
  run.mockImplementation((action) => {
    if (action === 'wait') throw wait;
  });
  let ime = 'original';
  adb.mockImplementation((...args) => {
    if (args.at(-1) === 'default_input_method') return ime;
    if (args[0] === 'push') ime = 'test';
    if (args[1] === 'rm') throw remove;
    return '';
  });
  await expect(import('../../scripts/check-topic-table-gestures.mjs')).rejects.toMatchObject({
    errors: [wait, report, remove]
  });
  expect(run.mock.calls.map(([action]) => action)).toEqual(['open', 'wait', 'close']);
  expect(adb.mock.calls.at(-1)).toEqual(['shell', 'ime', 'set', 'original']);
});
