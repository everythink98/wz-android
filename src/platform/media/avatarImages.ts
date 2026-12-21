import { LRUCache } from 'lru-cache';
import { hasNoStoreDirective, avatarImageType, positiveHeaderNumber } from './imageResponseHeaders';
import { imageRequestHeadersForUrl, normalizeImagePreviewUrl } from './imageRequestSource';
import type { ForumMediaRequestContext } from './mediaRequestContext';
import { fetchWithTimeout, withAbortableTimeout, type Fetcher } from '@/platform/network/request';
import { decodeResponseUtf8 } from '@/platform/network/responseBytes';
import { isNodeSeekHost } from '@/domain/forum/sourceCatalog';
import { fetchBoundedSvgDocument } from './svgPosterRenderer';
import { MAX_AVATAR_SVG_BYTES } from './svgPosterRendererResult';
import { SharedSvgRequest } from './sharedSvgRequest';

type AvatarLoadOptions = {
  mediaContext: ForumMediaRequestContext;
  signal?: AbortSignal;
};
const RETRY_LATER_AVATAR_RESULT = { text: null, cacheable: false };
const AVATAR_SVG_TEXT_CACHE_LIMIT = 200;
const AVATAR_SVG_TIMEOUT_MS = 4000;
const avatarSvgTextCache = new LRUCache<string, SharedSvgRequest<string | null>>({ max: AVATAR_SVG_TEXT_CACHE_LIMIT });
let defaultAvatarFetcher: Fetcher = fetch;

export function setDefaultAvatarFetcher(fetcher: Fetcher) {
  defaultAvatarFetcher = fetcher;
  return () => {
    if (defaultAvatarFetcher === fetcher) {
      defaultAvatarFetcher = fetch;
    }
  };
}

export async function loadRemoteAvatarSvgText(
  uri: string,
  fetcher: Fetcher = defaultAvatarFetcher,
  options: AvatarLoadOptions
): Promise<string | null> {
  const clean = normalizeImagePreviewUrl(uri);
  if (options.signal?.aborted || !isNodeSeekAvatarUrl(clean)) {
    return null;
  }
  return cachedAvatarSvg(clean, fetcher, options.mediaContext).subscribe(options.signal);
}

function cachedAvatarSvg(uri: string, fetcher: Fetcher, mediaContext: ForumMediaRequestContext) {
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
      (signal) => loadRemoteAvatarSvgTextUncached(uri, fetcher, mediaContext, signal, deadline),
      { signal: controller.signal, timeoutMs: AVATAR_SVG_TIMEOUT_MS }
    ).catch(() => RETRY_LATER_AVATAR_RESULT);
    if (!cacheable) remove();
    return text;
  });
  return request;
}

async function loadRemoteAvatarSvgTextUncached(
  uri: string,
  fetcher: Fetcher,
  mediaContext: ForumMediaRequestContext,
  signal: AbortSignal,
  deadline: number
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
  const type = avatarImageType(head.headers.get('content-type'));
  const cacheable = !hasNoStoreDirective(head.headers);
  if (type === 'bitmap') return { text: null, cacheable };
  if (type !== 'probe') return RETRY_LATER_AVATAR_RESULT;
  const contentLength = positiveHeaderNumber(head.headers.get('content-length'));
  if (contentLength > MAX_AVATAR_SVG_BYTES) {
    return RETRY_LATER_AVATAR_RESULT;
  }
  const requestHeaders = { ...headers, Accept: 'image/svg+xml,image/*,*/*;q=0.8' };
  const remaining = deadline - performance.now();
  if (remaining <= 0 || signal.aborted) return RETRY_LATER_AVATAR_RESULT;
  const document = await fetchBoundedSvgDocument(uri, requestHeaders, remaining, signal, 'avatar', fetcher);
  if (!document || signal.aborted) return RETRY_LATER_AVATAR_RESULT;
  const canCache = cacheable && !document.noStore;
  return 'bitmap' in document ? { text: null, cacheable: canCache } : avatarSvgText(document.bytes, canCache);
}

function avatarSvgText(bytes: Uint8Array, cacheable: boolean) {
  if (bytes.length > MAX_AVATAR_SVG_BYTES) return RETRY_LATER_AVATAR_RESULT;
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

function isNodeSeekAvatarUrl(value: string) {
  try {
    const parsed = new URL(value);
    return isNodeSeekHost(parsed.hostname) && /^\/avatar\/\d+\.png$/i.test(parsed.pathname);
  } catch {
    return false;
  }
}
