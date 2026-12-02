// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runAgentDevice } from '../../scripts/agent-device-runtime.mjs';
import { waitForMediaProofChange } from '../../dev/media-pressure-proof/wait-for-change';
import {
  assertMediaPressureAvd,
  assertMediaPressureReceipt,
  driveMediaFullscreen,
  mediaPressureIdentity
} from '../../scripts/run-media-pressure-device-proof.mjs';

const expected = { token: 'fixture-token', buildId: 'a'.repeat(32), versionCode: 7 };

it('leaves the screen and unknown session alone after the first session open fails', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'media-open-failure-'));
  const apk = path.join(directory, 'fixture.apk');
  writeFileSync(apk, 'fixture');
  const digest = createHash('sha256').update('fixture').digest('hex');
  const commands: string[] = [];
  const open = vi.fn(() => {
    throw new Error('synthetic open failure');
  });
  vi.resetModules();
  vi.doMock('../../scripts/agent-device-runtime.mjs', () => ({ runAgentDevice: open }));
  vi.doMock('node:child_process', () => ({
    execFileSync: (command: string, args: string[]) => {
      if (command !== 'adb') throw new Error('Unexpected program');
      const shell = args.slice(2).join(' ');
      commands.push(shell);
      if (shell === 'emu avd name') return 'WZ_Performance_Isolated_20261201';
      if (shell === 'shell getprop ro.build.version.sdk') return '35';
      if (shell.startsWith('shell pm path ')) return 'package:/data/app/fixture/base.apk';
      if (shell.startsWith('shell sha256sum ')) return digest;
      if (shell.startsWith('shell dumpsys package '))
        return 'userId=10123\nfirstInstallTime=fixed\nversionCode=7\nUser 0: installed=true';
      if (shell === 'shell date +%s') return '100000';
      throw new Error('Unexpected device request: ' + shell);
    }
  }));
  try {
    const { runMediaPressureDeviceProof } = await import('../../scripts/run-media-pressure-device-proof.mjs');
    await expect(
      runMediaPressureDeviceProof([
        '--serial',
        'emulator-fixture',
        '--apk',
        apk,
        '--output',
        path.join(directory, 'results')
      ])
    ).rejects.toThrow('synthetic open failure');
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith(
      expect.arrayContaining(['--device', 'WZ Performance Isolated 20261201']),
      expect.anything()
    );
    expect(
      commands.filter((command) => command.startsWith('exec-out screencap') || command.startsWith('shell input'))
    ).toEqual([]);
  } finally {
    vi.doUnmock('../../scripts/agent-device-runtime.mjs');
    vi.doUnmock('node:child_process');
    vi.resetModules();
    rmSync(directory, { recursive: true, force: true });
  }
});
function complete() {
  let created = 0;
  const roundResults = Array.from({ length: 20 }, (_, index) => {
    const external = index % 5 === 0 || index === 19;
    created += external ? 4 : 3;
    return {
      index,
      created,
      released: created,
      fullscreenRetention: external
        ? {
            serial: created - 1,
            retainedMs: 750,
            startPosition: 3,
            startedPlaying: true,
            endPosition: 4,
            endedPlaying: false
          }
        : undefined
    };
  });
  return {
    ...expected,
    processSessionId: `process-${'b'.repeat(32)}`,
    isDev: false,
    isHermes: true,
    rounds: 20,
    minSeconds: 180,
    externalEvery: 5,
    errors: [],
    phase: 'passed',
    completedRounds: 20,
    elapsedMs: 180_100,
    roundResults,
    created,
    released: created,
    peakPlayers: 2,
    livePlayers: 0,
    players: [],
    observerSubscriptions: 0,
    fullscreenEntries: 5,
    fullscreenExits: 5,
    backgroundEntries: 5,
    foregroundReturns: 5
  };
}

const fullscreenButton = (label = 'Enter fullscreen', y = 1084) => ({
  identifier: 'com.wz.reader:id/exo_fullscreen',
  label,
  enabled: true,
  visibleToUser: true,
  hittable: true,
  rect: { x: 823, y, width: 126, height: 126 }
});
const enteringFullscreen = () => ({
  token: 'current-proof',
  phase: 'await-fullscreen-enter',
  fullscreenEntries: 0,
  fullscreenExits: 0
});
const retainedFullscreen = (receipt: ReturnType<typeof enteringFullscreen>) => ({
  ...receipt,
  phase: 'await-fullscreen-exit',
  inlineVideoMounted: false,
  fullscreenRetention: { serial: 3, committedAt: 1000 },
  players: [{ serial: 3, fullscreen: true, fullscreenActive: true, detachedAt: 990 }]
});

it('immediately taps the observed native fullscreen rectangle and requires its enter receipt', async () => {
  const receipt = enteringFullscreen();
  let current: ReturnType<typeof enteringFullscreen> | ReturnType<typeof retainedFullscreen> = receipt;
  const events: string[] = [];
  const snapshot = vi.fn(() => {
    events.push('snapshot');
    return [fullscreenButton()];
  });
  const tap = vi.fn(() => {
    events.push('tap');
    current = retainedFullscreen({ ...receipt, fullscreenEntries: 1 });
  });
  await driveMediaFullscreen({ receipt, snapshot, tap, readReceipt: () => current, wait: async () => {} });
  expect(events).toEqual(['snapshot', 'tap']);
  expect(tap).toHaveBeenCalledExactlyOnceWith(886, 1147, fullscreenButton());
});

it('recovers one missed fullscreen click by revealing actual controls and taking a fresh rectangle', async () => {
  const receipt = enteringFullscreen();
  let current: ReturnType<typeof enteringFullscreen> | ReturnType<typeof retainedFullscreen> = receipt;
  const frame = {
    identifier: 'com.wz.reader:id/texture_player_view',
    enabled: true,
    visibleToUser: true,
    rect: { x: 33, y: 709, width: 921, height: 517 }
  };
  const snapshot = vi
    .fn()
    .mockReturnValueOnce([fullscreenButton()])
    .mockReturnValueOnce([frame])
    .mockReturnValueOnce([fullscreenButton('Enter fullscreen', 1000)]);
  const tap = vi.fn((_x: number, y: number) => {
    if (y === 1063) current = retainedFullscreen({ ...receipt, fullscreenEntries: 1 });
  });
  await driveMediaFullscreen({ receipt, snapshot, tap, readReceipt: () => current, wait: async () => {} });
  expect(snapshot.mock.calls.map(([name]) => name)).toEqual(['attempt-1', 'attempt-2', 'attempt-2-revealed']);
  expect(tap.mock.calls.map(([x, y]) => [x, y])).toEqual([
    [886, 1147],
    [494, 968],
    [886, 1063]
  ]);
});

it('requires the exit event for exiting and never retries beyond two observed button clicks', async () => {
  const receipt = retainedFullscreen({ ...enteringFullscreen(), fullscreenEntries: 1 });
  let current = receipt;
  const observations: string[] = [];
  const tap = vi.fn(() => {
    observations.push('tap');
    current = { ...receipt, phase: 'fullscreen-exited', fullscreenExits: 1 };
  });
  const wait = vi.fn(async (ms: number) => {
    observations.push(`wait:${ms}`);
  });
  await driveMediaFullscreen({
    receipt,
    snapshot: () => [fullscreenButton('Exit fullscreen')],
    tap,
    readReceipt: () => current,
    screenshot: (name: string) => observations.push(name),
    wait
  });
  expect(tap).toHaveBeenCalledTimes(1);
  expect(wait).toHaveBeenNthCalledWith(1, 750);
  expect(observations.slice(0, 4)).toEqual(['fullscreen-hold-start', 'wait:750', 'fullscreen-hold-end', 'tap']);

  tap.mockClear();
  await expect(
    driveMediaFullscreen({
      receipt,
      snapshot: () => [fullscreenButton('Enter fullscreen')],
      tap,
      readReceipt: () => receipt,
      wait: async () => {}
    })
  ).rejects.toThrow('exit button');
  expect(tap).not.toHaveBeenCalled();
  await expect(
    driveMediaFullscreen({
      receipt,
      snapshot: () => [fullscreenButton('Exit fullscreen')],
      tap,
      readReceipt: () => ({ ...receipt, fullscreenEntries: 2 }),
      wait: async () => {}
    })
  ).rejects.toThrow('after two');
  expect(tap).toHaveBeenCalledTimes(2);
});

it('requires committed inline removal and retained native ownership before allowing fullscreen exit', async () => {
  const receipt = retainedFullscreen({ ...enteringFullscreen(), fullscreenEntries: 1 });
  const tap = vi.fn();
  for (const current of [
    { ...receipt, inlineVideoMounted: true },
    { ...receipt, players: [] },
    { ...receipt, players: [{ ...receipt.players[0], fullscreenActive: false }] }
  ]) {
    await expect(
      driveMediaFullscreen({
        receipt,
        snapshot: () => [fullscreenButton('Exit fullscreen')],
        tap,
        readReceipt: () => current,
        wait: async () => {}
      })
    ).rejects.toThrow('retention lost');
  }
  expect(tap).not.toHaveBeenCalled();
  const completed = complete();
  completed.roundResults[0].fullscreenRetention!.retainedMs = 599;
  expect(() => assertMediaPressureReceipt(completed, expected, true)).toThrow('600ms');
  for (const mutation of [
    { startedPlaying: false },
    { startPosition: NaN },
    { endPosition: NaN },
    { endPosition: 3.2 }
  ]) {
    const stalled = complete();
    Object.assign(stalled.roundResults[0].fullscreenRetention!, mutation);
    expect(() => assertMediaPressureReceipt(stalled, expected, true)).toThrow('native playback position');
  }
});

it('wakes and clears its polling timer from an event when Android JS timers never advance', async () => {
  vi.useFakeTimers();
  const changes = new Set<() => void>();
  try {
    const pending = waitForMediaProofChange(changes);
    expect(changes.size).toBe(1);
    expect(vi.getTimerCount()).toBe(1);
    for (const notify of changes) notify();
    await pending;
    expect(changes.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    const foreground = waitForMediaProofChange(changes);
    await vi.advanceTimersByTimeAsync(100);
    await foreground;
    expect(changes.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it('never invents a fullscreen tap when no visible native target was observed', async () => {
  const receipt = enteringFullscreen();
  const tap = vi.fn();
  await expect(
    driveMediaFullscreen({
      receipt,
      snapshot: () => [{ ...fullscreenButton(), visibleToUser: false }],
      tap,
      readReceipt: () => receipt,
      wait: async () => {}
    })
  ).rejects.toThrow('No visible');
  expect(tap).not.toHaveBeenCalled();
});

it('restricts driving to the dedicated AVD and a complete installed APK identity', () => {
  expect(() => assertMediaPressureAvd('WZ_Performance_Isolated_20261201')).not.toThrow();
  expect(() => assertMediaPressureAvd('WZ_ImageRuntime_Test_API35')).not.toThrow();
  expect(() => assertMediaPressureAvd('WZ_ImageRuntime_Test_API35\r\r\nOK\r\r\n')).not.toThrow();
  expect(() => assertMediaPressureAvd('WZ_ReaderStorage_Test_API35')).toThrow('Refusing');
  const dump =
    '  userId=10234\n  versionCode=7 minSdk=24\n  firstInstallTime=2026-09-22 18:00:00\n  User 0: installed=true hidden=false';
  const apk = '/data/app/~~proof/com.wz.reader-proof/base.apk';
  expect(mediaPressureIdentity(dump, apk, 'c'.repeat(64))).toEqual({
    uid: '10234',
    firstInstallTime: '2026-09-22 18:00:00',
    versionCode: 7,
    apkPath: apk,
    apkHash: 'c'.repeat(64)
  });
  expect(mediaPressureIdentity(dump.replace('userId=', 'appId='), apk, 'c'.repeat(64)).uid).toBe('10234');
  expect(() => mediaPressureIdentity(dump.replace('installed=true', 'installed=false'), apk, 'c'.repeat(64))).toThrow(
    'user 0'
  );
  expect(() => mediaPressureIdentity(dump, '', 'c'.repeat(64))).toThrow('base.apk');
  expect(() => mediaPressureIdentity(dump, apk, '')).toThrow('hash');
});

it('requires the same release process and settled real playback/fullscreen/background rounds', () => {
  expect(() => assertMediaPressureReceipt(complete(), expected, true)).not.toThrow();
  for (const changed of [
    { token: 'stale-token' },
    { buildId: 'd'.repeat(32) },
    { versionCode: 8 },
    { isDev: true },
    { isHermes: false },
    { rounds: 19 },
    { minSeconds: 1 },
    { phase: 'failed' },
    { phase: 'await-fullscreen-exit' },
    { errors: ['decoder failed'] },
    { completedRounds: 19 },
    { elapsedMs: 179_999 },
    { roundResults: [] },
    { released: 59 },
    { livePlayers: 1 },
    { players: [{}] },
    { observerSubscriptions: 1 },
    { peakPlayers: 3 },
    { fullscreenEntries: 4 },
    { fullscreenExits: 4 },
    { backgroundEntries: 4 },
    { foregroundReturns: 4 }
  ])
    expect(() => assertMediaPressureReceipt({ ...complete(), ...changed }, expected, true)).toThrow();
  expect(() =>
    assertMediaPressureReceipt(complete(), { ...expected, processSessionId: `process-${'f'.repeat(32)}` }, true)
  ).toThrow('restarted');
  const late = complete();
  late.completedRounds = 21;
  late.created = late.released = late.created + 4;
  late.roundResults.push({
    index: 20,
    created: late.created,
    released: late.released,
    fullscreenRetention: {
      serial: late.created - 1,
      retainedMs: 750,
      startPosition: 3,
      startedPlaying: true,
      endPosition: 4,
      endedPlaying: false
    }
  });
  expect(() => assertMediaPressureReceipt(late, expected, true)).toThrow('transitions');
  expect(() =>
    assertMediaPressureReceipt(
      { ...late, fullscreenEntries: 6, fullscreenExits: 6, backgroundEntries: 6, foregroundReturns: 6 },
      expected,
      true
    )
  ).not.toThrow();
});

it('rejects frozen counters and missing allocations for recycled audio/video rounds', () => {
  const frozen = complete();
  for (const round of frozen.roundResults) round.created = round.released = 4;
  frozen.created = frozen.released = 4;
  expect(() => assertMediaPressureReceipt(frozen, expected, true)).toThrow('round');
  for (const [index, insufficient] of [
    [1, 1],
    [1, 2],
    [5, 3]
  ]) {
    const result = complete();
    const round = result.roundResults[index];
    round.created = round.released = result.roundResults[index - 1].created + insufficient;
    if (round.fullscreenRetention) round.fullscreenRetention.serial = round.created - 1;
    expect(() => assertMediaPressureReceipt(result, expected, true)).toThrow('round');
  }
});

it('requires the retained fullscreen player to come from the current recycle and precede the post-exit player', () => {
  const result = complete();
  const external = result.roundResults[5];
  for (const serial of [
    result.roundResults[0].fullscreenRetention!.serial,
    result.roundResults[4].created + 2,
    external.created
  ]) {
    external.fullscreenRetention!.serial = serial;
    expect(() => assertMediaPressureReceipt(result, expected, true)).toThrow('round');
  }
  const unexpected = complete();
  unexpected.roundResults[1].fullscreenRetention = unexpected.roundResults[0].fullscreenRetention;
  expect(() => assertMediaPressureReceipt(unexpected, expected, true)).toThrow('round');
  const extra = complete();
  extra.roundResults[19].created = extra.roundResults[19].released = ++extra.created;
  extra.released = extra.created;
  expect(() => assertMediaPressureReceipt(extra, expected, true)).not.toThrow();
});

it.runIf(process.platform === 'win32')('bounds a stalled local agent CLI without contacting a device', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'media-proof-timeout-'));
  const originalPath = process.env.PATH;
  try {
    const bin = path.join(directory, 'node_modules/agent-device/bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(path.join(directory, 'agent-device.ps1'), "throw 'Must use local Node fixture'");
    writeFileSync(path.join(bin, 'agent-device.mjs'), 'setInterval(() => {}, 1000);');
    process.env.PATH = directory;
    expect(() => runAgentDevice([], { capture: true, echoCapture: false, timeout: 200 })).toThrow('ETIMEDOUT');
  } finally {
    process.env.PATH = originalPath;
    expect(path.dirname(path.resolve(directory))).toBe(path.resolve(tmpdir()));
    rmSync(directory, { recursive: true, force: true });
  }
});
