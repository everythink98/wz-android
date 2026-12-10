import type { HTMLElement } from 'node-html-parser';
import type { Category, FeedResponse, SearchResponse, Topic } from '@/domain/forum/models';
import { sortFeedTopicsByTime } from '@/domain/forum/feed';
import { absoluteUrl, elementText, parseHtml, textExcerptFromPlainText, toIsoString } from '@/domain/forum/html';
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
import { ensureYaohuoHtmlLoggedIn } from './sessionParser';

function extractClassIdFromRow(element: ReturnType<ReturnType<typeof parseHtml>['querySelectorAll']>[number]) {
  return element
    .querySelectorAll('a[href]')
    .map((item) => item.getAttribute('href')?.match(/[?&]classid=(\d+)/i)?.[1])
    .find(Boolean);
}

function parseListItem(
  element: ReturnType<ReturnType<typeof parseHtml>['querySelectorAll']>[number],
  fallbackClassId?: string,
  now = currentYaohuoClock(),
  names: ReadonlyMap<string, string> = categoryNames
) {
  const link = element.querySelectorAll('a[href]').find((item) => {
    const href = item.getAttribute('href') || '';
    return (
      elementText(item) &&
      (/bbs-\d+\.html/i.test(href) ||
        /view\.aspx/i.test(href) ||
        (/[?&]id=\d+/i.test(href) && !/book_re\.aspx/i.test(href)))
    );
  });
  const { id, classId, url } = extractTopicParts(link?.getAttribute('href'));
  if (!id) {
    return null;
  }
  const text = elementText(element);
  const titleRoot = parseHtml(link?.innerHTML || '');
  const pinned = element
    .querySelectorAll('.post-flag')
    .some((badge) => badge.getAttribute('title') === '置顶' || /^(置顶|顶|置)$/.test(elementText(badge)));
  titleRoot.querySelectorAll('.post-flag').forEach((badge) => badge.remove());
  const title = elementText(titleRoot);
  const resolvedClassId = classId || extractClassIdFromRow(element) || fallbackClassId;
  const accessRequirement = accessRequirementFromPlainText(text.replace(title, ' '));
  const counts = element.querySelector('.post-count');
  const countLink = (counts || element).querySelectorAll('a[href]').find((item) => {
    const href = item.getAttribute('href') || '';
    return (
      /(?:^|\/)book_re\.aspx\?/i.test(href) &&
      !/[?&](?:tofloor|reply)=/i.test(href) &&
      extractTopicParts(href).id === id &&
      /^\d+$/.test(elementText(item))
    );
  });
  const replyCount = yaohuoCount(elementText(countLink));
  const countText = elementText(counts) || text;
  const viewCount = yaohuoCount(
    countText.match(/阅\s*(\d+)/)?.[1] || countText.match(/(\d+)\s*阅/)?.[1] || countText.match(/\/\s*阅(\d+)/)?.[1]
  );
  const rightText = element.querySelectorAll('.right').map(elementText).find(Boolean) || '';
  const postTime = element.querySelector('.post-time');
  const metadata = text.replace(elementText(link), ' ');
  const timeText = elementText(postTime) || rightText || yaohuoDisplayTimeText(metadata);
  const displayTimeText = timeText;
  const createdAt =
    toIsoString(postTime?.getAttribute('title'), '+08:00') || parseYaohuoDate(timeText || metadata, now);
  const author =
    elementText(element.querySelector('.post-author')) ||
    text
      .replace(title, '')
      .split('/')
      .map((part) => part.trim().replace(/^\d+\.\s*/, ''))
      .find(
        (part) =>
          part && !/^\d+$/.test(part) && !/阅\s*\d+/.test(part) && !/\d{1,2}[-/]\d{1,2}\s+\d{1,2}:\d{1,2}/.test(part)
      ) ||
    '';
  const authorLink = element.querySelector('a[href*="userinfo"], a[href*="touserid"]');
  const authorHref = authorLink?.getAttribute('href') || '';
  const authorId = extractUserIdFromHref(authorHref);
  return {
    source: 'yaohuo' as const,
    id,
    title,
    author,
    authorId,
    authorUrl: authorId ? userUrl(authorId) : authorHref ? absoluteUrl(authorHref, BASE_URL) : undefined,
    categoryId: resolvedClassId,
    category: resolvedClassId
      ? names.get(resolvedClassId) ||
        elementText(
          element
            .querySelectorAll('a[href]')
            .find((anchor) => yaohuoBoardFromListLink(anchor.getAttribute('href') || '') === resolvedClassId)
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
  return [
    ...html.matchAll(
      /<div\b[^>]*class=["'][^"']*\blistdata\b[^"']*["'][^>]*>[\s\S]*?(?=<div\b[^>]*class=["'][^"']*\blistdata\b|<!--listE-->|$)/gi
    )
  ].map((match) => match[0]);
}

function parseCompactListItems(root: ReturnType<typeof parseHtml>, fallbackClassId?: string, limit = 30) {
  const items: Topic[] = [];
  const seen = new Set<string>();
  for (const list of root.querySelectorAll('div.list, .list')) {
    for (const link of list.querySelectorAll('a[href]')) {
      const title = elementText(link);
      const { id, classId, url } = extractTopicParts(link.getAttribute('href'));
      if (!id || !title || seen.has(id)) {
        continue;
      }
      seen.add(id);
      const resolvedClassId = classId || fallbackClassId;
      const parent = link.parentNode as HTMLElement | null;
      const row = parent && typeof parent.querySelectorAll === 'function' ? parent : list;
      const text = elementText(row);
      const accessRequirement = accessRequirementFromPlainText(text.replace(title, ' '));
      items.push({
        source: 'yaohuo',
        id,
        title,
        author: '',
        categoryId: resolvedClassId,
        category: resolvedClassId ? categoryNames.get(resolvedClassId) : undefined,
        url: url || `${BASE_URL}/bbs-${id}.html`,
        createdAt: '',
        excerpt: title,
        ...(accessRequirement ? { accessRequirement } : {})
      });
      if (items.length >= limit) {
        return items;
      }
    }
  }
  return items;
}

export function parseYaohuoListHtml(
  html: string,
  options: {
    classId?: string;
    limit?: number;
    page?: number;
    preserveOrder?: boolean;
    allowEmpty?: boolean;
    url?: string;
  } = {}
): FeedResponse {
  ensureYaohuoHtmlLoggedIn(html, options.url);
  return parseYaohuoListDocument(parseHtml(html), html, options);
}

export function parseYaohuoListDocument(
  root: ReturnType<typeof parseHtml>,
  html: string,
  {
    classId,
    limit = 30,
    page = 1,
    preserveOrder = false,
    allowEmpty = false,
    categories
  }: {
    classId?: string;
    limit?: number;
    page?: number;
    preserveOrder?: boolean;
    allowEmpty?: boolean;
    url?: string;
    categories?: readonly Category[];
  } = {}
): FeedResponse {
  let rows = root.querySelectorAll('.listdata, .post-items > li.post-item');
  if (!rows.length) {
    rows = root.querySelectorAll('div.line1, div.line2');
  }
  const seen = new Set<string>();
  const items: Topic[] = [];
  const now = currentYaohuoClock();
  const names = new Map(categoryNames);
  for (const category of categories ?? []) if (category.source === 'yaohuo') names.set(category.id, category.name);
  for (const row of rows) {
    const item = parseListItem(row, classId, now, names) as Topic | null;
    if (item && !seen.has(item.id)) {
      seen.add(item.id);
      items.push(item);
      if (items.length >= limit) {
        break;
      }
    }
  }
  const chunks = items.length < limit ? parseListDataChunks(html) : [];
  if (chunks.length > items.length) {
    for (const chunk of chunks) {
      if (items.length >= limit) {
        break;
      }
      const item = parseListItem(parseHtml(chunk), classId, now, names) as Topic | null;
      if (item && !seen.has(item.id)) {
        seen.add(item.id);
        items.push(item);
      }
    }
  }
  if (!items.length) {
    items.push(
      ...parseCompactListItems(root, classId, limit).map((item) => ({
        ...item,
        category: item.categoryId ? names.get(item.categoryId) : undefined
      }))
    );
  }
  const linkedPage = nextYaohuoPage(root, page, items.length, 15);
  const nextPage = linkedPage && linkedPage > page ? linkedPage : null;
  const result = {
    items: preserveOrder ? items : sortFeedTopicsByTime(items),
    errors: {},
    hasMore: Boolean(nextPage),
    nextPage
  };
  const compactCandidates = root.querySelectorAll('a[href*="/bbs-"], a[href*="book_view"]').length;
  const candidateCount = Math.max(rows.length, chunks.length, compactCandidates);
  const explicitEmpty = /暂无|没有(?:相关)?(?:帖子|主题|内容)|无(?:帖子|主题|内容)/.test(elementText(root));
  const expectedEmpty = page > 1 || explicitEmpty || Boolean(classId) || allowEmpty;
  return annotateSourceDiagnosticSummary(result, {
    parserVariant: 'html-list',
    candidateCount,
    validCount: result.items.length,
    droppedCount: Math.max(0, candidateCount - result.items.length),
    isExpectedEmpty: candidateCount === 0 && expectedEmpty,
    isParseEmpty: candidateCount === 0 && !expectedEmpty,
    hasRepeatedCursor: linkedPage === page
  });
}

export function parseYaohuoSearchHtml(
  html: string,
  options: { classId?: string; page?: number; limit?: number; url?: string } = {}
): SearchResponse {
  ensureYaohuoHtmlLoggedIn(html, options.url);
  return parseYaohuoSearchDocument(parseHtml(html), html, options);
}

export function parseYaohuoSearchDocument(
  root: ReturnType<typeof parseHtml>,
  html: string,
  {
    classId,
    limit,
    page,
    categories
  }: { classId?: string; limit?: number; page?: number; categories?: readonly Category[] } = {}
): SearchResponse {
  const result = parseYaohuoListDocument(root, html, {
    classId: classId === '0' ? undefined : classId,
    limit,
    page,
    preserveOrder: true,
    categories
  });
  const empty =
    Boolean(root.querySelector('.search-page, form[action*="book_list"]')) &&
    /暂无|没有(?:找到|相关)|无(?:搜索结果|相关结果)/.test(elementText(root));
  if (!result.items.length && !empty)
    throw Object.assign(new Error('妖火未返回可识别的搜索结果页'), { reason: 'parse_empty' });
  const response = {
    items: result.items,
    errors: result.errors,
    hasMore: result.hasMore,
    nextPage: result.nextPage
  };
  const summary = sourceDiagnosticSummary(result);
  return annotateSourceDiagnosticSummary(response, {
    parserVariant: 'html-search',
    candidateCount: summary?.candidateCount || 0,
    validCount: response.items.length,
    droppedCount: summary?.droppedCount || 0,
    partialErrorCount: summary?.partialErrorCount || 0,
    missingFloorCount: summary?.missingFloorCount || 0,
    hasDegradation: summary?.hasDegradation || false,
    hasRepeatedCursor: summary?.hasRepeatedCursor || false,
    isExpectedEmpty: empty,
    isParseEmpty: false
  });
}
