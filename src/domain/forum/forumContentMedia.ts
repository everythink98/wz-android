import { decodeHTMLAttribute } from 'entities';
import {
  escapeHtmlFully,
  escapeQuotedHtmlTagDelimiters,
  FORUM_AUDIO_TAG,
  FORUM_MATH_BLOCK_TAG,
  FORUM_VIDEO_TAG,
  FORUM_VIDEO_STICKER_TAG,
  forumElementReplacementNodes,
  htmlElementAttributes,
  isAllowedDataImageUrl,
  parseHtml,
  setHtmlElementAttribute,
  transformForumElements,
  textContentFromHtml
} from './html';
import { transformHtmlSegments } from './htmlSegments';
import { HTMLElement, TextNode, type Node } from 'node-html-parser';
import {
  FORUM_INLINE_IMAGE_TAG,
  FORUM_INLINE_MEDIA_LINE_TAG,
  FORUM_STICKER_ROW_TAG,
  FORUM_STICKER_TAG
} from './contentTags';
import { isNodeSeekHost } from './sourceCatalog';
import { normalizeMediaReferrerPolicy, type MediaReferrerPolicy } from './mediaReferrer';

export { FORUM_INLINE_MEDIA_LINE_TAG, FORUM_STICKER_ROW_TAG, FORUM_STICKER_TAG };
export const INLINE_FORUM_IMAGE_TAG = FORUM_INLINE_IMAGE_TAG;
const DISPLAY_CANDIDATE_KIND_ATTR = 'data-forum-display-candidate-kind';
export const ORIGINAL_IMAGE_SOURCE_ATTR = 'data-forum-original-src';
export const FORUM_BOUNDED_INLINE_IMAGE_ATTRIBUTE = 'data-forum-bounded-inline-image';
export const FORUM_FLOW_IMAGE_CONTEXT_ATTRIBUTE = 'data-forum-flow-image-context';
export const INLINE_EMOJI_MAX_SIZE = 24;
export const FORUM_CONTENT_BLOCK_TAGS = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
  'dd',
  'details',
  'div',
  'dl',
  'dt',
  'figcaption',
  'figure',
  'footer',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'li',
  'main',
  'nav',
  'p',
  'pre',
  'section',
  'summary',
  FORUM_MATH_BLOCK_TAG
]);

export type ForumImagePreviewDescriptor = {
  readonly alt?: string;
  readonly readingOrigin?: { topicId: string; floor: number };
  readonly dataOriginal?: string;
  readonly dataSource?: string;
  readonly height?: string;
  readonly lightboxOriginal?: string;
  readonly originalSource?: string;
  readonly referrerPolicy?: MediaReferrerPolicy;
  readonly source: string;
  readonly sourceSet?: string;
  readonly width?: string;
};

type ParsedForumImageNode = {
  tagName: string;
  rawTagName?: string | null;
  rawAttrs?: string;
  attributes: Record<string, string | undefined>;
  rawAttributes?: Record<string, string | null>;
  classNames?: string;
  innerHTML?: string;
  getAttribute?: (name: string) => string | undefined;
  set_content?: (content: string) => void;
  setAttribute?: (name: string, value: string) => void;
  removeAttribute?: (name: string) => void;
  replaceWith?: (content: string) => void;
  querySelectorAll?: (selector: string) => ParsedForumImageNode[];
  childNodes?: unknown[];
  parentNode?: unknown;
  parent?: unknown;
};

type ForumContentMediaRoot = ReturnType<typeof parseHtml>;

const STICKER_ROW_ATTR = 'data-forum-sticker-row';
const STICKER_ROW_PATTERN = new RegExp(`(^|\\s)${STICKER_ROW_ATTR}\\s*=`, 'i');
const LEGACY_INLINE_SIZED_IMAGE_ATTRIBUTE = 'data-forum-inline-sized';
const INLINE_STICKER_MAX_SIZE = 64;
const FORUM_STICKER_MEDIA_PATTERN = new RegExp(`<${FORUM_STICKER_TAG}\\b|<${FORUM_VIDEO_STICKER_TAG}\\b`, 'i');
const FORUM_VIDEO_STICKER_ELEMENT_PATTERN = new RegExp(
  `<${FORUM_VIDEO_STICKER_TAG}\\b([^>]*)>[\\s\\S]*?<\\/${FORUM_VIDEO_STICKER_TAG}>`,
  'gi'
);
const FORUM_VIDEO_STICKER_OPEN_PATTERN = new RegExp(`<${FORUM_VIDEO_STICKER_TAG}\\b([^>]*)>`, 'gi');
const INLINE_FORUM_IMAGE_PATH = /(?:^|\/)(?:emojis?|emoticons?|emotions?|smiley|smilies|twemoji)(?:\/|$)/i;

type ForumImageUrlAnalysis = {
  readonly allowed: boolean;
  readonly hostname: string;
  readonly inline: boolean;
  readonly normalized: string;
  readonly pathname: string;
  readonly placeholder: boolean;
};

type ForumImageUrlResolver = (value: string) => ForumImageUrlAnalysis;
type ForumImageNodeAttributeResolver = (node: ParsedForumImageNode) => Record<string, string | undefined>;

const EMPTY_FORUM_IMAGE_URL_ANALYSIS: ForumImageUrlAnalysis = {
  allowed: false,
  hostname: '',
  inline: false,
  normalized: '',
  pathname: '',
  placeholder: false
};

function analyzeNormalizedForumImageUrl(normalized: string): ForumImageUrlAnalysis {
  if (!normalized) return EMPTY_FORUM_IMAGE_URL_ANALYSIS;
  let parsed: URL | null = null;
  try {
    parsed = new URL(normalized);
  } catch {
    // Relative and invalid sources stay inactive, but their path markers remain useful for emoji layout.
  }
  const protocol = parsed?.protocol.toLowerCase() || '';
  const hostname = parsed?.hostname.toLowerCase() || '';
  const pathname = parsed?.pathname || normalized.split(/[?#]/, 1)[0];
  const basename = pathname.slice(pathname.lastIndexOf('/') + 1);
  return {
    allowed: isAllowedDataImageUrl(normalized) || protocol === 'http:' || protocol === 'https:',
    hostname,
    inline: hostname.includes('twemoji') || INLINE_FORUM_IMAGE_PATH.test(pathname),
    normalized,
    pathname,
    placeholder:
      /^data:image\/gif;base64,R0lGODlhAQABA/i.test(normalized) ||
      /^data:image\/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB/i.test(normalized) ||
      /^(?:blank|spacer|transparent)(?:[-_.@].*)?\.(?:gif|png|webp)$/i.test(basename)
  };
}

function analyzeForumImageUrl(value: string) {
  return analyzeNormalizedForumImageUrl(normalizeForumImageUrl(value));
}

function createForumImageUrlResolver(): ForumImageUrlResolver {
  const analyses = new Map<string, ForumImageUrlAnalysis>();
  return (value) => {
    const normalized = normalizeForumImageUrl(value);
    if (!normalized) return EMPTY_FORUM_IMAGE_URL_ANALYSIS;
    const cached = analyses.get(normalized);
    if (cached) return cached;
    const analysis = analyzeNormalizedForumImageUrl(normalized);
    analyses.set(normalized, analysis);
    return analysis;
  };
}

function createForumImageNodeAttributeResolver(): ForumImageNodeAttributeResolver {
  const attributesByNode = new Map<ParsedForumImageNode, Record<string, string | undefined>>();
  return (node) => {
    const cached = attributesByNode.get(node);
    if (cached) return cached;
    const attributes = htmlElementAttributes(node);
    attributesByNode.set(node, attributes);
    return attributes;
  };
}

type IndexedForumImage = {
  readonly node: ParsedForumImageNode;
  readonly attributes: Record<string, string | undefined>;
  readonly kind: 'body' | 'inline' | 'sticker';
  readonly lightboxHref: string;
};

type ForumContentMediaIndex = {
  readonly breakParents: Set<HTMLElement>;
  readonly divsByAside: Map<ParsedForumImageNode, ParsedForumImageNode[]>;
  readonly explicitImages: Set<ParsedForumImageNode>;
  readonly flowImagesByContainer: Map<ParsedForumImageNode, Set<ParsedForumImageNode>>;
  readonly images: IndexedForumImage[];
  readonly quoteAsides: ParsedForumImageNode[];
  readonly stickerParagraphs: Set<ParsedForumImageNode>;
};

function collectForumContentMediaIndex(
  root: ParsedForumImageNode,
  resolveImageUrl: ForumImageUrlResolver,
  resolveNodeAttributes: ForumImageNodeAttributeResolver
): ForumContentMediaIndex {
  const index: ForumContentMediaIndex = {
    breakParents: new Set(),
    divsByAside: new Map(),
    explicitImages: new Set(),
    flowImagesByContainer: new Map(),
    images: [],
    quoteAsides: [],
    stickerParagraphs: new Set()
  };
  const pending: {
    node: unknown;
    context: {
      aside: ParsedForumImageNode | null;
      explicit: boolean;
      flowContainer: ParsedForumImageNode;
      lightboxHref: string;
      paragraph: ParsedForumImageNode | null;
    };
  }[] = [
    { node: root, context: { aside: null, explicit: false, flowContainer: root, lightboxHref: '', paragraph: null } }
  ];
  while (pending.length) {
    const { node, context } = pending.pop()!;
    if (!node || typeof node !== 'object') continue;
    const element = node as ParsedForumImageNode;
    const tagName = forumImageTagName(element);
    if (tagName === 'br' && element !== root && element.parentNode instanceof HTMLElement) {
      index.breakParents.add(element.parentNode);
    }
    if (tagName === 'aside') index.quoteAsides.push(element);
    if (tagName === 'div' && context.aside) {
      const entries = index.divsByAside.get(context.aside);
      if (entries) entries.push(element);
      else index.divsByAside.set(context.aside, [element]);
    }
    if (tagName === 'img') {
      const attributes = resolveNodeAttributes(element);
      if (LEGACY_INLINE_SIZED_IMAGE_ATTRIBUTE in attributes) {
        element.removeAttribute?.(LEGACY_INLINE_SIZED_IMAGE_ATTRIBUTE);
        delete attributes[LEGACY_INLINE_SIZED_IMAGE_ATTRIBUTE];
      }
      if (FORUM_FLOW_IMAGE_CONTEXT_ATTRIBUTE in attributes) {
        element.removeAttribute?.(FORUM_FLOW_IMAGE_CONTEXT_ATTRIBUTE);
        delete attributes[FORUM_FLOW_IMAGE_CONTEXT_ATTRIBUTE];
      }
      const kind = forumImageKind(attributes, resolveImageUrl);
      index.images.push({ node: element, attributes, kind, lightboxHref: context.lightboxHref });
      if (context.explicit) index.explicitImages.add(element);
      else if (kind === 'body') {
        const candidates = index.flowImagesByContainer.get(context.flowContainer);
        if (candidates) candidates.add(element);
        else index.flowImagesByContainer.set(context.flowContainer, new Set([element]));
      }
      if (context.paragraph && kind === 'sticker') index.stickerParagraphs.add(context.paragraph);
    }
    if (context.paragraph && (tagName === FORUM_STICKER_TAG || tagName === FORUM_VIDEO_STICKER_TAG)) {
      index.stickerParagraphs.add(context.paragraph);
    }
    const children = element.childNodes || [];
    const childCount = children.length;
    if (!childCount) continue;
    const classes = tagName ? element.classNames : '';
    const className = String(classes === undefined ? resolveNodeAttributes(element).class || '' : classes || '');
    const lightbox = tagName === 'a' && /(^|\s)lightbox(\s|$)/i.test(className);
    const lightboxWrapper = /(^|\s)lightbox-wrapper(\s|$)/i.test(className);
    const imageCarousel =
      tagName === 'div' &&
      /(^|\s)d-image-grid(\s|$)/.test(className) &&
      forumImageAttributeValue(resolveNodeAttributes(element), 'data-mode') === 'carousel' &&
      !('data-disabled' in resolveNodeAttributes(element));
    const nextContext = {
      aside: tagName === 'aside' ? element : context.aside,
      explicit: context.explicit || tagName === 'figure' || lightbox || lightboxWrapper || imageCarousel,
      flowContainer:
        FORUM_CONTENT_BLOCK_TAGS.has(tagName) || ['body', 'td', 'th'].includes(tagName)
          ? element
          : context.flowContainer,
      lightboxHref: lightbox
        ? forumImageAttributeValue(resolveNodeAttributes(element), 'href')
        : lightboxWrapper
          ? ''
          : context.lightboxHref,
      paragraph: tagName === 'p' ? element : context.paragraph
    };
    for (let index = childCount - 1; index >= 0; index--) {
      pending.push({ node: children[index], context: nextContext });
    }
  }
  return index;
}

function markStandaloneForumFlowImages(
  container: ParsedForumImageNode,
  candidates: ReadonlySet<ParsedForumImageNode>,
  resolveNodeAttributes: ForumImageNodeAttributeResolver
) {
  // A line can still be empty, contain just one image, or already have other visible content.
  let line: 'empty' | 'mixed' | ParsedForumImageNode = 'empty';
  const breakLine = () => {
    if (typeof line !== 'string' && candidates.has(line)) {
      const attributes = resolveNodeAttributes(line);
      setHtmlElementAttribute(line, FORUM_FLOW_IMAGE_CONTEXT_ATTRIBUTE, 'standalone');
      attributes[FORUM_FLOW_IMAGE_CONTEXT_ATTRIBUTE] = 'standalone';
    }
    line = 'empty';
  };
  const pending: unknown[] = [container];
  while (pending.length) {
    const node = pending.pop();
    if (!node || typeof node !== 'object') continue;
    const element = node as ParsedForumImageNode & { rawText?: unknown; text?: unknown };
    const tagName = forumImageTagName(element);
    if (tagName === 'br') {
      breakLine();
      continue;
    }
    if (tagName === 'img') {
      line = line === 'empty' ? element : 'mixed';
      continue;
    }
    if (tagName.startsWith('forum-') || ['audio', 'canvas', 'iframe', 'svg', 'video'].includes(tagName)) {
      line = 'mixed';
      continue;
    }
    if (node !== container && (FORUM_CONTENT_BLOCK_TAGS.has(tagName) || tagName === 'td' || tagName === 'th')) {
      breakLine();
      continue;
    }
    const children = element.childNodes || [];
    const childCount = children.length;
    if (!childCount) {
      if (!tagName && line !== 'mixed') {
        const text = node instanceof TextNode ? node.text : String(element.rawText ?? element.text ?? '');
        if (/\S/.test(text)) line = 'mixed';
      }
      continue;
    }
    for (let index = childCount - 1; index >= 0; index--) pending.push(children[index]);
  }
  breakLine();
}

function isImageLayoutWhitespace(node: Node) {
  return node instanceof TextNode && /^[\t\n\f\r ]*$/.test(node.rawText);
}

function isStackedForumImage(node: Node) {
  if (!(node instanceof HTMLElement)) return false;
  if (node.tagName === 'DIV' && node.classList.contains('lightbox-wrapper')) return node.querySelector('img') !== null;
  let image = node;
  if (node.tagName === 'A') {
    const children = node.childNodes.filter((child) => !isImageLayoutWhitespace(child));
    const [linkedImage] = children;
    if (children.length !== 1 || !(linkedImage instanceof HTMLElement)) return false;
    image = linkedImage;
  }
  return image.tagName === 'IMG' && image.getAttribute(FORUM_FLOW_IMAGE_CONTEXT_ATTRIBUTE) === 'standalone';
}

function removeRedundantBlockImageBreaks(root: ForumContentMediaRoot, parents: ReadonlySet<HTMLElement | null>) {
  const redundant: HTMLElement[] = [];
  for (const parent of parents) {
    if (!parent) continue;
    const siblings = parent.childNodes.filter((node) => !isImageLayoutWhitespace(node));
    for (let index = 1; index < siblings.length - 1; index++) {
      const node = siblings[index]!;
      if (
        node instanceof HTMLElement &&
        node.tagName === 'BR' &&
        !node.rawAttrs.trim() &&
        isStackedForumImage(siblings[index - 1]!) &&
        isStackedForumImage(siblings[index + 1]!)
      ) {
        redundant.push(node);
      }
    }
  }
  // An isolated break would draw another line between images that already occupy separate blocks.
  if (redundant.length) transformForumElements(root, redundant, () => []);
}

export function normalizeForumContentMediaNodes(root: ForumContentMediaRoot) {
  const resolveImageUrl = createForumImageUrlResolver();
  const resolveNodeAttributes = createForumImageNodeAttributeResolver();
  const mediaIndex = collectForumContentMediaIndex(
    root as ParsedForumImageNode,
    resolveImageUrl,
    resolveNodeAttributes
  );
  for (const [container, candidates] of mediaIndex.flowImagesByContainer) {
    markStandaloneForumFlowImages(container, candidates, resolveNodeAttributes);
  }
  const previewImages = upgradeBlockImageSources(mediaIndex.images, resolveImageUrl);
  flowQuoteTitleAvatars(
    mediaIndex.quoteAsides,
    mediaIndex.divsByAside,
    mediaIndex.explicitImages,
    resolveNodeAttributes
  );
  const stickers: IndexedForumImage[] = [];
  for (const image of mediaIndex.images) {
    if (mediaIndex.explicitImages.has(image.node)) continue;
    if (image.attributes[FORUM_FLOW_IMAGE_CONTEXT_ATTRIBUTE] === 'standalone') continue;
    if (image.kind === 'sticker') stickers.push(image);
    else flowForumImageNode(image.node, image.attributes);
  }
  const replacedParagraphs = upgradeForumStickerParagraphs(
    root,
    [...mediaIndex.stickerParagraphs].filter((node) => node instanceof HTMLElement),
    (image) => flowForumImageNode(image, resolveNodeAttributes(image))
  );
  for (const sticker of stickers) flowForumImageNode(sticker.node, sticker.attributes);
  if (mediaIndex.images.length > 1) {
    // Replaced paragraphs can contain newly parsed breaks with different parents.
    const parents = replacedParagraphs
      ? new Set(root.querySelectorAll('br').map((node) => node.parentNode))
      : mediaIndex.breakParents;
    removeRedundantBlockImageBreaks(root, parents);
  }
  return { previewImages };
}

export function normalizeForumStickerMediaHtml(html: string) {
  if (!/<img\b/i.test(html) && !FORUM_STICKER_MEDIA_PATTERN.test(html)) return html;
  try {
    const root = parseHtml(html);
    return upgradeForumStickerParagraphs(root, root.querySelectorAll('p')) ? root.toString() : html;
  } catch {
    return html;
  }
}

export function forumImageAttributeValue(attributes: Record<string, string | undefined>, name: string) {
  return String(attributes[name] || attributes[name.toLowerCase()] || '').trim();
}

export function parseForumImageDimension(value: string) {
  const match = value.match(/^\d+(?:\.\d+)?/);
  return match ? Number(match[0]) : 0;
}

function forumImageAttributesFromText(value: string): Record<string, string> {
  const attributes: Record<string, string> = {};
  const pattern = /([^\s"'=<>`/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>`]+)))?/g;
  let match = pattern.exec(value);
  while (match) {
    const raw = match[2] ?? match[3] ?? match[4] ?? '';
    attributes[match[1].toLowerCase()] = raw.includes('&') ? decodeHTMLAttribute(raw) : raw;
    match = pattern.exec(value);
  }
  return attributes;
}

export function forumImagePreviewDescriptorsFromHtmlFallback(html: string): ForumImagePreviewDescriptor[] {
  const descriptors: ForumImagePreviewDescriptor[] = [];
  const resolveImageUrl = createForumImageUrlResolver();
  try {
    transformHtmlSegments(
      html,
      () => '',
      (tag) => {
        if (!/^<img(?=[\t\n\f\r />])/i.test(tag)) return '';
        const attributesText = tag.slice(4, -1);
        const attributes = forumImageAttributesFromText(attributesText);
        if (!isInlineForumImage(attributes, resolveImageUrl)) {
          const descriptor = forumImagePreviewDescriptorFromAttributes(attributes, '', resolveImageUrl);
          if (descriptor) descriptors.push(descriptor);
        }
        return '';
      },
      () => ''
    );
  } catch {
    return descriptors;
  }
  return descriptors;
}

function forumImageTagName(value: unknown) {
  if (!value || typeof value !== 'object') return '';
  const element = value as { rawTagName?: string | null; tagName?: string };
  return String(element.rawTagName || element.tagName || '').toLowerCase();
}

export function isForumStickerImage(attributes: Record<string, string | undefined>) {
  const className = forumImageAttributeValue(attributes, 'class');
  return (
    /(^|\s)sticker(\s|$)/i.test(className) ||
    isForumStickerLabel(forumImageAttributeValue(attributes, 'title')) ||
    isForumStickerLabel(forumImageAttributeValue(attributes, 'alt'))
  );
}

export function isInlineForumImage(
  attributes: Record<string, string | undefined>,
  resolveImageUrl: ForumImageUrlResolver = analyzeForumImageUrl
) {
  return forumImageKind(attributes, resolveImageUrl) !== 'body';
}

function forumImageKind(
  attributes: Record<string, string | undefined>,
  resolveImageUrl: ForumImageUrlResolver
): IndexedForumImage['kind'] {
  const className = forumImageAttributeValue(attributes, 'class');
  const src = forumImageAttributeValue(attributes, 'src');
  const urlMarksEmoji = resolveImageUrl(src).inline;
  if (isForumStickerImage(attributes)) return 'sticker';
  if (
    urlMarksEmoji ||
    /(^|\s)(emoji|emoticon|smiley|twemoji)(\s|$)/i.test(className) ||
    isBoundedInlineForumImage(attributes)
  ) {
    return 'inline';
  }

  const width = parseForumImageDimension(forumImageAttributeValue(attributes, 'width'));
  const height = parseForumImageDimension(forumImageAttributeValue(attributes, 'height'));
  const small = hasSmallImageDimension(width, height);
  if (small && hasForumAvatarMarker(className, src)) return 'inline';
  if (
    width > 0 &&
    height > 0 &&
    Math.max(width, height) <= INLINE_EMOJI_MAX_SIZE &&
    /(^|\s)embedded_image(\s|$)/i.test(className)
  ) {
    return 'inline';
  }
  if (
    (small || !width || !height) &&
    (/^emoji$/i.test(forumImageAttributeValue(attributes, 'role')) ||
      isForumEmojiLabel(forumImageAttributeValue(attributes, 'title')) ||
      isForumEmojiLabel(forumImageAttributeValue(attributes, 'alt')))
  )
    return 'inline';
  return 'body';
}

export function isBoundedInlineForumImage(attributes: Record<string, string | undefined>) {
  return /^true$/i.test(forumImageAttributeValue(attributes, FORUM_BOUNDED_INLINE_IMAGE_ATTRIBUTE));
}

function isForumAvatarImage(attributes: Record<string, string | undefined>) {
  const width = parseForumImageDimension(forumImageAttributeValue(attributes, 'width'));
  const height = parseForumImageDimension(forumImageAttributeValue(attributes, 'height'));
  return (
    hasSmallImageDimension(width, height) &&
    hasForumAvatarMarker(forumImageAttributeValue(attributes, 'class'), forumImageAttributeValue(attributes, 'src'))
  );
}

function hasSmallImageDimension(width: number, height: number) {
  return (width > 0 && width <= 64) || (height > 0 && height <= 64);
}

function hasForumAvatarMarker(className: string, src: string) {
  return /(^|\s)(avatar|user-avatar)(\s|$)/i.test(className) || /(^|\/)user_avatar\//i.test(src);
}

function upgradeBlockImageSources(images: readonly IndexedForumImage[], resolveImageUrl: ForumImageUrlResolver) {
  const descriptors: ForumImagePreviewDescriptor[] = [];
  for (const { node: image, attributes, kind, lightboxHref } of images) {
    if (kind !== 'body') continue;
    const displaySource = fallbackForumBodyImageSource(attributes, resolveImageUrl);
    const originalUri = selectImageOriginalSource(attributes, lightboxHref, resolveImageUrl);
    if (originalUri && originalUri !== displaySource?.uri) {
      setHtmlElementAttribute(image, ORIGINAL_IMAGE_SOURCE_ATTR, originalUri);
      attributes[ORIGINAL_IMAGE_SOURCE_ATTR] = originalUri;
    }
    if (displaySource?.uri && forumImageAttributeValue(attributes, 'src') !== displaySource.uri) {
      setHtmlElementAttribute(image, DISPLAY_CANDIDATE_KIND_ATTR, displaySource.candidateKind);
      setHtmlElementAttribute(image, 'src', displaySource.uri);
      attributes[DISPLAY_CANDIDATE_KIND_ATTR] = displaySource.candidateKind;
      attributes.src = displaySource.uri;
    }
    const descriptor = forumImagePreviewDescriptorFromAttributes(
      attributes,
      lightboxHref,
      resolveImageUrl,
      displaySource
    );
    if (descriptor) descriptors.push(descriptor);
  }
  return descriptors;
}

export function forumImagePreviewDescriptorFromAttributes(
  attributes: Record<string, string | undefined>,
  lightboxOriginal = '',
  resolveImageUrl: ForumImageUrlResolver = analyzeForumImageUrl,
  fallbackSource = fallbackForumBodyImageSource(attributes, resolveImageUrl)
): ForumImagePreviewDescriptor | null {
  const source = resolveImageUrl(fallbackSource?.uri || forumImageAttributeValue(attributes, 'src')).normalized;
  const sourceSet = forumImageAttributeValue(attributes, 'srcset');
  const dataSource = resolveImageUrl(forumImageAttributeValue(attributes, 'data-src')).normalized;
  const dataOriginal = resolveImageUrl(forumImageAttributeValue(attributes, 'data-original')).normalized;
  const originalSource = resolveImageUrl(forumImageAttributeValue(attributes, ORIGINAL_IMAGE_SOURCE_ATTR)).normalized;
  const normalizedLightboxOriginal = resolveImageUrl(lightboxOriginal).normalized;
  const alt = forumImageAttributeValue(attributes, 'alt');
  const width = forumImageAttributeValue(attributes, 'width');
  const height = forumImageAttributeValue(attributes, 'height');
  const referrerPolicy = normalizeMediaReferrerPolicy(forumImageAttributeValue(attributes, 'referrerpolicy'));
  if (!source && !sourceSet && !dataSource && !dataOriginal && !originalSource && !normalizedLightboxOriginal) {
    return null;
  }
  return {
    source,
    ...(alt ? { alt } : {}),
    ...(sourceSet ? { sourceSet } : {}),
    ...(dataSource ? { dataSource } : {}),
    ...(dataOriginal ? { dataOriginal } : {}),
    ...(originalSource ? { originalSource } : {}),
    ...(normalizedLightboxOriginal ? { lightboxOriginal: normalizedLightboxOriginal } : {}),
    ...(width ? { width } : {}),
    ...(height ? { height } : {}),
    ...(referrerPolicy ? { referrerPolicy } : {})
  };
}

export function fallbackForumBodyImageSource(
  attributes: Record<string, string | undefined>,
  resolveImageUrl: ForumImageUrlResolver = analyzeForumImageUrl
) {
  const src = resolveImageUrl(forumImageAttributeValue(attributes, 'src'));
  if (src.allowed && !src.placeholder) {
    const preservedKind = (['data-src', 'data-original'] as const).find(
      (candidateKind) =>
        forumImageAttributeValue(attributes, DISPLAY_CANDIDATE_KIND_ATTR) === candidateKind &&
        resolveImageUrl(forumImageAttributeValue(attributes, candidateKind)).normalized === src.normalized
    );
    return { uri: src.normalized, candidateKind: preservedKind || ('src' as const) };
  }
  for (const candidateKind of ['data-src', 'data-original'] as const) {
    const uri = resolveImageUrl(forumImageAttributeValue(attributes, candidateKind));
    if (uri.allowed && !uri.placeholder) return { uri: uri.normalized, candidateKind };
  }
  return null;
}

export function selectImageOriginalSource(
  attributes: Record<string, string | undefined>,
  linkedUrl = '',
  resolveImageUrl: ForumImageUrlResolver = analyzeForumImageUrl
) {
  const explicit = firstAllowedForumImageSource(
    [
      linkedUrl,
      forumImageAttributeValue(attributes, ORIGINAL_IMAGE_SOURCE_ATTR),
      forumImageAttributeValue(attributes, 'data-original')
    ],
    resolveImageUrl
  );
  if (explicit) return explicit;
  return firstAllowedForumImageSource(
    [
      bestSrcsetImageUrlFromCandidates(parseSrcsetCandidates(forumImageAttributeValue(attributes, 'srcset')), (url) => {
        const candidate = resolveImageUrl(url);
        return candidate.allowed && !candidate.placeholder;
      }),
      forumImageAttributeValue(attributes, 'data-src'),
      forumImageAttributeValue(attributes, 'src')
    ],
    resolveImageUrl
  );
}

function firstAllowedForumImageSource(values: string[], resolveImageUrl: ForumImageUrlResolver = analyzeForumImageUrl) {
  for (const value of values) {
    const analysis = resolveImageUrl(value);
    if (analysis.allowed && !analysis.placeholder) return analysis.normalized;
  }
  return '';
}

export function bestSrcsetImageUrlFromCandidates(candidates: readonly string[], isAllowed: (url: string) => boolean) {
  let bestUrl = '';
  let bestScore = -1;
  candidates.forEach((candidate, index) => {
    const [url, descriptor = ''] = candidate.trim().split(/\s+/, 2);
    if (!isAllowed(url)) {
      return;
    }
    const width = descriptor.match(/^(\d+(?:\.\d+)?)w$/i);
    const density = descriptor.match(/^(\d+(?:\.\d+)?)x$/i);
    const score = width ? Number(width[1]) : density ? Number(density[1]) * 100 : index;
    if (score >= bestScore) {
      bestUrl = url;
      bestScore = score;
    }
  });
  return bestUrl;
}

export function parseSrcsetCandidates(srcset: string) {
  const candidates: string[] = [];
  const input = String(srcset || '');
  const space = /[\t\n\f\r ]/u;
  let index = 0;
  while (index < input.length) {
    while (index < input.length && (input[index] === ',' || space.test(input[index]!))) index++;
    const start = index;
    while (index < input.length && !space.test(input[index]!)) index++;
    const url = input.slice(start, index);
    if (!url) break;
    if (url.endsWith(',')) {
      candidates.push(url.replace(/,+$/u, ''));
      continue;
    }
    // The srcset URL token ends at ASCII whitespace; commas can be part of its path, query or data payload.
    const descriptorStart = index;
    let inParentheses = false;
    while (index < input.length) {
      const char = input[index]!;
      if (char === ',' && !inParentheses) break;
      if (char === '(') inParentheses = true;
      if (char === ')') inParentheses = false;
      index++;
    }
    const descriptor = input.slice(descriptorStart, index).trim();
    candidates.push(descriptor ? url + ' ' + descriptor : url);
  }
  return candidates;
}

function normalizeForumImageUrl(value: string) {
  const clean = String(value || '').trim();
  return clean.startsWith('//') ? `https:${clean}` : clean;
}

function quoteTitleTextNode(
  title: ParsedForumImageNode,
  resolveNodeAttributes: ForumImageNodeAttributeResolver = htmlElementAttributes
) {
  return (
    title.querySelectorAll?.('div').find((node) => {
      const className = String(resolveNodeAttributes(node).class || '');
      return /(^|\s)quote-title__text-content(\s|$)/i.test(className);
    }) || title
  );
}

function decodePathSegment(value: string) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function usernameFromForumAvatarUrl(value: string) {
  const clean = value.trim();
  const match =
    clean.match(/(?:^|\/)user_avatar\/(?:[^/?#]+\/)?([^/?#]+)\/\d+(?:\/|$)/i) ||
    clean.match(/(?:^|\/)letter_avatar\/([^/?#]+)\/\d+(?:\/|$)/i);
  return match ? decodePathSegment(match[1]).trim() : '';
}

function quoteTitleAvatarUsername(
  title: ParsedForumImageNode,
  resolveNodeAttributes: ForumImageNodeAttributeResolver = htmlElementAttributes
) {
  const avatar = title.querySelectorAll?.('img').find((node) => isForumAvatarImage(resolveNodeAttributes(node)));
  return avatar ? usernameFromForumAvatarUrl(forumImageAttributeValue(resolveNodeAttributes(avatar), 'src')) : '';
}

function addQuoteTitleUsername(
  aside: ParsedForumImageNode,
  title: ParsedForumImageNode,
  resolveNodeAttributes: ForumImageNodeAttributeResolver = htmlElementAttributes
) {
  const attributes = resolveNodeAttributes(aside);
  const username =
    forumImageAttributeValue(attributes, 'data-username') ||
    forumImageAttributeValue(attributes, 'data-display-name') ||
    quoteTitleAvatarUsername(title, resolveNodeAttributes);
  if (!username) return;
  const target = quoteTitleTextNode(title, resolveNodeAttributes);
  const html = target.innerHTML || '';
  if (
    /quote-title__username/i.test(html) ||
    textContentFromHtml(html).trim().toLowerCase().startsWith(`${username.toLowerCase()}:`)
  )
    return;
  if (target instanceof HTMLElement) {
    target.insertAdjacentHTML(
      'afterbegin',
      `<strong class="quote-title__username">${escapeHtmlFully(username)}</strong><span class="quote-title__separator"> · </span>`
    );
  }
}

function flowQuoteTitleAvatars(
  asides: readonly ParsedForumImageNode[],
  divsByAside: ReadonlyMap<ParsedForumImageNode, readonly ParsedForumImageNode[]>,
  explicitImages: ReadonlySet<ParsedForumImageNode>,
  resolveNodeAttributes: ForumImageNodeAttributeResolver = htmlElementAttributes
) {
  asides.forEach((aside) => {
    const className = String(resolveNodeAttributes(aside).class || '');
    if (!/(^|\s)quote(\s|$)/i.test(className)) return;
    (divsByAside.get(aside) || []).forEach((container) => {
      const containerClass = String(resolveNodeAttributes(container).class || '');
      if (/(^|\s)quote-title__text-content(\s|$)/i.test(containerClass)) container.tagName = 'span';
      if (/(^|\s)title(\s|$)/i.test(containerClass)) {
        addQuoteTitleUsername(aside, container, resolveNodeAttributes);
        (container.childNodes || []).forEach((child) => {
          if (forumImageTagName(child) !== 'img') return;
          const image = child as ParsedForumImageNode;
          const attributes = resolveNodeAttributes(image);
          if (!explicitImages.has(image) && isForumAvatarImage(attributes)) flowForumImageNode(image, attributes);
        });
      }
    });
  });
}

function escapedMediaLabel(attributes: Record<string, string | undefined>, fallback: string) {
  return escapeHtmlFully(
    forumImageAttributeValue(attributes, 'alt') || forumImageAttributeValue(attributes, 'title') || fallback
  );
}

function flowForumImageNode(image: ParsedForumImageNode, attributes: Record<string, string | undefined>) {
  const label = escapedMediaLabel(attributes, forumImageAttributeValue(attributes, 'src') || 'image');
  image.tagName = INLINE_FORUM_IMAGE_TAG;
  // An escaped label is a single text node. Preserve its local source range without reparsing HTML.
  if (image instanceof HTMLElement) image.set_content(new TextNode(label, null, [0, label.length]));
  else if (typeof image.set_content === 'function') image.set_content(label);
  else image.innerHTML = label;
}

function upgradeForumStickerParagraphs(
  root: ForumContentMediaRoot,
  paragraphs: readonly HTMLElement[],
  flowRemainingSticker?: (image: HTMLElement) => void
) {
  let changed = false;
  transformForumElements(root, paragraphs, (paragraph) => {
    const html = paragraph.innerHTML || '';
    if (!/<img\b/i.test(html) && !FORUM_STICKER_MEDIA_PATTERN.test(html)) return;
    const replacementHtml = stickerRowHtmlFromParagraph(paragraph);
    if (replacementHtml) {
      changed = true;
      const replacements = forumElementReplacementNodes(paragraph, replacementHtml);
      if (flowRemainingSticker) {
        for (const replacement of replacements) {
          if (!(replacement instanceof HTMLElement)) continue;
          for (const image of replacement.querySelectorAll('img')) {
            if (isForumStickerImage(htmlElementAttributes(image))) flowRemainingSticker(image);
          }
        }
      }
      return replacements;
    }
  });
  return changed;
}

const blockMediaTags = new Set([
  'video',
  'audio',
  'iframe',
  'figure',
  'table',
  FORUM_VIDEO_TAG,
  FORUM_AUDIO_TAG,
  FORUM_MATH_BLOCK_TAG
]);

function stickerRowHtmlFromParagraph(paragraph: HTMLElement) {
  const output: string[] = [];
  let line: Node[] = [];
  let changed = false;
  const flush = () => {
    const nodes = line;
    line = [];
    const piece = escapeQuotedHtmlTagDelimiters(nodes.map((node) => node.toString()).join('')).trim();
    if (!piece) return;
    if (isStickerMediaOnlyHtml(piece)) {
      output.push(`<${FORUM_STICKER_ROW_TAG}>${stickerRowMediaHtml(piece)}</${FORUM_STICKER_ROW_TAG}>`);
      changed = true;
      return;
    }
    const formatted = splitLargeStickerMediaFromTextHtml(nodes) || inlineStickerMediaLineHtml(piece);
    const inlineHtml = formatted ? piece : inlineMixedStickerMediaHtml(piece);
    if (formatted || inlineHtml !== piece) changed = true;
    output.push(formatted || `<p>${inlineHtml}</p>`);
  };
  for (const child of paragraph.childNodes) {
    const tag = forumImageTagName(child);
    if (tag === 'br' || blockMediaTags.has(tag)) {
      flush();
      if (tag !== 'br') output.push(child.toString());
    } else line.push(child);
  }
  flush();
  return changed ? output.join('') : '';
}

function splitLargeStickerMediaFromTextHtml(nodes: readonly Node[]) {
  const result: string[] = [];
  const rowItems: string[] = [];
  let inlineBuffer = '';
  const flushRowItems = () => {
    if (!rowItems.length) return;
    result.push(`<${FORUM_STICKER_ROW_TAG}>${rowItems.join(' ')}</${FORUM_STICKER_ROW_TAG}>`);
    rowItems.length = 0;
  };
  const flushInlineBuffer = () => {
    const inlineHtml = inlineMixedStickerMediaHtml(inlineBuffer).trim();
    inlineBuffer = '';
    if (!inlineHtml) return;
    flushRowItems();
    result.push(inlineStickerMediaLineHtml(inlineHtml) || `<p>${inlineHtml}</p>`);
  };
  const large = new Set<HTMLElement>();
  const containers = new Set<HTMLElement>();
  for (const node of nodes) {
    if (!(node instanceof HTMLElement)) continue;
    const tag = forumImageTagName(node);
    const media =
      tag === 'img' || tag === FORUM_VIDEO_STICKER_TAG
        ? [node]
        : node.querySelectorAll(`img, ${FORUM_VIDEO_STICKER_TAG}`);
    for (const image of media) {
      const attributes = htmlElementAttributes(image);
      if (
        !(forumImageTagName(image) === FORUM_VIDEO_STICKER_TAG || isForumStickerImage(attributes)) ||
        stickerDimension(attributes) <= INLINE_STICKER_MAX_SIZE
      )
        continue;
      large.add(image);
      for (
        let parent = image.parentNode;
        parent && parent !== node.parentNode && !containers.has(parent);
        parent = parent.parentNode
      )
        containers.add(parent);
    }
  }
  if (!large.size) return '';
  type StickerPart = { large: boolean; html: string };
  const splitNodes = (children: readonly Node[]): StickerPart[] => {
    const parts: StickerPart[] = [];
    for (const child of children) {
      let pieces: StickerPart[];
      if (child instanceof HTMLElement && containers.has(child)) {
        const tag = child.rawTagName;
        const start = escapeQuotedHtmlTagDelimiters(`<${tag}${child.rawAttrs ? ' ' + child.rawAttrs : ''}>`);
        pieces = splitNodes(child.childNodes);
        for (const piece of pieces) piece.html = start + piece.html + `</${tag}>`;
      } else {
        pieces = [
          {
            large: child instanceof HTMLElement && large.has(child),
            html: escapeQuotedHtmlTagDelimiters(child.toString())
          }
        ];
      }
      for (const piece of pieces) {
        const previous = parts.at(-1);
        if (previous && previous.large === piece.large) previous.html += (piece.large ? ' ' : '') + piece.html;
        else parts.push(piece);
      }
    }
    return parts;
  };
  for (const { large: standalone, html } of splitNodes(nodes)) {
    if (standalone) {
      flushInlineBuffer();
      rowItems.push(stickerRowMediaHtml(html).trim());
    } else {
      inlineBuffer += html;
    }
  }
  flushInlineBuffer();
  flushRowItems();
  return result.join('');
}

function inlineStickerMediaLineHtml(html: string) {
  let changed = false;
  const lineHtml = html.replace(/<img\b([^>]*)>/gi, (match, attributesText: string) => {
    const attributes = forumImageAttributesFromText(attributesText);
    if (!isForumStickerImage(attributes)) return match;
    const size = stickerDimension(attributes);
    // Stickers without an explicit size use the same inline line as medium stickers, regardless of source.
    if (size && (size <= INLINE_EMOJI_MAX_SIZE || size > INLINE_STICKER_MAX_SIZE)) return match;
    changed = true;
    return stickerImageHtml(cleanStickerAttributes(attributesText), attributes);
  });
  return changed ? `<${FORUM_INLINE_MEDIA_LINE_TAG}>${lineHtml}</${FORUM_INLINE_MEDIA_LINE_TAG}>` : '';
}

function stickerDimension(attributes: Record<string, string | undefined>) {
  const width = parseForumImageDimension(forumImageAttributeValue(attributes, 'width'));
  const height = parseForumImageDimension(forumImageAttributeValue(attributes, 'height'));
  return Math.max(width, height);
}

function isStickerMediaOnlyHtml(html: string) {
  const withoutStickerMedia = removeStickerMediaHtml(html);
  return (
    withoutStickerMedia.hasSticker &&
    textContentFromHtml(withoutStickerMedia.html).trim() === '' &&
    !/<img\b/i.test(withoutStickerMedia.html) &&
    !FORUM_STICKER_MEDIA_PATTERN.test(withoutStickerMedia.html)
  );
}

function removeStickerMediaHtml(html: string) {
  let hasSticker = false;
  const withoutVideoStickers = html.replace(FORUM_VIDEO_STICKER_ELEMENT_PATTERN, () => {
    hasSticker = true;
    return ' ';
  });
  const withoutStickerImages = withoutVideoStickers.replace(/<img\b([^>]*)>/gi, (match, attributesText: string) => {
    if (!isForumStickerImage(forumImageAttributesFromText(attributesText))) return match;
    hasSticker = true;
    return ' ';
  });
  return { hasSticker, html: withoutStickerImages };
}

function stickerRowMediaHtml(html: string) {
  return html
    .replace(FORUM_VIDEO_STICKER_OPEN_PATTERN, (_match, attributesText: string) => {
      const attributes = stickerRowAttributesText(attributesText);
      return `<${FORUM_VIDEO_STICKER_TAG}${attributes ? ` ${attributes}` : ''}>`;
    })
    .replace(/<img\b([^>]*)>/gi, (match, attributesText: string) => {
      const attributes = forumImageAttributesFromText(attributesText);
      if (!isForumStickerImage(attributes)) return match;
      return stickerImageHtml(stickerRowAttributesText(attributesText), attributes);
    });
}

function stickerImageHtml(attributesText: string, attributes: Record<string, string | undefined>) {
  const label = escapedMediaLabel(attributes, forumImageAttributeValue(attributes, 'src') || 'sticker');
  return `<${FORUM_STICKER_TAG}${attributesText ? ` ${attributesText}` : ''}>${label}</${FORUM_STICKER_TAG}>`;
}

function inlineMixedStickerMediaHtml(html: string) {
  return html.replace(FORUM_VIDEO_STICKER_ELEMENT_PATTERN, (match, attributesText: string) => {
    const attributes = forumImageAttributesFromText(attributesText);
    const fallbackSrc = forumImageAttributeValue(attributes, 'data-fallback-src');
    if (!fallbackSrc) return match;
    const label = escapedMediaLabel(attributes, fallbackSrc);
    return `<${FORUM_STICKER_TAG} ${stickerFallbackAttributesText(attributes, fallbackSrc)}>${label}</${FORUM_STICKER_TAG}>`;
  });
}

function stickerFallbackAttributesText(attributes: Record<string, string | undefined>, src: string) {
  const names = ['class', 'alt', 'title', 'width', 'height', 'referrerpolicy'];
  return [
    `src="${escapeHtmlFully(src)}"`,
    ...names.map((name) => {
      const value = forumImageAttributeValue(attributes, name);
      return value ? `${name}="${escapeHtmlFully(value)}"` : '';
    })
  ]
    .filter(Boolean)
    .join(' ');
}

function cleanStickerAttributes(value: string) {
  return value
    .trim()
    .replace(/\/\s*$/, '')
    .trim();
}

function stickerRowAttributesText(value: string) {
  const clean = cleanStickerAttributes(value);
  if (STICKER_ROW_PATTERN.test(clean)) return clean;
  return [clean, `${STICKER_ROW_ATTR}="true"`].filter(Boolean).join(' ');
}

export function knownForumStickerSourceDimensions(
  attributes: Record<string, string | undefined>,
  resolveImageUrl: ForumImageUrlResolver = analyzeForumImageUrl
) {
  const path =
    nodeSeekStaticImagePath(forumImageAttributeValue(attributes, 'src'), resolveImageUrl) ||
    nodeSeekStaticImagePath(forumImageAttributeValue(attributes, 'data-fallback-src'), resolveImageUrl);
  if (!path) return null;
  if (/^\/static\/image\/sticker\/ac\//i.test(path)) return { width: 150, height: 130 };
  if (/^\/static\/image\/sticker\/emoji\//i.test(path)) return { width: 100, height: 100 };
  if (/^\/static\/image\/smiley\/xhj\d{3}\.(?:png|gif|webp|apng)$/i.test(path)) return { width: 120, height: 99 };
  return null;
}

function nodeSeekStaticImagePath(value: string, resolveImageUrl: ForumImageUrlResolver) {
  const analysis = resolveImageUrl(value);
  if (!analysis.normalized) return '';
  if (isNodeSeekHost(analysis.hostname)) {
    return analysis.pathname;
  }
  return !analysis.hostname && analysis.pathname.startsWith('/static/image/') ? analysis.pathname : '';
}

function isForumEmojiLabel(value: string) {
  return /^:[a-z0-9_+.-]+:$/i.test(value);
}

function isForumStickerLabel(value: string) {
  return /^xhj\d{3}$/i.test(value.trim());
}

export function isInlineForumImageUrl(url: string) {
  return analyzeForumImageUrl(url).inline;
}
