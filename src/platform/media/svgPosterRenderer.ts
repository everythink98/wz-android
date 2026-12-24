import { fetchWithTimeout } from '@/platform/network/request';
import { isImageDiagnosticHeader } from './imageLoadDiagnostics';
import { avatarImageType, hasNoStoreDirective, isSvgContentType, positiveHeaderNumber } from './imageResponseHeaders';
import {
  MAX_AVATAR_SVG_BYTES,
  MAX_SVG_DOCUMENT_BYTES,
  type FetchSvgDocument,
  type SvgDocument,
  type SvgPosterRenderResult
} from './svgPosterRendererResult';

export function waitForSvgAnimationFrame(_target: unknown) {
  return Promise.resolve(true);
}

// This transport is selected only on platforms without the Android native renderer.
export const fetchBoundedSvgDocument: FetchSvgDocument = async (url, headers, timeoutMs, signal, purpose, fetcher) => {
  const limit = purpose === 'avatar' ? MAX_AVATAR_SVG_BYTES : MAX_SVG_DOCUMENT_BYTES;
  return fetchWithTimeout(
    url,
    { headers: Object.fromEntries(Object.entries(headers).filter(([name]) => !isImageDiagnosticHeader(name))) },
    { fetcher, signal, timeoutMs },
    async (response, readSignal): Promise<SvgDocument | null> => {
      const mime = response.headers.get('content-type');
      const type = purpose === 'avatar' ? avatarImageType(mime) : isSvgContentType(mime) ? 'probe' : 'unsupported';
      const noStore = hasNoStoreDirective(response.headers);
      const valid = response.ok && positiveHeaderNumber(response.headers.get('content-length')) <= limit;
      if (!valid || type !== 'probe') {
        void response.body?.cancel().catch(() => undefined);
        return valid && type === 'bitmap' ? { bitmap: true, noStore } : null;
      }
      const bytes = await boundedBytes(response, limit, readSignal);
      return bytes && !readSignal.aborted ? { bytes, noStore } : null;
    }
  );
};

async function boundedBytes(response: Response, limit: number, signal: AbortSignal) {
  const reader = response.body?.getReader?.();
  if (!reader) {
    if (typeof response.blob !== 'function') return null;
    const blob = await response.blob();
    try {
      if (signal.aborted || blob.size > limit) return null;
      return new Uint8Array(await blob.arrayBuffer());
    } finally {
      (blob as Blob & { close?: () => void }).close?.();
    }
  }
  const cancel = () => {
    void reader.cancel().catch(() => undefined);
  };
  let complete = false;
  let length = 0;
  let bytes = new Uint8Array(0);
  signal.addEventListener('abort', cancel, { once: true });
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (done) {
        complete = true;
        return signal.aborted ? null : bytes.subarray(0, length);
      }
      const end = length + value.byteLength;
      if (end > limit) return null;
      if (end > bytes.length) {
        const next = new Uint8Array(Math.min(limit, Math.max(end, 4096, bytes.length * 2)));
        next.set(bytes);
        bytes = next;
      }
      bytes.set(value, length);
      length = end;
    }
    return null;
  } finally {
    signal.removeEventListener('abort', cancel);
    if (!complete) cancel();
    reader.releaseLock();
  }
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
