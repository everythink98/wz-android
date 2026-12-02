// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { runAgentDevice } from '../../scripts/agent-device-runtime.mjs';
import {
  assertVisualEnvironment,
  compareVisualFrame,
  loadApprovedVisualBaseline,
  visualFrames
} from '../../scripts/run-visual-device.mjs';

vi.mock('../../scripts/agent-device-runtime.mjs', () => ({
  runAgentDevice: vi.fn(),
  assertAgentDeviceVersion: vi.fn()
}));
const { PNG } = createRequire(import.meta.url)('pngjs');
const directories: string[] = [];
afterEach(() => {
  vi.resetAllMocks();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});
function images() {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'wz-visual-compare-'));
  directories.push(directory);
  const baseline = path.join(directory, 'baseline.png');
  const current = path.join(directory, 'current.png');
  const png = new PNG({ width: 20, height: 20 });
  png.data.fill(255);
  writeFileSync(baseline, PNG.sync.write(png));
  writeFileSync(current, readFileSync(baseline));
  return { baseline, current, diff: path.join(directory, 'diff.png') };
}
function approvedFixture(directory: string) {
  const image = new PNG({ width: 20, height: 20 });
  image.data.fill(255);
  const regular = PNG.sync.write(image);
  image.data.fill(0, 0, 3);
  const enlarged = PNG.sync.write(image);
  const frames = visualFrames.map((frame) => {
    const bytes = frame.font === 1 ? regular : enlarged;
    writeFileSync(path.join(directory, frame.name), bytes);
    const hash = createHash('sha256').update(bytes).digest('hex');
    return { name: frame.name, captures: [hash, hash, hash] };
  });
  const report = { stable: true, approvedAt: '2026-09-17', restoration: { phase: 'restored' }, frames };
  writeFileSync(path.join(directory, 'baseline.json'), JSON.stringify(report));
  return report;
}
describe('device visual result contract', () => {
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
  it.each([{ differentPixels: 0, totalPixels: 399 }, { match: true }])(
    'rejects incomplete pixel evidence: %j',
    (data) => {
      const files = images();
      vi.mocked(runAgentDevice).mockReturnValue(JSON.stringify({ success: true, data }));
      expect(() => compareVisualFrame(files.baseline, files.current, files.diff)).toThrow('Screenshot differs');
    }
  );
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
    const files = images();
    const directory = path.dirname(files.baseline);
    const report = approvedFixture(directory);
    expect(loadApprovedVisualBaseline(directory).frames).toHaveLength(14);
    const truncated = report.frames.map((record, i) =>
      i === 0 ? { ...record, captures: record.captures.slice(0, 1) } : record
    );
    writeFileSync(path.join(directory, 'baseline.json'), JSON.stringify({ ...report, frames: truncated }));
    expect(() => loadApprovedVisualBaseline(directory)).toThrow(/three captures/);
    writeFileSync(
      path.join(directory, 'baseline.json'),
      JSON.stringify({ ...report, restoration: { phase: 'failed' } })
    );
    expect(() => loadApprovedVisualBaseline(directory)).toThrow(/approved visual baseline/);
    writeFileSync(path.join(directory, 'baseline.json'), JSON.stringify(report));
    writeFileSync(path.join(directory, visualFrames[0].name), 'changed');
    expect(() => loadApprovedVisualBaseline(directory)).toThrow('checksum changed');
    writeFileSync(path.join(directory, 'baseline.json'), JSON.stringify({ ...report, approvedAt: null }));
    expect(() => loadApprovedVisualBaseline(directory)).toThrow('approved');
  });

  it.each(['search.idle.recent', 'user.profile.long'])(
    'rejects identically rendered font sizes for %s even with different PNG encodings',
    (scene) => {
      const directory = path.dirname(images().baseline);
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
