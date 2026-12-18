import { LRUCache } from 'lru-cache';
import { hasNoStoreDirective, isSvgContentType, positiveHeaderNumber } from './imageResponseHeaders';
import { imageRequestHeadersForUrl, normalizeImagePreviewUrl } from './imageRequestSource';
import type { ForumMediaRequestContext } from './mediaRequestContext';
import { fetchWithTimeout, withAbortableTimeout } from '@/platform/network/request';
import { decodeLooseBase64, decodeResponseUtf8 } from '@/platform/network/responseBytes';
import { isNodeSeekHost } from '@/domain/forum/sourceCatalog';
import { fetchBoundedSvgDocument } from './svgPosterRenderer';
import { MAX_AVATAR_SVG_BYTES } from './svgPosterRendererResult';
import { SharedSvgRequest } from './sharedSvgRequest';

type AvatarFetcher = (input: string, init?: RequestInit) => Promise<Response>;
type AvatarLoadOptions = {
  mediaContext: ForumMediaRequestContext;
  signal?: AbortSignal;
};
const RETRY_LATER_AVATAR_RESULT = { text: null, cacheable: false };
const AVATAR_SVG_TEXT_CACHE_LIMIT = 200;
const AVATAR_SVG_TIMEOUT_MS = 4000;
const avatarSvgTextCache = new LRUCache<string, SharedSvgRequest<string | null>>({ max: AVATAR_SVG_TEXT_CACHE_LIMIT });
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
  if (options.signal?.aborted || !isNodeSeekAvatarUrl(clean)) {
    return null;
  }
  return cachedAvatarSvg(clean, fetcher, options.mediaContext, fetcher === defaultAvatarFetcher).subscribe(
    options.signal
  );
}

function cachedAvatarSvg(uri: string, fetcher: AvatarFetcher, mediaContext: ForumMediaRequestContext, native: boolean) {
  const cacheKey = `${mediaContext.sessionIdentity}:${uri}`;
  const cached = avatarSvgTextCache.peek(cacheKey);
  if (cached) {
    return cached;
  }
  const remove = () => {
    if (avatarSvgTextCache.peek(cacheKey) === request) avatarSvgTextCache.delete(cacheKey);
  };
  const controller = new AbortController();
  const deadline = performance.now() + AVATAR_SVG_TIMEOUT_MS;
  const request = new SharedSvgRequest<string | null>(
    () => {
      remove();
      controller.abort();
    },
    () => null
  );
  avatarSvgTextCache.set(cacheKey, request);
  void request.run(async () => {
    const { text, cacheable } = await withAbortableTimeout(
      (signal) => loadRemoteAvatarSvgTextUncached(uri, fetcher, mediaContext, signal, deadline, native),
      { signal: controller.signal, timeoutMs: AVATAR_SVG_TIMEOUT_MS }
    ).catch(() => RETRY_LATER_AVATAR_RESULT);
    if (!cacheable) remove();
    return text;
  });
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
  const cacheable = !hasNoStoreDirective(head.headers);
  if (isBitmapContentType(headType)) {
    return { text: null, cacheable };
  }
  if (!canProbeAvatarSvg(headType)) {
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
    const document = await fetchBoundedSvgDocument(uri, requestHeaders, remaining, signal, 'avatar');
    if (document !== undefined) {
      const bytes = document ? decodeLooseBase64(document.base64) : null;
      return avatarSvgText(bytes, cacheable && !document?.noStore);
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
  const responseType = response.headers.get('content-type');
  const cacheResponse = cacheable && !hasNoStoreDirective(response.headers);
  if (!canProbeAvatarSvg(responseType)) {
    void response.body?.cancel().catch(() => undefined);
    return isBitmapContentType(responseType) ? { text: null, cacheable: cacheResponse } : RETRY_LATER_AVATAR_RESULT;
  }
  return avatarSvgText(await readAvatarBody(response, signal), cacheResponse);
}

function canProbeAvatarSvg(contentType: string | null) {
  const type = contentType?.split(';', 1)[0].trim().toLowerCase();
  return !type || type === 'application/octet-stream' || isSvgContentType(type);
}

function avatarSvgText(bytes: Uint8Array | null, cacheable: boolean) {
  if (!bytes || bytes.length > MAX_AVATAR_SVG_BYTES) return RETRY_LATER_AVATAR_RESULT;
  const text = decodeResponseUtf8(bytes);
  let root = text.trimStart();
  while (root.startsWith('<?') || root.startsWith('<!--')) {
    const terminator = root.startsWith('<?') ? '?>' : '-->';
    const end = root.indexOf(terminator);
    if (end < 0) return RETRY_LATER_AVATAR_RESULT;
    root = root.slice(end + terminator.length).trimStart();
  }
  return /^<svg(?=[\s/>])/i.test(root) ? { text, cacheable } : RETRY_LATER_AVATAR_RESULT;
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
