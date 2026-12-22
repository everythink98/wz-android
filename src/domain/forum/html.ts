import { decodeHTMLAttribute } from 'entities';
import { DecodingMode, EntityDecoder, htmlDecodeTree } from 'entities/decode';
import { parse, HTMLElement, TextNode, type Node } from 'node-html-parser';
import {
  FORUM_AUDIO_TAG,
  FORUM_LINK_CARD_TAG,
  FORUM_MATH_BLOCK_TAG,
  FORUM_MATH_INLINE_TAG,
  FORUM_TERMINAL_REPORT_TAG,
  FORUM_TERMINAL_TAB_TAG,
  FORUM_VIDEO_STICKER_TAG,
  FORUM_VIDEO_TAG
} from './contentTags';
import { canonicalForumMarkupTag, htmlTagAttribute, transformHtmlSegments } from './htmlSegments';

export {
  FORUM_AUDIO_TAG,
  FORUM_LINK_CARD_TAG,
  FORUM_MATH_BLOCK_TAG,
  FORUM_MATH_INLINE_TAG,
  FORUM_TERMINAL_REPORT_TAG,
  FORUM_TERMINAL_TAB_TAG,
  FORUM_VIDEO_STICKER_TAG,
  FORUM_VIDEO_TAG
};

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

export function recordText(record: Record<string, unknown>, ...keys: string[]) {
  for (const key of keys) {
    const value = record[key];
    if ((typeof value === 'string' || typeof value === 'number') && String(value).trim()) return String(value).trim();
  }
  return '';
}

export function absoluteUrl(value: unknown, baseUrl: string) {
  const text = String(value || '').trim();
  if (!text) {
    return undefined;
  }
  try {
    return new URL(text, baseUrl).toString();
  } catch {
    return undefined;
  }
}

export function usernameFromForumAvatarUrl(value: string) {
  const clean = value.trim();
  const match =
    clean.match(/(?:^|\/)user_avatar\/(?:[^/?#]+\/)?([^/?#]+)\/\d+(?:\/|$)/i) ||
    clean.match(/(?:^|\/)letter_avatar\/([^/?#]+)\/\d+(?:\/|$)/i);
  if (!match) return '';
  try {
    return decodeURIComponent(match[1]).trim();
  } catch {
    return match[1].trim();
  }
}

export function toIsoString(value: unknown, defaultTimezone = '') {
  let time: number;
  if (typeof value === 'number') {
    time = value > 10_000_000_000 ? value : value * 1000;
  } else if (typeof value === 'string' && value) {
    const text = value.trim();
    const normalized =
      text[10] === 'T'
        ? text.length === 19 && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(text)
          ? `${text}Z`
          : text
        : text.replace(
            /^(\d{4})[/-](\d{1,2})[/-](\d{1,2})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([+-]\d{2}:?\d{2})?$/,
            (_match, year, month, day, hour, minute, second = '', zone = '') =>
              `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}T${hour.padStart(2, '0')}:${minute}${second ? `:${second}` : ''}${zone || defaultTimezone}`
          );
    time = Date.parse(normalized);
  } else return '';
  const date = new Date(time);
  return Number.isNaN(date.getTime()) ? '' : date.toISOString();
}

export function decodeHtmlAttribute(value: unknown) {
  const text = String(value || '');
  if (!text.includes('&')) return text;
  return decodeHTMLAttribute(text);
}

type HtmlTextSegmentKind = 'text' | 'decoded-reference' | 'literal-reference';

export function visitDecodedHtmlText(
  source: string,
  visit: (text: string, start: number, end: number, kind: HtmlTextSegmentKind) => void
) {
  let amp = source.indexOf('&');
  let literalStart = 0;
  if (amp >= 0) {
    const completeName = /[A-Za-z][A-Za-z0-9]*;/y;
    let decodedReference = '';
    const decoder = new EntityDecoder(htmlDecodeTree, (codePoint) => {
      decodedReference += String.fromCodePoint(codePoint);
    });
    while (amp >= 0) {
      completeName.lastIndex = amp + 1;
      const named = completeName.test(source);
      decodedReference = '';
      // A complete name must match in full, while legacy semicolonless references remain valid.
      decoder.startEntity(named ? DecodingMode.Strict : DecodingMode.Legacy);
      const consumed = decoder.write(source, amp + 1);
      const referenceEnd = consumed < 0 ? amp + decoder.end() : amp + consumed;
      if (referenceEnd > amp || named) {
        if (literalStart < amp) visit(source.slice(literalStart, amp), literalStart, amp, 'text');
        if (referenceEnd > amp) {
          visit(decodedReference, amp, referenceEnd, 'decoded-reference');
          literalStart = referenceEnd;
        } else {
          literalStart = completeName.lastIndex;
          visit(source.slice(amp, literalStart), amp, literalStart, 'literal-reference');
        }
        amp = source.indexOf('&', literalStart);
      } else {
        amp = source.indexOf('&', amp + 1);
      }
    }
  }
  if (literalStart < source.length) visit(source.slice(literalStart), literalStart, source.length, 'text');
}

export function decodeHtmlEntities(value: unknown) {
  const text = String(value || '');
  if (!text.includes('&')) return text;
  let decoded = '';
  visitDecodedHtmlText(text, (part) => {
    decoded += part;
  });
  return decoded;
}

interface HtmlAttributeReadableNode {
  attributes?: Record<string, string | undefined>;
  rawAttrs?: unknown;
  rawAttributes?: Record<string, string | null | undefined>;
  getAttribute?: (name: string) => string | undefined;
}

interface HtmlAttributeWritableNode extends HtmlAttributeReadableNode {
  setAttribute?: (name: string, value: string) => void;
}

export function htmlElementAttribute(
  node: HtmlAttributeReadableNode | null | undefined,
  name: string
): string | undefined {
  if (!node) return undefined;
  if (node.rawAttrs === '') return undefined;
  const target = name.toLowerCase();
  const rawAttributes = node.rawAttributes;
  if (rawAttributes) {
    for (const key in rawAttributes) {
      if (!Object.prototype.hasOwnProperty.call(rawAttributes, key)) continue;
      if (key === target || key.toLowerCase() === target) {
        const rawValue = rawAttributes[key];
        return rawValue === null || rawValue === undefined ? '' : decodeHtmlAttribute(rawValue);
      }
    }
    return undefined;
  }
  const attributes = node.attributes;
  if (attributes) {
    if (Object.prototype.hasOwnProperty.call(attributes, name)) {
      const value = attributes[name];
      return value === undefined ? undefined : String(value);
    }
    for (const key in attributes) {
      if (!Object.prototype.hasOwnProperty.call(attributes, key)) continue;
      if (key === target || key.toLowerCase() === target) {
        const value = attributes[key];
        return value === undefined ? undefined : String(value);
      }
    }
  }
  return node.getAttribute?.(name);
}

export function htmlElementAttributes(
  node: HtmlAttributeReadableNode | null | undefined
): Record<string, string | undefined> {
  if (!node) return {};
  if (node.rawAttrs === '') return {};
  const rawAttributes = node.rawAttributes;
  if (rawAttributes) {
    const result: Record<string, string | undefined> = {};
    for (const key in rawAttributes) {
      if (!Object.prototype.hasOwnProperty.call(rawAttributes, key)) continue;
      const lower = key.toLowerCase();
      if (!(lower in result)) {
        const rawValue = rawAttributes[key];
        result[lower] = rawValue === null || rawValue === undefined ? '' : decodeHtmlAttribute(rawValue);
      }
    }
    return result;
  }
  return node.attributes ? { ...node.attributes } : {};
}

export function setHtmlElementAttribute(
  node: HtmlAttributeWritableNode | null | undefined,
  name: string,
  value: string
) {
  if (!node) return;
  const stringValue = String(value);
  if (typeof node.setAttribute === 'function') {
    const usesRawAttributes = node.rawAttrs !== undefined || Boolean(node.rawAttributes);
    node.setAttribute(name, usesRawAttributes ? escapeHtmlAttribute(stringValue) : stringValue);
    return;
  }
  if (node.attributes) {
    node.attributes[name] = stringValue;
  }
}

export function escapeHtmlText(value: unknown) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function escapeHtmlAttribute(value: unknown) {
  return escapeHtmlText(value).replace(/"/g, '&quot;');
}

export function escapeHtmlFully(value: unknown) {
  return escapeHtmlAttribute(value).replace(/'/g, '&#39;');
}

function escapeLiteralHtmlLessThan(text: string) {
  return text.replace(/</g, '&lt;');
}

function preserveForumHtmlText(text: string) {
  if (!text.includes('&')) return escapeLiteralHtmlLessThan(text);
  let html = '';
  visitDecodedHtmlText(text, (part, start, end, kind) => {
    if (kind === 'literal-reference') html += escapeHtmlText(part);
    else if (kind === 'decoded-reference') html += text.slice(start, end);
    else html += escapeLiteralHtmlLessThan(part);
  });
  return html;
}

function preserveHtmlTagAttributes(tag: string, trailingUnquotedValueStart?: number) {
  if (/^<\/?[a-z][a-z\d:-]*\/?>$/.test(tag)) return tag;
  if (/^<\/[a-z][\w:-]*[\t\n\f\r ]*>$/i.test(tag)) return tag.toLowerCase().replace(/[\t\n\f\r ]+>$/, '>');
  tag = tag.replace(/^<[a-z][\w:-]*/i, (opening) => opening.toLowerCase());
  if (trailingUnquotedValueStart !== undefined) {
    // The DOM parser treats the last slash as a self-closing delimiter even inside an unquoted value.
    const opening = tag.slice(0, trailingUnquotedValueStart).replace(/>/g, '&gt;');
    return `${opening}"${tag.slice(trailingUnquotedValueStart, -1)}">`;
  }
  if (tag.startsWith('<!--') || tag.startsWith('</') || tag.indexOf('>') === tag.length - 1) return tag;
  return `${tag.slice(0, -1).replace(/>/g, '&gt;')}>`;
}

export function escapeQuotedHtmlTagDelimiters(value: unknown, { stripReplyReferences = false } = {}) {
  return transformHtmlSegments(
    String(value || ''),
    preserveForumHtmlText,
    (tag, valueStart) =>
      stripReplyReferences && /^<\/?forum-reply-reference(?=[\s/>])/i.test(tag)
        ? ''
        : preserveHtmlTagAttributes(tag, valueStart),
    escapeLiteralHtmlLessThan
  );
}

export function normalizeForumMarkupForSanitization(value: unknown) {
  return transformHtmlSegments(String(value || ''), preserveForumHtmlText, canonicalForumMarkupTag, () => '');
}

const HTML_TEXT_BLOCK_BOUNDARY =
  /^(?:address|article|aside|blockquote|br|caption|dd|details|dialog|div|dl|dt|fieldset|figcaption|figure|footer|form|h[1-6]|header|hgroup|hr|li|main|nav|ol|p|pre|section|summary|table|tbody|td|tfoot|th|thead|tr|ul)$/;

export function textContentFromHtml(
  value: unknown,
  options?: { includeImageAlt?: boolean; preserveInlineText?: boolean }
) {
  const includeImageAlt = options?.includeImageAlt === true;
  const preserveInlineText = options?.preserveInlineText === true;
  const inlineSeparator = preserveInlineText ? '' : ' ';
  return transformHtmlSegments(
    String(value || ''),
    decodeHtmlEntities,
    (tag) => {
      if (!includeImageAlt && !preserveInlineText) return ' ';
      const tagMatch = tag.match(/^<(\/?)([A-Za-z][A-Za-z0-9:-]*)/);
      if (!tagMatch) return inlineSeparator;
      const closing = tagMatch[1] === '/';
      const name = tagMatch[2].toLowerCase();
      if (includeImageAlt && !closing && name === 'img') {
        const alt = htmlTagAttribute(tag, 'alt');
        return alt !== undefined ? decodeHtmlAttribute(alt) : inlineSeparator;
      }
      return preserveInlineText && !HTML_TEXT_BLOCK_BOUNDARY.test(name) ? '' : ' ';
    },
    () => ''
  )
    .replace(/\s+/g, ' ')
    .trim();
}

function truncateExcerpt(text: string, maxLength: number) {
  return text.length > maxLength ? `${text.slice(0, maxLength).trim()}...` : text;
}

export function textExcerptFromPlainText(value: unknown, maxLength = 120) {
  return truncateExcerpt(
    String(value ?? '')
      .replace(/\s+/g, ' ')
      .trim(),
    maxLength
  );
}

export function textExcerpt(value: unknown, maxLength = 120) {
  return truncateExcerpt(textContentFromHtml(value), maxLength);
}

const HTML_BLOCK_TEXT_ELEMENTS = {
  script: true,
  noscript: true,
  style: true
};

const interactiveBlockTextElements = { ...HTML_BLOCK_TEXT_ELEMENTS, textarea: true };
const interactiveBlockTags = new Set(Object.keys(interactiveBlockTextElements));
const sourceBlockTextElements = { ...interactiveBlockTextElements, pre: true };
const sourceBlockTags = new Set(Object.keys(sourceBlockTextElements));
const contentBlockTags = new Set(Object.keys(HTML_BLOCK_TEXT_ELEMENTS));

function parseForumDocument(
  value: unknown,
  blockTextElements: Record<string, boolean>,
  blockTags: ReadonlySet<string>
) {
  const input = String(value || '');
  // Most source pages already use the exact tag spellings expected by the parser.
  if (!/<\/?[A-Za-z\d:-]*[A-Z]|<\/(?:pre|textarea|noscript|script|style)[\t\n\f\r ]+>/.test(input))
    return parse(input, { blockTextElements });
  const shifts: { at: number; removed: number }[] = [];
  let removed = 0;
  const unchanged = (part: string) => part;
  const normalized = transformHtmlSegments(
    input,
    unchanged,
    (tag, _raw, offset) => {
      const name = /^<(\/?)([A-Za-z][\w:-]*)/.exec(tag);
      if (!name) return tag;
      const lower = name[2].toLowerCase();
      const result =
        name[1] && blockTags.has(lower) ? `</${lower}>` : `<${name[1]}${lower}${tag.slice(name[0].length)}`;
      // Raw text closes only on an exact end tag in node-html-parser. Preserve original offsets for source slicing.
      if (result.length !== tag.length) {
        removed += tag.length - result.length;
        shifts.push({ at: offset + tag.length - removed, removed });
      }
      return result;
    },
    unchanged,
    blockTags
  );
  const root = parse(normalized, { blockTextElements });
  if (!shifts.length) return root;
  const originalOffset = (offset: number) => {
    let lo = 0,
      hi = shifts.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (shifts[mid].at <= offset) lo = mid + 1;
      else hi = mid;
    }
    return offset + (lo ? shifts[lo - 1].removed : 0);
  };
  const pending: Node[] = [root];
  while (pending.length) {
    const node = pending.pop()!;
    node.range = [originalOffset(node.range[0]), originalOffset(node.range[1])];
    for (const child of node.childNodes) pending.push(child);
  }
  return root;
}

// Source extraction preserves code samples verbatim. Browser forms and active
// scripts, however, remain elements inside preformatted markup.
export function parseInteractiveHtml(value: unknown) {
  return parseForumDocument(value, interactiveBlockTextElements, interactiveBlockTags);
}

export function parseHtml(value: unknown) {
  return parseForumDocument(value, sourceBlockTextElements, sourceBlockTags);
}

export function parseForumContentHtml(value: unknown) {
  return parseForumDocument(value, HTML_BLOCK_TEXT_ELEMENTS, contentBlockTags);
}

// Use during one read-only pass. Selectors and predicates exclude the parentless root like closest(). Explicit
// matches may include that root, e.g. when an entire text branch is excluded.
export function createClosestElementLookup(
  selector: string | Iterable<HTMLElement> | ((node: HTMLElement) => boolean)
) {
  const known = new WeakMap<HTMLElement, HTMLElement | null>();
  const matcher = typeof selector === 'string' ? (node: HTMLElement) => node.matches(selector) : selector;
  if (typeof matcher !== 'function') for (const node of matcher) known.set(node, node);
  return (node: HTMLElement) => {
    let match = known.get(node);
    if (match !== undefined) return match;
    const path: HTMLElement[] = [];
    while (node.parentNode) {
      path.push(node);
      if (typeof matcher === 'function' && matcher(node)) {
        match = node;
        break;
      }
      node = node.parentNode;
      match = known.get(node);
      if (match !== undefined) break;
    }
    const result = match ?? null;
    for (const visited of path) known.set(visited, result);
    return result;
  };
}

export function closestInPage(root: HTMLElement, selector: string) {
  return createClosestElementLookup(root.parentNode ? selector : root.querySelectorAll(selector));
}

// Reuse the node's native parser options without copying or replacing its existing siblings.
export function forumElementReplacementNodes(node: HTMLElement, html: string): Node[] {
  const previous = node.childNodes;
  try {
    node.childNodes = [];
    node.set_content(html);
    if (node.childNodes.length === 1 && node.childNodes[0] instanceof TextNode && !node.childNodes[0].rawText) {
      return [new TextNode(html)];
    }
    return node.childNodes.length ? node.childNodes : [new TextNode(html)];
  } finally {
    node.childNodes = previous;
  }
}

export function transformForumElements(
  root: HTMLElement,
  selected: readonly HTMLElement[],
  transform: (node: HTMLElement) => Node[] | undefined
) {
  if (!selected.length) return;
  const candidates = new Set(selected);
  transformForumDescendants(root, (node) => (candidates.has(node) ? transform(node) : undefined));
}

// Batch sibling edits without scanning and copying the parent for each replacement.
// For bottom-up transformations call apply(node) before reading the node's updated children.
export function createForumElementReplacements() {
  const replacements = new Map<HTMLElement, Map<Node, Node[]>>();
  function replace(node: HTMLElement, content: Node[] | string) {
    const parent = node.parentNode;
    if (!parent) return false;
    const changes = replacements.get(parent) ?? new Map<Node, Node[]>();
    replacements.set(parent, changes);
    changes.set(node, typeof content === 'string' ? forumElementReplacementNodes(node, content) : content);
    return true;
  }

  function apply(parent: HTMLElement) {
    const changes = replacements.get(parent);
    if (!changes) return;
    replacements.delete(parent);
    const children: Node[] = [];
    for (const node of parent.childNodes) {
      const content = changes.get(node);
      if (!content) {
        children.push(node);
        continue;
      }
      node.parentNode = null;
      for (const replacement of content) {
        replacement.parentNode = parent;
        children.push(replacement);
      }
    }
    parent.childNodes = children;
  }

  function applyAll() {
    for (const parent of replacements.keys()) apply(parent);
  }

  return { replace, apply, applyAll };
}

// A replacement consumes its whole subtree. Apply changes after traversal, once per parent.
export function transformForumDescendants(root: HTMLElement, transform: (node: HTMLElement) => Node[] | undefined) {
  const changes = createForumElementReplacements();
  const pending: Node[] = [...root.childNodes].reverse();
  while (pending.length) {
    const node = pending.pop();
    if (!(node instanceof HTMLElement)) continue;
    const content = transform(node);
    if (content !== undefined && changes.replace(node, content)) continue;
    for (let index = node.childNodes.length - 1; index >= 0; index--) pending.push(node.childNodes[index]);
  }
  changes.applyAll();
}

const RENDERABLE_MEDIA_TAGS = new Set([
  'img',
  'iframe',
  'audio',
  'video',
  FORUM_AUDIO_TAG,
  FORUM_VIDEO_TAG,
  FORUM_VIDEO_STICKER_TAG,
  FORUM_LINK_CARD_TAG,
  FORUM_TERMINAL_REPORT_TAG
]);

export function hasRenderableHtmlContent(value: unknown, parsedRoot?: ReturnType<typeof parseHtml>) {
  if (parsedRoot ? elementText(parsedRoot) : textContentFromHtml(value)) return true;
  try {
    let found = false;
    walkHtmlElements(parsedRoot || parseHtml(value), (_node, tag) => {
      if (RENDERABLE_MEDIA_TAGS.has(tag)) return ((found = true), 'stop');
    });
    return found;
  } catch {
    return new RegExp(
      `<(?:img|iframe|audio|video|${FORUM_AUDIO_TAG}|${FORUM_VIDEO_TAG}|${FORUM_VIDEO_STICKER_TAG}|${FORUM_LINK_CARD_TAG}|${FORUM_TERMINAL_REPORT_TAG})\\b`,
      'i'
    ).test(String(value || ''));
  }
}

export function parseDataImageUrl(value: unknown): { base64: string; extension: string } | null {
  const match =
    typeof value === 'string' && /^data:image\/(png|jpe?g|gif|webp|avif);base64,([\s\S]+)$/i.exec(value.trim());
  if (!match) return null;
  const type = match[1].toLowerCase();
  return { base64: match[2].trim(), extension: type === 'jpeg' ? 'jpg' : type };
}

export function isAllowedDataImageUrl(value: unknown) {
  return parseDataImageUrl(value) !== null;
}

export function parsePositiveInteger(value: unknown) {
  const match = String(value || '')
    .replace(/,/g, '')
    .match(/\d+/);
  return match ? Number(match[0]) : 0;
}

function topicSortTime(value: string) {
  const time = Date.parse(value);
  return Number.isNaN(time) ? Number.NEGATIVE_INFINITY : time;
}

export function sortTopicsByTime<T extends { lastReplyAt?: string; createdAt: string }>(items: T[]) {
  return items
    .map((item) => ({ item, time: topicSortTime(item.lastReplyAt || item.createdAt) }))
    .sort((left, right) => right.time - left.time)
    .map(({ item }) => item);
}

export function sortTopicsByCreatedAt<T extends { createdAt: string }>(items: T[]) {
  return items
    .map((item) => ({ item, time: topicSortTime(item.createdAt) }))
    .sort((left, right) => right.time - left.time)
    .map(({ item }) => item);
}

// Decode each text leaf once; adjoining elements cannot complete each other's entities.
export function forumNodeText(node: Node | null | undefined, excludedElements?: ReadonlySet<HTMLElement>) {
  if (!node) return '';
  const parts: string[] = [];
  const pending = [node];
  while (pending.length) {
    const child = pending.pop()!;
    if (child instanceof TextNode) parts.push(child.text);
    else if (child instanceof HTMLElement && !excludedElements?.has(child)) {
      if (/^br$/i.test(child.rawTagName)) parts.push('\n');
      else for (let i = child.childNodes.length - 1; i >= 0; i--) pending.push(child.childNodes[i]);
    }
  }
  return parts.join('');
}

export function elementText(element: HTMLElement | null | undefined) {
  return forumNodeText(element).replace(/\s+/g, ' ').trim();
}

export type ForumTextTape = { readonly text: string; readonly nonWhitespacePrefix: Uint32Array };
export type ForumTextSegment = { readonly tape: ForumTextTape; readonly start: number; readonly end: number };

function forumTextTape() {
  // Range-only readers need the decoded text but never query whitespace counts.
  let counts: Uint32Array | undefined;
  return {
    text: '',
    get nonWhitespacePrefix(): Uint32Array {
      if (counts) return counts;
      const { text } = this;
      const prefix = new Uint32Array(text.length + 1);
      const whitespace = /\s/;
      for (let offset = 0; offset < text.length; offset++) {
        prefix[offset + 1] = prefix[offset] + Number(!whitespace.test(text[offset]));
      }
      counts = prefix;
      return prefix;
    }
  };
}

// With a root, newly inserted branches inherit the nearest indexed parent's exclusions.
// Without one, index only requested subtrees, including any nested references.
export function createForumTextIndex(root?: HTMLElement, excludedElements?: ReadonlySet<HTMLElement>) {
  type Interval = { tape: ForumTextTape; start: number; end: number; first: number; last: number; excluded: boolean };
  const intervals = new WeakMap<HTMLElement, Interval>();
  const excludedAncestor = !root && excludedElements?.size ? createClosestElementLookup(excludedElements) : undefined;

  function register(branch: HTMLElement, inheritedExclusion = false) {
    const tape = forumTextTape();
    const parts: string[] = [];
    // The first visible leaf following each opening tag supplies its trimmed start on exit.
    const starts: number[] = [];
    const branches: Node[] = [branch];
    // A null marker closes the last element after its children.
    const pending: (Node | null)[] = [];
    const open: Interval[] = [];
    let length = 0;
    let last = 0;
    while (pending.length || branches.length) {
      const node = pending.length ? pending.pop() : branches.pop();
      if (node === null) {
        const interval = open.pop()!;
        interval.end = length;
        interval.first = starts[interval.first] ?? length;
        interval.last = last;
        continue;
      }
      const hidden = open[open.length - 1]?.excluded ?? inheritedExclusion;
      if (node instanceof HTMLElement) {
        const excluded = hidden || Boolean(excludedElements?.has(node));
        const interval = { tape, start: length, end: length, first: starts.length, last, excluded };
        intervals.set(node, interval);
        open.push(interval);
        pending.push(null);
        // A br contributes only a newline. Index any inserted children independently.
        const lineBreak = !excluded && /^br$/i.test(node.rawTagName);
        const target = lineBreak ? branches : pending;
        for (let i = node.childNodes.length - 1; i >= 0; i--) target.push(node.childNodes[i]);
        if (lineBreak) {
          parts.push('\n');
          length++;
        }
      } else if (!hidden && node instanceof TextNode) {
        const text = node.text;
        const first = text.search(/\S/);
        if (first >= 0) {
          starts.push(length + first);
          last = length + text.trimEnd().length;
        }
        parts.push(text);
        length += text.length;
      }
    }
    tape.text = parts.join('');
  }
  if (root) register(root);

  function interval(node: HTMLElement) {
    const cached = intervals.get(node);
    if (cached) return cached;
    let branch = node;
    let parent = root && branch.parentNode;
    while (parent && !intervals.has(parent)) {
      branch = parent;
      parent = branch.parentNode;
    }
    register(branch, parent ? intervals.get(parent)?.excluded : Boolean(excludedAncestor?.(branch)));
    return intervals.get(node)!;
  }

  return {
    range(node: HTMLElement): ForumTextSegment[] {
      const { tape, start, end } = interval(node);
      return start === end ? [] : [{ tape, start, end }];
    },
    trimmedRange(node: HTMLElement): ForumTextSegment | undefined {
      const { tape, first, last } = interval(node);
      return first < last ? { tape, start: first, end: last } : undefined;
    },
    hasText(node: HTMLElement) {
      const { first, last } = interval(node);
      return first < last;
    }
  };
}

export function nodeTagName(node: unknown) {
  const record = node as { rawTagName?: unknown; tagName?: unknown };
  return String(record.rawTagName || record.tagName || '').toLowerCase();
}

// Match the previous selectors on decoded attributes, including &nbsp;.
const HTML_CLASS_SEPARATOR = /\s+/;

export function htmlClassTokens(node: HTMLElement): string[] | null {
  if (!node.rawAttrs) return null;
  const className = node.getAttribute('class');
  return className ? className.split(HTML_CLASS_SEPARATOR) : null;
}

export function hasHtmlClass(node: HTMLElement, name: string) {
  if (!node.rawAttrs) return false;
  const className = node.getAttribute('class');
  return Boolean(className && className.includes(name) && className.split(HTML_CLASS_SEPARATOR).includes(name));
}

export function hasHtmlAncestor(node: HTMLElement | null | undefined, predicate: (current: HTMLElement) => boolean) {
  for (let current = node ?? null; current; current = current.parentNode) if (predicate(current)) return true;
  return false;
}

export function walkHtmlElements(
  root: HTMLElement,
  visit: (node: HTMLElement, tag: string) => boolean | 'stop' | void
) {
  const stack: Node[] = [];
  for (let index = root.childNodes.length - 1; index >= 0; index--) stack.push(root.childNodes[index]);
  while (stack.length) {
    const node = stack.pop();
    if (!(node instanceof HTMLElement)) continue;
    const outcome = visit(node, nodeTagName(node));
    if (outcome === 'stop') return;
    if (outcome === false) continue;
    for (let index = node.childNodes.length - 1; index >= 0; index--) stack.push(node.childNodes[index]);
  }
}
