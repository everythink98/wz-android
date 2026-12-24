import { NativeModules } from 'react-native';
import { RequestCanceledError, RequestTimeoutError } from '@/platform/network/request';
import {
  assertSvgPosterRenderResult,
  decodeSvgDocument,
  type FetchSvgDocument,
  MAX_AVATAR_SVG_BYTES,
  MAX_SVG_DOCUMENT_BYTES,
  type BoundedSvgDocumentResult,
  type SvgPosterRenderResult
} from './svgPosterRendererResult';

type SvgRendererNativeModule = {
  waitForAnimationFrame: (target: number) => Promise<boolean>;
  cancelSvgRequest: (requestId: string) => void;
  fetchSvgDocument: (
    url: string,
    headers: Record<string, string>,
    timeoutMs: number,
    requestId: string
  ) => Promise<BoundedSvgDocumentResult | null>;
  fetchAvatarSvgDocument: SvgRendererNativeModule['fetchSvgDocument'];
  renderPoster: (
    svgBase64: string,
    cacheKey: string | null,
    timeoutMs: number,
    requestId: string
  ) => Promise<SvgPosterRenderResult>;
};

let nextRequestId = 0;

export function waitForSvgAnimationFrame(target: unknown) {
  const renderer = NativeModules.SvgRendererModule as SvgRendererNativeModule | undefined;
  if (typeof target !== 'number' || !renderer?.waitForAnimationFrame) return Promise.resolve(true);
  return renderer.waitForAnimationFrame(target);
}

async function runSvgRequest<T>(
  signal: AbortSignal,
  run: (module: SvgRendererNativeModule, requestId: string) => Promise<T>
): Promise<T> {
  if (signal.aborted) throw new RequestCanceledError();
  const module = NativeModules.SvgRendererModule as SvgRendererNativeModule | undefined;
  if (typeof module?.cancelSvgRequest !== 'function') throw new Error('SVG 渲染器不可用');
  const id = String(++nextRequestId);
  const cancel = () => module.cancelSvgRequest(id);
  signal.addEventListener('abort', cancel);
  try {
    return await run(module, id);
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error) {
      if (error.code === 'svg_cancelled') throw new RequestCanceledError();
      if (
        error.code === 'svg_fetch_timeout' ||
        error.code === 'svg_render_timeout' ||
        error.code === 'svg_visual_timeout'
      )
        throw new RequestTimeoutError();
    }
    throw error;
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

export const fetchBoundedSvgDocument: FetchSvgDocument = async (url, headers, timeoutMs, signal, purpose) => {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error('SVG 读取时限无效');
  }
  const result = await runSvgRequest(signal, (module, id) =>
    purpose === 'avatar'
      ? module.fetchAvatarSvgDocument(url, headers, timeoutMs, id)
      : module.fetchSvgDocument(url, headers, timeoutMs, id)
  );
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
  return signal.aborted ? null : decodeSvgDocument(result);
};

export async function renderSvgPoster(
  svgBase64: string,
  cacheKey: string | null,
  timeoutMs: number,
  signal: AbortSignal
): Promise<SvgPosterRenderResult> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error('SVG 海报渲染时限无效');
  }
  return assertSvgPosterRenderResult(
    await runSvgRequest(signal, (module, id) => module.renderPoster(svgBase64, cacheKey, timeoutMs, id))
  );
}

export type { SvgPosterRenderResult } from './svgPosterRendererResult';
