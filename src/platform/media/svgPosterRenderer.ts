import type { BoundedSvgDocumentResult, SvgPosterRenderResult } from './svgPosterRendererResult';

export async function fetchBoundedSvgDocument(
  _url: string,
  _headers: Record<string, string>,
  _timeoutMs: number,
  _signal: AbortSignal,
  _purpose?: 'avatar'
): Promise<BoundedSvgDocumentResult | null | undefined> {
  return undefined;
}

export async function renderSvgPoster(
  _svgBase64: string,
  _cacheKey: string | null,
  _timeoutMs: number,
  _signal: AbortSignal
): Promise<SvgPosterRenderResult> {
  throw new Error('SVG 海报渲染器不可用');
}

export type { SvgPosterRenderResult } from './svgPosterRendererResult';
