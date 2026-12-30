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
import { isDeepStrictEqual } from 'node:util';
import { PNG } from 'pngjs';
import { runAgentDevice } from './agent-device-runtime.mjs';
import { runProofCleanup } from './proof-cleanup.mjs';
import { offlineEntry } from './device-proof-build.mjs';

const root = path.resolve(import.meta.dirname, '..');
export const visualReplayFiles = ['scripts/visual-frames.mjs', 'scripts/offline-device.mjs'];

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
    report.inputs?.build?.entry !== offlineEntry ||
    !report.inputs?.installation ||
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
    report.inputs?.build?.entry !== offlineEntry ||
    !report.inputs?.installation
  )
    throw new Error('Candidate lacks stable captures and verified offline installation');
  if (visualReplayFiles.some((file) => report.inputs.replays?.[file] !== hashFile(path.join(root, file))))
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

export function captureVisualFrames({ step, wait, press }, { directory, rounds, baseline }) {
  const frames = visualFrames.map(({ name }) => ({ name, captures: [] }));
  press('视觉画廊');
  for (let round = 1; round <= rounds; round++) {
    const target = path.join(directory, `round-${round}`);
    mkdirSync(target);
    for (const [index, frame] of visualFrames.entries()) {
      const image = path.join(target, frame.name);
      const id = `visual-frame-${frame.scene}-${frame.theme}-${frame.font}`;
      wait('id="visual-gallery-search"');
      step('fill', 'id="visual-gallery-search"', frame.scene);
      press(frame.theme === 'light' ? '浅色' : '深色');
      press(frame.font === 1 ? '100%' : '140%');
      press('标准');
      press('全屏预览');
      wait(`id="${id}-full"`);
      wait('id="visual-gallery-ready"');
      step('wait', '1000');
      step('screenshot', image);
      step('back');
      wait(`id="${id}-controls"`);
      frames[index].captures.push(hashFile(image));
      if (round > 1) compareVisualFrame(path.join(directory, 'round-1', frame.name), image, image + '.diff.png');
      if (baseline) {
        const reference = path.join(baselineDirectory, frame.name);
        if (hashFile(reference) !== baseline.frames.find((record) => record.name === frame.name)?.captures[0])
          throw new Error('Reviewed baseline checksum changed: ' + frame.name);
        compareVisualFrame(reference, image, image + '.diff.png');
      }
      console.log('FRAME', round, frame.name);
    }
    assertVisualFontFrames(target);
  }
  return frames;
}
