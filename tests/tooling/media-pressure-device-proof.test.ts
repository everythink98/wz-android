vi.mock('../../scripts/android-artifact.mjs', () => ({
  checkAndroidArtifact: () => ({
    buildId: 'a'.repeat(32),
    sha256: createHash('sha256').update('fixture').digest('hex')
  })
}));
// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { temporaryDirectory } from './temporaryDirectory';
import path from 'node:path';
import { runAgentDevice } from '../../scripts/agent-device-runtime.mjs';
import { waitForMediaProofChange } from '../../dev/media-pressure-proof/wait-for-change';
import { mediaPressureClip } from '../../scripts/media-pressure-clip.mjs';
import {
  assertMediaPressureAvd,
  assertMediaPressureFrames,
  assertMediaPressureReceipt,
  driveMediaFullscreen,
  mediaPatternFrame,
  readMediaPressureIdentity
} from '../../scripts/run-media-pressure-device-proof.mjs';

const expected = { token: 'fixture-token', buildId: 'a'.repeat(32), versionCode: 7 };

it('rejects undersampling and detects near-black frames even with a bright controller or H.264 noise', () => {
  const oneFrame = 64 * 36;
  const frames = Buffer.alloc(oneFrame * 12, 116);
  expect(() => mediaPressureClip(frames)).toThrow('did not change');
  // A changed layout followed by the frozen handoff image is not proof of playback.
  frames.fill(168, 0, oneFrame * 5);
  frames[oneFrame * 8] = 234;
  frames.fill(119, oneFrame * 10, oneFrame * 11);
  expect(() => mediaPressureClip(frames)).toThrow('did not change');
  frames.fill(172, oneFrame * 7, oneFrame * 10);
  expect(mediaPressureClip(frames)).toEqual({ frames: 12, blackFrames: [] });
  frames.fill(2, oneFrame, oneFrame * 2);
  frames.fill(16, oneFrame * 4, oneFrame * 5);
  frames.fill(235, oneFrame * 4, oneFrame * 4 + 42);
  expect(mediaPressureClip(frames)).toEqual({ frames: 12, blackFrames: [1, 4] });
  expect(() => mediaPressureClip(frames.subarray(1))).toThrow(/Incomplete/);
  expect(() => mediaPressureClip(frames.subarray(0, oneFrame * 2))).toThrow(/Incomplete/);
});

it('rejects a black fullscreen entry even when the later sample and all release counters pass', () => {
  const frame = (name: string, offset: number) => {
    const data = Buffer.alloc(64 * 36 * 4);
    for (let pixel = 0; pixel < 64 * 36; pixel++) {
      if (offset >= 0) data[pixel * 4 + ((pixel + offset) % 3)] = 200;
      data[pixel * 4 + 3] = 255;
    }
    return mediaPatternFrame(name, { width: 64, height: 36, data });
  };
  const samples = [
    frame('video-sample-1', 0),
    frame('video-sample-2', 1),
    frame('091-20-await-fullscreen-exit-fullscreen-hold-start', 1),
    frame('091-20-await-fullscreen-exit-fullscreen-hold-end', 2)
  ];
  const ended = frame('video-sample-ended', 1);
  const rounds = [playbackRound(20, 105, true)];
  const twoRounds = [...rounds, playbackRound(25, 130, true)];
  expect(() => assertMediaPressureFrames(samples, rounds, ended)).not.toThrow();
  const wrongRound = samples.map((sample) => ({ ...sample, name: sample.name.replace('-20-await-', '-19-await-') }));
  expect(() => assertMediaPressureFrames(wrongRound, rounds, ended)).toThrow('fullscreen sample');
  expect(() => assertMediaPressureFrames(samples, rounds, null)).toThrow('Missing ended');
  expect(() => assertMediaPressureFrames(samples, rounds, { ...ended, colorPixels: 5 })).toThrow('ended player');
  expect(() => assertMediaPressureFrames(samples.slice(0, 3), rounds, ended)).toThrow('Missing');
  expect(() => assertMediaPressureFrames(samples, twoRounds, ended)).toThrow('Missing');
  expect(() => assertMediaPressureFrames([...samples, ...samples.slice(2)], twoRounds, ended)).toThrow(/Duplicate/);
  const black = frame(samples[2].name, -1);
  expect(black.blackPixels).toBe(64 * 36);
  expect(() => assertMediaPressureFrames(samples.with(2, black), rounds, ended)).toThrow('20-await-fullscreen-exit');
  expect(() => assertMediaPressureFrames(samples.with(2, frame(samples[2].name, 2)), rounds, ended)).toThrow(
    'unchanged'
  );

  // Android's immersive-mode hint can paint the entire upper letterbox while the video stays black.
  const portrait = Buffer.alloc(64 * 112 * 4);
  for (let pixel = 0; pixel < 64 * 32; pixel++) portrait[pixel * 4] = 200;
  const hintOnly = mediaPatternFrame(samples[2].name, { width: 64, height: 112, data: portrait });
  expect(() => assertMediaPressureFrames(samples.with(2, hintOnly), rounds, ended)).toThrow('No color pattern');
});

it.each([
  { failure: 'clock', epoch: ' ', elapsedMs: 0 },
  { failure: 'clock', epoch: '0', elapsedMs: 0 },
  { failure: 'clock', epoch: '1.5', elapsedMs: 0 },
  { failure: 'open', elapsedMs: 0 },
  { failure: 'headers', elapsedMs: 0 },
  { failure: 'tap', elapsedMs: 0 },
  { failure: 'proof', elapsedMs: 0 },
  // The default driver stops at 570s. Even an overrun must leave enough time to verify identity and close.
  { failure: 'deadline', elapsedMs: 570_000 },
  { failure: 'deadline', elapsedMs: 600_001 },
  { failure: 'proof', rounds: 25, elapsedMs: 610_000 },
  { failure: 'proof', rounds: 25, every: true, elapsedMs: 700_000 },
  { failure: 'proof', rounds: 100, every: true, elapsedMs: 1_400_000 },
  { failure: 'deadline', rounds: 100, every: true, elapsedMs: 3_000_000 }
])(
  'saves evidence and closes on $failure at $elapsedMs ms',
  async ({ failure, rounds = 20, every, elapsedMs, epoch = '100000' }) => {
    const directory = temporaryDirectory('media-open-failure-');
    const apk = path.join(directory, 'fixture.apk');
    writeFileSync(apk, 'fixture');
    const digest = createHash('sha256').update('fixture').digest('hex');
    const commands: string[] = [];
    const events: string[] = [];
    const timeouts: number[] = [];
    let now = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    let token: string | undefined;
    const open = vi.fn((args: string[]) => {
      if (failure === 'open') throw new Error('synthetic open failure');
      if (args[0] === 'snapshot') return JSON.stringify({ success: true, data: { nodes: [fullscreenButton()] } });
      if (args[0] === 'close') events.push('session-closed');
      return '';
    });
    const capture = vi.fn(
      (_cmd: string, _args: string[], _options: object, finish: (error: Error | null, data: Buffer) => void) => {
        const stdout = new EventEmitter();
        setImmediate(() => {
          const headers = Buffer.from([0, 0, 1, 0x67, 0, 0, 0, 1, 0x68, 0, 0]);
          stdout.emit('data', headers);
          if (failure === 'headers') return finish(null, headers);
          // A static screen may produce no new frame until it receives the tap.
          events.push('frame');
          const frame = Buffer.from([1, 0x65, 0xfe, 0, 0]);
          stdout.emit('data', frame);
          setImmediate(() => {
            if (!events.includes('tap')) finish(null, Buffer.concat([headers, frame]));
          });
        });
        return {
          stdout,
          kill() {
            events.push('cancel');
            setImmediate(() => {
              events.push('joined');
              finish(new Error('Canceled'), Buffer.alloc(0));
            });
          }
        };
      }
    );
    vi.resetModules();
    vi.doMock('../../scripts/agent-device-runtime.mjs', () => ({ runAgentDevice: open }));
    vi.doMock('node:child_process', () => ({
      execFile: capture,
      execFileSync: (command: string, args: string[], options: { timeout: number }) => {
        if (command === 'fixture-ffmpeg' && args[0] === '-version') return '';
        if (command !== 'adb') throw new Error('Unexpected program');
        timeouts.push(options.timeout);
        const shell = args.slice(2).join(' ');
        commands.push(shell);
        if (shell === 'emu avd name') return 'WZ_Performance_Isolated_20261201';
        if (shell === 'shell getprop ro.build.version.sdk') return '35';
        if (shell.startsWith('shell pm path ')) return 'package:/data/app/fixture/base.apk';
        if (shell.startsWith('shell sha256sum ')) return digest;
        if (shell.startsWith('shell dumpsys package '))
          return 'userId=10123\nfirstInstallTime=fixed\nversionCode=7\nUser 0: installed=true';
        if (shell === 'shell date +%s') return epoch;
        if (shell === 'shell pidof com.wz.reader.probe') return '123';
        if (shell.startsWith('shell dumpsys meminfo ')) return 'Native Heap: 120 150';
        if (shell.startsWith('shell am start ')) {
          token = shell.match(/token=([^&]+)/)?.[1];
          now = elapsedMs;
          return '';
        }
        if (shell.startsWith('shell run-as '))
          return JSON.stringify({
            ...complete(every ? 1 : 5),
            rounds,
            token,
            completedRounds: 0,
            phase: failure === 'proof' ? 'failed' : 'await-fullscreen-enter',
            error: failure === 'proof' ? 'Paused video advanced' : undefined
          });
        if (shell.startsWith('shell input tap')) {
          events.push('tap');
          throw new Error('synthetic tap failure');
        }
        if (/^(exec-out screencap|logcat |shell input keyevent)/.test(shell)) return '';
        throw new Error('Unexpected device request: ' + shell);
      }
    }));
    try {
      const { runMediaPressureDeviceProof } = await import('../../scripts/run-media-pressure-device-proof.mjs');
      const reasons: Record<string, string> = {
        clock: 'Device epoch unavailable',
        headers: 'before the first video frame',
        proof: 'Proof reported an error',
        deadline: 'Media pressure proof timed out'
      };
      await expect(
        runMediaPressureDeviceProof([
          '--serial',
          'emulator-fixture',
          '--apk',
          apk,
          '--ffmpeg',
          'fixture-ffmpeg',
          ...(rounds === 20 ? [] : ['--rounds', String(rounds)]),
          ...(every ? ['--every-round'] : []),
          '--output',
          path.join(directory, 'results')
        ])
      ).rejects.toThrow(reasons[failure] ?? `synthetic ${failure} failure`);
      expect(Math.max(...timeouts)).toBe(10_000);
      if (failure === 'clock') {
        expect(open).not.toHaveBeenCalled();
        return;
      }
      if (failure === 'proof' || failure === 'deadline') {
        const result = JSON.parse(readFileSync(path.join(directory, 'results', 'result.json'), 'utf8'));
        if (failure === 'proof')
          expect(result.rejectedReceipt).toMatchObject({ phase: 'failed', error: 'Paused video advanced', token });
        else expect(commands.some((command) => command.startsWith('shell run-as '))).toBe(false);
        expect(result.after).toEqual(result.before);
        expect(capture).not.toHaveBeenCalled();
        expect(events).toEqual(['session-closed']);
        return;
      }
      if (failure !== 'open') {
        expect(capture).toHaveBeenCalledTimes(1);
        expect(events).toEqual(
          failure === 'headers' ? ['session-closed'] : ['frame', 'tap', 'cancel', 'joined', 'session-closed']
        );
        return;
      }
      expect(open).toHaveBeenCalledTimes(1);
      expect(open).toHaveBeenCalledWith(
        expect.arrayContaining(['--device', 'WZ Performance Isolated 20261201']),
        expect.anything()
      );
      expect(
        commands.filter((command) => command.startsWith('exec-out screencap') || command.startsWith('shell input'))
      ).toEqual([]);
    } finally {
      clock.mockRestore();
      vi.doUnmock('../../scripts/agent-device-runtime.mjs');
      vi.doUnmock('node:child_process');
      vi.resetModules();
    }
  }
);

function playbackRound(index: number, created: number, external: boolean) {
  const a = created - 3;
  const b = created - 2;
  return {
    index,
    created,
    released: created,
    videoSerials: [a, b, a, created - 1, b, created],
    fullscreenRetention: external
      ? {
          serial: a,
          retainedMs: 750,
          startPosition: 3,
          startedPlaying: true,
          endPosition: 4,
          endedPlaying: false
        }
      : undefined
  };
}

function complete(externalEvery: 1 | 5 = 5) {
  let created = 0;
  const transitions = externalEvery === 1 ? 20 : 5;
  const roundResults = Array.from({ length: 20 }, (_, index) => {
    const external = index % externalEvery === 0 || index === 19;
    created += 5;
    return playbackRound(index, created, external);
  });
  return {
    ...expected,
    processSessionId: `process-${'b'.repeat(32)}`,
    isDev: false,
    isHermes: true,
    rounds: 20,
    minSeconds: 180,
    externalEvery,
    errors: [],
    phase: 'passed',
    completedRounds: 20,
    elapsedMs: 180_100,
    roundResults,
    created,
    released: created,
    peakPlayers: 4,
    livePlayers: 0,
    players: [],
    observerSubscriptions: 0,
    fullscreenEntries: transitions,
    fullscreenExits: transitions,
    backgroundEntries: transitions,
    foregroundReturns: transitions
  };
}

const fullscreenButton = (label = 'Enter fullscreen', y = 1084) => ({
  identifier: 'com.wz.reader.probe:id/exo_fullscreen',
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

function exitAttempt(receipt: ReturnType<typeof retainedFullscreen>, tap: () => void) {
  return (current: typeof receipt, label = 'Exit fullscreen') =>
    driveMediaFullscreen({
      receipt,
      snapshot: () => [fullscreenButton(label)],
      tap,
      readReceipt: () => current,
      wait: async () => {}
    });
}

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
    identifier: 'com.wz.reader.probe:id/texture_player_view',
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
  const tryExit = exitAttempt(receipt, tap);
  await expect(tryExit(receipt, 'Enter fullscreen')).rejects.toThrow('exit button');
  expect(tap).not.toHaveBeenCalled();
  await expect(tryExit({ ...receipt, fullscreenEntries: 2 })).rejects.toThrow('after two');
  expect(tap).toHaveBeenCalledTimes(2);
});

it('requires committed inline removal and retained native ownership before allowing fullscreen exit', async () => {
  const receipt = retainedFullscreen({ ...enteringFullscreen(), fullscreenEntries: 1 });
  const tap = vi.fn();
  const tryExit = exitAttempt(receipt, tap);
  for (const current of [
    { ...receipt, inlineVideoMounted: true },
    { ...receipt, players: [] },
    { ...receipt, players: [{ ...receipt.players[0], fullscreenActive: false }] }
  ]) {
    await expect(tryExit(current)).rejects.toThrow('retention lost');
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
  const apk = '/data/app/~~proof/com.wz.reader.probe-proof/base.apk';
  const identity = (info = dump, paths = 'package:' + apk, hash = 'c'.repeat(64)) =>
    readMediaPressureIdentity((command: string) => {
      if (command === 'dumpsys') return info;
      if (command === 'pm') return paths;
      if (command === 'sha256sum') return hash;
      throw new Error('Unexpected shell command');
    });
  expect(identity()).toEqual({
    uid: '10234',
    firstInstallTime: '2026-09-22 18:00:00',
    versionCode: 7,
    apkPath: apk,
    apkHash: 'c'.repeat(64)
  });
  expect(identity(dump.replace('userId=', 'appId=')).uid).toBe('10234');
  expect(() => identity(dump.replace('installed=true', 'installed=false'))).toThrow('user 0');
  expect(() => identity(dump, '')).toThrow('base.apk');
  expect(() => identity(dump, 'package:' + apk + '\npackage:/data/app/fixture/split.apk')).toThrow('base.apk');
  expect(() => identity(dump, undefined, '')).toThrow('hash');
});

it('requires every fullscreen and background transition when stress testing each round', () => {
  const stress = { ...expected, externalEvery: 1 };
  expect(() => assertMediaPressureReceipt(complete(1), stress, true)).not.toThrow();
  expect(() => assertMediaPressureReceipt(complete(), stress, true)).toThrow('workload');
  expect(() => assertMediaPressureReceipt(complete(1), expected, true)).toThrow('workload');
  expect(() => assertMediaPressureReceipt({ ...complete(1), fullscreenExits: 19 }, stress, true)).toThrow(
    'transitions'
  );
});

it('requires the same release process and settled real playback/fullscreen/background rounds', () => {
  expect(() => assertMediaPressureReceipt(complete(), expected, true)).not.toThrow();
  const extended = { ...expected, rounds: 25 };
  expect(() => assertMediaPressureReceipt(complete(), extended, true)).toThrow('workload');
  expect(() => assertMediaPressureReceipt({ ...complete(), rounds: 25 }, extended, true)).toThrow('Insufficient');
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
  late.created = late.released = late.created + 5;
  late.roundResults.push(playbackRound(20, late.created, true));
  expect(() => assertMediaPressureReceipt(late, expected, true)).toThrow('transitions');
  expect(() =>
    assertMediaPressureReceipt(
      { ...late, fullscreenEntries: 6, fullscreenExits: 6, backgroundEntries: 6, foregroundReturns: 6 },
      expected,
      true
    )
  ).not.toThrow();
});

it('rejects unsafe filenames before taking evidence from an interim receipt', () => {
  for (const fields of [{ phase: 'phase/../../elsewhere' }, { completedRounds: '../other' }]) {
    expect(() => assertMediaPressureReceipt({ ...complete(), ...fields }, expected)).toThrow(/phase or round/);
  }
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
    expect(() => assertMediaPressureReceipt(result, expected, true)).toThrow(`creation or release in round ${index}`);
  }
});

it('rejects an extra native player even when the last serial and release counters agree', () => {
  const extra = complete();
  const last = extra.roundResults.at(-1)!;
  extra.created += 1;
  extra.released = last.created = last.released = last.videoSerials[5] = extra.created;
  expect(() => assertMediaPressureReceipt(extra, expected, true)).toThrow('creation or release in round 19');
});

it('requires the same played A after recycling and fullscreen and the same HLS B after C plays', () => {
  const result = complete();
  const external = result.roundResults[5];
  for (const serial of [
    result.roundResults[0].fullscreenRetention!.serial,
    result.roundResults[4].created + 3,
    external.created
  ]) {
    external.fullscreenRetention!.serial = serial;
    expect(() => assertMediaPressureReceipt(result, expected, true)).toThrow('round');
  }
  const unexpected = complete();
  unexpected.roundResults[1].fullscreenRetention = unexpected.roundResults[0].fullscreenRetention;
  expect(() => assertMediaPressureReceipt(unexpected, expected, true)).toThrow('round');
  for (const visit of [2, 4, 5]) {
    const changed = complete();
    changed.roundResults[1].videoSerials[visit]--;
    expect(() => assertMediaPressureReceipt(changed, expected, true)).toThrow('reuse or eviction');
  }
});

it('bounds a stalled local agent CLI without contacting a device', () => {
  const directory = temporaryDirectory('media-proof-timeout-');
  const originalPath = process.env.PATH;
  try {
    let cli = path.join(directory, 'agent-device');
    if (process.platform === 'win32') {
      const bin = path.join(directory, 'node_modules/agent-device/bin');
      mkdirSync(bin, { recursive: true });
      writeFileSync(path.join(directory, 'agent-device.ps1'), "throw 'Must use local Node fixture'");
      cli = path.join(bin, 'agent-device.mjs');
    }
    writeFileSync(cli, '#!/usr/bin/env node\nsetInterval(() => {}, 1000);\n', { mode: 0o755 });
    process.env.PATH = [directory, path.dirname(process.execPath)].join(path.delimiter);
    expect(() => runAgentDevice([], { capture: true, echoCapture: false, timeout: 200 })).toThrow('ETIMEDOUT');
  } finally {
    process.env.PATH = originalPath;
  }
});
