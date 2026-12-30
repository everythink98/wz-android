import { deferOpening } from '@/sources/readContract';
import { fetchWithTimeout, readTextResponse, withAbortableTimeout, type Fetcher } from '@/platform/network/request';
import { restoreYaohuoChoice } from '@/platform/storage/yaohuoPollChoice';
import { resolveWebViewUserAgent } from '@/platform/android/resolveWebViewUserAgent';
import { normalizeMediaReferrerPolicyHeader } from '@/domain/forum/mediaReferrer';
import { forumTopicIdentity } from '@/domain/forum/topicLinkIdentity.cjs';
import { closestInPage, elementText, forumNodeText, parseHtml } from '@/domain/forum/html';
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
  appendYaohuoOpeningPage,
  parseYaohuoRepliesDocument,
  parseYaohuoTopicDocument,
  yaohuoFavoriteRecordInDocument,
  yaohuoTopicCategoryId
} from './topicParser';
import {
  YAOHUO_BASE_URL,
  YAOHUO_BBS_REFERER,
  YAOHUO_LOGIN_URL,
  YAOHUO_OPENING_PATH,
  isYaohuoRequestUrl,
  parseYaohuoOpeningTarget,
  requireYaohuoRequestUrl,
  extractYaohuoTopicParts,
  matchesYaohuoParameter,
  yaohuoPageNumber,
  yaohuoBoardFromListLink,
  yaohuoNextPageLinks,
  yaohuoPageParameter
} from './protocol';
import { YAOHUO_CATEGORIES } from '@/domain/forum/yaohuoCategories';
import {
  mergeSourceDiagnosticSummaries,
  sourceDiagnosticSummary
} from '@/platform/diagnostics/sourceDiagnosticSummary';

export interface DirectRequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  noStore?: boolean;
}

type YaohuoReadOptions = Pick<DirectRequestOptions, 'signal' | 'timeoutMs'> & { yaohuoFetcher?: Fetcher };

function yaohuoUrl(path: string, params: Record<string, string | number>) {
  const query = new URLSearchParams();
  Object.entries(params).forEach(([key, value]) => query.set(key, String(value)));
  return `${YAOHUO_BASE_URL}${path}?${query.toString()}`;
}

function yaohuoRequestInit(userAgent: string, noStore = false, referer = YAOHUO_BBS_REFERER): RequestInit {
  return {
    redirect: 'follow',
    headers: {
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      'Cache-Control': noStore ? 'no-cache, no-store' : 'no-cache',
      Pragma: 'no-cache',
      Referer: referer,
      'Sec-Fetch-Dest': 'document',
      'Sec-Fetch-Mode': 'navigate',
      'Sec-Fetch-Site': 'same-origin',
      'Upgrade-Insecure-Requests': '1',
      'User-Agent': userAgent
    }
  };
}

export async function requestYaohuoHtml(
  url: string,
  fetcher: Fetcher | undefined,
  options: DirectRequestOptions,
  referer?: string
) {
  const safeUrl = requireYaohuoRequestUrl(url);
  const { response, text: html } = await fetchWithTimeout(
    safeUrl,
    yaohuoRequestInit(await resolveWebViewUserAgent(undefined, options.signal), options.noStore, referer),
    { fetcher, ...options },
    readTextResponse
  );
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

export async function fetchYaohuoDocument(
  url: string,
  fetcher: Fetcher | undefined,
  options: DirectRequestOptions,
  referer?: string
) {
  const page = await requestYaohuoHtml(url, fetcher, options, referer);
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

function topicIdValue(id: string) {
  return String(id || '').match(/\d+/)?.[0] || String(id || '');
}

function assertYaohuoTopicIdentity(responseUrl: string, id: string) {
  const url = new URL(responseUrl);
  const identity = forumTopicIdentity(url);
  if (identity?.source !== 'yaohuo' || identity.id !== id) throw new Error('妖火主题身份不一致');
  return url;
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

export async function getYaohuoFeedDirect(options: YaohuoListRequest): Promise<FeedResponse<string>> {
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
  const page = values.has('page') ? yaohuoPageNumber(values.get('page')) : undefined;
  if (page === 0) return;
  return { page, total: values.get('gettotal') };
}

function originYaohuoListUrl(list: YaohuoListScope, page: number, cursor?: string) {
  if (cursor) {
    try {
      const [scope, href] = JSON.parse(cursor);
      const url = new URL(href);
      const identity = yaohuoListIdentity(url, list);
      if (scope === (list.scope ?? null) && identity?.page === page)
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
  if (!Number.isSafeInteger(requestedPage) || requestedPage < 1) throw new Error('妖火列表页码不正确');
  const requestUrl = originYaohuoListUrl(list, requestedPage, cursor);
  const request = new URL(requestUrl);
  const page = yaohuoPageParameter(request)?.page ?? 1;
  const { page: document, root } = await fetchYaohuoDocument(requestUrl, yaohuoFetcher, { signal, timeoutMs });
  const response = new URL(document.url);
  const identity = yaohuoListIdentity(response, list);
  if (!identity || (identity.page ?? 1) !== page) throw new Error('妖火未确认请求的列表入口');

  function continuation(nextPage: number, path: string, total?: string) {
    const next = canonicalYaohuoListUrl(list, nextPage, path.toLowerCase(), total);
    return { page: nextPage, cursor: JSON.stringify([list.scope ?? null, next]) };
  }

  function pagination() {
    const links = yaohuoNextPageLinks(root);
    let repeated = null;
    for (const href of links) {
      let next: URL;
      try {
        next = new URL(href, response);
      } catch {
        continue;
      }
      const target = yaohuoListIdentity(next, list);
      if (!href.trim() || !target?.page) continue;
      if (target.page > page) return continuation(target.page, next.pathname, target.total);
      if (target.page === page) repeated = continuation(page, next.pathname, target.total);
    }
    // A malformed link or a link from a different scope cannot authorize the total fallback.
    if (links.length) return repeated;
    const total = root.querySelector('input[name="getTotal"], input#Action_getTotal')?.getAttribute('value');
    return /^\d{1,15}$/.test(total || '') && Number(total) > page * 15
      ? continuation(page + 1, request.pathname, total)
      : null;
  }
  const parse = list.kind === 'search' ? parseYaohuoSearchDocument : parseYaohuoListDocument;
  return parse(root, document.html, { classId: list.classId, page, limit, categories, pagination: pagination() });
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

export async function getYaohuoOpeningPage(
  topic: TopicDetail,
  { yaohuoFetcher, signal, timeoutMs }: YaohuoReadOptions
) {
  const cursor = topic.yaohuoContinuation;
  if (
    topic.source !== 'yaohuo' ||
    topic.accessRequirement ||
    !cursor ||
    cursor.topicId !== topic.id ||
    cursor.categoryId !== topic.categoryId ||
    cursor.page >= cursor.total
  )
    throw new Error('当前主题没有更多正文');
  const vpage = cursor.page + 1;
  const url = yaohuoUrl(YAOHUO_OPENING_PATH, {
    siteid: 1000,
    classid: cursor.categoryId,
    lpage: cursor.listPage,
    id: cursor.topicId,
    vpage
  });
  const { page, root } = await fetchYaohuoDocument(
    url,
    yaohuoFetcher,
    { signal, timeoutMs },
    `${YAOHUO_BASE_URL}/bbs-${topic.id}.html`
  );
  const target = parseYaohuoOpeningTarget(page.url, topic.id, vpage);
  if (!target || target.categoryId !== cursor.categoryId || target.listPage !== cursor.listPage)
    throw new Error('妖火未确认请求的正文地址');
  return appendYaohuoOpeningPage(root, page.html, topic);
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
  const detail = parseYaohuoTopicDocument(root, topicPage.html, {
    id,
    url: topicPage.url
  });
  let polls = detail.polls;
  if (polls?.[0]?.voted && polls[0].viewerId) {
    const restored = await restoreYaohuoChoice(id, polls[0]);
    if (restored !== polls[0]) polls = [restored];
  }

  const title = detail.title || topic.title;
  const favorite = deferFavorite
    ? deferOpening({ source: 'yaohuo', id, title })
    : await getYaohuoTopicFavorite({ id, title, yaohuoFetcher, signal, timeoutMs });

  const result = {
    ...detail,
    ...(polls && { polls }),
    mediaReferrer: {
      documentUrl: topicPage.url,
      ...(topicPage.referrerPolicy ? { documentPolicy: topicPage.referrerPolicy } : {})
    },
    categoryId: detail.categoryId || topic.categoryId,
    category:
      !detail.categoryId || detail.categoryId === topic.categoryId
        ? topic.category || detail.category
        : detail.category,
    ...(favorite ?? {}),
    replyCount:
      detail.replyCount === 0
        ? 0
        : detail.replyCount === undefined
          ? topic.replyCount
          : Math.max(detail.replyCount, topic.replyCount || 0),
    replyCompleteness: 'partial' as const,
    replyHasMore: true,
    replyNextPage: null,
    replyNextOffset: null
  };
  return mergeSourceDiagnosticSummaries(result, 'html-topic', [detail], {
    partialErrorCount: (sourceDiagnosticSummary(detail)?.partialErrorCount ?? 0) + (favorite ? 0 : 1)
  });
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
  const pageUrl = assertYaohuoTopicIdentity(pageResult.url, normalizedId);
  if (
    !/^\/(?:bbs\/)?book_re\.aspx$/i.test(pageUrl.pathname) ||
    !matchesYaohuoParameter(pageUrl.searchParams, 'classid', categoryId, true)
  )
    throw new Error('妖火未确认请求的回复版块');

  const urlPage = pageResult.returnedUrl ? yaohuoPageParameter(pageUrl) : undefined;
  let confirmedPage = urlPage?.page;
  if (urlPage === null) throw new Error('妖火未确认请求的回复页');
  const pageFields = pageRoot.querySelectorAll(
    'input[name="page"], input#Action_page, input[name="replyPage"], input#Action_replyPage'
  );
  for (const field of pageFields) {
    const value = yaohuoPageNumber(field.getAttribute('value'));
    if (!value || (confirmedPage && confirmedPage !== value)) throw new Error('妖火未确认请求的回复页');
    confirmedPage = value;
  }
  const resolvedPage = confirmedPage || page;
  const result = parseYaohuoRepliesDocument(pageRoot, {
    url: pageResult.url,
    page: resolvedPage,
    limit,
    acceptsNextPage: (href) => {
      try {
        const candidate = new URL(requireYaohuoRequestUrl(href, pageResult.url));
        const relative = href.startsWith('?');
        return (
          /^\/(?:bbs\/)?book_re\.aspx$/i.test(candidate.pathname) &&
          matchesYaohuoParameter(candidate.searchParams, 'id', normalizedId, relative) &&
          matchesYaohuoParameter(candidate.searchParams, 'classid', categoryId, relative)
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
    (pageFields.length > 0 ||
      (forumNodeText(pageRoot.querySelector('title')).trim() === '查看回复' &&
        pageRoot
          .querySelectorAll('a[href]')
          .some(
            (link) =>
              forumNodeText(link).trim() === '返回主题' &&
              extractYaohuoTopicParts(link.getAttribute('href'))?.id === normalizedId
          )));
  if (identifiedReplyPage && replyCount === 0 && resolvedPage === 1) {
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
    (targetFloor === undefined || !items.some((reply) => reply.floor === targetFloor))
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
  const edgeConfirmed = position.kind !== 'start' || order !== 'oldest' || floors.includes(1);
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
  const page = await requestYaohuoHtml(`${YAOHUO_BASE_URL}/wapindex.aspx?sid=-2`, yaohuoFetcher, { signal, timeoutMs });
  const check = checkYaohuoLoginHtml(page.html, page.url);
  if (check.ok || check.loginRequired) {
    return check;
  }
  const loginPage = await requestYaohuoHtml(YAOHUO_LOGIN_URL, yaohuoFetcher, { signal, timeoutMs });
  return checkYaohuoLoginHtml(loginPage.html, loginPage.url);
}
