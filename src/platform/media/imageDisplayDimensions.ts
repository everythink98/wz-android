import { LRUCache } from 'lru-cache';

export type CachedImageDimensions = { height: number; width: number };

export function forumImagePixels(value = '') {
  if (!/^\d+(?:\.\d+)?(?:px)?$/i.test(value.trim())) return 0;
  const number = Number.parseFloat(value);
  return Number.isFinite(number) && number > 0 ? number : 0;
}

// A small authored image can be an icon. A thumbnail with a different aspect ratio
// is only a placeholder and must not constrain the decoded picture.
export function forumBlockImageDisplaySize(
  attributes: Record<string, string | undefined>,
  natural: CachedImageDimensions,
  contentWidth: number,
  maxHeight = Infinity
): CachedImageDimensions {
  const width = forumImagePixels(attributes.width);
  const height = forumImagePixels(attributes.height);
  const valid =
    Number.isFinite(natural.width) && natural.width > 0 && Number.isFinite(natural.height) && natural.height > 0;
  const source = valid ? natural : { width: width || height || contentWidth, height: height || width || contentWidth };
  const aspect = source.height / source.width;
  // Either authored axis may have been rounded to the nearest CSS pixel.
  const cropped = width && height && Math.abs(width * aspect - height) > (1 + aspect) / 2;
  const thumbnail = Math.max(width, height) > 256 || cropped;
  const preferred = thumbnail ? source.width : width || (height ? height / aspect : source.width);
  const fitted = Math.min(contentWidth, preferred, maxHeight / aspect);
  return { width: fitted, height: Math.min(maxHeight, fitted * aspect) };
}

const IMAGE_DIMENSIONS_CACHE_LIMIT = 2_048;
const imageDimensionsByIdentity = new LRUCache<string, CachedImageDimensions>({ max: IMAGE_DIMENSIONS_CACHE_LIMIT });

export function cachedImageDisplayDimensions(cacheKey: string) {
  return imageDimensionsByIdentity.peek(cacheKey);
}

export function rememberImageDisplayDimensions(cacheKey: string, dimensions: CachedImageDimensions) {
  imageDimensionsByIdentity.set(cacheKey, dimensions);
}

export function safeImageScale(scale: number) {
  return Number.isFinite(scale) && scale > 0 ? scale : 1;
}
