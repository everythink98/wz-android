import type { HTMLElement } from 'node-html-parser';
import type { Category, NodeSeekFeedFilter, Topic } from '@/domain/forum/models';
import type { NodeSeekSearchFilter } from '@/domain/forum/searchFilters';
import {
  absoluteUrl,
  closestInPage,
  createClosestElementLookup,
  elementText,
  forumNodeText,
  hasHtmlClass,
  isRecord,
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

function counterText(element: HTMLElement | null) {
  return elementText(element) || element?.getAttribute('title');
}

const secondaryLists = 'aside, nav, footer, #topic-carousel, .topic-carousel-wrapper, .topic-carousel-panel';

function listLookups(root?: HTMLElement) {
  const lists = root?.querySelectorAll('.post-list') ?? [];
  return {
    lists,
    nearestList: createClosestElementLookup(root && !root.parentNode ? lists : '.post-list'),
    secondary: root ? closestInPage(root, secondaryLists) : createClosestElementLookup(secondaryLists)
  };
}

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

function embeddedTopicGroups(data: Record<string, unknown>) {
  return [arrayField(data.rotateTopics), arrayField(data.topicList), arrayField(data.posts)];
}

function normalizeEmbeddedTopics(groups: unknown[][]) {
  const topics: Topic[] = [];
  for (const group of groups) {
    for (const raw of group) {
      if (!isRecord(raw)) continue;
      const topic = normalizeTopic(raw);
      if (topic) topics.push(topic);
    }
  }
  return topics;
}

export function embeddedTopics(data: Record<string, unknown>) {
  return normalizeEmbeddedTopics(embeddedTopicGroups(data));
}

export function nodeSeekCarouselTopics({ root, embedded }: NodeSeekPageDocument) {
  if (!root.querySelector('#topic-carousel, .topic-carousel-panel') || !embedded) return [];
  return normalizeEmbeddedTopics([arrayField(embedded.rotateTopics)]);
}

function nodeSeekSearchTopicUrl(id: string, href: string, url: URL) {
  try {
    return safeNodeSeekTopicUrl(id, url.searchParams.get('q') || href);
  } catch {
    return safeNodeSeekTopicUrl(id, href);
  }
}

function nodeSeekListTopicLink(link: HTMLElement) {
  const href = link.getAttribute('href') || '';
  try {
    const url = new URL(href, BASE_URL);
    if (url.protocol !== 'https:' || !isNodeSeekHost(url.hostname)) return;
    const id = url.pathname.match(/^\/post-(\d+)-\d+\/?$/i)?.[1];
    if (id) return { id, href, url, link };
  } catch {
    return undefined;
  }
}

function renderedTopicLink(row: HTMLElement, { nearestList, secondary }: ReturnType<typeof listLookups>) {
  const list = nearestList(row);
  function firstTopicLink(links: HTMLElement[]) {
    for (const link of links) {
      if (secondary(link) || nearestList(link) !== list) continue;
      const topic = nodeSeekListTopicLink(link);
      if (!topic) continue;
      const text = elementText(link);
      if (text) return { ...topic, text };
    }
  }
  return (
    firstTopicLink(row.querySelectorAll('.post-title a[href*="post-"]')) ??
    firstTopicLink(row.matches('a[href]') ? [row] : row.querySelectorAll('a[href*="post-"]'))
  );
}

export function nodeSeekListRows({ root }: NodeSeekPageDocument) {
  return collectRows(root, listLookups(root));
}

function collectRows(root: HTMLElement, { lists: allLists, nearestList, secondary }: ReturnType<typeof listLookups>) {
  const rows: HTMLElement[] = [];
  function appendChildRows(parent: HTMLElement) {
    for (const item of parent.children) if (secondary(item) !== item) rows.push(item);
  }
  const lists = allLists.filter((list) => !secondary(list));
  if (lists.length) {
    for (const list of lists) {
      for (const row of list.children) {
        if (secondary(row) === row || nearestList(row) === row) continue;
        if (hasHtmlClass(row, 'post-list-item')) rows.push(row);
        else if (row.localName === 'ul' || row.localName === 'ol') appendChildRows(row);
        else {
          const start = rows.length;
          for (const item of row.querySelectorAll('.post-list-item')) {
            if (nearestList(item) === list && !secondary(item)) rows.push(item);
          }
          if (rows.length === start) rows.push(row);
        }
      }
    }
    return rows;
  }
  const parents = new Set<HTMLElement>();
  for (const row of root.querySelectorAll('li.post-list-item')) {
    if (!secondary(row)) parents.add(row.parentNode!);
  }
  if (!parents.size) return null;
  for (const parent of parents) appendChildRows(parent);
  return rows;
}

export function parseHtmlTopics(document: NodeSeekPageDocument, rows = nodeSeekListRows(document)) {
  return renderTopics(document, rows, listLookups());
}

function renderTopics(
  document: NodeSeekPageDocument,
  rows: HTMLElement[] | null,
  lookups: ReturnType<typeof listLookups>
) {
  if (!rows) return parseUnstructuredTopics(document.root, lookups.secondary);
  const renderedItems: Topic[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const topic = renderedTopicLink(row, lookups);
    if (!topic || seen.has(topic.id)) continue;
    const { id, href, url, link, text } = topic;
    const title = elementText(link.querySelector('h3')) || text;
    seen.add(id);
    const authorLink = row.querySelector('.info-author a[href*="/space/"]');
    const authorHref = authorLink?.getAttribute('href');
    const categoryLink = row.querySelector('a[href*="/categories/"]');
    const categoryHref = categoryLink?.getAttribute('href') || '';
    const categoryId = categoryHref.match(/\/categories\/([^/?#]+)/)?.[1];
    const categoryName = elementText(categoryLink) || undefined;
    const lastReplyTime = row.querySelector('.info-last-comment-time time');
    const visibleTime = elementText(lastReplyTime);
    const replyCount = optionalNonNegativeInteger(counterText(row.querySelector('.info-comments-count')));
    const parsedRowTime =
      toIsoString(lastReplyTime?.getAttribute('datetime') || lastReplyTime?.getAttribute('title')) ||
      (/^\d{4}[-/]/.test(visibleTime) ? toIsoString(visibleTime) : '');
    const accessRequirement = nodeSeekAccessRequirementFromListRow(row, title);
    const pinned = row.querySelector('.post-title span[title="置顶"] svg.pined');
    renderedItems.push({
      source: 'nodeseek',
      id,
      title,
      author: elementText(authorLink) || String(row.querySelector('img[alt]')?.getAttribute('alt') || ''),
      authorAvatar: absoluteUrl(row.querySelector('img')?.getAttribute('src'), BASE_URL),
      authorId: authorHref?.match(/\/space\/(\d+)/)?.[1],
      authorUrl: authorHref ? absoluteUrl(authorHref, BASE_URL) : undefined,
      categoryId,
      category: categoryName,
      url: nodeSeekSearchTopicUrl(id, href, url),
      createdAt: replyCount === 0 ? parsedRowTime : '',
      lastReplyAt: replyCount === 0 ? undefined : parsedRowTime || undefined,
      displayTimeText: parsedRowTime ? undefined : visibleTime || undefined,
      replyCount,
      viewCount: parseViewCount(counterText(row.querySelector('.info-views'))),
      excerpt: '',
      ...(pinned ? { pinned: true } : {}),
      ...(accessRequirement ? { accessRequirement } : {})
    });
  }
  return renderedItems;
}

function parseUnstructuredTopics(root: HTMLElement, secondary: ReturnType<typeof listLookups>['secondary']) {
  const items: Topic[] = [];
  const seen = new Set<string>();
  // Adjacent links often share a large parent. Only the title removed from its text varies.
  let previous: { parent: HTMLElement | null; text: string; excerpt: string } | undefined;
  for (const link of root.querySelectorAll('a[href*="post-"]')) {
    if (secondary(link)) continue;
    const topic = nodeSeekListTopicLink(link);
    if (!topic || seen.has(topic.id)) continue;
    const { id, href, url } = topic;
    const title = elementText(link.querySelector('h3')) || elementText(link);
    if (!title) continue;
    seen.add(id);
    if (!previous || previous.parent !== link.parentNode) {
      const text = forumNodeText(link.parentNode);
      previous = { parent: link.parentNode, text, excerpt: textExcerptFromPlainText(text) };
    }
    const text = previous.text || forumNodeText(link);
    const metadata = text.replace(title, ' ');
    const accessRequirement = accessRequirementFromPlainText(metadata);
    items.push({
      source: 'nodeseek',
      id,
      title,
      author: '',
      url: nodeSeekSearchTopicUrl(id, href, url),
      createdAt: '',
      replyCount: optionalNonNegativeInteger(metadata.match(/(?:^|\s)回复\s*(\d+)(?=\s|$)/)?.[1]),
      excerpt: previous.text ? previous.excerpt : textExcerptFromPlainText(text),
      ...(accessRequirement ? { accessRequirement } : {})
    });
  }
  return items;
}

export function mergeRenderedTopicsWithEmbedded(renderedItems: Topic[], upstreamItems: Topic[]): Topic[] {
  if (!renderedItems.length || !upstreamItems.length) {
    return renderedItems;
  }
  const metadataById = new Map<string, Topic>();
  for (const item of upstreamItems) metadataById.set(item.id, item);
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

export function parseNodeSeekList(document: NodeSeekPageDocument, mode: 'feed' | 'search', html = document.html) {
  const { embedded, root } = document;
  const lookups = listLookups(root);
  const rows = collectRows(root, lookups);
  const renderedItems = renderTopics(document, rows, lookups);
  const groups = embedded ? embeddedTopicGroups(embedded) : [];
  const upstreamItems = normalizeEmbeddedTopics(groups);
  const searchMarker = 'form[action*="/search"], input[name="q"], .post-list, .empty-state, .notice, .alert';
  const useRendered = renderedItems.length > 0 || Boolean(mode === 'feed' ? rows : root.querySelector(searchMarker));
  if (!useRendered) {
    const candidateCount = groups.reduce((count, group) => count + group.length, 0);
    return { useRendered, candidateCount, items: upstreamItems };
  }
  let candidateCount = rows?.length ?? 0;
  if (!rows && renderedItems.length) {
    candidateCount = Math.max(
      (html.match(/<li\b[^>]*\bpost-list-item\b/gi) || []).length,
      (html.match(/<a\b[^>]*href=["'][^"']*post-/gi) || []).length
    );
  }
  return { useRendered, candidateCount, items: mergeRenderedTopicsWithEmbedded(renderedItems, upstreamItems) };
}

export function parseNodeSeekSearchTopics(document: NodeSeekPageDocument) {
  const { candidateCount, items, useRendered } = parseNodeSeekList(document, 'search');
  if (useRendered) return { candidateCount, items };
  const seen = new Set<string>();
  return {
    candidateCount,
    items: items.filter((topic) => {
      if (seen.has(topic.id)) return false;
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
  const categories = [];
  for (const category of arrayField(data.allCategory)) {
    if (!isRecord(category)) continue;
    const id = String(category.key || category.id || '').trim();
    const name = String(category.cn_text || category.name || category.text || '').trim();
    if (id && name && !category.adminOnly) categories.push({ source: 'nodeseek' as const, id, name });
  }
  return categories;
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
