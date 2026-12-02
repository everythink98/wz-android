import { LRUCache } from 'lru-cache';

export type CachedImageDimensions = { height: number; width: number };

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
