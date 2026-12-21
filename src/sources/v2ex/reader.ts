import { HTMLElement } from 'node-html-parser';
import { normalizeTopicId } from '@/domain/forum/numericValues';
import { parseUrl } from '@/domain/forum/safeUrls';
import { forumTopicIdentity } from '@/domain/forum/topicLinkIdentity.cjs';
import { mergeTopics, TopicMerge } from '@/domain/forum/feed';
import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  fetchWithTimeout,
  RequestCanceledError,
  waitForNextRequest,
  withAbortableTimeout,
  type RequestOptions
} from '@/platform/network/request';
import type {
  CategoriesResponse,
  Category,
  FeedResponse,
  Reply,
  RepliesResponse,
  ReplyLocationTarget,
  ReplyOrder,
  ReplyWindowPosition,
  Topic,
  TopicDetail,
  V2exFeedFilter
} from '@/domain/forum/models';
import {
  absoluteUrl,
  elementText,
  escapeHtmlFully,
  escapeHtmlText,
  hasHtmlAncestor,
  hasRenderableHtmlContent,
  htmlClassTokens,
  isRecord,
  nodeTagName,
  parsePositiveInteger,
  parseHtml,
  textExcerpt,
  textExcerptFromPlainText,
  textContentFromHtml,
  toIsoString,
  walkHtmlElements
} from '@/domain/forum/html';
import { prepareSanitizedForumContent } from '@/domain/forum/topicContentSplit';
import {
  accessRequirementFromObject,
  accessRequirementFromNoticeText,
  accessRequirementFromPlainText
} from '@/domain/forum/accessRequirements';
import {
  V2EX_BASE_URL as BASE_URL,
  safeV2exNodePath as safeNodePath,
  safeV2exTopicUrl as safeTopicUrl,
  v2exMemberUrl as memberUrl,
  v2exNodeIdFromHref as nodeIdFromHref,
  v2exPageControlHref
} from './protocol';
import { annotateSourceDiagnosticSummary } from '@/platform/diagnostics/sourceDiagnosticSummary';
import { orientReplyWindow } from '@/sources/replyWindows';
import type { TopicRecovery } from '@/sources/readAttempt';
import { findReplyLocation, matchesReplyLocation } from '@/domain/forum/replyLocation';

const HTML_LIST_PAGE_SIZE = 20;
const V2EX_FEED_CURSOR_LIMIT = 200;
const V2EX_LINKED_REPLY_PAGE_LIMIT = 100;
const V2EX_REPLY_PAGE_SIZE = 100;
const V2EX_TOPIC_JSON_GRACE_MS = 2_000;
const V2EX_HTML_TIMEZONE = '+08:00';
const V2EX_RELATIVE_TIME =
  /\b(?:(?:\d{1,4}\s*(?:seconds?|secs?|minutes?|mins?|hours?|hrs?|days?|weeks?|months?|years?|[smhdw])\s*){1,3}ago|just now|yesterday)\b|(?:\d{1,4}\s*(?:年|个月|周|天|小时|分钟|秒)\s*){1,3}前|刚刚|刚才|昨天|前天/i;
const V2EX_LAST_REPLY_MARKER = /最后回复来自|lastly replied by|last reply from/i;
type V2exRecentPosition = { page: number; firstId?: string };
type V2exFeedCursor = { seenIds: Set<string>; recent?: V2exRecentPosition };

export interface V2exOptions extends RequestOptions {
  cursor?: string | null;
}

type V2exReplyDocument = { root: HTMLElement; linkedPages: number[] };
type V2exHtmlDetail = ReturnType<typeof parseV2exReplyDetail>;

const V2EX_REPLY_COLLECTION_ERROR = 'V2EX 回复总数已变化，无法确认完整集合';

function v2exLastReplyAt(raw: Record<string, unknown>, createdAt: string) {
  const touchedAt = toIsoString(raw.last_touched);
  const createdMs = Date.parse(createdAt || '');
  const touchedMs = Date.parse(touchedAt || '');
  if (!Number.isFinite(touchedMs)) {
    return createdAt;
  }
  if (!Number.isFinite(createdMs)) {
    return touchedAt;
  }
  return Number(raw.replies || 0) > 0 && touchedMs >= createdMs ? touchedAt : createdAt;
}
function toV2exHtmlIsoString(value: unknown) {
  return toIsoString(value, V2EX_HTML_TIMEZONE);
}

export function v2exMemberLevelLabel(member: Record<string, unknown>) {
  return member.pro === true || Number(member.pro) > 0 ? 'Pro' : undefined;
}

function normalizeApiTopic(raw: unknown): Topic | null {
  if (!isRecord(raw)) {
    return null;
  }
  const id = normalizeTopicId(raw.id);
  if (!id) {
    return null;
  }
  const node = isRecord(raw.node) ? raw.node : {};
  const member = isRecord(raw.member) ? raw.member : {};
  const createdAt = toIsoString(raw.created);
  const lastReplyAt = v2exLastReplyAt(raw, createdAt) || undefined;
  const accessRequirement = accessRequirementFromObject(raw);
  const authorLevelLabel = v2exMemberLevelLabel(member);
  return {
    source: 'v2ex',
    id,
    title: String(raw.title || ''),
    author: String(member.username || ''),
    authorAvatar: absoluteUrl(member.avatar_large || member.avatar_normal || member.avatar_mini, BASE_URL),
    authorId: typeof member.username === 'string' ? member.username : undefined,
    authorUrl: typeof member.username === 'string' ? memberUrl(member.username) : undefined,
    categoryId: typeof node.name === 'string' ? node.name : undefined,
    category: typeof node.title === 'string' ? node.title : typeof node.name === 'string' ? node.name : undefined,
    url: safeTopicUrl(id, raw.url),
    createdAt,
    lastReplyAt,
    replyCount: v2exStructuredCount(raw.replies),
    excerpt:
      typeof raw.content === 'string' && raw.content.trim()
        ? textExcerptFromPlainText(raw.content)
        : textExcerpt(raw.content_rendered || ''),
    ...(authorLevelLabel ? { authorLevelLabel } : {}),
    ...(accessRequirement ? { accessRequirement } : {})
  };
}

function htmlMemberUrl(link: HTMLElement | null | undefined, name: string) {
  const href = link?.getAttribute('href');
  if (!href) return name ? memberUrl(name) : undefined;
  return /^\/member\/[\w-]+$/.test(href) ? BASE_URL + href : absoluteUrl(href, BASE_URL);
}

export function normalizeHtmlTopic(element: HTMLElement, fallbackCategory?: string): Topic | null {
  const fields: Partial<Record<'link' | 'node' | 'avatar' | 'info' | 'author' | 'time' | 'count', HTMLElement>> = {};
  const badges: HTMLElement[] = [];
  const scopes = new Map<HTMLElement, { info?: HTMLElement; author?: boolean; right?: boolean }>();
  // The first info block owns the time, but any info block can contain the preferred author.
  for (const node of element.getElementsByTagName('*')) {
    const parent = node.parentNode && scopes.get(node.parentNode);
    const tag = node.localName;
    const names = node.getAttribute('class')?.split(/\s+/);
    const info = parent?.info ?? (names?.includes('topic_info') ? node : undefined);
    const right = parent?.right || (tag === 'td' && node.getAttribute('align') === 'right');
    if (node.childNodes.length && (info || right))
      scopes.set(node, { info, right, author: parent?.author || (tag === 'strong' && !!parent?.info) });
    if (tag === 'a' && parent?.author && node.getAttribute('href')?.startsWith('/member/')) fields.author ??= node;
    const inInfo = parent?.info && parent.info === fields.info;
    if (inInfo && (tag === 'time' || (tag === 'span' && node.getAttribute('title') !== undefined)))
      fields.time ??= node;
    if (!names) continue;
    if (names.includes('topic-link')) fields.link ??= node;
    if (names.includes('topic_info')) fields.info ??= node;
    if (tag === 'a' && names.includes('node')) fields.node ??= node;
    if (tag === 'img' && names.includes('avatar')) fields.avatar ??= node;
    if (names.includes('count_livid')) fields.count ??= node;
    else if (!names.includes('count_orange')) continue;
    if (parent?.right) badges.push(node);
  }
  const { link, node: nodeLink, info } = fields;
  const href = link?.getAttribute('href') || '';
  const id = href.match(/\/t\/(\d+)/)?.[1];
  const title = elementText(link);
  if (!id || !title) {
    return null;
  }
  const categoryId = nodeIdFromHref(nodeLink?.getAttribute('href')) || fallbackCategory;
  const memberLink =
    fields.author ||
    element.querySelector('strong a[href^="/member/"]') ||
    element.querySelector('a[href^="/member/"]');
  const memberName = elementText(memberLink) || elementText(element.querySelector('.small.fade strong'));
  const avatar = fields.avatar?.getAttribute('src');
  const infoText = info
    ? elementText(info)
    : element
        .querySelectorAll('.small.fade')
        .map((node) => elementText(node))
        .filter(Boolean)
        .join(' • ');
  const timeElement = fields.time || element.querySelector('time[datetime], span[title]');
  const visibleTime = timeElement?.rawTagName === 'time' ? elementText(timeElement) : '';
  const timestamp = timeElement?.getAttribute('datetime') || timeElement?.getAttribute('title');
  const replyBadge =
    badges.find((badge) => badge.localName === 'a' && badge.getAttribute('href')?.includes(`/t/${id}#reply`)) ??
    badges[0] ??
    fields.count;
  const replyCount = v2exStructuredCount(replyBadge?.text) ?? v2exStructuredCount(href.match(/#reply(\d+)/)?.[1]);
  const parsedTime =
    toV2exHtmlIsoString(timestamp) || (/^\d{4}[-/]/.test(visibleTime) ? toV2exHtmlIsoString(visibleTime) : '');
  const displayTimeText = !parsedTime ? visibleTime || infoText.match(V2EX_RELATIVE_TIME)?.[0] || '' : '';
  const isExplicitZeroReply = replyCount === 0 && !V2EX_LAST_REPLY_MARKER.test(infoText);
  const createdAt = isExplicitZeroReply ? parsedTime : '';
  const lastReplyAt = parsedTime || undefined;
  const accessRequirement = accessRequirementFromPlainText(elementText(element).replace(title, ' '));
  const pinned = /(?:^|;)\s*background(?:-image)?\s*:[^;]*\burl\([^)]*\/corner_star\.png(?:\?[^)]*)?["']?\s*\)/i.test(
    element.getAttribute('style') || ''
  );
  return {
    source: 'v2ex',
    id,
    title,
    author: memberName,
    authorAvatar: absoluteUrl(avatar, BASE_URL),
    authorId: memberName || undefined,
    authorUrl: htmlMemberUrl(memberLink, memberName),
    categoryId,
    category: elementText(nodeLink) || categoryId,
    url: `${BASE_URL}/t/${id}`,
    createdAt,
    lastReplyAt,
    ...(displayTimeText ? { displayTimeText } : {}),
    ...(replyCount !== undefined ? { replyCount } : {}),
    excerpt: '',
    ...(pinned ? { pinned: true } : {}),
    ...(accessRequirement ? { accessRequirement } : {})
  };
}

function v2exReplyTargetAuthor(value: unknown) {
  const text = String(value || '')
    .trim()
    .replace(/^<p>/i, '')
    .replace(/<\/p>$/i, '')
    .trim();
  const linked = text.match(/^@<a\b[^>]*href=["']\/member\/([^"']+)["'][^>]*>/i);
  if (linked) {
    try {
      return decodeURIComponent(linked[1]);
    } catch {
      return undefined;
    }
  }
  const plain = text.match(/^@([A-Za-z0-9_-]{1,32})\b/);
  return plain ? plain[1] : undefined;
}

function parseV2exThanksCount(item: HTMLElement) {
  const raw = item.innerHTML || item.text;
  const text = textContentFromHtml(raw);
  if (!/(thanks?|感谢|谢)/i.test(text) && !/(?:^|[/_-])heart/i.test(raw)) return;
  return parsePositiveInteger(text) || undefined;
}

function interactionTypeName(value: unknown) {
  if (typeof value === 'string') {
    return value;
  }
  if (isRecord(value)) {
    return String(value['@id'] || value.name || value.url || '');
  }
  return '';
}

export function v2exStructuredCount(value: unknown) {
  const count =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && /^(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(value.trim())
        ? Number(value.replace(/,/g, ''))
        : NaN;
  return Number.isSafeInteger(count) && count >= 0 ? count : undefined;
}

function commentCountFromStructuredData(data: unknown): number | undefined {
  if (Array.isArray(data)) {
    for (const item of data) {
      const count = commentCountFromStructuredData(item);
      if (typeof count === 'number') return count;
    }
    return undefined;
  }
  if (!isRecord(data)) return undefined;
  const count = v2exStructuredCount(data.commentCount);
  if (typeof count === 'number') return count;
  return commentCountFromStructuredData(data['@graph']);
}

function v2exStructuredCounts(root: HTMLElement) {
  let commentCount: number | undefined;
  let replies: number | undefined;
  let viewCount: number | undefined;
  for (const script of root.querySelectorAll('script[type="application/ld+json"]')) {
    if (commentCount !== undefined && replies !== undefined && viewCount !== undefined) break;
    let data: unknown;
    try {
      data = JSON.parse(script.text);
    } catch {
      continue;
    }
    try {
      commentCount ??= commentCountFromStructuredData(data);
    } catch {
      // A broken graph does not invalidate top-level interaction counts.
    }
    if (!isRecord(data)) continue;
    const stats = data.interactionStatistic;
    for (const stat of Array.isArray(stats) ? stats : [stats]) {
      if (replies !== undefined && viewCount !== undefined) break;
      if (!isRecord(stat)) continue;
      let type: string;
      try {
        type = interactionTypeName(stat.interactionType);
      } catch {
        // Keep any earlier matches and continue with the next script.
        break;
      }
      if (/ReplyAction/i.test(type)) replies ??= v2exStructuredCount(stat.userInteractionCount);
      if (/ViewAction/i.test(type)) viewCount ??= v2exStructuredCount(stat.userInteractionCount);
    }
  }
  const replyCountConflict = replies !== undefined && commentCount !== undefined && replies !== commentCount;
  return { replyCount: replyCountConflict ? undefined : (replies ?? commentCount), replyCountConflict, viewCount };
}

function parseV2exTopicUpvoteCount(root: ReturnType<typeof parseHtml>) {
  const voteBox = root
    .querySelectorAll('[id^="topic_"]')
    .find((element) => /^topic_\d+_votes$/.test(String(element.getAttribute('id') || '')));
  const upvoteLink = voteBox
    ?.querySelectorAll('a')
    .find((element) => /upVoteTopic/i.test(String(element.getAttribute('onclick') || '')));
  return upvoteLink ? parsePositiveInteger(elementText(upvoteLink)) : undefined;
}

function parseV2exTags(root: ReturnType<typeof parseHtml>) {
  const tags = new Set<string>();
  for (const element of root.querySelectorAll('a.tag')) {
    const tag = elementText(element);
    if (tag) tags.add(tag);
  }
  return [...tags];
}

function parseV2exSupplements(root: ReturnType<typeof parseHtml>) {
  const mainSupplements = root.querySelectorAll('#Main .subtle');
  const supplements = mainSupplements.length ? mainSupplements : root.querySelectorAll('.subtle');
  return supplements
    .map((element, index) => {
      const content = element.querySelector('.topic_content')?.innerHTML || '';
      if (!content.trim()) {
        return '';
      }
      const titleTime = element.querySelector('.fade span[title]')?.getAttribute('title') || '';
      const fallbackFadeTime = !titleTime
        ? elementText(element.querySelector('.fade'))
            .match(/[·•]\s*(.+)$/)?.[1]
            ?.trim() || ''
        : '';
      const rawTime = titleTime || fallbackFadeTime;
      const displayTime = rawTime ? toV2exHtmlIsoString(rawTime) || rawTime : '';
      const label = `补充 ${index + 1}${displayTime ? ` · ${displayTime}` : ''}`;
      return `<blockquote><p><strong>${escapeHtmlFully(label)}</strong></p>${content}</blockquote>`;
    })
    .filter(Boolean)
    .join('\n');
}

function shouldKeepV2exReply(commentId: number | undefined, author: string, contentHtml: string) {
  return Boolean(commentId || author || hasRenderableHtmlContent(contentHtml));
}

const REPLY_ROWS = '[id^="r_"]';

function v2exRowCommentId(element: HTMLElement) {
  return parsePositiveInteger(String(element.getAttribute('id') || '').replace(/^r_/, ''));
}

function v2exRowFloor(element: HTMLElement) {
  return parsePositiveInteger(element.querySelector('.no')?.text);
}

function hasV2exTargetRow(rows: HTMLElement[], target: ReplyLocationTarget) {
  return target.commentId !== undefined
    ? rows.some((row) => v2exRowCommentId(row) === target.commentId)
    : rows.some((row) => v2exRowFloor(row) === target.floor);
}

function v2exReplyTarget(html: string) {
  const username = v2exReplyTargetAuthor(html);
  return username ? { author: { name: username, username } } : undefined;
}

function parseV2exReplyDetail(
  { root, linkedPages }: V2exReplyDocument,
  id: string,
  rows = root.querySelectorAll(REPLY_ROWS)
) {
  const replies: Reply[] = [];
  for (const element of rows) {
    const commentId = v2exRowCommentId(element);
    const fields: Partial<Record<'floor' | 'content' | 'avatar' | 'ago' | 'time', HTMLElement>> = {};
    let authorLevelLabel: string | undefined;
    let thanksCount: number | undefined;
    let strongMemberLink: HTMLElement | undefined;
    let darkMemberLink: HTMLElement | undefined;
    let anyMemberLink: HTMLElement | undefined;
    // Use the decoded class attribute so entity-separated names match the original CSS selectors.
    walkHtmlElements(element, (node, tag) => {
      const names = htmlClassTokens(node);
      if (names || tag === 'time') {
        const classNames = names ?? [];
        if (classNames.includes('no')) fields.floor ??= node;
        if (classNames.includes('reply_content')) fields.content ??= node;
        if (classNames.includes('avatar') && tag === 'img') fields.avatar ??= node;
        if (classNames.includes('badge') && classNames.includes('pro')) authorLevelLabel = 'Pro';
        const ago = classNames.includes('ago');
        if (ago) fields.ago ??= node;
        const small = classNames.includes('small');
        const time = !fields.time && (ago || tag === 'time' || (small && classNames.includes('fade')));
        if (time || (small && !thanksCount)) {
          const thanks = parseV2exThanksCount(node);
          if (small) thanksCount ??= thanks;
          if (time && !thanks) fields.time = node;
        }
      }
      if (tag === 'a' && node.rawAttrs && (!strongMemberLink || !darkMemberLink || !anyMemberLink)) {
        const href = node.getAttribute('href');
        if (href && href.startsWith('/member/')) {
          if (!strongMemberLink && hasHtmlAncestor(node.parentNode, (a) => nodeTagName(a) === 'strong'))
            strongMemberLink = node;
          if (!darkMemberLink && names?.includes('dark')) darkMemberLink = node;
          if (!anyMemberLink) anyMemberLink = node;
        }
      }
    });
    const floor = parsePositiveInteger(fields.floor?.text);
    const replyTimeText = elementText(fields.time);
    const createdAt =
      toV2exHtmlIsoString(
        fields.ago?.getAttribute('title') || fields.time?.getAttribute('datetime') || fields.time?.getAttribute('title')
      ) ||
      (/^\d{4}[-/]/.test(replyTimeText) ? toV2exHtmlIsoString(replyTimeText) : '') ||
      replyTimeText.match(V2EX_RELATIVE_TIME)?.[0] ||
      '';
    const replyContent = fields.content?.innerHTML || '';
    const replyTarget = v2exReplyTarget(replyContent);
    const authorLink = strongMemberLink || darkMemberLink || anyMemberLink;
    const author = elementText(authorLink);
    const preparedContent = prepareSanitizedForumContent(replyContent, {
      baseUrl: BASE_URL,
      role: 'reply',
      source: 'v2ex',
      topicId: id
    });
    const contentHtml = preparedContent.contentHtml;
    if (!shouldKeepV2exReply(commentId, author, contentHtml)) continue;
    replies.push({
      author,
      authorId: author || undefined,
      authorAvatar: absoluteUrl(fields.avatar?.getAttribute('src'), BASE_URL),
      authorUrl: htmlMemberUrl(authorLink, author),
      contentHtml,
      preparedContent,
      createdAt,
      ...(authorLevelLabel ? { authorLevelLabel } : {}),
      ...(floor ? { floor } : {}),
      ...(commentId ? { commentId } : {}),
      ...(replyTarget ? { replyTarget } : {}),
      ...(typeof thanksCount === 'number' ? { thanksCount } : {})
    });
  }
  return { linkedPages, ...v2exStructuredCounts(root), replyNodeCount: rows.length, replies };
}

const PAGE_CONTROLS = 'a[href], input[onclick], button[onclick]';
const V2EX_TOPIC_CONTENT_CLASS_PATTERN = /(?:^|\s)(?:topic_content|reply_content|subtle|markdown_body)(?:\s|$)/;

function isV2exTopicContentNode(node: HTMLElement, tag: string) {
  if (tag === 'blockquote') return true;
  if (!node.rawAttrs) return false;
  const id = node.getAttribute('id');
  if (id && id.startsWith('r_')) return true;
  const className = node.getAttribute('class');
  return Boolean(className && V2EX_TOPIC_CONTENT_CLASS_PATTERN.test(className));
}

function collectV2exTopicPageControls(root: HTMLElement) {
  // Ignore both a content wrapper acting as a link and controls nested inside it.
  const controls: HTMLElement[] = [];
  walkHtmlElements(root, (node, tag) => {
    if (isV2exTopicContentNode(node, tag)) return false;
    if (
      node.rawAttrs &&
      ((tag === 'a' && node.hasAttribute('href')) ||
        ((tag === 'input' || tag === 'button') && node.hasAttribute('onclick')))
    ) {
      controls.push(node);
    }
  });
  return controls;
}

function parseV2exLinkedTopicPages(root: HTMLElement, id: string) {
  const linkedPages = new Set<number>();
  const expectedOrigin = new URL(BASE_URL).origin;
  const expectedPath = `/t/${encodeURIComponent(id)}`;
  const topicPageUrl = `${BASE_URL}${expectedPath}`;
  for (const link of collectV2exTopicPageControls(root)) {
    const rawHref = v2exPageControlHref(link);
    if (!rawHref.includes('?')) continue;
    const isPager =
      link.rawTagName.toLowerCase() !== 'a' ||
      link.classList.contains('page_normal') ||
      /\b(?:next|prev)\b/i.test(link.getAttribute('rel') || '');
    if (!isPager) {
      const label = elementText(link) || String(link.getAttribute('value') || '').trim();
      if (!/^(?:\d+|[上下]一?页|next|previous|[‹›«»←→])$/i.test(label)) continue;
    }
    try {
      const url = new URL(rawHref, topicPageUrl);
      const pageValues = url.searchParams.getAll('p');
      if (url.origin !== expectedOrigin || url.pathname !== expectedPath || pageValues.length !== 1) {
        continue;
      }
      const pageText = pageValues[0].trim();
      const page = /^\d+$/.test(pageText) ? Number(pageText) : NaN;
      if (Number.isSafeInteger(page) && page > 0) {
        linkedPages.add(page);
      }
    } catch {
      // Ignore malformed and non-HTTP links.
    }
  }
  return [...linkedPages].sort((left, right) => left - right);
}

function v2exReplyDocument(html: string, id: string): V2exReplyDocument {
  const root = parseHtml(html);
  return { root, linkedPages: parseV2exLinkedTopicPages(root, id) };
}

function uniqueV2exReplies(replies: readonly Reply[], target?: ReplyLocationTarget) {
  const seenCommentIds = new Map<number, number>();
  const seenFallbackFloors = new Map<number, number>();
  const identity = target && { ...target, expectedAuthorUsername: undefined };
  const ambiguousFloors = new Set<number>();
  const unique: Reply[] = [];
  for (const reply of replies) {
    const previousIndex = reply.commentId
      ? seenCommentIds.get(reply.commentId)
      : seenFallbackFloors.get(reply.floor || 0);
    if (previousIndex !== undefined) {
      const previous = unique[previousIndex];
      if (
        previous.replyLocationConflict === 'identity' ||
        reply.replyLocationConflict === 'identity' ||
        previous.floor !== reply.floor ||
        (previous.authorId || previous.author).toLowerCase() !== (reply.authorId || reply.author).toLowerCase()
      ) {
        if (identity && (matchesReplyLocation(previous, identity) || matchesReplyLocation(reply, identity))) {
          throw new Error('V2EX 目标楼层身份冲突');
        }
        if (previous.floor !== undefined) ambiguousFloors.add(previous.floor);
        if (reply.floor !== undefined) ambiguousFloors.add(reply.floor);
        if (previous.replyLocationConflict !== 'identity')
          unique[previousIndex] = { ...previous, replyLocationConflict: 'identity' };
      } else if (reply.replyLocationConflict === 'floor' && !previous.replyLocationConflict) {
        unique[previousIndex] = { ...previous, replyLocationConflict: 'floor' };
      }
      continue;
    }
    if (reply.commentId) {
      seenCommentIds.set(reply.commentId, unique.length);
    } else if (reply.floor) {
      seenFallbackFloors.set(reply.floor, unique.length);
    }
    unique.push(reply);
  }
  if (!ambiguousFloors.size) return unique;
  return unique.map((reply) =>
    reply.floor !== undefined && ambiguousFloors.has(reply.floor) && !reply.replyLocationConflict
      ? { ...reply, replyLocationConflict: 'floor' as const }
      : reply
  );
}

function visibleV2exHtmlReplyPage(detail: V2exHtmlDetail | null, page: number, target?: ReplyLocationTarget) {
  const firstFloor = (page - 1) * V2EX_REPLY_PAGE_SIZE + 1;
  const lastFloor = page * V2EX_REPLY_PAGE_SIZE;
  return uniqueV2exReplies(detail?.replies || [], target).filter(
    (reply) => !reply.floor || (reply.floor >= firstFloor && reply.floor <= lastFloor)
  );
}

function credibleV2exReplyCount(count: number | undefined, replies: readonly Reply[], hasLaterPage = false) {
  const highestFloor = Math.max(0, ...replies.map((reply) => reply.floor || 0));
  return typeof count === 'number' &&
    count >= replies.length &&
    count >= highestFloor &&
    (!hasLaterPage || count > highestFloor)
    ? count
    : undefined;
}

function isCompleteV2exReplyCollection(replies: Reply[], candidateCount: number, totalCount: number | undefined) {
  return (
    candidateCount === replies.length &&
    replies.length === totalCount &&
    replies.every((reply) => Boolean(reply.commentId))
  );
}

function v2exReplyPageIsComplete(
  detail: V2exHtmlDetail,
  replies: readonly Reply[],
  currentPage: number,
  knownReplyCount?: number
) {
  if (detail.replyCountConflict || detail.replyNodeCount !== replies.length) return false;
  const count = knownReplyCount ?? detail.replyCount;
  if (detail.replyCount !== undefined && count !== detail.replyCount) return false;
  const hasLaterPage = detail.linkedPages.some((page) => page > currentPage);
  const pageEnd = currentPage * V2EX_REPLY_PAGE_SIZE;
  // A link proves a full page is expected. Only a count can confirm the last page.
  const requiresNextPage = count === undefined || count > pageEnd;
  if (hasLaterPage !== requiresNextPage) return false;
  if (!replies.length) return detail.replyCount === 0;
  const offset = pageEnd - V2EX_REPLY_PAGE_SIZE;
  return (
    replies.length === Math.min(count ?? pageEnd, pageEnd) - offset &&
    replies.every((reply, index) => reply.floor === offset + index + 1)
  );
}

function v2exReplyPageNeighbors(linkedPages: Iterable<number>, currentPage: number) {
  let previousPage: number | null = null;
  let nextPage: number | null = null;
  for (const page of linkedPages) {
    if (page < currentPage && (previousPage === null || page > previousPage)) previousPage = page;
    if (page > currentPage && (nextPage === null || page < nextPage)) nextPage = page;
  }
  return { previousPage, nextPage };
}

function v2exHtmlAccessRequirement(root: ReturnType<typeof parseHtml>) {
  const text = elementText(root.querySelector('#Main')) || elementText(root.querySelector('body'));
  return accessRequirementFromNoticeText(text, { requireStart: true });
}

function appendV2exSupplementHtml(contentHtml: string, supplementHtml: string) {
  return [contentHtml, supplementHtml].filter((part) => String(part || '').trim()).join('\n');
}

function decodeV2exFeedCursor(cursor?: string | null): V2exFeedCursor {
  if (!cursor) return { seenIds: new Set() };
  try {
    const parsed: unknown = JSON.parse(decodeURIComponent(cursor));
    if (!isRecord(parsed)) return { seenIds: new Set() };
    const seenIds = new Set<string>(
      Array.isArray(parsed.seenIds) ? parsed.seenIds.map((item) => String(item || '').trim()).filter(Boolean) : []
    );
    const recent = isRecord(parsed.recent) ? parsed.recent : {};
    return {
      seenIds,
      recent:
        typeof recent.page === 'number' && Number.isSafeInteger(recent.page) && recent.page > 0
          ? { page: recent.page, firstId: typeof recent.firstId === 'string' ? recent.firstId : undefined }
          : undefined
    };
  } catch {
    return { seenIds: new Set() };
  }
}

function encodeV2exFeedCursor(previous: Set<string>, items: Topic[], recent?: V2exRecentPosition) {
  const seenIds = new Set(previous);
  for (const item of items) {
    seenIds.add(item.id);
  }
  return encodeURIComponent(JSON.stringify({ recent, seenIds: Array.from(seenIds).slice(-V2EX_FEED_CURSOR_LIMIT) }));
}

function v2exHtmlWindowStart(options: { page: number; limit: number; category?: string }) {
  if (options.category || options.page <= 1) {
    return (options.page - 1) * options.limit;
  }
  return Math.min(options.limit, HTML_LIST_PAGE_SIZE) + (options.page - 2) * options.limit;
}

function parseV2exTabPage(html: string) {
  const root = parseHtml(html);
  const main = root.querySelector('#Main');
  const list = main?.querySelectorAll('.box').find((box) => box.querySelector('.cell.item'));
  const rows = (list ?? main ?? root).querySelectorAll('.cell.item');
  const items = mergeTopics(
    [],
    rows.map((row) => normalizeHtmlTopic(row)).filter((topic) => topic !== null)
  );
  const hasRecentLink = (main ?? root).querySelectorAll('a[href]').some((link) => {
    const href = link.getAttribute('href') || '';
    return /^(?:https:\/\/www\.v2ex\.com)?\/recent(?:[?#]|$)/.test(href);
  });
  return { items, candidateCount: rows.length, hasRecentLink };
}

function parseV2exListPage(html: string, page: number, path: string, fallbackCategory?: string) {
  const root = parseHtml(html);
  const items: Topic[] = [];
  let candidateCount = 0;
  for (const cell of root.querySelectorAll('.cell')) {
    if (/(?:^|\s)item(?:$|\s)/.test(cell.getAttribute('class') || '')) candidateCount++;
    const topic = normalizeHtmlTopic(cell, fallbackCategory);
    if (topic) items.push(topic);
  }
  const expectedOrigin = new URL(BASE_URL).origin;
  const hasMore = root.querySelectorAll(PAGE_CONTROLS).some((control) => {
    const rawHref = v2exPageControlHref(control);
    if (!rawHref || (page >= 1 && !rawHref.includes('?'))) return false;
    try {
      const url = new URL(rawHref, BASE_URL);
      return (
        url.origin === expectedOrigin &&
        !url.username &&
        !url.password &&
        url.pathname === path &&
        Number(url.searchParams.get('p') || '1') > page
      );
    } catch {
      return false;
    }
  });
  return { items, hasMore, candidateCount: Math.max(items.length, candidateCount) };
}

function v2exContinuationStart(items: Topic[], firstId?: string) {
  if (!firstId) return 0;
  const anchor = items.findIndex((item) => item.id === firstId);
  if (anchor >= 0) return anchor;
  // /recent is ordered by creation. Newly published topics can precede a deleted anchor.
  const older = items.findIndex((item) => Number(item.id) < Number(firstId));
  return older >= 0 ? older : items.length;
}

function nextV2exRecentPage(
  page: number,
  upstream: Topic[],
  delivered: Topic[],
  unresolvedId?: string
): V2exRecentPosition {
  const tail = delivered.at(-1);
  if (!tail) return { page: page + 1, firstId: unresolvedId };
  // Only a page in creation order supplies a numeric boundary across remote pages.
  const descending =
    upstream.length > 1 && upstream.every((item, i) => i === 0 || Number(item.id) < Number(upstream[i - 1].id));
  return { page: page + 1, firstId: descending ? tail.id : undefined };
}

function requestJson(url: string, options: V2exOptions, signal?: AbortSignal) {
  return fetchWithTimeout(
    url,
    {
      signal,
      headers: { Accept: 'application/json,text/plain,*/*', Referer: BASE_URL }
    },
    options
  );
}

export async function fetchJson<T>(url: string, options: V2exOptions = {}) {
  return readJson<T>(await requestJson(url, options));
}

async function readJson<T>(response: Response) {
  const body = await response.text();
  if (!response.ok) {
    let payload: unknown;
    try {
      payload = body ? JSON.parse(body) : undefined;
    } catch {
      payload = undefined;
    }
    const apiMessage = isRecord(payload) && typeof payload.message === 'string' ? payload.message.trim() : '';
    const apiStatus = isRecord(payload) && typeof payload.status === 'string' ? payload.status.trim() : '';
    throw Object.assign(new Error(apiMessage || `HTTP ${response.status}`), {
      status: response.status,
      ...(apiMessage ? { apiMessage } : {}),
      ...(apiStatus ? { apiStatus } : {})
    });
  }
  try {
    return JSON.parse(body) as T;
  } catch {
    throw Object.assign(new Error('V2EX 返回内容无法解析，请重试'), { reason: 'parse_empty' });
  }
}

function htmlRequestInit() {
  return { headers: { Accept: 'text/html,application/xhtml+xml,*/*', Referer: BASE_URL } };
}

export async function fetchText(url: string, options: V2exOptions = {}) {
  const response = await fetchWithTimeout(url, htmlRequestInit(), options);
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  return text;
}

async function loadLatest(options: V2exOptions = {}) {
  const data = await fetchJson<unknown[]>(`${BASE_URL}/api/topics/latest.json`, options);
  return Array.isArray(data) ? data : [];
}

async function fetchHtmlWindow(
  options: V2exOptions & {
    page: number;
    limit: number;
    category?: string;
    continuation?: V2exFeedCursor;
  }
): Promise<{
  items: Topic[];
  hasMore: boolean;
  nextPage: number | null;
  recent?: V2exRecentPosition;
  candidateCount: number;
  droppedCount: number;
} | null> {
  const path = safeNodePath(options.category);
  if (!path) {
    return null;
  }
  let candidateCount = 0;
  let droppedCount = 0;
  const readPage = async (page: number, signal = options.signal) => {
    const html = await fetchText(`${BASE_URL}${path}?p=${page}`, { ...options, signal });
    const result = parseV2exListPage(html, page, path, options.category);
    candidateCount += result.candidateCount;
    droppedCount += result.candidateCount - result.items.length;
    return result;
  };
  const cursor = options.continuation;
  if ((options.category && options.page === 1) || cursor?.recent || cursor?.seenIds.size) {
    if (options.limit <= 0) return { items: [], hasMore: false, nextPage: null, candidateCount: 0, droppedCount: 0 };
    const seenIds = cursor?.seenIds ?? new Set<string>();
    return withAbortableTimeout(
      async (signal) => {
        const merged = new TopicMerge();
        const { items } = merged;
        const scannedWindows = new Map<string, number>();
        // Older full cursors have already discarded earlier IDs. Find their first overlap once.
        let seekOverlap =
          !options.category && !cursor?.recent && options.page > 2 && seenIds.size === V2EX_FEED_CURSOR_LIMIT;
        let firstId = cursor?.recent?.firstId;
        const estimatedPage = Math.floor(v2exHtmlWindowStart(options) / HTML_LIST_PAGE_SIZE) + 1;
        for (let page = cursor?.recent?.page ?? 1; ; page++) {
          if (signal.aborted) throw new RequestCanceledError();
          const upstream = await readPage(page, signal);
          let start = 0;
          if (seekOverlap) {
            const overlap = upstream.items.findIndex((item) => seenIds.has(item.id));
            seekOverlap = overlap < 0 && upstream.items.length > 0 && upstream.hasMore && page < estimatedPage;
            start = Math.max(0, overlap);
          } else if (firstId) {
            if (options.category) {
              const anchor = upstream.items.findIndex((item) => item.id === firstId);
              start = anchor >= 0 ? anchor : 0;
              firstId = undefined;
            } else {
              start = v2exContinuationStart(upstream.items, firstId);
              if (start < upstream.items.length) firstId = undefined;
            }
          }
          if (!seekOverlap) {
            merged.append(upstream.items.filter((item, index) => index >= start && !seenIds.has(item.id)));
          }
          const firstUnreturned = items[options.limit];
          if (firstUnreturned)
            return {
              items: items.slice(0, options.limit),
              candidateCount,
              droppedCount,
              hasMore: true,
              nextPage: options.page + 1,
              recent: { page, firstId: firstUnreturned.id }
            };
          if (!upstream.hasMore || !upstream.items.length)
            return { items, hasMore: false, nextPage: null, candidateCount, droppedCount };
          if (items.length === options.limit)
            return {
              items,
              hasMore: true,
              nextPage: options.page + 1,
              recent: options.category ? { page: page + 1 } : nextV2exRecentPage(page, upstream.items, items),
              candidateCount,
              droppedCount
            };

          const window = upstream.items.map((item) => item.id).join(',');
          if (scannedWindows.get(window) === items.length) throw new Error('V2EX 返回重复的列表，请重试。');
          scannedWindows.set(window, items.length);
        }
      },
      { signal: options.signal, timeoutMs: options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS }
    );
  }
  const start = v2exHtmlWindowStart(options);
  const firstHtmlPage = Math.floor(start / HTML_LIST_PAGE_SIZE) + 1;
  const skip = start % HTML_LIST_PAGE_SIZE;
  const needed = skip + options.limit;
  const collected: Topic[] = [];
  let remoteHasMore = false;
  for (let page = firstHtmlPage; collected.length < needed; page++) {
    const upstream = await readPage(page);
    collected.push(...upstream.items);
    remoteHasMore = upstream.hasMore;
    if (!remoteHasMore || !upstream.items.length) break;
  }
  const items = collected.slice(skip, needed);
  const hasMore = items.length === options.limit && (collected.length > needed || remoteHasMore);
  return { items, hasMore, nextPage: hasMore ? options.page + 1 : null, candidateCount, droppedCount };
}

export async function getV2exFeed(
  options: V2exOptions & {
    page?: number;
    limit?: number;
    category?: string;
    feedFilter?: V2exFeedFilter;
  } = {}
): Promise<FeedResponse<string>> {
  const page = options.page || 1;
  const limit = options.limit || 30;
  const feedFilter = options.category ? 'all' : options.feedFilter || 'all';
  const continuation = decodeV2exFeedCursor(options.cursor);
  if (!options.category && feedFilter === 'hot') {
    const html = await fetchText(`${BASE_URL}/?tab=hot`, options);
    const { items, candidateCount } = parseV2exTabPage(html);
    return annotateSourceDiagnosticSummary(
      { items, errors: {}, hasMore: false, nextPage: null },
      {
        parserVariant: 'html-hot-feed',
        candidateCount,
        validCount: items.length,
        droppedCount: Math.max(0, candidateCount - items.length),
        isParseEmpty: candidateCount === 0
      }
    );
  }
  if (!options.category && feedFilter === 'latest') {
    const remotePage = continuation.recent?.page ?? page;
    const html = await fetchText(`${BASE_URL}/recent?p=${remotePage}`, options);
    const pageResult = parseV2exListPage(html, remotePage, '/recent');
    const firstId = continuation.recent?.firstId;
    const start = v2exContinuationStart(pageResult.items, firstId);
    const candidates = mergeTopics([], pageResult.items.slice(start)).filter(
      (item) => !continuation.seenIds.has(item.id)
    );
    const items = candidates.slice(0, limit);
    const overflow = candidates[limit];
    const next = overflow
      ? { page: remotePage, firstId: overflow.id }
      : pageResult.hasMore
        ? nextV2exRecentPage(remotePage, pageResult.items, items, firstId)
        : undefined;
    const result = {
      items,
      errors: {},
      hasMore: Boolean(next),
      nextPage: next ? page + 1 : null,
      nextCursor: next ? encodeV2exFeedCursor(continuation.seenIds, items, next) : null
    };
    const candidateCount = Math.max(pageResult.items.length, (html.match(/class=["'][^"']*\bitem\b/gi) || []).length);
    return annotateSourceDiagnosticSummary(result, {
      parserVariant: 'html-latest-feed',
      candidateCount,
      validCount: result.items.length,
      droppedCount: candidateCount - pageResult.items.length,
      isExpectedEmpty: page > 1 && !items.length && (pageResult.items.length > 0 || candidateCount === 0),
      isParseEmpty: page === 1 && candidateCount === 0,
      hasRepeatedCursor: result.nextPage === page
    });
  }
  if (!options.category && page === 1) {
    const html = await fetchText(`${BASE_URL}/?tab=all`, options);
    const { items, candidateCount, hasRecentLink } = parseV2exTabPage(html);
    const hasMore = items.length > 0 && hasRecentLink;
    const response = {
      items,
      hasMore,
      nextPage: hasMore ? 2 : null,
      nextCursor: hasMore ? encodeV2exFeedCursor(continuation.seenIds, items, { page: 1 }) : null,
      errors: {}
    };
    return annotateSourceDiagnosticSummary(response, {
      parserVariant: 'html-all-feed',
      candidateCount,
      validCount: response.items.length,
      droppedCount: Math.max(0, candidateCount - response.items.length),
      isParseEmpty: candidateCount === 0,
      hasRepeatedCursor: response.nextCursor === options.cursor
    });
  }
  if (options.category || page > 1) {
    const htmlResult = await fetchHtmlWindow({ ...options, page, limit, continuation });
    if (htmlResult) {
      const { recent, candidateCount, droppedCount, ...window } = htmlResult;
      const result = {
        ...window,
        nextCursor: window.hasMore ? encodeV2exFeedCursor(continuation.seenIds, window.items, recent) : null,
        errors: {}
      };
      return annotateSourceDiagnosticSummary(result, {
        parserVariant: 'html-window-feed',
        candidateCount,
        validCount: result.items.length,
        droppedCount,
        isExpectedEmpty: !result.items.length && (candidateCount === 0 || droppedCount < candidateCount),
        hasRepeatedCursor: result.nextCursor === options.cursor
      });
    }
  }
  const data = await loadLatest(options);
  const items = data.map(normalizeApiTopic).filter(Boolean) as Topic[];
  const filtered = options.category
    ? items.filter((topic) => topic.categoryId === options.category || topic.category === options.category)
    : items;
  const start = (page - 1) * limit;
  const pageItems = filtered.slice(start, start + limit);
  const hasMore = filtered.length > start + limit;
  const result = {
    items: pageItems,
    errors: {},
    hasMore,
    nextPage: hasMore ? page + 1 : null
  };
  return annotateSourceDiagnosticSummary(result, {
    parserVariant: 'api-latest-feed',
    candidateCount: pageItems.length,
    validCount: pageItems.length,
    droppedCount: 0,
    partialErrorCount: 0,
    isExpectedEmpty: pageItems.length === 0 && (page > 1 || Boolean(options.category)),
    isParseEmpty: page === 1 && !options.category && pageItems.length === 0,
    hasRepeatedCursor: result.nextPage === page
  });
}

export async function getV2exCategories({
  v2exNodeDirectory,
  ...options
}: V2exOptions & { v2exNodeDirectory?: boolean } = {}): Promise<CategoriesResponse> {
  const data = v2exNodeDirectory
    ? await fetchJson<unknown>(`${BASE_URL}/api/nodes/all.json`, options)
    : await loadLatest(options);
  const nodes = new Map<string, Category>();
  const rows = Array.isArray(data) ? data : [];
  for (const row of rows) {
    if (!isRecord(row)) continue;
    const node = v2exNodeDirectory ? row : row.node;
    if (!isRecord(node)) continue;
    const id = typeof node.name === 'string' ? node.name.trim() : '';
    const name = typeof node.title === 'string' ? node.title.trim() : '';
    const key = id || (!v2exNodeDirectory && name);
    if (!key || nodes.has(key) || (v2exNodeDirectory && !safeNodePath(key))) continue;
    nodes.set(key, {
      source: 'v2ex',
      id: key,
      name: name || key,
      ...(v2exNodeDirectory && { topicCount: parsePositiveInteger(node.topics) })
    });
  }
  const items = [...nodes.values()];
  if (v2exNodeDirectory) {
    if (!items.length) throw new Error('无法读取 V2EX 节点目录');
    items.sort((a, b) => (b.topicCount ?? 0) - (a.topicCount ?? 0));
  }
  return annotateSourceDiagnosticSummary(
    { items, errors: {} },
    {
      parserVariant: 'api-categories',
      candidateCount: rows.length,
      validCount: items.length,
      droppedCount: rows.length - items.length,
      isParseEmpty: rows.length === 0
    }
  );
}

function v2exApiContentHtml(raw: Record<string, unknown>) {
  if (typeof raw.content_rendered === 'string' && raw.content_rendered.trim()) return raw.content_rendered;
  return typeof raw.content === 'string' ? escapeHtmlText(raw.content).replace(/\r\n?|\n/g, '<br>') : '';
}

function normalizeReply(raw: unknown, topicId: string): Reply | null {
  if (!isRecord(raw)) {
    return null;
  }
  const member = isRecord(raw.member) ? raw.member : {};
  const author = String(member.username || '').trim();
  const sourceHtml = v2exApiContentHtml(raw);
  const preparedContent = prepareSanitizedForumContent(sourceHtml, {
    baseUrl: BASE_URL,
    role: 'reply',
    source: 'v2ex',
    topicId
  });
  const contentHtml = preparedContent.contentHtml;
  const commentId = typeof raw.id === 'number' ? raw.id : parsePositiveInteger(raw.id);
  if (!shouldKeepV2exReply(commentId, author, contentHtml)) return null;
  const replyTarget = v2exReplyTarget(sourceHtml);
  const authorLevelLabel = v2exMemberLevelLabel(member);
  return {
    author,
    authorId: typeof member.username === 'string' ? member.username : undefined,
    authorAvatar: absoluteUrl(member.avatar_large || member.avatar_normal || member.avatar_mini, BASE_URL),
    authorUrl: typeof member.username === 'string' ? memberUrl(member.username) : undefined,
    contentHtml,
    preparedContent,
    createdAt: toIsoString(raw.created),
    ...(commentId ? { commentId } : {}),
    ...(authorLevelLabel ? { authorLevelLabel } : {}),
    ...(replyTarget ? { replyTarget } : {})
  };
}

function mergeV2exReplyMeta(replies: Reply[], detail: V2exHtmlDetail | null) {
  if (!detail) return replies;
  // Only the API fallback needs an ID lookup. The last row still wins for duplicate IDs.
  const byId = new Map<number, Reply>();
  for (const reply of detail.replies) if (reply.commentId) byId.set(reply.commentId, reply);
  return replies.map((reply) => {
    const meta = reply.commentId ? byId.get(reply.commentId) : undefined;
    if (!meta) {
      return reply;
    }
    const metaHasIsoDate = Boolean(meta.createdAt && !Number.isNaN(Date.parse(meta.createdAt)));
    return {
      ...reply,
      ...(meta.authorLevelLabel && !reply.authorLevelLabel ? { authorLevelLabel: meta.authorLevelLabel } : {}),
      ...(metaHasIsoDate || (!reply.createdAt && meta.createdAt) ? { createdAt: meta.createdAt } : {}),
      ...(meta.floor ? { floor: meta.floor } : {}),
      ...(meta.replyTarget && !reply.replyTarget ? { replyTarget: meta.replyTarget } : {}),
      ...(typeof meta.thanksCount === 'number' ? { thanksCount: meta.thanksCount } : {})
    };
  });
}

class V2exTopicMismatchError extends Error {
  constructor() {
    super('V2EX 返回的主题与请求不符');
  }
}

function requestedV2exTopic(data: unknown, id: string) {
  const raw = Array.isArray(data) ? data[0] : undefined;
  const topic = normalizeApiTopic(raw);
  if (!isRecord(raw) || !topic) throw new Error('V2EX 主题不存在');
  if (topic.id !== normalizeTopicId(id)) throw new V2exTopicMismatchError();
  return { topic, raw };
}

type TopicOptions = V2exOptions & { replyLimit?: number; topicRecovery?: TopicRecovery };

async function requestTopicJson(
  id: string,
  resource: 'topics' | 'replies',
  options: V2exOptions,
  signal?: AbortSignal
) {
  const endpoint = new URL(`/api/${resource}/show.json`, BASE_URL);
  const parameter = resource === 'topics' ? 'id' : 'topic_id';
  endpoint.searchParams.set(parameter, id);
  if (resource === 'replies') endpoint.searchParams.set('page', '1');
  const response = await requestJson(endpoint.href, options, signal);
  if (response.ok && response.url) {
    const resolved = parseUrl(response.url);
    const ids = resolved?.searchParams.getAll(parameter);
    if (
      resolved?.origin !== endpoint.origin ||
      resolved.pathname !== endpoint.pathname ||
      ids?.length !== 1 ||
      ids[0] !== id
    )
      throw new V2exTopicMismatchError();
  }
  return response;
}

function requestTopicHtml(id: string, page: number, options: V2exOptions, signal?: AbortSignal) {
  const url = `${BASE_URL}/t/${encodeURIComponent(id)}${page === 1 ? '' : `?p=${page}`}`;
  return fetchWithTimeout(url, { ...htmlRequestInit(), signal }, options, async (response) => {
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    if (response.url) {
      const resolved = parseUrl(response.url);
      const identity = resolved && forumTopicIdentity(resolved);
      if (identity?.source !== 'v2ex' || identity.id !== normalizeTopicId(id)) throw new V2exTopicMismatchError();
    }
    return response.text();
  });
}

function requestTopic(id: string, options: TopicOptions) {
  const html = new AbortController();
  return withAbortableTimeout(
    async (signal) => {
      // Both JSON attempts share this deadline. HTML retains its own partial-result fallback.
      const jsonOptions = { fetcher: options.fetcher, signal, timeoutMs: 0 };
      const pending = new AbortController();
      const first = requestTopicJson(id, 'topics', jsonOptions, pending.signal);
      const page = requestTopicHtml(id, 1, options, html.signal).catch(() => undefined);
      const grace = page.then(async (html) => {
        // Once we have HTML, even a short deadline must not replay the whole topic.
        if (
          !html?.trim() ||
          pending.signal.aborted ||
          signal.aborted ||
          options.topicRecovery?.retainResponse() === false
        )
          return first;
        await waitForNextRequest(V2EX_TOPIC_JSON_GRACE_MS, pending.signal);
      });
      // Race receipt of the response, not parsing. Stop the loser before retrying.
      const response = await Promise.race([first, grace])
        .catch((error: unknown) => {
          if (!options.topicRecovery?.canRetryInterruption(error)) throw error;
        })
        .finally(() => pending.abort());
      if (signal.aborted) throw new RequestCanceledError();
      if (response) options.topicRecovery?.retainResponse();
      const topicData = await readJson<unknown[]>(response ?? (await requestTopicJson(id, 'topics', jsonOptions)));
      return { ...requestedV2exTopic(topicData, id), page };
    },
    { signal: options.signal, timeoutMs: options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS }
  ).catch((error: unknown) => {
    html.abort();
    throw error;
  });
}

export async function getV2exTopic(id: string, options: TopicOptions = {}): Promise<TopicDetail> {
  const { topic, raw: rawTopic, page: htmlRequest } = await requestTopic(id, options);
  const detailHtml = await htmlRequest;
  if (options.signal?.aborted) throw new RequestCanceledError();
  const page = detailHtml ? v2exReplyDocument(detailHtml, id) : null;
  const htmlDetail = page && parseV2exReplyDetail(page, id);
  const tags = page && parseV2exTags(page.root);
  const upvoteCount = page && parseV2exTopicUpvoteCount(page.root);
  const preparedContent = prepareSanitizedForumContent(
    appendV2exSupplementHtml(v2exApiContentHtml(rawTopic), page ? parseV2exSupplements(page.root) : ''),
    { baseUrl: BASE_URL, role: 'opening', source: 'v2ex', topicId: id }
  );
  const htmlAccessRequirement =
    page && !topic.accessRequirement && !textContentFromHtml(preparedContent.contentHtml)
      ? v2exHtmlAccessRequirement(page.root)
      : undefined;
  const replies = visibleV2exHtmlReplyPage(htmlDetail, 1);
  const htmlReplyCount = htmlDetail?.replyCount;
  const htmlReplyNodeCount = htmlDetail?.replyNodeCount || 0;
  const replyNextPage = htmlDetail?.linkedPages.find((page) => page > 1) ?? null;
  const replyCount = credibleV2exReplyCount(htmlReplyCount ?? topic.replyCount, replies, replyNextPage !== null);
  const replyWindowComplete = htmlDetail && v2exReplyPageIsComplete(htmlDetail, replies, 1, replyCount);
  const parserVariant = replyWindowComplete
    ? typeof htmlReplyCount === 'number'
      ? 'html-topic'
      : 'html-topic-fallback'
    : 'html-topic-partial';
  const result = {
    ...topic,
    mediaReferrer: { documentUrl: topic.url },
    ...(typeof upvoteCount === 'number' ? { upvoteCount } : {}),
    ...(typeof htmlDetail?.viewCount === 'number' ? { viewCount: htmlDetail.viewCount } : {}),
    ...(tags?.length ? { tags } : {}),
    replyCount,
    ...(replyWindowComplete && replyCount !== undefined ? { replyWatermark: replyCount } : {}),
    replyCompleteness: replyWindowComplete ? ('complete' as const) : ('partial' as const),
    contentHtml: preparedContent.contentHtml,
    preparedContent,
    replies,
    replyHasMore: replyNextPage !== null,
    replyNextPage,
    ...(htmlAccessRequirement ? { accessRequirement: htmlAccessRequirement } : {})
  };
  return annotateSourceDiagnosticSummary(result, {
    parserVariant,
    candidateCount: 1 + htmlReplyNodeCount,
    validCount: 1 + replies.length,
    droppedCount: Math.max(0, htmlReplyNodeCount - replies.length),
    partialErrorCount: Number(detailHtml === undefined)
  });
}

function matchesV2exTarget(replies: readonly Reply[], target: ReplyLocationTarget) {
  if (findReplyLocation(replies, target)) return true;
  const identity = { ...target, expectedAuthorUsername: undefined };
  if (replies.some((reply) => matchesReplyLocation(reply, identity))) {
    throw new Error('V2EX 目标楼层未找到或引用不匹配');
  }
  return false;
}

function nextV2exTargetPage(known: Set<number>, visited: Set<number>, target: ReplyLocationTarget) {
  const floorPage = target.floor ? Math.ceil(target.floor / V2EX_REPLY_PAGE_SIZE) : undefined;
  for (const hint of [target.pageHint, floorPage]) {
    if (hint && known.has(hint) && !visited.has(hint)) return hint;
  }
  let oldest: number | undefined;
  for (const page of known) {
    if (!visited.has(page) && (oldest === undefined || page < oldest)) oldest = page;
  }
  return oldest;
}

export async function getV2exReplies(
  id: string,
  options: V2exOptions & {
    order?: ReplyOrder;
    position?: ReplyWindowPosition;
    replyCount?: number;
  } = {}
): Promise<RepliesResponse> {
  const order = options.order || 'oldest';
  const position = options.position || ({ kind: 'start' } as const);
  const readHtmlPage = async (page: number) => v2exReplyDocument(await requestTopicHtml(id, page, options), id);
  const replyWindow = (
    detail: V2exHtmlDetail,
    currentPage: number,
    replies: Reply[],
    knownPages: Iterable<number> = detail.linkedPages,
    knownReplyCount = options.replyCount
  ) => {
    const declaredTotalCount = knownReplyCount ?? detail.replyCount;
    const complete = v2exReplyPageIsComplete(detail, replies, currentPage, knownReplyCount);
    const { previousPage, nextPage } = v2exReplyPageNeighbors(knownPages, currentPage);
    const totalCount = credibleV2exReplyCount(declaredTotalCount, replies, nextPage !== null);
    return orientReplyWindow(
      annotateSourceDiagnosticSummary(
        {
          items: replies,
          completeness: complete ? ('complete' as const) : ('partial' as const),
          currentPage,
          currentOffset: currentPage === 1 ? 0 : null,
          previousPage,
          previousOffset: null,
          hasMore: nextPage !== null,
          nextPage,
          nextOffset: null,
          totalCount,
          ...(complete && totalCount !== undefined ? { replyWatermark: totalCount } : {})
        },
        {
          parserVariant: complete ? 'html-topic' : 'html-topic-partial',
          candidateCount: detail.replyNodeCount,
          validCount: replies.length,
          droppedCount: Math.max(0, detail.replyNodeCount - replies.length),
          isExpectedEmpty: complete && totalCount === 0
        }
      ),
      order
    );
  };

  if (position.kind === 'cursor') {
    if (!Number.isSafeInteger(position.page) || position.page <= 0) {
      throw new Error('V2EX 回复页码不正确');
    }
    const detail = parseV2exReplyDetail(await readHtmlPage(position.page), id);
    const replies = visibleV2exHtmlReplyPage(detail, position.page);
    const result = replyWindow(detail, position.page, replies);
    if (!result.items.length && result.totalCount !== 0) throw new Error(V2EX_REPLY_COLLECTION_ERROR);
    return result;
  }

  let first: V2exHtmlDetail | null;
  try {
    first = parseV2exReplyDetail(await readHtmlPage(1), id);
  } catch (error) {
    if (options.signal?.aborted || error instanceof V2exTopicMismatchError) throw error;
    first = null;
  }
  const target = position.kind === 'target' ? position.target : undefined;
  const firstReplies = visibleV2exHtmlReplyPage(first, 1, target);
  if (first && (firstReplies.length > 0 || first.replyCount === 0)) {
    const count = first.replyCount ?? options.replyCount;
    const known = new Set([1, ...first.linkedPages]);
    if (target && !matchesV2exTarget(firstReplies, target)) {
      const visited = new Set([1]);
      while (visited.size < V2EX_LINKED_REPLY_PAGE_LIMIT) {
        const page = nextV2exTargetPage(known, visited, target);
        if (page === undefined) break;
        visited.add(page);
        const document = await readHtmlPage(page);
        for (const linked of document.linkedPages) known.add(linked);
        // A duplicate or conflicting target still needs the full page's identity checks.
        const rows = document.root.querySelectorAll(REPLY_ROWS);
        if (!hasV2exTargetRow(rows, target)) continue;
        const detail = parseV2exReplyDetail(document, id, rows);
        const replies = visibleV2exHtmlReplyPage(detail, page, target);
        if (matchesV2exTarget(replies, target)) return replyWindow(detail, page, replies, known, count);
      }
      throw new Error('V2EX 目标楼层未找到');
    }
    if (!target && order === 'newest') {
      // The origin's largest linked page strictly increases. Intermediate pages supply navigation only.
      let page = first.linkedPages.at(-1) ?? 1;
      for (let hops = 1; page > 1; hops++) {
        const document = await readHtmlPage(page);
        for (const linked of document.linkedPages) known.add(linked);
        const latest = document.linkedPages.at(-1) ?? page;
        if (latest <= page || hops >= V2EX_LINKED_REPLY_PAGE_LIMIT) {
          const detail = parseV2exReplyDetail(document, id);
          return replyWindow(detail, page, visibleV2exHtmlReplyPage(detail, page), known, count);
        }
        page = latest;
      }
    }
    return replyWindow(first, 1, firstReplies, known, count);
  }

  // No visible HTML replies were available. Preserve any off-page metadata for API rows.
  const topicData = await readJson<unknown[]>(await requestTopicJson(id, 'topics', options));
  const { topic } = requestedV2exTopic(topicData, id);
  const replyData = await readJson<unknown>(await requestTopicJson(id, 'replies', options));
  if (!Array.isArray(replyData)) throw new Error(V2EX_REPLY_COLLECTION_ERROR);
  const apiRows: unknown[] = replyData;
  const apiReplies = uniqueV2exReplies(
    mergeV2exReplyMeta(
      apiRows.flatMap((raw) => {
        const reply = normalizeReply(raw, id);
        return reply ? [reply] : [];
      }),
      first
    ),
    target
  );
  apiReplies.sort((left, right) => (left.floor ?? Number.MAX_SAFE_INTEGER) - (right.floor ?? Number.MAX_SAFE_INTEGER));
  const replyCount = topic.replyCount;
  const laterPage = first?.linkedPages.find((page) => page > 1) ?? null;
  const complete = laterPage === null && isCompleteV2exReplyCollection(apiReplies, apiRows.length, replyCount);
  if (!complete && apiReplies.length === 0) throw new Error(V2EX_REPLY_COLLECTION_ERROR);
  if (position.kind === 'target' && !findReplyLocation(apiReplies, position.target)) {
    throw new Error('V2EX 目标楼层未找到');
  }
  const result = annotateSourceDiagnosticSummary(
    {
      items: apiReplies,
      completeness: complete ? ('complete' as const) : ('partial' as const),
      currentPage: 1,
      currentOffset: 0,
      previousPage: null,
      previousOffset: null,
      hasMore: laterPage !== null,
      nextPage: laterPage,
      nextOffset: null,
      totalCount: credibleV2exReplyCount(replyCount, apiReplies),
      ...(complete && (replyCount === 0 || apiReplies.some((reply) => reply.floor === replyCount))
        ? { replyWatermark: replyCount }
        : {})
    },
    {
      parserVariant: complete ? 'api-topic-fallback' : 'api-topic-partial',
      candidateCount: Math.max(apiRows.length, first?.replyNodeCount || 0),
      validCount: apiReplies.length,
      droppedCount: Math.max(0, Math.max(apiRows.length, first?.replyNodeCount || 0) - apiReplies.length),
      partialErrorCount: Number(!first),
      isExpectedEmpty: complete && replyCount === 0
    }
  );
  return orientReplyWindow(result, order);
}
