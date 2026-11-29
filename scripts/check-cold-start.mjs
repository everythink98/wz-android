import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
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

async function main() {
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
  const output = path.resolve(values.output);
  const relative = path.relative(path.join(root, '.codex-tmp'), output);
  if (relative.startsWith('..') || path.isAbsolute(relative) || existsSync(output))
    throw new Error('Use a new output under .codex-tmp');
  const adb = (...args) =>
    execFileSync('adb', ['-s', values.serial, ...args], {
      encoding: 'utf8',
      timeout: 60_000,
      maxBuffer: 8 * 1024 * 1024
    });
  const packageName = 'com.wz.reader';
  const installedPath = adb('shell', 'pm', 'path', packageName)
    .trim()
    .split(/\r?\n/u)[0]
    ?.replace(/^package:/u, '');
  if (!installedPath?.startsWith('/data/app/')) throw new Error('No installed APK');
  const apkSha256 = createHash('sha256').update(readFileSync(values.apk)).digest('hex');
  if (adb('shell', 'sha256sum', installedPath).trim().split(/\s/u)[0] !== apkSha256)
    throw new Error('Installed APK does not match');
  const firstInstall = () => adb('shell', 'dumpsys', 'package', packageName).match(/firstInstallTime=([^\r\n]+)/u)?.[1];
  const firstInstallTime = firstInstall();
  if (!firstInstallTime) throw new Error('Missing installation identity');
  const result = { serial: values.serial, apkSha256, firstInstallTime, samples: [], summaries: [] };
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
      let events;
      const deadline = performance.now() + 35_000;
      do {
        events = startupEvents(adb('logcat', '-d', `--pid=${pid}`, '-s', 'WzStartup:I', 'WzStartupSummary:I', '*:S'));
        if (
          events.some((event) => event.state === 'feed-terminal') &&
          events.some((event) => event.state === 'page-ready')
        )
          break;
        await delay(500);
      } while (performance.now() < deadline);
      const processIds = new Set(events.map((event) => event.processSessionId));
      if (processIds.size !== 1 || processes.has(events[0]?.processSessionId))
        throw new Error('Process evidence is missing, mixed or reused');
      processes.add(events[0].processSessionId);
      if (new Set(events.map((event) => event.state)).size !== events.length)
        throw new Error('A startup phase was recorded more than once');
      buildId ??= events[0].buildId;
      if (events.some((event) => event.buildId !== buildId)) throw new Error('Build changed during benchmark');
      const phases = Object.fromEntries(events.map((event) => [event.state, event.elapsedMs]));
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
    result.summaries.push({
      batch,
      systemDisplayMs: timingSummary(samples.map((s) => s.systemDisplayMs)),
      pageReadyMs: timingSummary(samples.map((s) => s.phases['page-ready'])),
      feedContentMs: timingSummary(samples.map((s) => s.phases['feed-content'])),
      feedTerminalMs: timingSummary(samples.map((s) => s.phases['feed-terminal']))
    });
    if (firstInstall() !== firstInstallTime) throw new Error('Installation identity changed; freeze device');
    writeFileSync(output, JSON.stringify(result, null, 2));
  }
  console.log(JSON.stringify(result.summaries));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
