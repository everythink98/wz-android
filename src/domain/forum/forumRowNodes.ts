import { HTMLElement, type Node } from 'node-html-parser';
import { decodeHtmlEntities, escapeHtmlAttribute, htmlElementAttributes, nodeTagName } from './html';
import {
  FORUM_AUDIO_TAG,
  FORUM_VIDEO_TAG,
  FORUM_VIDEO_STICKER_TAG,
  FORUM_LINK_CARD_TAG,
  FORUM_INLINE_IMAGE_TAG,
  FORUM_STICKER_TAG
} from './contentTags';
import { transformHtmlSegments, htmlTagAttribute } from './htmlSegments';
import { isInlineForumImage } from './forumContentMedia';
import type { ForumContentMaterializationBudget, ForumContentPart, NodeMetrics, ForumProseTag } from './forumRowTypes';

export const limits = { depth: 64, nodes: 80, media: 4, text: 12000, markup: 16384, frames: 16384, breakAfter: 2200 };
export const complex = '内容过于复杂，请在原站查看。';

export function measure(): NodeMetrics {
  return { domNodes: 0, elementDepth: 0, inlineImages: 0, mediaSlots: 0, serializedChars: 0, textChars: 0 };
}

export function union(a: NodeMetrics, b: NodeMetrics): NodeMetrics {
  return {
    domNodes: a.domNodes + b.domNodes,
    elementDepth: Math.max(a.elementDepth, b.elementDepth),
    inlineImages: a.inlineImages + b.inlineImages,
    mediaSlots: a.mediaSlots + b.mediaSlots,
    serializedChars: a.serializedChars + b.serializedChars,
    textChars: a.textChars + b.textChars
  };
}

export function fits(m: NodeMetrics) {
  return (
    m.elementDepth <= limits.depth &&
    m.domNodes <= limits.nodes &&
    m.serializedChars <= limits.markup &&
    m.textChars <= limits.text &&
    m.mediaSlots - m.inlineImages <= limits.media
  );
}

export function canCoalesceForumContentRows(budgets: readonly ForumContentMaterializationBudget[]): boolean {
  let sum = measure();
  for (const { metrics, regionCount } of budgets) {
    if (!regionCount) continue;
    if (!metrics) return false;
    sum = union(sum, metrics);
  }
  return fits(sum);
}

export function contentPart(continuesPrevious: boolean, continuesNext: boolean): ForumContentPart {
  return continuesPrevious ? (continuesNext ? 'middle' : 'last') : continuesNext ? 'first' : 'only';
}

export function isProse(tag: string): tag is ForumProseTag {
  return tag === 'p' || tag === 'hr' || /^h[1-6]$/.test(tag);
}

export type Piece = {
  tag: string;
  attrs: Record<string, string | undefined>;
  source?: HTMLElement;
  // A continuation starts at its first new source node, inside any repeated wrappers.
  start?: Piece;
  fragment?: ForumContentPart;
  hasReadingText: boolean;
  lost?: true;
  children: Piece[];
  open: string;
  close: string;
  text: string;
  metrics: NodeMetrics;
  elements: number;
  selectableChars: number;
};

const voidTags = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr'
]);

function mediaSlots(tag: string, attrs: Piece['attrs']) {
  const present = (key: string) => Number(!!attrs[key]);
  switch (tag) {
    case 'img':
      return 1;
    case FORUM_INLINE_IMAGE_TAG:
    case FORUM_STICKER_TAG:
    case FORUM_AUDIO_TAG:
    case 'audio':
      return present('src');
    case FORUM_VIDEO_TAG:
    case 'video':
      return present('src') + present('poster');
    case FORUM_VIDEO_STICKER_TAG:
      return present('src') + present('data-fallback-src');
    case FORUM_LINK_CARD_TAG:
      return present('image-src') + present('icon-src');
    default:
      return 0;
  }
}

export function join(nodes: readonly Piece[]): string {
  let html = '';
  function emit(node: Piece) {
    html += node.open;
    for (const child of node.children) emit(child);
    html += node.close;
  }
  for (const node of nodes) emit(node);
  return html;
}
export function textOf(nodes: readonly Piece[]): string {
  let result = '';
  function walk(n: Piece) {
    result += n.text;
    for (const c of n.children) walk(c);
  }
  for (const n of nodes) walk(n);
  return result;
}
export function total(nodes: readonly Piece[]): NodeMetrics {
  let sum = measure();
  for (const node of nodes) sum = union(sum, node.metrics);
  return sum;
}

export function element(
  tag: string,
  children: Piece[],
  attrs: Piece['attrs'] = {},
  source?: HTMLElement,
  raw?: string,
  fallback = false
): Piece {
  const attributes =
    raw ??
    Object.keys(attrs)
      .map((key) => key + '="' + escapeHtmlAttribute(attrs[key]) + '"')
      .join(' ');
  const open = '<' + tag + (attributes ? ' ' + attributes : '') + '>';
  const close = voidTags.has(tag) ? '' : '</' + tag + '>';
  const metrics = total(children);
  const cost = mediaSlots(tag, attrs);
  metrics.domNodes++;
  if (close) metrics.elementDepth++;
  metrics.serializedChars += open.length + close.length;
  metrics.mediaSlots += cost;
  if (!fallback && cost && tag === FORUM_INLINE_IMAGE_TAG && isInlineForumImage(attrs)) metrics.inlineImages++;
  return {
    tag,
    source,
    attrs,
    children,
    open,
    close,
    text: '',
    hasReadingText: children.some((child) => child.hasReadingText),
    metrics,
    selectableChars: tag === FORUM_INLINE_IMAGE_TAG ? 0 : children.reduce((count, n) => count + n.selectableChars, 0),
    ...(children.some((c) => c.lost) && { lost: true as const }),
    elements: children.reduce((count, n) => count + n.elements, 1)
  };
}
export function withChildren(template: Piece, children: Piece[], continued = false) {
  const { source, tag, attrs } = template;
  if (continued && (attrs.id !== undefined || attrs.name !== undefined)) {
    const { id: _id, name: _name, ...rest } = attrs;
    return element(tag, children, rest, source);
  }
  return element(tag, children, attrs, source, source?.rawAttrs.trim());
}
export function literal(raw: string, text = decodeHtmlEntities(raw)): Piece {
  return {
    tag: '',
    attrs: {},
    children: [],
    open: raw,
    close: '',
    text,
    hasReadingText: !!text.trim(),
    metrics: { ...measure(), domNodes: Number(!!raw.trim()), textChars: raw.length, serializedChars: raw.length },
    elements: 0,
    selectableChars: raw.length
  };
}
export function notice() {
  return { ...element('p', [literal(complex)]), lost: true as const };
}
export function pieces(nodes: Node[], fallback = false, mergeText = true): Piece[] {
  const output: Piece[] = [];
  for (const node of nodes) {
    if (node instanceof HTMLElement) {
      const tag = nodeTagName(node);
      const children = pieces(node.childNodes, fallback, mergeText);
      const body = voidTags.has(tag) ? [] : children;
      if (isProse(tag) && node.rawAttrs.length >= limits.markup) for (const child of body) output.push(child);
      else output.push(element(tag, body, htmlElementAttributes(node), node, node.rawAttrs, fallback));
      if (children !== body) for (const child of children) output.push(child);
    } else if (node.nodeType === 3) {
      const n = literal(node.rawText);
      const previous = output.at(-1);
      if (mergeText && previous && !previous.tag) {
        previous.open += n.open;
        previous.text += n.text;
        previous.hasReadingText ||= n.hasReadingText;
        previous.selectableChars += n.selectableChars;
        previous.metrics.textChars += n.metrics.textChars;
        previous.metrics.serializedChars += n.metrics.serializedChars;
        if (n.metrics.domNodes) previous.metrics.domNodes = 1;
      } else output.push(n);
    }
  }
  return output;
}

function pack(items: readonly Piece[], size: (item: Piece) => NodeMetrics, base: NodeMetrics) {
  const groups: Piece[][] = [];
  const inlineRun =
    items.some((n) => n.metrics.inlineImages) &&
    items.every((n) => !isProse(n.tag) && n.metrics.inlineImages === n.metrics.mediaSlots);
  let group: Piece[] = [],
    m = base;
  for (const item of items) {
    const add = size(item);
    if (group.length && ((!inlineRun && m.textChars >= limits.breakAfter) || !fits(union(m, add)))) {
      groups.push(group);
      group = [];
      m = base;
    }
    group.push(item);
    m = union(m, add);
  }
  if (group.length) groups.push(group);
  return groups;
}

function deliveryCost(n: Piece, fallback: boolean) {
  if (fallback) return n.metrics;

  if (n.metrics.inlineImages && n.metrics.mediaSlots === n.metrics.inlineImages) {
    return {
      ...n.metrics,
      domNodes: n.metrics.domNodes - n.metrics.inlineImages,
      serializedChars: n.metrics.serializedChars - n.selectableChars,
      textChars: 0
    };
  }
  return n.metrics;
}
export function splitFlow(nodes: Piece[], shell: NodeMetrics, fallback: boolean) {
  const replacements = new Map<Piece, Piece>();
  const chunks = partition(nodes, shell, fallback, replacements);
  return { chunks, replacements };
}

function partition(nodes: Piece[], shell: NodeMetrics, fallback: boolean, replacements: Map<Piece, Piece>): Piece[][] {
  const result: Piece[][] = [];
  const omit = (node: Piece) => {
    const message = notice();
    replacements.set(node, message);
    result.push([message]);
  };
  let run: Piece[] = [];
  const flush = () => {
    if (!run.length) return;
    const groups = pack(run, (n) => deliveryCost(n, fallback), shell);
    for (const g of groups) result.push(g);
    run = [];
  };
  for (const node of nodes) {
    const cost = union(shell, deliveryCost(node, fallback));
    if (fits(cost) || (!fallback && !node.metrics.mediaSlots)) {
      run.push(node);
      continue;
    }
    flush();
    if (
      !node.children.length ||
      node.tag === FORUM_INLINE_IMAGE_TAG ||
      node.tag === FORUM_STICKER_TAG ||
      node.tag === FORUM_VIDEO_STICKER_TAG ||
      node.tag === FORUM_LINK_CARD_TAG
    ) {
      omit(node);
      continue;
    }
    const wrapper = withChildren(node, []);
    const next = union(shell, wrapper.metrics);
    if (
      !fits(next) ||
      (!fallback && isProse(node.tag) && node.children.some((c) => !c.tag && c.metrics.textChars > limits.text))
    ) {
      if (fallback) omit(node);
      else for (const piece of partition(node.children, shell, fallback, replacements)) result.push(piece);
      continue;
    }
    const inner = partition(node.children, next, fallback, replacements);
    inner.forEach((children, i) => {
      let part = withChildren(node, children, i > 0);
      if (node.tag === 'forum-sticker-row' && node.attrs['data-forum-sticker-join']) {
        const side = node.attrs['data-forum-sticker-join'];
        const before = i > 0 || side === 'before' || side === 'both';
        const after = i + 1 < inner.length || side === 'after' || side === 'both';
        part = element(
          node.tag,
          children,
          { ...node.attrs, 'data-forum-sticker-join': before && after ? 'both' : before ? 'before' : 'after' },
          node.source
        );
      }
      part.start = i === 0 ? node : (children[0].start ?? children[0]);
      if (inner.length > 1) part.fragment = contentPart(i > 0, i + 1 < inner.length);
      result.push([part]);
    });
  }
  flush();
  const adjacent: Piece[][] = [];
  let previousCost = measure();
  for (const group of result) {
    const previous = adjacent.at(-1);
    const a = previous?.at(-1),
      b = group[0];
    const connect = previous && (a?.source !== b?.source || a?.lost || b?.lost);
    const cost = group.reduce((m, n) => union(m, deliveryCost(n, fallback)), measure());
    const combined = union(previousCost, cost);
    if (connect && total(previous).textChars < limits.breakAfter && fits(union(shell, combined))) {
      for (const node of group) previous.push(node);
      previousCost = combined;
    } else {
      adjacent.push(group);
      previousCost = cost;
    }
  }
  return adjacent;
}

export function fallbackPieces(html: string): Piece[] | null {
  const content: Piece[] = [];
  const stack: { node: Piece; parent: Piece[] }[] = [];
  let children = content,
    failed = false;
  const text = (raw: string) => {
    if (raw.length > limits.text) failed = true;
    if (!failed && raw) children.push(literal(raw));
    return '';
  };
  transformHtmlSegments(html, text, (token) => {
    if (failed || token.startsWith('<!--')) return '';
    const name = /^<\s*(\/?)\s*([\w-]+)/.exec(token);
    const tag = name?.[2].toLowerCase();
    if (!name || !tag || tag === 'script' || tag === 'style' || token.length > limits.markup) {
      failed = true;
      return '';
    }
    if (name[1]) {
      const frame = stack.pop();
      if (!frame || frame.node.tag !== tag) {
        failed = true;
        return '';
      }
      const opening = frame.node;
      const raw = opening.open.slice(tag.length + 1, -1).trim();
      if (tag === 'forum-reply-reference') for (const n of children) frame.parent.push(n);
      else frame.parent.push(element(tag, children, opening.attrs, undefined, raw, true));
      children = frame.parent;
      return '';
    }
    if (stack.length >= limits.depth) {
      failed = true;
      return '';
    }
    const attrs: Piece['attrs'] = {};
    const untrusted = tag === 'forum-reply-reference' || /data-(?:wz-|forum-reply-)/i.test(token);
    if (!untrusted) {
      for (const key of ['src', 'data-fallback-src', 'poster', 'image-src', 'icon-src', 'name', 'id']) {
        const value = htmlTagAttribute(token, key);
        if (value !== undefined) attrs[key] = value;
      }
    }
    const raw = untrusted ? '' : token.slice(name[0].length, -1).trim().replace(/\/$/, '');
    const node = element(tag, [], attrs, undefined, raw, true);
    if (!node.close || /\/>$/.test(token)) children.push(node);
    else {
      stack.push({ node, parent: children });
      children = [];
    }
    return '';
  });
  return failed || stack.length ? null : content;
}

export function balancedMarkup(html: string): boolean {
  const active: string[] = [];
  let valid = true;
  transformHtmlSegments(
    html,
    () => '',
    (token) => {
      const match = /^<\s*(\/?)\s*([\w-]+)/.exec(token);
      if (match) {
        const tag = match[2].toLowerCase();
        if (match[1]) valid &&= active.pop() === tag;
        else if (!voidTags.has(tag) && !/\/>$/.test(token)) active.push(tag);
      }
      return '';
    }
  );
  return valid && !active.length;
}
