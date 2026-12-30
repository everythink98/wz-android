import { HTMLElement, type Node } from 'node-html-parser';
import { yaohuoLinkParameter } from '@/domain/forum/topicLinkIdentity.cjs';
import type { RepliesResponse, TopicDetail, TopicPoll, TopicPollOption } from '@/domain/forum/models';
import {
  absoluteUrl,
  createClosestElementLookup,
  createForumTextIndex,
  elementText,
  forumNodeText,
  escapeHtmlFully,
  hasHtmlAncestor,
  hasHtmlClass,
  hasRenderableHtmlContent,
  htmlClassTokens,
  htmlElementAttributes,
  nodeTagName,
  parseHtml,
  parseForumContentHtml,
  parsePositiveInteger,
  textContentFromHtml,
  textExcerpt,
  transformForumDescendants,
  transformForumElements,
  walkHtmlElements,
  type ForumTextTape
} from '@/domain/forum/html';
import { prepareForumContentHtml, prepareSanitizedForumContent } from '@/domain/forum/topicContentSplit';
import { sanitizeContentHtmlWithRoot } from '@/domain/forum/contentSanitizer';
import { markYaohuoFaceImages, selectImageOriginalSource } from '@/domain/forum/forumContentMedia';
import { accessRequirementFromPlainText } from '@/domain/forum/accessRequirements';
import { resolveSafeHttpUrl } from '@/domain/forum/safeUrls';
import { annotateSourceDiagnosticSummary } from '@/platform/diagnostics/sourceDiagnosticSummary';
import {
  YAOHUO_BASE_URL as BASE_URL,
  extractYaohuoTopicParts as extractTopicParts,
  extractYaohuoUserIdFromHref as extractUserIdFromHref,
  nextYaohuoPage,
  parseYaohuoOpeningTarget,
  parseYaohuoRequestUrl,
  yaohuoEditLink,
  yaohuoBoardFromListLink,
  yaohuoPageNumber,
  yaohuoReportedTotalPages,
  yaohuoReplyForm,
  yaohuoUserUrl as userUrl
} from './protocol';
import { RestrictedTopicError } from '@/sources/sourceErrors';
import { normalizeYaohuoReplyDeletePath, YAOHUO_REPLY_DELETE_PATH, type YaohuoReplyDeletion } from './actionRequest';
import { parseYaohuoTopicPage, type YaohuoTopicPage } from '@/domain/forum/yaohuoTopicManagement';
import {
  categoryNames,
  yaohuoCount,
  parseYaohuoDate,
  topicTitle,
  yaohuoAuthorLevelLabel,
  yaohuoTrailingTimeText
} from './normalization';

function extractMarkedContent(html: string, start: string, end: string) {
  const marked = extractMarkedContentBounds(html, start, end);
  return marked ? marked.content : html;
}

const yaohuoDownloadContentPattern =
  /下载|网盘|提取码|提取密码|解压密码|访问码|夸克|百度云?|蓝奏|123云盘|迅雷|天翼云|阿里云盘|城通|apk\b|pan\.|quark|lanzou|123pan|aliyundrive|cloud\.189|ctfile|uc\.cn/i;

const yaohuoNonPostClassNames = new Set([
  'content',
  'subtitle',
  'line1',
  'line2',
  'listdata',
  'page',
  'pager',
  'nav',
  'footer',
  'header',
  'recontent',
  'list-reply',
  'forum-post',
  'louzhuxinxi'
]);

const yaohuoPostBoundaryTextPattern = /原站收藏|回复列表|更多回帖|评论内查找|写回复|只看楼主|只看带图|倒序/;
const yaohuoPostSectionSelector =
  'footer, form, nav, .footer, .header, .nav, .pager, .line1, .line2, .recontent, .list-reply, .forum-post, .louzhuxinxi';

const yaohuoStreamSelector = '[data-yh-stream="hls"][data-src], [data-yh-stream="flv"][data-src]';
const yaohuoRawNoticePattern = /<div\b[^>]*\sclass\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>([^<]*)<\/div\s*>/gi;

const yaohuoRawPostBoundaryPatterns = [
  /<(?:footer|form|nav)\b[^>]*>/i,
  /<[a-z][\w:-]*\b[^>]*?\sclass\s*=\s*["'](?:[^"']*\s)?(?:footer|header|nav|pager|list-reply|forum-post|louzhuxinxi|recontent|line[12])(?=[\s"'])[^"']*["'][^>]*>/i,
  /更多回帖\s*\(/i
];

function extractMarkedContentBounds(html: string, start: string, end: string) {
  const startIndex = html.indexOf(start);
  const contentStart = startIndex + start.length;
  const endIndex = html.indexOf(end, contentStart);
  return startIndex >= 0 && endIndex > contentStart
    ? { content: html.slice(contentStart, endIndex), endIndex: endIndex + end.length }
    : null;
}

function firstYaohuoRawPostBoundaryIndex(html: string) {
  const boundaryIndex =
    yaohuoRawPostBoundaryPatterns
      .map((pattern) => html.search(pattern))
      .filter((index) => index >= 0)
      .sort((left, right) => left - right)[0] ?? -1;
  const content = boundaryIndex < 0 ? html : html.slice(0, boundaryIndex);
  for (const match of content.matchAll(yaohuoRawNoticePattern)) {
    const [, doubleQuotedClasses, singleQuotedClasses, text] = match;
    if (
      (doubleQuotedClasses ?? singleQuotedClasses).split(/\s+/).includes('tipmini') &&
      yaohuoEditRecord(textContentFromHtml(text))
    ) {
      return match.index;
    }
  }
  return boundaryIndex;
}

function hasRenderableYaohuoPostContent(html: string) {
  if (!html) return false;
  return (
    hasRenderableHtmlContent(html) ||
    (/data-yh-stream/i.test(html) &&
      parseHtml(html)
        .querySelectorAll(yaohuoStreamSelector)
        .some((node) => Boolean(resolveSafeHttpUrl(node.getAttribute('data-src'), BASE_URL))))
  );
}

function extractRawYaohuoPostContent(html: string) {
  const marked = extractMarkedContentBounds(html, '<!--listS-->', '<!--listE-->');
  if (!marked) return;
  const rest = html.slice(marked.endIndex);
  const boundaryIndex = firstYaohuoRawPostBoundaryIndex(rest);
  const followingContent = (boundaryIndex >= 0 ? rest.slice(0, boundaryIndex) : rest).replace(
    /^\s*(?:<\/div>\s*)+/,
    ''
  );
  return { article: marked.content, following: followingContent };
}

function hasExcludedYaohuoClass(node: HTMLElement) {
  return String(node.getAttribute('class') || '')
    .toLowerCase()
    .split(/\s+/)
    .some((name) => yaohuoNonPostClassNames.has(name));
}

function collectFollowingYaohuoPostContent(mainContent: HTMLElement | null | undefined) {
  const parent = mainContent?.parentNode;
  if (!parent) {
    return [];
  }
  const chunks: string[] = [];
  let afterMainContent = false;
  for (const node of parent.childNodes) {
    if (node === mainContent) {
      afterMainContent = true;
      continue;
    }
    if (!afterMainContent) {
      continue;
    }
    const html = node.toString();
    const text = forumNodeText(node).replace(/\s+/g, ' ').trim();
    const element = node instanceof HTMLElement ? node : undefined;
    if (element?.matches('.tipmini') && yaohuoEditRecord(text)) break;
    if (!hasRenderableYaohuoPostContent(html)) continue;
    if (yaohuoPostBoundaryTextPattern.test(text) && !yaohuoDownloadContentPattern.test(`${text} ${html}`)) break;
    if (
      element &&
      (element.matches('footer, form, nav') ||
        hasExcludedYaohuoClass(element) ||
        /book_list\.aspx|book_re\.aspx/i.test(element.getAttribute('href') || ''))
    )
      break;
    const nestedBoundary = element?.querySelector(yaohuoPostSectionSelector);
    if (nestedBoundary) {
      const preceding = html.slice(0, html.indexOf(nestedBoundary.toString()));
      if (hasRenderableYaohuoPostContent(preceding)) chunks.push(parseHtml(preceding).toString());
      break;
    }
    chunks.push(html);
  }
  return chunks;
}

function yaohuoEditRecord(text: string) {
  const match = /^\{\s*(.+?)\(ID([1-9]\d*)\)\s*修改此帖\s*((?:\d{4}-)?\d{1,2}-\d{1,2}\s+\d{1,2}:\d{2})\s*\}$/u.exec(
    text
  );
  return match && { author: match[1].trim(), authorId: match[2], time: match[3] };
}

function collectYaohuoDownloadContent(root: ReturnType<typeof parseHtml>, mainContent: HTMLElement | null | undefined) {
  const mainAncestors = new Set<HTMLElement>();
  for (let node = mainContent; node; node = node.parentNode) mainAncestors.add(node);
  const boundaries = new Set(root.querySelectorAll(yaohuoPostSectionSelector));
  const boundaryAncestors = new Set<HTMLElement>();
  for (const section of boundaries)
    for (let parent = section.parentNode; parent && !boundaryAncestors.has(parent); parent = parent.parentNode)
      boundaryAncestors.add(parent);
  let textIndex: ReturnType<typeof createForumTextIndex> | undefined;
  const tapeMatches = new WeakMap<ForumTextTape, { start: number; end: number }[]>();
  const matchesText = (node: HTMLElement) => {
    textIndex ??= createForumTextIndex(root);
    const segment = textIndex.range(node)[0];
    if (!segment) return false;
    const { tape, start, end } = segment;
    let matches = tapeMatches.get(tape);
    if (!matches) {
      matches = [];
      const pattern = new RegExp(yaohuoDownloadContentPattern.source, 'gi');
      let match: RegExpExecArray | null;
      while ((match = pattern.exec(tape.text))) matches.push({ start: match.index, end: pattern.lastIndex });
      tapeMatches.set(tape, matches);
    }
    let low = 0;
    let high = matches.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (matches[middle].start < start) low = middle + 1;
      else high = middle;
    }
    const match = matches[low];
    return (
      Boolean(match && match.end <= end) ||
      yaohuoDownloadContentPattern.test(tape.text.slice(Math.max(start, end - 24), end))
    );
  };
  // Visit each candidate subtree once, then evaluate children before their parents.
  const rawMatches = new Map<Node, boolean>();
  const matchesRaw = (candidate: HTMLElement) => {
    if (!rawMatches.has(candidate)) {
      const nodes: Node[] = [candidate];
      for (let index = 0; index < nodes.length; index++) {
        const node = nodes[index];
        if (!(node instanceof HTMLElement)) continue;
        for (const child of node.childNodes) nodes.push(child);
      }
      for (const node of nodes.reverse()) {
        rawMatches.set(
          node,
          node instanceof HTMLElement
            ? yaohuoDownloadContentPattern.test(`${node.rawTagName} ${node.rawAttrs}`) ||
                node.childNodes.some((child) => rawMatches.get(child))
            : yaohuoDownloadContentPattern.test(node.toString())
        );
      }
    }
    return rawMatches.get(candidate);
  };
  const candidates = new Set(root.querySelectorAll('div, p, table, ul, ol, a'));
  const selected: HTMLElement[] = [];
  const remaining = [...root.children].reverse();
  let afterOpening = !mainContent;
  while (remaining.length) {
    const node = remaining.pop()!;
    if (node === mainContent) {
      afterOpening = true;
      continue;
    }
    if (boundaries.has(node) && !mainAncestors.has(node)) {
      if (afterOpening) break;
      continue;
    }
    if (
      afterOpening &&
      candidates.has(node) &&
      !mainAncestors.has(node) &&
      !boundaryAncestors.has(node) &&
      !hasExcludedYaohuoClass(node) &&
      (matchesRaw(node) || matchesText(node))
    ) {
      selected.push(node);
      continue;
    }
    const children = node.children;
    for (let index = children.length - 1; index >= 0; index--) remaining.push(children[index]);
  }
  return selected.map((node) => node.toString());
}

function appendYaohuoPostContent(
  contentHtml: string,
  root: ReturnType<typeof parseHtml>,
  mainContent: HTMLElement | null | undefined
) {
  const followingContent = collectFollowingYaohuoPostContent(mainContent);
  const extraHtml = followingContent.length ? followingContent : collectYaohuoDownloadContent(root, mainContent);
  return [contentHtml, ...extraHtml].filter(hasRenderableYaohuoPostContent).join('\n');
}

function yaohuoAttachmentTrailingNodes(node: HTMLElement, nextSiblings: Map<Node, Node | undefined>) {
  const trailing: Node[] = [];
  for (let sibling = nextSiblings.get(node); sibling; sibling = nextSiblings.get(sibling)) {
    if (!(sibling instanceof HTMLElement)) {
      if (isEmptyYaohuoBoundaryNode(sibling)) {
        trailing.push(sibling);
        continue;
      }
      break;
    }
    const attachmentClass = String(sibling.getAttribute('class') || '')
      .split(/\s+/)
      .some((name) => /^(?:attachment(?:info|number|name|itle|note)|download(?:name|link|url|count))$/i.test(name));
    if (!attachmentClass) break;
    trailing.push(sibling);
  }
  return trailing;
}

function yaohuoAttachmentHtml(node: HTMLElement, trailingNodes: readonly Node[]) {
  const scope = parseHtml(`${node.innerHTML}${trailingNodes.map((item) => String(item)).join('')}`);
  const summary = elementText(scope.querySelector('.attachmenSum'));
  const items = scope.querySelectorAll('.attachmentinfo');
  const itemHtml = (items.length ? items : [scope])
    .map((item) => {
      const title = elementText(item.querySelector('.attachmentitle, .attachmentname'));
      const count = elementText(item.querySelector('.downloadcount'));
      const note = elementText(item.querySelector('.attachmentNote'));
      const link = item.querySelector('a[href]');
      const href = resolveSafeHttpUrl(link?.getAttribute('href'), BASE_URL);
      const action = elementText(link) || '下载附件';
      if (!title && !href && !note) return '';
      return [
        '<div class="forum-attachment-item">',
        title ? `<div class="forum-attachment-title">${escapeHtmlFully(title)}</div>` : '',
        href || count
          ? `<div class="forum-attachment-actions">${
              href
                ? `<a class="forum-attachment-action" href="${escapeHtmlFully(href)}">${escapeHtmlFully(action)}</a>`
                : ''
            }${count ? `<span class="forum-attachment-count">${escapeHtmlFully(count)}</span>` : ''}</div>`
          : '',
        note ? `<div class="forum-attachment-note">${escapeHtmlFully(note)}</div>` : '',
        '</div>'
      ].join('');
    })
    .join('');
  return `<div class="forum-attachment">${
    summary ? `<div class="forum-attachment-meta">${escapeHtmlFully(summary)}</div>` : ''
  }${itemHtml}</div>`;
}

function isEmptyYaohuoBoundaryNode(node: Node) {
  if (!(node instanceof HTMLElement)) {
    return !forumNodeText(node).trim();
  }
  const tagName = String(node.rawTagName || node.tagName || '').toLowerCase();
  if (tagName === 'br') return true;
  return (
    ['div', 'p', 'span'].includes(tagName) && !node.querySelector('a[href]') && !hasRenderableHtmlContent('', node)
  );
}

// Equal-size candidates are disjoint: a nonempty div wrapper always increases serialized size.
function yaohuoSerializedLengths(root: HTMLElement) {
  const lengths = new Map<Node, number>();
  const nodes: Node[] = [];
  const pending: Node[] = [root];
  while (pending.length) {
    const node = pending.pop()!;
    nodes.push(node);
    if (node instanceof HTMLElement)
      for (let index = node.childNodes.length - 1; index >= 0; index--) pending.push(node.childNodes[index]);
  }
  for (const node of nodes.reverse()) {
    if (!(node instanceof HTMLElement) || (node.rawTagName && node.isVoidElement))
      lengths.set(node, node.toString().length);
    else {
      const own = node.rawTagName ? node.rawTagName.length * 2 + (node.rawAttrs ? node.rawAttrs.length + 1 : 0) + 5 : 0;
      lengths.set(node, own + node.childNodes.reduce((sum, child) => sum + lengths.get(child)!, 0));
    }
  }
  return lengths;
}

function trimYaohuoArticleBoundaries(root: HTMLElement) {
  const attachments = new Set(root.querySelectorAll('.forum-attachment'));
  const parents = new Set([root]);
  for (const attachment of attachments) if (attachment.parentNode) parents.add(attachment.parentNode);
  for (const parent of parents) {
    const kept: typeof parent.childNodes = [];
    let trimmedEnd = 0;
    const trimEnd = () => {
      while (kept.length > trimmedEnd && isEmptyYaohuoBoundaryNode(kept[kept.length - 1])) kept.pop();
      trimmedEnd = kept.length;
    };
    for (const node of parent.childNodes) {
      if (node instanceof HTMLElement && attachments.has(node)) trimEnd();
      if (parent === root && !kept.length) {
        if (isEmptyYaohuoBoundaryNode(node)) continue;
        trimmedEnd = 1;
      }
      kept.push(node);
    }
    if (parent === root) trimEnd();
    if (kept.length !== parent.childNodes.length) parent.set_content(kept);
  }
}

function normalizeYaohuoTopicContent(root: HTMLElement) {
  normalizeYaohuoStreams(root);
  const consumed = new Set<Node>();
  const siblingsByParent = new Map<HTMLElement, Map<Node, Node | undefined>>();
  transformForumDescendants(root, (node) => {
    if (consumed.has(node)) return [];
    if (!/(?:^|\s)attachment(?:\s|$)/.test(node.getAttribute('class') || '')) return;
    const parent = node.parentNode;
    let nextSiblings = parent ? siblingsByParent.get(parent) : undefined;
    if (!nextSiblings) {
      const siblings = parent?.childNodes || [];
      nextSiblings = new Map(siblings.map((sibling, index) => [sibling, siblings[index + 1]]));
      if (parent) siblingsByParent.set(parent, nextSiblings);
    }
    const trailingNodes = yaohuoAttachmentTrailingNodes(node, nextSiblings);
    for (const sibling of trailingNodes) consumed.add(sibling);
    return parseForumContentHtml(yaohuoAttachmentHtml(node, trailingNodes)).childNodes;
  });
  if (consumed.size) {
    for (const parent of new Set([...consumed].map((node) => node.parentNode).filter((node) => node !== null))) {
      if (parent) parent.set_content(parent.childNodes.filter((node) => !consumed.has(node)));
    }
  }
  trimYaohuoArticleBoundaries(root);
}

function normalizeYaohuoStreams(root: HTMLElement) {
  transformForumElements(root, root.querySelectorAll(yaohuoStreamSelector), (node) => {
    const format = node.getAttribute('data-yh-stream');
    const src = node.getAttribute('data-src');
    if (src)
      return parseForumContentHtml(
        '<video><source src="' +
          escapeHtmlFully(src) +
          '"' +
          (format === 'hls' ? ' type="application/vnd.apple.mpegurl"' : '') +
          '></video>'
      ).childNodes;
  });
}

function replyDeleteScript(root: HTMLElement) {
  const body = root.querySelector('body') || root;
  const configs = body.children.filter(
    (node) => node.tagName === 'SCRIPT' && /^\s*window\.replyDeleteConfig\s*=\s*\{/.test(node.rawText)
  );
  if (configs.length !== 1) return;
  return configs[0].rawText;
}

function yaohuoViewerConfig(root: HTMLElement, config = replyDeleteScript(root)) {
  if (!config) return;
  const userId = /\bmyUserId\s*:\s*['"]([1-9]\d*)['"]/.exec(config)?.[1];
  if (!userId) return;
  const value = (field: string) => {
    const raw = new RegExp('\\b' + field + '\\s*:\\s*(\\d+)\\s*[,}]').exec(config)?.[1];
    const fee = raw === undefined ? NaN : Number(raw) * 2;
    return Number.isSafeInteger(fee) ? fee : undefined;
  };
  const money = value('unitMoney'),
    experience = value('unitExp');
  const currency = /\bmoneyName\s*:\s*['"]([^'"\\\r\n]{1,24})['"]/.exec(config)?.[1];
  return {
    userId,
    fee: money !== undefined && experience !== undefined && currency ? { money, experience, currency } : undefined
  };
}

function readableYaohuoActivityText(value: unknown) {
  return textContentFromHtml(value)
    .replace(/(派币|礼金|每人|余|获赏)\s*(\d+)/g, '$1 $2')
    .replace(/(\d)\s*(已结束|已开始|进行中|未开始)/g, '$1 $2')
    .replace(/(\d)\s*(派币|礼金|每人|余|获赏)/g, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim();
}

const yaohuoAuthoredContent =
  '.bbscontent, .recontent, .list-reply, .line1, .line2, .post-content, .retext, blockquote';

function yaohuoActivitySummaryHtml(root: ReturnType<typeof parseHtml>) {
  const parts = ['.notification-text', '.paibi', '#stamp-badge, .post-badge']
    .map((selector) => root.querySelectorAll(selector).find((node) => !node.closest(yaohuoAuthoredContent)))
    .map((node) => (node ? readableYaohuoActivityText(node.toString()) : ''))
    .filter(Boolean);
  return parts.length
    ? `<blockquote>${parts.map((part) => `<p>${escapeHtmlFully(part)}</p>`).join('')}</blockquote>`
    : '';
}

const legacyVoteLinkSelector = 'a[href*="vid="]';

function legacyVoteText(node: HTMLElement) {
  const excluded = node.querySelectorAll(`${yaohuoAuthoredContent}, ${legacyVoteLinkSelector}`);
  return forumNodeText(node, new Set(excluded)).replace(/\s+/g, ' ').trim();
}

function parseVoteOptions(containers: readonly HTMLElement[]) {
  const options: TopicPollOption[] = [];
  const notices: string[] = [];
  const parenthesizedCount = /[（(]\s*(\d+)\s*票?\s*[）)]\s*$/;
  const trailingCount = /(^|\D)(\d+)\s*票\s*$/;
  const inContent = createClosestElementLookup(yaohuoAuthoredContent);
  const polls = containers.filter((node) => !inContent(node));
  for (const element of polls) {
    notices.push(legacyVoteText(element));
    element.querySelectorAll(legacyVoteLinkSelector).forEach((link) => {
      if (inContent(link)) return;
      const id = link.getAttribute('href')?.match(/[?&]vid=(\d+)/i)?.[1];
      const text = legacyVoteText(link);
      if (!id || !text) {
        return;
      }
      const count = yaohuoCount(text.match(parenthesizedCount)?.[1] || text.match(trailingCount)?.[2]);
      const label = text
        .replace(/^\[[^\]]+\]\s*/, '')
        .replace(parenthesizedCount, '')
        .replace(trailingCount, '$1')
        .trim();
      if (label) {
        options.push({
          id,
          label,
          ...(count === undefined ? {} : { count }),
          selected: /^\[(?:已投票?|已选|当前)\]/.test(text)
        });
      }
    });
  }
  const next = polls.at(-1)?.nextElementSibling;
  if (next && nodeTagName(next) === 'span' && !inContent(next)) notices.push(legacyVoteText(next));
  return { options, status: notices.join(' ') };
}

function parseYaohuoVoteChoiceLimits(text: string) {
  const min = parsePositiveInteger(text.match(/至少\s*(?:选择)?\s*(\d+)\s*项/i)?.[1]) || undefined;
  const max = parsePositiveInteger(text.match(/(?:最多\s*(?:选择)?|可选)\s*(\d+)\s*项/i)?.[1]) || undefined;
  return { min, max };
}

function parseVotePolls(
  root: ReturnType<typeof parseHtml>,
  topicId: string,
  voteContainer: HTMLElement | undefined,
  legacyVotes: readonly HTMLElement[]
): TopicPoll[] | undefined {
  const hasVoted = root.querySelector('body')?.getAttribute('data-has-voted') === 'true';
  if (voteContainer) {
    const choiceOptions: TopicPollOption[] = voteContainer
      .querySelectorAll('.vote-option-row')
      .flatMap((row, index) => {
        const button = row.querySelector('button.vote-button');
        const id = button?.getAttribute('data-vid') || '';
        const label = elementText(row.querySelector('.vote-option-text'));
        if (!/^\d+$/.test(id) || button?.getAttribute('data-id') !== topicId || !label) return [];
        const count = elementText(row.querySelector(`.VON${index + 1}`)).match(/\((\d+)\)/)?.[1];
        return [{ id, label, ...(count === undefined ? {} : { count: Number(count) }), selected: false }];
      });
    const readonly = !choiceOptions.length;
    const options = readonly
      ? voteContainer.querySelectorAll('.vote-option-result').flatMap((row, index) => {
          const label = elementText(row.querySelector('.vote-option-label'));
          if (!label) return [];
          const count = elementText(row.querySelector('.vote-chart-text')).match(/\((\d+)\)/)?.[1];
          return [
            {
              id: `yaohuo-${topicId}-result-${index + 1}`,
              label,
              ...(count === undefined ? {} : { count: Number(count) })
            }
          ];
        })
      : choiceOptions;
    if (!options.length) return undefined;
    const titleNode = voteContainer.querySelector('.vote-title');
    const title = titleNode?.getAttribute('data-title') || elementText(titleNode);
    const message = elementText(voteContainer.querySelector('.vote-message'));
    const status = [title, message].join(' ');
    const participants = title.match(/共有\s*([\d,]+)\s*人参与/)?.[1]?.replace(/,/g, '');
    const voted = hasVoted || /您(?:已经|已)投过票|您已投票/.test(message);
    const viewer = voted ? yaohuoViewerConfig(root) : undefined;
    return [
      {
        id: `yaohuo-${topicId}`,
        title: '投票',
        ...(viewer ? { viewerId: viewer.userId } : {}),
        voted,
        closed: /投票(?:已)?(?:结束|关闭|截止)|已结束投票/i.test(status),
        multiple: false,
        ...(readonly ? { readonly: true } : {}),
        ...(participants === undefined ? {} : { participantCount: Number(participants) }),
        options
      }
    ];
  }
  const { options, status } = parseVoteOptions(legacyVotes);
  if (!options.length) {
    return undefined;
  }
  const text = status + ' ' + elementText(root.querySelector('div.bbscontent'));
  const { min, max } = parseYaohuoVoteChoiceLimits(text);
  const voted = hasVoted || options.some((option) => option.selected) || /已投票|已经投票|您已投/i.test(status);
  const viewer = voted ? yaohuoViewerConfig(root) : undefined;
  const multiple = /多选|可选\s*\d+\s*项|至少\s*(?:选择\s*)?\d+\s*项|至少\s*选择|最多\s*(?:选择)?\s*\d+\s*项/i.test(
    text
  );
  return [
    {
      id: `yaohuo-${topicId}`,
      title: '投票',
      ...(viewer ? { viewerId: viewer.userId } : {}),
      voted,
      closed: /投票(?:已)?(?:结束|关闭|截止)|已结束投票/i.test(status),
      multiple,
      readonly: true,
      ...(min !== undefined ? { min } : {}),
      ...(max !== undefined ? { max } : {}),
      options
    }
  ];
}

const yaohuoAccessObject = '(?:(?:本|该|此)(?:帖子?|主题|内容|页面))';
const yaohuoReadAccess = `(?:(?:查看|阅读|访问)${yaohuoAccessObject}?|可见)`;
const yaohuoMissingPermission = '(?:(?:您|你)的?)?(?:权限(?:不足|不够)|(?:没有|暂无|无)(?:阅读|查看|访问)?权限)';
const yaohuoDeniedAccess = `(?:无法|不能|不可|无权|不允许)${yaohuoReadAccess}`;
const yaohuoLegacyAccessNotice = new RegExp(
  '^(?:' +
    [
      `${yaohuoMissingPermission}(?:[，,]?${yaohuoDeniedAccess})?`,
      `本帖已经被用户设为私有[，,]?${yaohuoMissingPermission}`,
      `(?:未登录(?:的?用户)?|游客|当前用户组)(?:${yaohuoDeniedAccess}|不可见)`,
      `${yaohuoAccessObject}?(?:请先|需要|需|须)?登录(?:(?:后才能|后才可|后可|后|才能|才可|可|再)${yaohuoReadAccess})?`,
      `(?:${yaohuoReadAccess}|${yaohuoAccessObject})?(?:需要|需|须)(?:用户)?(?:等级(?:达到|至少|为)?)?(?:Lv)?[0-9]+级?(?:以上)?(?:(?:后才能|后才可|后可|后|才可|才能|可)${yaohuoReadAccess})?(?:[，,]${yaohuoMissingPermission})?`
    ].join('|') +
    ')$',
  'i'
);

function yaohuoBodyAccessNotice(body: HTMLElement | null, html: string) {
  if (!body || /<(?:img|video|audio|iframe|blockquote|pre|code|button|form)\b/i.test(html)) return;
  const text = elementText(body);
  // Legacy pages put the site's restriction sentence in the same element as an authored article.
  const message = text
    .replace(/\s+/g, '')
    .replace(/^提示[:：]/, '')
    .replace(/[。！!]$/, '');
  return yaohuoLegacyAccessNotice.test(message) ? accessRequirementFromPlainText(text) : undefined;
}

export function parseYaohuoFavoriteRecordId(html: string, topicId: string | number) {
  const expectedTopicId = String(topicId).trim();
  if (!/^[1-9]\d*$/.test(expectedTopicId) || !yaohuoCount(expectedTopicId)) return undefined;
  return yaohuoFavoriteRecordInDocument(parseHtml(html), expectedTopicId);
}

const YAOHUO_FAVORITE_CONTENT_CLASS_PATTERN = /(?:^|\s)(?:bbscontent|recontent)(?:\s|$)/;
const YAOHUO_REPLY_CONTENT_CLASS_PATTERN = /(?:^|\s)(?:retext|post-content)(?:\s|$)/;
const YAOHUO_REPLY_ROW_CLASS_PATTERN = /(?:^|\s)(?:list-reply|line1|line2)(?:\s|$)/;

function isClassOrBlockquote(pattern: RegExp) {
  return (node: HTMLElement, tag = nodeTagName(node)) =>
    tag === 'blockquote' || Boolean(node.rawAttrs && pattern.test(node.getAttribute('class') || ''));
}

const isYaohuoReplyContentNode = isClassOrBlockquote(YAOHUO_REPLY_CONTENT_CLASS_PATTERN);
const isYaohuoFavoriteContentNode = isClassOrBlockquote(YAOHUO_FAVORITE_CONTENT_CLASS_PATTERN);

function elementsOutsideContent(root: HTMLElement, kind: 'reply' | 'favorite') {
  const isContent = kind === 'reply' ? isYaohuoReplyContentNode : isYaohuoFavoriteContentNode;
  if (hasHtmlAncestor(root, (current) => isContent(current))) return [];
  const results: HTMLElement[] = [];
  walkHtmlElements(root, (node, tag) => {
    if (isContent(node, tag)) return false;
    if (kind === 'favorite') {
      if (hasHtmlClass(node, 'modern-list-item')) results.push(node);
      return;
    }
    if (!node.rawAttrs) return;
    const isLegacyOrModernRow =
      tag === 'div' &&
      (YAOHUO_REPLY_ROW_CLASS_PATTERN.test(node.getAttribute('class') || '') ||
        (hasHtmlClass(node, 'forum-post') &&
          node.parentNode instanceof HTMLElement &&
          hasHtmlClass(node.parentNode, 'forum-container') &&
          node.parentNode.parentNode instanceof HTMLElement &&
          hasHtmlClass(node.parentNode.parentNode, 'recontent')));
    if (
      isLegacyOrModernRow ||
      (node.hasAttribute('data-reply-id') &&
        node.hasAttribute('data-floor') &&
        hasHtmlAncestor(node.parentNode, (current) => hasHtmlClass(current, 'recontent')))
    ) {
      results.push(node);
    }
  });
  return results;
}

function favoriteRecordIds(item: HTMLElement) {
  const controls = item.querySelectorAll('[data-fav-id]');
  if (item.hasAttribute('data-fav-id')) controls.push(item);
  const records = new Set<number>();
  for (const control of controls) {
    const record = yaohuoCount(control.getAttribute('data-fav-id'));
    if (!record) return new Set<number>();
    records.add(record);
  }
  return records;
}

export function yaohuoFavoriteRecordInDocument(root: HTMLElement, expectedTopicId: string) {
  if (!yaohuoCount(expectedTopicId)) return;
  const rows = elementsOutsideContent(root, 'favorite').map((item) => ({
    topics: new Set(
      item
        .querySelectorAll('a[href]')
        .map((link) => extractTopicParts(link.getAttribute('href')).id)
        .filter(Boolean)
    ),
    records: favoriteRecordIds(item)
  }));
  const matches = rows.filter((row) => row.topics.has(expectedTopicId));
  const match = matches[0];
  if (matches.length !== 1 || match.topics.size !== 1 || match.records.size !== 1) return;
  const [record] = match.records;
  if (!rows.some((row) => row !== match && row.records.has(record))) return record;
}

const replyRowClasses = new Set(['list-reply', 'line1', 'line2']);
const siteNoticeClasses = new Set(['notice', 'tip', 'tipmini', 'alert']);

export function yaohuoTopicControls(root: HTMLElement) {
  const notices: HTMLElement[] = [];
  const links: HTMLElement[] = [];
  let voteContainer: HTMLElement | undefined;
  let authorSection: HTMLElement | undefined;
  let authorLink: HTMLElement | undefined;
  const legacyVotes: HTMLElement[] = [];
  let emptyReplies = false;
  // The site uses different exclusion zones for notices, navigation and the empty-replies marker.
  const pending = [{ node: root, allowNavigation: true, allowPoll: true }];
  while (pending.length) {
    const entry = pending.pop()!;
    const { node } = entry;
    const tag = node.rawTagName?.toLowerCase();
    const classes = node.getAttribute('class')?.split(/\s+/) ?? [];
    if (tag === 'blockquote' || classes.includes('bbscontent')) continue;
    const allowNavigation = entry.allowNavigation && !classes.includes('recontent');
    const allowPoll = allowNavigation && entry.allowPoll && !classes.some((name) => replyRowClasses.has(name));
    if (allowPoll) {
      if (tag === 'div' && (classes.includes('subtitle') || classes.includes('louzhuxinxi'))) authorSection ??= node;
      if (
        !authorLink &&
        tag === 'a' &&
        /userinfo|touserid/i.test(node.getAttribute('href') || '') &&
        node.closest('div.subtitle')
      )
        authorLink = node;
      if (classes.some((name) => siteNoticeClasses.has(name))) notices.push(node);
      if (!voteContainer && classes.includes('vote-container')) voteContainer = node;
      if (classes.includes('toupiao')) legacyVotes.push(node);
    }
    if (allowNavigation && tag === 'a' && node.hasAttribute('href')) links.push(node);
    if (!emptyReplies && tag === 'div' && classes.includes('view-no-reply-tip')) {
      emptyReplies = /^暂无回复/.test(elementText(node.querySelector('.view-no-reply-text')));
    }
    const children = node.children;
    for (let index = children.length - 1; index >= 0; index--)
      pending.push({ node: children[index], allowNavigation, allowPoll });
  }
  return { emptyReplies, links, notices, voteContainer, legacyVotes, authorLink, authorSection };
}

export function yaohuoTopicHeader(root: HTMLElement) {
  const content = root.querySelector('div.content');
  const header = content?.querySelector(':scope > .Postinfo');
  const contentText = header
    ? elementText(header)
    : (content?.childNodes ?? [])
        .filter((node) => !(node instanceof HTMLElement) || node.matches('span, br, b, strong, time, a, font'))
        .map((node) => forumNodeText(node))
        .join(' ');
  return { contentText, title: topicTitle(root, contentText) || '' };
}

export function yaohuoTopicCategoryId(
  root: HTMLElement,
  id: string,
  url?: string,
  links?: readonly HTMLElement[],
  use: 'read' | 'edit' = 'read'
) {
  const formClassId = yaohuoReplyForm(root, id, url || BASE_URL)?.fields.get('classid');
  if (formClassId) return formClassId;
  const urlClassId = use === 'read' ? extractTopicParts(url).classId : undefined;
  let navigationClassId;
  for (const link of links ?? yaohuoTopicControls(root).links) {
    const href = link.getAttribute('href') || '';
    if (!/[?&]classid=/i.test(href)) continue;
    const parts = extractTopicParts(href);
    if (
      parts.id === id &&
      parts.classId &&
      (use === 'edit' ? /^[1-9]\d*$/.test(parts.classId) : parsePositiveInteger(parts.classId))
    )
      return parts.classId;
    if (!navigationClassId && link.closest('.Postinfo, .subtitle, .post-navigation'))
      navigationClassId = yaohuoBoardFromListLink(href, url);
  }
  return parsePositiveInteger(urlClassId) ? urlClassId : navigationClassId;
}

function yaohuoReplyNavigation(root: HTMLElement, links: readonly HTMLElement[], id: string) {
  let latestReplyFloor = 0;
  let canEdit = false;
  let yaohuoManagement: YaohuoTopicPage | undefined;
  let replyCount: number | undefined;
  const countPattern = /^更多回帖\s*[（(](\d+)[）)]$/;
  for (const link of links) {
    const href = link.getAttribute('href') || '';
    const text = elementText(link);
    if (text === '管理') yaohuoManagement ??= parseYaohuoTopicPage(href, 'manage', id);
    canEdit ||= Boolean(yaohuoManagement || yaohuoEditLink(href, id));
    const count = text.match(countPattern);
    if ((!count && !/[?&](?:tofloor|reply)=/i.test(href)) || extractTopicParts(href).id !== id) continue;
    if (count) replyCount ??= yaohuoCount(count[1]);
    const floor = yaohuoCount(href.match(/[?&](?:tofloor|reply)=(\d+)(?=&|#|$)/i)?.[1]) ?? 0;
    latestReplyFloor = Math.max(latestReplyFloor, floor);
  }
  if (!latestReplyFloor && replyCount === undefined) {
    for (const node of (root.querySelector('body') ?? root).childNodes) {
      if (node.nodeType !== 3) continue;
      const match = forumNodeText(node).trim().match(countPattern);
      if (match) {
        replyCount = Number(match[1]);
        break;
      }
    }
  }
  return { canEdit, yaohuoManagement, latestReplyFloor, replyCount: latestReplyFloor || replyCount };
}

type TopicLocation = { id: string; url?: string };

// Keep the site's controls outside the article even when their action is unrecognized.
function yaohuoOpeningLinks(main: HTMLElement | null) {
  const article = main?.parentNode;
  if (!article?.matches('body > #book-view-content.content') || !main?.querySelector('#KL_show_next_list')) return [];
  const box = article.nextElementSibling;
  return box?.matches('div.btBox') ? box.querySelectorAll(':scope > div.bt1 > a#KL_loadmore') : [];
}

// Capture numeric fields, never a script or an arbitrary URL from authored HTML.
function yaohuoPageControl(links: HTMLElement[], id: string, categoryId?: string) {
  if (links.length !== 1) return;
  const action = links[0].getAttribute('onclick')?.trim() ?? '';
  // The site's second numeric argument is unused for navigation.
  const match =
    /^KL_show_next\s*\(\s*'(\d+)'\s*,\s*'\d+'\s*,\s*'(\d+)'\s*,\s*'(\/(?!\/)[^'\\\s]+)'\s*,\s*'vpage'\s*\)\s*;?$/.exec(
      action
    );
  if (!match) return;
  const [, count, position, href] = match;
  const target = parseYaohuoOpeningTarget(href, id);
  const page = yaohuoPageNumber(position);
  const total = yaohuoPageNumber(count);
  if (!target || !page || page > total || (categoryId && target.categoryId !== categoryId)) return;
  return { ...target, page, total };
}

function yaohuoOpeningAccess(main: HTMLElement | null, notices: HTMLElement[]) {
  return (
    notices.map((notice) => accessRequirementFromPlainText(elementText(notice))).find(Boolean) ||
    yaohuoBodyAccessNotice(main, main?.innerHTML ?? '')
  );
}

function prepareYaohuoOpeningImages(root: HTMLElement) {
  const images = root.querySelectorAll('img');
  if (!images.length) return;
  // A placeholder alone can produce a layout row. Resolve the same lazy and
  // full-size image candidates as the renderer before rejecting an empty page.
  const usable = images.some((image) => {
    const attrs = htmlElementAttributes(image);
    return attrs.alt?.trim() || attrs.title?.trim() || selectImageOriginalSource(attrs);
  });
  if (!usable && !elementText(root) && !root.querySelector('a[href] img')) {
    transformForumElements(root, images, () => []);
    if (!hasRenderableHtmlContent('', root)) root.set_content([]);
    return;
  }
  markYaohuoFaceImages(root);
}

export function appendYaohuoOpeningPage(root: HTMLElement, html: string, topic: TopicDetail) {
  const cursor = topic.yaohuoContinuation;
  if (!cursor) throw new Error('当前主题没有更多正文');
  const main = root.querySelector('div.bbscontent');
  const { notices, links } = yaohuoTopicControls(root);
  const accessRequirement = yaohuoOpeningAccess(main, notices);
  if (accessRequirement) {
    throw new RestrictedTopicError(
      {
        id: topic.id,
        source: 'yaohuo',
        title: topic.title,
        url: topic.url,
        author: '',
        createdAt: '',
        accessRequirement,
        contentHtml: '',
        replies: []
      },
      new Error('当前账号无法继续阅读该主题')
    );
  }
  const categoryId = yaohuoTopicCategoryId(root, topic.id, undefined, links);
  const control = yaohuoPageControl(yaohuoOpeningLinks(main), topic.id, categoryId);
  if (
    !main ||
    !control ||
    control.categoryId !== cursor.categoryId ||
    control.listPage !== cursor.listPage ||
    control.page !== cursor.page + 1 ||
    control.total !== cursor.total
  )
    throw new Error('妖火未确认请求的正文页');
  const marked = extractMarkedContentBounds(html.slice(...main.range), '<!--listS-->', '<!--listE-->');
  const part = sanitizeContentHtmlWithRoot(
    marked?.content ?? '',
    BASE_URL,
    normalizeYaohuoTopicContent,
    prepareYaohuoOpeningImages
  );
  if (!hasRenderableHtmlContent(part.contentHtml, part.root)) throw new Error('妖火未返回该页正文，请重试');
  const article = topic.contentHtml.slice(0, cursor.insertAt) + '\n' + part.contentHtml;
  const contentHtml = article + topic.contentHtml.slice(cursor.insertAt);
  const preparedContent = prepareForumContentHtml(contentHtml, {
    source: 'yaohuo',
    topicId: topic.id,
    role: 'opening',
    polls: topic.polls
  });
  return {
    contentHtml,
    preparedContent,
    yaohuoContinuation: control.page < control.total ? { ...control, insertAt: article.length } : undefined
  };
}

export function parseYaohuoTopicDocument(root: HTMLElement, html: string, { id, url }: TopicLocation): TopicDetail {
  const {
    links,
    notices: siteNotices,
    voteContainer,
    legacyVotes,
    authorLink,
    authorSection,
    emptyReplies
  } = yaohuoTopicControls(root);
  const bbsContentElement = root.querySelector('div.bbscontent');
  const bbsContent = bbsContentElement?.innerHTML || '';
  const activitySummaryHtml = yaohuoActivitySummaryHtml(root);
  const board = yaohuoTopicCategoryId(root, id, url, links);
  const pageLinks = yaohuoOpeningLinks(bbsContentElement);
  const control = yaohuoPageControl(pageLinks, id, board);
  // Attachments can follow .bbscontent inside the same #book-view-content.
  const raw = extractRawYaohuoPostContent(
    pageLinks.length && bbsContentElement?.parentNode
      ? html.slice(bbsContentElement.range[0], bbsContentElement.parentNode.range[1])
      : html
  );
  const firstPage = raw && control?.page === 1 && control.page < control.total ? control : undefined;
  const postContentHtml =
    firstPage && raw
      ? raw.article
      : (raw && [raw.article, raw.following].filter(hasRenderableYaohuoPostContent).join('\n')) ||
        appendYaohuoPostContent(
          extractMarkedContent(bbsContent, '<!--listS-->', '<!--listE-->'),
          root,
          bbsContentElement
        );
  const contentHtml = [activitySummaryHtml, postContentHtml].filter(hasRenderableYaohuoPostContent).join('\n');
  const { title, contentText } = yaohuoTopicHeader(root);
  const classId = board || control?.categoryId;
  const author = elementText(authorLink) || elementText(authorSection?.querySelector('a'));
  const authorHref = authorLink?.getAttribute('href') || '';
  const authorId = extractUserIdFromHref(authorHref);
  const authorLevelLabel = yaohuoAuthorLevelLabel(elementText(authorSection));
  const createdAt = parseYaohuoDate(
    contentText.match(/(?:\[时间\]|\(阅\s*\d+\))\s*((?:\d{4}[-/])?\d{1,2}[-/]\d{1,2}\s+\d{1,2}:\d{1,2})/)?.[1]
  );
  const polls = parseVotePolls(root, String(id || ''), voteContainer, legacyVotes);
  const accessRequirement = yaohuoOpeningAccess(bbsContentElement, siteNotices);
  const { canEdit, yaohuoManagement, latestReplyFloor, replyCount } = yaohuoReplyNavigation(root, links, String(id));
  const siteElements = (selector: string) =>
    root.querySelectorAll(selector).filter((node) => node.parentNode === root || node.parentNode?.tagName === 'BODY');
  const notices = siteElements('div.tipmini').map(elementText);
  const closed = notices.some((text) => /\(ID\d+\)结束原因[:：]/.test(text));
  const editHistory = notices.flatMap((text) => yaohuoEditRecord(text) || []);
  const options = {
    baseUrl: BASE_URL,
    polls,
    role: 'opening' as const,
    source: 'yaohuo' as const,
    topicId: String(id || ''),
    transformRoot: (contentRoot: HTMLElement) => {
      if (voteContainer && polls?.length) {
        const originalPollHtml = voteContainer.toString();
        const lengths = yaohuoSerializedLengths(contentRoot);
        transformForumElements(contentRoot, contentRoot.querySelectorAll('.vote-container'), (node) =>
          lengths.get(node) === originalPollHtml.length && node.toString() === originalPollHtml ? [] : undefined
        );
      }
      normalizeYaohuoTopicContent(contentRoot);
    },
    afterSanitizeRoot: prepareYaohuoOpeningImages
  };
  let preparedContent;
  let yaohuoContinuation;
  if (firstPage && raw && !accessRequirement) {
    const sanitize = (text: string) =>
      sanitizeContentHtmlWithRoot(text, BASE_URL, options.transformRoot, options.afterSanitizeRoot).contentHtml;
    const article = sanitize(contentHtml);
    const following = sanitize(raw.following);
    yaohuoContinuation = { ...firstPage, insertAt: article.length };
    preparedContent = prepareForumContentHtml([article, following].filter(Boolean).join('\n'), options);
  } else {
    preparedContent = prepareSanitizedForumContent(contentHtml, options);
  }
  const result: TopicDetail = {
    ...(editHistory.length ? { editHistory } : {}),
    source: 'yaohuo',
    id: String(id || ''),
    title,
    author,
    authorId,
    authorUrl: authorId ? userUrl(authorId) : authorHref ? absoluteUrl(authorHref, BASE_URL) : undefined,
    categoryId: classId,
    category: classId ? categoryNames.get(classId) : undefined,
    url: url || `${BASE_URL}/bbs-${id}.html`,
    createdAt,
    closed,
    canEdit,
    ...(yaohuoManagement && (!classId || yaohuoManagement.categoryId === classId) ? { yaohuoManagement } : {}),
    replyCount: emptyReplies ? 0 : replyCount,
    ...(emptyReplies || latestReplyFloor > 0 ? { replyWatermark: emptyReplies ? 0 : latestReplyFloor } : {}),
    viewCount: yaohuoCount(contentText.match(/\(阅\s*(\d+)\)/)?.[1]),
    excerpt: textExcerpt(contentHtml),
    contentHtml: preparedContent.contentHtml,
    preparedContent,
    ...(yaohuoContinuation && { yaohuoContinuation }),
    replies: [],
    ...(authorLevelLabel ? { authorLevelLabel } : {}),
    ...(accessRequirement ? { accessRequirement } : {}),
    ...(polls ? { polls } : {})
  };
  const validCount =
    (postContentHtml && preparedContent.contentPlan.rows.length) || polls?.length || accessRequirement ? 1 : 0;
  return annotateSourceDiagnosticSummary(result, {
    parserVariant: 'html-topic',
    candidateCount: 1,
    validCount
  });
}

function parseFloor(value: string) {
  const text = value.replace(/楼/g, '').trim();
  if (text === '沙发') return 1;
  if (text === '椅子') return 2;
  if (text === '板凳') return 3;
  const floor = Number(text);
  return Number.isSafeInteger(floor) && floor > 0 ? floor : undefined;
}

const replyContent = '.retext, .post-content, blockquote';
const replyControl = `:not(:is(${replyContent}), :is(${replyContent}) *)`;

function explicitReplyFloor(row: HTMLElement, floorNumber0: HTMLElement | undefined) {
  const floor =
    yaohuoCount(row.getAttribute('data-floor')) ||
    yaohuoCount(row.getAttribute('id')?.match(/^floor-(\d+)$/i)?.[1]) ||
    yaohuoCount(floorNumber0?.getAttribute('title')?.match(/原\s*(\d+)\s*楼/i)?.[1]);
  if (floor) return floor;
  // A legacy marker can span several inline nodes, but it must precede the reply body.
  const pending: Node[] = [row];
  const prefix: string[] = [];
  while (pending.length) {
    const node = pending.pop()!;
    if (node instanceof HTMLElement && isYaohuoReplyContentNode(node)) break;
    if (node.childNodes.length) {
      for (let i = node.childNodes.length - 1; i >= 0; i--) pending.push(node.childNodes[i]);
    } else {
      const text = forumNodeText(node);
      prefix.push(text);
      if (text.includes(']')) break;
    }
  }
  return parseFloor(prefix.join('').match(/^\s*\[(沙发|椅子|板凳|\d+楼?)\]/)?.[1] || '');
}

function yaohuoReplyContentHtml({ row, authorLink, remoney, retext }: YaohuoReplyHeader, targetLabel?: HTMLElement) {
  const rewardHtml = remoney?.toString() || '';
  const body = row.children.find((child) => hasHtmlClass(child, 'post-content'));
  if (body && targetLabel?.parentNode === body) {
    const next = targetLabel.nextElementSibling;
    const colon = next && hasHtmlClass(next, 'recolon') ? next : undefined;
    return rewardHtml + body.childNodes.filter((node) => node !== targetLabel && node !== colon).join('');
  }
  const replyTextHtml = body?.innerHTML ?? retext?.innerHTML;
  if (rewardHtml || replyTextHtml !== undefined) {
    return `${rewardHtml}${replyTextHtml || ''}`;
  }
  const authorHtml = authorLink?.toString() || '';
  const contentOnly = row.innerHTML
    .replace(/^\s*\[\s*(?:<a\b[^>]*>\s*)?(沙发|椅子|板凳|\d+楼?)\s*(?:<\/a>\s*)?\]\s*/i, '')
    .replace(/^\s*\[\s*<a\b[^>]*book_re\.aspx[^>]*(?:reply=|touserid=)[^>]*>[\s\S]*?<\/a>\s*\]\s*/i, '');
  const authorIndex = authorHtml ? contentOnly.lastIndexOf(authorHtml) : -1;
  if (authorIndex >= 0) return contentOnly.slice(0, authorIndex);
  const timestamp = yaohuoTrailingTimeText(contentOnly);
  return timestamp ? contentOnly.slice(0, contentOnly.lastIndexOf(timestamp)) : contentOnly;
}

function yaohuoReplyDeletePath(row: HTMLElement, floor: number | undefined, url?: string) {
  const children = row.children;
  const bodyIndex = children.findIndex((child) => hasHtmlClass(child, 'retext') || hasHtmlClass(child, 'post-content'));
  const legacyHeader = new Set<HTMLElement>();
  if (bodyIndex === -1 && floor !== undefined && YAOHUO_REPLY_ROW_CLASS_PATTERN.test(row.getAttribute('class') || '')) {
    for (const child of row.childNodes) {
      if (child instanceof HTMLElement) {
        if (
          nodeTagName(child) === 'a' &&
          child.hasAttribute('href') &&
          (hasHtmlClass(child, 'replyicon') ||
            hasHtmlClass(child, 'delete-myfloor') ||
            /^(?:删|删除|删除回复)$/.test(elementText(child)))
        )
          legacyHeader.add(child);
        else if (
          !hasHtmlClass(child, 'floornumber') &&
          !hasHtmlClass(child, 'floornumber0') &&
          !/^[\[\]【】#\d楼层\s]*$/.test(elementText(child))
        )
          break;
      } else if (!/^[\[\]【】#\d楼层\s]*$/.test(forumNodeText(child))) break;
    }
    if (
      !row.hasAttribute('data-reid') &&
      !row.hasAttribute('data-reply-id') &&
      ![...legacyHeader].some((link) => hasHtmlClass(link, 'replyicon') || hasHtmlClass(link, 'delete-myfloor'))
    )
      legacyHeader.clear();
  }
  const controls = children.flatMap((child, index) => {
    if (hasHtmlClass(child, 'admin-actions') || hasHtmlClass(child, 'user-remanage'))
      return child.querySelectorAll(`a[href]${replyControl}`);
    // On the legacy page the action anchors are direct siblings before the authored body.
    return ((index < bodyIndex && !hasHtmlClass(row, 'forum-post')) || legacyHeader.has(child)) &&
      nodeTagName(child) === 'a' &&
      child.hasAttribute('href')
      ? [child]
      : [];
  });
  const deletes = controls.filter((link) => /book_re_del\.aspx/i.test(link.getAttribute('href') || ''));
  if (!deletes.length) return '';
  try {
    const replyLink = controls.find(
      (link) => hasHtmlClass(link, 'replyicon') && /book_re\.aspx/i.test(link.getAttribute('href') || '')
    );
    const replyUrl = replyLink && new URL(replyLink.getAttribute('href')!, url || BASE_URL);
    const replyTopic = replyUrl && extractTopicParts(replyUrl.href).id;
    const topicId = extractTopicParts(url).id || replyTopic;
    const replyFloor = replyUrl?.searchParams.get('reply');
    if (
      !topicId ||
      (replyTopic && replyTopic !== topicId) ||
      (replyFloor && floor !== undefined && Number(replyFloor) !== floor)
    )
      return '';
    const replyId = row.getAttribute('data-reid') ?? row.getAttribute('data-reply-id');
    const paths = new Set(
      deletes.map((link) =>
        normalizeYaohuoReplyDeletePath(new URL(link.getAttribute('href')!, url || BASE_URL).href, { topicId, replyId })
      )
    );
    return paths.size === 1 ? [...paths][0]! : '';
  } catch {
    return '';
  }
}

function yaohuoReplyTarget(href: string, byFloor: ReadonlyMap<number, YaohuoReplyHeader>, url?: string) {
  const destination = parseYaohuoRequestUrl(href, url);
  if (!destination) return;
  const currentId = extractTopicParts(url).id;
  const targetId = extractTopicParts(destination.href).id;
  if (
    currentId &&
    targetId !== currentId &&
    (!href.startsWith('?') || yaohuoLinkParameter(destination, 'id') !== undefined)
  )
    return;
  const floor = yaohuoCount(yaohuoLinkParameter(destination, 'tofloor') ?? undefined);
  if (!floor) return;
  const target = byFloor.get(floor);
  if (!target?.author) return { floor };
  return {
    floor,
    author: {
      name: target.author,
      ...(target.authorId ? { id: target.authorId, url: userUrl(target.authorId) } : {})
    }
  };
}

type YaohuoReplyHeader = ReturnType<typeof yaohuoReplyHeader>;

function yaohuoReplyHeader(row: HTMLElement) {
  const value = row.getAttribute('data-reply-id');
  const commentId =
    value && /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : undefined;
  const header = row.children.find((child) => hasHtmlClass(child, 'post-header'));
  const closestReplyLabel = createClosestElementLookup(
    (node) => hasHtmlClass(node, 'reother') || hasHtmlClass(node, 'replay-other')
  );
  const excludedTargetContainer = createClosestElementLookup(
    (node) => nodeTagName(node) === 'blockquote' || hasHtmlClass(node, 'retext')
  );
  const inContent = createClosestElementLookup(isYaohuoReplyContentNode);
  const fields: Record<string, HTMLElement | undefined> = {};
  let hasReplyContent = false,
    hasDeleteAnchor = false,
    targetLink: { href: string; label: HTMLElement } | undefined;
  const inHeader = (node: HTMLElement) => Boolean(header && hasHtmlAncestor(node.parentNode, (a) => a === header));
  walkHtmlElements(row, (node, tag) => {
    const classes = htmlClassTokens(node);
    if (!hasReplyContent && (tag === 'blockquote' || classes?.includes('retext') || classes?.includes('post-content')))
      hasReplyContent = true;
    if (classes?.includes('retext') && !fields.retext && node.parentNode && !inContent(node.parentNode))
      fields.retext = node;
    if (classes && !inContent(node)) {
      for (const name of ['floornumber0', 'renick', 'remoney', 'retime'] as const)
        if (!fields[name] && classes.includes(name)) fields[name] = node;
      if (!fields.postDate && classes.includes('post-date') && inHeader(node)) fields.postDate = node;
    }
    if (tag !== 'a' || !node.rawAttrs) return;
    const href = node.getAttribute('href');
    if (!href) return;
    if (!hasDeleteAnchor && /book_re_del\.aspx/i.test(href)) hasDeleteAnchor = true;
    if (href.includes('userinfo') && !inContent(node)) {
      if (inHeader(node)) {
        fields.headerUserLink ??= node;
        if (!fields.headerNickUserLink && hasHtmlAncestor(node.parentNode, (a) => hasHtmlClass(a, 'user-nick')))
          fields.headerNickUserLink = node;
      } else if (!header && !commentId) {
        if (!fields.renickUserLink && hasHtmlAncestor(node.parentNode, (a) => hasHtmlClass(a, 'renick')))
          fields.renickUserLink = node;
        if (node.parentNode === row) fields.directUserLink = node;
      }
    }
    if (!targetLink && /[?&]tofloor=/i.test(href) && node.parentNode && !excludedTargetContainer(node)) {
      const label = closestReplyLabel(node.parentNode);
      if (label) targetLink = { href, label };
    }
  });
  const floor = explicitReplyFloor(row, fields.floornumber0);
  const authorLink =
    header || commentId
      ? fields.headerNickUserLink || fields.headerUserLink
      : fields.renickUserLink || fields.directUserLink;
  const author = elementText(authorLink) || elementText(fields.renick);
  const authorId = extractUserIdFromHref(authorLink?.getAttribute('href'));
  return {
    row,
    floor,
    commentId,
    header,
    authorLink,
    author,
    authorId,
    timeElement: fields.postDate ?? fields.retime,
    remoney: fields.remoney,
    retext: fields.retext,
    hasReplyContent,
    hasDeleteAnchor,
    targetLink
  };
}

function replyDeletionQuote(row: HTMLElement, viewer: ReturnType<typeof yaohuoViewerConfig>) {
  const attachments = row.getAttribute('data-attach-count');
  if (
    !viewer?.fee ||
    attachments === undefined ||
    !/^\d+$/.test(attachments) ||
    !Number.isSafeInteger(Number(attachments))
  )
    return;
  return { userId: viewer.userId, ...viewer.fee, attachments: Number(attachments) };
}

export function yaohuoReplyDeletionBody(root: HTMLElement, pageUrl: string, target: YaohuoReplyDeletion) {
  const { topicId, classId, replyId, floor, quote } = target;
  const script = replyDeleteScript(root);
  if (!script) throw new Error('无法读取妖火删除验证信息，请刷新原帖后重试');
  const viewer = yaohuoViewerConfig(root, script);
  if (!viewer || viewer.userId !== quote.userId) throw new Error('无法确认妖火账号，请刷新原帖后重试');
  const endpoint = /\bendpoint\s*:\s*['"]([^'"\\\r\n]+)['"]/.exec(script)?.[1];
  const token = /\btoken\s*:\s*['"]([^'"\\\r\n]+)['"]/.exec(script)?.[1];
  if (
    endpoint !== YAOHUO_REPLY_DELETE_PATH ||
    !token?.trim() ||
    ['endpoint', 'token', 'myUserId', 'unitMoney', 'unitExp', 'moneyName'].some(
      (key) => script.split(new RegExp('\\b' + key + '\\s*:')).length !== 2
    )
  )
    throw new Error('无法读取妖火删除验证信息，请刷新原帖后重试');

  const rows = elementsOutsideContent(root, 'reply').filter(
    (row) => row.getAttribute('data-reply-id') === replyId || row.getAttribute('data-floor') === String(floor)
  );
  const row = rows.length === 1 ? rows[0] : undefined;
  const entry = row && yaohuoReplyHeader(row);
  if (
    !entry?.header ||
    entry.authorId !== viewer.userId ||
    entry.floor !== floor ||
    String(entry.commentId) !== replyId
  )
    throw new Error('无法确认待删除的本人回复，请刷新原帖后重试');
  const fresh = replyDeletionQuote(entry.row, viewer);
  if (
    !fresh ||
    fresh.money !== quote.money ||
    fresh.currency !== quote.currency ||
    fresh.experience !== quote.experience ||
    fresh.attachments !== quote.attachments
  )
    throw new Error('删除费用或附件数量已变化，请刷新原帖后重新确认');
  const path = yaohuoReplyDeletePath(entry.row, floor, pageUrl);
  const fields = new URL(path, pageUrl).searchParams;
  if (
    fields.get('action') !== 'go' ||
    fields.get('siteid') !== '1000' ||
    fields.get('classid') !== classId ||
    fields.get('id') !== topicId ||
    fields.get('reid') !== replyId
  )
    throw new Error('无法确认妖火删除链接，请刷新原帖后重试');
  // ReplyDelete.js omits the moderator's sub option when the author deletes their own reply.
  const body = new URLSearchParams({ action: 'godel', __CSRFToken: token });
  for (const key of ['id', 'reid', 'siteid', 'classid', 'lpage', 'page']) body.set(key, fields.get(key) ?? '');
  return body.toString();
}

export function parseYaohuoRepliesDocument(
  root: ReturnType<typeof parseHtml>,
  {
    page = 1,
    limit = 30,
    url,
    acceptsNextPage
  }: {
    page?: number;
    limit?: number;
    url?: string;
    acceptsNextPage?: (href: string) => boolean;
  } = {}
): RepliesResponse & { confirmedFloors: number[] } {
  const rows = elementsOutsideContent(root, 'reply');
  // Floor evidence and quoted authors span the entire page. Only returned rows need compiled bodies.
  const headers = rows.map(yaohuoReplyHeader);
  const confirmedFloors: number[] = [];
  const byFloor = new Map<number, YaohuoReplyHeader>();
  const ordered: YaohuoReplyHeader[] = [];
  for (const header of headers) {
    if (header.floor === undefined) continue;
    confirmedFloors.push(header.floor);
    byFloor.set(header.floor, header);
    ordered.push(header);
  }
  ordered.sort((left, right) => (left.floor ?? 0) - (right.floor ?? 0));
  let nextFloor = 0;
  const viewer = yaohuoViewerConfig(root);
  const topic = extractTopicParts(url);
  const items = headers.slice(0, limit).map((slot) => {
    // Preserve unnumbered slots while sorting confirmed floors.
    const entry = slot.floor === undefined ? slot : ordered[nextFloor++];
    const { row, floor, commentId, header, targetLink, author, authorId } = entry;
    const own = Boolean(viewer && header && authorId === viewer.userId && commentId);
    const serverDeletePath = entry.hasDeleteAnchor ? yaohuoReplyDeletePath(row, floor, url) : '';
    const deletePath =
      serverDeletePath ||
      (own && topic.id && Number(topic.classId) > 0
        ? '/bbs/Book_re_del.aspx?action=go&siteid=1000&classid=' +
          topic.classId +
          '&reid=' +
          commentId +
          '&id=' +
          topic.id
        : '');
    const quote = own ? replyDeletionQuote(row, viewer) : undefined;
    const createdAt = parseYaohuoDate(
      entry.timeElement
        ? elementText(entry.timeElement)
        : entry.hasReplyContent
          ? ''
          : yaohuoTrailingTimeText(elementText(row))
    );
    const replyTarget = targetLink && yaohuoReplyTarget(targetLink.href, byFloor, url);
    const contentOnly = yaohuoReplyContentHtml(entry, replyTarget && targetLink?.label);
    const preparedContent = prepareSanitizedForumContent(contentOnly, {
      baseUrl: url || `${BASE_URL}/bbs/book_re.aspx`,
      role: 'reply',
      source: 'yaohuo',
      transformRoot: normalizeYaohuoStreams,
      afterSanitizeRoot: markYaohuoFaceImages
    });
    return {
      author,
      ...(commentId ? { commentId } : {}),
      ...(serverDeletePath && viewer && !own ? { yaohuoDeleteViewerId: viewer.userId } : {}),
      ...(quote ? { yaohuoDeleteQuote: quote } : {}),
      ...(authorId ? { authorId, authorUrl: userUrl(authorId) } : {}),
      contentHtml: preparedContent.contentHtml,
      preparedContent,
      createdAt,
      floor,
      ...(deletePath || own ? { canDelete: true } : {}),
      ...(deletePath ? { deletePath } : {}),
      ...(replyTarget ? { replyTarget } : {})
    };
  });
  const reportedTotalPages = yaohuoReportedTotalPages(root, page);
  const linkedPage =
    reportedTotalPages !== undefined && page >= reportedTotalPages
      ? null
      : nextYaohuoPage(root, page, rows.length, 30, acceptsNextPage);
  const nextPage =
    linkedPage && linkedPage > page && (reportedTotalPages === undefined || linkedPage <= reportedTotalPages)
      ? linkedPage
      : null;
  const result = {
    items,
    confirmedFloors,
    hasMore: Boolean(nextPage),
    nextPage
  };
  return annotateSourceDiagnosticSummary(result, {
    parserVariant: 'html-replies',
    candidateCount: rows.length,
    validCount: items.length,
    missingFloorCount: rows.length - confirmedFloors.length,
    isExpectedEmpty: rows.length === 0,
    hasRepeatedCursor: linkedPage === page
  });
}
