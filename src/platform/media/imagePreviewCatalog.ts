import { isAllowedDataImageUrl } from '@/domain/forum/html';
import { isLinuxDoPacketCover } from '@/domain/forum/linuxDoPacket';
import {
  activeForumImagePreviewUrl as activePreviewUrl,
  createForumImageUrlResolver,
  fallbackForumBodyImageSource,
  isForumImagePlaceholder,
  isInlineForumImage,
  type ForumImageUrlResolver,
  selectImageOriginalSource,
  forumImageAttributeValue as attributeValue,
  isInlineForumImageUrl,
  parseSrcsetCandidates,
  bestSrcsetImageUrlFromCandidates,
  parseForumImageDimension as parseImageDimension,
  type ForumImagePreviewDescriptor
} from '@/domain/forum/forumContentMedia';
import { linkDiagnosticRefs } from '@/platform/diagnostics/diagnosticPolicy';
import type { ForumMediaRequestContext } from './mediaRequestContext';
import {
  createImageRequestReferrerResolver,
  isHttpOrHttpsUrl,
  mediaReferrerIdentity,
  normalizeImagePreviewUrl
} from './imageRequestSource';
import {
  normalizeMediaReferrerPolicy,
  type MediaReferrerContext,
  type MediaReferrerPolicy
} from '@/domain/forum/mediaReferrer';

type ImageDisplayCandidateKind = 'src' | 'srcset' | 'data-src' | 'data-original';

export interface ImageDisplaySize {
  width: number;
  height: number;
}

export type OpenImagePreview = (
  url: string,
  displaySize?: ImageDisplaySize,
  renderedPosterUri?: string,
  referrerPolicy?: MediaReferrerPolicy,
  originalUri?: string
) => void;

export interface ImagePreviewItem {
  alt?: string;
  readingOrigin?: { topicId: string; floor: number };
  displayUri: string;
  originalUri: string;
  displaySize?: ImageDisplaySize;
  referrerPolicy?: MediaReferrerPolicy;
}

// 封面地址在任意站点都禁盘。只有 linux.do 内的封面按当前登录身份渲染，保存时导出实际显示的画面。
export function previewImagePolicy(uri: string, source: ForumMediaRequestContext['contentSource'] = null) {
  const packet = isLinuxDoPacketCover(uri);
  return {
    kind: packet && source === 'linuxdo' ? 'packet-cover' : 'image',
    cachePolicy: packet ? 'none' : 'disk'
  } as const;
}

export interface ImagePreviewList {
  contentSource: ForumMediaRequestContext['contentSource'];
  items: ImagePreviewItem[];
  index: number;
  displayOverride?: { index: number; item: ImagePreviewItem };
  referrer?: MediaReferrerContext;
}

export interface ImagePreviewCatalog {
  items: ImagePreviewItem[];
  indexForUrl: (url: string, referrerPolicy?: MediaReferrerPolicy, originalUri?: string) => number | undefined;
  referrer?: MediaReferrerContext;
}

type ImagePreviewEntry = {
  item: ImagePreviewItem;
  aliases: string[];
};

export interface PreparedImagePreviewCatalog {
  readonly contentWidth: number;
  readonly pixelRatio: number;
  readonly entries: readonly {
    readonly descriptor: ForumImagePreviewDescriptor;
    readonly entry: ImagePreviewEntry | null;
  }[];
}

const MAX_BODY_IMAGE_PIXEL_WIDTH = 2048;

export function isPreviewableImageUrl(url: unknown): boolean {
  const clean = typeof url === 'string' ? url.trim() : '';
  if (!clean) return false;
  const previewable = /^data:image\//i.test(clean)
    ? isAllowedDataImageUrl(clean)
    : /[/?&]api\/image-proxy(?:[/?#&=]|$)/i.test(clean) ||
      /\.(?:apng|avif|bmp|gif|heic|heif|jpe?g|png|webp)(?:[?#].*)?$/i.test(clean);
  return previewable && !isInlineForumImageUrl(clean);
}

export function pictureLinkOpensPreview(href: string, image: Record<string, string>, lightbox: boolean) {
  const url = normalizeImagePreviewUrl(href);
  const isHttp = isHttpOrHttpsUrl(url);
  if (!isHttp && !isAllowedDataImageUrl(url)) return false;
  return (
    lightbox ||
    href === image.src ||
    href === image['data-src'] ||
    isPreviewableImageUrl(href) ||
    href === selectImageOriginalSource(image) ||
    (isHttp && parseSrcsetCandidates(image.srcset || '').some((candidate) => srcsetUrl(candidate) === href))
  );
}

export function prepareImagePreviewCatalog(
  descriptors: readonly ForumImagePreviewDescriptor[],
  contentWidth: number,
  pixelRatio: number,
  previous?: PreparedImagePreviewCatalog
): PreparedImagePreviewCatalog {
  let retained: Map<ForumImagePreviewDescriptor, PreparedImagePreviewCatalog['entries'][number]> | undefined;
  if (previous?.contentWidth === contentWidth && previous.pixelRatio === pixelRatio) {
    retained = new Map();
    for (const entry of previous.entries) retained.set(entry.descriptor, entry);
  }
  return {
    contentWidth,
    pixelRatio,
    entries: descriptors.map(
      (descriptor) =>
        retained?.get(descriptor) || {
          descriptor,
          entry: imagePreviewEntryFromDescriptor(descriptor, contentWidth, pixelRatio)
        }
    )
  };
}

function imagePreviewEntryFromDescriptor(
  descriptor: ForumImagePreviewDescriptor,
  contentWidth: number,
  pixelRatio: number
): ImagePreviewEntry | null {
  const candidates = descriptor.sourceSet ? parseSrcsetCandidates(descriptor.sourceSet) : [];
  const displaySize = imageDisplaySize(descriptor.width, descriptor.height);
  const source = previewSource(descriptor.source);
  const dataSource = previewSource(descriptor.dataSource);
  const dataOriginal = previewSource(descriptor.dataOriginal);
  const originalSource = previewSource(descriptor.originalSource);
  const lightboxOriginal = previewSource(descriptor.lightboxOriginal);
  const responsive = selectResponsiveSrcsetImageUrlFromCandidates(candidates, contentWidth, pixelRatio);
  // A responsive selection validates the whole set. For a rejected set, check each candidate separately.
  const validated = Boolean(responsive);
  const displayUri =
    previewSource(responsive, validated) || source || dataSource || dataOriginal || originalSource || lightboxOriginal;
  const originalUri =
    lightboxOriginal ||
    originalSource ||
    dataOriginal ||
    bestPreviewSource(candidates, validated) ||
    dataSource ||
    displayUri;
  if (!originalUri) return null;
  const item: ImagePreviewItem = { displayUri: displayUri || originalUri, originalUri };
  if (descriptor.alt) item.alt = descriptor.alt;
  if (descriptor.readingOrigin) item.readingOrigin = descriptor.readingOrigin;
  if (displaySize) item.displaySize = displaySize;
  if (descriptor.referrerPolicy) item.referrerPolicy = descriptor.referrerPolicy;
  if (!candidates.length && !dataSource && !dataOriginal && !originalSource && !lightboxOriginal)
    return { item, aliases: [originalUri] };
  const aliases = new Set([displayUri || originalUri, originalUri, lightboxOriginal, originalSource]);
  for (const candidate of candidates) {
    const raw = srcsetUrl(candidate);
    if (aliases.has(raw)) continue;
    const url = previewSource(raw, validated);
    if (!url) continue;
    if (/^https?:/i.test(url) || isPreviewableImageUrl(url)) aliases.add(url);
  }
  aliases.add(dataOriginal).add(dataSource).add(source);
  aliases.delete('');
  return { item, aliases: [...aliases] };
}

export function projectImagePreviewCatalog(
  prepared: PreparedImagePreviewCatalog,
  mediaContext?: ForumMediaRequestContext
): ImagePreviewCatalog {
  type Policy = ImagePreviewItem['referrerPolicy'];
  type Position = { original?: number; alias?: number };
  type UrlEntry = Position & { policy: Policy; variants?: Map<Policy, Position> };
  const items: ImagePreviewItem[] = [];
  const byUrl = new Map<string, UrlEntry>();
  const referrerForUrl = mediaContext ? createImageRequestReferrerResolver(mediaContext) : undefined;
  // Only compare the complete referrer policy if a URL recurs under different policies.
  function position(url: string, policy: Policy, register = false): Position {
    const first = byUrl.get(url);
    if (!first) {
      const fresh = { policy, original: undefined, alias: undefined };
      if (register) byUrl.set(url, fresh);
      return fresh;
    }
    if (!referrerForUrl || first.policy === policy) return first;
    const known = first.variants?.get(policy);
    if (known) return known;
    const policies = first.variants ?? new Map<Policy, Position>([[first.policy, first]]);
    const referrer = mediaReferrerIdentity(referrerForUrl(url, policy));
    let found: Position = {};
    for (const [other, index] of policies) {
      if (mediaReferrerIdentity(referrerForUrl(url, other)) === referrer) {
        found = index;
        break;
      }
    }
    if (register) first.variants = policies.set(policy, found);
    return found;
  }
  for (const { entry } of prepared.entries) {
    if (!entry) continue;
    const { aliases, item } = entry;
    linkDiagnosticRefs('media', aliases);
    const location = position(item.originalUri, item.referrerPolicy, true);
    let itemIndex = location.original;
    if (itemIndex === undefined) {
      itemIndex = items.length;
      location.original = itemIndex;
      items.push({ ...item });
    } else if (
      items[itemIndex].readingOrigin?.topicId !== item.readingOrigin?.topicId ||
      items[itemIndex].readingOrigin?.floor !== item.readingOrigin?.floor
    ) {
      // A shared image cannot identify which post the user opened it from.
      items[itemIndex].readingOrigin = undefined;
    }
    for (const url of aliases) {
      if (url !== item.originalUri) position(url, item.referrerPolicy, true).alias = itemIndex;
    }
  }
  return {
    items,
    indexForUrl: (url, policy, originalUri) => {
      const index = position(originalUri || url, policy);
      return index.original ?? (originalUri ? undefined : index.alias);
    },
    ...(mediaContext?.referrer ? { referrer: mediaContext.referrer } : {})
  };
}

export function imagePreviewListFromCatalog(
  catalog: ImagePreviewCatalog,
  contentSource: ForumMediaRequestContext['contentSource'],
  ...[
    tappedUrl,
    tappedDisplaySize,
    renderedPosterUri,
    tappedReferrerPolicy,
    knownOriginalUri
  ]: Parameters<OpenImagePreview>
): ImagePreviewList {
  const tapped = normalizeImagePreviewUrl(tappedUrl);
  const referrerPolicy = normalizeMediaReferrerPolicy(tappedReferrerPolicy);
  const original = knownOriginalUri && normalizeImagePreviewUrl(knownOriginalUri);
  const tappedUri = activePreviewUrl(tapped);
  const originalUri = original === tapped ? tappedUri : activePreviewUrl(original);
  const found = catalog.indexForUrl(tapped, referrerPolicy, originalUri);
  const scope = { contentSource, ...(catalog.referrer ? { referrer: catalog.referrer } : {}) };
  if (!tappedUri) return { ...scope, items: found === undefined ? [] : catalog.items, index: found ?? 0 };

  const displaySize =
    tappedDisplaySize &&
    Number.isFinite(tappedDisplaySize.width) &&
    Number.isFinite(tappedDisplaySize.height) &&
    tappedDisplaySize.width > 0 &&
    tappedDisplaySize.height > 0
      ? tappedDisplaySize
      : undefined;
  const attributes = {
    ...(displaySize ? { displaySize } : {}),
    // Two policies can agree on the original but differ on its thumbnail.
    // An omitted policy explicitly selects the document default for this tap.
    referrerPolicy
  };
  const index = found ?? catalog.items.length;
  const items =
    found === undefined
      ? [...catalog.items, { displayUri: tappedUri, originalUri: originalUri || tappedUri, ...attributes }]
      : catalog.items;
  // A local SVG poster belongs to this tap. Keep the original URI and reading origin.
  const poster = normalizeImagePreviewUrl(renderedPosterUri || '');
  const displayUri = poster.startsWith('file://') ? poster : tappedUri;
  const item = items[index];
  if (
    item.displayUri === displayUri &&
    (!displaySize ||
      (displaySize.width === item.displaySize?.width && displaySize.height === item.displaySize?.height)) &&
    referrerPolicy === item.referrerPolicy
  ) {
    return { ...scope, items, index };
  }
  const displayOverride = { index, item: { ...item, displayUri, ...attributes } };
  return { ...scope, items, index, displayOverride };
}

export function imagePreviewItemAt(preview: ImagePreviewList, index: number) {
  return preview.displayOverride?.index === index ? preview.displayOverride.item : preview.items[index];
}

// A plain src is reused for classification, display and preview. Responsive images typically use distinct URLs.
export function selectRenderedForumImage(
  attributes: Record<string, string | undefined>,
  contentWidth: number,
  pixelRatio: number
) {
  const resolve = attributes.srcset ? undefined : createForumImageUrlResolver();
  if (isInlineForumImage(attributes, resolve)) return 'inline';
  const display = selectImageDisplaySource(attributes, contentWidth, pixelRatio, resolve);
  return display && { display, originalUri: selectImageOriginalSource(attributes, '', resolve) || display.uri };
}

export function selectImageDisplaySource(
  attributes: Record<string, string | undefined>,
  contentWidth: number,
  pixelRatio: number,
  resolve?: ForumImageUrlResolver
): { uri: string; candidateKind: ImageDisplayCandidateKind; displaySize?: ImageDisplaySize } | null {
  const displaySize = imageDisplaySize(attributeValue(attributes, 'width'), attributeValue(attributes, 'height'));
  const srcset = attributeValue(attributes, 'srcset');
  const srcsetUri =
    srcset && selectResponsiveSrcsetImageUrlFromCandidates(parseSrcsetCandidates(srcset), contentWidth, pixelRatio);
  const source = srcsetUri
    ? { uri: srcsetUri, candidateKind: 'srcset' as const }
    : fallbackForumBodyImageSource(attributes, resolve);
  return source && displaySize ? { uri: source.uri, candidateKind: source.candidateKind, displaySize } : source;
}

function imageDisplaySize(rawWidth = '', rawHeight = ''): ImageDisplaySize | undefined {
  if (!rawWidth || !rawHeight) return undefined;
  const width = parseImageDimension(rawWidth);
  const height = parseImageDimension(rawHeight);
  return width > 0 && height > 0 ? { width, height } : undefined;
}

function previewSource(value?: string, validated = false) {
  if (!value) return '';
  const url = normalizeImagePreviewUrl(value);
  return (validated || isAllowedActiveImageSource(url)) && !isForumImagePlaceholder(url) ? url : '';
}

function bestPreviewSource(candidates: readonly string[], validated: boolean) {
  if (!candidates.length) return '';
  return normalizeImagePreviewUrl(
    bestSrcsetImageUrlFromCandidates(candidates, (url) => Boolean(previewSource(url, validated)))
  );
}

// Reuse the validated HTTP(S) prefix only when the two URLs differ by a plain filename.
// Unusual or very long paths still go through the full URL parser.
function sharesImageDirectory(current: string, best?: { uri: string }) {
  if (!best || best.uri.length > 4096 || current.length > 4096) return false;
  const directory = /^(https?:\/\/[\w.-]+\/(?:[\w.-]+\/)*)[\w-][\w.-]*$/i.exec(current)?.[1];
  return !!directory && best.uri.startsWith(directory) && /^[\w-][\w.-]*$/.test(best.uri.slice(directory.length));
}

function isAllowedActiveImageSource(clean: string) {
  return isHttpOrHttpsUrl(clean) || isAllowedDataImageUrl(clean);
}

function srcsetUrl(candidate: string) {
  return candidate.match(/\S+/)?.[0] || '';
}

function selectResponsiveSrcsetImageUrlFromCandidates(
  rawCandidates: readonly string[],
  contentWidth: number,
  pixelRatio: number
) {
  if (!rawCandidates.length || !Number.isFinite(pixelRatio) || pixelRatio <= 0) return '';
  let best: { uri: string; byWidth: boolean; value: number } | undefined;
  for (const candidate of rawCandidates) {
    const match = /^(\S+)\s+(\d+(?:\.\d+)?)([wx])$/i.exec(candidate.trim());
    if (!match) return '';
    const value = Number(match[2]);
    const byWidth = match[3] === 'w' || match[3] === 'W';
    if (!Number.isFinite(value) || value <= 0 || (best && best.byWidth !== byWidth)) return '';
    if (byWidth && (!Number.isFinite(contentWidth) || contentWidth <= 0)) return '';
    const uri = normalizeImagePreviewUrl(match[1]);
    if (!sharesImageDirectory(uri, best) && !isAllowedActiveImageSource(uri)) return '';
    if (isForumImagePlaceholder(uri)) continue;
    const target = byWidth ? Math.min(contentWidth * pixelRatio, MAX_BODY_IMAGE_PIXEL_WIDTH) : pixelRatio;
    // Keep the first smallest covering candidate, or the last largest undersized candidate.
    if (!best || (best.value < target ? value >= best.value : value >= target && value < best.value)) {
      best = { uri, byWidth, value };
    }
  }
  return best?.uri || '';
}
