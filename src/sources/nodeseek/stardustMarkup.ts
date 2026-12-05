import type { HTMLElement, Node } from 'node-html-parser';
import { escapeHtmlAttribute, escapeHtmlText, forumNodeText, parseHtml } from '@/domain/forum/html';
import { nodeSeekStardustMarkerRanges, type NodeSeekStardustReceive } from '@/domain/forum/structuredComposer';

export const NODESEEK_STARDUST_PLACEHOLDER_TAG = 'forum-nodeseek-stardust';

function nodeSeekStardustPlaceholderHtml(receive: NodeSeekStardustReceive) {
  return `<${NODESEEK_STARDUST_PLACEHOLDER_TAG} member-id="${escapeHtmlAttribute(
    receive.receiverMemberId
  )}" amount="${receive.amount}" ref-id="${receive.refId}" description="${escapeHtmlAttribute(
    encodeURIComponent(receive.description)
  )}" data-one-time="${receive.oneTime ? 'true' : 'false'}"></${NODESEEK_STARDUST_PLACEHOLDER_TAG}>`;
}

function replaceStardustText(node: Node) {
  const text = forumNodeText(node);
  const ranges = nodeSeekStardustMarkerRanges(text).filter((range) => range.receive);
  if (!ranges.length) return;
  let cursor = 0;
  const replacementHtml = ranges
    .map((range) => {
      const prefix = escapeHtmlText(text.slice(cursor, range.from));
      cursor = range.to;
      return `${prefix}${nodeSeekStardustPlaceholderHtml(range.receive!)}`;
    })
    .join('');
  return parseHtml(`${replacementHtml}${escapeHtmlText(text.slice(cursor))}`).childNodes;
}

function completeStardustMarker(value: string) {
  const marker = value.trim();
  const [range, ...extra] = nodeSeekStardustMarkerRanges(marker);
  return !extra.length && range?.from === 0 && range.to === marker.length ? range.receive : undefined;
}

export function normalizeNodeSeekStardustMarkers(root: HTMLElement) {
  const pending = [root];
  while (pending.length) {
    const parent = pending.pop()!;
    const parentTag = parent.rawTagName?.toLowerCase();
    if (parentTag === 'pre' || parentTag === 'code') continue;
    if (parentTag === 'a') {
      const receive = completeStardustMarker(parent.getAttribute('data-href') ?? forumNodeText(parent));
      if (receive) parent.replaceWith(nodeSeekStardustPlaceholderHtml(receive));
      continue;
    }
    let replaced: Node[] | undefined;
    const children = parent.childNodes;
    for (let index = 0; index < children.length; index++) {
      const child = children[index]!;
      let replacement: Node[] | undefined;
      if (child.nodeType === 1) {
        const element = child as HTMLElement;
        if (element.rawTagName?.toLowerCase() === 'a') {
          const receive = completeStardustMarker(element.getAttribute('data-href') ?? forumNodeText(element));
          if (receive) replacement = parseHtml(nodeSeekStardustPlaceholderHtml(receive)).childNodes;
        } else {
          pending.push(element);
        }
      } else if (child.nodeType === 3) {
        replacement = replaceStardustText(child);
      }
      if (replacement) {
        replaced ??= children.slice(0, index);
        child.parentNode = null;
        for (const node of replacement) {
          node.parentNode = parent;
          replaced.push(node);
        }
      } else {
        replaced?.push(child);
      }
    }
    if (replaced) parent.childNodes = replaced;
  }
}

export function nodeSeekStardustReceiveFromAttributes(attributes: Record<string, string>) {
  const receiverMemberId = String(attributes['member-id'] || '').trim();
  const amount = Number(attributes.amount);
  const refId = Number(attributes['ref-id']);
  const oneTime = attributes['data-one-time'] === 'true';
  let description: string;
  try {
    description = decodeURIComponent(attributes.description || '');
  } catch {
    return null;
  }
  if (!/^\d+$/.test(receiverMemberId) || !Number.isSafeInteger(amount) || amount <= 0) return null;
  if (!Number.isSafeInteger(refId) || refId <= 0) return null;
  return { receiverMemberId, amount, refId, description, oneTime } satisfies NodeSeekStardustReceive;
}
