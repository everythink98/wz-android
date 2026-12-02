import type { Category } from '@/domain/forum/models';
import { absoluteUrl, elementText, parseHtml, parsePositiveInteger } from '@/domain/forum/html';
import { sourceCatalog } from '@/domain/forum/sourceCatalog';

export const YAOHUO_BASE_URL: string = sourceCatalog.yaohuo.baseUrl;
export const YAOHUO_LOGIN_URL = `${YAOHUO_BASE_URL}/waplogin.aspx?siteid=1000`;

export function isYaohuoLoginUrl(value: string) {
  try {
    const actual = new URL(value);
    const expected = new URL(YAOHUO_LOGIN_URL);
    if (
      actual.origin !== expected.origin ||
      actual.username ||
      actual.password ||
      actual.pathname.toLowerCase() !== expected.pathname
    )
      return false;
    const siteIds = [...actual.searchParams].filter(([name]) => name.toLowerCase() === 'siteid');
    return siteIds.length === 1 && siteIds[0]?.[1] === expected.searchParams.get('siteid');
  } catch {
    return false;
  }
}
export const YAOHUO_BBS_REFERER = `${YAOHUO_BASE_URL}/bbs/`;
export const YAOHUO_CATEGORIES: Category[] = [
  { source: 'yaohuo', id: '177', name: '妖火茶馆' },
  { source: 'yaohuo', id: '213', name: '悬赏问答' },
  { source: 'yaohuo', id: '201', name: '资源分享' },
  { source: 'yaohuo', id: '197', name: '综合技术' },
  { source: 'yaohuo', id: '204', name: '有奖活动' },
  { source: 'yaohuo', id: '203', name: '免流分享' },
  { source: 'yaohuo', id: '240', name: '贴图晒照' },
  { source: 'yaohuo', id: '198', name: '投诉建议' },
  { source: 'yaohuo', id: '199', name: '站务处理' },
  { source: 'yaohuo', id: '288', name: '网站公告' }
];

function isYaohuoHost(hostname: string) {
  const host = hostname.toLowerCase();
  return host === 'www.yaohuo.me';
}

function normalizeYaohuoUrl(url: URL) {
  url.hostname = 'www.yaohuo.me';
  return url.toString();
}

export function isYaohuoRequestUrl(url: string, baseUrl = YAOHUO_BASE_URL) {
  try {
    const parsed = new URL(url, baseUrl);
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password && isYaohuoHost(parsed.hostname);
  } catch {
    return false;
  }
}

export function requireYaohuoRequestUrl(url: string, baseUrl = YAOHUO_BASE_URL) {
  try {
    const parsed = new URL(url, baseUrl);
    if (!isYaohuoRequestUrl(parsed.toString(), baseUrl)) {
      throw new Error('妖火链接不属于 www.yaohuo.me');
    }
    return normalizeYaohuoUrl(parsed);
  } catch {
    throw new Error('妖火链接不属于 www.yaohuo.me');
  }
}

export function extractYaohuoTopicParts(href?: string) {
  const url = absoluteUrl(href, YAOHUO_BASE_URL);
  if (url && isYaohuoRequestUrl(url)) {
    const parsed = new URL(url);
    const id =
      parsed.pathname.match(/^\/bbs-(\d+)\.html$/i)?.[1] ||
      (/^\/(?:bbs\/)?(?:book_view|book_re|view)\.aspx$/i.test(parsed.pathname) && queryValue(parsed, 'id'));
    if (id && /^\d+$/.test(id)) {
      const classId = queryValue(parsed, 'classid');
      return { id, classId: /^\d+$/.test(classId) ? classId : undefined, url: normalizeYaohuoUrl(parsed) };
    }
  }
  return { id: undefined, classId: undefined, url: '' };
}

export function yaohuoUserUrl(id: string) {
  return `${YAOHUO_BASE_URL}/bbs/userinfo.aspx?touserid=${encodeURIComponent(id)}`;
}

export function yaohuoBoardFromListLink(href: string, baseUrl = YAOHUO_BASE_URL) {
  if (!isYaohuoRequestUrl(href, baseUrl)) return undefined;
  const url = new URL(href, baseUrl);
  const id = queryValue(url, 'classid');
  return url.origin === new URL(YAOHUO_BASE_URL).origin &&
    /^\/bbs\/book_list\.aspx$/i.test(url.pathname) &&
    /^[1-9]\d*$/.test(id)
    ? id
    : undefined;
}

export function extractYaohuoUserIdFromHref(href?: string) {
  return (
    String(href || '').match(/[?&]touserid=(\d+)/i)?.[1] ||
    String(href || '').match(/[?&]userid=(\d+)/i)?.[1] ||
    String(href || '').match(/userinfo(?:\.aspx)?\/?(\d+)/i)?.[1]
  );
}

function nextYaohuoPageHref(root: ReturnType<typeof parseHtml>, acceptsHref: (href: string) => boolean = () => true) {
  return (
    root
      .querySelectorAll('a[href]')
      .filter(
        (link) =>
          /^(下一页|下页)$/.test(elementText(link)) &&
          !link.closest('.bbscontent, .retext, .listdata, .content, blockquote')
      )
      .map((link) => link.getAttribute('href') || '')
      .find((href) => /[?&]page=\d+/i.test(href) && acceptsHref(href)) || ''
  );
}

export function nextYaohuoPage(root: ReturnType<typeof parseHtml>, page: number, itemCount: number, limit: number) {
  if (!itemCount) {
    return null;
  }
  const next = nextYaohuoPageHref(root).match(/[?&]page=(\d+)/i)?.[1];
  if (next && Number(next) > 0) {
    return Number(next);
  }
  return yaohuoNextPageFromTotal(root, page, limit);
}

function yaohuoNextPageFromTotal(root: ReturnType<typeof parseHtml>, page: number, limit: number) {
  const total = parsePositiveInteger(
    root.querySelector('input[name="getTotal"], input#Action_getTotal')?.getAttribute('value')
  );
  return total && total > page * limit ? page + 1 : null;
}

function queryValue(url: URL, name: string) {
  for (const [key, value] of url.searchParams.entries()) {
    if (key.toLowerCase() === name.toLowerCase()) {
      return value;
    }
  }
  return '';
}

export function isYaohuoUserTopicListUrl(url: URL, userId: string) {
  return (
    /\/bbs\/book_list(?:_search)?\.aspx$/i.test(url.pathname) &&
    queryValue(url, 'action').toLowerCase() === 'search' &&
    queryValue(url, 'type').toLowerCase() === 'pub' &&
    queryValue(url, 'key') === userId
  );
}

export function isYaohuoUserReplyListUrl(url: URL, userId: string) {
  return /\/bbs\/book_re_my\.aspx$/i.test(url.pathname) && queryValue(url, 'touserid') === userId;
}

export function yaohuoUserProfileActivityUrl(
  root: ReturnType<typeof parseHtml>,
  userId: string,
  kind: 'topics' | 'replies',
  currentUrl = YAOHUO_BASE_URL
) {
  const activity =
    kind === 'topics'
      ? { label: /贴子|帖子|发帖/, path: /book_list(?:_search)?\.aspx/i, matches: isYaohuoUserTopicListUrl }
      : { label: /回帖|回复/, path: /book_re_my\.aspx/i, matches: isYaohuoUserReplyListUrl };
  for (const link of root.querySelectorAll('a[href]')) {
    const href = link.getAttribute('href') || '';
    if (!activity.label.test(elementText(link)) || !activity.path.test(href)) continue;
    const url = absoluteUrl(href, currentUrl);
    if (url && isYaohuoRequestUrl(url) && activity.matches(new URL(url), userId)) return url;
  }
  return '';
}

export function yaohuoUserActivityPage(url: URL) {
  const parameters = [...url.searchParams].filter(([name]) => name.toLowerCase() === 'page');
  if (parameters.length !== 1) return undefined;
  const [name, value] = parameters[0];
  const page = /^\d+$/.test(value) ? Number(value) : 0;
  return Number.isSafeInteger(page) && page > 0 ? { name, page } : undefined;
}

function yaohuoUserNextPageLink(
  root: ReturnType<typeof parseHtml>,
  currentUrl: string,
  matchesActivity: (url: URL) => boolean
) {
  const currentPage = yaohuoUserActivityPage(new URL(currentUrl))?.page ?? 1;
  const href = nextYaohuoPageHref(root, (candidate) => {
    const url = absoluteUrl(candidate, currentUrl);
    if (!url || !isYaohuoRequestUrl(url)) return false;
    const next = new URL(url);
    return matchesActivity(next) && (yaohuoUserActivityPage(next)?.page ?? 0) > currentPage;
  });
  return href ? requireYaohuoRequestUrl(href, currentUrl) : '';
}

export function yaohuoUserTopicNextPageUrlFromRoot(
  root: ReturnType<typeof parseHtml>,
  currentUrl: string,
  userId: string,
  itemCount: number,
  limit = 30
) {
  if (!itemCount) {
    return '';
  }
  const linkedUrl = yaohuoUserNextPageLink(root, currentUrl, (url) => isYaohuoUserTopicListUrl(url, userId));
  if (linkedUrl) return linkedUrl;
  try {
    const parsed = new URL(currentUrl);
    const current = yaohuoUserActivityPage(parsed);
    const nextPage = yaohuoNextPageFromTotal(root, current?.page ?? 1, limit);
    if (!nextPage) return '';
    parsed.searchParams.set(current?.name ?? 'page', String(nextPage));
    return parsed.toString();
  } catch {
    return '';
  }
}

export function yaohuoUserReplyNextPageUrlFromRoot(
  root: ReturnType<typeof parseHtml>,
  currentUrl: string,
  userId: string,
  itemCount: number
) {
  return itemCount ? yaohuoUserNextPageLink(root, currentUrl, (url) => isYaohuoUserReplyListUrl(url, userId)) : '';
}
