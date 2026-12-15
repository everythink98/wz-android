import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { originalPositionFor, TraceMap } from '@jridgewell/trace-mapping';

export const fileSha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

export function returnTraceConfig({ durationMs, scheduling = false, graphics = false }) {
  const streamToFile = scheduling || graphics;
  return `buffers { size_kb: ${streamToFile ? 49152 : 32768} fill_policy: RING_BUFFER }
${streamToFile ? 'write_into_file: true file_write_period_ms: 1000 flush_period_ms: 1000' : ''}
duration_ms: ${durationMs}
data_sources { config { name: "linux.ftrace" ftrace_config {
  ${scheduling ? 'ftrace_events: "sched/sched_switch" ftrace_events: "sched/sched_waking"' : ''}
  ${graphics ? 'atrace_categories: "gfx"' : ''}
  atrace_categories: "input" atrace_categories: "view" atrace_apps: "com.wz.reader"
} } }
data_sources { config { name: "linux.process_stats" process_stats_config { scan_all_processes_on_start: true } } }
data_sources { config { name: "android.surfaceflinger.frametimeline" } }`;
}

export function loadFrozenMap(file, expectedHash) {
  if (fileSha256(file) !== expectedHash) throw new Error('Frozen Hermes map SHA-256 mismatch');
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  const starts = raw.x_hermes_function_offsets?.[0];
  if (!Array.isArray(starts) || starts.length < 2 || raw.mappings.includes(';'))
    throw new Error('Expected a single-segment Hermes bytecode map');
  const seen = new Set(),
    shared = new Set();
  for (const start of starts) {
    if (seen.has(start)) shared.add(start);
    seen.add(start);
  }
  const ordered = [...seen].sort((a, b) => a - b);
  const functionEnd = new Map();
  for (let i = 0; i + 1 < ordered.length; i++) {
    if (!shared.has(ordered[i])) functionEnd.set(ordered[i], ordered[i + 1]);
  }
  return { trace: new TraceMap(raw), functionEnd, ordered, functionCount: starts.length, sharedStarts: shared.size };
}

function mappedFrame(frame, map) {
  if (frame?.category !== 'JavaScript') return null;
  if (frame.funcVirtAddr == null || frame.offset == null) return null;
  const base = Number(frame.funcVirtAddr),
    offset = Number(frame.offset);
  const end = map.functionEnd.get(base);
  if (end == null || !Number.isSafeInteger(offset) || offset < 0 || base + offset >= end) return null;
  const pos = originalPositionFor(map.trace, { line: 1, column: base + offset });
  if (!pos.source || !pos.line) return null;
  return { source: pos.source, line: pos.line, column: pos.column, name: pos.name };
}

export function decodeHermesReports(transcript, expectedRounds, expectedTopic) {
  const text = transcript.replace(/\r/g, '');
  const terminal = [...text.matchAll(/^INSTRUMENTATION_(?:RESULT|CODE|FAILED|ABORTED):.*$/gm)];
  if (
    terminal.length !== 2 ||
    terminal[0][0] !== 'INSTRUMENTATION_RESULT: wzComplete=true' ||
    terminal[1][0] !== 'INSTRUMENTATION_CODE: -1'
  )
    throw new Error('Hermes instrumentation did not complete successfully');
  const groups = new Map();
  for (const match of text
    .slice(0, terminal[0].index)
    .matchAll(/^INSTRUMENTATION_STATUS: wzHermes=(\d+),(\d+),(\d+),([\w+/=]+)$/gm)) {
    const [, roundText, partText, countText, content] = match;
    const round = Number(roundText),
      part = Number(partText),
      count = Number(countText);
    if (round < 1 || round > expectedRounds || part < 0 || part >= count || count > 500)
      throw new Error('Invalid Hermes packet index');
    const chunks = groups.get(round) ?? new Array(count);
    if (chunks.length !== count || chunks[part] !== undefined)
      throw new Error('Duplicate or inconsistent Hermes packet');
    chunks[part] = content;
    groups.set(round, chunks);
  }
  return Array.from({ length: expectedRounds }, (_, i) => {
    const chunks = groups.get(i + 1);
    if (!chunks || chunks.includes(undefined)) throw new Error(`Missing Hermes data for return ${i + 1}`);
    const report = JSON.parse(
      gunzipSync(Buffer.from(chunks.join(''), 'base64'), { maxOutputLength: 16 * 1024 * 1024 })
    );
    if (report.schema === 1 || !report.topic?.source || !report.topic?.id)
      throw new Error('Archived Hermes topic is unverifiable: capture with the current runner');
    if (report.schema !== 2 || report.round !== i + 1)
      throw new Error('Hermes packet does not match the recorded return');
    if (report.topic.source !== expectedTopic.source || report.topic.id !== expectedTopic.id)
      throw new Error('Hermes capture topic does not match the requested topic');
    return report;
  });
}

const ms = (ns) => Number((ns / 1_000_000).toFixed(3));

function clockBounds(pair) {
  if (
    !(pair.monoAfterNs >= pair.monoBeforeNs) ||
    pair.monoAfterNs - pair.monoBeforeNs > 2e6 ||
    !Number.isSafeInteger(pair.bootNs)
  )
    throw new Error('Unreliable monotonic/boottime clock pair');
  return { lower: pair.bootNs - pair.monoAfterNs, upper: pair.bootNs - pair.monoBeforeNs };
}

export function summarizeReturn(report, map, expected) {
  if (report.targetSha256 !== expected.target || report.runnerSha256 !== expected.runner)
    throw new Error('Hermes report APK identity mismatch');
  const { window: w, profile, pid } = report;
  const clock1 = clockBounds(w.clockStart),
    clock2 = clockBounds(w.clockEnd);
  const offsetLow = Math.min(clock1.lower, clock2.lower),
    offsetHigh = Math.max(clock1.upper, clock2.upper);
  if (offsetHigh - offsetLow > 2e6) throw new Error('Device suspended or clock alignment changed during the capture');
  const key = w.keyDownUptimeMs * 1e6;
  if (!(
    Number.isSafeInteger(w.keyUpUptimeMs) &&
    w.keyUpUptimeMs >= w.keyDownUptimeMs &&
    w.keyUpUptimeMs * 1e6 <= w.injectEndNs &&
    key <= w.injectBeginNs + 1e6 &&
    w.injectBeginNs < key + 10e6 &&
    w.injectEndNs >= w.injectBeginNs &&
    w.feedConfirmedNs >= w.injectEndNs
  ))
    throw new Error('Invalid Back input timestamp');
  const jsTids = new Set(
    profile.traceEvents
      .filter(
        (event) => Number(event.pid) === pid && event.name === 'thread_name' && /^mqt_(?:v_)?js$/.test(event.args?.name)
      )
      .map((event) => Number(event.tid))
  );
  const positions = new Map();
  const stackFor = (id) => {
    const path = [];
    const seen = new Set();
    while (id != null && !seen.has(String(id))) {
      seen.add(String(id));
      const frame = profile.stackFrames[id];
      if (!frame) break;
      if (!positions.has(id)) positions.set(id, mappedFrame(frame, map));
      const pos = positions.get(id);
      if (pos) path.push(`${pos.source}:${pos.line}:${pos.column}${pos.name ? ' ' + pos.name : ''}`);
      id = frame.parent;
    }
    return path;
  };
  const selected = profile.samples.filter((s) => Number(s.pid) === pid && jsTids.has(Number(s.tid)));
  const samples = selected.map((s) => ({ afterBackMs: ms(Number(s.ts) * 1000 - key), stack: stackFor(s.sf) }));
  const spans = [
    [-100, 0],
    [0, 50],
    [50, 120],
    [120, 300]
  ];
  const windows = spans.map(([startMs, endMs]) => ({ startMs, endMs, samples: 0, mappedSamples: 0 }));
  for (const sample of samples) {
    for (const window of windows) {
      if (sample.afterBackMs >= window.startMs && sample.afterBackMs < window.endMs) {
        window.samples++;
        if (sample.stack.length) window.mappedSamples++;
        break;
      }
    }
  }
  return {
    round: report.round,
    pid,
    jsTids: [...jsTids],
    totalSamples: profile.samples.length,
    targetJsSamples: selected.length,
    keyDownUptimeMs: w.keyDownUptimeMs,
    keyUpUptimeMs: w.keyUpUptimeMs,
    bootMinusMonotonicNs: [offsetLow, offsetHigh],
    keyDownBootNsBounds: [key + offsetLow, key + 1e6 + offsetHigh],
    feedConfirmedMs: ms(w.feedConfirmedNs - key),
    injectionCompletedMs: ms(w.injectEndNs - key),
    maxClockAlignmentErrorMs: ms(offsetHigh - offsetLow),
    windows,
    samples
  };
}
