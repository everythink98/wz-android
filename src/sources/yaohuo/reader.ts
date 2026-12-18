import { fetchWithTimeout, withAbortableTimeout, type Fetcher } from '@/platform/network/request';
import { restoreYaohuoChoice } from '@/platform/storage/yaohuoPollChoice';
import { resolveWebViewUserAgent } from '@/platform/android/resolveWebViewUserAgent';
import { normalizeMediaReferrerPolicyHeader } from '@/domain/forum/mediaReferrer';
import { closestInPage, elementText, forumNodeText, parseHtml, parsePositiveInteger } from '@/domain/forum/html';
import type {
  FeedResponse,
  CategoriesResponse,
  Category,
  RepliesResponse,
  ReplyOrder,
  ReplyWindowPosition,
  SearchResponse,
  Topic,
  TopicDetail
} from '@/domain/forum/models';
import { checkYaohuoLoginHtml, ensureYaohuoHtmlLoggedIn, checkYaohuoChallenge } from './sessionParser';
import { parseYaohuoListDocument, parseYaohuoSearchDocument } from './feedParser';
import {
  parseYaohuoRepliesDocument,
  parseYaohuoTopicDocument,
  yaohuoFavoriteRecordInDocument,
  yaohuoTopicCategoryId
} from './topicParser';
import {
  YAOHUO_BASE_URL,
  YAOHUO_BBS_REFERER,
  YAOHUO_LOGIN_URL,
  isYaohuoRequestUrl,
  requireYaohuoRequestUrl,
  extractYaohuoTopicParts,
  matchesYaohuoParameter,
  queryValue,
  yaohuoBoardFromListLink,
  yaohuoNextPageLinks
} from './protocol';
import { YAOHUO_CATEGORIES } from '@/domain/forum/yaohuoCategories';
import {
  annotateSourceDiagnosticSummary,
  mergeSourceDiagnosticSummaries,
  sourceDiagnosticSummary
} from '@/platform/diagnostics/sourceDiagnosticSummary';

export interface DirectRequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  noStore?: boolean;
}

type YaohuoReadOptions = Pick<DirectRequestOptions, 'signal' | 'timeoutMs'> & { yaohuoFetcher?: Fetcher };

type YaohuoHtmlRequestOptions = DirectRequestOptions & {
  validateLogin?: boolean;
};

function yaohuoUrl(path: string, params: Record<string, string | number>) {
  const query = new URLSearchParams();
  Object.entries(params).forEach(([key, value]) => query.set(key, String(value)));
  return `${YAOHUO_BASE_URL}${path}?${query.toString()}`;
}

function yaohuoRequestInit(userAgent: string, noStore = false): RequestInit {
  return {
    redirect: 'follow',
    headers: {
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      'Cache-Control': noStore ? 'no-cache, no-store' : 'no-cache',
      Pragma: 'no-cache',
      Referer: YAOHUO_BBS_REFERER,
      'Sec-Fetch-Dest': 'document',
      'Sec-Fetch-Mode': 'navigate',
      'Sec-Fetch-Site': 'same-origin',
      'Upgrade-Insecure-Requests': '1',
      'User-Agent': userAgent
    }
  };
}

async function requestYaohuoHtml(url: string, fetcher: Fetcher | undefined, options: DirectRequestOptions) {
  const safeUrl = requireYaohuoRequestUrl(url);
  const response = await fetchWithTimeout(
    safeUrl,
    yaohuoRequestInit(await resolveWebViewUserAgent(undefined, options.signal), options.noStore),
    { fetcher, ...options }
  );
  const html = await response.text();
  const responseUrl = requireYaohuoRequestUrl(response.url || safeUrl, safeUrl);
  checkYaohuoChallenge(response, html, responseUrl);
  if (!response.ok) {
    const error = new Error(`HTTP ${response.status}`);
    Object.assign(error, {
      status: response.status,
      statusCode: response.status
    });
    throw error;
  }
  return {
    html,
    referrerPolicy: normalizeMediaReferrerPolicyHeader(response.headers.get('referrer-policy')),
    returnedUrl: response.url ? responseUrl : undefined,
    url: responseUrl
  };
}

export async function fetchYaohuoDocument(url: string, fetcher: Fetcher | undefined, options: DirectRequestOptions) {
  const page = await requestYaohuoHtml(url, fetcher, options);
  ensureYaohuoHtmlLoggedIn(page.html, page.url);
  const root = parseHtml(page.html);
  if (
    /^提示信息(?:\s*-\s*妖火茶馆)?$/.test(elementText(root.querySelector('title'))) &&
    !root.querySelector('.bbscontent, .listdata, .recontent')
  ) {
    const notice = elementText(root.querySelector('body > .tip'));
    if (notice) {
      throw Object.assign(new Error(`妖火提示：${notice}`), { source: 'yaohuo', reason: 'site-notice' });
    }
  }
  return { page, root };
}

export async function fetchYaohuoHtml(
  url: string,
  fetcher: Fetcher = fetch,
  { validateLogin = true, ...options }: YaohuoHtmlRequestOptions = {}
) {
  if (!validateLogin) return requestYaohuoHtml(url, fetcher, options);
  return (await fetchYaohuoDocument(url, fetcher, options)).page;
}

function topicIdValue(id: string) {
  return String(id || '').match(/\d+/)?.[0] || String(id || '');
}

function assertYaohuoTopicIdentity(responseUrl: string, id: string) {
  try {
    const url = new URL(responseUrl);
    const responseId = url.searchParams.get('id') || url.pathname.match(/\/bbs-(\d+)\.html$/i)?.[1];
    if (responseId && topicIdValue(responseId) !== topicIdValue(id)) {
      throw new Error('妖火主题身份不一致');
    }
  } catch (error) {
    if (error instanceof Error && error.message === '妖火主题身份不一致') throw error;
  }
}

type YaohuoListRequest = DirectRequestOptions & {
  category?: string;
  page?: number;
  limit?: number;
  cursor?: string;
  scope?: string;
  categories?: readonly Category[];
  yaohuoFetcher?: Fetcher;
};

export async function getYaohuoFeedDirect(options: YaohuoListRequest): Promise<FeedResponse> {
  return readYaohuoList(
    { kind: 'feed', classId: options.category?.trim() || undefined, scope: options.scope },
    options
  );
}

export async function searchYaohuoDirect({
  query,
  category = '0',
  ...options
}: YaohuoListRequest & { query: string }): Promise<SearchResponse> {
  return readYaohuoList({ kind: 'search', query, classId: category, scope: options.scope }, options);
}

type YaohuoListScope = { classId?: string; scope?: string } & ({ kind: 'feed' } | { kind: 'search'; query: string });

function canonicalYaohuoListUrl(list: YaohuoListScope, page: number, path: string, total?: string) {
  return yaohuoUrl(path, {
    action: list.kind === 'search' ? 'search' : 'new',
    ...(list.kind === 'search' ? { type: 'title', key: list.query } : {}),
    ...(list.classId ? { classid: list.classId } : {}),
    ...(list.kind === 'search' || list.classId || page > 1 ? { page } : {}),
    ...(list.kind === 'search' || list.classId ? { siteid: '1000' } : {}),
    ...(total && /^\d{1,15}$/.test(total) ? { getTotal: total } : {})
  });
}

const listParameters = new Set(['page', 'classid', 'action', 'siteid', 'key', 'type', 'gettotal']);

function yaohuoListIdentity(url: URL, list: YaohuoListScope) {
  if (!isYaohuoRequestUrl(url.href)) return;
  const path = url.pathname.toLowerCase();
  if (path !== '/bbs/book_list.aspx' && !(list.kind === 'search' && path === '/bbs/book_list_search.aspx')) return;
  const values = new Map<string, string>();
  for (const [key, value] of url.searchParams) {
    const name = key.toLowerCase();
    if (!listParameters.has(name)) continue;
    if (values.has(name)) return;
    values.set(name, value);
  }
  const site = values.get('siteid');
  if ((site && site !== '1000') || (values.get('classid') || '0') !== (list.classId || '0')) return;
  const action = values.get('action');
  const query = values.get('key') || '';
  if (list.kind === 'search') {
    if (action !== 'search' || values.get('type') !== 'title' || query !== list.query) return;
  } else if ((action && action !== 'new') || query) return;
  return { page: values.get('page') || '', total: values.get('gettotal') };
}

function originYaohuoListUrl(list: YaohuoListScope, page: number, cursor?: string) {
  if (cursor) {
    try {
      const [scope, href] = JSON.parse(cursor);
      const url = new URL(href);
      const identity = yaohuoListIdentity(url, list);
      if (scope === (list.scope ?? null) && identity && Number(identity.page) === page)
        return canonicalYaohuoListUrl(list, page, url.pathname, identity.total);
    } catch {
      // Restart a cursor from another read scope.
    }
  }
  return canonicalYaohuoListUrl(
    list,
    cursor ? 1 : page,
    list.kind === 'search' ? '/bbs/book_list_search.aspx' : '/bbs/book_list.aspx'
  );
}

async function readYaohuoList(
  list: YaohuoListScope,
  { page: requestedPage = 1, cursor, limit = 30, categories, yaohuoFetcher, signal, timeoutMs }: YaohuoListRequest
) {
  const requestUrl = originYaohuoListUrl(list, requestedPage, cursor);
  const request = new URL(requestUrl);
  const page = Number(queryValue(request, 'page')) || 1;
  const { page: document, root } = await fetchYaohuoDocument(requestUrl, yaohuoFetcher, { signal, timeoutMs });
  const pageLinks = yaohuoNextPageLinks(root).filter((href) => /[?&]page=\d+/i.test(href));
  const parse = list.kind === 'search' ? parseYaohuoSearchDocument : parseYaohuoListDocument;
  const result = parse(root, document.html, { classId: list.classId, page, limit, categories, pageLinks });
  const response = new URL(document.url);
  const identity = yaohuoListIdentity(response, list);
  if (!identity || Number(identity.page || 1) !== page) throw new Error('妖火未确认请求的列表入口');

  function continueList(nextPage: number, path: string, total?: string) {
    const next = canonicalYaohuoListUrl(list, nextPage, path.toLowerCase(), total);
    return Object.assign(result, {
      hasMore: true,
      nextPage,
      nextCursor: JSON.stringify([list.scope ?? null, next])
    });
  }

  for (const href of pageLinks) {
    let next: URL;
    try {
      next = new URL(href, response);
    } catch {
      continue;
    }
    const target = yaohuoListIdentity(next, list);
    if (!target) continue;
    const nextPage = Number(target.page);
    if (Number.isSafeInteger(nextPage) && nextPage > page) return continueList(nextPage, next.pathname, target.total);
  }
  // A malformed link or a link from a different scope cannot authorize the total fallback.
  if (!pageLinks.length && result.items.length) {
    const total = root.querySelector('input[name="getTotal"], input#Action_getTotal')?.getAttribute('value');
    if (/^\d{1,15}$/.test(total || '') && Number(total) > page * 15 && Number.isSafeInteger(page + 1))
      return continueList(page + 1, request.pathname, total);
  }
  return Object.assign(result, { hasMore: false, nextPage: null, nextCursor: null });
}

export async function getYaohuoCategoriesDirect(
  yaohuoFetcher: Fetcher | undefined,
  options: DirectRequestOptions & { localOnly?: boolean }
): Promise<CategoriesResponse> {
  if (options.localOnly) return { items: YAOHUO_CATEGORIES, errors: {} };
  const { page, root } = await fetchYaohuoDocument(YAOHUO_BBS_REFERER, yaohuoFetcher, options);
  if (new URL(page.url).pathname.toLowerCase() !== '/bbs/') throw new Error('妖火未返回浏览目录');
  const byId = new Map<string, Category>();
  const excluded = closestInPage(root, '.listdata, .bbscontent, .recontent, blockquote');
  for (const link of root.querySelectorAll('a[href]')) {
    if (excluded(link)) continue;
    const id = yaohuoBoardFromListLink(link.getAttribute('href') || '', page.url);
    const name = elementText(link).trim();
    if (id && name && !byId.has(id)) byId.set(id, { source: 'yaohuo', id, name });
  }
  if (!byId.size) throw new Error('妖火未返回浏览目录');
  return { items: [...byId.values()], errors: {} };
}

export async function getYaohuoTopicDirect({
  topic,
  yaohuoFetcher,
  signal,
  timeoutMs,
  deferFavorite
}: YaohuoReadOptions & { topic: Topic; deferFavorite?: boolean }): Promise<TopicDetail> {
  const id = topicIdValue(topic.id);
  const topicUrl = topic.url || `${YAOHUO_BASE_URL}/bbs-${id}.html`;
  const { page: topicPage, root } = await fetchYaohuoDocument(topicUrl, yaohuoFetcher, { signal, timeoutMs });
  assertYaohuoTopicIdentity(topicPage.url, id);
  let detail = parseYaohuoTopicDocument(root, topicPage.html, {
    id,
    url: topicPage.url
  });
  if (detail.polls?.[0]?.voted && detail.polls[0].viewerId) {
    const pagePoll = detail.polls[0];
    const restored = await restoreYaohuoChoice(id, pagePoll);
    if (restored !== pagePoll) detail = { ...detail, polls: [restored] };
  }

  const title = detail.title || topic.title;
  const favorite = deferFavorite
    ? { pendingOpening: { source: 'yaohuo' as const, id, title } }
    : await getYaohuoTopicFavorite({ id, title, yaohuoFetcher, signal, timeoutMs });

  const result = {
    ...detail,
    mediaReferrer: {
      documentUrl: topicPage.url,
      ...(topicPage.referrerPolicy ? { documentPolicy: topicPage.referrerPolicy } : {})
    },
    categoryId: detail.categoryId || topic.categoryId,
    category:
      detail.categoryId === topic.categoryId ? topic.category || detail.category : detail.category || topic.category,
    ...(favorite ?? {}),
    replyCount:
      detail.replyCount === 0
        ? 0
        : detail.replyCount === undefined
          ? topic.replyCount
          : Math.max(detail.replyCount, topic.replyCount || 0),
    replies: [],
    replyCompleteness: 'partial' as const,
    replyHasMore: true,
    replyNextPage: null,
    replyNextOffset: null
  };
  const mergedResult = mergeSourceDiagnosticSummaries(result, 'html-topic', [detail], {
    validCount: 1
  });
  const summary = sourceDiagnosticSummary(mergedResult);
  return !favorite && summary
    ? annotateSourceDiagnosticSummary(mergedResult, {
        ...summary,
        partialErrorCount: summary.partialErrorCount + 1,
        hasDegradation: true
      })
    : mergedResult;
}

// A failed optional lookup must not replay a topic read or confirm a bookmark action.
export function getYaohuoTopicFavorite(options: Parameters<typeof getYaohuoFavoriteState>[0]) {
  return getYaohuoFavoriteState(options).catch((error) => {
    if (options.signal?.aborted) throw error;
    return null;
  });
}

export async function getYaohuoFavoriteState({
  id,
  title,
  yaohuoFetcher,
  signal,
  timeoutMs
}: { id: string; title: string; yaohuoFetcher?: Fetcher } & DirectRequestOptions): Promise<{
  bookmarked: boolean;
  bookmarkId?: number;
} | null> {
  if (!title.trim() || !/^[1-9]\d*$/.test(id)) return null;
  return withAbortableTimeout(
    async (ownedSignal) => {
      const path = '/bbs/favlist.aspx';
      let url = yaohuoUrl(path, { key: title });
      for (let page = 1; ;) {
        const { page: response, root } = await fetchYaohuoDocument(url, yaohuoFetcher, {
          signal: ownedSignal,
          timeoutMs
        });
        const location = new URL(response.url);
        if (
          location.pathname.toLowerCase() !== path ||
          !matchesYaohuoParameter(location.searchParams, 'key', title) ||
          !matchesYaohuoParameter(location.searchParams, 'page', String(page), page === 1)
        )
          return null;
        const bookmarkId = yaohuoFavoriteRecordInDocument(root, id);
        if (bookmarkId) return { bookmarked: true, bookmarkId };
        const ownPage =
          /收藏夹|我的收藏/.test(elementText(root.querySelector('title'))) &&
          Boolean(
            root.querySelector('.modern-list-item, .modern-empty, .empty, .empty-state') ||
            /暂无收藏|没有收藏|没有符合条件|未找到.*收藏/.test(elementText(root))
          );
        if (
          !ownPage ||
          root
            .querySelectorAll('.modern-list-item a[href]')
            .some((link) => extractYaohuoTopicParts(link.getAttribute('href')).id === id)
        )
          return null;
        const links = yaohuoNextPageLinks(root);
        if (!links.length) return { bookmarked: false };
        const nextPage = page + 1;
        const valid = links.some((link) => {
          try {
            const next = new URL(requireYaohuoRequestUrl(link, location.href));
            return (
              next.pathname.toLowerCase() === path &&
              matchesYaohuoParameter(next.searchParams, 'key', title) &&
              matchesYaohuoParameter(next.searchParams, 'page', String(nextPage))
            );
          } catch {
            return false;
          }
        });
        if (!valid) return null;
        page = nextPage;
        url = yaohuoUrl(path, { key: title, page });
      }
    },
    { signal, timeoutMs: timeoutMs ?? 30000 }
  );
}

export async function getYaohuoRepliesDirect({
  id,
  categoryId,
  order,
  position,
  limit = 30,
  replyCount,
  yaohuoFetcher,
  signal,
  timeoutMs
}: YaohuoReadOptions & {
  id: string;
  categoryId?: string;
  order: ReplyOrder;
  position: ReplyWindowPosition;
  limit?: number;
  replyCount?: number;
}): Promise<RepliesResponse> {
  let page = 1;
  let targetFloor: number | undefined;
  if (position.kind === 'cursor') {
    page = position.page;
  } else if (position.kind === 'target') {
    targetFloor = position.target.floor;
  } else {
    targetFloor = order === 'oldest' ? 1 : undefined;
  }
  if (targetFloor !== undefined && (!Number.isSafeInteger(targetFloor) || targetFloor <= 0)) {
    throw new Error('妖火目标楼层不正确');
  }
  const normalizedId = topicIdValue(id);
  if (!categoryId) {
    const current = await fetchYaohuoDocument(`${YAOHUO_BASE_URL}/bbs-${normalizedId}.html`, yaohuoFetcher, {
      signal,
      timeoutMs
    });
    assertYaohuoTopicIdentity(current.page.url, normalizedId);
    categoryId = yaohuoTopicCategoryId(current.root, normalizedId, current.page.url);
  }
  if (!categoryId || !/^[1-9]\d*$/.test(categoryId)) throw new Error('原站未确认妖火主题版块');
  const { page: pageResult, root: pageRoot } = await fetchYaohuoDocument(
    yaohuoUrl('/bbs/book_re.aspx', {
      id: normalizedId,
      classid: categoryId,
      ...(targetFloor ? { tofloor: targetFloor } : { page })
    }),
    yaohuoFetcher,
    { signal, timeoutMs }
  );
  assertYaohuoTopicIdentity(pageResult.url, normalizedId);
  const pageUrl = new URL(pageResult.url);
  const pageClassId = queryValue(pageUrl, 'classid');
  if (!/^\/(?:bbs\/)?book_re\.aspx$/i.test(pageUrl.pathname) || (pageClassId && pageClassId !== categoryId))
    throw new Error('妖火未确认请求的回复版块');

  const urlPage = pageResult.returnedUrl ? Number(pageUrl.searchParams.get('page')) : undefined;
  const pageField = parsePositiveInteger(
    pageRoot
      .querySelector('input[name="page"], input#Action_page, input[name="replyPage"], input#Action_replyPage')
      ?.getAttribute('value')
  );
  if (pageField && urlPage && urlPage > 0 && pageField !== urlPage) throw new Error('妖火未确认请求的回复页');
  const confirmedPage = pageField || (urlPage && Number.isSafeInteger(urlPage) && urlPage > 0 ? urlPage : undefined);
  const resolvedPage = confirmedPage || page;
  const result = parseYaohuoRepliesDocument(pageRoot, {
    url: pageResult.url,
    page: resolvedPage,
    limit,
    acceptsNextPage: (href) => {
      try {
        const candidate = new URL(requireYaohuoRequestUrl(href, pageResult.url));
        const targetId = queryValue(candidate, 'id');
        const targetClassId = queryValue(candidate, 'classid');
        return (
          /^\/(?:bbs\/)?book_re\.aspx$/i.test(candidate.pathname) &&
          (targetId === normalizedId || (href.startsWith('?') && !targetId)) &&
          (targetClassId === categoryId || (href.startsWith('?') && !targetClassId))
        );
      } catch {
        return false;
      }
    }
  });
  const items = result.items;
  const identifiedReplyPage =
    position.kind === 'start' &&
    !items.length &&
    (pageField > 0 ||
      (forumNodeText(pageRoot.querySelector('title')).trim() === '查看回复' &&
        pageRoot
          .querySelectorAll('a[href]')
          .some(
            (link) =>
              forumNodeText(link).trim() === '返回主题' &&
              extractYaohuoTopicParts(link.getAttribute('href'))?.id === normalizedId
          )));
  if (identifiedReplyPage && replyCount === 0) {
    return Object.assign(result, {
      items: [],
      completeness: 'complete' as const,
      currentPage: resolvedPage,
      currentOffset: null,
      previousPage: null,
      previousOffset: null,
      hasMore: false,
      nextPage: null,
      nextOffset: null,
      replyWatermark: 0
    });
  }
  if (targetFloor !== undefined && !confirmedPage) {
    throw new Error('妖火未确认目标楼层所在页');
  }
  if (position.kind === 'cursor' && confirmedPage !== page) {
    throw new Error('妖火未确认请求的回复页');
  }
  if (position.kind === 'start' && order === 'newest' && confirmedPage !== 1) {
    throw new Error('妖火未确认最新回复窗口');
  }
  if (
    position.kind === 'target' &&
    (targetFloor === undefined ||
      !result.confirmedFloors.includes(targetFloor) ||
      !items.some((reply) => reply.floor === targetFloor))
  ) {
    throw new Error('妖火目标楼层未找到');
  }
  if (!items.length)
    throw new Error(identifiedReplyPage && targetFloor !== undefined ? '妖火边缘回复窗口为空' : '妖火普通回复窗口为空');
  const floors = items.map((reply) => reply.floor || 0).filter(Boolean);
  const minFloor = Math.min(...floors);
  const summary = sourceDiagnosticSummary(result);
  // 原站楼号可以稀疏，不能据此推断解析丢行。
  const hasRowDegradation = Boolean(summary?.droppedCount) || Boolean(summary?.missingFloorCount);
  // 妖火详情以最新楼号表示回复数；只有原站确认的第一页能提供同一统计，旧页不能覆盖它。
  const totalCount =
    confirmedPage === 1 && !hasRowDegradation && result.confirmedFloors.length
      ? Math.max(...result.confirmedFloors)
      : undefined;
  const edgeConfirmed =
    position.kind === 'target' ||
    position.kind === 'cursor' ||
    (order === 'oldest'
      ? floors.includes(1)
      : typeof (totalCount ?? replyCount) === 'number' && Math.max(...floors) === (totalCount ?? replyCount));
  const completeness = !hasRowDegradation && edgeConfirmed ? ('complete' as const) : ('partial' as const);
  const olderPage =
    order === 'oldest' && position.kind === 'start'
      ? null
      : result.nextPage && (minFloor > 1 || hasRowDegradation)
        ? result.nextPage
        : null;
  const newerPage = resolvedPage > 1 ? resolvedPage - 1 : null;
  const nextPage = order === 'newest' ? olderPage : newerPage;
  return Object.assign(result, {
    items: order === 'newest' ? [...items].reverse() : items,
    completeness,
    currentPage: resolvedPage,
    currentOffset: null,
    previousPage: order === 'newest' ? newerPage : olderPage,
    previousOffset: null,
    hasMore: Boolean(nextPage),
    nextPage,
    nextOffset: null,
    totalCount,
    ...(totalCount !== undefined ? { replyWatermark: totalCount } : {})
  });
}

export async function checkYaohuoLoginDirect({ yaohuoFetcher, signal, timeoutMs }: YaohuoReadOptions) {
  const page = await fetchYaohuoHtml(`${YAOHUO_BASE_URL}/wapindex.aspx?sid=-2`, yaohuoFetcher, {
    signal,
    timeoutMs,
    validateLogin: false
  });
  const check = checkYaohuoLoginHtml(page.html, page.url);
  if (check.ok || check.loginRequired) {
    return check;
  }
  const loginPage = await fetchYaohuoHtml(YAOHUO_LOGIN_URL, yaohuoFetcher, {
    signal,
    timeoutMs,
    validateLogin: false
  });
  return checkYaohuoLoginHtml(loginPage.html, loginPage.url);
}
