import { decodeLooseBase64, decodeResponseUtf8 } from '@/platform/network/responseBytes';
import type { HTMLElement } from 'node-html-parser';
import {
  canContainCloudflareChallengePage,
  isCloudflareChallengeResponse
} from '@/platform/network/cloudflareChallenge';
import type { Topic, TopicDetail } from '@/domain/forum/models';
import {
  absoluteUrl,
  createForumTextIndex,
  elementText,
  isRecord,
  parseHtml,
  parsePositiveInteger,
  toIsoString,
  type ForumTextSegment
} from '@/domain/forum/html';
import { accessRequirementFromPlainText } from '@/domain/forum/accessRequirements';
import { isNodeSeekHost, sourceCatalog } from '@/domain/forum/sourceCatalog';

export const NODESEEK_BASE_URL: string = sourceCatalog.nodeseek.baseUrl;
export const NODESEEK_FLOORS_PER_PAGE = 10;
// The site's search rejection template renders a centered message in place of results.
export const NODESEEK_SEARCH_REJECTION_SELECTOR =
  '#nsk-body > #nsk-body-left > div[style*="justify-content"][style*="2rem"] > div[style*="line-height"]:only-child';

export type NodeSeekPageDocument = {
  embedded: Record<string, unknown> | null;
  html: string;
  root: ReturnType<typeof parseHtml>;
};

const responseDocuments = new WeakMap<Response, NodeSeekPageDocument>();

export function parseNodeSeekPageDocument(html: string, response?: Response): NodeSeekPageDocument {
  const previous = response && responseDocuments.get(response);
  if (previous) return previous;
  let root: NodeSeekPageDocument['root'] | undefined;
  const document: NodeSeekPageDocument = {
    embedded: extractNodeSeekEmbeddedData(html),
    html,
    get root() {
      return (root ??= parseHtml(html));
    }
  };
  if (response) responseDocuments.set(response, document);
  return document;
}

export function nodeSeekTopicUrl(id: string) {
  return `${NODESEEK_BASE_URL}/post-${id}-1`;
}

export function nodeSeekSpaceUrl(id: string) {
  return `${NODESEEK_BASE_URL}/space/${encodeURIComponent(id)}`;
}

export function nodeSeekTopicPagePath(id: string, page: number) {
  return `/post-${encodeURIComponent(id)}-${page}`;
}

export function nodeSeekPositiveId(value: unknown) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^[1-9]\d*$/.test(value))) return undefined;
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : undefined;
}

function nodeSeekPostLocationFromHref(href: string | undefined) {
  if (!href) {
    return null;
  }
  try {
    const url = new URL(href, NODESEEK_BASE_URL);
    if (url.protocol !== 'https:' || !isNodeSeekHost(url.hostname) || url.port || url.username || url.password)
      return null;
    const match = url.pathname.match(/^\/post-(\d+)-(\d+)\/?$/);
    const page = parsePositiveInteger(match?.[2]);
    return match?.[1] && page ? { id: match[1], page } : null;
  } catch {
    return null;
  }
}

function nodeSeekPostPageFromHref(href: string | undefined, id: string) {
  const location = nodeSeekPostLocationFromHref(href);
  return location?.id === id ? location.page : null;
}

export function assertNodeSeekTopicIdentity(document: NodeSeekPageDocument, id: string, responseUrl?: string) {
  const postData = document.embedded && isRecord(document.embedded.postData) ? document.embedded.postData : null;
  const embeddedId = postData ? String(postData.postId || postData.id || '').trim() : '';
  if (embeddedId && embeddedId !== id) throw new Error('NodeSeek 主题身份不一致');

  for (const href of [
    responseUrl,
    document.root.querySelector('link[rel="canonical"][href]')?.getAttribute('href'),
    document.root.querySelector('a.post-title[href], .post-title a[href], .post-title[href]')?.getAttribute('href')
  ]) {
    const location = nodeSeekPostLocationFromHref(href);
    if (location && location.id !== id) throw new Error('NodeSeek 主题身份不一致');
  }
}

export function requireNodeSeekTopicEvidence(
  document: NodeSeekPageDocument,
  id: string,
  page: number,
  responseUrl: string
) {
  const fromTransport = nodeSeekPostLocationFromHref(responseUrl);
  if (!responseUrl.startsWith('https://') || fromTransport?.id !== id || fromTransport.page !== page)
    throw new Error('NodeSeek 未返回所请求的主题页');
  const post = document.embedded?.postData;
  const embeddedIds = isRecord(post) ? [post.postId, post.id].filter((value) => value !== undefined) : [];
  const embeddedPages = isRecord(post) ? [post.postPage, post.post_page].filter((value) => value !== undefined) : [];
  const linkedIds = document.root
    .querySelectorAll('link[rel="canonical"], .post-title a[href], a.post-title[href]')
    .map((link) => nodeSeekPostLocationFromHref(link.getAttribute('href'))?.id);
  const bodyIds = [...embeddedIds.map((value) => String(nodeSeekPositiveId(value) ?? '')), ...linkedIds];
  if (!bodyIds.length || bodyIds.some((value) => value !== id)) throw new Error('NodeSeek 未确认主题身份');
  if (embeddedPages.some((value) => nodeSeekPositiveId(value) !== page)) throw new Error('NodeSeek 主题页码不一致');
}

export function resolvedNodeSeekPostPage(document: NodeSeekPageDocument, id: string, responseUrl?: string) {
  const responsePage = nodeSeekPostPageFromHref(responseUrl, id);
  if (responsePage) return responsePage;
  const postData = document.embedded && isRecord(document.embedded.postData) ? document.embedded.postData : null;
  if (postData && String(postData.postId || postData.id || '') === id) {
    const embeddedPage = parsePositiveInteger(postData.postPage ?? postData.post_page);
    if (embeddedPage) return embeddedPage;
  }
  for (const selector of [
    'link[rel="canonical"][href]',
    'a.post-title[href]',
    '.post-title a[href]',
    '.post-title[href]'
  ]) {
    const page = nodeSeekPostPageFromHref(document.root.querySelector(selector)?.getAttribute('href'), id);
    if (page) return page;
  }
  return null;
}

function nodeSeekPostPagerLinks(root: ReturnType<typeof parseHtml>) {
  return [
    ...root.querySelectorAll('.nsk-pager a[href]'),
    ...root.querySelectorAll('[role="navigation"][aria-label="pagination"] a[href]'),
    ...root.querySelectorAll('a[rel="next"][href]')
  ];
}

export function nextNodeSeekPostPage(document: NodeSeekPageDocument, id: string, currentPage = 1) {
  let nextPage: number | null = null;
  for (const link of nodeSeekPostPagerLinks(document.root)) {
    const page = nodeSeekPostPageFromHref(link.getAttribute('href'), id);
    if (page && page > currentPage && (!nextPage || page < nextPage)) {
      nextPage = page;
    }
  }
  return nextPage;
}

export function lastNodeSeekPostPage(document: NodeSeekPageDocument, id: string, currentPage = 1) {
  let lastPage = currentPage;
  for (const link of nodeSeekPostPagerLinks(document.root)) {
    const page = nodeSeekPostPageFromHref(link.getAttribute('href'), id);
    if (page && page > lastPage) {
      lastPage = page;
    }
  }
  return lastPage;
}

export function nextNodeSeekListPage(document: NodeSeekPageDocument, currentPage = 1) {
  let nextPage: number | null = null;
  for (const link of document.root.querySelectorAll('a[href]')) {
    try {
      const url = new URL(link.getAttribute('href') || '', NODESEEK_BASE_URL);
      if (url.origin !== NODESEEK_BASE_URL) continue;
      const page = parsePositiveInteger(url.pathname.match(/^\/(?:categories\/[^/]+\/)?page-(\d+)\/?$/i)?.[1]);
      if (page && page > currentPage && (!nextPage || page < nextPage)) {
        nextPage = page;
      }
    } catch {
      // Ignore unrelated links.
    }
  }
  return nextPage;
}

export function withNodeSeekReplyPagination(
  topic: TopicDetail,
  document: NodeSeekPageDocument,
  id: string,
  currentPage = 1
) {
  const postData = document.embedded && isRecord(document.embedded.postData) ? document.embedded.postData : null;
  const pageCount = postData ? nodeSeekEmbeddedPostPageCount(postData) : undefined;
  const nextPage =
    nextNodeSeekPostPage(document, id, currentPage) || (pageCount && currentPage < pageCount ? currentPage + 1 : null);
  if (!topic.replyHasMore && nextPage) {
    return {
      ...topic,
      replyHasMore: true,
      replyNextPage: nextPage,
      replyNextOffset: currentPage * NODESEEK_FLOORS_PER_PAGE
    };
  }
  return topic;
}

export function safeNodeSeekTopicUrl(id: string, rawUrl?: unknown) {
  const fallback = nodeSeekTopicUrl(id);
  const next = absoluteUrl(rawUrl, NODESEEK_BASE_URL) || fallback;
  try {
    return isNodeSeekHost(new URL(next).hostname) ? next : fallback;
  } catch {
    return fallback;
  }
}

function accessRequirementFromElements(
  root: HTMLElement,
  elements: readonly HTMLElement[],
  title = ''
): Topic['accessRequirement'] | undefined {
  if (!elements.length) return undefined;
  const textIndex = createForumTextIndex(root);
  let checked: ForumTextSegment | undefined;
  for (const node of elements) {
    const segment = textIndex.range(node)[0];
    if (!segment) continue;
    if (checked?.tape === segment.tape && segment.start >= checked.start && segment.end <= checked.end) continue;
    // A negative enclosing text range cannot contain a matching permission notice.
    checked = segment;
    const { tape, start, end } = segment;
    const text = tape.text.slice(start, end).replace(/\s+/g, ' ').trim().replace(title, ' ');
    const requirement = accessRequirementFromPlainText(text);
    if (requirement) return requirement;
  }
  return undefined;
}

export function nodeSeekAccessRequirementFromListRow(
  row: HTMLElement,
  title: string
): Topic['accessRequirement'] | undefined {
  return accessRequirementFromElements(row, [...row.children, row], title);
}

function embeddedCandidates(html: string) {
  const scriptContents = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((match) => match[1]);
  const dataAttributes = [...html.matchAll(/\sdata-[\w:-]+=["']([^"']*eyJ[A-Za-z0-9+/=]+[^"']*)["']/g)].map(
    (match) => match[1]
  );
  return [...scriptContents, ...dataAttributes].flatMap((content) => content.match(/eyJ[A-Za-z0-9+/=]+/g) || []);
}

export function extractNodeSeekEmbeddedData(html: string) {
  for (const candidate of embeddedCandidates(html)) {
    try {
      const parsed = JSON.parse(decodeResponseUtf8(decodeLooseBase64(candidate)));
      if (
        isRecord(parsed) &&
        (parsed.user ||
          parsed.currentUser ||
          parsed.current_user ||
          parsed.account ||
          parsed.postData ||
          parsed.rotateTopics ||
          parsed.topicList ||
          parsed.allCategory ||
          parsed.posts)
      ) {
        return parsed;
      }
    } catch {
      // Continue scanning unrelated base64 strings.
    }
  }
  return null;
}

function hasReadableNodeSeekListItem(root: ReturnType<typeof parseHtml>) {
  return root.querySelectorAll('li.post-list-item').some((row) => {
    const link = row.querySelector('.post-title a[href*="post-"]') || row.querySelector('a[href*="post-"]');
    const href = link?.getAttribute('href') || '';
    return Boolean(href.match(/post-(\d+)/) && elementText(link));
  });
}

function hasReadableNodeSeekTopic(root: ReturnType<typeof parseHtml>) {
  const contentElement = root.querySelector(
    '.content-item .post-content, .content-item .content, article .post-content, .post-detail .post-content, .post-content'
  );
  if (!contentElement || !(elementText(contentElement) || contentElement.querySelector('img, video, pre, code'))) {
    return false;
  }
  const title =
    elementText(
      root.querySelector('.post-title a, a.post-title, article .post-title, .post-detail .post-title, .post-title, h1')
    ) ||
    String(root.querySelector('meta[property="og:title"]')?.getAttribute('content') || '').trim() ||
    String(root.querySelector('meta[name="twitter:title"]')?.getAttribute('content') || '').trim() ||
    elementText(root.querySelector('title'));
  return Boolean(title && title !== 'NodeSeek');
}

function hasNodeSeekAccessNotice(root: ReturnType<typeof parseHtml>) {
  return Boolean(
    accessRequirementFromElements(
      root,
      root.querySelectorAll('.restricted-post, .post-restricted, .empty-state, .notice, .alert')
    )
  );
}

function hasNodeSeekSearchResultSurface(root: ReturnType<typeof parseHtml>, url?: string) {
  try {
    if (!url || new URL(url, NODESEEK_BASE_URL).pathname !== '/search') {
      return false;
    }
  } catch {
    return false;
  }
  return Boolean(
    root.querySelector('form[action*="/search"], input[name="q"]') &&
    root.querySelector('li.post-list-item, .post-list, .empty-state, .notice, .alert')
  );
}

function hasReadableNodeSeekHtml(html: string, url?: string, document?: NodeSeekPageDocument) {
  const embedded = document ? document.embedded : extractNodeSeekEmbeddedData(html);
  if (
    embedded &&
    (isRecord(embedded.postData) ||
      [embedded.rotateTopics, embedded.topicList, embedded.posts].some(
        (value) => Array.isArray(value) && value.length > 0
      ))
  ) {
    return true;
  }
  const root = document?.root ?? parseHtml(html);
  return (
    hasReadableNodeSeekListItem(root) ||
    hasReadableNodeSeekTopic(root) ||
    hasNodeSeekAccessNotice(root) ||
    hasNodeSeekSearchResultSurface(root, url)
  );
}

export function isNodeSeekChallengeResponse(
  response: Pick<Response, 'status' | 'headers'>,
  html: string,
  url?: string,
  document?: NodeSeekPageDocument
) {
  if (/challenge/i.test(response.headers.get('cf-mitigated') || '')) {
    return true;
  }
  if (!canContainCloudflareChallengePage(response.headers)) {
    return false;
  }
  if (hasReadableNodeSeekHtml(html, url, document)) {
    return false;
  }
  if (html.includes('/cdn-cgi/challenge-platform/')) {
    const root = document?.root ?? parseHtml(html);
    if (
      root.querySelector('script[src*="/cdn-cgi/challenge-platform/"]') &&
      !elementText(root.querySelector('body') || root)
    )
      return true;
  }
  if (
    response.status === 403 &&
    /^\s*NodeSeek\s*\|\s*security check\s*$/i.test(
      elementText((document?.root ?? parseHtml(html)).querySelector('title'))
    )
  ) {
    return true;
  }
  return isCloudflareChallengeResponse({ status: response.status, headers: response.headers, bodyText: html });
}

export function throwIfNodeSeekChallenge(
  response: Response,
  html: string,
  url: string,
  document?: NodeSeekPageDocument
) {
  if (isNodeSeekChallengeResponse(response, html, url, document)) {
    throw Object.assign(new Error('NodeSeek 需要完成 Cloudflare 验证'), { source: 'nodeseek', reason: 'cloudflare' });
  }
}

export function parseViewCount(value: unknown) {
  if (typeof value === 'number') return optionalNonNegativeInteger(value);
  const match = String(value ?? '')
    .replace(/,/g, '')
    .match(/(?:^|[^\d.+-])(\d+(?:\.\d+)?)\s*(万|千|w|k|m)?/i);
  if (!match) {
    return undefined;
  }
  const number = Number(match[1]);
  const suffix = match[2]?.toLowerCase();
  if (!suffix) return optionalNonNegativeInteger(number);
  const multiplier =
    suffix === '万' || suffix === 'w' ? 10000 : suffix === '千' || suffix === 'k' ? 1000 : suffix === 'm' ? 1000000 : 1;
  const count = Math.round(number * multiplier);
  return Number.isSafeInteger(count) && count >= 0 ? count : undefined;
}

export function optionalInteger(value: unknown) {
  if (value === undefined || value === null || value === '') {
    return undefined;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.trunc(value);
  }
  const match = String(value)
    .replace(/,/g, '')
    .trim()
    .match(/^[+-]?\d+$/);
  return match ? Number(match[0]) : undefined;
}

export function optionalNonNegativeInteger(value: unknown) {
  const text = typeof value === 'string' ? value.trim() : '';
  const count =
    typeof value === 'number'
      ? value
      : /^(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(text)
        ? Number(text.replace(/,/g, ''))
        : NaN;
  return Number.isSafeInteger(count) && count >= 0 ? count : undefined;
}

export function nodeSeekEditableUserRank(value: unknown) {
  const rank =
    typeof value === 'number' || (typeof value === 'string' && /^\d+$/.test(value.trim())) ? Number(value) : NaN;
  return Number.isSafeInteger(rank) && rank >= 0 && rank < 255 ? rank : undefined;
}

export function optionalBoolean(value: unknown) {
  if (typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'number') {
    return value !== 0;
  }
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (['true', '1', 'yes'].includes(normalized)) {
      return true;
    }
    if (['false', '0', 'no'].includes(normalized)) {
      return false;
    }
  }
  return undefined;
}

export function nodeSeekEmbeddedUserId(user: Record<string, unknown>) {
  return String(user.uid || user.id || user.userId || user.user_id || user.member_id || '').trim();
}

export function nodeSeekRoleLabel(user: Record<string, unknown>) {
  const labels = (Array.isArray(user.roles) ? user.roles : [])
    .map((role) => (isRecord(role) ? String(role.display_text || role.displayText || role.name || '').trim() : ''))
    .filter((label) => label && label !== '楼主');
  return labels.join(' · ') || undefined;
}

export function arrayField(value: unknown) {
  return Array.isArray(value) ? value : [];
}

export function nodeSeekCreatedAt(raw: Record<string, unknown>) {
  const time = isRecord(raw.time) ? raw.time : {};
  return toIsoString(
    raw.created_at ||
      raw.createdAt ||
      raw.createdDate ||
      time.created_at ||
      time.createdAt ||
      time.createdDate ||
      raw.time
  );
}

function nodeSeekReplyCountValue(value: unknown) {
  if (value === undefined || value === null || value === '' || Array.isArray(value)) {
    return undefined;
  }
  return optionalNonNegativeInteger(value);
}

export function nodeSeekExplicitReplyCount(raw: Record<string, unknown>) {
  return (
    nodeSeekReplyCountValue(raw.replyCount) ??
    nodeSeekReplyCountValue(raw.replies) ??
    nodeSeekReplyCountValue(raw.reply_count)
  );
}

export function nodeSeekEmbeddedPostPageCount(raw: Record<string, unknown>) {
  const value = raw.postPageCount ?? raw.post_page_count;
  return value == null ? undefined : parsePositiveInteger(value);
}

export function nodeSeekEmbeddedReplyCount(raw: Record<string, unknown>) {
  const explicitReplyCount = nodeSeekExplicitReplyCount(raw);
  if (explicitReplyCount !== undefined) {
    return explicitReplyCount;
  }
  const totalComments =
    nodeSeekReplyCountValue(raw.comments) ??
    nodeSeekReplyCountValue(raw.commentCount) ??
    nodeSeekReplyCountValue(raw.comment_count);
  return totalComments !== undefined ? Math.max(totalComments - 1, 0) : undefined;
}
