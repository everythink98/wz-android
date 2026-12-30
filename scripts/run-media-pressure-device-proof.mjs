import { checkAndroidArtifact } from './android-artifact.mjs';
import { unsignedReleaseChildEnv } from './release-environment.mjs';
import { readDeviceProofReceipt } from './device-proof-runtime.mjs';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import pngjs from 'pngjs';
import { parseAndroidVersionCode, parseInstalledBaseApkPath, parseRetainedInstallation } from './adb-runtime.mjs';
import { runAgentDevice } from './agent-device-runtime.mjs';
import { readProofAvd, sharedApi35Avd } from './isolated-proof-avd.mjs';
import { inspectMediaPressureClip, recordMediaPressureEntry } from './media-pressure-clip.mjs';

const pkg = 'com.wz.reader';
const hash = (value) => createHash('sha256').update(value).digest('hex');
const check = (value, message) => {
  if (!value) throw new Error(message);
};

export function assertMediaPressureAvd(avd) {
  avd = avd.trim().split(/\r?\n/)[0].trim();
  check(avd === 'WZ_ImageRuntime_Test_API35' || avd === sharedApi35Avd, `Refusing non-proof device: ${avd}`);
  return avd;
}

// This proof uses a moving lavfi testsrc2 pattern. Never classify ordinary user video by color.
export function mediaPatternFrame(name, { width, height, data }) {
  const pixels = width * height;
  check(pixels > 0 && data.length === pixels * 4, `Invalid RGBA frame: ${name}`);
  // The 320 × 180 pattern is centered in fullscreen. Ignore Android's immersive hint in the letterbox.
  const rows = name.startsWith('video-sample-') ? height : Math.min(height, Math.round((width * 9) / 16));
  const start = Math.floor((height - rows) / 2) * width * 4;
  const end = start + rows * width * 4;
  let blackPixels = 0;
  let colorPixels = 0;
  for (let offset = 0; offset < data.length; offset += 4) {
    const r = data[offset],
      g = data[offset + 1],
      b = data[offset + 2];
    if ((r | g | b) === 0) blackPixels++;
    if (offset >= start && offset < end && Math.max(r, g, b) - Math.min(r, g, b) >= 64) colorPixels++;
  }
  return { name, width, height, blackPixels, colorPixels, digest: hash(data.subarray(start, end)) };
}

export function assertMediaPressureFrames(frames, roundResults, endedFrame) {
  check(endedFrame?.name === 'video-sample-ended', 'Missing ended video sample');
  check(
    endedFrame.colorPixels >= endedFrame.width * endedFrame.height * 0.01,
    'No video pattern after reattaching an ended player'
  );
  const expectedRounds = new Set(
    roundResults.filter((round) => round.fullscreenRetention).map((round) => String(round.index))
  );
  check(frames.length === 2 * (1 + expectedRounds.size), 'Missing inline or fullscreen samples');
  for (let i = 0; i < frames.length; i += 2) {
    const first = frames[i],
      last = frames[i + 1];
    const paired =
      i === 0
        ? first.name === 'video-sample-1' && last.name === 'video-sample-2'
        : first.name.endsWith('-fullscreen-hold-start') && last.name === first.name.replace(/-start$/, '-end');
    check(paired, `Missing matching samples for ${first.name}`);
    if (i > 0) {
      const round = /^\d+-(\d+)-await-fullscreen-exit-/.exec(first.name)?.[1];
      check(round && expectedRounds.delete(round), `Duplicate or unexpected fullscreen sample: ${first.name}`);
    }
    for (const frame of [first, last]) {
      // Allow the portrait letterbox and controller dimming, but not a black screen with a few colored controls.
      check(frame.colorPixels >= frame.width * frame.height * 0.01, `No color pattern in ${frame.name}`);
    }
    check(first.digest !== last.digest, `Video samples unchanged at ${first.name}`);
  }
}

export function readMediaPressureIdentity(shell) {
  const packageDump = shell('dumpsys', 'package', pkg);
  const { uid, firstInstallTime } = parseRetainedInstallation(packageDump, pkg);
  const versionCode = parseAndroidVersionCode(packageDump);
  const apkPath = parseInstalledBaseApkPath(shell('pm', 'path', '--user', '0', pkg));
  const apkHash = shell('sha256sum', apkPath).trim().split(/\s+/)[0];
  check(/^[a-f0-9]{64}$/.test(apkHash), 'Installed APK hash is unavailable');
  return { uid, firstInstallTime, versionCode, apkPath, apkHash };
}

export function assertMediaPressureReceipt(receipt, expected, complete = false) {
  check(receipt?.token === expected.token, 'Receipt token mismatch');
  check(/^[a-f0-9]{32}$/.test(receipt.buildId), 'Missing native buildId');
  check(/^process-[a-f0-9]{32}$/.test(receipt.processSessionId), 'Missing native process identity');
  if (expected.buildId) check(receipt.buildId === expected.buildId, 'Native buildId changed or mismatched');
  if (expected.processSessionId)
    check(receipt.processSessionId === expected.processSessionId, 'Native process restarted');
  check(receipt.versionCode === expected.versionCode, 'Installed versionCode and receipt differ');
  check(receipt.isDev === false && receipt.isHermes === true, 'Proof must run its release Hermes bundle');
  check(
    receipt.rounds === (expected.rounds ?? 20) &&
      receipt.minSeconds === 180 &&
      receipt.externalEvery === (expected.externalEvery ?? 5),
    'Unexpected workload'
  );
  check(Array.isArray(receipt.errors) && receipt.errors.length === 0 && !receipt.error, 'Proof reported an error');
  check(receipt.phase !== 'failed', 'Native media proof failed');
  check(
    typeof receipt.phase === 'string' &&
      /^[a-z-]+$/.test(receipt.phase) &&
      Number.isSafeInteger(receipt.completedRounds) &&
      receipt.completedRounds >= 0,
    'Invalid proof phase or round'
  );
  if (!complete) return;
  check(receipt.phase === 'passed', 'Native media proof has not completed');
  check(receipt.completedRounds >= receipt.rounds && receipt.elapsedMs >= 180_000, 'Insufficient rounds or duration');
  check(
    Array.isArray(receipt.roundResults) && receipt.roundResults.length === receipt.completedRounds,
    'Incomplete round results'
  );
  let previousCreated = 0;
  let externalRounds = 0;
  for (const [index, round] of receipt.roundResults.entries()) {
    const external = index % receipt.externalEvery === 0 || index === receipt.rounds - 1;
    // One shared audio, A, HLS B, C and the new A after eviction. Reattachment must not allocate.
    check(
      round.index === index &&
        Number.isSafeInteger(round.created) &&
        round.created - previousCreated === 5 &&
        round.created === round.released,
      `Missing native player creation or release in round ${index}`
    );
    const [a, b, back, c, hlsReturn, restored] = round.videoSerials ?? [];
    check(
      round.videoSerials?.length === 6 &&
        (a === previousCreated + 1 || a === previousCreated + 2) &&
        b === previousCreated + 3 &&
        back === a &&
        c === previousCreated + 4 &&
        hlsReturn === b &&
        restored === round.created,
      `Unexpected video reuse or eviction in round ${index}`
    );
    const retained = round.fullscreenRetention;
    if (external) {
      externalRounds++;
      check(retained?.serial === a, `Fullscreen retention does not belong to the recycled player in round ${index}`);
      check(
        retained.retainedMs >= 600,
        'Fullscreen did not retain the player after committed inline removal for 600ms'
      );
      check(
        retained.startedPlaying === true &&
          Number.isFinite(retained.startPosition) &&
          Number.isFinite(retained.endPosition) &&
          retained.endPosition - retained.startPosition >= 0.3,
        'Retained fullscreen did not advance the real native playback position'
      );
    } else check(!retained, `Unexpected fullscreen retention in round ${index}`);
    previousCreated = round.created;
  }
  check(
    receipt.created > 0 &&
      receipt.created === receipt.released &&
      receipt.roundResults.at(-1)?.created === receipt.created &&
      receipt.peakPlayers === 4 &&
      receipt.livePlayers === 0 &&
      receipt.players?.length === 0 &&
      receipt.observerSubscriptions === 0,
    'Native player calls or proof observers did not settle'
  );
  check(
    receipt.fullscreenEntries === externalRounds &&
      receipt.fullscreenExits === externalRounds &&
      receipt.backgroundEntries === externalRounds &&
      receipt.foregroundReturns === externalRounds,
    'Missing native fullscreen or real background transitions'
  );
}

function retainedFullscreen(receipt) {
  const serial = receipt?.fullscreenRetention?.serial;
  return (
    receipt?.phase === 'await-fullscreen-exit' &&
    receipt.inlineVideoMounted === false &&
    receipt.players?.some(
      (player) =>
        player.serial === serial &&
        player.fullscreen === true &&
        player.fullscreenActive === true &&
        typeof player.detachedAt === 'number'
    )
  );
}

export async function driveMediaFullscreen({
  receipt,
  snapshot,
  tap,
  readReceipt,
  screenshot = (_name) => {},
  wait = (ms) => delay(ms)
}) {
  const entering = receipt.phase === 'await-fullscreen-enter';
  check(entering || receipt.phase === 'await-fullscreen-exit', 'Unexpected fullscreen phase');
  const counter = entering ? 'fullscreenEntries' : 'fullscreenExits';
  const otherCounter = entering ? 'fullscreenExits' : 'fullscreenEntries';
  const labels = entering
    ? ['Enter fullscreen', '进入全屏模式', '進入全螢幕模式', '進入全螢幕']
    : ['Exit fullscreen', '退出全屏模式', '結束全螢幕模式', '關閉全螢幕'];
  const transitioned = (current) =>
    current?.token === receipt.token &&
    current[counter] === receipt[counter] + 1 &&
    current[otherCounter] === receipt[otherCounter] &&
    (!entering || retainedFullscreen(current));
  if (!entering) {
    check(retainedFullscreen(receipt), 'Missing committed inline removal and native fullscreen retention');
    // RN MainActivity timers pause behind FullscreenPlayerActivity; keep the real fullscreen open on the host clock.
    screenshot('fullscreen-hold-start');
    await wait(750);
    screenshot('fullscreen-hold-end');
    const retained = readReceipt();
    check(
      retained?.token === receipt.token && retainedFullscreen(retained),
      'Fullscreen retention lost during the host hold'
    );
  }
  const visible = (node) =>
    node.enabled === true && node.visibleToUser === true && node.rect?.width > 0 && node.rect?.height > 0;
  const press = (node) => {
    const { x, y, width, height } = node.rect;
    check([x, y, width, height].every(Number.isFinite) && x >= 0 && y >= 0, 'Invalid observed target rectangle');
    // Tap this observed rectangle immediately; resolving the selector again can race native auto-hide animation.
    return tap(Math.round(x + width / 2), Math.round(y + height / 2), node);
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    if (transitioned(readReceipt())) return;
    let nodes = snapshot(`attempt-${attempt + 1}`);
    let button = nodes.find((node) => node.identifier === `${pkg}:id/exo_fullscreen` && visible(node));
    if (!button) {
      const frame = nodes.find(
        (node) =>
          [`${pkg}:id/texture_player_view`, `${pkg}:id/player_view`, 'forum-content-video-frame'].includes(
            node.identifier
          ) && visible(node)
      );
      check(frame, 'No visible native video frame to reveal fullscreen controls');
      await press(frame);
      await wait(200);
      nodes = snapshot(`attempt-${attempt + 1}-revealed`);
      button = nodes.find((node) => node.identifier === `${pkg}:id/exo_fullscreen` && visible(node));
    }
    check(button && button.hittable !== false, 'Actual visible exo_fullscreen button absent');
    check(labels.includes(button.label), `Expected native fullscreen ${entering ? 'enter' : 'exit'} button`);
    await press(button);
    for (let poll = 0; poll < 16; poll++) {
      await wait(250);
      if (transitioned(readReceipt())) return;
    }
  }
  throw new Error(
    `Native fullscreen ${entering ? 'enter' : 'exit'} was not confirmed after two observed button attempts`
  );
}

export async function runMediaPressureDeviceProof(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv,
    options: {
      serial: { type: 'string' },
      apk: { type: 'string' },
      output: { type: 'string' },
      rounds: { type: 'string', default: '20' },
      'every-round': { type: 'boolean' },
      ffmpeg: { type: 'string' },
      'build-id': { type: 'string' }
    }
  });
  check(
    values.serial && values.apk && values.output,
    'Required: --serial <serial> --apk <apk> --output <new-directory>'
  );
  if (values['build-id']) check(/^[a-f0-9]{32}$/.test(values['build-id']), 'Invalid --build-id');
  const rounds = Number(values.rounds);
  const externalEvery = values['every-round'] ? 1 : 5;
  check(Number.isInteger(rounds) && rounds >= 20 && rounds <= 100, 'Invalid --rounds');
  const env = unsignedReleaseChildEnv(process.env, {});
  if (values.ffmpeg !== undefined) {
    check(values.ffmpeg, 'Missing --ffmpeg executable');
    execFileSync(values.ffmpeg, ['-version'], { env, timeout: 10_000, windowsHide: true, stdio: 'ignore' });
  }
  const output = path.resolve(values.output);
  check(!existsSync(output), 'Output directory already exists; preserving existing evidence');
  const artifact = checkAndroidArtifact(path.resolve(import.meta.dirname, '..'), path.resolve(values.apk), {
    entry: 'dev/media-pressure-proof/index.tsx'
  });
  check(!values['build-id'] || values['build-id'] === artifact.buildId, 'Proof build ID mismatch');
  const apkHash = artifact.sha256;
  mkdirSync(output, { recursive: true });
  // Index 0 and the last requested round always include fullscreen and Home, even off cadence.
  // The original ten minutes cover 20 rounds and 5 such cycles. Add 10s per extra playback round
  // and 10s per extra device cycle, without changing the per-command or app-side timeouts.
  const externalRounds = Math.ceil((rounds - 1) / externalEvery) + 1;
  const budgetMs = 600_000 + (rounds - 20) * 10_000 + (externalRounds - 5) * 10_000;
  const cleanupReserveMs = 30_000;
  let deadline = Date.now() + budgetMs - cleanupReserveMs;
  const timeout = () => {
    const remaining = deadline - Date.now();
    check(remaining > 0, 'Media pressure runner deadline exceeded');
    return Math.min(10_000, remaining);
  };
  const adb = (args, binary = false) =>
    execFileSync('adb', ['-s', values.serial, ...args], {
      env,
      encoding: binary ? undefined : 'utf8',
      timeout: timeout(),
      maxBuffer: 32 * 1024 * 1024,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });
  const shell = (...args) => adb(['shell', ...args]);
  const token = randomUUID();
  const session = `media-pressure-${token}`;
  const recordings = [];
  const result = {
    passed: false,
    token,
    serial: values.serial,
    apk: path.resolve(values.apk),
    apkHash,
    budgetMs,
    frameCoverage: values.ffmpeg ? 'screenshots-and-entry-clips' : 'screenshots-only',
    screenshotEvidence: [],
    memoryEvidence: []
  };
  const persist = () => writeFileSync(path.join(output, 'result.json'), JSON.stringify(result, null, 2));
  const identity = () => readMediaPressureIdentity(shell);
  let safeToDrive = false;
  let startedEpoch;
  let pid;
  let step = 0;
  let expected;
  let lastReceipt;
  const agent = (args) =>
    runAgentDevice(
      [
        ...args,
        '--platform',
        'android',
        '--serial',
        values.serial,
        '--device',
        result.avd.replaceAll('_', ' '),
        '--session',
        session,
        '--state-dir',
        path.join(output, 'agent')
      ],
      { capture: true, echoCapture: false, timeout: timeout() }
    );
  const snapshot = (name) => {
    const raw = agent(['snapshot', '--json', '--timeout', String(timeout())]);
    writeFileSync(path.join(output, `${name}.snapshot.json`), raw);
    const value = JSON.parse(raw);
    check(value.success && Array.isArray(value.data?.nodes), 'Native accessibility snapshot unavailable');
    return value.data.nodes;
  };
  const samples = [];
  const screenshot = (name) => {
    writeFileSync(path.join(output, `${name}.png`), adb(['exec-out', 'screencap', '-p'], true));
    if (name !== 'failure') samples.push(name);
  };
  const evidence = (name) => {
    const currentPid = shell('pidof', pkg).trim();
    check(/^\d+$/.test(currentPid), 'Expected exactly one running proof process');
    if (pid) check(pid === currentPid, 'Proof process died or restarted');
    pid = currentPid;
    // Sample from the system side. Calling the app's dump handler would force a GC in the measured run.
    const memory = shell('dumpsys', 'meminfo', '--local', '-s', pid);
    writeFileSync(path.join(output, `${name}.meminfo.txt`), memory);
    const heap = /^\s*Native Heap:\s+(\d+)\s+(\d+)/m.exec(memory);
    check(heap, `Missing native heap sample at ${name}`);
    result.memoryEvidence.push({ name, nativeHeapPssKb: Number(heap[1]), nativeHeapRssKb: Number(heap[2]) });
  };
  const readReceipt = () => {
    const receipt = readDeviceProofReceipt(() => shell('run-as', pkg, 'cat', 'cache/media-pressure-proof.json'));
    if (receipt?.token !== token) return null;
    try {
      assertMediaPressureReceipt(receipt, expected);
    } catch (error) {
      // Keep the failure that ended this run separate from the last receipt used to drive the device.
      result.rejectedReceipt = receipt;
      throw error;
    }
    lastReceipt = receipt;
    expected.processSessionId ||= receipt.processSessionId;
    return receipt;
  };
  persist();
  try {
    result.avd = assertMediaPressureAvd(readProofAvd((...args) => adb(args)));
    result.before = identity();
    check(result.before.apkHash === apkHash, 'Installed APK differs from --apk; runner never installs');
    expected = { token, versionCode: result.before.versionCode, buildId: artifact.buildId, rounds, externalEvery };
    const deviceEpoch = shell('date', '+%s').trim();
    startedEpoch = Number(deviceEpoch);
    check(
      /^\d+$/.test(deviceEpoch) && Number.isSafeInteger(startedEpoch) && startedEpoch > 0,
      'Device epoch unavailable'
    );
    agent(['open', pkg, '--no-test-ime']);
    safeToDrive = true;
    evidence('000-before');
    const url = `wzmediapressure://run?token=${token}&rounds=${rounds}&minSeconds=180&externalEvery=${externalEvery}`;
    shell('am', 'start', '-W', '-a', 'android.intent.action.VIEW', '-d', `'${url}'`, '-n', `${pkg}/.MainActivity`);
    let previous = '';
    let sampled = false;
    let backgroundStarted;
    while (Date.now() < deadline) {
      const receipt = readReceipt();
      if (!receipt) {
        await delay(250);
        continue;
      }
      const phaseKey = `${receipt.completedRounds}:${receipt.phase}`;
      if (phaseKey !== previous) {
        previous = phaseKey;
        const name = `${String(++step).padStart(3, '0')}-${phaseKey.replace(':', '-')}`;
        appendFileSync(
          path.join(output, 'receipts.jsonl'),
          JSON.stringify({ observedAt: new Date().toISOString(), ...receipt }) + '\n'
        );
        evidence(name);
        if (receipt.phase === 'await-fullscreen-enter' || receipt.phase === 'await-fullscreen-exit') {
          if (!sampled && receipt.phase === 'await-fullscreen-enter') {
            screenshot('video-sample-1');
            // Leave time to hit the visible fullscreen button before the controls animate away.
            await delay(250);
            screenshot('video-sample-2');
            sampled = true;
          }
          const captureEntry = values.ffmpeg && receipt.phase === 'await-fullscreen-enter';
          const previousRecordings = recordings.length;
          await driveMediaFullscreen({
            receipt,
            snapshot: (attempt) => snapshot(`${name}-${attempt}`),
            tap: async (x, y, node) => {
              let recording;
              if (captureEntry && node.identifier === `${pkg}:id/exo_fullscreen`) {
                recording = await recordMediaPressureEntry({
                  serial: values.serial,
                  output,
                  name: `${name}-attempt-${recordings.length + 1}`,
                  timeout: timeout()
                });
                recordings.push(recording.finished);
              }
              try {
                shell('input', 'tap', String(x), String(y));
              } catch (error) {
                recording?.cancel();
                throw error;
              }
              appendFileSync(
                path.join(output, 'actions.jsonl'),
                JSON.stringify({
                  phase: receipt.phase,
                  at: new Date().toISOString(),
                  x,
                  y,
                  identifier: node.identifier,
                  label: node.label,
                  rect: node.rect
                }) + '\n'
              );
            },
            readReceipt,
            screenshot: (moment) => screenshot(`${name}-${moment}`)
          });
          if (captureEntry) check(recordings.length > previousRecordings, `Missing fullscreen recording for ${name}`);
        } else if (receipt.phase === 'ended-rebound') {
          await delay(350);
          const bytes = adb(['exec-out', 'screencap', '-p'], true);
          writeFileSync(path.join(output, 'video-sample-ended.png'), bytes);
          result.endedFrame = mediaPatternFrame('video-sample-ended', pngjs.PNG.sync.read(bytes));
        } else if (receipt.phase === 'await-background') {
          shell('input', 'keyevent', 'KEYCODE_HOME');
        } else if (receipt.phase === 'await-foreground') {
          backgroundStarted = Date.now();
          await delay(2_500);
          shell('am', 'start', '-W', '-n', `${pkg}/.MainActivity`);
          appendFileSync(
            path.join(output, 'actions.jsonl'),
            JSON.stringify({ phase: 'foreground-return', heldMs: Date.now() - backgroundStarted }) + '\n'
          );
        } else if (receipt.phase === 'passed') {
          assertMediaPressureReceipt(receipt, expected, true);
          check(sampled, 'Missing displayed-frame review samples');
          result.receipt = receipt;
          // Decode after the run so PNG inspection cannot shift the handoff timestamps.
          result.screenshotEvidence = samples.map((name) =>
            mediaPatternFrame(name, pngjs.PNG.sync.read(readFileSync(path.join(output, `${name}.png`))))
          );
          assertMediaPressureFrames(result.screenshotEvidence, receipt.roundResults, result.endedFrame);
          result.passed = true;
          break;
        }
      }
      await delay(250);
    }
    check(result.passed, 'Media pressure proof timed out');
  } catch (error) {
    result.error = error?.message || String(error);
    result.detail = String(error?.stderr || error?.stdout || '');
    result.receipt = lastReceipt;
  } finally {
    const failures = [];
    const clips = await Promise.all(recordings);
    // An overrun must still allow the final identity check before closing the verified session.
    deadline = Math.max(deadline, Date.now()) + cleanupReserveMs;
    for (const [name, collect] of Object.entries({
      identity: () => {
        if (!result.before) return;
        const previouslySafe = safeToDrive;
        safeToDrive = false;
        result.after = identity();
        check(
          JSON.stringify(result.before) === JSON.stringify(result.after),
          'Installed identity changed; device actions frozen'
        );
        safeToDrive = previouslySafe;
      },
      failureScreen: () => {
        if (!result.passed && safeToDrive && lastReceipt && shell('pidof', pkg).trim() === pid) screenshot('failure');
      },
      memory: () => {
        if (pid) evidence('final');
      },
      nativeErrors: () => {
        if (!pid || !startedEpoch) {
          check(!result.passed, 'Cannot review native errors without a process and device epoch');
          return;
        }
        const raw = adb(['logcat', '-d', '-v', 'epoch', `--pid=${pid}`, '*:E']);
        const lines = raw.split(/\r?\n/).filter((line) => Number(line.trim().split(/\s+/)[0]) >= startedEpoch);
        writeFileSync(path.join(output, 'native-errors.log'), lines.join('\n'));
        result.nativeErrorLines = lines.length;
        result.pipConfigurationErrors = lines.filter(
          (line) => line.includes('ExpoVideo') && line.includes('Current activity does not support picture-in-picture')
        ).length;
        result.nativeErrorReview = lines.length
          ? 'REVIEW_REQUIRED'
          : 'No process error-priority lines captured in run interval';
        if (
          lines.some((line) =>
            /FATAL EXCEPTION|Fatal signal|ReactNativeJS.*(?:TypeError|ReferenceError|Error:)/.test(line)
          )
        )
          throw new Error('Fatal native or JavaScript error captured; inspect native-errors.log');
        check(
          result.pipConfigurationErrors === 0,
          'Inline video configured picture-in-picture on an unsupported activity'
        );
      },
      session: () => {
        if (safeToDrive) agent(['close']);
      },
      home: () => {
        if (safeToDrive) shell('input', 'keyevent', 'KEYCODE_HOME');
      }
    })) {
      try {
        collect();
      } catch (error) {
        failures.push(`${name}: ${error?.message || String(error)}`);
      }
    }
    if (values.ffmpeg) {
      result.clipEvidence = clips.map(({ name, file, error }) => {
        if (error) return { name, error };
        try {
          return { name, ...inspectMediaPressureClip(values.ffmpeg, file, timeout()) };
        } catch {
          return { name, error: 'Failed to decode a complete moving fullscreen recording' };
        }
      });
      if (result.passed && result.clipEvidence.length < result.receipt.fullscreenEntries)
        failures.push('Missing fullscreen recordings');
      for (const clip of result.clipEvidence) {
        if (clip.error) failures.push(`${clip.name}: ${clip.error}`);
        else if (clip.blackFrames.length) failures.push(`${clip.name}: ${clip.blackFrames.length} black frames`);
      }
    }
    if (failures.length) {
      result.passed = false;
      result.evidenceErrors = failures;
    }
    persist();
  }
  check(result.passed, result.error || result.evidenceErrors?.join('; ') || 'Media proof failed');
  return result;
}

if (import.meta.main) {
  runMediaPressureDeviceProof().then(
    (result) =>
      console.log(
        JSON.stringify({
          passed: result.passed,
          frameCoverage: result.frameCoverage,
          rounds: result.receipt.completedRounds,
          elapsedMs: result.receipt.elapsedMs
        })
      ),
    (error) => {
      console.error(error.message);
      process.exitCode = 1;
    }
  );
}
