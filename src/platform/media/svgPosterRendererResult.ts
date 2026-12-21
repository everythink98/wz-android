import { fromByteArray } from 'base64-js';
import type { Fetcher } from '@/platform/network/request';
import { decodeLooseBase64, decodeStandardBase64 } from '@/platform/network/responseBytes';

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

export type BoundedSvgDocumentResult = Readonly<{
  base64: string;
  noStore?: boolean;
}>;

// Null means a retryable read failure. A recognized bitmap is a successful avatar probe.
export type SvgDocument =
  { bytes: Uint8Array; base64?: string; noStore?: boolean } | { bitmap: true; noStore: boolean };
export type FetchSvgDocument = (
  url: string,
  headers: Record<string, string>,
  timeoutMs: number,
  signal: AbortSignal,
  purpose: 'image' | 'avatar',
  fetcher?: Fetcher
) => Promise<SvgDocument | null>;

export function decodeSvgDocument({ base64, noStore }: BoundedSvgDocumentResult) {
  const standard = decodeStandardBase64(base64);
  const bytes = standard ?? decodeLooseBase64(base64);
  // Loose input and non-zero trailing padding bits require canonical re-encoding.
  const tail = bytes.length % 3;
  const canonical = standard && (!tail || base64.endsWith(fromByteArray(bytes.subarray(-tail))));
  return { bytes, base64: canonical ? base64 : undefined, noStore };
}

export function assertSvgPosterRenderResult(result: SvgPosterRenderResult): SvgPosterRenderResult {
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
