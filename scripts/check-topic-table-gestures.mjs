import { proofPackage as pkg, readProofAvd, sharedApi35Avd } from './isolated-proof-avd.mjs';
import { checkAndroidArtifact } from './android-artifact.mjs';
import { unsignedReleaseChildEnv } from './release-environment.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { runProofCleanup } from './proof-cleanup.mjs';
import { runAgentDevice } from './agent-device-runtime.mjs';
import { installCheckedDeviceApk, readInstalledDeviceApk } from './device-apk-install.mjs';
import { buildDeviceProof } from './device-proof-build.mjs';
import { compileTouchTrace, touchTraceTimes } from './touch-trace.mjs';

const {
  values: { serial, apk: suppliedApk, match, code, repeat, 'first-install': firstInstall }
} = parseArgs({
  options: {
    serial: { type: 'string' },
    apk: { type: 'string' },
    match: { type: 'string' },
    'first-install': { type: 'boolean' },
    code: { type: 'boolean', default: false },
    repeat: { type: 'string', default: '1' }
  }
});
const kind = code ? 'code' : 'table';
const repetitions = Number(repeat);
assert(Number.isSafeInteger(repetitions) && repetitions > 0, '--repeat must be a positive integer');
const filter = match && new RegExp(match);
const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT;
assert(serial && sdk, 'Pass --serial and set ANDROID_HOME.');
const root = process.cwd();
const entry = 'dev/forum-selection-proof/table-gestures.tsx';
let apk = suppliedApk && path.resolve(suppliedApk);
let artifact = apk && checkAndroidArtifact(root, apk, { entry });
const adb = (...args) =>
  execFileSync('adb', ['-s', serial, ...args], {
    env: unsignedReleaseChildEnv(process.env, {}),
    encoding: 'utf8',
    windowsHide: true
  }).trim();
const avd = readProofAvd(adb);
assert(['WZ_ForumSelection_Test_API35', sharedApi35Avd].includes(avd), 'Expected an isolated selection AVD');
const identity = firstInstall ? null : readInstalledDeviceApk(adb, pkg);
const originalIme = adb('shell', 'settings', 'get', 'secure', 'default_input_method');
if (!apk) {
  const built = buildDeviceProof(root, {
    name: 'table-gestures',
    entryFile: entry,
    scheme: 'wztableproof'
  });
  apk = built.apk;
  artifact = built.artifact;
}
const installed = installCheckedDeviceApk(root, artifact, {
  adb,
  pkg,
  apk,
  expected: identity,
  allowNew: identity === null
});
const scratch = path.resolve('.codex-tmp');
mkdirSync(scratch, { recursive: true });
const evidence = mkdtempSync(path.join(scratch, 'table-gesture-replay-'));
const session = `table-gestures-${randomUUID()}`;
const remote = `/data/local/tmp/${session}.jar`;
const agent = (...args) =>
  runAgentDevice(
    [
      ...args,
      '--platform',
      'android',
      '--serial',
      serial,
      '--device',
      avd.replaceAll('_', ' '),
      '--session',
      session,
      '--state-dir',
      path.join(evidence, 'agent')
    ],
    { capture: true, echoCapture: false }
  );
const snapshot = () => JSON.parse(agent('snapshot', '--json')).data.nodes;
const systemLongPress = Number(adb('shell', 'settings', 'get', 'secure', 'long_press_timeout')) || 500;
const hold = Math.max(450, systemLongPress) + 280;
const beforeTimeout = Math.max(1, Math.min(450, systemLongPress) - 100);
const results = [];
let sessionOpened = false;
let failure;

function tap(nodes, label) {
  const rect = nodes.find((node) => node.label?.toUpperCase() === label.toUpperCase())?.rect;
  assert(rect, `Missing ${label}`);
  adb(
    'shell',
    'input',
    'tap',
    String(Math.round(rect.x + rect.width / 2)),
    String(Math.round(rect.y + rect.height / 2))
  );
}

async function measure(controls, opening, wide, previous = 0) {
  for (let attempt = 0; attempt < 5; attempt++) {
    tap(controls, 'Measure');
    await delay(80);
    const tree = snapshot();
    const frame = tree.find(
      (node) => node.identifier === (code ? 'topic-code-scroll' : 'topic-html-table-scroll')
    )?.rect;
    const label = tree.find((n) => n.identifier === 'table-gesture-reading')?.label;
    const value = label?.startsWith('{') ? JSON.parse(label) : null;
    if (frame && value?.sample > previous && value.opening === opening && value.wide === wide && !!value.code === code)
      return { ...value, frame, child: tree.find((n) => n.identifier === 'table-cell-action')?.rect };
  }
  throw new Error('No fresh native cell measurement for the chosen table');
}

function trace(state, moves, duration, terminal = 1, target, secondFinger = false) {
  const { density, frame, wide } = state;
  // Start on the text in a visible interior cell, including after priming a rightward drag.
  const columnWidth = wide ? 104 * density : frame.width / 2;
  const base = state.x * density + 8 * density;
  const cellX = base + Math.ceil((frame.x + frame.width * 0.25 - base) / columnWidth) * columnWidth;
  const x = Math.round(target ? target.x + target.width / 2 : code ? frame.x + frame.width / 3 : cellX);
  const y = Math.round(target ? target.y + target.height / 2 : frame.y + Math.min(frame.height / 2, 17 * density));
  const samples = [
    [0, 0, x, y],
    ...moves.map(([time, dx, dy]) => [time, 2, x + Math.round(dx * density), y + Math.round(dy * density)])
  ];
  if (secondFinger) {
    // Android encodes pointer index 1 in the high byte of POINTER_DOWN and POINTER_UP.
    const fingers = [x, y, x + Math.round(16 * density), y];
    samples.push([80, 0x105, ...fingers], [170, 0x106, ...fingers]);
  }
  samples.push([duration, terminal, samples.at(-1)[2], samples.at(-1)[3]]);
  const result = adb(
    'shell',
    `CLASSPATH=${remote} app_process / TouchTrace '${samples.map((event) => event.join(',')).join(';')}'`
  );
  return touchTraceTimes(
    result,
    samples,
    'Touch delivery exceeded the timing tolerance',
    'Motion samples were dropped'
  );
}

function drag(dx, dy) {
  return [
    [35, 8 * dx, 8 * dy],
    [95, 30 * dx, 30 * dy],
    [170, 52 * dx, 52 * dy]
  ];
}

function dragThroughTimeout(dx, dy) {
  const samples = Math.ceil(hold / 16);
  return Array.from({ length: samples }, (_, i) => {
    const distance = (52 * (i + 1)) / samples;
    return [(i + 1) * 16, dx * distance, dy * distance];
  });
}

// Reading gestures start on the same text as the stationary positive control.
const cases = [
  { name: 'stationary hold', moves: [], duration: hold, long: true },
  { name: 'small jitter and hold', moves: [[65, 2, 1]], duration: hold, long: true },
  { name: 'short tap', moves: [], duration: 100 },
  { name: 'continuous vertical drag', moves: dragThroughTimeout(0, -1), duration: hold + 30, axis: 'y', sign: -1 },
  { name: 'continuous horizontal drag', moves: dragThroughTimeout(-1, 0), duration: hold + 30, axis: 'x', sign: -1 },
  {
    name: 'up',
    moves: drag(0, -1),
    duration: 205,
    axis: 'y',
    sign: -1
  },
  {
    name: 'down',
    moves: drag(0, 1),
    duration: 205,
    axis: 'y',
    sign: 1
  },
  {
    name: 'left',
    moves: drag(-1, 0),
    duration: 205,
    axis: 'x',
    sign: -1
  },
  {
    name: 'right',
    prime: true,
    moves: drag(1, 0),
    duration: 205,
    axis: 'x',
    sign: 1
  },
  {
    name: 'right at left edge',
    moves: [
      [40, 8, 0],
      [120, 46, 0]
    ],
    duration: hold,
    stillX: true
  },
  {
    name: 'vertical then hold',
    moves: [
      [60, 0, 6],
      [110, 0, 20],
      [180, 0, 38]
    ],
    duration: hold,
    axis: 'y',
    sign: 1
  },
  {
    name: 'horizontal then hold',
    moves: [
      [60, -6, 0],
      [145, -25, 0]
    ],
    duration: hold,
    axis: 'x',
    sign: -1
  },
  {
    name: 'vertical out and back',
    moves: [
      [65, 0, 6],
      [140, 0, 0]
    ],
    duration: hold
  },
  {
    name: 'horizontal out and back',
    moves: [
      [65, -6, 0],
      [140, 0, 0]
    ],
    duration: hold
  },
  {
    name: 'quick vertical out and back',
    moves: [
      [80, 0, 7],
      [84, 0, 0]
    ],
    duration: hold
  },
  {
    name: 'quick horizontal out and back',
    moves: [
      [80, -7, 0],
      [84, 0, 0]
    ],
    duration: hold
  },
  {
    name: 'vertical diagonal',
    moves: [
      [60, 2, -7],
      [120, 5, -21],
      [190, 9, -45]
    ],
    duration: hold,
    axis: 'y',
    sign: -1
  },
  {
    name: 'horizontal diagonal',
    moves: [
      [60, -7, 2],
      [190, -45, 9]
    ],
    duration: hold,
    axis: 'x',
    sign: -1
  },
  { name: 'diagonal just over long-press tolerance', moves: [[60, 3.4, 3.4]], duration: hold },
  { name: 'slow drift up before timeout', moves: [[beforeTimeout, 0, -6]], duration: hold },
  { name: 'slow drift down before timeout', moves: [[beforeTimeout, 0, 6]], duration: hold },
  { name: 'slow drift left before timeout', moves: [[beforeTimeout, -6, 0]], duration: hold },
  { name: 'slow drift right before timeout', moves: [[beforeTimeout, 6, 0]], duration: hold },
  { name: 'cancel before timeout', moves: [], duration: 90, terminal: 3 },
  { name: 'second finger down and up before timeout', moves: [], duration: hold, secondFinger: true },
  { name: 'nested button tap', child: 'tap', moves: [], duration: 90 },
  { name: 'nested button hold', child: 'hold', moves: [], duration: hold }
];

try {
  compileTouchTrace(sdk, evidence);
  adb('push', path.join(evidence, 'touch.jar'), remote);
  agent('open', pkg);
  sessionOpened = true;
  agent('wait', 'id="table-gesture-reading"', '30000');
  if (code) tap(snapshot(), 'Table');
  for (const opening of [true, false]) {
    if (!opening) tap(snapshot(), 'Opening');
    for (const wide of [true, false]) {
      const groupStart = results.length;
      const controls = snapshot();
      if (!controls.some((node) => node.label?.toUpperCase() === (wide ? 'WIDE' : 'NARROW')))
        tap(controls, wide ? 'Narrow' : 'Wide');
      for (const g of cases.flatMap((scenario) => Array(repetitions).fill(scenario))) {
        const title = `${kind} / ${opening ? 'opening' : 'reply'} / ${wide ? 'wide' : 'narrow'} / ${g.name}`;
        if ((g.child && (opening || code)) || (filter && !filter.test(title))) continue;
        tap(controls, 'Reset');
        await delay(320);
        let before = await measure(controls, opening, wide);
        assert.equal(before.sample, 1, 'Each trace must start in a freshly mounted table');
        assert.equal(before.selects + before.copies, 0, 'Reset did not clear the observations');
        if (wide && g.prime) {
          trace(
            before,
            [
              [40, -22, 0],
              [110, -72, 0]
            ],
            300
          );
          await delay(250);
          const primed = await measure(controls, opening, wide, before.sample);
          assert(primed.x < before.x - 20, 'Rightward test must start inside a scrolled table');
          before = primed;
        }
        const target = g.child && before.child;
        if (g.child) assert(target, 'Nested cell button must be visible');
        const sampleTimes = trace(before, g.moves, g.duration, g.terminal, target, g.secondFinger);
        await delay(Math.max(300, hold - g.duration + 80));
        const after = await measure(controls, opening, wide, before.sample);
        const result = {
          title,
          sampleTimes,
          frameY: [before.frame.y, after.frame.y],
          contentY: [before.y, after.y],
          dx: after.x - before.x,
          dy: after.y - before.y,
          selections: after.selects,
          copies: after.copies,
          childTaps: after.childTaps,
          childHolds: after.childHolds
        };
        try {
          assert.equal(after.selects, Number(!!g.long && opening), 'unexpected native selection count');
          assert.equal(after.copies, Number(!!g.long && !opening), 'unexpected reply copy count');
          assert.equal(after.childTaps, Number(g.child === 'tap'), 'unexpected nested button tap');
          assert.equal(after.childHolds, Number(g.child === 'hold'), 'unexpected nested button long press');
          if (g.axis === 'y') {
            assert(result.dy * g.sign > 3, 'vertical list did not follow the finger');
            assert(Math.abs(result.dx) < 2, 'vertical drag moved the table sideways');
          }
          if (g.axis === 'x') {
            if (wide) assert(result.dx * g.sign > 3, 'overflow table did not follow the finger');
            else assert(Math.abs(result.dx) < 2, 'a fitting table scrolled horizontally');
            if (wide || g.moves.every(([, , dy]) => dy === 0))
              assert(Math.abs(result.dy) < 2, 'horizontal drag moved the list vertically');
          }
          if (g.stillX) assert(Math.abs(result.dx) < 2, 'table crossed its left boundary');
          result.passed = true;
        } catch (error) {
          result.error = error.message;
          console.error('FAIL', title, result);
        }
        results.push(result);
      }
      const count = results.length - groupStart;
      if (count) console.log('Checked', kind, opening ? 'opening' : 'reply', wide ? 'wide' : 'narrow', count);
    }
  }
  assert(results.length && results.every((r) => r.passed), 'Table gesture matrix has failures or no matching cases');
  console.log(`PASS: ${results.length} ${kind} gesture cases`);
} catch (error) {
  failure = { error };
  throw error;
} finally {
  runProofCleanup(failure, 'Table gesture proof cleanup failed', [
    () =>
      writeFileSync(
        path.join(evidence, 'results.json'),
        JSON.stringify({ avd, apkSha256: installed.apkSha256, hold, results }, null, 2)
      ),
    () => {
      if (sessionOpened) agent('close');
    },
    () => adb('shell', 'rm', '-f', remote),
    () => {
      if (adb('shell', 'settings', 'get', 'secure', 'default_input_method') !== originalIme)
        adb('shell', 'ime', 'set', originalIme);
    }
  ]);
}
