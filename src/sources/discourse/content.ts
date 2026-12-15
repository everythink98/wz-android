import { HTMLElement, TextNode, type Node } from 'node-html-parser';

import { absoluteUrl, decodeHtmlAttribute } from '@/domain/forum/html';
import {
  DISCOURSE_CALLOUT_ATTRIBUTE,
  DISCOURSE_CALLOUT_CONTENT_CLASS,
  DISCOURSE_CALLOUT_FOLD_ATTRIBUTE,
  DISCOURSE_CALLOUT_REGISTRY,
  DISCOURSE_CALLOUT_TITLE_CLASS,
  DISCOURSE_CALLOUT_TONE_CLASS_PREFIX,
  DISCOURSE_CALLOUT_TYPE_ATTRIBUTE
} from '@/domain/forum/callouts';

const DEFAULT_CALLOUT = DISCOURSE_CALLOUT_REGISTRY.note;
const CALLOUT_MARKER = /^\s*\[!([^\]]+)\]([+-])?[ \t]*/i;
const MAX_CALLOUT_DEPTH = 100;

function isElementNode(node: Node): node is HTMLElement {
  return Boolean(node.rawTagName);
}

function isTextNode(node: Node): node is TextNode {
  return !node.rawTagName;
}

const VISIBLE_EMPTY_ELEMENTS = new Set(['audio', 'br', 'hr', 'iframe', 'img', 'input', 'svg', 'video']);

function nodeHasMeaningfulContent(node: Node): boolean {
  const pending = [node];
  while (pending.length) {
    const current = pending.pop()!;
    if (isTextNode(current)) {
      if (current.rawText.trim()) return true;
      continue;
    }
    if (VISIBLE_EMPTY_ELEMENTS.has(current.rawTagName.toLowerCase())) return true;
    for (let index = current.childNodes.length - 1; index >= 0; index -= 1) {
      pending.push(current.childNodes[index]);
    }
  }
  return false;
}

function firstMeaningfulNode(nodes: Node[]) {
  return nodes.find(nodeHasMeaningfulContent);
}

function markerTextNode(paragraph: HTMLElement) {
  const first = firstMeaningfulNode(paragraph.childNodes);
  if (!first) {
    return undefined;
  }
  if (isTextNode(first)) {
    return first;
  }
  if (first.rawTagName.toLowerCase() === 'br') {
    return undefined;
  }
  const nested = firstMeaningfulNode(first.childNodes);
  return nested && isTextNode(nested) ? nested : undefined;
}

function calloutMarker(blockquote: HTMLElement) {
  const paragraph = blockquote.firstElementChild;
  if (!paragraph || paragraph.rawTagName.toLowerCase() !== 'p') {
    return undefined;
  }
  const paragraphIndex = blockquote.childNodes.indexOf(paragraph);
  if (blockquote.childNodes.slice(0, paragraphIndex).some((node) => node.rawText.trim())) {
    return undefined;
  }
  const textNode = markerTextNode(paragraph);
  const rawMatch = textNode?.rawText.match(CALLOUT_MARKER);
  const match = rawMatch || textNode?.text.match(CALLOUT_MARKER);
  if (!textNode || !match) {
    return undefined;
  }
  const key = match[1].trim().toLowerCase();
  return {
    blockquote,
    paragraphIndex,
    definition: Object.prototype.hasOwnProperty.call(DISCOURSE_CALLOUT_REGISTRY, key)
      ? DISCOURSE_CALLOUT_REGISTRY[key]
      : DEFAULT_CALLOUT,
    fold: match[2] === '-' ? ('collapsed' as const) : match[2] === '+' ? ('expanded' as const) : undefined,
    length: match[0].length,
    paragraph,
    raw: Boolean(rawMatch),
    textNode
  };
}

function inlineFrame(nodes: Node[], element?: HTMLElement) {
  return {
    element,
    after: [] as Node[],
    before: [] as Node[],
    index: 0,
    nodes,
    separated: false,
    beforeMeaningful: false,
    afterMeaningful: false
  };
}

function splitInlineNodes(nodes: Node[]) {
  const root = inlineFrame(nodes);
  const pending = [root];
  while (pending.length) {
    const frame = pending.at(-1)!;
    if (frame.index < frame.nodes.length) {
      const node = frame.nodes[frame.index++];
      if (frame.separated) {
        frame.after.push(node);
        frame.afterMeaningful ||= nodeHasMeaningfulContent(node);
      } else if (isTextNode(node)) {
        const separator = node.rawText.search(/[\r\n]/);
        if (separator < 0) {
          frame.before.push(node);
          frame.beforeMeaningful ||= Boolean(node.rawText.trim());
          continue;
        }
        const before = node.rawText.slice(0, separator);
        const after = node.rawText.slice(separator).replace(/^[\r\n]+/, '');
        node.rawText = before;
        if (before) {
          frame.before.push(node);
          frame.beforeMeaningful ||= Boolean(before.trim());
        }
        if (after) {
          frame.after.push(new TextNode(after));
          frame.afterMeaningful ||= Boolean(after.trim());
        }
        frame.separated = true;
      } else if (node.rawTagName.toLowerCase() === 'br') {
        frame.separated = true;
      } else {
        pending.push(inlineFrame(node.childNodes, node as HTMLElement));
      }
      continue;
    }
    pending.pop();
    const element = frame.element;
    if (!element) continue;
    const parent = pending.at(-1)!;
    if (!frame.separated) {
      parent.before.push(element);
      parent.beforeMeaningful ||=
        frame.beforeMeaningful || VISIBLE_EMPTY_ELEMENTS.has(element.rawTagName.toLowerCase());
      continue;
    }
    element.set_content(frame.before);
    if (frame.beforeMeaningful) {
      parent.before.push(element);
      parent.beforeMeaningful = true;
    }
    if (frame.afterMeaningful) {
      const afterElement = new HTMLElement(element.rawTagName, {}, element.rawAttrs);
      afterElement.set_content(frame.after);
      parent.after.push(afterElement);
      parent.afterMeaningful = true;
    }
    parent.separated = true;
  }
  return root;
}

function removeEmptyMarkerWrapper(textNode: TextNode, paragraph: HTMLElement) {
  if (textNode.rawText) {
    return;
  }
  const parent = textNode.parentNode;
  textNode.remove();
  if (parent && parent !== paragraph && !parent.rawText.trim() && !parent.querySelector('img,svg,video')) {
    parent.remove();
  }
}

function stripForgedCalloutSemantics(node: HTMLElement) {
  if (!node.rawAttrs || !/data-forum-callout|forum-callout-|&/i.test(node.rawAttrs)) return;
  const rawAttributes = node.rawAttributes;
  const attributes = Object.keys(rawAttributes);
  for (const name of attributes) {
    if (name.toLowerCase().startsWith('data-forum-callout')) node.removeAttribute(name);
  }
  const classAttributes = attributes.filter((name) => name.toLowerCase() === 'class');
  if (!classAttributes.length) return;
  const className = classAttributes
    .map((name) => {
      const raw = rawAttributes[name];
      return raw ? decodeHtmlAttribute(raw) : '';
    })
    .join(' ');
  if (!className || !/forum-callout-/i.test(className)) return;
  const next = className
    .split(/\s+/)
    .filter((name) => name && !name.toLowerCase().startsWith('forum-callout-'))
    .join(' ');
  for (const name of classAttributes) node.removeAttribute(name);
  if (next) node.setAttribute('class', next);
}

function stripCalloutTitleInlineStyles(nodes: Node[]) {
  const pending = [...nodes].reverse();
  while (pending.length) {
    const node = pending.pop()!;
    if (!isElementNode(node)) {
      continue;
    }
    if (node.rawAttrs && /style/i.test(node.rawAttrs)) {
      for (const name of Object.keys(node.rawAttributes)) {
        if (name.toLowerCase() === 'style') node.removeAttribute(name);
      }
    }
    for (let index = node.childNodes.length - 1; index >= 0; index -= 1) pending.push(node.childNodes[index]);
  }
}

type CalloutMarker = NonNullable<ReturnType<typeof calloutMarker>>;

function normalizeCallout(marker: CalloutMarker) {
  const { blockquote } = marker;
  if (marker.raw) {
    marker.textNode.rawText = marker.textNode.rawText.slice(marker.length);
  } else {
    marker.textNode.textContent = marker.textNode.text.slice(marker.length);
  }
  removeEmptyMarkerWrapper(marker.textNode, marker.paragraph);
  const title = splitInlineNodes(
    marker.paragraph.childNodes.filter((node) => !isElementNode(node) || nodeHasMeaningfulContent(node))
  );
  const remaining = blockquote.childNodes.slice(marker.paragraphIndex + 1);
  marker.paragraph.set_content(title.afterMeaningful ? title.after : []);
  if (title.afterMeaningful) remaining.unshift(marker.paragraph);
  const titleNodes = title.beforeMeaningful ? title.before : [new TextNode(marker.definition.title)];
  stripCalloutTitleInlineStyles(titleNodes);

  blockquote.set_content([]);
  const titleElement = new HTMLElement('div', {
    class: `${DISCOURSE_CALLOUT_TITLE_CLASS} ${DISCOURSE_CALLOUT_TONE_CLASS_PREFIX}${marker.definition.tone}`
  });
  titleElement.set_content(titleNodes);
  const calloutNodes: Node[] = [titleElement];
  if (title.afterMeaningful || remaining.some(nodeHasMeaningfulContent)) {
    const contentElement = new HTMLElement('div', { class: DISCOURSE_CALLOUT_CONTENT_CLASS });
    contentElement.set_content(remaining);
    calloutNodes.push(contentElement);
  }
  blockquote.set_content(calloutNodes);
  blockquote.setAttribute(DISCOURSE_CALLOUT_ATTRIBUTE, 'true');
  blockquote.setAttribute(DISCOURSE_CALLOUT_TYPE_ATTRIBUTE, marker.definition.type);
  if (marker.fold) {
    blockquote.setAttribute(DISCOURSE_CALLOUT_FOLD_ATTRIBUTE, marker.fold);
  }
}

export function discourseContentNeedsCalloutNormalization(html: unknown) {
  if (typeof html !== 'string') return false;
  const decoded = decodeHtmlAttribute(html);
  return decoded.includes('[!') || /data-forum-callout|forum-callout-/i.test(decoded);
}

export function normalizeDiscourseCallouts(root: HTMLElement) {
  let inherited = 0;
  for (let parent: HTMLElement | null = root; parent; parent = parent.parentNode) {
    if (parent.rawTagName?.toLowerCase() === 'blockquote' && calloutMarker(parent)) inherited++;
  }
  // Count markers in the original tree, then rewrite descendants before their ancestors.
  const markers: CalloutMarker[] = [];
  const pending = root.children.map((node) => ({ node, depth: inherited })).reverse();
  while (pending.length) {
    const { node, depth } = pending.pop()!;
    stripForgedCalloutSemantics(node);
    const marker = node.rawTagName.toLowerCase() === 'blockquote' ? calloutMarker(node) : undefined;
    const childDepth = marker ? depth + 1 : depth;
    if (marker && childDepth <= MAX_CALLOUT_DEPTH) markers.push(marker);
    const children = node.children;
    for (let index = children.length - 1; index >= 0; index--) {
      pending.push({ node: children[index], depth: childDepth });
    }
  }
  markers.reverse().forEach(normalizeCallout);
}

export function discourseAvatarUrl(value: unknown, baseUrl: string) {
  if (typeof value !== 'string') {
    return undefined;
  }
  const url = absoluteUrl(value.replace('{size}', '96'), baseUrl);
  return url && /^https?:\/\//i.test(url) ? url : undefined;
}
