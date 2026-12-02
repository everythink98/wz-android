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
