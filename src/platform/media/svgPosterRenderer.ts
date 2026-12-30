import { fromByteArray } from 'base64-js';
import { NativeModules } from 'react-native';
import { RequestCanceledError, RequestTimeoutError } from '@/platform/network/request';
import { decodeLooseBase64, decodeStandardBase64 } from '@/platform/network/responseBytes';
import { avatarImageType } from './imageResponseHeaders';

export const MAX_SVG_DOCUMENT_BYTES = 1024 * 1024;
export const MAX_AVATAR_SVG_BYTES = 64 * 1024;
export const SVG_POSTER_TIMEOUT_MS = 30_000;

export type SvgPosterRenderResult = Readonly<{
  documentHeight: number;
  documentWidth: number;
  height: number;
  uri: string;
  width: number;
}>;

type BoundedSvgDocumentResult = Readonly<{
  base64: string;
  noStore?: boolean;
}>;

// Null means a retryable read failure. A recognized bitmap is a successful avatar probe.
type SvgDocument = { bytes: Uint8Array; base64?: string; noStore?: boolean } | { bitmap: true; noStore: boolean };

export type SvgRendererNativeModule = {
  waitForAnimationFrame: (target: number) => Promise<boolean>;
  cancelSvgRequest: (requestId: string) => void;
  fetchSvgDocument: (
    url: string,
    headers: Record<string, string>,
    timeoutMs: number,
    requestId: string
  ) => Promise<BoundedSvgDocumentResult | null>;
  fetchAvatarSvgDocument: (
    ...args: Parameters<SvgRendererNativeModule['fetchSvgDocument']>
  ) => Promise<BoundedSvgDocumentResult | { contentType: string; noStore: boolean } | null>;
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

export async function fetchBoundedSvgDocument(
  url: string,
  headers: Record<string, string>,
  timeoutMs: number,
  signal: AbortSignal,
  purpose: 'image' | 'avatar'
): Promise<SvgDocument | null> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error('SVG 读取时限无效');
  }
  const result = await runSvgRequest(signal, (module, id) =>
    purpose === 'avatar'
      ? module.fetchAvatarSvgDocument(url, headers, timeoutMs, id)
      : module.fetchSvgDocument(url, headers, timeoutMs, id)
  );
  if (!result || signal.aborted) return null;
  if ('contentType' in result) {
    return purpose === 'avatar' && avatarImageType(result.contentType) === 'bitmap'
      ? { bitmap: true, noStore: result.noStore !== false }
      : null;
  }
  return decodeSvgDocument(result, purpose === 'avatar' ? MAX_AVATAR_SVG_BYTES : MAX_SVG_DOCUMENT_BYTES);
}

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

function decodeSvgDocument({ base64, noStore }: BoundedSvgDocumentResult, limit: number) {
  if (typeof base64 !== 'string' || base64.length > Math.ceil(limit / 3) * 4 || !/^[a-z0-9+/]+={0,2}$/i.test(base64)) {
    throw new Error('SVG 有界读取结果无效');
  }
  const standard = decodeStandardBase64(base64);
  const bytes = standard ?? decodeLooseBase64(base64);
  if (bytes.length > limit) return null;
  // Loose input and non-zero trailing padding bits require canonical re-encoding.
  const tail = bytes.length % 3;
  const canonical = standard && (!tail || base64.endsWith(fromByteArray(bytes.subarray(-tail))));
  return { bytes, base64: canonical ? base64 : undefined, noStore };
}

function assertSvgPosterRenderResult(result: SvgPosterRenderResult): SvgPosterRenderResult {
  if (
    !result ||
    typeof result.uri !== 'string' ||
    !(result.uri.startsWith('file://') || /^data:image\/png;base64,[A-Za-z0-9+/]+=*$/u.test(result.uri)) ||
    !Number.isFinite(result.documentWidth) ||
    result.documentWidth <= 0 ||
    !Number.isFinite(result.documentHeight) ||
    result.documentHeight <= 0 ||
    !Number.isFinite(result.width) ||
    result.width <= 0 ||
    !Number.isFinite(result.height) ||
    result.height <= 0
  ) {
    throw new Error('SVG 海报渲染结果无效');
  }
  return result;
}
