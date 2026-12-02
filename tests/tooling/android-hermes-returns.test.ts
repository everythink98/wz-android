import { afterEach, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { androidAdbPath } from '../../scripts/android-sdk.mjs';
import {
  decodeHermesReports,
  fileSha256,
  loadFrozenMap,
  returnTraceConfig,
  summarizeReturn
} from '../../scripts/performance/hermes-return-profile.mjs';

it('locates device capture with either SDK variable and identifies missing configuration', () => {
  const expected = path.join('sdk', 'platform-tools', process.platform === 'win32' ? 'adb.exe' : 'adb');
  expect(androidAdbPath({ ANDROID_SDK_ROOT: 'sdk' })).toBe(expected);
  expect(androidAdbPath({ ANDROID_HOME: 'sdk', ANDROID_SDK_ROOT: 'other' })).toBe(expected);
  expect(androidAdbPath({ ANDROID_HOME: 'sdk' })).toBe(expected);
  expect(() => androidAdbPath({})).toThrow('ANDROID_HOME or ANDROID_SDK_ROOT');
});

it('collects scheduling independently of per-draw graphics tracing', () => {
  for (const scheduling of [false, true]) {
    for (const graphics of [false, true]) {
      const config = returnTraceConfig({ durationMs: 12_345, scheduling, graphics });
      expect(config.includes('ftrace_events: "sched/sched_switch"')).toBe(scheduling);
      expect(config.includes('ftrace_events: "sched/sched_waking"')).toBe(scheduling);
      expect(config.includes('atrace_categories: "gfx"')).toBe(graphics);
      expect(config.includes('write_into_file: true')).toBe(scheduling || graphics);
      expect(config).toContain('android.surfaceflinger.frametimeline');
      expect(config).toContain('atrace_categories: "view"');
      expect(config).toContain('duration_ms: 12345');
    }
  }
});

let directory: string | undefined;
const topic = { source: 'nodeseek', id: '42' };
const completion = 'INSTRUMENTATION_RESULT: wzComplete=true\r\nINSTRUMENTATION_CODE: -1\r\n';

function hermesPacket(report: object) {
  return `INSTRUMENTATION_STATUS: wzHermes=1,0,1,${gzipSync(JSON.stringify(report)).toString('base64')}\r\n`;
}

it('requires a successful terminal receipt and a verifiable topic for each archived round', () => {
  const legacy = hermesPacket({ schema: 1, round: 1 });
  const packet = hermesPacket({ schema: 2, round: 1, topic });
  for (const end of [
    '',
    'INSTRUMENTATION_CODE: 0\n',
    completion.replace('true', 'false'),
    completion + 'INSTRUMENTATION_CODE: 0\n'
  ]) {
    expect(() => decodeHermesReports(legacy + end, 1, topic)).toThrow(/complete/i);
  }
  expect(() => decodeHermesReports(legacy + completion, 1, topic)).toThrow(/unverifiable/i);
  expect(() => decodeHermesReports(packet + completion, 1, { ...topic, source: 'v2ex' })).toThrow(/topic/i);
  expect(() => decodeHermesReports(packet + completion, 1, { ...topic, id: '41' })).toThrow(/topic/i);
  expect(decodeHermesReports(packet + completion, 1, topic)).toHaveLength(1);
});
afterEach(() => {
  if (directory) rmSync(directory, { recursive: true, force: true });
  directory = undefined;
});

it('uses the same APK, JS thread, clock window and function for sampled bytecode positions', () => {
  directory = mkdtempSync(path.join(tmpdir(), 'wz-hermes-map-'));
  const file = path.join(directory, 'sample.map');
  writeFileSync(
    file,
    JSON.stringify({
      version: 3,
      sources: ['/src/a.tsx'],
      names: [],
      mappings: 'AAAA',
      x_hermes_function_offsets: { 0: [0, 50, 50, 100] }
    })
  );
  const map = loadFrozenMap(file, fileSha256(file));
  expect(() => loadFrozenMap(file, 'different-build')).toThrow('SHA-256');
  const clock = { monoBeforeNs: 990_000_000, monoAfterNs: 990_010_000, bootNs: 1_090_000_000 };
  const report = {
    round: 1,
    schema: 2,
    topic,
    targetSha256: 'app',
    runnerSha256: 'test',
    pid: 13,
    window: {
      clockStart: clock,
      clockEnd: clock,
      keyDownUptimeMs: 1000,
      keyUpUptimeMs: 1001,
      injectBeginNs: 1_000_100_000,
      injectEndNs: 1_001_000_000,
      feedConfirmedNs: 1_090_000_000
    },
    profile: {
      traceEvents: [{ pid: 13, tid: '14', name: 'thread_name', args: { name: 'mqt_v_js' } }],
      samples: [
        { pid: 13, tid: '14', ts: '1001200', sf: 1 },
        { pid: 15, tid: '14', ts: '1001200', sf: 1 },
        { pid: 13, tid: '15', ts: '1001200', sf: 1 },
        { pid: 13, tid: '14', ts: '1052000', sf: 2 },
        { pid: 13, tid: '14', ts: '1053000', sf: 3 }
      ],
      stackFrames: {
        1: { category: 'JavaScript', funcVirtAddr: '0', offset: '3' },
        2: { category: 'JavaScript', funcVirtAddr: '0', offset: '51' },
        3: { category: 'JavaScript', funcVirtAddr: '50', offset: '0' }
      }
    }
  };
  const packet = hermesPacket(report);
  const [received] = decodeHermesReports(packet + completion, 1, topic);
  const result = summarizeReturn(received, map, { target: 'app', runner: 'test' });
  expect(result.samples).toEqual([
    { afterBackMs: 1.2, stack: ['/src/a.tsx:1:0'] },
    { afterBackMs: 52, stack: [] },
    { afterBackMs: 53, stack: [] }
  ]);
  expect(result.keyDownBootNsBounds).toEqual([1_099_990_000, 1_101_000_000]);
  expect(() => decodeHermesReports(packet.replace('1,0,1', '1,0,2') + completion, 1, topic)).toThrow('Missing');
  expect(() => decodeHermesReports(packet + packet + completion, 1, topic)).toThrow('Duplicate');
  expect(() => summarizeReturn(received, map, { target: 'another', runner: 'test' })).toThrow('identity');
  expect(() =>
    summarizeReturn(
      { ...report, window: { ...report.window, clockEnd: { ...clock, bootNs: clock.bootNs + 4e6 } } },
      map,
      { target: 'app', runner: 'test' }
    )
  ).toThrow('clock alignment');
});
