import { fetchWithTimeout, type Fetcher } from '@/platform/network/request';
import { resolveWebViewUserAgent } from '@/platform/android/resolveWebViewUserAgent';
import { normalizeMediaReferrerPolicyHeader } from '@/domain/forum/mediaReferrer';
import { elementText, forumNodeText, parseHtml, parsePositiveInteger } from '@/domain/forum/html';
import type {
  FeedResponse,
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
  requireYaohuoRequestUrl,
  extractYaohuoTopicParts
} from './protocol';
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

const DEFAULT_CLASS_ID = '177';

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
  yaohuoFetcher,
  signal,
  timeoutMs
}: {
  category?: string;
  page?: number;
  limit?: number;
  yaohuoFetcher?: Fetcher;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<FeedResponse> {
  const classId = category?.trim();
  const { page: pageResult, root } = await fetchYaohuoDocument(
    classId
      ? yaohuoUrl('/bbs/book_list.aspx', {
          action: 'new',
          classid: classId,
          page,
          siteid: '1000'
        })
      : yaohuoUrl('/bbs/book_list.aspx', {
          gettotal: '2025',
          action: 'new',
          ...(page > 1 ? { page } : {})
        }),
    yaohuoFetcher,
    { signal, timeoutMs }
  );

  return parseYaohuoListDocument(root, pageResult.html, {
    classId: classId || undefined,
    page,
    limit
  });
}

export async function searchYaohuoDirect({
  query,
  page = 1,
  limit = 30,
  category = '0',
  yaohuoFetcher,
  signal,
  timeoutMs
}: {
  query: string;
  page?: number;
  limit?: number;
  category?: string;
  yaohuoFetcher?: Fetcher;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<SearchResponse> {
  const searchPath = page > 1 ? '/bbs/book_list_search.aspx' : '/bbs/book_list.aspx';
  const { page: pageResult, root } = await fetchYaohuoDocument(
    yaohuoUrl(searchPath, {
      action: 'search',
      type: 'title',
      key: query,
      classid: category,
      page,
      siteid: '1000',
      getTotal: '2021'
    }),
    yaohuoFetcher,
    { signal, timeoutMs }
  );

  return parseYaohuoSearchDocument(root, pageResult.html, {
    classId: category,
    page,
    limit
  });
}

export async function getYaohuoTopicDirect({
  topic,
  yaohuoFetcher,
  signal,
  timeoutMs
}: {
  topic: Topic;
  replyLimit?: number;
  yaohuoFetcher?: Fetcher;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<TopicDetail> {
  const id = topicIdValue(topic.id);
  const topicUrl = topic.url || `${YAOHUO_BASE_URL}/bbs-${id}.html`;
  const topicPage = await fetchYaohuoHtml(topicUrl, yaohuoFetcher, { signal, timeoutMs });
  assertYaohuoTopicIdentity(topicPage.url, id);
  const detail = parseYaohuoTopicHtml(topicPage.html, {
    id,
    url: topicPage.url
  });

  const favoritePage = await fetchYaohuoHtml(
    yaohuoUrl('/bbs/favlist.aspx', {
      key: detail.title || topic.title
    }),
    yaohuoFetcher,
    { signal, timeoutMs }
  ).catch((error) => {
    if (signal?.aborted) {
      throw error;
    }
    return null;
  });
  const favoriteId = favoritePage ? parseYaohuoFavoriteRecordId(favoritePage.html, detail.id || id) : undefined;

  const result = {
    ...detail,
    mediaReferrer: {
      documentUrl: topicPage.url,
      ...(topicPage.referrerPolicy ? { documentPolicy: topicPage.referrerPolicy } : {})
    },
    categoryId: detail.categoryId || topic.categoryId,
    category: detail.category || topic.category,
    ...(favoritePage
      ? {
          bookmarked: Boolean(favoriteId),
          bookmarkId: favoriteId
        }
      : {}),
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
  return !favoritePage && summary
    ? annotateSourceDiagnosticSummary(mergedResult, {
        ...summary,
        partialErrorCount: summary.partialErrorCount + 1,
        hasDegradation: true
      })
    : mergedResult;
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
  const { page: pageResult, root: pageRoot } = await fetchYaohuoDocument(
    yaohuoUrl('/bbs/book_re.aspx', {
      id: topicIdValue(id),
      classid: categoryId || DEFAULT_CLASS_ID,
      ...(targetFloor ? { tofloor: targetFloor } : { page })
    }),
    yaohuoFetcher,
    { signal, timeoutMs }
  );
  assertYaohuoTopicIdentity(pageResult.url, id);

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
    limit
  });
  const items = result.items;
  const identifiedReplyPage =
    forumNodeText(pageRoot.querySelector('title')).trim() === '查看回复' &&
    pageRoot
      .querySelectorAll('a[href]')
      .some(
        (link) =>
          forumNodeText(link).trim() === '返回主题' &&
          extractYaohuoTopicParts(link.getAttribute('href'))?.id === topicIdValue(id)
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
  const olderPage = order === 'oldest' && position.kind === 'start' ? null : minFloor > 1 ? result.nextPage : null;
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
