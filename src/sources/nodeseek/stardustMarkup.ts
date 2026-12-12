import type { HTMLElement } from 'node-html-parser';
import { FORUM_NODESEEK_STARDUST_TAG } from '@/domain/forum/contentTags';
import { escapeHtmlAttribute, escapeHtmlText, forumNodeText } from '@/domain/forum/html';
import { replaceNodeSeekMarkers } from './markerMarkup';
import {
  nodeSeekStardustMarkerRanges,
  parseNodeSeekStardustReceive,
  type NodeSeekStardustReceive
} from '@/domain/forum/structuredComposer';

export const NODESEEK_STARDUST_PLACEHOLDER_TAG = FORUM_NODESEEK_STARDUST_TAG;

function nodeSeekStardustPlaceholderHtml(receive: NodeSeekStardustReceive) {
  return `<${NODESEEK_STARDUST_PLACEHOLDER_TAG} member-id="${escapeHtmlAttribute(
    receive.receiverMemberId
  )}" amount="${receive.amount}" ref-id="${receive.refId}" description="${escapeHtmlAttribute(
    encodeURIComponent(receive.description)
  )}" data-one-time="${receive.oneTime ? 'true' : 'false'}"></${NODESEEK_STARDUST_PLACEHOLDER_TAG}>`;
}

export function normalizeNodeSeekStardustMarkers(root: HTMLElement) {
  replaceNodeSeekMarkers(
    root,
    (anchor) => {
      const receive = parseNodeSeekStardustReceive(anchor.getAttribute('data-href') ?? forumNodeText(anchor));
      if (receive) return nodeSeekStardustPlaceholderHtml(receive);
    },
    (node) => {
      const text = forumNodeText(node);
      let html = '';
      let cursor = 0;
      for (const { from, to, receive } of nodeSeekStardustMarkerRanges(text)) {
        if (!receive) continue;
        html += escapeHtmlText(text.slice(cursor, from)) + nodeSeekStardustPlaceholderHtml(receive);
        cursor = to;
      }
      if (cursor) return html + escapeHtmlText(text.slice(cursor));
    }
  );
}
