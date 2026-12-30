import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { checkAndroidArtifact, checkReplayInputs, recordReplayInput } from './android-artifact.mjs';
import { evidence, evidenceKey } from './verification-evidence.mjs';
import { assertAgentDeviceVersion } from './agent-device-runtime.mjs';
import { offlineEntry } from './device-proof-build.mjs';
import { buildOfflineApk, offlineDevice, replayOffline } from './offline-device.mjs';
import {
  approveVisualBaseline,
  assertVisualEnvironment,
  baselineDirectory,
  loadApprovedVisualBaseline,
  visualFrames,
  visualRounds,
  visualReplayFiles
} from './visual-frames.mjs';
const root = path.resolve(import.meta.dirname, '..');

export async function runVisualDevice(args = process.argv.slice(2)) {
  const { values } = parseArgs({
    args,
    options: {
      serial: { type: 'string' },
      apk: { type: 'string' },
      build: { type: 'boolean' },
      'capture-baseline': { type: 'boolean' },
      'approve-baseline': { type: 'string' }
    }
  });
  if (values['approve-baseline']) {
    const candidate = path.resolve(values['approve-baseline']);
    const relative = path.relative(path.join(root, '.codex-tmp', 'visual-runs'), candidate);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative))
      throw new Error('Approve an existing ignored visual candidate directory');
    approveVisualBaseline(candidate, baselineDirectory);
    console.log(`Approved ${visualFrames.length} reviewed visual baselines: ${baselineDirectory}`);
    return;
  }
  if (!values.serial || Boolean(values.apk) === Boolean(values.build))
    throw new Error('Use --serial and exactly one of --apk / --build');
  const baseline = values['capture-baseline'] ? undefined : loadApprovedVisualBaseline(baselineDirectory);
  const version = assertAgentDeviceVersion(root);
  const apk = values.apk ? path.resolve(values.apk) : buildOfflineApk();
  const build = checkAndroidArtifact(root, apk, { entry: offlineEntry });
  const { adb, avd, prepare } = offlineDevice(values.serial);
  const environment = {
    avd,
    fingerprint: adb('shell', 'getprop', 'ro.build.fingerprint').trim(),
    api: adb('shell', 'getprop', 'ro.build.version.sdk').trim(),
    size: adb('shell', 'wm', 'size').trim(),
    density: adb('shell', 'wm', 'density').trim(),
    fontScale: adb('shell', 'settings', 'get', 'system', 'font_scale').trim(),
    locale: adb('shell', 'getprop', 'persist.sys.locale').trim() || adb('shell', 'getprop', 'ro.product.locale').trim(),
    navigation: adb('shell', 'settings', 'get', 'secure', 'navigation_mode').trim(),
    timezone: adb('shell', 'getprop', 'persist.sys.timezone').trim(),
    systemTheme: adb('shell', 'cmd', 'uimode', 'night').trim(),
    toolVersion: version
  };
  if (
    environment.api !== '35' ||
    environment.size !== 'Physical size: 1080x2400' ||
    environment.density !== 'Physical density: 420' ||
    Number(environment.fontScale) !== 1 ||
    environment.locale !== 'en-US'
  )
    throw new Error('Expected API35 / 1080x2400 / density420 / font1 / en-US; device settings were not changed');
  if (baseline) assertVisualEnvironment(baseline.environment, environment);
  const runs = path.join(root, '.codex-tmp', 'visual-runs');
  mkdirSync(runs, { recursive: true });
  const directory = mkdtempSync(path.join(runs, 'capture-'));
  const started = Date.now();
  const replays = {};
  const report = { environment, build, apkSha256: build.sha256, revision: build.revision, dirty: build.dirty };
  try {
    for (const file of visualReplayFiles) recordReplayInput(root, replays, path.join(root, file));
    // Initial installation belongs to the explicitly authorized offline install command.
    const installation = prepare(apk, build.sha256, 'install');
    const frames = await replayOffline({
      serial: values.serial,
      adb,
      sha256: build.sha256,
      scenario: 'frames',
      visual: { directory, rounds: visualRounds(values), baseline, installation }
    });
    checkReplayInputs(root, replays);
    const result = {
      ...report,
      frames,
      ...evidence({
        scope: baseline ? 'visual:device' : 'visual:candidate',
        status: baseline ? 'PASS' : 'NEEDS_REVIEW',
        startedAt: started,
        checks: frames.map((f) => f.name),
        inputs: {
          build,
          environment,
          installation: evidenceKey([installation.uid, installation.firstInstallTime]),
          replays,
          baseline: baseline ? evidenceKey([baseline.approvedAt, baseline.frames]) : null
        }
      }),
      stable: Boolean(values['capture-baseline'])
    };
    writeFileSync(
      path.join(directory, values['capture-baseline'] ? 'candidate.json' : 'result.json'),
      JSON.stringify(result, null, 2)
    );
    console.log(
      `${values['capture-baseline'] ? 'NEEDS_REVIEW: 3 stable captures' : 'VISUAL_DEVICE_PASS'}; ${visualFrames.length} frames; ${Math.round(result.elapsedMs / 1000)}s; ${directory}`
    );
  } catch (error) {
    writeFileSync(
      path.join(directory, 'result.json'),
      JSON.stringify(
        {
          ...report,
          scope: 'visual:device',
          status: 'FAIL',
          passed: false,
          error: String(error)
        },
        null,
        2
      )
    );
    throw new Error(`Visual suite failed; evidence: ${directory}`, { cause: error });
  }
}

if (import.meta.main) await runVisualDevice();
