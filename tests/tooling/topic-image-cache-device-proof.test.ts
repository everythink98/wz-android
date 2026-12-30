vi.mock('../../scripts/android-artifact.mjs', () => ({
  checkAndroidArtifact: () => ({ buildId, sha256: digest })
}));
// @vitest-environment node
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { temporaryDirectory } from './temporaryDirectory';

const buildId = 'a'.repeat(32);
const digest = createHash('sha256').update('fixture').digest('hex');

it.each([
  'stable',
  'missing-dev',
  'string-hermes',
  'denied',
  'restarted-during-dump',
  'reused-pid',
  'wrong-process'
] as const)('separates natural image-cache residency from the final app dump (%s)', async (scenario) => {
  const scratch = path.resolve('.codex-tmp');
  mkdirSync(scratch, { recursive: true });
  const directory = temporaryDirectory('test-image-memory-', scratch);
  const apk = path.join(directory, 'fixture.apk');
  const output = path.join(directory, 'results');
  writeFileSync(apk, 'fixture');
  const argv = process.argv;
  const memoryCommands: string[] = [];
  const selections: [number, number][] = [];
  let clock = 1_000;
  let idleSince = clock;
  let message = new URL('wztopicimagecache://run');
  let loads = 0;
  let animationFrame = 0;
  const cached = new Set<number>();
  const box = { x: 0, y: 0, width: 64, height: 48 };
  const boxes = { upper: box, lower: { ...box, y: 48 } };
  vi.resetModules();
  vi.spyOn(Date, 'now').mockImplementation(() => clock);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.doMock('node:timers/promises', () => ({
    setTimeout: async (ms: number) => {
      clock += ms;
    }
  }));
  vi.doMock('pngjs', () => ({
    PNG: {
      sync: {
        read: () => {
          const data = Buffer.alloc(64 * 96 * 4);
          if (animationFrame++ % 2) data.fill(255, 0, 64 * 48 * 4);
          return { width: 64, height: 96, data };
        }
      }
    }
  }));
  vi.doMock('node:child_process', () => ({
    execFileSync: (exe: string, args: string[]) => {
      expect([exe, ...args.slice(0, 2)]).toEqual(['adb', '-s', 'fixture']);
      const command = args.slice(2).join(' ');
      if (command === 'emu avd name') return 'WZ_Performance_Isolated_20261201';
      if (command === 'shell getprop ro.build.version.sdk') return '35';
      if (command.startsWith('shell pm path ')) return 'package:/data/app/fixture/base.apk';
      if (command.startsWith('shell sha256sum ')) return digest;
      if (command.startsWith('shell dumpsys package '))
        return 'appId=10000\nfirstInstallTime=fixed\nversionCode=7\nUser 0: installed=true';
      if (command.startsWith('shell am start ')) {
        message = new URL(args[args.indexOf('-d') + 1]!.replaceAll("'", ''));
        const topic = Number(message.searchParams.get('topic') ?? NaN);
        selections.push([topic, Number(message.searchParams.get('page') ?? NaN)]);
        if (topic && !cached.has(topic)) {
          cached.add(topic);
          loads++;
        }
        if (!topic) idleSince = clock;
        return '';
      }
      if (command.startsWith('shell run-as ')) {
        if (scenario === 'denied') throw new Error('run-as: permission denied');
        const topic = Number(message.searchParams.get('topic'));
        if (!topic && clock - idleSince >= 300_000) cached.clear();
        return JSON.stringify({
          token: message.searchParams.get('token'),
          step: Number(message.searchParams.get('step')),
          topic,
          page: Number(message.searchParams.get('page')),
          phase: topic ? 'displayed' : 'idle',
          isHermes: scenario === 'string-hermes' ? 'false' : true,
          isDev: scenario === 'missing-dev' ? undefined : false,
          catalogSize: 256,
          pagesPerTopic: 4,
          installedVersionCode: 7,
          catalog: { count: 256, lastIndex: 255 },
          buildId,
          processSessionId: `process-${'b'.repeat(32)}`,
          cached: cached.size,
          loads,
          geometry: { idle: boxes, displayed: boxes }
        });
      }
      if (command === 'exec-out screencap -p') return Buffer.alloc(0);
      if (command === 'shell pidof com.wz.reader.probe')
        return scenario === 'restarted-during-dump' && memoryCommands.length ? '42' : '41';
      if (command === 'shell cat /proc/41/stat') {
        const started = scenario === 'reused-pid' && memoryCommands.length ? '900' : '800';
        return `41 (com.wz.reader.probe) S ${Array(18).fill('0').join(' ')} ${started} 0 0`;
      }
      if (command.startsWith('shell dumpsys meminfo ')) {
        memoryCommands.push(command);
        const local = command.includes('--local -s');
        const name = scenario === 'wrong-process' ? 'other' : 'com.wz.reader.probe';
        return (
          `Uptime: ${clock} Realtime: ${clock}\n** MEMINFO in pid 41 [${name}] **\n` +
          (local ? '' : ' Native Heap 1 2 3 4 5 6 500 400 100\n Dalvik Heap 1 2 3 4 5 6 800 600 200\n') +
          ' Java Heap: 100\n Native Heap: 200\n Graphics: 40\n TOTAL PSS: 1,234 TOTAL RSS: 2,345\n' +
          (local ? '' : ' Views: 42 ViewRootImpl: 1\n')
        );
      }
      throw new Error(`Unexpected fixture command ${command}`);
    }
  }));
  try {
    process.argv = [argv[0]!, 'runner', '--serial', 'fixture', '--apk', apk, '--build-id', buildId, '--output', output];
    const run = import('../../scripts/run-topic-image-cache-proof.mjs');
    if (scenario === 'missing-dev' || scenario === 'string-hermes' || scenario === 'denied') {
      await expect(run).rejects.toThrow(scenario === 'denied' ? 'BLOCKED_BY_ENV' : 'Expected Release Hermes');
      expect(memoryCommands).toEqual([]);
      return;
    }
    if (scenario !== 'stable') {
      await expect(run).rejects.toThrow(/process/i);
      const result = JSON.parse(readFileSync(path.join(output, 'summary.json'), 'utf8'));
      expect(result.passed).toBe(false);
      expect(result.initialMemory).toBeUndefined();
      expect(memoryCommands).toEqual(['shell dumpsys meminfo --local -s 41']);
      return;
    }
    await run;
    const cycle = Array.from({ length: 15 }, (_, index) => {
      const topic = index + 1;
      return [
        [topic, 0],
        [topic, 1],
        [topic, 2],
        [topic, 3],
        [0, 0]
      ];
    }).flat();
    cycle.push([1, 0], [0, 0]); // Warm revisit, then idle until eviction.
    expect(selections).toEqual([[0, 0], ...cycle, ...cycle]);
    const result = JSON.parse(readFileSync(path.join(output, 'summary.json'), 'utf8'));
    const natural = [
      result.initialMemory,
      ...result.visits.flatMap((visit: { memory: unknown; afterReturn: unknown }) => [visit.memory, visit.afterReturn]),
      ...result.idle.map((sample: { memory: unknown }) => sample.memory)
    ];
    expect(result.visits).toHaveLength(30);
    expect(result.idle).toHaveLength(10);
    for (const sample of natural) {
      expect(sample).toMatchObject({
        kind: 'natural',
        pid: '41',
        pssKiB: 1234,
        javaPssKiB: 100,
        nativePssKiB: 200,
        graphicsPssKiB: 40
      });
      expect(sample).not.toHaveProperty('dalvikHeapAllocatedKiB');
    }
    expect(memoryCommands).toEqual([
      ...Array(natural.length).fill('shell dumpsys meminfo --local -s 41'),
      'shell dumpsys meminfo 41',
      'shell dumpsys meminfo --local -s 41'
    ]);
    expect(result.finalGcRequest).toMatchObject({
      kind: 'app-gc-request',
      pid: '41',
      nativeHeapAllocatedKiB: 400,
      dalvikHeapAllocatedKiB: 600,
      views: 42,
      viewRoots: 1
    });
    expect(result.afterGcRequest).toMatchObject({ kind: 'after-app-gc-request', pid: '41', pssKiB: 1234 });
  } finally {
    process.argv = argv;
    vi.doUnmock('node:timers/promises');
    vi.doUnmock('node:child_process');
    vi.doUnmock('pngjs');
    vi.restoreAllMocks();
    vi.resetModules();
  }
});
