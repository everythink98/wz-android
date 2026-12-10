import { fetchWithTimeout, withAbortableTimeout, type Fetcher } from '@/platform/network/request';
import { restoreYaohuoChoice } from '@/platform/storage/yaohuoPollChoice';
import { resolveWebViewUserAgent } from '@/platform/android/resolveWebViewUserAgent';
import { normalizeMediaReferrerPolicyHeader } from '@/domain/forum/mediaReferrer';
import { elementText, forumNodeText, parseHtml, parsePositiveInteger } from '@/domain/forum/html';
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
import { checkYaohuoLoginHtml, ensureYaohuoHtmlLoggedIn } from './sessionParser';
import { parseYaohuoListDocument, parseYaohuoSearchDocument } from './feedParser';
import { parseYaohuoFavoriteRecordId, parseYaohuoRepliesDocument, parseYaohuoTopicHtml } from './topicParser';
import {
  YAOHUO_BASE_URL,
  YAOHUO_BBS_REFERER,
  YAOHUO_LOGIN_URL,
  isYaohuoRequestUrl,
  requireYaohuoRequestUrl,
  extractYaohuoTopicParts,
  matchesYaohuoParameter,
  nextYaohuoPageHref,
  queryValue,
  yaohuoBoardFromListLink,
  yaohuoNextPageLinks,
  yaohuoReplyForm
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
}

type YaohuoHtmlRequestOptions = DirectRequestOptions & {
  validateLogin?: boolean;
};

function yaohuoUrl(path: string, params: Record<string, string | number>) {
  const query = new URLSearchParams();
  Object.entries(params).forEach(([key, value]) => query.set(key, String(value)));
  return `${YAOHUO_BASE_URL}${path}?${query.toString()}`;
}

function yaohuoRequestInit(userAgent: string): RequestInit {
  return {
    redirect: 'follow',
    headers: {
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      'Cache-Control': 'no-cache',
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
    yaohuoRequestInit(await resolveWebViewUserAgent(undefined, options.signal)),
    { fetcher, ...options }
  );
  const html = await response.text();
  const responseUrl = requireYaohuoRequestUrl(response.url || safeUrl, safeUrl);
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

export async function getYaohuoFeedDirect({
  category,
  page = 1,
  limit = 30,
  cursor,
  scope,
  categories,
  yaohuoFetcher,
  signal,
  timeoutMs
}: {
  category?: string;
  page?: number;
  limit?: number;
  cursor?: string;
  scope?: string;
  categories?: readonly Category[];
  yaohuoFetcher?: Fetcher;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<FeedResponse> {
  const classId = category?.trim() || undefined;
  const list = { kind: 'feed' as const, classId, scope };
  const requestUrl = originYaohuoListUrl(list, page, cursor);
  page = Number(queryValue(new URL(requestUrl), 'page')) || 1;
  const { page: pageResult, root } = await fetchYaohuoDocument(requestUrl, yaohuoFetcher, { signal, timeoutMs });

  const result = parseYaohuoListDocument(root, pageResult.html, {
    classId: classId || undefined,
    page,
    limit,
    categories
  });
  return continueYaohuoList(result, root, requestUrl, pageResult.url, list, page);
}

export async function searchYaohuoDirect({
  query,
  page = 1,
  limit = 30,
  category = '0',
  cursor,
  scope,
  categories,
  yaohuoFetcher,
  signal,
  timeoutMs
}: {
  query: string;
  page?: number;
  limit?: number;
  category?: string;
  cursor?: string;
  scope?: string;
  categories?: readonly Category[];
  yaohuoFetcher?: Fetcher;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<SearchResponse> {
  const list = { kind: 'search' as const, query, classId: category, scope };
  const requestUrl = originYaohuoListUrl(list, page, cursor);
  page = Number(queryValue(new URL(requestUrl), 'page')) || 1;
  const { page: pageResult, root } = await fetchYaohuoDocument(requestUrl, yaohuoFetcher, { signal, timeoutMs });

  const result = parseYaohuoSearchDocument(root, pageResult.html, {
    classId: category,
    page,
    limit,
    categories
  });
  return continueYaohuoList(result, root, requestUrl, pageResult.url, list, page);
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

function matchYaohuoListUrl(url: URL, list: YaohuoListScope) {
  if (!isYaohuoRequestUrl(url.href)) return false;
  const path = url.pathname.toLowerCase();
  if (path !== '/bbs/book_list.aspx' && !(list.kind === 'search' && path === '/bbs/book_list_search.aspx'))
    return false;
  const action = queryValue(url, 'action');
  const site = queryValue(url, 'siteid');
  const keys = [...url.searchParams.keys()].map((key) => key.toLowerCase());
  if (
    ['page', 'classid', 'action', 'siteid', 'key', 'type', 'gettotal'].some(
      (key) => keys.filter((value) => value === key).length > 1
    )
  )
    return false;
  return (
    (!site || site === '1000') &&
    (queryValue(url, 'classid') || '0') === (list.classId || '0') &&
    (list.kind === 'search'
      ? action === 'search' && queryValue(url, 'type') === 'title' && queryValue(url, 'key') === list.query
      : (!action || action === 'new') && !queryValue(url, 'key'))
  );
}

function originYaohuoListUrl(list: YaohuoListScope, page: number, cursor?: string) {
  if (cursor) {
    try {
      const [scope, href] = JSON.parse(cursor);
      const url = new URL(href);
      if (scope === (list.scope ?? null) && matchYaohuoListUrl(url, list) && Number(queryValue(url, 'page')) === page)
        return canonicalYaohuoListUrl(list, page, url.pathname, queryValue(url, 'gettotal'));
    } catch {
      // Restart a cursor from another read scope.
    }
    page = 1;
  }
  return canonicalYaohuoListUrl(
    list,
    page,
    list.kind === 'search' ? '/bbs/book_list_search.aspx' : '/bbs/book_list.aspx'
  );
}

function continueYaohuoList<T extends FeedResponse | SearchResponse>(
  result: T,
  root: ReturnType<typeof parseHtml>,
  requestUrl: string,
  responseUrl: string,
  list: YaohuoListScope,
  page: number
): T {
  const response = new URL(responseUrl);
  if (!matchYaohuoListUrl(response, list) || Number(queryValue(response, 'page') || 1) !== page)
    throw new Error('妖火未确认请求的列表入口');
  const href = nextYaohuoPageHref(root);
  let next: URL | undefined;
  if (href) {
    nextYaohuoPageHref(root, (candidate) => {
      try {
        const url = new URL(candidate, response);
        const nextPage = Number(queryValue(url, 'page'));
        if (!matchYaohuoListUrl(url, list) || !Number.isSafeInteger(nextPage) || nextPage <= page) return false;
        next = url;
        return true;
      } catch {
        return false;
      }
    });
  } else {
    const total = root.querySelector('input[name="getTotal"], input#Action_getTotal')?.getAttribute('value');
    if (result.items.length && /^\d{1,15}$/.test(total || '') && Number(total) > page * 15)
      next = new URL(canonicalYaohuoListUrl(list, page + 1, new URL(requestUrl).pathname, total));
  }
  const nextPage = next ? Number(queryValue(next, 'page')) : 0;
  const safeNext =
    next && Number.isSafeInteger(nextPage) && nextPage > page
      ? canonicalYaohuoListUrl(list, nextPage, next.pathname.toLowerCase(), queryValue(next, 'gettotal'))
      : undefined;
  return Object.assign(result, {
    hasMore: Boolean(safeNext),
    nextPage: safeNext ? nextPage : null,
    nextCursor: safeNext ? JSON.stringify([list.scope ?? null, safeNext]) : null
  });
}

export async function getYaohuoCategoriesDirect(
  yaohuoFetcher: Fetcher | undefined,
  options: DirectRequestOptions & { localOnly?: boolean }
): Promise<CategoriesResponse> {
  if (options.localOnly) return { items: YAOHUO_CATEGORIES, errors: {} };
  const { page, root } = await fetchYaohuoDocument(YAOHUO_BBS_REFERER, yaohuoFetcher, options);
  if (new URL(page.url).pathname.toLowerCase() !== '/bbs/') throw new Error('妖火未返回浏览目录');
  const byId = new Map<string, Category>();
  for (const link of root.querySelectorAll('a[href]')) {
    if (link.closest('.listdata, .bbscontent, .recontent, blockquote')) continue;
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
  timeoutMs
}: {
  topic: Topic;
  yaohuoFetcher?: Fetcher;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<TopicDetail> {
  const id = topicIdValue(topic.id);
  const topicUrl = topic.url || `${YAOHUO_BASE_URL}/bbs-${id}.html`;
  const topicPage = await fetchYaohuoHtml(topicUrl, yaohuoFetcher, { signal, timeoutMs });
  assertYaohuoTopicIdentity(topicPage.url, id);
  let detail = parseYaohuoTopicHtml(topicPage.html, {
    id,
    url: topicPage.url
  });
  if (detail.polls?.[0]?.voted && detail.polls[0].viewerId) {
    const pagePoll = detail.polls[0];
    const restored = await restoreYaohuoChoice(id, pagePoll);
    if (restored !== pagePoll) detail = { ...detail, polls: [restored] };
  }

  const favorite = await getYaohuoFavoriteState({
    id,
    title: detail.title || topic.title,
    yaohuoFetcher,
    signal,
    timeoutMs
  }).catch((error) => {
    if (signal?.aborted) throw error;
    return null;
  });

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
        const bookmarkId = parseYaohuoFavoriteRecordId(response.html, id);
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
}: {
  id: string;
  categoryId?: string;
  order: ReplyOrder;
  position: ReplyWindowPosition;
  limit?: number;
  replyCount?: number;
  yaohuoFetcher?: Fetcher;
  signal?: AbortSignal;
  timeoutMs?: number;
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
    categoryId =
      yaohuoReplyForm(current.root, normalizedId, current.page.url)?.fields.get('classid') ||
      parseYaohuoTopicHtml(current.page.html, { id: normalizedId, url: current.page.url }).categoryId;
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

  const urlPage = pageResult.returnedUrl ? Number(new URL(pageResult.returnedUrl).searchParams.get('page')) : undefined;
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
    forumNodeText(pageRoot.querySelector('title')).trim() === '查看回复' &&
    pageRoot
      .querySelectorAll('a[href]')
      .some(
        (link) =>
          forumNodeText(link).trim() === '返回主题' &&
          extractYaohuoTopicParts(link.getAttribute('href'))?.id === normalizedId
      );
  const hasPageField =
    parsePositiveInteger(
      pageRoot
        .querySelector('input[name="page"], input#Action_page, input[name="replyPage"], input#Action_replyPage')
        ?.getAttribute('value')
    ) > 0;
  if (position.kind === 'start' && replyCount === 0 && !items.length && (identifiedReplyPage || hasPageField)) {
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
  if (position.kind === 'start' && !items.length && !identifiedReplyPage && !hasPageField) {
    throw new Error('妖火普通回复窗口为空');
  }
  if (position.kind === 'cursor' && !items.length) {
    throw new Error('妖火普通回复窗口为空');
  }
  const hasTargetFloor = targetFloor !== undefined && items.some((reply) => reply.floor === targetFloor);
  if (
    position.kind === 'target' &&
    (targetFloor === undefined || !result.confirmedFloors.includes(targetFloor) || !hasTargetFloor)
  ) {
    throw new Error('妖火目标楼层未找到');
  }
  if (targetFloor !== undefined && !hasTargetFloor) {
    if (position.kind === 'target') {
      throw new Error('妖火目标楼层未找到');
    }
    if (!result.items.length) {
      throw new Error('妖火边缘回复窗口为空');
    }
  }
  if (position.kind === 'start' && order === 'newest' && !result.items.length && replyCount !== 0) {
    throw new Error('妖火普通回复窗口为空');
  }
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
  const completeness = !items.length
    ? ('complete' as const)
    : !hasRowDegradation && edgeConfirmed
      ? ('complete' as const)
      : ('partial' as const);
  const olderPage =
    order === 'oldest' && position.kind === 'start'
      ? null
      : result.nextPage && (minFloor > 1 || hasRowDegradation)
        ? result.nextPage
        : null;
  const newerPage = resolvedPage > 1 ? resolvedPage - 1 : null;
  return Object.assign(result, {
    items: order === 'newest' ? [...items].reverse() : items,
    completeness,
    currentPage: resolvedPage,
    currentOffset: null,
    previousPage: order === 'newest' ? newerPage : olderPage,
    previousOffset: null,
    hasMore: Boolean(order === 'newest' ? olderPage : newerPage),
    nextPage: order === 'newest' ? olderPage : newerPage,
    nextOffset: null,
    totalCount,
    ...(totalCount !== undefined ? { replyWatermark: totalCount } : {})
  });
}

export async function checkYaohuoLoginDirect({
  yaohuoFetcher,
  signal,
  timeoutMs
}: {
  yaohuoFetcher?: Fetcher;
  signal?: AbortSignal;
  timeoutMs?: number;
}) {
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
