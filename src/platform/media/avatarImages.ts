import { LRUCache } from 'lru-cache';
import { isSvgContentType, positiveHeaderNumber } from './imageResponseHeaders';
import { imageRequestHeadersForUrl, normalizeImagePreviewUrl } from './imageRequestSource';
import type { ForumMediaRequestContext } from './mediaRequestContext';
import { fetchWithTimeout, withAbortableTimeout } from '@/platform/network/request';
import { decodeLooseBase64, decodeResponseUtf8 } from '@/platform/network/responseBytes';
import { isNodeSeekHost } from '@/domain/forum/sourceCatalog';
import { fetchBoundedSvgDocument } from './svgPosterRenderer';
import { MAX_AVATAR_SVG_BYTES } from './svgPosterRendererResult';

type AvatarFetcher = (input: string, init?: RequestInit) => Promise<Response>;
type AvatarLoadOptions = {
  mediaContext: ForumMediaRequestContext;
  signal?: AbortSignal;
};
const RETRY_LATER_AVATAR_RESULT = Symbol('retry-later-avatar-result');
const AVATAR_SVG_TEXT_CACHE_LIMIT = 200;
const AVATAR_SVG_TIMEOUT_MS = 4000;
const avatarSvgTextCache = new LRUCache<string, Promise<string | null>>({ max: AVATAR_SVG_TEXT_CACHE_LIMIT });
let defaultAvatarFetcher: AvatarFetcher = fetch;

export function setDefaultAvatarFetcher(fetcher: AvatarFetcher) {
  defaultAvatarFetcher = fetcher;
  return () => {
    if (defaultAvatarFetcher === fetcher) {
      defaultAvatarFetcher = fetch;
    }
  };
}

export async function loadRemoteAvatarSvgText(
  uri: string,
  fetcher: AvatarFetcher = defaultAvatarFetcher,
  options: AvatarLoadOptions
): Promise<string | null> {
  const clean = normalizeImagePreviewUrl(uri);
  if (!isNodeSeekAvatarUrl(clean)) {
    return null;
  }
  const read = () => cachedAvatarSvg(clean, fetcher, options.mediaContext, fetcher === defaultAvatarFetcher);
  return options.signal ? withAbortableTimeout(read, { signal: options.signal }).catch(() => null) : read();
}

function cachedAvatarSvg(uri: string, fetcher: AvatarFetcher, mediaContext: ForumMediaRequestContext, native: boolean) {
  const cacheKey = `${mediaContext.sessionIdentity}:${uri}`;
  const cached = avatarSvgTextCache.peek(cacheKey);
  if (cached) {
    return cached;
  }
  const request = Promise.resolve()
    .then(() => {
      const deadline = performance.now() + AVATAR_SVG_TIMEOUT_MS;
      return withAbortableTimeout(
        (signal) => loadRemoteAvatarSvgTextUncached(uri, fetcher, mediaContext, signal, deadline, native),
        { timeoutMs: AVATAR_SVG_TIMEOUT_MS }
      );
    })
    .then((result) => {
      if (result === RETRY_LATER_AVATAR_RESULT) {
        if (avatarSvgTextCache.peek(cacheKey) === request) avatarSvgTextCache.delete(cacheKey);
        return null;
      }
      return result;
    })
    .catch(() => {
      if (avatarSvgTextCache.peek(cacheKey) === request) avatarSvgTextCache.delete(cacheKey);
      return null;
    });
  avatarSvgTextCache.set(cacheKey, request);
  return request;
}

async function loadRemoteAvatarSvgTextUncached(
  uri: string,
  fetcher: AvatarFetcher,
  mediaContext: ForumMediaRequestContext,
  signal: AbortSignal,
  deadline: number,
  native: boolean
) {
  const headers = imageRequestHeadersForUrl(uri, { mediaContext });
  const head = await fetchWithTimeout(
    uri,
    {
      method: 'HEAD',
      headers
    },
    {
      fetcher,
      signal,
      timeoutMs: 0
    }
  );
  if (!head.ok) {
    return RETRY_LATER_AVATAR_RESULT;
  }
  const headType = head.headers.get('content-type');
  if (isBitmapContentType(headType)) {
    return null;
  }
  if (headType && !isSvgContentType(headType)) {
    return RETRY_LATER_AVATAR_RESULT;
  }
  const contentLength = positiveHeaderNumber(head.headers.get('content-length'));
  if (contentLength > MAX_AVATAR_SVG_BYTES) {
    return RETRY_LATER_AVATAR_RESULT;
  }
  const requestHeaders = { ...headers, Accept: 'image/svg+xml,image/*,*/*;q=0.8' };
  if (native) {
    const remaining = deadline - performance.now();
    if (remaining <= 0 || signal.aborted) return RETRY_LATER_AVATAR_RESULT;
    const document = await fetchBoundedSvgDocument(uri, requestHeaders, remaining, 'avatar');
    if (document !== undefined) {
      const bytes = document ? decodeLooseBase64(document.base64) : null;
      return avatarSvgText(bytes);
    }
  }
  const response = await fetchWithTimeout(uri, { headers: requestHeaders }, { fetcher, signal, timeoutMs: 0 });
  if (!response.ok) {
    return RETRY_LATER_AVATAR_RESULT;
  }
  const responseLength = positiveHeaderNumber(response.headers.get('content-length'));
  if (responseLength > MAX_AVATAR_SVG_BYTES) {
    void response.body?.cancel().catch(() => undefined);
    return RETRY_LATER_AVATAR_RESULT;
  }
  if (isBitmapContentType(response.headers.get('content-type'))) {
    void response.body?.cancel().catch(() => undefined);
    return null;
  }
  return avatarSvgText(await readAvatarBody(response, signal));
}

function avatarSvgText(bytes: Uint8Array | null) {
  if (!bytes || bytes.length > MAX_AVATAR_SVG_BYTES) return RETRY_LATER_AVATAR_RESULT;
  const text = decodeResponseUtf8(bytes);
  return /<svg[\s>]/i.test(text) ? text : RETRY_LATER_AVATAR_RESULT;
}

async function readAvatarBody(response: Response, signal: AbortSignal) {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const cancel = () => {
    void reader.cancel().catch(() => undefined);
  };
  const bytes = new Uint8Array(MAX_AVATAR_SVG_BYTES);
  let length = 0;
  let complete = false;
  signal.addEventListener('abort', cancel, { once: true });
  try {
    while (!signal.aborted) {
      const next = await reader.read();
      if (next.done) {
        complete = true;
        return signal.aborted ? null : bytes.subarray(0, length);
      }
      if (length + next.value.byteLength > bytes.byteLength) return null;
      bytes.set(next.value, length);
      length += next.value.byteLength;
    }
    return null;
  } finally {
    signal.removeEventListener('abort', cancel);
    if (!complete) cancel();
    reader.releaseLock();
  }
}

function isNodeSeekAvatarUrl(value: string) {
  try {
    const parsed = new URL(value);
    return isNodeSeekHost(parsed.hostname) && /^\/avatar\/\d+\.png$/i.test(parsed.pathname);
  } catch {
    return false;
  }
}

function isBitmapContentType(value: string | null) {
  return /(?:^|;|\s)image\/(?:png|jpe?g|webp|gif|avif|bmp)(?:;|\s|$)/i.test(value || '');
}
