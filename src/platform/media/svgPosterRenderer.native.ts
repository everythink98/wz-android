import { NativeModules } from 'react-native';
import {
  assertSvgPosterRenderResult,
  MAX_AVATAR_SVG_BYTES,
  MAX_SVG_DOCUMENT_BYTES,
  type BoundedSvgDocumentResult,
  type SvgPosterRenderResult
} from './svgPosterRendererResult';

type SvgRendererNativeModule = {
  fetchSvgDocument?: (
    url: string,
    headers: Record<string, string>,
    timeoutMs: number
  ) => Promise<BoundedSvgDocumentResult | null>;
  fetchAvatarSvgDocument?: SvgRendererNativeModule['fetchSvgDocument'];
  renderPoster?: (svgBase64: string, cacheKey: string | null, timeoutMs: number) => Promise<SvgPosterRenderResult>;
};

export async function fetchBoundedSvgDocument(
  url: string,
  headers: Record<string, string>,
  timeoutMs: number,
  purpose?: 'avatar'
): Promise<BoundedSvgDocumentResult | null> {
  const module = NativeModules.SvgRendererModule as SvgRendererNativeModule | undefined;
  const readDocument = purpose === 'avatar' ? module?.fetchAvatarSvgDocument : module?.fetchSvgDocument;
  if (typeof readDocument !== 'function') {
    throw new Error('SVG 有界读取器不可用');
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error('SVG 读取时限无效');
  }
  const result = await readDocument(url, headers, timeoutMs);
  if (!result) {
    return null;
  }
  if (
    typeof result.base64 !== 'string' ||
    result.base64.length > Math.ceil((purpose === 'avatar' ? MAX_AVATAR_SVG_BYTES : MAX_SVG_DOCUMENT_BYTES) / 3) * 4 ||
    !/^[a-z0-9+/]+={0,2}$/i.test(result.base64)
  ) {
    throw new Error('SVG 有界读取结果无效');
  }
  return result;
}

export async function renderSvgPoster(
  svgBase64: string,
  cacheKey: string | null,
  timeoutMs: number
): Promise<SvgPosterRenderResult> {
  const module = NativeModules.SvgRendererModule as SvgRendererNativeModule | undefined;
  if (typeof module?.renderPoster !== 'function') {
    throw new Error('SVG 海报渲染器不可用');
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error('SVG 海报渲染时限无效');
  }
  return assertSvgPosterRenderResult(await module.renderPoster(svgBase64, cacheKey, timeoutMs));
}

export type { SvgPosterRenderResult } from './svgPosterRendererResult';
