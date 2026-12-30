import { getDefaultAndroidWebViewUserAgent } from '@/platform/android/androidWebViewUserAgent';
import { sourceCatalog } from '@/domain/forum/sourceCatalog';
import { HLS_PLAYLIST_TYPES } from '@/domain/forum/mediaTypes';
import {
  normalizeForumImageUrl,
  normalizeMediaReferrerPolicy,
  type MediaReferrerPolicy
} from '@/domain/forum/mediaReferrer';
import {
  FORUM_MEDIA_IDENTITY_HEADER,
  FORUM_MEDIA_SOURCE_HEADER,
  forumMediaIdentityHeaderValue,
  forumMediaSourceHeaderValue,
  type ForumMediaRequestContext
} from './mediaRequestContext';

type ImageRequestOptions = {
  mediaContext: ForumMediaRequestContext;
  nodeSeekUserAgent?: string;
  referrerPolicy?: MediaReferrerPolicy;
};

type ImageSourceOptions = ImageRequestOptions & {
  baseSource?: unknown;
};

const IMAGE_ACCEPT = 'image/avif,image/webp,image/*,*/*;q=0.8';
const VIDEO_ACCEPT = 'video/webm,video/mp4,video/*,*/*;q=0.8';
const AUDIO_ACCEPT = 'audio/mpeg,audio/*,*/*;q=0.8';
const FORUM_MEDIA_KIND_HEADER = 'X-WZ-Forum-Media-Kind';
const REFERRER_POLICY_HEADER = 'X-WZ-Forum-Media-Referrer-Policy';
const READ_NETWORK_GENERATION_HEADER = 'X-WZ-Read-Network-Generation';
const FALLBACK_ACCEPT_LANGUAGE = 'en-US,en;q=0.9';
const DEFAULT_ACCEPT_LANGUAGE = defaultAcceptLanguage();
const DEFAULT_REFERRER_POLICY: MediaReferrerPolicy = 'strict-origin-when-cross-origin';

function httpUrl(value: string | URL) {
  if (!value) return null;
  try {
    const url = typeof value === 'string' ? new URL(value.trim()) : value;
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

type ReferrerDocument = { origin: string; root: string; full: string; secure: boolean };
type ImageRequestReferrerResolver = (
  url: string | URL,
  referrerPolicy?: MediaReferrerPolicy
) => Record<string, string> | undefined;

const referrerDocumentCache = new Map<string, ReferrerDocument | null>();
const referrerResolverCache = new WeakMap<
  ForumMediaRequestContext,
  {
    contentSource: ForumMediaRequestContext['contentSource'];
    referrer: ForumMediaRequestContext['referrer'];
    documentUrl: unknown;
    documentPolicy: unknown;
    resolver: ImageRequestReferrerResolver;
  }
>();

function referrerDocument(value: string): ReferrerDocument | null {
  const key = String(value || '');
  const cached = referrerDocumentCache.get(key);
  if (cached !== undefined) return cached;
  let parsed: ReferrerDocument | null = null;
  try {
    const url = httpUrl(key);
    if (url) {
      url.username = '';
      url.password = '';
      url.hash = '';
      parsed = { origin: url.origin, root: `${url.origin}/`, full: url.toString(), secure: url.protocol === 'https:' };
    }
  } catch {
    parsed = null;
  }
  if (referrerDocumentCache.size >= 32) referrerDocumentCache.clear();
  referrerDocumentCache.set(key, parsed);
  return parsed;
}

function referrerForTarget(document: ReferrerDocument, target: URL, policy: MediaReferrerPolicy) {
  const sameOrigin = document.origin === target.origin;
  const downgrade = document.secure && target.protocol === 'http:';
  switch (policy) {
    case 'no-referrer':
      return undefined;
    case 'no-referrer-when-downgrade':
      return downgrade ? undefined : document.full;
    case 'origin':
      return document.root;
    case 'origin-when-cross-origin':
      return sameOrigin ? document.full : document.root;
    case 'same-origin':
      return sameOrigin ? document.full : undefined;
    case 'strict-origin':
      return downgrade ? undefined : document.root;
    case 'strict-origin-when-cross-origin':
      return sameOrigin ? document.full : downgrade ? undefined : document.root;
    case 'unsafe-url':
      return document.full;
  }
}

function buildImageRequestReferrerResolver(
  mediaContext: ForumMediaRequestContext | undefined
): ImageRequestReferrerResolver {
  const context = mediaContext?.referrer;
  const contentSource = mediaContext?.contentSource;
  const document = context
    ? referrerDocument(context.documentUrl)
    : contentSource
      ? referrerDocument(sourceCatalog[contentSource].baseUrl)
      : undefined;
  const documentPolicy = normalizeMediaReferrerPolicy(context?.documentPolicy) || DEFAULT_REFERRER_POLICY;
  return (url, referrerPolicy) => {
    const target = document && httpUrl(url);
    if (!document || !target) return undefined;
    const policy = normalizeMediaReferrerPolicy(referrerPolicy) || documentPolicy;
    // Never send an unsanitized document to native. Additional hops can only disclose less.
    const value = referrerForTarget(document, target, policy);
    if (!value) return undefined;
    const headers: Record<string, string> = { Referer: value };
    // Once reduced to an origin, strict-origin has exactly the default's remaining permissions.
    if (policy !== DEFAULT_REFERRER_POLICY && policy !== 'strict-origin') headers[REFERRER_POLICY_HEADER] = policy;
    return headers;
  };
}

export function mediaReferrerIdentity(headers?: Record<string, string> | null) {
  if (!headers?.Referer) return 'none';
  const policy = headers[REFERRER_POLICY_HEADER];
  return policy ? `${policy}:${headers.Referer}` : headers.Referer;
}

export function createImageRequestReferrerResolver(
  mediaContext: ForumMediaRequestContext | undefined
): ImageRequestReferrerResolver {
  if (!mediaContext || typeof mediaContext !== 'object') return buildImageRequestReferrerResolver(mediaContext);
  const { contentSource, referrer } = mediaContext;
  const documentUrl = referrer?.documentUrl;
  const documentPolicy = referrer?.documentPolicy;
  const cached = referrerResolverCache.get(mediaContext);
  if (
    cached &&
    cached.contentSource === contentSource &&
    cached.referrer === referrer &&
    cached.documentUrl === documentUrl &&
    cached.documentPolicy === documentPolicy
  ) {
    return cached.resolver;
  }
  const resolver = buildImageRequestReferrerResolver(mediaContext);
  referrerResolverCache.set(mediaContext, { contentSource, referrer, documentUrl, documentPolicy, resolver });
  return resolver;
}

export function isHttpOrHttpsUrl(url: unknown): boolean {
  return typeof url === 'string' && httpUrl(url) !== null;
}

export const normalizeImagePreviewUrl = normalizeForumImageUrl;

export function imageRequestHeadersForUrl(url: unknown, options: ImageRequestOptions) {
  return typeof url === 'string' ? headersForNormalizedImageUrl(normalizeImagePreviewUrl(url), options) : undefined;
}

function headersForNormalizedImageUrl(clean: string, options: ImageRequestOptions): Record<string, string> | undefined {
  try {
    const parsed = httpUrl(clean);
    if (!parsed) return undefined;
    const headers: Record<string, string> = {
      Accept: IMAGE_ACCEPT,
      'Accept-Language': DEFAULT_ACCEPT_LANGUAGE,
      [FORUM_MEDIA_IDENTITY_HEADER]: forumMediaIdentityHeaderValue(options?.mediaContext),
      [FORUM_MEDIA_SOURCE_HEADER]: forumMediaSourceHeaderValue(options?.mediaContext),
      ...createImageRequestReferrerResolver(options.mediaContext)(parsed, options.referrerPolicy)
    };
    const contentSource = options?.mediaContext?.contentSource;
    const userAgent = contentSource === 'nodeseek' ? String(options?.nodeSeekUserAgent || '').trim() : '';
    if (userAgent) {
      headers['User-Agent'] = userAgent;
    }
    return headers;
  } catch {
    return undefined;
  }
}

export function imageSourceFromUrl(url: string, options: ImageSourceOptions) {
  const clean = normalizeImagePreviewUrl(url);
  const source = options?.baseSource;
  const base: Record<string, unknown> =
    source && typeof source === 'object' && !Array.isArray(source)
      ? { ...(source as Record<string, unknown>), uri: clean }
      : { uri: clean };
  const headers = headersForNormalizedImageUrl(clean, options);
  const mediaSessionIdentity = options?.mediaContext?.sessionIdentity || '';
  if (mediaSessionIdentity && /^https?:\/\//i.test(clean)) {
    const referrerIdentity =
      options.mediaContext.referrer || options.referrerPolicy ? `:referrer:${mediaReferrerIdentity(headers)}` : '';
    base.cacheKey = `${mediaSessionIdentity}:${clean}${referrerIdentity}`;
  }
  if (!headers) {
    return base;
  }
  if (base.headers && typeof base.headers === 'object' && !Array.isArray(base.headers)) {
    // Reused renderer props may belong to a previous item. Only this request owns its referrer.
    for (const [key, value] of Object.entries(base.headers)) {
      const name = key.toLowerCase();
      if (name === 'referer' || name === REFERRER_POLICY_HEADER.toLowerCase()) continue;
      if (typeof value === 'string' && !Object.hasOwn(headers, key)) headers[key] = value;
    }
  }
  return { ...base, headers };
}

export type ForumContentMediaSource = {
  contentType?: 'hls';
  mediaContext: ForumMediaRequestContext;
  nodeSeekMediaUserAgent?: string;
  referrerPolicy?: MediaReferrerPolicy;
  src: string;
};

export function playerRequestHeaders({
  src,
  mediaContext,
  nodeSeekMediaUserAgent,
  referrerPolicy
}: ForumContentMediaSource) {
  return imageRequestHeadersForUrl(src, { mediaContext, nodeSeekUserAgent: nodeSeekMediaUserAgent, referrerPolicy });
}

export async function forumMediaPlayerSource(
  source: ForumContentMediaSource,
  kind: 'audio' | 'video',
  runtimeGeneration: number
) {
  const { src: url, contentType } = source;
  const accept = kind === 'audio' ? AUDIO_ACCEPT : VIDEO_ACCEPT;
  const headers: Record<string, string> = {
    ...playerRequestHeaders(source),
    Accept: contentType === 'hls' ? `${HLS_PLAYLIST_TYPES.join(',')},${accept}` : accept,
    [FORUM_MEDIA_KIND_HEADER]: 'video',
    [READ_NETWORK_GENERATION_HEADER]: String(runtimeGeneration)
  };
  // Expo can serve a full disk hit before the transport sees it. Isolate previous entries
  // that may contain stale playlists or login pages, while retaining account isolation.
  const identity = headers[FORUM_MEDIA_IDENTITY_HEADER];
  if (identity) headers[FORUM_MEDIA_IDENTITY_HEADER] = `player-v2:${identity}`;
  if (isHttpOrHttpsUrl(url) && !headers['User-Agent']) {
    headers['User-Agent'] = await getDefaultAndroidWebViewUserAgent();
  }
  return {
    uri: url,
    contentType: contentType ?? ('auto' as const),
    useCaching: true,
    headers
  };
}

function defaultAcceptLanguage() {
  try {
    const locale = Intl.DateTimeFormat().resolvedOptions().locale.trim().replace(/_/g, '-');
    if (!/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i.test(locale)) {
      return FALLBACK_ACCEPT_LANGUAGE;
    }
    const language = locale.split('-')[0];
    return language.toLowerCase() === locale.toLowerCase() ? locale : `${locale},${language};q=0.9`;
  } catch {
    return FALLBACK_ACCEPT_LANGUAGE;
  }
}
