import { resolveNewScratchOutput } from './scratch-output.mjs';
import { unsignedReleaseChildEnv } from './release-environment.mjs';
import { assertSameInstalledApk, readInstalledDeviceApk } from './device-apk-install.mjs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

export function startupEvents(log) {
  const events = [];
  const fallbackEvents = [];
  const isElapsedTime = (value) => Number.isFinite(value) && value >= 0;
  for (const line of log.split(/\r?\n/u)) {
    const match = line.match(/\b(WzStartup|WzStartupSummary)\s*:\s*(\{.*\})/u);
    if (!match) continue;
    try {
      const [, tag, json] = match;
      const event = JSON.parse(json);
      const { buildId, processSessionId } = event;
      if (!/^[a-f0-9]{32}$/u.test(buildId) || !/^process-[a-f0-9]{32}$/u.test(processSessionId)) continue;
      if (tag === 'WzStartup') {
        if (event.operation === 'startup-timing' && typeof event.state === 'string' && isElapsedTime(event.elapsedMs))
          events.push(event);
        continue;
      }
      const { phases } = event;
      if (
        event.operation !== 'startup-timing-summary' ||
        !phases ||
        Array.isArray(phases) ||
        !isElapsedTime(phases['page-ready']) ||
        !isElapsedTime(phases['feed-terminal'])
      )
        continue;
      const entries = Object.entries(phases);
      if (!entries.every(([state, elapsedMs]) => /^[a-z-]+$/u.test(state) && isElapsedTime(elapsedMs))) continue;
      for (const [state, elapsedMs] of entries) {
        fallbackEvents.push({ operation: 'startup-timing', buildId, processSessionId, state, elapsedMs });
      }
    } catch {
      // Ignore incomplete log lines.
    }
  }
  const timingKey = ({ buildId, processSessionId, state, elapsedMs }) =>
    `${buildId}:${processSessionId}:${state}:${elapsedMs}`;
  const seen = new Set(events.map(timingKey));
  for (const event of fallbackEvents) {
    const key = timingKey(event);
    if (!seen.has(key)) {
      events.push(event);
      seen.add(key);
    }
  }
  return events;
}

export function startupTimings(events) {
  if (new Set(events.map((event) => event.processSessionId)).size !== 1)
    return { phases: {}, timingError: 'Process evidence is missing, mixed or reused' };
  if (new Set(events.map((event) => event.state)).size !== events.length)
    return { phases: {}, timingError: 'A startup phase was recorded more than once' };
  if (events.some((event) => event.buildId !== events[0].buildId))
    return { phases: {}, timingError: 'Build changed during benchmark' };
  return { phases: Object.fromEntries(events.map((event) => [event.state, event.elapsedMs])) };
}

export function timingSummary(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return { count: 0 };
  const middle = Math.floor(sorted.length / 2);
  return {
    count: sorted.length,
    median: sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2,
    p90: sorted[Math.ceil(sorted.length * 0.9) - 1],
    worst: sorted.at(-1)
  };
}

function feedOutcome(events) {
  return (
    ['content', 'empty', 'error'].find((kind) => events.some(({ state }) => state === `feed-${kind}`)) ?? 'missing'
  );
}

function hasStartupEvidence(events) {
  return events.some(({ state }) => state === 'feed-terminal') && events.some(({ state }) => state === 'page-ready');
}

export async function checkColdStart() {
  const { values } = parseArgs({
    options: {
      serial: { type: 'string' },
      apk: { type: 'string' },
      output: { type: 'string' },
      batches: { type: 'string', default: '3' },
      runs: { type: 'string', default: '10' }
    }
  });
  if (!values.serial || !values.apk || !values.output) throw new Error('Required: --serial --apk --output');
  const batches = Number(values.batches),
    runs = Number(values.runs);
  if (![batches, runs].every((n) => Number.isSafeInteger(n) && n > 0 && n <= 30)) throw new Error('Invalid run count');
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const output = resolveNewScratchOutput(path.join(root, '.codex-tmp'), values.output);
  const env = unsignedReleaseChildEnv(process.env, {});
  const adb = (...args) =>
    execFileSync('adb', ['-s', values.serial, ...args], {
      env,
      encoding: 'utf8',
      timeout: 60_000,
      maxBuffer: 8 * 1024 * 1024
    });
  const packageName = 'com.wz.reader';
  const installation = readInstalledDeviceApk(adb, packageName);
  const apkSha256 = createHash('sha256').update(readFileSync(values.apk)).digest('hex');
  if (installation.apkSha256 !== apkSha256) throw new Error('Installed APK does not match');
  const { uid, firstInstallTime } = installation;
  const result = { serial: values.serial, apkSha256, uid, firstInstallTime, samples: [], summaries: [] };
  const processes = new Set();
  const pids = new Set();
  let buildId;
  writeFileSync(output, JSON.stringify(result, null, 2), { flag: 'wx' });
  for (let batch = 1; batch <= batches; batch++) {
    for (let run = 1; run <= runs; run++) {
      adb('shell', 'am', 'force-stop', packageName);
      await delay(500);
      const launch = adb(
        'shell',
        'am',
        'start',
        '-W',
        '-n',
        `${packageName}/.MainActivity`,
        '-a',
        'android.intent.action.MAIN',
        '-c',
        'android.intent.category.LAUNCHER'
      );
      if (!/LaunchState:\s*COLD/u.test(launch)) {
        result.rejectedLaunch = { batch, run, launch };
        writeFileSync(output, JSON.stringify(result, null, 2));
        throw new Error('Expected a process cold start');
      }
      const pid = adb('shell', 'pidof', packageName).trim();
      if (!/^\d+$/u.test(pid)) throw new Error('Missing single app PID');
      if (pids.has(pid)) throw new Error('App PID was reused during the benchmark');
      pids.add(pid);
      let events = [];
      const deadline = performance.now() + 35_000;
      do {
        const observed = startupEvents(
          adb('logcat', '-d', `--pid=${pid}`, '-s', 'WzStartup:I', 'WzStartupSummary:I', '*:S')
        );
        // The native summary can follow both mandatory markers. Keep their evidence
        // if logcat rotates while waiting for a missing content, empty or error phase.
        if (hasStartupEvidence(observed) || !hasStartupEvidence(events)) events = observed;
        if (hasStartupEvidence(events) && (feedOutcome(events) !== 'missing' || startupTimings(events).timingError))
          break;
        await delay(500);
      } while (performance.now() < deadline);
      const { phases, timingError } = startupTimings(events);
      if (timingError) throw new Error(timingError);
      if (processes.has(events[0].processSessionId)) throw new Error('Process evidence is missing, mixed or reused');
      processes.add(events[0].processSessionId);
      buildId ??= events[0].buildId;
      if (events[0].buildId !== buildId) throw new Error('Build changed during benchmark');
      if (!Number.isFinite(phases['page-ready'])) throw new Error('Page never became ready');
      if (adb('shell', 'pidof', packageName).trim() !== pid) throw new Error('App exited during startup');
      if (!Number.isFinite(phases['feed-terminal'])) throw new Error('Feed never reached its terminal state');
      const sample = {
        batch,
        run,
        pid,
        buildId,
        processSessionId: events[0].processSessionId,
        systemDisplayMs: Number(launch.match(/TotalTime:\s*(\d+)/u)?.[1]),
        feedOutcome: feedOutcome(events),
        phases
      };
      result.samples.push(sample);
      writeFileSync(output, JSON.stringify(result, null, 2));
      console.log(
        `Batch ${batch}/${batches}, run ${run}/${runs}: page ${phases['page-ready']} ms, feed ${phases['feed-content'] ?? 'no content'} ms, terminal ${phases['feed-terminal']} ms`
      );
      // Keep sequential live reads spaced out; never overlap two startup request waves.
      await delay(5_000);
    }
    const samples = result.samples.filter((sample) => sample.batch === batch);
    const feedOutcomes = { content: 0, empty: 0, error: 0, missing: 0 };
    for (const sample of samples) feedOutcomes[sample.feedOutcome]++;
    result.summaries.push({
      batch,
      feedOutcomes,
      systemDisplayMs: timingSummary(samples.map((s) => s.systemDisplayMs)),
      pageReadyMs: timingSummary(samples.map((s) => s.phases['page-ready'])),
      feedContentMs: timingSummary(samples.map((s) => s.phases['feed-content'])),
      feedTerminalMs: timingSummary(samples.map((s) => s.phases['feed-terminal']))
    });
    assertSameInstalledApk(readInstalledDeviceApk(adb, packageName), installation);
    writeFileSync(output, JSON.stringify(result, null, 2));
  }
  console.log(JSON.stringify(result.summaries));
}

if (import.meta.main) {
  await checkColdStart();
}
