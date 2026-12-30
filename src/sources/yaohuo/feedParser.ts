import type { HTMLElement } from 'node-html-parser';
import type { Category, FeedResponse, SearchResponse, Topic } from '@/domain/forum/models';
import { sortFeedTopicsByTime } from '@/domain/forum/feed';
import {
  absoluteUrl,
  elementText,
  forumNodeText,
  hasHtmlAncestor,
  hasHtmlClass,
  htmlClassTokens,
  parseHtml,
  textExcerptFromPlainText,
  toIsoString,
  walkHtmlElements
} from '@/domain/forum/html';
import { accessRequirementFromPlainText } from '@/domain/forum/accessRequirements';
import {
  annotateSourceDiagnosticSummary,
  sourceDiagnosticSummary
} from '@/platform/diagnostics/sourceDiagnosticSummary';
import {
  YAOHUO_BASE_URL as BASE_URL,
  extractYaohuoTopicParts as extractTopicParts,
  extractYaohuoUserIdFromHref as extractUserIdFromHref,
  nextYaohuoPage,
  yaohuoUserUrl as userUrl,
  yaohuoBoardFromListLink
} from './protocol';
import {
  categoryNames,
  currentYaohuoClock,
  parseYaohuoDate,
  yaohuoCount,
  yaohuoDisplayTimeText
} from './normalization';

function extractClassIdFromRow(links: readonly HTMLElement[]) {
  for (const item of links) {
    const classId = item.getAttribute('href')?.match(/[?&]classid=(\d+)/i)?.[1];
    if (classId) return classId;
  }
}

function yaohuoListTitle(link: HTMLElement, text: string, postFlags: readonly HTMLElement[]) {
  if (!postFlags.length || (link.childNodes.length === 1 && link.childNodes[0].nodeType === 3)) return text;
  return forumNodeText(link, new Set(postFlags)).replace(/\s+/g, ' ').trim();
}

function findTopicLink(links: readonly HTMLElement[]) {
  for (const link of links) {
    const href = link.getAttribute('href') || '';
    if (!href || /book_re\.aspx/i.test(href)) continue;
    const { id, classId, url } = extractTopicParts(href);
    if (!id) continue;
    const linkText = elementText(link);
    if (linkText) return { link, id, classId, url, linkText };
  }
}

function listReplyCount(links: readonly HTMLElement[], id: string) {
  for (const link of links) {
    const href = link.getAttribute('href') || '';
    if (
      !/(?:^|\/)book_re\.aspx\?/i.test(href) ||
      /[?&](?:tofloor|reply)=/i.test(href) ||
      extractTopicParts(href).id !== id
    )
      continue;
    const text = elementText(link);
    if (/^\d+$/.test(text)) return yaohuoCount(text);
  }
}

function fallbackAuthor(text: string, title: string) {
  for (const part of text.replace(title, '').split('/')) {
    const name = part.trim().replace(/^\d+\.\s*/, '');
    if (name && !/^\d+$/.test(name) && !/阅\s*\d+/.test(name) && !/\d{1,2}[-/]\d{1,2}\s+\d{1,2}:\d{1,2}/.test(name))
      return name;
  }
  return '';
}

function parseListItem(
  element: HTMLElement,
  fallbackClassId: string | undefined,
  now: ReturnType<typeof currentYaohuoClock>,
  names: ReadonlyMap<string, string>,
  seen: ReadonlySet<string>
): Topic | null {
  const links: HTMLElement[] = [];
  const postFlags: HTMLElement[] = [];
  const rights: HTMLElement[] = [];
  let counts: HTMLElement | undefined, postTime: HTMLElement | undefined, postAuthor: HTMLElement | undefined;
  walkHtmlElements(element, (node, tag) => {
    if (!node.rawAttrs) return;
    if (tag === 'a' && node.hasAttribute('href')) links.push(node);
    const classes = htmlClassTokens(node);
    if (!classes) return;
    if (classes.includes('post-flag')) postFlags.push(node);
    if (!counts && classes.includes('post-count')) counts = node;
    if (!postTime && classes.includes('post-time')) postTime = node;
    if (classes.includes('right')) rights.push(node);
    if (!postAuthor && classes.includes('post-author')) postAuthor = node;
  });
  const topic = findTopicLink(links);
  if (!topic || seen.has(topic.id)) return null;
  const { link, id, classId, url, linkText } = topic;
  const text = elementText(element);
  const pinned = postFlags.some(
    (badge) => badge.getAttribute('title') === '置顶' || /^(置顶|顶|置)$/.test(elementText(badge))
  );
  const title = yaohuoListTitle(link, linkText, postFlags);
  const resolvedClassId = classId || extractClassIdFromRow(links) || fallbackClassId;
  const metadata = text.replace(linkText, ' ');
  const accessRequirement = accessRequirementFromPlainText(title === linkText ? metadata : text.replace(title, ' '));
  const countLinks = counts ? links.filter((anchor) => hasHtmlAncestor(anchor.parentNode, (a) => a === counts)) : links;
  const replyCount = listReplyCount(countLinks, id);
  const countText = elementText(counts) || text;
  // Start at the first digit of a run so malformed counts cannot retry every suffix.
  const viewCount = yaohuoCount(countText.match(/阅\s*(\d+)/)?.[1] || countText.match(/(?:^|\D)(\d+)\s*阅/)?.[1]);
  let displayTimeText = elementText(postTime);
  if (!displayTimeText) {
    for (const candidate of rights) {
      displayTimeText = elementText(candidate);
      if (displayTimeText) break;
    }
  }
  displayTimeText ||= yaohuoDisplayTimeText(metadata);
  const createdAt =
    toIsoString(postTime?.getAttribute('title'), '+08:00') || parseYaohuoDate(displayTimeText || metadata, now);
  const author = elementText(postAuthor) || fallbackAuthor(text, title);
  const authorLink = links.find((anchor) => /userinfo|touserid/.test(anchor.getAttribute('href') || ''));
  const authorHref = authorLink?.getAttribute('href') || '';
  const authorId = extractUserIdFromHref(authorHref);
  return {
    source: 'yaohuo',
    id,
    title,
    author,
    authorId,
    authorUrl: authorId ? userUrl(authorId) : authorHref ? absoluteUrl(authorHref, BASE_URL) : undefined,
    categoryId: resolvedClassId,
    category: resolvedClassId
      ? names.get(resolvedClassId) ||
        elementText(
          links.find((anchor) => yaohuoBoardFromListLink(anchor.getAttribute('href') || '') === resolvedClassId)
        )
      : undefined,
    url: url || `${BASE_URL}/bbs-${id}.html`,
    createdAt,
    lastReplyAt: createdAt || undefined,
    ...(displayTimeText ? { displayTimeText } : {}),
    replyCount,
    viewCount,
    excerpt: textExcerptFromPlainText(text),
    ...(pinned ? { pinned: true } : {}),
    ...(accessRequirement ? { accessRequirement } : {})
  };
}

function parseListDataChunks(html: string) {
  return (
    html.match(
      /<div\b[^>]*class=["'][^"']*\blistdata\b[^"']*["'][^>]*>[\s\S]*?(?=<div\b[^>]*class=["'][^"']*\blistdata\b|<!--listE-->|$)/gi
    ) || []
  );
}

function parseCompactListItems(
  root: HTMLElement,
  fallbackClassId: string | undefined,
  limit: number,
  names: ReadonlyMap<string, string>
) {
  const items: Topic[] = [];
  const seen = new Set<string>();
  let previousRow: HTMLElement | undefined;
  let accessRequirement;
  const links = root
    .querySelectorAll('.list a[href]')
    .map((link) => ({ link, ...extractTopicParts(link.getAttribute('href')) }));
  const titles = new Set(links.filter(({ id }) => id).map(({ link }) => link));
  for (const { link, id, classId, url } of links) {
    if (!id || seen.has(id)) continue;
    const title = elementText(link);
    if (!title) continue;
    seen.add(id);
    const resolvedClassId = classId || fallbackClassId;
    const row = link.parentNode || link;
    if (row !== previousRow) {
      accessRequirement = accessRequirementFromPlainText(forumNodeText(row, titles));
      previousRow = row;
    }
    items.push({
      source: 'yaohuo',
      id,
      title,
      author: '',
      categoryId: resolvedClassId,
      category: resolvedClassId ? names.get(resolvedClassId) : undefined,
      url: url || `${BASE_URL}/bbs-${id}.html`,
      createdAt: '',
      excerpt: title,
      ...(accessRequirement ? { accessRequirement } : {})
    });
    if (items.length >= limit) break;
  }
  return items;
}

type YaohuoListQuery = { classId?: string; limit?: number; page?: number };

type YaohuoListPage = YaohuoListQuery & {
  categories?: readonly Category[];
  pagination?: { page: number; cursor: string } | null;
};

type ListFlags = { preserveOrder?: boolean; allowEmpty?: boolean };

export function parseYaohuoListDocument(
  root: ReturnType<typeof parseHtml>,
  html: string,
  {
    classId,
    limit = 30,
    page = 1,
    preserveOrder = false,
    allowEmpty = false,
    categories,
    pagination
  }: YaohuoListPage & ListFlags = {}
): FeedResponse<string> {
  const primaryRows: HTMLElement[] = [];
  const fallbackRows: HTMLElement[] = [];
  let compactCandidates = 0;
  walkHtmlElements(root, (node, tag) => {
    if (!node.rawAttrs) return;
    const classes = htmlClassTokens(node);
    if (classes) {
      if (
        classes.includes('listdata') ||
        (tag === 'li' &&
          classes.includes('post-item') &&
          node.parentNode &&
          hasHtmlClass(node.parentNode, 'post-items'))
      )
        primaryRows.push(node);
      else if (tag === 'div' && (classes.includes('line1') || classes.includes('line2'))) fallbackRows.push(node);
    }
    if (tag === 'a') {
      const href = node.getAttribute('href');
      if (href && (href.includes('/bbs-') || href.includes('book_view'))) compactCandidates++;
    }
  });
  const rows = primaryRows.length ? primaryRows : fallbackRows;
  const seen = new Set<string>();
  const items: Topic[] = [];
  const now = currentYaohuoClock();
  const names = new Map(categoryNames);
  for (const category of categories ?? []) if (category.source === 'yaohuo') names.set(category.id, category.name);
  function appendRow(row: HTMLElement) {
    const item = parseListItem(row, classId, now, names, seen);
    if (!item) return;
    seen.add(item.id);
    items.push(item);
  }
  for (const row of rows) {
    appendRow(row);
    if (items.length && items.length >= limit) break;
  }
  const chunks = items.length < limit ? parseListDataChunks(html) : [];
  if (chunks.length > items.length) {
    for (const chunk of chunks) {
      if (items.length >= limit) break;
      appendRow(parseHtml(chunk));
    }
  }
  if (!items.length) items.push(...parseCompactListItems(root, classId, limit, names));
  const linkedPage =
    pagination === undefined ? nextYaohuoPage(root, page, items.length, 15) : items.length ? pagination?.page : null;
  const nextPage = linkedPage && linkedPage > page ? linkedPage : null;
  const result = {
    items: preserveOrder ? items : sortFeedTopicsByTime(items),
    errors: {},
    hasMore: Boolean(nextPage),
    nextPage,
    ...(pagination !== undefined && { nextCursor: nextPage ? pagination?.cursor : null })
  };
  const candidateCount = Math.max(rows.length, chunks.length, compactCandidates);
  const expectedEmpty =
    candidateCount === 0 &&
    (page > 1 ||
      Boolean(classId) ||
      allowEmpty ||
      /暂无|没有(?:相关)?(?:帖子|主题|内容)|无(?:帖子|主题|内容)/.test(elementText(root)));
  return annotateSourceDiagnosticSummary(result, {
    parserVariant: 'html-list',
    candidateCount,
    validCount: result.items.length,
    isExpectedEmpty: expectedEmpty,
    isParseEmpty: candidateCount === 0 && !expectedEmpty,
    hasRepeatedCursor: linkedPage === page
  });
}

export function parseYaohuoSearchDocument(
  root: ReturnType<typeof parseHtml>,
  html: string,
  { classId, limit, page, categories, pagination }: YaohuoListPage = {}
): SearchResponse {
  const result = parseYaohuoListDocument(root, html, {
    classId: classId === '0' ? undefined : classId,
    limit,
    page,
    preserveOrder: true,
    categories,
    pagination
  });
  const empty =
    result.items.length === 0 &&
    Boolean(root.querySelector('.search-page, form[action*="book_list"]')) &&
    /暂无|没有(?:找到|相关)|无(?:搜索结果|相关结果)/.test(elementText(root));
  if (!result.items.length && !empty)
    throw Object.assign(new Error('妖火未返回可识别的搜索结果页'), { reason: 'parse_empty' });
  return annotateSourceDiagnosticSummary(result, {
    ...sourceDiagnosticSummary(result),
    parserVariant: 'html-search',
    isExpectedEmpty: empty,
    isParseEmpty: false
  });
}
