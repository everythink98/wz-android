import { readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { HTMLHandler } from '@mathjax/src/js/handlers/html/HTMLHandler.js';
import { describe, expect, it, vi } from 'vitest';

import { renderMathJaxSvg } from './mathJaxSvg';
import { mathJaxSvgRanges } from './mathJaxNewcmSvgRanges';

describe('MathJax SVG rendering', () => {
  it('sizes a numbered formula from its intrinsic bounds in a narrow article', async () => {
    const plain = await renderMathJaxSvg('x=1', true);
    const numbered = await renderMathJaxSvg('x=1\\tag{1}', true);
    const box = numbered.viewBox.split(' ').map(Number);
    expect(numbered.widthEx).toBeCloseTo((numbered.heightEx * box[2]!) / box[3]!, 1);
    expect(numbered.widthEx).toBeGreaterThan(plain.widthEx);
  });
  it('renders the live formulas and common TeX ranges through one offline renderer', async () => {
    const formulas = [
      '(3362 - 2) \\times 24 = 80{,}640',
      '(3362 - 2) \\times 24 + (8 \\times 24) = 80{,}832',
      '\\frac{\\mathbb{R} + \\mathcal{L}}{\\alpha} \\longrightarrow \\begin{bmatrix}1&2\\\\3&4\\end{bmatrix}',
      '\\mathsf{ABC}',
      '\\mathtt{ABC}',
      '\\mathfrak{g}+\\text{⠿БאअᎠ}',
      'x=1\\tag{1}'
    ];

    const results = await Promise.all(formulas.map((formula) => renderMathJaxSvg(formula, true)));

    for (const result of results) {
      expect(result.xml).toMatch(/^<svg\b/);
      expect(result.xml).toContain('<path');
      expect(result.xml).not.toContain('<text');
      expect(result.viewBox).toMatch(/^[-\d.]+ [-\d.]+ [\d.]+ [\d.]+$/);
      expect(result.widthEx).toBeGreaterThan(0);
      expect(result.heightEx).toBeGreaterThan(0);
    }
    expect(new Set(results.map((result) => result.xml)).size).toBe(formulas.length);
  });

  it('keeps inline baseline metrics and rejects malformed TeX', async () => {
    const inline = await renderMathJaxSvg('x^2 + y^2', false);

    expect(inline.verticalAlignEx).toBeLessThanOrEqual(0);
    await expect(renderMathJaxSvg('\\frac{', true)).rejects.toThrow();
  });

  it('keeps macro definitions local to each formula, including a formula that fails', async () => {
    const before = await renderMathJaxSvg('\\readerterm', false);
    const [defined, following] = await Promise.all([
      renderMathJaxSvg('\\newcommand{\\readerterm}{x}\\readerterm', false),
      renderMathJaxSvg('\\readerterm', false)
    ]);
    expect(defined.viewBox).toBe((await renderMathJaxSvg('x', false)).viewBox);
    expect(defined.viewBox).not.toBe(before.viewBox);
    expect(following.xml).toBe(before.xml);

    await expect(renderMathJaxSvg('\\def\\readerterm{y}\\frac{', false)).rejects.toThrow();
    expect((await renderMathJaxSvg('\\readerterm', false)).xml).toBe(before.xml);
  });

  it('retries a failed initialization on the next conversion', async () => {
    vi.resetModules();
    const { renderMathJaxSvg: render } = await import('./mathJaxSvg');
    const create = vi.spyOn(HTMLHandler.prototype, 'create').mockImplementationOnce(() => {
      throw new Error('Initialization failed');
    });
    try {
      await expect(render('x', false)).rejects.toThrow('Initialization failed');
      expect((await render('x', false)).xml).toContain('<path');
    } finally {
      create.mockRestore();
    }
  });

  it('maps every installed NewCM dynamic SVG range to its own offline module', () => {
    const load = createRequire(import.meta.url);
    const base = dirname(load.resolve('@mathjax/mathjax-newcm-font/package.json'));
    const directory = join(base, 'mjs', 'svg', 'dynamic');
    const files = readdirSync(directory).filter((file) => file.endsWith('.js'));
    expect([...mathJaxSvgRanges.keys()].sort()).toEqual(files.sort());
    for (const [file, loadRange] of mathJaxSvgRanges) {
      expect(loadRange(), file).toBe(load(join(directory, file)));
    }
  });
});
