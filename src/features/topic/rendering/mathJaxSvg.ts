import { MathJaxNewcmFont } from '@mathjax/mathjax-newcm-font/mjs/svg.js';
import { mathJaxSvgRanges } from './mathJaxNewcmSvgRanges';
import { liteAdaptor } from '@mathjax/src/mjs/adaptors/liteAdaptor.js';
import { HTMLHandler } from '@mathjax/src/mjs/handlers/html/HTMLHandler.js';
import { TeX } from '@mathjax/src/mjs/input/tex.js';
import '@mathjax/src/mjs/input/tex/ams/AmsConfiguration.js';
import '@mathjax/src/mjs/input/tex/base/BaseConfiguration.js';
import { BegingroupStack } from '@mathjax/src/mjs/input/tex/begingroup/BegingroupStack.js';
import '@mathjax/src/mjs/input/tex/newcommand/NewcommandConfiguration.js';
import '@mathjax/src/mjs/input/tex/noundefined/NoUndefinedConfiguration.js';
import { mathjax } from '@mathjax/src/mjs/mathjax.js';
import { SVG } from '@mathjax/src/mjs/output/svg.js';

const EM = 16;
const EX = 8;
const CONTAINER_WIDTH = EM * 80;

// MathJax applies each range synchronously, immediately after this callback returns.
mathjax.asyncLoad = (file) => mathJaxSvgRanges.get(file.slice(file.lastIndexOf('/') + 1))?.();
mathjax.asyncIsSynchronous = true;

function createRenderer() {
  const adaptor = liteAdaptor({ fontSize: EM });
  const input = new TeX({
    packages: ['base', 'ams', 'newcommand', 'noundefined'],
    formatError(_jax: unknown, error: unknown) {
      throw error instanceof Error ? error : new Error(String(error));
    }
  });
  // Each standalone formula gets its own command, delimiter and environment definitions.
  const definitions = new BegingroupStack(input.parseOptions);
  input.preFilters.add(() => definitions.sandbox());
  const output = new SVG({ exFactor: EX / EM, fontCache: 'none', fontData: MathJaxNewcmFont });
  return { adaptor, document: new HTMLHandler(adaptor).create('', { InputJax: input, OutputJax: output }) };
}

let rendererPromise: Promise<ReturnType<typeof createRenderer>> | undefined;

function getRenderer() {
  rendererPromise ||= Promise.resolve()
    .then(createRenderer)
    .catch((error: unknown) => {
      rendererPromise = undefined;
      throw error;
    });
  return rendererPromise;
}

export type MathJaxSvgResult = {
  heightEx: number;
  verticalAlignEx: number;
  viewBox: string;
  widthEx: number;
  xml: string;
};

function exValue(value: unknown, label: string) {
  const match = String(value || '')
    .trim()
    .match(/^(-?(?:\d+(?:\.\d+)?|\.\d+))ex$/);
  const number = match ? Number(match[1]) : Number.NaN;
  if (!Number.isFinite(number)) throw new Error(`MathJax SVG ${label} 不正确`);
  return number;
}

function widthExValue(value: unknown, minWidth: string) {
  const width = String(value || '').trim();
  const percentage = width.match(/^(\d+(?:\.\d+)?|\.\d+)%$/);
  if (!percentage) return exValue(width, '宽度');
  return minWidth ? exValue(minWidth, '宽度') : (CONTAINER_WIDTH / EX) * (Number(percentage[1]) / 100);
}

export async function renderMathJaxSvg(source: string, display: boolean): Promise<MathJaxSvgResult> {
  const formula = source.trim();
  if (!formula) throw new Error('公式内容为空');
  const { adaptor, document } = await getRenderer();
  const container = await document.convertPromise(formula, {
    containerWidth: CONTAINER_WIDTH,
    display,
    em: EM,
    ex: EX
  });
  const svg = adaptor.firstChild(container) as Parameters<typeof adaptor.getAttribute>[0];
  if (!svg || adaptor.kind(svg) !== 'svg') throw new Error('MathJax 未生成 SVG');
  const viewBox = String(
    adaptor.getAttribute(svg, 'viewBox') || adaptor.getAttribute(svg, 'data-mjx-viewBox') || ''
  ).trim();
  if (!/^-?(?:\d+(?:\.\d+)?|\.\d+)(?: -?(?:\d+(?:\.\d+)?|\.\d+)){3}$/.test(viewBox)) {
    throw new Error('MathJax SVG viewBox 不正确');
  }
  return {
    heightEx: exValue(adaptor.getAttribute(svg, 'height'), '高度'),
    verticalAlignEx: exValue(adaptor.getStyle(svg, 'vertical-align') || '0ex', '基线'),
    viewBox,
    widthEx: widthExValue(adaptor.getAttribute(svg, 'width'), adaptor.getStyle(svg, 'min-width') || ''),
    xml: adaptor.serializeXML(svg)
  };
}
