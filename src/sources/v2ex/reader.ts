import { normalizeTopicId } from '@/domain/forum/numericValues';
import { mergeTopics } from '@/domain/forum/feed';
import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  fetchWithTimeout,
  RequestCanceledError,
  withAbortableTimeout,
  type Fetcher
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
  hasRenderableHtmlContent,
  isRecord,
  parsePositiveInteger,
  parseHtml,
  textExcerpt,
  textExcerptFromPlainText,
  textContentFromHtml,
  toIsoString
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
  v2exPageHrefFromOnclick as pageHrefFromOnclick
} from './protocol';
import { annotateSourceDiagnosticSummary } from '@/platform/diagnostics/sourceDiagnosticSummary';
import { orientReplyWindow } from '@/sources/replyWindows';
import { findReplyLocation, matchesReplyLocation } from '@/domain/forum/replyLocation';

const HTML_LIST_PAGE_SIZE = 20;
const V2EX_FEED_CURSOR_LIMIT = 200;
const V2EX_LINKED_REPLY_PAGE_LIMIT = 100;
const V2EX_REPLY_PAGE_SIZE = 100;
const V2EX_HTML_TIMEZONE = '+08:00';
const V2EX_RELATIVE_TIME =
  /\b(?:(?:\d{1,4}\s*(?:seconds?|secs?|minutes?|mins?|hours?|hrs?|days?|weeks?|months?|years?|[smhdw])\s*){1,3}ago|just now|yesterday)\b|(?:\d{1,4}\s*(?:年|个月|周|天|小时|分钟|秒)\s*){1,3}前|刚刚|刚才|昨天|前天/i;
const V2EX_LAST_REPLY_MARKER = /最后回复来自|lastly replied by|last reply from/i;
type V2exFeedScan =
  { kind: 'reading'; page: number; items: Topic[] } | { kind: 'ready'; items: Topic[]; remoteHasMore: boolean };
type V2exRecentPosition = { page: number; firstId?: string };
type V2exFeedCursor = { seenIds: Set<string>; recent?: V2exRecentPosition };

export interface V2exOptions {
  cursor?: string | null;
  fetcher?: Fetcher;
  signal?: AbortSignal;
  timeoutMs?: number;
}

type V2exHtmlReplyMeta = {
  authorLevelLabel?: Reply['authorLevelLabel'];
  commentId?: number;
  createdAt?: string;
  floor?: number;
  replyTarget?: Reply['replyTarget'];
  thanksCount?: number;
};

type V2exHtmlDetail = {
  accessRequirement?: TopicDetail['accessRequirement'];
  linkedPages: number[];
  replyCount?: number;
  replyCountConflict: boolean;
  replyNodeCount: number;
  supplementHtml: string;
  tags: string[];
  upvoteCount?: number;
  viewCount?: number;
  replies: Reply[];
  repliesByCommentId: Map<number, V2exHtmlReplyMeta>;
  repliesByFloor: Map<number, V2exHtmlReplyMeta>;
};

type V2exReplyRead =
  | { kind: 'seed'; detail: V2exHtmlDetail }
  | {
      kind: 'target-scan';
      page: number;
      detail: V2exHtmlDetail;
      known: Set<number>;
      visited: Set<number>;
      candidates: Reply[];
      target: ReplyLocationTarget;
      floorPage: number | undefined;
    }
  | { kind: 'tail-scan'; page: number; detail: V2exHtmlDetail; known: Set<number>; visited: Set<number> }
  | { kind: 'ready'; page: number; detail: V2exHtmlDetail; known: Set<number> }
  | { kind: 'fallback-failed-html' }
  | { kind: 'fallback-insufficient-html'; detail: V2exHtmlDetail };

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

export function normalizeHtmlTopic(
  element: ReturnType<ReturnType<typeof parseHtml>['querySelectorAll']>[number],
  fallbackCategory?: string
): Topic | null {
  const link = element.querySelector('.topic-link');
  const href = link?.getAttribute('href') || '';
  const id = href.match(/\/t\/(\d+)/)?.[1];
  const title = elementText(link);
  if (!id || !title) {
    return null;
  }
  const nodeLink = element.querySelector('a.node');
  const categoryId = nodeIdFromHref(nodeLink?.getAttribute('href')) || fallbackCategory;
  const memberLink =
    element.querySelector('.topic_info strong a[href^="/member/"]') ||
    element.querySelector('strong a[href^="/member/"]') ||
    element.querySelector('a[href^="/member/"]');
  const memberHref = memberLink?.getAttribute('href') || '';
  const memberName =
    elementText(memberLink) || elementText(element.querySelector('.small.fade strong, .fade.small strong'));
  const avatar = element.querySelector('img.avatar')?.getAttribute('src');
  const info = element.querySelector('.topic_info');
  const infoText = info
    ? elementText(info)
    : element
        .querySelectorAll('.small.fade, .fade.small')
        .map((node) => elementText(node))
        .filter(Boolean)
        .join(' • ');
  const timeElement = info?.querySelector('time, span[title]') || element.querySelector('time[datetime], span[title]');
  const visibleTime = timeElement?.rawTagName === 'time' ? elementText(timeElement) : '';
  const timestamp = timeElement?.getAttribute('datetime') || timeElement?.getAttribute('title');
  const replyBadge =
    element.querySelector(
      `td[align="right"] a[href*="/t/${id}#reply"].count_livid,td[align="right"] a[href*="/t/${id}#reply"].count_orange`
    ) ||
    element.querySelector('td[align="right"] .count_livid,td[align="right"] .count_orange') ||
    element.querySelector('.count_livid');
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
    authorUrl: memberHref ? absoluteUrl(memberHref, BASE_URL) : memberName ? memberUrl(memberName) : undefined,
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

function parseV2exThanksCount(value: unknown) {
  const raw = String(value || '');
  const text = textContentFromHtml(raw);
  const hasThanksText = /(thanks?|感谢|谢)/i.test(text);
  const hasHeartIcon = /(?:^|[/_-])heart/i.test(raw);
  if (!hasThanksText && !hasHeartIcon) {
    return undefined;
  }
  const count = parsePositiveInteger(text);
  return count > 0 ? count : undefined;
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

function statCountByInteraction(data: unknown, pattern: RegExp) {
  if (!isRecord(data)) {
    return undefined;
  }
  const rawStats = data.interactionStatistic;
  const stats = Array.isArray(rawStats) ? rawStats : rawStats ? [rawStats] : [];
  for (const stat of stats) {
    if (!isRecord(stat) || !pattern.test(interactionTypeName(stat.interactionType))) {
      continue;
    }
    const count = v2exStructuredCount(stat.userInteractionCount);
    if (typeof count === 'number') {
      return count;
    }
  }
  return undefined;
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

function parseV2exCommentCount(root: ReturnType<typeof parseHtml>) {
  for (const script of root.querySelectorAll('script[type="application/ld+json"]')) {
    try {
      const count = commentCountFromStructuredData(JSON.parse(script.text));
      if (typeof count === 'number') return count;
    } catch {
      // Ignore unrelated structured data.
    }
  }
  return undefined;
}

function parseV2exInteractionCount(root: ReturnType<typeof parseHtml>, pattern: RegExp) {
  for (const script of root.querySelectorAll('script[type="application/ld+json"]')) {
    try {
      const parsed = JSON.parse(script.text);
      const count = statCountByInteraction(parsed, pattern);
      if (typeof count === 'number') {
        return count;
      }
    } catch {
      // Ignore unrelated structured data.
    }
  }
  return undefined;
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
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const element of root.querySelectorAll('a.tag')) {
    const tag = elementText(element);
    if (tag && !seen.has(tag)) {
      seen.add(tag);
      tags.push(tag);
    }
  }
  return tags;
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

function parseV2exReplyMeta(root: ReturnType<typeof parseHtml>, id: string) {
  const repliesByCommentId = new Map<number, V2exHtmlReplyMeta>();
  const repliesByFloor = new Map<number, V2exHtmlReplyMeta>();
  const replies: Reply[] = [];
  const replyNodes = root.querySelectorAll('[id^="r_"]');
  for (const element of replyNodes) {
    const commentId = parsePositiveInteger(String(element.getAttribute('id') || '').replace(/^r_/, ''));
    const floor = parsePositiveInteger(element.querySelector('.no')?.text);
    const replyTimeCandidate = element
      .querySelectorAll('.ago, .fade.small, .small.fade, time')
      .find((item) => parseV2exThanksCount(item.innerHTML || item.text) === undefined);
    const replyTimeText = elementText(replyTimeCandidate);
    const createdAt =
      toV2exHtmlIsoString(
        element.querySelector('.ago')?.getAttribute('title') ||
          replyTimeCandidate?.getAttribute('datetime') ||
          replyTimeCandidate?.getAttribute('title')
      ) ||
      (/^\d{4}[-/]/.test(replyTimeText) ? toV2exHtmlIsoString(replyTimeText) : '') ||
      replyTimeText.match(V2EX_RELATIVE_TIME)?.[0] ||
      '';
    const replyContent = element.querySelector('.reply_content')?.innerHTML || '';
    const thanksCount = element
      .querySelectorAll('.small')
      .map((item) => parseV2exThanksCount(item.innerHTML || item.text))
      .find((count): count is number => typeof count === 'number');
    const replyTargetAuthor = v2exReplyTargetAuthor(replyContent);
    const replyTarget = replyTargetAuthor
      ? { author: { name: replyTargetAuthor, username: replyTargetAuthor } }
      : undefined;
    const authorLevelLabel = element.querySelector('.badge.pro') ? 'Pro' : undefined;
    const meta: V2exHtmlReplyMeta = {
      ...(authorLevelLabel ? { authorLevelLabel } : {}),
      ...(commentId ? { commentId } : {}),
      ...(floor ? { floor } : {}),
      ...(createdAt ? { createdAt } : {}),
      ...(thanksCount ? { thanksCount } : {}),
      ...(replyTarget ? { replyTarget } : {})
    };
    if (commentId) {
      repliesByCommentId.set(commentId, meta);
    }
    if (floor) {
      repliesByFloor.set(floor, meta);
    }
    const authorLink =
      element.querySelector('strong a[href^="/member/"]') ||
      element.querySelector('a.dark[href^="/member/"]') ||
      element.querySelector('a[href^="/member/"]');
    const author = elementText(authorLink);
    const authorHref = authorLink?.getAttribute('href') || '';
    const preparedContent = prepareSanitizedForumContent(replyContent, {
      baseUrl: BASE_URL,
      role: 'reply',
      source: 'v2ex',
      topicId: id
    });
    const contentHtml = preparedContent.contentHtml;
    const reply: Reply | null = shouldKeepV2exReply(commentId, author, contentHtml)
      ? {
          author,
          authorId: author || undefined,
          authorAvatar: absoluteUrl(element.querySelector('img.avatar')?.getAttribute('src'), BASE_URL),
          authorUrl: authorHref ? absoluteUrl(authorHref, BASE_URL) : author ? memberUrl(author) : undefined,
          contentHtml,
          preparedContent,
          createdAt,
          ...(authorLevelLabel ? { authorLevelLabel } : {}),
          ...(floor ? { floor } : {}),
          ...(commentId ? { commentId } : {}),
          ...(replyTarget ? { replyTarget } : {}),
          ...(typeof thanksCount === 'number' ? { thanksCount } : {})
        }
      : null;
    if (reply) {
      replies.push(reply);
    }
  }
  return { replyNodeCount: replyNodes.length, replies, repliesByCommentId, repliesByFloor };
}

function parseV2exLinkedTopicPages(root: ReturnType<typeof parseHtml>, id: string) {
  const linkedPages = new Set<number>();
  const expectedOrigin = new URL(BASE_URL).origin;
  const expectedPath = `/t/${encodeURIComponent(id)}`;
  const topicPageUrl = `${BASE_URL}${expectedPath}`;
  for (const link of root.querySelectorAll('a[href], input[onclick], button[onclick]')) {
    if (link.closest('.topic_content, .reply_content, .subtle, .markdown_body, blockquote, [id^="r_"]')) continue;
    const isLink = link.rawTagName.toLowerCase() === 'a';
    const rawHref = isLink ? link.getAttribute('href') || '' : pageHrefFromOnclick(link.getAttribute('onclick'));
    if (!rawHref) continue;
    const label = elementText(link) || String(link.getAttribute('value') || '').trim();
    const isPager =
      !isLink || link.classList.contains('page_normal') || /\b(?:next|prev)\b/i.test(link.getAttribute('rel') || '');
    if (!isPager && !/^(?:\d+|[上下]一?页|next|previous|[‹›«»←→])$/i.test(label)) continue;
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

function parseV2exHtmlDetail(html: string, id: string): V2exHtmlDetail {
  const root = parseHtml(html);
  const replyMeta = parseV2exReplyMeta(root, id);
  const replyActionCount = parseV2exInteractionCount(root, /ReplyAction/i);
  const commentCount = parseV2exCommentCount(root);
  return {
    accessRequirement: v2exHtmlAccessRequirement(root),
    linkedPages: parseV2exLinkedTopicPages(root, id),
    replyCount: replyActionCount ?? commentCount,
    replyCountConflict:
      typeof replyActionCount === 'number' && typeof commentCount === 'number' && replyActionCount !== commentCount,
    replyNodeCount: replyMeta.replyNodeCount,
    supplementHtml: parseV2exSupplements(root),
    tags: parseV2exTags(root),
    upvoteCount: parseV2exTopicUpvoteCount(root),
    viewCount: parseV2exInteractionCount(root, /ViewAction/i),
    replies: replyMeta.replies,
    repliesByCommentId: replyMeta.repliesByCommentId,
    repliesByFloor: replyMeta.repliesByFloor
  };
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
  const declaredCount = detail.replyCount ?? knownReplyCount;
  const hasLaterPage = detail.linkedPages.some((page) => page > currentPage);
  const expectedFirstFloor = (currentPage - 1) * V2EX_REPLY_PAGE_SIZE + 1;
  const expectedLastFloor =
    typeof declaredCount === 'number'
      ? Math.min(currentPage * V2EX_REPLY_PAGE_SIZE, declaredCount)
      : hasLaterPage
        ? currentPage * V2EX_REPLY_PAGE_SIZE
        : undefined;
  const countAgrees =
    (typeof declaredCount === 'number' || hasLaterPage) &&
    !detail.replyCountConflict &&
    (typeof detail.replyCount !== 'number' ||
      typeof knownReplyCount !== 'number' ||
      detail.replyCount === knownReplyCount) &&
    (typeof declaredCount !== 'number' || !hasLaterPage || currentPage * V2EX_REPLY_PAGE_SIZE < declaredCount) &&
    (typeof declaredCount !== 'number' || declaredCount <= currentPage * V2EX_REPLY_PAGE_SIZE || hasLaterPage);
  return (
    countAgrees &&
    detail.replyNodeCount === replies.length &&
    (replies.length === 0
      ? detail.replyCount === 0
      : typeof expectedLastFloor === 'number' &&
        replies.length === expectedLastFloor - expectedFirstFloor + 1 &&
        replies.every((reply, index) => reply.floor === expectedFirstFloor + index))
  );
}

function v2exReplyPageNeighbors(detail: V2exHtmlDetail, currentPage: number) {
  const linkedPages = detail.linkedPages.filter((page) => page !== currentPage);
  return {
    previousPage: linkedPages.filter((page) => page < currentPage).at(-1) ?? null,
    nextPage: linkedPages.find((page) => page > currentPage) ?? null
  };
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
    rows.flatMap((row) => {
      const topic = normalizeHtmlTopic(row);
      return topic ? [topic] : [];
    })
  );
  const hasRecentLink = (main ?? root).querySelectorAll('a[href]').some((link) => {
    const href = link.getAttribute('href') || '';
    return /^(?:https:\/\/www\.v2ex\.com)?\/recent(?:[?#]|$)/.test(href);
  });
  return { items, candidateCount: rows.length, hasRecentLink };
}

function parseV2exListPage(html: string, page: number, path: string, fallbackCategory?: string) {
  const root = parseHtml(html);
  const items = root
    .querySelectorAll('.cell')
    .map((element) => normalizeHtmlTopic(element, fallbackCategory))
    .filter(Boolean) as Topic[];
  const expectedOrigin = new URL(BASE_URL).origin;
  const hasMore = root.querySelectorAll('a[href], input[onclick], button[onclick]').some((control) => {
    const rawHref =
      control.rawTagName.toLowerCase() === 'a'
        ? control.getAttribute('href') || ''
        : pageHrefFromOnclick(control.getAttribute('onclick'));
    if (!rawHref) return false;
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
  const candidateCount = Math.max(items.length, root.querySelectorAll('.cell.item').length);
  return { items, hasMore, candidateCount };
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

export async function fetchJson<T>(url: string, options: V2exOptions = {}) {
  const response = await fetchWithTimeout(
    url,
    {
      headers: { Accept: 'application/json,text/plain,*/*', Referer: BASE_URL }
    },
    options
  );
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

export async function fetchText(url: string, options: V2exOptions = {}) {
  const response = await fetchWithTimeout(
    url,
    {
      headers: { Accept: 'text/html,application/xhtml+xml,*/*', Referer: BASE_URL }
    },
    options
  );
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
  const cursor = options.continuation;
  const useCursorScan = Boolean(
    (!options.category && cursor && (cursor.recent || cursor.seenIds.size)) ||
    (options.category && (options.page === 1 || (cursor && (cursor.recent || cursor.seenIds.size))))
  );
  if (useCursorScan) {
    if (options.limit <= 0) return { items: [], hasMore: false, nextPage: null, candidateCount: 0, droppedCount: 0 };
    const seenIds = cursor?.seenIds ?? new Set<string>();
    return withAbortableTimeout(
      async (signal) => {
        let items: Topic[] = [];
        let candidateCount = 0;
        let droppedCount = 0;
        const scannedWindows = new Map<string, number>();
        // Older full cursors have already discarded earlier IDs. Find their first overlap once.
        let seekOverlap =
          !options.category && !cursor?.recent && options.page > 2 && seenIds.size === V2EX_FEED_CURSOR_LIMIT;
        let firstId = cursor?.recent?.firstId;
        const estimatedPage = Math.floor(v2exHtmlWindowStart(options) / HTML_LIST_PAGE_SIZE) + 1;
        for (let page = cursor?.recent?.page ?? 1; ; page++) {
          if (signal.aborted) throw new RequestCanceledError();
          const html = await fetchText(`${BASE_URL}${path}?p=${page}`, { ...options, signal });
          const upstream = parseV2exListPage(html, page, path, options.category);
          candidateCount += upstream.candidateCount;
          droppedCount += upstream.candidateCount - upstream.items.length;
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
            items = mergeTopics(
              items,
              upstream.items.slice(start).filter((item) => !seenIds.has(item.id))
            );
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
  let candidateCount = 0;
  let droppedCount = 0;
  let scan: V2exFeedScan =
    0 < needed
      ? { kind: 'reading', page: firstHtmlPage, items: [] }
      : { kind: 'ready', items: [], remoteHasMore: false };
  while (scan.kind === 'reading') {
    const html = await fetchText(`${BASE_URL}${path}?p=${scan.page}`, options);
    const pageResult = parseV2exListPage(html, scan.page, path, options.category);
    candidateCount += pageResult.candidateCount;
    droppedCount += pageResult.candidateCount - pageResult.items.length;
    scan.items.push(...pageResult.items);
    scan =
      pageResult.hasMore && pageResult.items.length > 0 && scan.items.length < needed
        ? { kind: 'reading', page: scan.page + 1, items: scan.items }
        : { kind: 'ready', items: scan.items, remoteHasMore: pageResult.hasMore };
  }
  const items = scan.items.slice(skip, skip + options.limit);
  const hasMore = items.length === options.limit && (scan.items.length > skip + options.limit || scan.remoteHasMore);
  return { items, hasMore, nextPage: hasMore ? options.page + 1 : null, candidateCount, droppedCount };
}

export async function getV2exFeed(
  options: V2exOptions & {
    page?: number;
    limit?: number;
    category?: string;
    feedFilter?: V2exFeedFilter;
  } = {}
): Promise<FeedResponse> {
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
  const replyTargetAuthor = v2exReplyTargetAuthor(sourceHtml);
  const replyTarget = replyTargetAuthor
    ? { author: { name: replyTargetAuthor, username: replyTargetAuthor } }
    : undefined;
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
  if (!detail) {
    return replies;
  }
  return replies.map((reply) => {
    const meta = reply.commentId ? detail.repliesByCommentId.get(reply.commentId) : undefined;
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

function requestedV2exTopic(data: unknown, id: string) {
  const raw = Array.isArray(data) ? data[0] : undefined;
  const topic = normalizeApiTopic(raw);
  if (!isRecord(raw) || !topic) throw new Error('V2EX 主题不存在');
  if (topic.id !== normalizeTopicId(id)) throw new Error('V2EX 返回的主题与请求不符');
  return { topic, raw };
}

export async function getV2exTopic(
  id: string,
  options: V2exOptions & { replyLimit?: number } = {}
): Promise<TopicDetail> {
  let detailHtmlFailed = false;
  const [topicData, detailHtml] = await Promise.all([
    fetchJson<unknown[]>(`${BASE_URL}/api/topics/show.json?id=${encodeURIComponent(id)}`, options),
    fetchText(`${BASE_URL}/t/${encodeURIComponent(id)}`, options).catch(() => {
      detailHtmlFailed = true;
      return '';
    })
  ]);
  const { topic, raw: rawTopic } = requestedV2exTopic(topicData, id);
  const htmlDetail = detailHtml ? parseV2exHtmlDetail(detailHtml, id) : null;
  const preparedContent = prepareSanitizedForumContent(
    appendV2exSupplementHtml(v2exApiContentHtml(rawTopic), htmlDetail?.supplementHtml || ''),
    { baseUrl: BASE_URL, role: 'opening', source: 'v2ex', topicId: id }
  );
  const htmlAccessRequirement = !textContentFromHtml(preparedContent.contentHtml)
    ? htmlDetail?.accessRequirement
    : undefined;
  const replies = visibleV2exHtmlReplyPage(htmlDetail, 1);
  const htmlReplyCount = htmlDetail?.replyCountConflict ? undefined : htmlDetail?.replyCount;
  const htmlReplyNodeCount = htmlDetail?.replyNodeCount || 0;
  const replyNextPage = htmlDetail?.linkedPages.find((page) => page > 1) ?? null;
  const replyCount = credibleV2exReplyCount(htmlReplyCount ?? topic.replyCount, replies, replyNextPage !== null);
  const replyWindowComplete = Boolean(
    htmlDetail &&
    v2exReplyPageIsComplete(htmlDetail, replies, 1, replyCount) &&
    (replies.length > 0 || replyCount === 0)
  );
  const parserVariant = replyWindowComplete
    ? typeof htmlReplyCount === 'number'
      ? 'html-topic'
      : 'html-topic-fallback'
    : 'html-topic-partial';
  const result = {
    ...topic,
    mediaReferrer: { documentUrl: topic.url },
    ...(typeof htmlDetail?.upvoteCount === 'number' ? { upvoteCount: htmlDetail.upvoteCount } : {}),
    ...(typeof htmlDetail?.viewCount === 'number' ? { viewCount: htmlDetail.viewCount } : {}),
    ...(htmlDetail?.tags.length ? { tags: htmlDetail.tags } : {}),
    replyCount,
    ...(replyWindowComplete && replyCount !== undefined ? { replyWatermark: replyCount } : {}),
    replyCompleteness: replyWindowComplete ? ('complete' as const) : ('partial' as const),
    contentHtml: preparedContent.contentHtml,
    preparedContent,
    replies,
    replyHasMore: replyNextPage !== null,
    replyNextPage,
    ...(!topic.accessRequirement && htmlAccessRequirement ? { accessRequirement: htmlAccessRequirement } : {})
  };
  return annotateSourceDiagnosticSummary(result, {
    parserVariant,
    candidateCount: 1 + htmlReplyNodeCount,
    validCount: 1 + replies.length,
    droppedCount: Math.max(0, htmlReplyNodeCount - replies.length),
    partialErrorCount: Number(detailHtmlFailed)
  });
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
  const readHtmlPage = async (page: number) =>
    parseV2exHtmlDetail(
      await fetchText(
        page === 1 ? `${BASE_URL}/t/${encodeURIComponent(id)}` : `${BASE_URL}/t/${encodeURIComponent(id)}?p=${page}`,
        options
      ),
      id
    );
  const replyWindow = (
    detail: V2exHtmlDetail,
    currentPage: number,
    knownReplyCount = options.replyCount,
    knownPages: readonly number[] = []
  ) => {
    const replies = visibleV2exHtmlReplyPage(
      detail,
      currentPage,
      position.kind === 'target' ? position.target : undefined
    );
    const declaredTotalCount =
      detail.replyCountConflict ||
      (typeof detail.replyCount === 'number' &&
        typeof knownReplyCount === 'number' &&
        detail.replyCount !== knownReplyCount)
        ? knownReplyCount
        : (detail.replyCount ?? knownReplyCount);
    const complete = v2exReplyPageIsComplete(detail, replies, currentPage, knownReplyCount);
    const navigationDetail = {
      ...detail,
      linkedPages: [...new Set([...detail.linkedPages, ...knownPages])].sort((left, right) => left - right)
    };
    const { previousPage, nextPage } = v2exReplyPageNeighbors(navigationDetail, currentPage);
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
    const detail = await readHtmlPage(position.page);
    const result = replyWindow(detail, position.page);
    if (!result.items.length && result.totalCount !== 0) throw new Error(V2EX_REPLY_COLLECTION_ERROR);
    return result;
  }

  let read: V2exReplyRead;
  try {
    read = { kind: 'seed', detail: await readHtmlPage(1) };
  } catch (error) {
    if (options.signal?.aborted) throw error;
    read = { kind: 'fallback-failed-html' };
  }
  const target = position.kind === 'target' ? position.target : undefined;
  const firstDetail = read.kind === 'seed' ? read.detail : null;
  const firstReplies = visibleV2exHtmlReplyPage(firstDetail, 1, target);
  const firstReplyCount = firstDetail?.replyCountConflict
    ? options.replyCount
    : (firstDetail?.replyCount ?? options.replyCount);
  if (read.kind === 'seed') {
    const detail = read.detail;
    const known = new Set([1, ...detail.linkedPages]);
    read =
      firstReplies.length > 0 || (!detail.replyCountConflict && detail.replyCount === 0)
        ? position.kind === 'target'
          ? {
              kind: 'target-scan',
              page: 1,
              detail,
              known,
              visited: new Set([1]),
              candidates: firstReplies,
              target: position.target,
              floorPage: position.target.floor ? Math.ceil(position.target.floor / V2EX_REPLY_PAGE_SIZE) : undefined
            }
          : order === 'newest'
            ? { kind: 'tail-scan', page: 1, detail, known, visited: new Set() }
            : { kind: 'ready', page: 1, detail, known }
        : { kind: 'fallback-insufficient-html', detail };
  }
  while (read.kind === 'target-scan' || read.kind === 'tail-scan') {
    const scan: V2exReplyRead = read;
    if (scan.kind === 'target-scan') {
      if (findReplyLocation(scan.candidates, scan.target)) {
        read = { kind: 'ready', page: scan.page, detail: scan.detail, known: scan.known };
      } else {
        if (
          scan.candidates.some((reply) =>
            matchesReplyLocation(reply, { ...scan.target, expectedAuthorUsername: undefined })
          )
        ) {
          throw new Error('V2EX 目标楼层未找到或引用不匹配');
        }
        const pendingPages: number[] = [...scan.known].filter((page) => !scan.visited.has(page));
        const nextPage: number | undefined =
          pendingPages.find((page) => page === scan.target.pageHint) ??
          pendingPages.find((page) => page === scan.floorPage) ??
          pendingPages.reduce((smallest, page) => Math.min(smallest, page), pendingPages[0]);
        if (!nextPage || scan.visited.size >= V2EX_LINKED_REPLY_PAGE_LIMIT) {
          throw new Error('V2EX 目标楼层未找到');
        }
        scan.visited.add(nextPage);
        const detail: V2exHtmlDetail = await readHtmlPage(nextPage);
        detail.linkedPages.forEach((page) => scan.known.add(page));
        read = { ...scan, page: nextPage, detail, candidates: visibleV2exHtmlReplyPage(detail, nextPage, scan.target) };
      }
    } else {
      scan.visited.add(scan.page);
      let nextPage: number = scan.page;
      for (const page of scan.known) nextPage = Math.max(nextPage, page);
      if (nextPage === scan.page) {
        read = { kind: 'ready', page: scan.page, detail: scan.detail, known: scan.known };
      } else {
        const detail: V2exHtmlDetail = await readHtmlPage(nextPage);
        detail.linkedPages.forEach((page) => scan.known.add(page));
        read =
          scan.visited.size >= V2EX_LINKED_REPLY_PAGE_LIMIT
            ? { kind: 'ready', page: nextPage, detail, known: scan.known }
            : { ...scan, page: nextPage, detail };
      }
    }
  }
  if (read.kind === 'ready') return replyWindow(read.detail, read.page, firstReplyCount, [...read.known]);

  const detail = read.kind === 'fallback-insufficient-html' ? read.detail : null;
  const topicData = await fetchJson<unknown[]>(
    `${BASE_URL}/api/topics/show.json?id=${encodeURIComponent(id)}`,
    options
  );
  const { topic } = requestedV2exTopic(topicData, id);
  const replyData = await fetchJson<unknown>(
    `${BASE_URL}/api/replies/show.json?topic_id=${encodeURIComponent(id)}&page=1`,
    options
  );
  if (!Array.isArray(replyData)) throw new Error(V2EX_REPLY_COLLECTION_ERROR);
  const apiRows: unknown[] = replyData;
  const apiReplies = uniqueV2exReplies(
    mergeV2exReplyMeta(
      apiRows.flatMap((raw) => {
        const reply = normalizeReply(raw, id);
        return reply ? [reply] : [];
      }),
      detail
    ),
    target
  );
  const combinedReplies = uniqueV2exReplies([...apiReplies, ...firstReplies], target).sort(
    (left, right) => (left.floor ?? Number.MAX_SAFE_INTEGER) - (right.floor ?? Number.MAX_SAFE_INTEGER)
  );
  const replyCount = topic.replyCount;
  const laterPage = detail?.linkedPages.find((page) => page > 1) ?? null;
  const complete =
    laterPage === null &&
    combinedReplies.length === apiReplies.length &&
    isCompleteV2exReplyCollection(apiReplies, apiRows.length, replyCount);
  if (!complete && combinedReplies.length === 0) throw new Error(V2EX_REPLY_COLLECTION_ERROR);
  if (position.kind === 'target' && !findReplyLocation(combinedReplies, position.target)) {
    throw new Error('V2EX 目标楼层未找到');
  }
  const result = annotateSourceDiagnosticSummary(
    {
      items: combinedReplies,
      completeness: complete ? ('complete' as const) : ('partial' as const),
      currentPage: 1,
      currentOffset: 0,
      previousPage: null,
      previousOffset: null,
      hasMore: laterPage !== null,
      nextPage: laterPage,
      nextOffset: null,
      totalCount: credibleV2exReplyCount(replyCount, combinedReplies),
      ...(complete && (replyCount === 0 || combinedReplies.some((reply) => reply.floor === replyCount))
        ? { replyWatermark: replyCount }
        : {})
    },
    {
      parserVariant: complete ? 'api-topic-fallback' : 'api-topic-partial',
      candidateCount: Math.max(apiRows.length, detail?.replyNodeCount || 0),
      validCount: combinedReplies.length,
      droppedCount: Math.max(0, Math.max(apiRows.length, detail?.replyNodeCount || 0) - combinedReplies.length),
      partialErrorCount: Number(read.kind === 'fallback-failed-html'),
      isExpectedEmpty: complete && replyCount === 0
    }
  );
  return orientReplyWindow(result, order);
}
