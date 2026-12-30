import { proofActivity } from './isolated-proof-avd.mjs';
import { evidence, evidenceKey } from './verification-evidence.mjs';
import { unsignedReleaseChildEnv } from './release-environment.mjs';
import { checkAndroidArtifact, checkReplayInputs, recordReplayInput } from './android-artifact.mjs';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import path from 'node:path';
import { installCheckedDeviceApk } from './device-apk-install.mjs';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { PNG } from 'pngjs';
import { assertAgentDeviceVersion, assertCompleteDeviceReplay, runAgentDevice } from './agent-device-runtime.mjs';
import { buildDeviceProof } from './device-proof-build.mjs';
import { runProofCleanup } from './proof-cleanup.mjs';
import { proofDeviceForSerial, withProofCheckpoint } from './review-proof-checkpoint.mjs';

const root = path.resolve(import.meta.dirname, '..');
const captureReplay = 'dev/visual-gallery/capture.ad';
export const baselineDirectory = path.join(root, '.codex-tmp', 'visual-baselines', 'api35-standard');
const scenes = [
  'search.idle.recent',
  'search.aggregate.partial',
  'topic.content.structured',
  'user.profile.long',
  'notifications.detail.error',
  'more.sources.mixed'
];
export const visualRounds = (options) => (options['capture-baseline'] ? 3 : 1);
export const visualFrames = [
  ...scenes.flatMap((scene) => ['light', 'dark'].map((theme) => ({ scene, theme, font: 1 }))),
  ...['search.idle.recent', 'user.profile.long'].map((scene) => ({ scene, theme: 'light', font: 1.4 }))
].map((frame) => ({ ...frame, name: `${frame.scene}-${frame.theme}-${frame.font}.png` }));
const hashFile = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));

export function compareVisualFrame(baseline, current, diff) {
  if (!existsSync(baseline)) throw new Error(`Missing visual baseline: ${baseline}`);
  const before = PNG.sync.read(readFileSync(baseline));
  const after = PNG.sync.read(readFileSync(current));
  if (before.width !== after.width || before.height !== after.height)
    throw new Error(`Screenshot dimensions differ: ${current}`);
  const report = JSON.parse(
    runAgentDevice(
      ['diff', 'screenshot', '--baseline', baseline, current, '--out', diff, '--threshold', '0.1', '--json'],
      { capture: true, echoCapture: false }
    )
  );
  if (
    !report.success ||
    report.data?.differentPixels !== 0 ||
    report.data?.totalPixels !== before.width * before.height
  )
    throw new Error(
      `Screenshot differs (${report.data?.differentPixels ?? 'unknown'} pixels): ${current}; diff: ${diff}`
    );
  return report.data;
}

export function assertVisualEnvironment(expected, actual) {
  if (!isDeepStrictEqual(expected, actual)) throw new Error('Visual environment mismatch; baseline comparison refused');
}

export function assertVisualFontFrames(directory) {
  for (const frame of visualFrames.filter((frame) => frame.font > 1)) {
    const regular = PNG.sync.read(readFileSync(path.join(directory, `${frame.scene}-${frame.theme}-1.png`)));
    const enlarged = PNG.sync.read(readFileSync(path.join(directory, frame.name)));
    if (regular.width !== enlarged.width || regular.height !== enlarged.height)
      throw new Error(`Font frame dimensions differ: ${frame.scene}`);
    if (regular.data.equals(enlarged.data)) throw new Error(`Font sizes render identical pixels: ${frame.scene}`);
  }
}

export function loadApprovedVisualBaseline(directory) {
  const report = readJson(path.join(directory, 'baseline.json'));
  if (
    !report.approvedAt ||
    report.stable !== true ||
    report.restoration?.phase !== 'restored' ||
    report.frames?.length !== visualFrames.length
  )
    throw new Error('Missing complete approved visual baseline');
  for (const frame of visualFrames) {
    const record = report.frames.find((item) => item.name === frame.name);
    if (
      !Array.isArray(record?.captures) ||
      record.captures.length !== 3 ||
      !record.captures.every((hash) => typeof hash === 'string' && /^[a-f0-9]{64}$/u.test(hash))
    )
      throw new Error('Approved visual baseline requires three captures per frame');
    if (hashFile(path.join(directory, frame.name)) !== record.captures[0])
      throw new Error(`Reviewed baseline checksum changed: ${frame.name}`);
  }
  assertVisualFontFrames(directory);
  return report;
}

export function approveVisualBaseline(candidate, destination) {
  const report = readJson(path.join(candidate, 'candidate.json'));
  if (
    report.status !== 'NEEDS_REVIEW' ||
    !report.stable ||
    report.frames?.length !== visualFrames.length ||
    report.restoration?.phase !== 'restored'
  )
    throw new Error('Candidate lacks three stable captures and a completed checkpoint restore');
  if (report.inputs?.replays?.[captureReplay] !== hashFile(path.join(root, captureReplay)))
    throw new Error('Visual replay changed since candidate capture');
  for (const frame of visualFrames) {
    const record = report.frames.find((item) => item.name === frame.name);
    if (!record || record.captures?.length !== 3) throw new Error('Incomplete candidate matrix');
    for (let round = 1; round <= 3; round++) {
      const file = path.join(candidate, `round-${round}`, frame.name);
      if (hashFile(file) !== record.captures[round - 1])
        throw new Error('Candidate changed after stability verification');
    }
  }
  for (let round = 1; round <= 3; round++) assertVisualFontFrames(path.join(candidate, `round-${round}`));
  mkdirSync(path.dirname(destination), { recursive: true });
  const staged = mkdtempSync(destination + '.pending-');
  let previous;
  try {
    for (const frame of visualFrames)
      copyFileSync(path.join(candidate, 'round-1', frame.name), path.join(staged, frame.name));
    writeFileSync(
      path.join(staged, 'baseline.json'),
      JSON.stringify(
        {
          ...report,
          status: 'APPROVED',
          scope: 'visual:baseline',
          approvedAt: new Date().toISOString(),
          candidate: path.resolve(candidate)
        },
        null,
        2
      )
    );
    loadApprovedVisualBaseline(staged);
    // Keep the prior approval available for recovery even if the process stops between renames.
    if (existsSync(destination)) {
      const backup = destination + '.previous-' + randomUUID();
      renameSync(destination, backup);
      previous = backup;
    }
    renameSync(staged, destination);
  } catch (error) {
    runProofCleanup({ error }, 'Visual baseline rollback failed. Check ' + (previous ?? staged), [
      () => {
        if (previous) renameSync(previous, destination);
      },
      () => rmSync(staged, { recursive: true, force: true })
    ]);
    throw error;
  }
}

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
  const entry = 'dev/visual-gallery/index.ts';
  let apk = values.apk && path.resolve(values.apk);
  let build = apk && checkAndroidArtifact(root, apk, { entry });
  const baseline = values['capture-baseline'] ? undefined : loadApprovedVisualBaseline(baselineDirectory);
  const version = assertAgentDeviceVersion(root);
  const device = proofDeviceForSerial(values.serial);
  const before = device.identity();
  const { adb } = device;
  const environment = {
    avd: device.avd,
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
  if (values.build) {
    const built = buildDeviceProof(root, { name: 'visual-gallery', entryFile: entry, scheme: 'wzvisual' });
    apk = built.apk;
    build = { ...built.artifact, scope: 'current' };
    console.log(`Gallery APK: ${apk}`);
  }
  const started = Date.now();
  const replays = {};
  let report;
  try {
    const outcome = await withProofCheckpoint({
      directory: path.join(root, '.codex-tmp', 'review-remediation-checkpoints', device.avd),
      device,
      prepare: () => installCheckedDeviceApk(root, build, { adb, pkg: device.package, apk, expected: before }),
      run: async () => {
        report = {
          environment,
          build,
          apkSha256: build.sha256,
          revision: build.revision,
          dirty: build.dirty,
          frames: []
        };
        adb('shell', 'am', 'start', '-n', proofActivity, '-f', '0x10008000');
        const rounds = visualRounds(values);
        for (let round = 1; round <= rounds; round++) {
          const target = path.join(directory, `round-${round}`);
          mkdirSync(target);
          for (const frame of visualFrames) {
            const image = path.join(target, frame.name);
            const session = `visual-${path.basename(directory)}-${round}-${frame.scene}-${frame.theme}-${frame.font}`;
            const replayFile = path.join(root, captureReplay);
            recordReplayInput(root, replays, replayFile);
            const junit = path.join(target, `${frame.name}.junit.xml`);
            const args = [
              'test',
              replayFile,
              '--reporter',
              'default',
              '--reporter',
              `junit:${junit}`,
              '--retries',
              '0',
              '--platform',
              'android',
              '--serial',
              values.serial,
              '--device',
              device.avd.replaceAll('_', ' '),
              '--session',
              session,
              '--artifacts-dir',
              path.join(target, `${frame.name}-steps`)
            ];
            for (const [key, value] of Object.entries({
              SCENE: frame.scene,
              THEME: frame.theme,
              FONT: frame.font,
              THEME_LABEL: frame.theme === 'light' ? '浅色' : '深色',
              FONT_LABEL: frame.font === 1 ? '100%' : '140%',
              IMAGE: image.replaceAll('\\', '/')
            }))
              args.push('-e', `${key}=${value}`);
            let output;
            try {
              output = runAgentDevice(args, { capture: true, echoCapture: false, timeout: 105_000 });
              assertCompleteDeviceReplay(readFileSync(junit, 'utf8'), replayFile, session);
            } catch (error) {
              writeFileSync(
                path.join(target, `${frame.name}.log`),
                [String(error), error.stdout, error.stderr].filter(Boolean).join('\n')
              );
              try {
                writeFileSync(
                  path.join(target, `failure-${frame.name}`),
                  execFileSync('adb', ['-s', values.serial, 'exec-out', 'screencap', '-p'], {
                    env: unsignedReleaseChildEnv(process.env, {}),
                    maxBuffer: 16 * 1024 * 1024
                  })
                );
              } catch (captureError) {
                error.captureError = String(captureError);
              }
              throw error;
            }
            writeFileSync(path.join(target, `${frame.name}.log`), output);
            if (round === 1) report.frames.push({ name: frame.name, captures: [hashFile(image)] });
            else {
              compareVisualFrame(
                path.join(directory, 'round-1', frame.name),
                image,
                path.join(target, `diff-${frame.name}`)
              );
              report.frames.find((item) => item.name === frame.name).captures.push(hashFile(image));
            }
            if (
              baseline &&
              hashFile(path.join(baselineDirectory, frame.name)) !==
                baseline.frames.find((item) => item.name === frame.name)?.captures[0]
            )
              throw new Error(`Reviewed baseline checksum changed: ${frame.name}`);
            if (baseline)
              compareVisualFrame(
                path.join(baselineDirectory, frame.name),
                image,
                path.join(target, `diff-${frame.name}`)
              );
          }
          assertVisualFontFrames(target);
        }
        return report;
      }
    });
    checkReplayInputs(root, replays);
    report = {
      ...outcome.result,
      restoration: outcome.checkpoint,
      ...evidence({
        scope: baseline ? 'visual:device' : 'visual:candidate',
        status: baseline ? 'PASS' : 'NEEDS_REVIEW',
        startedAt: started,
        checks: outcome.result.frames.map((f) => f.name),
        inputs: {
          build,
          environment,
          installation: evidenceKey([before.uid, before.firstInstallTime]),
          replays,
          baseline: baseline ? evidenceKey([baseline.approvedAt, baseline.frames]) : null
        }
      }),
      stable: Boolean(values['capture-baseline'])
    };
    writeFileSync(
      path.join(directory, values['capture-baseline'] ? 'candidate.json' : 'result.json'),
      JSON.stringify(report, null, 2)
    );
    console.log(
      `${values['capture-baseline'] ? 'NEEDS_REVIEW: 3 stable captures' : 'VISUAL_DEVICE_PASS'}; ${visualFrames.length} frames; ${Math.round(report.elapsedMs / 1000)}s; ${directory}`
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
          error: String(error),
          restoration: error.checkpoint
        },
        null,
        2
      )
    );
    throw new Error(`Visual suite failed; evidence: ${directory}`, { cause: error });
  }
}

if (import.meta.main) await runVisualDevice();
