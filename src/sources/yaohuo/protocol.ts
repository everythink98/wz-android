import type { Category } from '@/domain/forum/models';
import { absoluteUrl, elementText, parseHtml, parsePositiveInteger } from '@/domain/forum/html';
import { sourceCatalog } from '@/domain/forum/sourceCatalog';

export const YAOHUO_BASE_URL: string = sourceCatalog.yaohuo.baseUrl;
export const YAOHUO_LOGIN_URL = `${YAOHUO_BASE_URL}/waplogin.aspx?siteid=1000`;

export function isYaohuoLoginUrl(value: string, baseUrl?: string) {
  try {
    const actual = new URL(value, baseUrl);
    const expected = new URL(YAOHUO_LOGIN_URL);
    if (!isYaohuoRequestUrl(actual.href) || actual.pathname.toLowerCase() !== expected.pathname) return false;
    const siteIds = [...actual.searchParams].filter(([name]) => name.toLowerCase() === 'siteid');
    return siteIds.length === 1 && siteIds[0]?.[1] === expected.searchParams.get('siteid');
  } catch {
    return false;
  }
}

export function isYaohuoLoginRedirect(response: Response, requestUrl: string) {
  const location = response.headers.get('location');
  const from = response.url || requestUrl;
  return Boolean(
    [301, 302, 303, 307, 308].includes(response.status) &&
    location &&
    isYaohuoRequestUrl(from) &&
    isYaohuoLoginUrl(location, from)
  );
}
export const YAOHUO_BBS_REFERER = `${YAOHUO_BASE_URL}/bbs/`;
export const YAOHUO_CATEGORIES: Category[] = [
  { source: 'yaohuo', id: '177', name: '妖火茶馆' },
  { source: 'yaohuo', id: '213', name: '悬赏问答' },
  { source: 'yaohuo', id: '201', name: '资源共享' },
  { source: 'yaohuo', id: '197', name: '综合技术' },
  { source: 'yaohuo', id: '204', name: '活动线报' },
  { source: 'yaohuo', id: '203', name: '免流讨论' },
  { source: 'yaohuo', id: '240', name: '贴图视频' },
  { source: 'yaohuo', id: '299', name: '拼团互助' },
  { source: 'yaohuo', id: '221', name: '站内活动' },
  { source: 'yaohuo', id: '198', name: '投诉建议' },
  { source: 'yaohuo', id: '199', name: '站务处理' },
  { source: 'yaohuo', id: '288', name: '网站公告' }
];

export function isYaohuoHost(hostname: string) {
  const host = hostname.toLowerCase();
  return host === 'www.yaohuo.me' || host === 'yaohuo.me';
}

function normalizeYaohuoUrl(url: URL) {
  url.hostname = 'www.yaohuo.me';
  return url.toString();
}

export function isYaohuoRequestUrl(url: string, baseUrl = YAOHUO_BASE_URL) {
  try {
    const parsed = new URL(url, baseUrl);
    return (
      parsed.protocol === 'https:' &&
      !parsed.port &&
      !parsed.username &&
      !parsed.password &&
      isYaohuoHost(parsed.hostname)
    );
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
  return /^\/bbs\/book_list\.aspx$/i.test(url.pathname) && /^[1-9]\d*$/.test(id) ? id : undefined;
}

export function extractYaohuoUserIdFromHref(href?: string) {
  if (!href || !isYaohuoRequestUrl(href)) return;
  const url = new URL(href.replace(/&amp;/gi, '&'), YAOHUO_BASE_URL);
  const profile = url.pathname.match(/^\/(?:bbs\/)?userinfo(?:\.aspx)?(?:\/([1-9]\d*))?\/?$/i);
  if (!profile) return;
  const ids = new Set(
    [...url.searchParams].flatMap(([key, value]) => (/^(?:touserid|userid)$/i.test(key) ? [value] : []))
  );
  if (profile[1]) ids.add(profile[1]);
  const id = ids.size === 1 ? [...ids][0] : undefined;
  return id && /^[1-9]\d*$/.test(id) ? id : undefined;
}

export function nextYaohuoPageHref(
  root: ReturnType<typeof parseHtml>,
  acceptsHref: (href: string) => boolean = () => true
) {
  return yaohuoNextPageLinks(root).find((href) => /[?&]page=\d+/i.test(href) && acceptsHref(href)) || '';
}

export function yaohuoNextPageLinks(root: ReturnType<typeof parseHtml>) {
  return root
    .querySelectorAll('a, button, [role="link"], [role="button"]')
    .filter(
      (link) =>
        (link.getAttribute('rel') === 'next' || /^(下一页|下页)$/.test(elementText(link))) &&
        !link.hasAttribute('disabled') &&
        link.getAttribute('aria-disabled') !== 'true' &&
        !link.closest('.bbscontent, .retext, .listdata, .post-content, .list-reply, blockquote')
    )
    .map((link) => link.getAttribute('href') || '');
}

export function nextYaohuoPage(
  root: ReturnType<typeof parseHtml>,
  page: number,
  itemCount: number,
  limit: number,
  acceptsHref?: (href: string) => boolean
) {
  if (!itemCount) {
    return null;
  }
  const candidates = yaohuoNextPageLinks(root)
    .filter((href) => /[?&]page=\d+/i.test(href) && (!acceptsHref || acceptsHref(href)))
    .map((href) => Number(href.match(/[?&]page=(\d+)/i)?.[1]))
    .filter((candidate) => Number.isSafeInteger(candidate) && candidate > 0);
  const forwardOrRepeated = candidates.find((candidate) => candidate >= page);
  if (forwardOrRepeated !== undefined) {
    return forwardOrRepeated;
  }
  if (candidates.length > 0) {
    return null;
  }
  return yaohuoNextPageFromTotal(root, page, limit);
}

function yaohuoNextPageFromTotal(root: ReturnType<typeof parseHtml>, page: number, limit: number) {
  const total = parsePositiveInteger(
    root.querySelector('input[name="getTotal"], input#Action_getTotal')?.getAttribute('value')
  );
  return total && total > page * limit ? page + 1 : null;
}

export function yaohuoReportedTotalPages(root: ReturnType<typeof parseHtml>, currentPage: number) {
  const containers = root
    .querySelectorAll('.showpage, .modern-pagination-container, .post-pagination, .pagination, .pager')
    .filter((node) => !node.closest('.bbscontent, .recontent, .post-content, .list-reply, .listdata, blockquote'));
  for (const node of containers) {
    const match = elementText(node).match(/第?\s*(\d+)\s*\/\s*(\d+)\s*页/);
    if (!match) continue;
    const reportedPage = parsePositiveInteger(match[1]);
    const totalPages = parsePositiveInteger(match[2]);
    if (reportedPage === currentPage && totalPages > 0) {
      return totalPages;
    }
  }
  return undefined;
}

export function queryValue(url: URL, name: string) {
  for (const [key, value] of url.searchParams.entries()) {
    if (key.toLowerCase() === name.toLowerCase()) {
      return value;
    }
  }
  return '';
}

export function matchesYaohuoParameter(params: URLSearchParams, name: string, value: string, optional = false) {
  const values = [...params].filter(([key]) => key.toLowerCase() === name).map(([, actual]) => actual);
  return (optional && values.length === 0) || (values.length === 1 && values[0] === value);
}

export function parseYaohuoAllowedFileExtensions(scope: Pick<ReturnType<typeof parseHtml>, 'querySelector'>) {
  const dynamicInput = scope.querySelector('input[type="file"][name="book_file"]');
  const fileInput = dynamicInput ?? scope.querySelector('input[type="file"]');
  const extensions = (fileInput?.getAttribute('accept') || '')
    .split(',')
    .map((value) => value.trim().replace(/^\./, '').toLowerCase())
    .filter(Boolean);
  if (!dynamicInput && fileInput?.getAttribute('id') === 'multiFileSelect' && extensions.length) {
    // file-common.js builds the named input from a newer list than the initial picker.
    const reconciled = extensions.filter((extension) => extension !== 'wma' && extension !== 'doc');
    for (const extension of ['md', 'py', 'xlsx']) {
      if (!reconciled.includes(extension)) reconciled.push(extension);
    }
    return reconciled;
  }
  return [...new Set(extensions)];
}

export function hasYaohuoRequiresCaptchaScript(root: ReturnType<typeof parseHtml>) {
  return root.querySelectorAll('script').some((script) => {
    if (script.closest('.bbscontent, .recontent, blockquote')) return false;
    return /\bwindow\.REQUIRES_CAPTCHA\s*=\s*true\b/i.test(script.textContent || '');
  });
}

export function yaohuoReplyForm(
  root: ReturnType<typeof parseHtml>,
  topicId: string,
  baseUrl: string,
  target?: {
    floor: string;
    authorId: string;
  }
) {
  const forms = root.querySelectorAll('form[action]').flatMap((form) => {
    if (form.closest('.bbscontent, .recontent, blockquote') || form.getAttribute('method')?.toLowerCase() !== 'post')
      return [];
    try {
      const action = new URL(requireYaohuoRequestUrl(form.getAttribute('action') || '', baseUrl));
      const fields = new URLSearchParams();
      const topicAuthorControls = form.querySelectorAll('[name="sendmsg"]');
      const topicAuthorControl = topicAuthorControls[0];
      const canNotifyTopicAuthor =
        topicAuthorControls.length === 1 &&
        topicAuthorControl?.getAttribute('type')?.toLowerCase() === 'checkbox' &&
        topicAuthorControl.getAttribute('value') === '1' &&
        !topicAuthorControl.hasAttribute('disabled');
      for (const input of form.querySelectorAll('input[type="hidden"][name]')) {
        const name = input.getAttribute('name');
        if (name && !input.hasAttribute('disabled')) fields.append(name, input.getAttribute('value') || '');
      }
      for (const select of form.querySelectorAll('select[name]')) {
        const name = select.getAttribute('name');
        if (!name || select.hasAttribute('disabled')) continue;
        const options = select.querySelectorAll('option').filter((option) => !option.hasAttribute('disabled'));
        const selected = options.find((option) => option.hasAttribute('selected')) ?? options[0];
        if (selected) fields.set(name, selected.getAttribute('value') ?? elementText(selected));
      }
      const submit = form.querySelector(
        'input[type="submit"][name], button[type="submit"][name], button[name]:not([type])'
      );
      if (submit && !submit.hasAttribute('disabled')) {
        const name = submit.getAttribute('name');
        const value = submit.getAttribute('value');
        if (name && value !== undefined) fields.set(name, value);
      }
      if (
        action.pathname.toLowerCase() !== '/bbs/book_re.aspx' ||
        !matchesYaohuoParameter(fields, 'id', topicId) ||
        !matchesYaohuoParameter(action.searchParams, 'id', topicId, true) ||
        !/^[1-9]\d*$/.test(fields.get('classid') || '') ||
        !matchesYaohuoParameter(fields, 'classid', fields.get('classid')!) ||
        !matchesYaohuoParameter(action.searchParams, 'classid', fields.get('classid')!, true) ||
        !form.querySelector('textarea[name="content"]') ||
        (target
          ? !matchesYaohuoParameter(fields, 'reply', target.floor) ||
            !matchesYaohuoParameter(fields, 'touserid', target.authorId) ||
            !matchesYaohuoParameter(action.searchParams, 'reply', target.floor, true) ||
            !matchesYaohuoParameter(action.searchParams, 'touserid', target.authorId, true)
          : Boolean(fields.get('reply') && fields.get('reply') !== '0') ||
            Boolean(fields.get('touserid') && fields.get('touserid') !== '0'))
      )
        return [];
      return [{ action, fields, canNotifyTopicAuthor }];
    } catch {
      return [];
    }
  });
  return forms.length === 1 ? forms[0] : undefined;
}

export function yaohuoFavoriteForm(
  root: ReturnType<typeof parseHtml>,
  topicId: string,
  classId: string,
  baseUrl: string
) {
  const forms = root.querySelectorAll('form[action]').flatMap((form) => {
    if (form.closest('.bbscontent, .recontent, blockquote') || form.getAttribute('method')?.toLowerCase() !== 'post')
      return [];
    try {
      const action = new URL(requireYaohuoRequestUrl(form.getAttribute('action') || '', baseUrl));
      if (!/^\/bbs\/share\.aspx$/i.test(action.pathname)) return [];
      const fields = new URLSearchParams();
      for (const control of form.querySelectorAll('input[name], select[name], textarea[name]')) {
        if (control.hasAttribute('disabled')) continue;
        const type = (control.getAttribute('type') || '').toLowerCase();
        if (type === 'submit' || type === 'button' || type === 'reset' || type === 'image') continue;
        if ((type === 'checkbox' || type === 'radio') && !control.hasAttribute('checked')) continue;
        const name = control.getAttribute('name');
        if (name) fields.append(name, control.getAttribute('value') || '');
      }
      if (
        !matchesYaohuoParameter(fields, 'action', 'fav') ||
        !matchesYaohuoParameter(fields, 'id', topicId) ||
        !matchesYaohuoParameter(fields, 'classid', classId) ||
        !fields.get('__CSRFToken')?.trim()
      ) {
        return [];
      }
      return [{ action, fields }];
    } catch {
      return [];
    }
  });
  return forms.length === 1 ? forms[0] : undefined;
}

export function yaohuoReceiptTip(root: ReturnType<typeof parseHtml>) {
  return root
    .querySelectorAll('.tip')
    .find(
      (tip) =>
        !tip.closest(
          '.bbscontent, .recontent, .post-content, .list-reply, .listdata, .modern-list-item, blockquote, article, .quote'
        )
    );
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
