// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { temporaryDirectory } from './temporaryDirectory';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { runAgentDevice } from '../../scripts/agent-device-runtime.mjs';
import {
  assertVisualEnvironment,
  compareVisualFrame,
  captureVisualFrames,
  visualReplayFiles,
  loadApprovedVisualBaseline,
  visualFrames
} from '../../scripts/visual-frames.mjs';

vi.mock('../../scripts/agent-device-runtime.mjs', () => ({
  runAgentDevice: vi.fn(),
  assertAgentDeviceVersion: vi.fn()
}));
const { PNG } = createRequire(import.meta.url)('pngjs');
afterEach(() => {
  vi.resetAllMocks();
});
function images() {
  const directory = temporaryDirectory('wz-visual-compare-');
  const baseline = path.join(directory, 'baseline.png');
  const current = path.join(directory, 'current.png');
  const png = new PNG({ width: 20, height: 20 });
  png.data.fill(255);
  writeFileSync(baseline, PNG.sync.write(png));
  writeFileSync(current, readFileSync(baseline));
  return { baseline, current, diff: path.join(directory, 'diff.png') };
}
function approvedFixture(directory: string, color = 255) {
  const image = new PNG({ width: 20, height: 20 });
  image.data.fill(color);
  const regular = PNG.sync.write(image);
  image.data.fill(0, 0, 3);
  const enlarged = PNG.sync.write(image);
  const frames = visualFrames.map((frame) => {
    const bytes = frame.font === 1 ? regular : enlarged;
    writeFileSync(path.join(directory, frame.name), bytes);
    const hash = createHash('sha256').update(bytes).digest('hex');
    return { name: frame.name, captures: [hash, hash, hash] };
  });
  const report = {
    stable: true,
    approvedAt: '2026-09-17',
    inputs: { build: { entry: 'dev/e2e/index.tsx' }, installation: 'isolated' },
    frames
  };
  writeFileSync(path.join(directory, 'baseline.json'), JSON.stringify(report));
  return report;
}
describe('device visual result contract', () => {
  it.each(['second frame', 'manifest', 'rename', 'replay changed', 'success'])(
    'keeps a complete approved set through %s',
    async (fault) => {
      const root = temporaryDirectory('wz-visual-approval-');
      const target = path.join(root, 'approved');
      mkdirSync(target);
      const previous = approvedFixture(target);
      const candidate = temporaryDirectory('wz-visual-candidate-');
      const [next] = [1, 2, 3].map((round) => {
        const dir = path.join(candidate, 'round-' + round);
        mkdirSync(dir);
        return approvedFixture(dir, 210);
      });
      const replays = Object.fromEntries(
        visualReplayFiles.map((file) => [
          file,
          fault === 'replay changed' ? '0'.repeat(64) : createHash('sha256').update(readFileSync(file)).digest('hex')
        ])
      );
      const inputs = { ...next.inputs, replays };
      writeFileSync(
        path.join(candidate, 'candidate.json'),
        JSON.stringify({ ...next, inputs, status: 'NEEDS_REVIEW' })
      );
      let copies = 0,
        publications = 0;
      vi.resetModules();
      vi.doMock('node:fs', async (original) => {
        const fs = await original<typeof import('node:fs')>();
        return {
          ...fs,
          copyFileSync: (from: string, to: string) => {
            if (++copies === 2 && fault === 'second frame') throw new Error(fault);
            fs.copyFileSync(from, to);
          },
          writeFileSync: (file: string, data: string) => {
            if (fault === 'manifest' && path.basename(file) === 'baseline.json') throw new Error(fault);
            fs.writeFileSync(file, data);
          },
          renameSync: (from: string, to: string) => {
            if (fault === 'rename' && to === target && ++publications === 1) throw new Error(fault);
            fs.renameSync(from, to);
          }
        };
      });
      try {
        const { approveVisualBaseline } = await import('../../scripts/visual-frames.mjs');
        if (fault === 'success') {
          approveVisualBaseline(candidate, target);
          expect(loadApprovedVisualBaseline(target)).toMatchObject({ status: 'APPROVED', frames: next.frames });
          const backups = readdirSync(root).filter((name) => name !== 'approved');
          expect(backups).toHaveLength(1);
          expect(loadApprovedVisualBaseline(path.join(root, backups[0]))).toEqual(previous);
        } else {
          expect(() => approveVisualBaseline(candidate, target)).toThrow(fault);
          expect(loadApprovedVisualBaseline(target)).toEqual(previous);
          expect(readdirSync(root)).toEqual(['approved']);
        }
      } finally {
        vi.doUnmock('node:fs');
        vi.resetModules();
      }
    }
  );
  it('captures each required scene in both themes and the two light large-font frames', () => {
    const expected = [
      ...[
        'search.idle.recent',
        'search.aggregate.partial',
        'topic.content.structured',
        'user.profile.long',
        'notifications.detail.error',
        'more.sources.mixed'
      ].flatMap((scene) => [
        { scene, theme: 'light', font: 1, name: `${scene}-light-1.png` },
        { scene, theme: 'dark', font: 1, name: `${scene}-dark-1.png` }
      ]),
      { scene: 'search.idle.recent', theme: 'light', font: 1.4, name: 'search.idle.recent-light-1.4.png' },
      { scene: 'user.profile.long', theme: 'light', font: 1.4, name: 'user.profile.long-light-1.4.png' }
    ];
    expect(visualFrames).toHaveLength(expected.length);
    expect(visualFrames).toEqual(expect.arrayContaining(expected));
  });
  it('requires 42 captures and 28 comparisons for a stable offline candidate', () => {
    const directory = temporaryDirectory('wz-visual-offline-');
    const screenshots: string[] = [];
    const image = new PNG({ width: 20, height: 20 });
    const step = (command: string, file: string) => {
      if (command !== 'screenshot') return;
      screenshots.push(file);
      image.data.fill(file.endsWith('-1.4.png') ? 230 : 255);
      writeFileSync(file, PNG.sync.write(image));
    };
    const compare = vi
      .mocked(runAgentDevice)
      .mockReturnValue(JSON.stringify({ success: true, data: { differentPixels: 0, totalPixels: 400 } }));
    const frames = captureVisualFrames(
      { press: vi.fn(), wait: vi.fn(), step },
      { directory, rounds: 3, baseline: undefined }
    );
    expect(new Set(screenshots).size).toBe(42);
    expect(compare).toHaveBeenCalledTimes(28);
    expect(frames.map((record) => record.name)).toEqual(visualFrames.map((frame) => frame.name));
    expect(frames.every((record) => record.captures.length === 3)).toBe(true);
  });

  it('compares the current PNG with the approved PNG and sends differences to the requested output', () => {
    const files = images();
    vi.mocked(runAgentDevice).mockImplementation((args) => {
      expect(args).toEqual([
        'diff',
        'screenshot',
        '--baseline',
        files.baseline,
        files.current,
        '--out',
        files.diff,
        '--threshold',
        '0.1',
        '--json'
      ]);
      const before = PNG.sync.read(readFileSync(args[3]));
      const current = PNG.sync.read(readFileSync(args[4]));
      const differentPixels = before.data.equals(current.data) ? 0 : 1;
      return JSON.stringify({ success: true, data: { differentPixels, totalPixels: before.width * before.height } });
    });
    expect(compareVisualFrame(files.baseline, files.current, files.diff)).toMatchObject({ differentPixels: 0 });
    const changed = PNG.sync.read(readFileSync(files.current));
    changed.data.fill(0, 0, 3);
    writeFileSync(files.current, PNG.sync.write(changed));
    expect(() => compareVisualFrame(files.baseline, files.current, files.diff)).toThrow(/Screenshot differs.*1 pixel/);
  });
  it.each([
    { success: true, data: { differentPixels: 0, totalPixels: 399 } },
    { success: true, data: { match: true } },
    { success: false, data: { differentPixels: 0, totalPixels: 400 } }
  ])('rejects incomplete or failed screenshot evidence: %j', (report) => {
    const files = images();
    vi.mocked(runAgentDevice).mockReturnValue(JSON.stringify(report));
    expect(() => compareVisualFrame(files.baseline, files.current, files.diff)).toThrow('Screenshot differs');
  });
  it('rejects missing baselines and changed dimensions before invoking the comparator', () => {
    const files = images();
    expect(() => compareVisualFrame(`${files.baseline}-missing`, files.current, files.diff)).toThrow('Missing');
    writeFileSync(files.current, PNG.sync.write(new PNG({ width: 21, height: 20 })));
    expect(() => compareVisualFrame(files.baseline, files.current, files.diff)).toThrow('dimensions');
    expect(runAgentDevice).not.toHaveBeenCalled();
  });
  it('rejects a changed environment without accepting build identity as visual evidence', () => {
    const baseline = { fingerprint: 'api35-image', density: 420 };
    expect(() => assertVisualEnvironment(baseline, { ...baseline })).not.toThrow();
    expect(() => assertVisualEnvironment(baseline, { ...baseline, density: 440 })).toThrow('environment mismatch');
  });
  it('rejects missing approval and baseline files modified after approval', () => {
    const directory = temporaryDirectory('wz-visual-baseline-');
    const report = approvedFixture(directory);
    expect(loadApprovedVisualBaseline(directory).frames).toHaveLength(visualFrames.length);
    const truncated = report.frames.map((record, i) =>
      i === 0 ? { ...record, captures: record.captures.slice(0, 1) } : record
    );
    writeFileSync(path.join(directory, 'baseline.json'), JSON.stringify({ ...report, frames: truncated }));
    expect(() => loadApprovedVisualBaseline(directory)).toThrow(/three captures/);
    writeFileSync(
      path.join(directory, 'baseline.json'),
      JSON.stringify({ ...report, inputs: { ...report.inputs, build: { entry: 'dev/visual-gallery/index.ts' } } })
    );
    expect(() => loadApprovedVisualBaseline(directory)).toThrow(/approved visual baseline/);
    writeFileSync(path.join(directory, 'baseline.json'), JSON.stringify({ ...report, approvedAt: null }));
    expect(() => loadApprovedVisualBaseline(directory)).toThrow('approved');
    writeFileSync(path.join(directory, 'baseline.json'), JSON.stringify(report));
    writeFileSync(path.join(directory, visualFrames[0].name), 'changed');
    expect(() => loadApprovedVisualBaseline(directory)).toThrow('checksum changed');
  });

  it.each(['search.idle.recent', 'user.profile.long'])(
    'rejects identically rendered font sizes for %s even with different PNG encodings',
    (scene) => {
      const directory = temporaryDirectory('wz-visual-font-');
      const report = approvedFixture(directory);
      const regular = readFileSync(path.join(directory, `${scene}-light-1.png`));
      const encoded = PNG.sync.write(PNG.sync.read(regular), { deflateLevel: 0 });
      expect(encoded).not.toEqual(regular);
      const enlarged = report.frames.find((frame) => frame.name === `${scene}-light-1.4.png`)!;
      writeFileSync(path.join(directory, enlarged.name), encoded);
      enlarged.captures.fill(createHash('sha256').update(encoded).digest('hex'));
      writeFileSync(path.join(directory, 'baseline.json'), JSON.stringify(report));
      expect(() => loadApprovedVisualBaseline(directory)).toThrow(`Font sizes render identical pixels: ${scene}`);
    }
  );
});
