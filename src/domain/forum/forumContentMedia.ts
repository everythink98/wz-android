import { decodeHTMLAttribute } from 'entities';
import {
  createForumElementReplacements,
  decodeHtmlEntities,
  escapeHtmlFully,
  escapeQuotedHtmlTagDelimiters,
  FORUM_AUDIO_TAG,
  FORUM_MATH_BLOCK_TAG,
  FORUM_VIDEO_TAG,
  FORUM_VIDEO_STICKER_TAG,
  forumElementReplacementNodes,
  htmlElementAttributes,
  isAllowedDataImageUrl,
  nodeTagName,
  parseHtml,
  setHtmlElementAttribute,
  transformForumElements,
  textContentFromHtml,
  usernameFromForumAvatarUrl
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
import { isYaohuoExpressionImage } from './yaohuoUbbDocument';
import { normalizeForumImageUrl, normalizeMediaReferrerPolicy, type MediaReferrerPolicy } from './mediaReferrer';

export { FORUM_INLINE_MEDIA_LINE_TAG, FORUM_STICKER_ROW_TAG, FORUM_STICKER_TAG };
export const INLINE_FORUM_IMAGE_TAG = FORUM_INLINE_IMAGE_TAG;
const DISPLAY_CANDIDATE_KIND_ATTR = 'data-forum-display-candidate-kind';
export const ORIGINAL_IMAGE_SOURCE_ATTR = 'data-forum-original-src';
// Site parsers mark recognized expression images after sanitization strips any supplied marker.
export const FORUM_BOUNDED_INLINE_IMAGE_ATTRIBUTE = 'data-forum-bounded-inline-image';
export const FORUM_FLOW_IMAGE_CONTEXT_ATTRIBUTE = 'data-forum-flow-image-context';
export const FORUM_FLOW_BEFORE = 'data-forum-flow-before';
export const FORUM_FLOW_AFTER = 'data-forum-flow-after';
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

export const STICKER_JOIN_ATTR = 'data-forum-sticker-join';
export const STICKER_SPACE_ATTR = 'data-forum-sticker-space';
const STICKER_ROW_ATTR = 'data-forum-sticker-row';
const STICKER_ROW_PATTERN = new RegExp(`(^|\\s)${STICKER_ROW_ATTR}\\s*=`, 'i');
const LEGACY_INLINE_SIZED_IMAGE_ATTRIBUTE = 'data-forum-inline-sized';
const INLINE_STICKER_MAX_SIZE = 64;
const FORUM_STICKER_MEDIA_PATTERN = new RegExp(`<(?:img|${FORUM_STICKER_TAG}|${FORUM_VIDEO_STICKER_TAG})\\b`, 'i');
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

export type ForumImageUrlResolver = (value: string) => ForumImageUrlAnalysis;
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

export function createForumImageUrlResolver(): ForumImageUrlResolver {
  const analyses = new Map<string, ForumImageUrlAnalysis>();
  return (value) => {
    if (!value) return EMPTY_FORUM_IMAGE_URL_ANALYSIS;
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
  readonly kind: 'body' | 'inline' | 'emoji' | 'sticker';
  readonly lightboxHref: string;
};

function collectForumContentMediaIndex(
  root: ParsedForumImageNode,
  resolveImageUrl: ForumImageUrlResolver,
  resolveNodeAttributes: ForumImageNodeAttributeResolver
) {
  const index = {
    divsByAside: new Map<ParsedForumImageNode, ParsedForumImageNode[]>(),
    explicitImages: new Set<ParsedForumImageNode>(),
    flowImagesByContainer: new Map<ParsedForumImageNode, Set<ParsedForumImageNode>>(),
    images: [] as IndexedForumImage[],
    quoteAsides: [] as ParsedForumImageNode[],
    stickerParagraphs: new Set<ParsedForumImageNode>()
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
    const tagName = nodeTagName(element);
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
      // Both the rendered label and the selection tape read this normalized node.
      if (
        (kind === 'emoji' || kind === 'sticker') &&
        !forumImageAttributeValue(attributes, 'alt') &&
        !forumImageAttributeValue(attributes, 'title')
      ) {
        attributes.alt = DEFAULT_FORUM_EXPRESSION_LABEL;
        setHtmlElementAttribute(element, 'alt', attributes.alt);
      }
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
    // Text is inspected when deciding if a flow image stands alone, not while indexing media.
    if (!childCount || (childCount === 1 && children[0] instanceof TextNode)) continue;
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
      const child = children[index];
      if (!(child instanceof TextNode)) pending.push({ node: child, context: nextContext });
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
    const tagName = nodeTagName(element);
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

function normalizeBlockImageFlow(root: ForumContentMediaRoot) {
  const changes = createForumElementReplacements();
  const breaks: HTMLElement[] = [];
  type FlowPosition = 'block' | 'text' | 'paragraph' | HTMLElement;
  let previous: FlowPosition = 'block';
  const advance = (next: FlowPosition, openingParagraph?: HTMLElement) => {
    const afterImage = previous instanceof HTMLElement ? previous : undefined;
    const beforeImage = next instanceof HTMLElement;
    // Record neighbours while the source is intact. A list row can end between any two images.
    if (afterImage && beforeImage) setHtmlElementAttribute(afterImage, FORUM_FLOW_AFTER, 'image');
    if (afterImage && openingParagraph) setHtmlElementAttribute(afterImage, FORUM_FLOW_AFTER, 'p');
    if (previous === 'paragraph' && beforeImage) setHtmlElementAttribute(next, FORUM_FLOW_BEFORE, 'p');
    if (previous === 'text' && openingParagraph) setHtmlElementAttribute(openingParagraph, FORUM_FLOW_BEFORE, 'text');
    if ((afterImage && breaks.length) || (previous !== 'text' && beforeImage && breaks.length > 1)) {
      // A block image already ends its line. At the start of a paragraph all breaks are intentional.
      if (afterImage) changes.replace(breaks[0], []);
      // RenderHTML suppresses runs of breaks with no text. Give each blank line its inherited height.
      for (let i = afterImage ? 1 : 0; i < breaks.length; i++) {
        const line = new HTMLElement(FORUM_INLINE_MEDIA_LINE_TAG, {});
        line.set_content(new HTMLElement('br', {}));
        changes.replace(breaks[i], [line]);
      }
    }
    breaks.length = 0;
    previous = next;
  };
  // Inline formatting is transparent. Each block closes the inner run before the next sibling.
  const pending: (Node | 'block' | 'paragraph')[] = [root];
  while (pending.length) {
    const node = pending.pop();
    if (!(node instanceof HTMLElement)) {
      if (typeof node === 'string') advance(node);
      else if (node instanceof TextNode && /[^\t\n\f\r ]/.test(node.rawText)) advance('text');
      continue;
    }
    const tag = nodeTagName(node);
    if (tag === 'br' && !node.rawAttrs.trim() && !node.childNodes.length) {
      breaks.push(node);
      continue;
    }
    const image =
      tag === 'img' ? node : /(^|\s)lightbox(?:-wrapper)?(\s|$)/i.test(node.classNames) && node.querySelector('img');
    if (image) {
      advance(image);
      continue;
    }
    if (tag === 'p' && !node.childNodes.length) continue;
    if (tag === 'pre' || tag === 'code' || tag.startsWith('forum-') || !node.childNodes.length) {
      advance('text');
      continue;
    }
    if (FORUM_CONTENT_BLOCK_TAGS.has(tag) || tag === 'td' || tag === 'th') {
      advance('block', tag === 'p' ? node : undefined);
      pending.push(tag === 'p' ? 'paragraph' : 'block');
    }
    for (let i = node.childNodes.length - 1; i >= 0; i--) pending.push(node.childNodes[i]);
  }
  advance('block');
  changes.applyAll();
}

export function normalizeForumContentMediaNodes(
  root: ForumContentMediaRoot,
  resolveImageUrl = createForumImageUrlResolver()
) {
  const resolveNodeAttributes = createForumImageNodeAttributeResolver();
  const { images, divsByAside, explicitImages, flowImagesByContainer, quoteAsides, stickerParagraphs } =
    collectForumContentMediaIndex(root as ParsedForumImageNode, resolveImageUrl, resolveNodeAttributes);
  for (const [container, candidates] of flowImagesByContainer) {
    markStandaloneForumFlowImages(container, candidates, resolveNodeAttributes);
  }
  const previewImages = upgradeBlockImageSources(images, resolveImageUrl);
  flowQuoteTitleAvatars(quoteAsides, divsByAside, explicitImages, resolveNodeAttributes);
  const stickers: IndexedForumImage[] = [];
  for (const image of images) {
    if (explicitImages.has(image.node)) continue;
    if (image.attributes[FORUM_FLOW_IMAGE_CONTEXT_ATTRIBUTE] === 'standalone') continue;
    if (image.kind === 'sticker') stickers.push(image);
    else flowForumImageNode(image.node, image.attributes);
  }
  upgradeForumStickerParagraphs(
    root,
    [...stickerParagraphs].filter((node) => node instanceof HTMLElement),
    (image) => flowForumImageNode(image, resolveNodeAttributes(image))
  );
  for (const sticker of stickers) flowForumImageNode(sticker.node, sticker.attributes);
  if (images.length) normalizeBlockImageFlow(root);
  return { previewImages };
}

export function normalizeForumStickerMediaHtml(html: string) {
  if (!FORUM_STICKER_MEDIA_PATTERN.test(html)) return html;
  if (!/<p\b/i.test(html)) return html;
  try {
    const root = parseHtml(html);
    return upgradeForumStickerParagraphs(root, root.querySelectorAll('p')) ? root.toString() : html;
  } catch {
    return html;
  }
}

export function forumImageAttributeValue(attributes: Record<string, string | undefined>, name: string) {
  const value = attributes[name] || attributes[name.toLowerCase()];
  return value ? String(value).trim() : '';
}

const DEFAULT_FORUM_EXPRESSION_LABEL = '表情';

export function forumExpressionLabel(alt?: string, title?: string) {
  return alt?.trim() || title?.trim() || DEFAULT_FORUM_EXPRESSION_LABEL;
}

export function parseForumImageDimension(value: string) {
  if (!value) return 0;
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
    return 'emoji';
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
    return 'emoji';
  return 'body';
}

// Only run on sanitized Yaohuo HTML, after untrusted layout flags have been removed.
export function markYaohuoFaceImages(root: HTMLElement) {
  for (const image of root.querySelectorAll('img')) {
    const src = image.getAttribute('src');
    if (src && isYaohuoExpressionImage(src)) image.setAttribute(FORUM_BOUNDED_INLINE_IMAGE_ATTRIBUTE, 'true');
  }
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
    const descriptor = forumImagePreviewDescriptorFromAttributes(attributes, lightboxHref, undefined, displaySource);
    if (descriptor) descriptors.push(descriptor);
  }
  return descriptors;
}

function descriptorUrl(value: string, resolve?: ForumImageUrlResolver) {
  return resolve ? resolve(value).normalized : normalizeForumImageUrl(value);
}

export function forumImagePreviewDescriptorFromAttributes(
  attributes: Record<string, string | undefined>,
  lightboxOriginal = '',
  resolve?: ForumImageUrlResolver,
  fallbackSource = fallbackForumBodyImageSource(attributes, resolve)
): ForumImagePreviewDescriptor | null {
  const source = descriptorUrl(fallbackSource?.uri || forumImageAttributeValue(attributes, 'src'), resolve);
  const sourceSet = forumImageAttributeValue(attributes, 'srcset');
  const dataSource = descriptorUrl(forumImageAttributeValue(attributes, 'data-src'), resolve);
  const dataOriginal = descriptorUrl(forumImageAttributeValue(attributes, 'data-original'), resolve);
  const originalSource = descriptorUrl(forumImageAttributeValue(attributes, ORIGINAL_IMAGE_SOURCE_ATTR), resolve);
  const normalizedLightboxOriginal = descriptorUrl(lightboxOriginal, resolve);
  const alt = forumImageAttributeValue(attributes, 'alt');
  const width = forumImageAttributeValue(attributes, 'width');
  const height = forumImageAttributeValue(attributes, 'height');
  const referrerPolicy = normalizeMediaReferrerPolicy(forumImageAttributeValue(attributes, 'referrerpolicy'));
  if (!source && !sourceSet && !dataSource && !dataOriginal && !originalSource && !normalizedLightboxOriginal) {
    return null;
  }
  const descriptor: { -readonly [K in keyof ForumImagePreviewDescriptor]: ForumImagePreviewDescriptor[K] } = { source };
  if (alt) descriptor.alt = alt;
  if (sourceSet) descriptor.sourceSet = sourceSet;
  if (dataSource) descriptor.dataSource = dataSource;
  if (dataOriginal) descriptor.dataOriginal = dataOriginal;
  if (originalSource) descriptor.originalSource = originalSource;
  if (normalizedLightboxOriginal) descriptor.lightboxOriginal = normalizedLightboxOriginal;
  if (width) descriptor.width = width;
  if (height) descriptor.height = height;
  if (referrerPolicy) descriptor.referrerPolicy = referrerPolicy;
  return descriptor;
}

export function fallbackForumBodyImageSource(
  attributes: Record<string, string | undefined>,
  resolveImageUrl: ForumImageUrlResolver = analyzeForumImageUrl
) {
  const src = resolveImageUrl(forumImageAttributeValue(attributes, 'src'));
  if (src.allowed && !src.placeholder) {
    const kind = forumImageAttributeValue(attributes, DISPLAY_CANDIDATE_KIND_ATTR);
    if (
      (kind === 'data-src' || kind === 'data-original') &&
      resolveImageUrl(forumImageAttributeValue(attributes, kind)).normalized === src.normalized
    )
      return { uri: src.normalized, candidateKind: kind } as const;
    return { uri: src.normalized, candidateKind: 'src' } as const;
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
  const allowed = (value: string) => {
    const candidate = resolveImageUrl(value);
    return candidate.allowed && !candidate.placeholder ? candidate.normalized : '';
  };
  const fromAttribute = (name: string) => allowed(String(attributes[name] || '').trim());
  const explicit = allowed(linkedUrl) || fromAttribute(ORIGINAL_IMAGE_SOURCE_ATTR) || fromAttribute('data-original');
  if (explicit) return explicit;
  const srcset = forumImageAttributeValue(attributes, 'srcset');
  if (srcset) {
    const best = bestSrcsetImageUrlFromCandidates(parseSrcsetCandidates(srcset), (url) => !!allowed(url));
    if (best) return allowed(best);
  }
  return fromAttribute('data-src') || fromAttribute('src');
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
  // A URL ends at ASCII whitespace. Only its trailing commas separate candidates.
  const urls = /[^,\t\n\f\r ][^\t\n\f\r ]*/g;
  for (let match = urls.exec(input); match; match = urls.exec(input)) {
    const url = match[0];
    let end = url.length;
    while (url[end - 1] === ',') end--;
    if (end < url.length) {
      candidates.push(url.slice(0, end));
      continue;
    }
    const start = urls.lastIndex;
    let index = start;
    while (index < input.length && input[index] !== ',') {
      if (input[index++] !== '(') continue;
      const close = input.indexOf(')', index);
      index = close < 0 ? input.length : close + 1;
    }
    const descriptor = input.slice(start, index).trim();
    candidates.push(descriptor ? url + ' ' + descriptor : url);
    urls.lastIndex = index;
  }
  return candidates;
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
          if (!child || nodeTagName(child) !== 'img') return;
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
    if (!FORUM_STICKER_MEDIA_PATTERN.test(html)) return;
    // Topic text already has native inline images, including selection and soft wrapping.
    // Only the standalone message renderer needs a separate layout for mixed sticker lines.
    const replacement = stickerRowHtmlFromParagraph(
      paragraph,
      flowRemainingSticker ? undefined : inlineStickerMediaLineHtml
    );
    if (replacement) {
      changed = true;
      const replacements = forumElementReplacementNodes(paragraph, replacement.html);
      if (replacement.keepParagraph) paragraph.set_content(replacements);
      if (flowRemainingSticker) {
        for (const container of replacement.keepParagraph ? [paragraph] : replacements) {
          if (!(container instanceof HTMLElement)) continue;
          for (const image of container.querySelectorAll('img')) {
            if (isForumStickerImage(htmlElementAttributes(image))) flowRemainingSticker(image);
          }
        }
      }
      if (!replacement.keepParagraph) return replacements;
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

type StickerPart = { kind: 'inline' | 'large' | 'break' | 'block'; html: string };

function appendStickerPart(parts: StickerPart[], part: StickerPart) {
  const previous = parts.at(-1);
  if ((part.kind === 'inline' || part.kind === 'large') && previous?.kind === part.kind) {
    previous.html += (part.kind === 'large' ? ' ' : '') + part.html;
  } else parts.push(part);
}

function isStickerIndentation(html: string) {
  // Formatting around indentation must not count as a text neighbour across a line break.
  // Keep images and other inline objects even when they have no text.
  if (!html.startsWith('<') && !html.startsWith('&')) return false;
  const content = transformHtmlSegments(html, decodeHtmlEntities, (tag) =>
    /^<\/?(?:a|b|strong|i|em|u|s|del|ins|mark|small|span|font|sub|sup)(?=[\s/>])/i.test(tag) ? '' : tag
  );
  return !/[^ \t\r\n\f]/.test(content);
}

function stickerRowHtmlFromParagraph(paragraph: HTMLElement, wrapMixedLine?: (html: string) => string) {
  const output: string[] = [];
  const lines: string[] = [];
  let previousText = false;
  let line: StickerPart[] = [];
  let changed = false;
  const endParagraph = () => {
    if (lines.length) output.push(`<p>${lines.join('')}</p>`);
    lines.length = 0;
    previousText = false;
  };
  const appendRow = (html: string, join: 'before' | 'after' | 'both' | '' = '') => {
    changed = true;
    // A sticker row occupies a line inside the topic paragraph. It must not turn the
    // author's other line breaks into paragraph margins or discard the paragraph style.
    // Large stickers wrap visually. Keep their original neighbours for text selection.
    const attributes = join && !wrapMixedLine ? ` ${STICKER_JOIN_ATTR}="${join}"` : '';
    const row = `<${FORUM_STICKER_ROW_TAG}${attributes}>${stickerRowMediaHtml(html)}</${FORUM_STICKER_ROW_TAG}>`;
    if (wrapMixedLine) {
      endParagraph();
      output.push(row);
    } else {
      lines.push(row);
      previousText = false;
    }
  };
  const appendText = (piece: string) => {
    const formatted = wrapMixedLine?.(piece);
    const inlineHtml =
      formatted || inlineMixedStickerMediaHtml(piece, wrapMixedLine ? FORUM_STICKER_TAG : INLINE_FORUM_IMAGE_TAG);
    if (inlineHtml !== piece) changed = true;
    if (!formatted && previousText) lines.push('<br>');
    lines.push(inlineHtml);
    previousText = !formatted;
  };
  const flush = (atBreak = false) => {
    const parts = line;
    line = [];
    const piece = parts.map((part) => part.html).join('');
    if (!piece) {
      if (atBreak) lines.push(`<${FORUM_INLINE_MEDIA_LINE_TAG}><br></${FORUM_INLINE_MEDIA_LINE_TAG}>`);
      previousText = false;
      return;
    }
    if (isStickerMediaOnlyHtml(piece)) return appendRow(piece);
    for (const [index, part] of parts.entries()) {
      if (part.kind === 'large') {
        const join = parts.length === 1 ? '' : index === 0 ? 'after' : index === parts.length - 1 ? 'before' : 'both';
        appendRow(part.html, join);
      } else appendText(part.html);
    }
  };
  for (const part of stickerParagraphParts(paragraph, !wrapMixedLine)) {
    if (part.kind === 'break' || part.kind === 'block') {
      flush(part.kind === 'break');
      if (part.kind === 'block') {
        endParagraph();
        output.push(part.html);
      }
    } else {
      // Trim only collapsible HTML whitespace. NBSP and ideographic spaces belong to the text.
      const html = part.html.replace(/^[ \t\r\n\f]+|([^ \t\r\n\f])[ \t\r\n\f]+$/g, '$1');
      if (html && (part.kind !== 'inline' || !isStickerIndentation(html))) appendStickerPart(line, { ...part, html });
    }
  }
  flush();
  if (!changed) return;
  if (!output.length) return { html: lines.join(''), keepParagraph: true };
  endParagraph();
  return { html: output.join(''), keepParagraph: false };
}

// Whitespace at the visual edges is trimmed. Carry it on the attachment so selection
// can restore it even if the row is split across several native views.
function markStickerSpaces(paragraph: HTMLElement, stickers: ReadonlyMap<Node, 'large' | 'inline'>) {
  const pending = paragraph.childNodes.slice().reverse();
  let previous: HTMLElement | 'text' | undefined;
  let space = false;
  const append = (next: HTMLElement | 'text') => {
    if (space && previous) {
      // Small stickers flow with text, but on their own line they become separate attachments too.
      if (next !== 'text' && stickers.get(next) === 'large') next.setAttribute(STICKER_SPACE_ATTR, 'before');
      else if (previous !== 'text' && (next !== 'text' || stickers.get(previous) === 'large')) {
        previous.setAttribute(STICKER_SPACE_ATTR, previous.hasAttribute(STICKER_SPACE_ATTR) ? 'both' : 'after');
      }
    }
    previous = next;
    space = false;
  };
  while (pending.length) {
    const node = pending.pop()!;
    if (node instanceof TextNode) {
      const text = node.text;
      space ||= /^[ \t\r\n\f]/.test(text);
      if (/[^ \t\r\n\f]/.test(text)) {
        append('text');
        space = /[ \t\r\n\f]$/.test(text);
      }
    } else if (node instanceof HTMLElement) {
      const tag = nodeTagName(node);
      if (tag === 'br' || blockMediaTags.has(tag)) {
        previous = undefined;
        space = false;
      } else if (stickers.has(node)) append(node);
      else if (tag === 'img' || tag === INLINE_FORUM_IMAGE_TAG || tag === FORUM_VIDEO_STICKER_TAG) append('text');
      else for (let i = node.childNodes.length - 1; i >= 0; i--) pending.push(node.childNodes[i]);
    }
  }
}

function stickerParagraphParts(paragraph: HTMLElement, preserveSelection: boolean) {
  const stickers = new Map<Node, 'large' | 'inline'>();
  const containers = new Set<HTMLElement>();
  // A break inside emphasis or a link has the same meaning as a direct child of the paragraph.
  for (const node of paragraph.querySelectorAll(`br, img, ${FORUM_VIDEO_STICKER_TAG}`)) {
    const tag = nodeTagName(node);
    if (tag !== 'br') {
      const attributes = htmlElementAttributes(node);
      if (tag !== FORUM_VIDEO_STICKER_TAG && !isForumStickerImage(attributes)) continue;
      const kind = stickerDimension(attributes) > INLINE_STICKER_MAX_SIZE ? 'large' : 'inline';
      stickers.set(node, kind);
      if (kind === 'inline') continue;
    }
    for (
      let parent = node.parentNode;
      parent && parent !== paragraph && !containers.has(parent);
      parent = parent.parentNode
    )
      containers.add(parent);
  }
  if (preserveSelection && stickers.size) markStickerSpaces(paragraph, stickers);
  // Media splitting runs before the content planner bounds the document depth.
  type Frame = { children: readonly Node[]; next: number; parts: StickerPart[]; wrapper?: HTMLElement };
  const root: Frame = { children: paragraph.childNodes, next: 0, parts: [] };
  const stack = [root];
  while (stack.length) {
    const frame = stack[stack.length - 1]!;
    const child = frame.children[frame.next++];
    if (!child) {
      stack.pop();
      if (!frame.wrapper) break;
      const { rawTagName: tag, rawAttrs } = frame.wrapper;
      const start = escapeQuotedHtmlTagDelimiters(`<${tag}${rawAttrs ? ' ' + rawAttrs : ''}>`);
      const parent = stack[stack.length - 1]!;
      for (const piece of frame.parts) {
        if (piece.kind !== 'break') piece.html = start + piece.html + `</${tag}>`;
        appendStickerPart(parent.parts, piece);
      }
    } else if (nodeTagName(child) === 'br') {
      frame.parts.push({ kind: 'break', html: '' });
    } else if (frame === root && blockMediaTags.has(nodeTagName(child))) {
      frame.parts.push({ kind: 'block', html: child.toString() });
    } else if (child instanceof HTMLElement && containers.has(child)) {
      stack.push({ children: child.childNodes, next: 0, parts: [], wrapper: child });
    } else {
      appendStickerPart(frame.parts, {
        kind: stickers.get(child) ?? 'inline',
        html: escapeQuotedHtmlTagDelimiters(child.toString())
      });
    }
  }
  return root.parts;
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
  const rest = html
    .replace(FORUM_VIDEO_STICKER_ELEMENT_PATTERN, ' ')
    .replace(/<img\b([^>]*)>/gi, (match, attributesText: string) =>
      isForumStickerImage(forumImageAttributesFromText(attributesText)) ? ' ' : match
    );
  return rest !== html && !FORUM_STICKER_MEDIA_PATTERN.test(rest) && !textContentFromHtml(rest).trim();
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
  const label = escapedMediaLabel(attributes, DEFAULT_FORUM_EXPRESSION_LABEL);
  return `<${FORUM_STICKER_TAG}${attributesText ? ` ${attributesText}` : ''}>${label}</${FORUM_STICKER_TAG}>`;
}

function inlineMixedStickerMediaHtml(html: string, tag: typeof FORUM_STICKER_TAG | typeof INLINE_FORUM_IMAGE_TAG) {
  return html.replace(FORUM_VIDEO_STICKER_ELEMENT_PATTERN, (match, attributesText: string) => {
    const attributes = forumImageAttributesFromText(attributesText);
    const fallbackSrc = forumImageAttributeValue(attributes, 'data-fallback-src');
    if (!fallbackSrc) return match;
    const label = escapedMediaLabel(attributes, DEFAULT_FORUM_EXPRESSION_LABEL);
    return `<${tag} ${stickerFallbackAttributesText(attributes, fallbackSrc)}>${label}</${tag}>`;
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

export function activeForumImagePreviewUrl(normalized?: string) {
  if (!normalized) return undefined;
  const { allowed, inline } = analyzeNormalizedForumImageUrl(normalized);
  return allowed && !inline ? normalized : undefined;
}

export function isInlineForumImageUrl(url: string) {
  return analyzeForumImageUrl(url).inline;
}
