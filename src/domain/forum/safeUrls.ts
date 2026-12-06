import { isAllowedDataImageUrl } from './html';

export function parseUrl(value: unknown, baseUrl?: string): URL | null {
  const text = String(value || '').trim();
  if (!text) return null;
  try {
    return new URL(text, baseUrl);
  } catch {
    return null;
  }
}

/**
 * Resolves a URL (optionally against `baseUrl`) and accepts only `http:` and `https:` schemes.
 */
export function resolveSafeHttpUrl(value: unknown, baseUrl?: string): string | undefined {
  const url = parseUrl(value, baseUrl);
  if (!url) return undefined;
  const protocol = url.protocol.toLowerCase();
  return protocol === 'http:' || protocol === 'https:' ? url.toString() : undefined;
}

/**
 * Resolves a link URL (optionally against `baseUrl`) and accepts only `http:`, `https:`, and `mailto:`.
 */
export function resolveSafeLinkUrl(value: unknown, baseUrl?: string): string | undefined {
  const url = parseUrl(value, baseUrl);
  if (!url) return undefined;
  const protocol = url.protocol.toLowerCase();
  return protocol === 'http:' || protocol === 'https:' || protocol === 'mailto:' ? url.toString() : undefined;
}

/**
 * Resolves an image source URL (optionally against `baseUrl`) and accepts `http:`, `https:`,
 * or validated raster `data:image/*` URLs.
 */
export function resolveSafeImageUrl(value: unknown, baseUrl?: string): string | undefined {
  const url = parseUrl(value, baseUrl);
  if (!url) return undefined;
  const next = url.toString();
  const protocol = url.protocol.toLowerCase();
  if (protocol === 'http:' || protocol === 'https:' || isAllowedDataImageUrl(next)) return next;
  return undefined;
}
