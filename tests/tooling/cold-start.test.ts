import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { startupEvents, timingSummary } from '../../scripts/check-cold-start.mjs';
import { temporaryDirectory } from './temporaryDirectory';

const timing = (buildId: string, processSessionId: string, state: string, elapsedMs: number) => ({
  operation: 'startup-timing',
  buildId,
  processSessionId,
  state,
  elapsedMs
});

describe('cold startup evidence', () => {
  it('parses only complete timing events with a process identity', () => {
    const event = timing('a'.repeat(32), `process-${'b'.repeat(32)}`, 'page-ready', 125);
    expect(startupEvents(`noise\nI WzStartup: ${JSON.stringify(event)}\nI WzStartup: {broken`)).toEqual([event]);
    expect(startupEvents(`I WzStartup: ${JSON.stringify({ ...event, elapsedMs: -1 })}`)).toEqual([]);
  });
  it('does not turn missing content into a zero-time success', () => {
    expect(timingSummary([undefined, 100, 200, 300, 400])).toEqual({ count: 4, median: 250, p90: 400, worst: 400 });
    expect(timingSummary([undefined])).toEqual({ count: 0 });
  });

  it('fills only missing phases from a complete process timing summary', () => {
    const buildId = 'a'.repeat(32);
    const processSessionId = `process-${'b'.repeat(32)}`;
    const terminal = timing(buildId, processSessionId, 'feed-terminal', 2500);
    const summary = {
      operation: 'startup-timing-summary',
      buildId,
      processSessionId,
      phases: { 'page-ready': 625, 'feed-terminal': 2500 }
    };
    const log = `I WzStartup: ${JSON.stringify(terminal)}\nI WzStartupSummary: ${JSON.stringify(summary)}`;
    expect(startupEvents(log)).toEqual([terminal, { ...terminal, state: 'page-ready', elapsedMs: 625 }]);
    expect(
      startupEvents(`I WzStartupSummary: ${JSON.stringify({ ...summary, phases: { 'feed-terminal': 2500 } })}`)
    ).toEqual([]);
  });
});

it.each([
  ['complete', null, 4, 4],
  ['delayed-terminal', null, 4, 4],
  ['summary-after-terminal', null, 4, 4],
  ['content-from-summary', null, 4, 4],
  ['missing-outcome', null, 4, 4],
  ['empty', null, 4, 4],
  ['error', null, 4, 4],
  ['warm', 'Expected a process cold start', 0, 1],
  ['pending-feed', 'Feed never reached its terminal state', 0, 1],
  ['exited-process', 'App exited during startup', 0, 1],
  ['reused-process', 'Process evidence is missing, mixed or reused', 1, 2],
  ['reused-pid', 'App PID was reused during the benchmark', 1, 2],
  ['changed-build', 'Build changed during benchmark', 1, 2],
  ['changed-installation', 'Installation identity changed', 2, 2],
  ['changed-uid', 'Installation identity changed', 2, 2],
  ['changed-apk', 'Installed APK SHA-256 mismatch', 2, 2]
] as const)('freezes cold-start evidence for %s', async (scenario, error, expectedSamples, expectedLaunches) => {
  const parent = path.resolve('.codex-tmp/cold-start-tests');
  mkdirSync(parent, { recursive: true });
  const owned = temporaryDirectory('owned-', parent);
  const apk = path.join(owned, 'fixture.apk');
  const output = path.join(owned, 'result.json');
  const bytes = Buffer.from('controlled cold-start APK');
  writeFileSync(apk, bytes);
  const digest = createHash('sha256').update(bytes).digest('hex');
  const calls: string[][] = [];
  let launches = 0;
  let installationReads = 0;
  let logReads = 0;
  let clock = 0;
  const originalArgv = process.argv;
  vi.resetModules();
  vi.doMock('node:child_process', () => ({
    execFileSync: (command: string, args: string[]) => {
      if (command !== 'adb' || args[0] !== '-s' || args[1] !== 'controlled-emulator')
        throw new Error(`Unexpected command: ${command} ${args.join(' ')}`);
      calls.push(args);
      if (args.includes('path')) return 'package:/data/app/controlled/base.apk\n';
      if (args.includes('sha256sum')) {
        const sha = scenario === 'changed-apk' && installationReads > 1 ? 'd'.repeat(64) : digest;
        return `${sha}  /data/app/controlled/base.apk\n`;
      }
      if (args.includes('dumpsys')) {
        installationReads += 1;
        const time = scenario === 'changed-installation' && installationReads > 1 ? 'changed' : 'original';
        const uid = scenario === 'changed-uid' && installationReads > 1 ? '10043' : '10042';
        return `firstInstallTime=${time}\nappId=${uid}\nUser 0: installed=true hidden=false\n`;
      }
      if (args.includes('force-stop')) return '';
      if (args.includes('start')) {
        launches += 1;
        logReads = 0;
        return `LaunchState: ${scenario === 'warm' ? 'WARM' : 'COLD'}\nTotalTime: 42\n`;
      }
      if (args.includes('pidof'))
        return String(
          scenario === 'reused-pid' ? 1001 : 1000 + launches + (scenario === 'exited-process' && logReads ? 1 : 0)
        );
      if (args.includes('logcat')) {
        logReads += 1;
        const processSessionId = `process-${String(scenario === 'reused-process' ? 1 : launches).padStart(32, '0')}`;
        const buildId = (scenario === 'changed-build' && launches > 1 ? 'b' : 'a').repeat(32);
        if (
          scenario === 'summary-after-terminal' ||
          scenario === 'content-from-summary' ||
          scenario === 'missing-outcome'
        ) {
          expect(args).toContain('WzStartupSummary:I');
          const terminal = timing(buildId, processSessionId, 'feed-terminal', 12);
          const pageReady = timing(buildId, processSessionId, 'page-ready', 10);
          const summary = {
            operation: 'startup-timing-summary',
            buildId,
            processSessionId,
            phases: { 'page-ready': 10, 'feed-content': 11, 'feed-terminal': 12 }
          };
          return [
            ...(scenario !== 'summary-after-terminal' ? [`I WzStartup: ${JSON.stringify(pageReady)}`] : []),
            `I WzStartup: ${JSON.stringify(terminal)}`,
            ...(logReads >= 3 && scenario !== 'missing-outcome'
              ? [`I WzStartupSummary: ${JSON.stringify(summary)}`]
              : [])
          ].join('\n');
        }
        const outcome = scenario === 'empty' ? 'feed-empty' : scenario === 'error' ? 'feed-error' : 'feed-content';
        return [
          'page-ready',
          outcome,
          ...(scenario === 'pending-feed' || (scenario === 'delayed-terminal' && logReads < 3) ? [] : ['feed-terminal'])
        ]
          .map(
            (state, index) => `I WzStartup : ${JSON.stringify(timing(buildId, processSessionId, state, 10 + index))}`
          )
          .join('\n');
      }
      throw new Error(`Unexpected adb command: ${args.join(' ')}`);
    }
  }));
  vi.doMock('node:timers/promises', () => ({
    setTimeout: async (ms: number) => {
      clock += ms;
    }
  }));
  const now = vi.spyOn(performance, 'now').mockImplementation(() => clock);
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  try {
    process.argv = [
      process.execPath,
      path.resolve('scripts/check-cold-start.mjs'),
      '--serial',
      'controlled-emulator',
      '--apk',
      apk,
      '--output',
      output,
      '--batches',
      '2',
      '--runs',
      '2'
    ];
    const { checkColdStart } = await import('../../scripts/check-cold-start.mjs');
    const running = checkColdStart();
    if (error) await expect(running).rejects.toThrow(error);
    else await running;
    const saved = JSON.parse(readFileSync(output, 'utf8'));
    expect(saved.apkSha256).toBe(digest);
    expect(saved.uid).toBe('10042');
    expect(saved.firstInstallTime).toBe('original');
    expect(saved.samples).toHaveLength(expectedSamples);
    expect(launches).toBe(expectedLaunches);
    if (!error) {
      expect(saved.summaries).toHaveLength(2);
      expect(new Set(saved.samples.map((sample: { processSessionId: string }) => sample.processSessionId)).size).toBe(
        4
      );
      expect(saved.summaries.map((summary: { pageReadyMs: { count: number } }) => summary.pageReadyMs.count)).toEqual([
        2, 2
      ]);
      expect(
        saved.summaries.map((summary: { feedTerminalMs: { count: number; median: number } }) => summary.feedTerminalMs)
      ).toEqual([
        { count: 2, median: 12, p90: 12, worst: 12 },
        { count: 2, median: 12, p90: 12, worst: 12 }
      ]);
      const content = scenario !== 'empty' && scenario !== 'error' && scenario !== 'missing-outcome';
      expect(
        saved.summaries.map((summary: { feedContentMs: { count: number } }) => summary.feedContentMs.count)
      ).toEqual(content ? [2, 2] : [0, 0]);
      expect(saved.summaries[0].feedOutcomes).toEqual({
        content: content ? 2 : 0,
        empty: scenario === 'empty' ? 2 : 0,
        error: scenario === 'error' ? 2 : 0,
        missing: scenario === 'missing-outcome' ? 2 : 0
      });
      if (scenario !== 'missing-outcome')
        expect(logReads).toBe(
          ['delayed-terminal', 'summary-after-terminal', 'content-from-summary'].includes(scenario) ? 3 : 1
        );
    } else {
      expect(saved.summaries).toEqual([]);
      if (scenario === 'pending-feed') expect(clock).toBe(35_500);
    }
    if (scenario === 'warm') {
      expect(saved.rejectedLaunch).toEqual({ batch: 1, run: 1, launch: 'LaunchState: WARM\nTotalTime: 42\n' });
      expect(logReads).toBe(0);
      expect(calls.filter((args) => args.includes('force-stop'))).toHaveLength(1);
    } else expect(saved).not.toHaveProperty('rejectedLaunch');
  } finally {
    process.argv = originalArgv;
    now.mockRestore();
    log.mockRestore();
    vi.doUnmock('node:child_process');
    vi.doUnmock('node:timers/promises');
    vi.resetModules();
  }
});
