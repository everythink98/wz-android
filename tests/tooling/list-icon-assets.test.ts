import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const rootDir = path.resolve(__dirname, '../..');
const assetsDir = path.join(rootDir, 'modules', 'forum-platform', 'assets');
const drawableDir = path.join(
  rootDir,
  'modules',
  'forum-platform',
  'android',
  'src',
  'main',
  'res',
  'drawable-xxxhdpi'
);

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function parseSvgDimensions(svgText: string): { width: number; height: number } {
  const rootTag = /<svg\b[^>]*>/iu.exec(svgText)?.[0] ?? '';
  const widthMatch = /\bwidth="(\d+)"/iu.exec(rootTag);
  const heightMatch = /\bheight="(\d+)"/iu.exec(rootTag);
  if (!widthMatch || !heightMatch) {
    throw new Error('SVG root element is missing integer width/height attributes');
  }
  return { width: Number(widthMatch[1]), height: Number(heightMatch[1]) };
}

function parsePngHeader(pngBytes: Buffer): { width: number; height: number; colorType: number } {
  if (
    pngBytes.length < 26 ||
    !pngBytes.subarray(0, 8).equals(PNG_SIGNATURE) ||
    pngBytes.toString('ascii', 12, 16) !== 'IHDR'
  ) {
    throw new Error('Invalid PNG header');
  }
  return {
    width: pngBytes.readUInt32BE(16),
    height: pngBytes.readUInt32BE(20),
    colorType: pngBytes[25]
  };
}

describe('forum-platform list icon SVG and PNG asset parity', () => {
  it('maintains 1:1 SVG-to-drawable-xxxhdpi PNG parity with matching RGBA pixel dimensions', () => {
    const svgNames = readdirSync(assetsDir)
      .filter((name) => name.endsWith('.svg'))
      .sort();
    const pngNames = readdirSync(drawableDir)
      .filter((name) => name.startsWith('wz_') && name.endsWith('.png'))
      .sort();

    expect(svgNames).toEqual([
      'wz_history_delete.svg',
      'wz_history_reply.svg',
      'wz_history_view.svg',
      'wz_search_close.svg',
      'wz_search_history.svg'
    ]);
    expect(pngNames).toEqual(svgNames.map((name) => name.replace(/\.svg$/u, '.png')));

    for (const svgName of svgNames) {
      const pngName = svgName.replace(/\.svg$/u, '.png');
      const svgSize = parseSvgDimensions(readFileSync(path.join(assetsDir, svgName), 'utf8'));
      const pngHeader = parsePngHeader(readFileSync(path.join(drawableDir, pngName)));

      expect(pngHeader.width, `${pngName} width`).toBe(svgSize.width);
      expect(pngHeader.height, `${pngName} height`).toBe(svgSize.height);
      expect(pngHeader.colorType, `${pngName} must be RGBA (colorType 6)`).toBe(6);
    }
  });

  it('detects missing SVG dimensions or corrupted PNG headers', () => {
    expect(() => parseSvgDimensions('<svg viewBox="0 0 24 24"></svg>')).toThrow(/width\/height/u);
    expect(() => parsePngHeader(Buffer.from('not a png'))).toThrow(/Invalid PNG header/u);
  });
});
