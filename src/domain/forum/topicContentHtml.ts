import {
  createForumTextIndex,
  decodeHtmlEntities,
  elementText,
  escapeHtmlAttribute,
  escapeHtmlText,
  escapeQuotedHtmlTagDelimiters,
  forumElementReplacementNodes,
  nodeTagName,
  transformForumElements,
  type ForumTextSegment
} from './html';
import { htmlTagAttribute } from './htmlSegments';
import { HTMLElement, TextNode, type Node } from 'node-html-parser';
import { FORUM_REPLY_REFERENCE_TAG } from './contentTags';
import { isNodeSeekHost, sourceCatalog } from './sourceCatalog';

export { FORUM_REPLY_REFERENCE_TAG };
const FORUM_USER_MENTION_CLASS = 'forum-user-mention';
const USER_MENTION_PATTERN = new RegExp(`\\b${FORUM_USER_MENTION_CLASS}\\b`);
const REPLY_MENTION_CLASS = 'forum-mention-link';
const REPLY_FLOOR_CLASS = 'forum-floor-link';

function withMentionClass(attributes: string) {
  if (USER_MENTION_PATTERN.test(attributes)) return attributes;
  const withClass = attributes.replace(
    /\sclass=(["'])(.*?)\1/i,
    (_match, quote: string, value: string) => ` class=${quote}${value} ${FORUM_USER_MENTION_CLASS}${quote}`
  );
  return withClass === attributes ? `${attributes} class="${FORUM_USER_MENTION_CLASS}"` : withClass;
}

function isForumUserMentionHref(href: string) {
  return (
    /^(?:https?:\/\/(?:www\.)?v2ex\.com)?\/member\/[^/?#"'<>]+/i.test(href) ||
    /^(?:https?:\/\/(?:www\.)?linux\.do)?\/u\/[^?#"'<>]+/i.test(href) ||
    /^(?:https?:\/\/(?:www\.)?yaohuo\.me)?\/(?:bbs\/)?userinfo\.aspx\?[^"'<>]*\b(?:touserid|userid)=\d+/i.test(href)
  );
}

function mentionLabel(label: string) {
  return `@${label.replace(/^@+/, '')}`;
}

function markForumUserMentions(html: string) {
  if (!html.includes('@')) return html;
  return html.replace(
    /(@?)<a\b([^>]*\bhref=(["'])[^"']+\3[^>]*)>([^<]+)<\/a>/gi,
    (match, prefix: string, attributes: string, _quote: string, label: string) => {
      if (!prefix && (!label.startsWith('@') || label.length < 2)) return match;
      const href = htmlTagAttribute(`<a${attributes}>`, 'href');
      return href && isForumUserMentionHref(href)
        ? `<a${withMentionClass(attributes)}>${mentionLabel(label)}</a>`
        : match;
    }
  );
}

export function normalizeForumUserMentionNodes(root: HTMLElement) {
  const previousByParent = new Map<HTMLElement, Map<Node, Node>>();
  root.querySelectorAll('a[href]').forEach((link) => {
    const href = link.getAttribute('href') || '';
    if (!isForumUserMentionHref(href)) return;
    if (link.childNodes.some((child) => child instanceof HTMLElement && /^[a-z]/i.test(child.rawTagName || ''))) return;
    const label = elementText(link);
    if (/<[a-z][^>]*>/i.test(link.innerHTML)) return;
    if (!label.startsWith('@')) {
      const parent = link.parentNode;
      if (!parent) return;
      let siblings = previousByParent.get(parent);
      if (!siblings) {
        siblings = new Map();
        for (let i = 1; i < parent.childNodes.length; i++) {
          siblings.set(parent.childNodes[i], parent.childNodes[i - 1]);
        }
        previousByParent.set(parent, siblings);
      }
      const previous = siblings.get(link);
      if (!previous || previous.rawTagName || !previous.rawText.endsWith('@')) return;
      previous.rawText = previous.rawText.slice(0, -1);
    }
    appendClass(link, FORUM_USER_MENTION_CLASS);
    link.set_content([new TextNode(escapeHtmlText(mentionLabel(label)))]);
  });
}

export function markV2exReplyReferenceNodes(root: HTMLElement, topicId?: string) {
  root.querySelectorAll('*').forEach((node) => {
    Object.keys(node.rawAttributes).forEach((name) => {
      if (name.toLowerCase().startsWith('data-forum-reply-')) node.removeAttribute(name);
    });
  });
  if (!topicId || !/^\d+$/.test(topicId)) return;
  const topicUrl = `${sourceCatalog.v2ex.baseUrl}/t/${topicId}`;
  const pending = [root];
  while (pending.length) {
    const parent = pending.pop()!;
    if (
      /^(?:a|pre|code|blockquote|math|script|style)$/i.test(parent.rawTagName || '') ||
      /(?:forum-math|forum-terminal)/i.test(parent.getAttribute('class') || '') ||
      /math|terminal/i.test(parent.rawTagName || '')
    )
      continue;
    let children: Node[] | undefined;
    let previousMention: string | undefined;
    for (let childIndex = 0; childIndex < parent.childNodes.length; childIndex++) {
      const child = parent.childNodes[childIndex];
      if (child instanceof HTMLElement) {
        children?.push(child);
        pending.push(child);
        previousMention = undefined;
        if (nodeTagName(child) === 'a' && /^@/.test(child.textContent)) {
          try {
            const url = new URL(child.getAttribute('href') || '', sourceCatalog.v2ex.baseUrl);
            const username = url.pathname.match(/^\/member\/([^/]+)\/?$/)?.[1];
            if (/^https?:$/.test(url.protocol) && /^(?:www\.)?v2ex\.com$/i.test(url.hostname) && username) {
              previousMention = decodeURIComponent(username);
              child.classList.remove(FORUM_USER_MENTION_CLASS);
              child.classList.add(REPLY_MENTION_CLASS);
            }
          } catch {
            /* Invalid member links remain ordinary content. */
          }
        }
        continue;
      }
      const text = child.textContent;
      if (!text.includes('#') || (!previousMention && !text.includes('@'))) {
        children?.push(child);
        previousMention = undefined;
        continue;
      }
      const firstContentIndex = previousMention ? text.search(/\S/) : -1;
      const pattern = /(?:@([A-Za-z0-9_-]{1,32})(\s+))?(#\s*(\d+))(?![\w]|\.\d)/g;
      let offset = 0;
      for (const match of text.matchAll(pattern)) {
        const index = match.index!;
        const username = match[1] || (index === firstContentIndex ? previousMention : undefined);
        const floor = Number(match[4]);
        if (
          !username ||
          !Number.isSafeInteger(floor) ||
          floor <= 0 ||
          (match[1] && index > 0 && /[\w@]/.test(text[index - 1]))
        )
          continue;
        children ??= parent.childNodes.slice(0, childIndex);
        if (index > offset) children.push(new TextNode(escapeHtmlText(text.slice(offset, index))));
        if (match[1]) {
          const mention = new HTMLElement('a', {});
          mention.setAttribute('href', `${sourceCatalog.v2ex.baseUrl}/member/${encodeURIComponent(username)}`);
          mention.setAttribute('class', REPLY_MENTION_CLASS);
          mention.set_content(escapeHtmlText(`@${username}`));
          children.push(mention, new TextNode(escapeHtmlText(match[2])));
        }
        const link = new HTMLElement('a', {});
        link.setAttribute('href', topicUrl);
        link.setAttribute('class', REPLY_FLOOR_CLASS);
        link.setAttribute('data-forum-reply-floor', String(floor));
        link.setAttribute('data-forum-reply-author', username);
        link.set_content(escapeHtmlText(match[3]));
        children.push(link);
        offset = index + match[0].length;
      }
      if (offset && children) {
        if (offset < text.length) children.push(new TextNode(escapeHtmlText(text.slice(offset))));
      } else children?.push(child);
      previousMention = undefined;
    }
    if (children) parent.set_content(children);
  }
}

function appendClass(link: HTMLElement, value: string) {
  const current = (link.attributes.class || '').trim();
  if (current && current.split(/\s+/).includes(value)) return;
  link.setAttribute('class', current ? `${current} ${value}` : value);
}

function referenceLabelRange(segments: ForumTextSegment[]) {
  const segment = segments[0];
  if (!segment) return { prefix: '', length: 0, label: () => '' };
  const { text, nonWhitespacePrefix: counts } = segment.tape;
  const first = counts[segment.start];
  const last = counts[segment.end];
  if (first === last) return { prefix: '', length: 0, label: () => '' };
  const boundary = (target: number) => {
    let low = segment.start + 1;
    let high = segment.end;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (counts[middle] < target) low = middle + 1;
      else high = middle;
    }
    return low;
  };
  const start = boundary(first + 1) - 1;
  const end = boundary(last);
  return {
    prefix: text.slice(start, Math.min(end, start + 2)),
    length: end - start,
    label: () => text.slice(start, end).replace(/\s+/g, ' ').trim()
  };
}

function createNodeSeekReferenceReader(root: HTMLElement, baseUrl?: string) {
  let text: ReturnType<typeof createForumTextIndex> | undefined;
  let allowRelative = false;
  if (baseUrl) {
    try {
      allowRelative = isNodeSeekHost(new URL(baseUrl).hostname);
    } catch {
      // An invalid base cannot establish the site of a relative link.
    }
  }
  return (link: HTMLElement) => {
    const href = link.getAttribute('href') || link.attributes.href || '';
    const target = href.trim();
    if (!target || (!allowRelative && !/^[a-z][a-z0-9+.-]*:/i.test(target) && !target.startsWith('//'))) return;
    let url: URL;
    try {
      url = new URL(target, baseUrl || `${sourceCatalog.nodeseek.baseUrl}/`);
    } catch {
      return;
    }
    if (!isNodeSeekHost(url.hostname)) return;
    const member = /^\/member\/*$/.test(url.pathname) && url.searchParams.get('t');
    const floor = /^\/post-\d+-\d+\/?$/i.test(url.pathname) && /^#\d+$/.test(url.hash);
    if (!member && !floor) return;

    // Build the text index only for member links and links to a particular floor.
    text ??= createForumTextIndex(root);
    const range = referenceLabelRange(text.range(link));
    if (member) {
      return /^@\S/.test(range.prefix) ? { type: 'mention' as const, label: range.label, href } : undefined;
    }
    if (range.length === url.hash.length && range.prefix[0] === '#' && range.label() === url.hash) {
      return { type: 'floor' as const, label: url.hash, href };
    }
  };
}

function leadingReplyReferenceParagraphHtml(
  paragraph: HTMLElement,
  readReference: ReturnType<typeof createNodeSeekReferenceReader>
) {
  const children = paragraph.childNodes;
  let index = 0;
  const nextReference = () => {
    while (index < children.length) {
      const child = children[index++];
      if (child instanceof HTMLElement) return nodeTagName(child) === 'a' ? readReference(child) : undefined;
      if (child.toString().trim()) return undefined;
    }
  };
  const mention = nextReference();
  if (mention?.type !== 'mention') return undefined;
  const floor = nextReference();
  if (floor?.type !== 'floor') return undefined;
  const restHtml = children.slice(index).join('').trimStart();
  const referenceHtml = [
    `<${FORUM_REPLY_REFERENCE_TAG}`,
    ` data-mention="${escapeHtmlAttribute(mention.label())}"`,
    ` data-floor="${escapeHtmlAttribute(floor.label)}"`,
    ` data-floor-href="${escapeHtmlAttribute(floor.href)}"`,
    ` data-user-href="${escapeHtmlAttribute(mention.href)}"`,
    `></${FORUM_REPLY_REFERENCE_TAG}>`
  ].join('');
  return restHtml ? `${referenceHtml}<p>${restHtml}</p>` : referenceHtml;
}

export function markNodeSeekReplyReferenceNodes(root: HTMLElement, baseUrl?: string) {
  const originalLinks = root.querySelectorAll('a[href]');
  if (!originalLinks.length) return false;
  let changed = false;
  const readReference = createNodeSeekReferenceReader(root, baseUrl);
  transformForumElements(root, root.querySelectorAll('p'), (paragraph) => {
    const replacementHtml = leadingReplyReferenceParagraphHtml(paragraph, readReference);
    if (replacementHtml) {
      changed = true;
      return forumElementReplacementNodes(paragraph, replacementHtml);
    }
  });
  // Replacing a leading reference reparses the rest of its paragraph, including any inline links.
  const links = changed ? root.querySelectorAll('a[href]') : originalLinks;
  const readInlineReference = changed ? createNodeSeekReferenceReader(root, baseUrl) : readReference;
  links.forEach((link) => {
    const info = readInlineReference(link);
    if (!info) return;
    appendClass(link, info.type === 'mention' ? REPLY_MENTION_CLASS : REPLY_FLOOR_CLASS);
    changed = true;
  });
  return changed;
}

export function normalizeRenderableHtml(html: string | undefined) {
  const clean = (html || '').trim();
  if (!clean) {
    return '<p></p>';
  }
  const normalized = escapeQuotedHtmlTagDelimiters(clean, { stripReplyReferences: true });
  if (/<\/?[A-Za-z][A-Za-z0-9:-]*(?=[\s/>])/.test(normalized)) {
    return markForumUserMentions(normalized);
  }
  return `<p>${escapeHtmlText(decodeHtmlEntities(normalized))}</p>`;
}
