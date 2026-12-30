import { isYaohuoLoginUrl, isYaohuoRequestDestination, YAOHUO_LOGIN_FORM } from '@/domain/session/yaohuoLogin';
import { absoluteUrl, elementText, parseHtml, parsePositiveInteger } from '@/domain/forum/html';
import { yaohuoUserId } from '@/domain/forum/links';
import { sourceCatalog, forumUserUrl } from '@/domain/forum/sourceCatalog';
import { forumTopicIdentity, yaohuoLinkParameter } from '@/domain/forum/topicLinkIdentity.cjs';

export const YAOHUO_BASE_URL: string = sourceCatalog.yaohuo.baseUrl;
export const YAOHUO_LOGIN_URL: string = YAOHUO_LOGIN_FORM.loginUrl;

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

function normalizeYaohuoUrl(url: URL) {
  if (url.hostname !== 'www.yaohuo.me') url.hostname = 'www.yaohuo.me';
  return url.toString();
}

export function parseYaohuoRequestUrl(url: string, baseUrl = YAOHUO_BASE_URL) {
  try {
    const parsed = new URL(url, baseUrl);
    return isYaohuoRequestDestination(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function isYaohuoRequestUrl(url: string, baseUrl = YAOHUO_BASE_URL) {
  return Boolean(parseYaohuoRequestUrl(url, baseUrl));
}

export function requireYaohuoRequestUrl(url: string, baseUrl = YAOHUO_BASE_URL) {
  const parsed = parseYaohuoRequestUrl(url, baseUrl);
  if (!parsed) throw new Error('妖火链接不属于 www.yaohuo.me');
  return normalizeYaohuoUrl(parsed);
}

export function yaohuoEditLink(href: string, topicId: string, baseUrl = YAOHUO_BASE_URL) {
  if (!/book_view_mod\.aspx/i.test(href)) return;
  const page = parseYaohuoRequestUrl(href, baseUrl);
  if (
    page?.pathname.toLowerCase() === '/bbs/book_view_mod.aspx' &&
    matchesYaohuoParameter(page.searchParams, 'id', topicId)
  )
    return normalizeYaohuoUrl(page);
}

export function extractYaohuoTopicParts(href?: string) {
  const url =
    typeof href === 'string' && /^\/[\w-]+(?:[/.][\w-]+)*(?:\?\w+=\w+(?:&\w+=\w+)*)?$/.test(href)
      ? href
      : absoluteUrl(href, YAOHUO_BASE_URL);
  const parsed = url && parseYaohuoRequestUrl(url);
  if (parsed) {
    const identity = forumTopicIdentity(parsed);
    if (identity?.source === 'yaohuo') {
      const classId = yaohuoLinkParameter(parsed, 'classid');
      return {
        id: identity.id,
        classId: classId && /^\d+$/.test(classId) ? classId : undefined,
        url: normalizeYaohuoUrl(parsed)
      };
    }
  }
  return { id: undefined, classId: undefined, url: '' };
}
export function yaohuoUserUrl(id: string) {
  return forumUserUrl('yaohuo', id);
}

export function yaohuoBoardFromListLink(href: string, baseUrl = YAOHUO_BASE_URL) {
  const url = parseYaohuoRequestUrl(href, baseUrl);
  if (!url) return;
  const id = yaohuoLinkParameter(url, 'classid') ?? '';
  return /^\/bbs\/book_list\.aspx$/i.test(url.pathname) && /^[1-9]\d*$/.test(id) ? id : undefined;
}

export function extractYaohuoUserIdFromHref(href?: string) {
  if (!href) return;
  const parsed = parseYaohuoRequestUrl(href);
  if (!parsed) return;
  const decoded = href.replace(/&amp;/gi, '&');
  const url = decoded === href ? parsed : new URL(decoded, YAOHUO_BASE_URL);
  return yaohuoUserId(url);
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
  let hasPageNumber = false;
  let nextPage: number | null = null;
  for (const href of yaohuoNextPageLinks(root)) {
    const url = parseYaohuoRequestUrl(href);
    const candidate = url && yaohuoPageParameter(url)?.page;
    if (!candidate || (acceptsHref && !acceptsHref(href))) continue;
    hasPageNumber = true;
    if (candidate >= page) nextPage ??= candidate;
  }
  // A valid link back to an older page also rules out guessing from the total.
  return hasPageNumber ? nextPage : yaohuoNextPageFromTotal(root, page, limit);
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

export function matchesYaohuoParameter(params: URLSearchParams, name: string, value: string, optional = false) {
  const values = [...params].filter(([key]) => key.toLowerCase() === name).map(([, actual]) => actual);
  return (optional && values.length === 0) || (values.length === 1 && values[0] === value);
}

export const YAOHUO_OPENING_PATH = '/bbs/book_view.aspx';

// KL_show_next receives the four navigation fields. Only the response URL
// includes the requested vpage. Reject duplicate fields and unrelated actions.
export function parseYaohuoOpeningTarget(href: string, topicId: string, vpage?: number) {
  const url = parseYaohuoRequestUrl(href);
  if (!url || url.pathname.toLowerCase() !== YAOHUO_OPENING_PATH || url.hash) return;
  const params = url.searchParams;
  const categoryId = yaohuoLinkParameter(url, 'classid');
  const listPage = yaohuoLinkParameter(url, 'lpage');
  if (
    [...params].length !== (vpage === undefined ? 4 : 5) ||
    !matchesYaohuoParameter(params, 'siteid', '1000') ||
    !matchesYaohuoParameter(params, 'id', topicId) ||
    !/^[1-9]\d*$/.test(topicId) ||
    !categoryId ||
    !/^[1-9]\d*$/.test(categoryId) ||
    !listPage ||
    !/^[1-9]\d*$/.test(listPage) ||
    (vpage !== undefined && !matchesYaohuoParameter(params, 'vpage', String(vpage)))
  )
    return;
  return { topicId, categoryId, listPage };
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

export const YAOHUO_RECEIPT_EXCLUSIONS =
  '.bbscontent, .recontent, .post-content, .list-reply, .listdata, .modern-list-item, blockquote, article, .quote';

export function yaohuoReceiptTips(root: ReturnType<typeof parseHtml>) {
  return root.querySelectorAll('.tip').filter((tip) => !tip.closest(YAOHUO_RECEIPT_EXCLUSIONS));
}

export function isYaohuoUserTopicListUrl(url: URL, userId: string) {
  return (
    /\/bbs\/book_list(?:_search)?\.aspx$/i.test(url.pathname) &&
    yaohuoLinkParameter(url, 'action')?.toLowerCase() === 'search' &&
    yaohuoLinkParameter(url, 'type')?.toLowerCase() === 'pub' &&
    yaohuoLinkParameter(url, 'key') === userId
  );
}

export function isYaohuoUserReplyListUrl(url: URL, userId: string) {
  return /\/bbs\/book_re_my\.aspx$/i.test(url.pathname) && yaohuoLinkParameter(url, 'touserid') === userId;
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
    const url = parseYaohuoRequestUrl(href.trim(), currentUrl);
    if (url && activity.matches(url, userId)) return url.href;
  }
  return '';
}

export function yaohuoPageNumber(value: string | null | undefined) {
  const page = value && /^\d+$/.test(value) ? Number(value) : 0;
  return Number.isSafeInteger(page) && page > 0 ? page : 0;
}

// A floor redirect can omit the page. A conflicting or malformed page cannot be ignored.
export function yaohuoPageParameter(url: URL) {
  const parameters = [...url.searchParams].filter(([name]) => name.toLowerCase() === 'page');
  if (!parameters.length) return undefined;
  if (parameters.length !== 1) return null;
  const [name, value] = parameters[0];
  const page = yaohuoPageNumber(value);
  return page ? { name, page } : null;
}

function yaohuoUserNextPageLink(
  root: ReturnType<typeof parseHtml>,
  currentUrl: string,
  currentPage: number,
  matchesActivity: (url: URL) => boolean
) {
  let repeated = null;
  for (const href of yaohuoNextPageLinks(root)) {
    if (!href.trim()) continue;
    const url = parseYaohuoRequestUrl(href, currentUrl);
    if (!url || !matchesActivity(url)) continue;
    const page = yaohuoPageParameter(url)?.page;
    if (!page || page < currentPage) continue;
    const next = { page, cursor: normalizeYaohuoUrl(url) };
    if (page > currentPage) return next;
    repeated = next;
  }
  return repeated;
}

export function yaohuoUserTopicPagination(root: ReturnType<typeof parseHtml>, currentUrl: string, userId: string) {
  const parsed = new URL(currentUrl);
  const current = yaohuoPageParameter(parsed);
  if (current === null) return null;
  const page = current?.page ?? 1;
  const linked = yaohuoUserNextPageLink(root, currentUrl, page, (url) => isYaohuoUserTopicListUrl(url, userId));
  if (linked) return linked;
  const nextPage = yaohuoNextPageFromTotal(root, page, 15);
  if (!nextPage) return null;
  parsed.searchParams.set(current?.name ?? 'page', String(nextPage));
  return { page: nextPage, cursor: parsed.href };
}

export function yaohuoUserReplyNextPageUrlFromRoot(
  root: ReturnType<typeof parseHtml>,
  currentUrl: string,
  userId: string,
  itemCount: number
) {
  if (!itemCount) return '';
  const current = yaohuoPageParameter(new URL(currentUrl));
  if (current === null) return '';
  const page = current?.page ?? 1;
  const next = yaohuoUserNextPageLink(root, currentUrl, page, (url) => isYaohuoUserReplyListUrl(url, userId));
  return next && next.page > page ? next.cursor : '';
}
