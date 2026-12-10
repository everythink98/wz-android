import type { Category, NodeSeekFeedFilter, Topic } from '@/domain/forum/models';
import type { NodeSeekSearchFilter } from '@/domain/forum/searchFilters';
import {
  absoluteUrl,
  elementText,
  forumNodeText,
  isRecord,
  parseHtml,
  textExcerptFromPlainText,
  toIsoString
} from '@/domain/forum/html';
import { accessRequirementFromObject, accessRequirementFromPlainText } from '@/domain/forum/accessRequirements';
import { isNodeSeekHost } from '@/domain/forum/sourceCatalog';
import {
  NODESEEK_BASE_URL,
  type NodeSeekPageDocument,
  arrayField,
  nodeSeekAccessRequirementFromListRow,
  nodeSeekCreatedAt,
  nodeSeekEmbeddedReplyCount,
  nodeSeekSpaceUrl,
  optionalNonNegativeInteger,
  parseViewCount,
  safeNodeSeekTopicUrl
} from './protocol';

const BASE_URL = NODESEEK_BASE_URL;

function integerFromElement(element: ReturnType<ReturnType<typeof parseHtml>['querySelector']>) {
  return optionalNonNegativeInteger(elementText(element) || element?.getAttribute('title'));
}

const secondaryLists = 'aside, nav, footer, #topic-carousel, .topic-carousel-wrapper, .topic-carousel-panel';

function normalizeTopic(raw: Record<string, unknown>): Topic | null {
  const id = String(raw.postId || raw.id || '').trim();
  const title = String(raw.titleText || raw.title || '').trim();
  if (!id || !title) {
    return null;
  }
  const op = isRecord(raw.op) ? raw.op : {};
  const category = isRecord(raw.category) ? raw.category : isRecord(raw.node) ? raw.node : {};
  const authorId = String(op.userId || op.user_id || op.id || raw.authorId || raw.author_id || '').trim();
  const createdAt = nodeSeekCreatedAt(raw);
  const replyCount = nodeSeekEmbeddedReplyCount(raw);
  const updatedAt = toIsoString(raw.lastReplyAt ?? raw.updatedDate ?? raw.lastCommentDate);
  const lastReplyAt = replyCount !== 0 && updatedAt !== createdAt ? updatedAt || undefined : undefined;
  const categoryId =
    typeof category.key === 'string' ? category.key : typeof raw.category === 'string' ? raw.category : undefined;
  const categoryName =
    typeof category.name === 'string'
      ? category.name
      : typeof raw.categoryWord === 'string'
        ? raw.categoryWord
        : undefined;
  const accessRequirement = accessRequirementFromObject(raw);
  return {
    source: 'nodeseek',
    id,
    title,
    author: String(op.name || raw.author || ''),
    authorAvatar: absoluteUrl(op.avatar, BASE_URL),
    authorId: authorId || undefined,
    authorUrl: authorId ? nodeSeekSpaceUrl(authorId) : undefined,
    categoryId,
    category: categoryName,
    url: safeNodeSeekTopicUrl(id, raw.titleLink || raw.url),
    createdAt,
    lastReplyAt,
    replyCount,
    viewCount: parseViewCount(raw.views ?? raw.viewCount),
    excerpt: textExcerptFromPlainText(raw.content || raw.markdown || ''),
    ...(raw.pined === true || raw.pinned === true ? { pinned: true } : {}),
    ...(accessRequirement ? { accessRequirement } : {})
  };
}

function normalizeEmbeddedTopics(topics: unknown[]) {
  return topics
    .filter(isRecord)
    .map(normalizeTopic)
    .filter((topic): topic is Topic => topic !== null);
}

export function embeddedTopics(data: Record<string, unknown>) {
  return normalizeEmbeddedTopics([
    ...arrayField(data.rotateTopics),
    ...arrayField(data.topicList),
    ...arrayField(data.posts)
  ]);
}

export function nodeSeekCarouselTopics({ root, embedded }: NodeSeekPageDocument) {
  if (!root.querySelector('#topic-carousel, .topic-carousel-panel') || !embedded) return [];
  return normalizeEmbeddedTopics(arrayField(embedded.rotateTopics));
}

function nodeSeekSearchTopicUrl(id: string, href: string) {
  try {
    const url = new URL(href, BASE_URL);
    return safeNodeSeekTopicUrl(id, url.searchParams.get('q') || href);
  } catch {
    return safeNodeSeekTopicUrl(id, href);
  }
}

function nodeSeekListTopicId(href: string) {
  try {
    const url = new URL(href, BASE_URL);
    return url.protocol === 'https:' && isNodeSeekHost(url.hostname)
      ? url.pathname.match(/^\/post-(\d+)-\d+\/?$/i)?.[1]
      : undefined;
  } catch {
    return undefined;
  }
}

export function nodeSeekListRows({ root }: NodeSeekPageDocument) {
  const lists = root.querySelectorAll('.post-list').filter((list) => !list.closest(secondaryLists));
  if (lists.length) {
    return lists.flatMap((list) =>
      list.children.flatMap((row) => {
        if (row.matches(secondaryLists) || row.matches('.post-list')) return [];
        if (row.matches('.post-list-item')) return [row];
        if (row.matches('ul, ol')) return row.children.filter((item) => !item.matches(secondaryLists));
        const nestedRows = row
          .querySelectorAll('.post-list-item')
          .filter((item) => item.closest('.post-list') === list && !item.closest(secondaryLists));
        return nestedRows.length ? nestedRows : [row];
      })
    );
  }
  const legacyRows = root.querySelectorAll('li.post-list-item').filter((row) => !row.closest(secondaryLists));
  if (!legacyRows.length) return null;
  const parents = new Set(legacyRows.map((row) => row.parentNode!));
  return [...parents].flatMap((parent) => parent.children.filter((row) => !row.matches(secondaryLists)));
}

export function parseHtmlTopics(document: NodeSeekPageDocument, rows = nodeSeekListRows(document)) {
  const { root } = document;
  const renderedItems: Topic[] = [];
  const seen = new Set<string>();
  for (const row of rows ?? []) {
    const list = row.closest('.post-list');
    const isTopicLink = (anchor: typeof row) =>
      !anchor.closest(secondaryLists) &&
      anchor.closest('.post-list') === list &&
      nodeSeekListTopicId(anchor.getAttribute('href') || '') &&
      elementText(anchor);
    const link =
      row.querySelectorAll('.post-title a[href*="post-"]').find(isTopicLink) ??
      (row.matches('a[href]') ? [row] : row.querySelectorAll('a[href*="post-"]')).find(isTopicLink);
    const href = link?.getAttribute('href') || '';
    const id = nodeSeekListTopicId(href);
    if (!link || !id || seen.has(id)) {
      continue;
    }
    const title = elementText(link.querySelector('h3')) || elementText(link);
    if (!title) {
      continue;
    }
    seen.add(id);
    const authorLink = row.querySelector('.info-author a[href*="/space/"]');
    const categoryLink = row.querySelector('a[href*="/categories/"]');
    const categoryHref = categoryLink?.getAttribute('href') || '';
    const categoryId = categoryHref.match(/\/categories\/([^/?#]+)/)?.[1];
    const categoryName = elementText(categoryLink) || undefined;
    const lastReplyTime = row.querySelector('.info-last-comment-time time');
    const visibleTime = elementText(lastReplyTime);
    const replyCount = integerFromElement(row.querySelector('.info-comments-count'));
    const parsedRowTime =
      toIsoString(lastReplyTime?.getAttribute('datetime') || lastReplyTime?.getAttribute('title')) ||
      (/^\d{4}[-/]/.test(visibleTime) ? toIsoString(visibleTime) : '');
    const createdAt = replyCount === 0 ? parsedRowTime : '';
    const lastReplyAt = replyCount === 0 ? '' : parsedRowTime;
    const accessRequirement = nodeSeekAccessRequirementFromListRow(row, title);
    const pinned = row.querySelector('.post-title span[title="置顶"] svg.pined');
    renderedItems.push({
      source: 'nodeseek',
      id,
      title,
      author: elementText(authorLink) || String(row.querySelector('img[alt]')?.getAttribute('alt') || ''),
      authorAvatar: absoluteUrl(row.querySelector('img')?.getAttribute('src'), BASE_URL),
      authorId: authorLink?.getAttribute('href')?.match(/\/space\/(\d+)/)?.[1],
      authorUrl: authorLink?.getAttribute('href') ? absoluteUrl(authorLink.getAttribute('href'), BASE_URL) : undefined,
      categoryId,
      category: categoryName,
      url: nodeSeekSearchTopicUrl(id, href),
      createdAt,
      lastReplyAt: lastReplyAt || undefined,
      displayTimeText: createdAt || lastReplyAt ? undefined : visibleTime || undefined,
      replyCount,
      viewCount: parseViewCount(
        elementText(row.querySelector('.info-views')) || row.querySelector('.info-views')?.getAttribute('title')
      ),
      excerpt: '',
      ...(pinned ? { pinned: true } : {}),
      ...(accessRequirement ? { accessRequirement } : {})
    });
  }
  if (rows) {
    return renderedItems;
  }
  const items: Topic[] = [];
  for (const link of root.querySelectorAll('a[href*="post-"]')) {
    if (link.closest(secondaryLists)) {
      continue;
    }
    const href = link.getAttribute('href') || '';
    const id = nodeSeekListTopicId(href);
    const title = elementText(link.querySelector('h3')) || elementText(link);
    if (!id || !title || seen.has(id)) {
      continue;
    }
    seen.add(id);
    const text = forumNodeText(link.parentNode) || forumNodeText(link);
    const accessRequirement = accessRequirementFromPlainText(text.replace(title, ' '));
    items.push({
      source: 'nodeseek',
      id,
      title,
      author: '',
      url: nodeSeekSearchTopicUrl(id, href),
      createdAt: '',
      replyCount: optionalNonNegativeInteger(text.replace(title, ' ').match(/(?:^|\s)回复\s*(\d+)(?=\s|$)/)?.[1]),
      excerpt: textExcerptFromPlainText(text),
      ...(accessRequirement ? { accessRequirement } : {})
    });
  }
  return items;
}

export function mergeRenderedTopicsWithEmbedded(renderedItems: Topic[], upstreamItems: Topic[]): Topic[] {
  if (!renderedItems.length || !upstreamItems.length) {
    return renderedItems;
  }
  const metadataById = new Map(upstreamItems.map((item) => [item.id, item]));
  return renderedItems.map((item) => {
    const upstream = metadataById.get(item.id);
    if (!upstream) return item;
    const replyCount = item.replyCount ?? upstream.replyCount;
    const createdAt = upstream.createdAt || item.createdAt || (replyCount === 0 ? item.lastReplyAt || '' : '');
    const lastReplyAt = replyCount === 0 ? undefined : (item.lastReplyAt ?? upstream.lastReplyAt);
    return {
      ...item,
      createdAt,
      replyCount,
      lastReplyAt,
      displayTimeText: createdAt || lastReplyAt ? undefined : item.displayTimeText
    };
  });
}

export function parseNodeSeekSearchTopics(document: NodeSeekPageDocument) {
  const { embedded, html, root } = document;
  const rows = nodeSeekListRows(document);
  const renderedItems = parseHtmlTopics(document, rows);
  const hasSearchSurface = Boolean(
    root.querySelector('form[action*="/search"], input[name="q"], .post-list, .empty-state, .notice, .alert')
  );
  const useRenderedSearch = renderedItems.length > 0 || hasSearchSurface;
  const renderedCandidateCount = rows
    ? rows.length
    : renderedItems.length > 0
      ? Math.max(
          (html.match(/<li\b[^>]*\bpost-list-item\b/gi) || []).length,
          (html.match(/<a\b[^>]*href=["'][^"']*post-/gi) || []).length
        )
      : 0;
  const candidateCount = useRenderedSearch
    ? renderedCandidateCount
    : embedded
      ? arrayField(embedded.rotateTopics).length +
        arrayField(embedded.topicList).length +
        arrayField(embedded.posts).length
      : 0;
  const seen = new Set<string>();
  const upstreamItems = embedded ? embeddedTopics(embedded) : [];
  const items = useRenderedSearch ? mergeRenderedTopicsWithEmbedded(renderedItems, upstreamItems) : upstreamItems;
  return {
    candidateCount,
    items: items.filter((topic) => {
      if (!topic.id || seen.has(topic.id)) {
        return false;
      }
      seen.add(topic.id);
      return true;
    })
  };
}

export function isIncompleteNodeSeekSearchPage(document: NodeSeekPageDocument, items: Topic[]) {
  if (items.length) {
    return false;
  }
  const { embedded, root } = document;
  if (root.querySelector('.post-list, .empty-state')) {
    return false;
  }
  return (
    Boolean(root.querySelector('form[action*="/search"], input[name="q"], .notice, .alert')) ||
    ![embedded?.rotateTopics, embedded?.topicList, embedded?.posts].some(Array.isArray)
  );
}

export function normalizeCategories(data: Record<string, unknown>) {
  return arrayField(data.allCategory)
    .filter(isRecord)
    .flatMap((category) => {
      const id = String(category.key || category.id || '').trim();
      const name = String(category.cn_text || category.name || category.text || '').trim();
      return id && name && !category.adminOnly ? [{ source: 'nodeseek' as const, id, name }] : [];
    });
}

export function mergeNodeSeekCategories(categories: Category[]) {
  const seen = new Set<string>();
  return categories.filter((category) => {
    const key = category.id.toLowerCase();
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

export function parseHtmlCategories(document: NodeSeekPageDocument) {
  const { root } = document;
  return mergeNodeSeekCategories(
    root.querySelectorAll('a[href*="/categories/"]').flatMap((link) => {
      const id = link.getAttribute('href')?.match(/\/categories\/([^/?#]+)/)?.[1];
      const name = elementText(link).replace(/^#/, '').trim();
      if (!id || !name) {
        return [];
      }
      try {
        return [{ source: 'nodeseek' as const, id: decodeURIComponent(id), name }];
      } catch {
        return [];
      }
    })
  );
}

export function searchPath(query: string, page = 1, filter?: NodeSeekSearchFilter) {
  const params = new URLSearchParams({ q: query });
  if (filter?.category.trim()) {
    params.set('category', filter.category.trim());
  }
  if (filter?.sort) {
    params.set('sortBy', filter.sort);
  }
  if (page > 1) {
    params.set('page', String(page));
  }
  return `/search?${params.toString()}`;
}

export function nextSearchPath(document: NodeSeekPageDocument, fallbackPage: number) {
  const { root } = document;
  for (const link of root.querySelectorAll('a[href*="page="]')) {
    try {
      const url = new URL(link.getAttribute('href') || '', `${BASE_URL}/search`);
      const pages = url.searchParams.getAll('page');
      if (
        isNodeSeekHost(url.hostname) &&
        url.pathname === '/search' &&
        pages.length === 1 &&
        pages[0] === String(fallbackPage)
      )
        return `${url.pathname}${url.search}`;
    } catch {
      continue;
    }
  }
  return null;
}

export function listPath(
  page: number,
  category?: string,
  feedFilter: NodeSeekFeedFilter = category ? 'replyTime' : 'postTime'
) {
  const prefix = category ? `/categories/${encodeURIComponent(category)}` : '';
  const path = page > 1 ? `${prefix}/page-${page}` : `${prefix || '/'}`;
  return `${path}?sortBy=${feedFilter}`;
}
