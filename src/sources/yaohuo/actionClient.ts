import { normalizeYaohuoReplyDeletePath, type YaohuoActionRequest } from './actionRequest';
import { resolveWebViewUserAgent } from '@/platform/android/resolveWebViewUserAgent';
import { fetchWithTimeout, withUploadTransport, type Fetcher } from '@/platform/network/request';
import { elementText, parseHtml, textContentFromHtml } from '@/domain/forum/html';
import { parseUrl } from '@/domain/forum/safeUrls';
import { parseYaohuoFavoriteRecordId, parseYaohuoTopicHtml } from './topicParser';
import { getYaohuoFavoriteState } from './reader';
import { yaohuoCount } from './normalization';
import { yaohuoLoginRequiredError, yaohuoLoginRequirementReason } from './sessionParser';
import {
  YAOHUO_BASE_URL,
  YAOHUO_BBS_REFERER,
  extractYaohuoTopicParts,
  hasYaohuoRequiresCaptchaScript,
  isYaohuoLoginRedirect,
  isYaohuoRequestUrl,
  matchesYaohuoParameter,
  requireYaohuoRequestUrl,
  yaohuoFavoriteForm,
  yaohuoReceiptTip,
  yaohuoReplyForm
} from './protocol';
import { markDiagnosticStage } from '@/platform/diagnostics/diagnostics';
import type { DiagnosticTrace } from '@/platform/diagnostics/diagnosticPolicy';
import { YAOHUO_FILE_REPLY_PATH, yaohuoFileReplyBody, yaohuoFileReplyEntry } from './replyFiles';

export const YAOHUO_ACTION_HEADERS = {
  accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
  origin: YAOHUO_BASE_URL,
  referer: YAOHUO_BBS_REFERER,
  'sec-fetch-dest': 'document',
  'sec-fetch-mode': 'navigate',
  'sec-fetch-site': 'same-origin'
};
const YAOHUO_ACTION_FAILURE_PATTERN =
  /(失败|权限不足|余额不足|妖晶不足|请勿重复|重复提交|错误|禁止|无权|不允许|请选择|不能为空|未成功)/;
const YAOHUO_ACTION_SUCCESS_PATTERN =
  /^(?:评论成功|回复成功！(?:\s*获得妖晶:\d+，获得经验:\d+)?(?:\s*跳转中\.\.\.返回)?)$/;
const YAOHUO_DELETE_SUCCESS_PATTERN = /^删除成功[！!。\s]*(?:跳转中[.。…]*\s*)?(?:返回)?$/;
const YAOHUO_VOTE_SUCCESS_PATTERN = /^投票成功[！!。\s]*(?:跳转中[.。…]*\s*)?(?:返回)?$/;
const YAOHUO_REPLY_PATH_PATTERN = /^\/bbs\/book_re\.aspx$/i;
const YAOHUO_REPLY_DELETE_PATH_PATTERN = /^\/bbs\/book_re_del\.aspx$/i;
const YAOHUO_FAVORITE_ENTRY_PATH_PATTERN = /^\/bbs\/share\.aspx$/i;
const YAOHUO_FAVORITE_SUCCESS_PATH_PATTERN = /^\/bbs\/favlist\.aspx$/i;
const YAOHUO_MESSAGE_REPLY_PATH_PATTERN = /^\/bbs\/messagelist_add\.aspx$/i;
const YAOHUO_VOTE_PATH_PATTERN = /^\/bbs\/book_view_toVote\.aspx$/i;
const YAOHUO_ACTION_UNKNOWN_MESSAGE = '操作结果无法确认，请刷新原帖核对';
const YAOHUO_MESSAGE_REPLY_ERRORS = new Map<string, string>([
  ['REPEAT', '刚刚已经给对方发过相同的内容了'],
  ['NULL', '请填写对方ID和内容'],
  ['WAITING', '操作太快了，请稍后再试'],
  ['MAX1', '一次最多发给100人，请分批发送'],
  ['MAX', '今天的发信数量已达上限，明天再来吧'],
  ['LOCK', '你已被加入黑名单，暂时不能发信'],
  ['ALLERR', '只有站长才能群发给全站会员'],
  ['BLOCKED', '对方设置了不接收你的私信'],
  ['NOTEXSIT', '对方ID不存在，请检查后再发'],
  ['CSRFERR', '验证已过期，请刷新会话后重试']
]);

export type YaohuoActionResult =
  { status: 'confirmed'; message: string; favoriteId?: number } | { status: 'unknown'; message: string };

function actionLoginError(reason: 'expired' | 'verification') {
  return Object.assign(yaohuoLoginRequiredError(reason), { serverRejected: reason === 'expired' });
}

function actionMessage(html: string, action?: 'reply' | 'delete' | 'vote'): YaohuoActionResult {
  const root = parseHtml(html);
  const tip = yaohuoReceiptTip(root);
  const text = tip
    ? elementText(tip)
    : root.querySelector('.bbscontent, .recontent, .post-content, .list-reply, blockquote, form, nav, a[href]')
      ? ''
      : textContentFromHtml(html);
  if (!text || (!tip && text.length > 80)) {
    return { status: 'unknown', message: YAOHUO_ACTION_UNKNOWN_MESSAGE };
  }
  assertYaohuoActionSuccess(text, Boolean(tip));
  const successPattern =
    action === 'reply'
      ? YAOHUO_ACTION_SUCCESS_PATTERN
      : action === 'delete'
        ? YAOHUO_DELETE_SUCCESS_PATTERN
        : action === 'vote'
          ? YAOHUO_VOTE_SUCCESS_PATTERN
          : undefined;
  if (!successPattern?.test(text) || (action !== 'reply' && !tip)) {
    return { status: 'unknown', message: tip && text.length <= 80 ? text : YAOHUO_ACTION_UNKNOWN_MESSAGE };
  }
  return {
    status: 'confirmed',
    message: text.length > 80 ? '操作已提交' : text
  };
}

function messageReplyResult(html: string, ajax: boolean): YaohuoActionResult {
  if (ajax) {
    const code = html.trim();
    if (code === 'OK') return { status: 'confirmed', message: '发送信息成功！' };
    const rejection = YAOHUO_MESSAGE_REPLY_ERRORS.get(code);
    if (rejection) throw Object.assign(new Error(rejection), { serverRejected: true });
  }
  const root = parseHtml(html);
  const tip = yaohuoReceiptTip(root);
  const message = elementText(tip);
  assertYaohuoActionSuccess(message, Boolean(tip));
  return message === '发送信息成功！'
    ? { status: 'confirmed', message }
    : { status: 'unknown', message: YAOHUO_ACTION_UNKNOWN_MESSAGE };
}

function assertYaohuoActionSuccess(message: string, serverRejected = false) {
  if (YAOHUO_ACTION_FAILURE_PATTERN.test(message)) {
    throw Object.assign(new Error(message), { serverRejected });
  }
}

function deleteConfirmationRequest(
  html: string,
  requestUrl: URL,
  responseUrl: string,
  request: YaohuoActionRequest
): YaohuoActionRequest | undefined {
  const root = parseHtml(html);
  const base = parseUrl(responseUrl || requestUrl.href);
  if (!base || !isYaohuoRequestUrl(base.href) || !YAOHUO_REPLY_DELETE_PATH_PATTERN.test(base.pathname)) return;
  const forms = root.querySelectorAll('form').filter(
    (form) =>
      !form.closest('.bbscontent, .retext, .post-content, .recontent, blockquote') &&
      form.getAttribute('method')?.toUpperCase() === 'POST' &&
      form.querySelectorAll('button').some((button) => {
        const type = button.getAttribute('type')?.toLowerCase() || 'submit';
        return type === 'submit' && !button.hasAttribute('disabled') && /确[定认]删除/.test(elementText(button));
      })
  );
  if (forms.length) {
    if (forms.length !== 1) return;
    const form = forms[0];
    const target = parseUrl(form.getAttribute('action') || base.href, base.href);
    if (
      !target ||
      target.origin !== base.origin ||
      !YAOHUO_REPLY_DELETE_PATH_PATTERN.test(target.pathname) ||
      target.search ||
      target.hash
    )
      return;
    const body = new URLSearchParams();
    for (const input of form.querySelectorAll('input[type="hidden"][name]')) {
      const field = input.getAttribute('name')!;
      if (
        !['__CSRFToken', 'action', 'reid', 'id', 'siteid', 'classid', 'lpage', 'page', 'ot'].includes(field) ||
        body.has(field)
      )
        return;
      body.set(field, input.getAttribute('value') || '');
    }
    if (
      body.get('action') !== 'godel' ||
      !body.get('__CSRFToken') ||
      ['reid', 'id', 'classid'].some((field) => body.get(field) !== requestUrl.searchParams.get(field))
    )
      return;
    return {
      method: 'POST',
      path: target.pathname,
      headers: { ...request.headers, 'content-type': 'application/x-www-form-urlencoded', referer: base.href },
      body: body.toString()
    };
  }
  const link = root.querySelectorAll('a[href]').find((item) => {
    const href = item.getAttribute('href') || '';
    return /book_re_del\.aspx/i.test(href) && /确定删除|确认删除/.test(elementText(item));
  });
  const href = link?.getAttribute('href');
  if (!href) {
    return;
  }
  try {
    const url = new URL(normalizeYaohuoReplyDeletePath(new URL(href, base).href), YAOHUO_BASE_URL);
    if (
      url.searchParams.get('action')?.toLowerCase() !== 'godel' ||
      url.searchParams.get('reid') !== requestUrl.searchParams.get('reid') ||
      url.searchParams.get('id') !== requestUrl.searchParams.get('id') ||
      url.searchParams.get('classid') !== requestUrl.searchParams.get('classid')
    ) {
      return;
    }
    return { ...request, path: `${url.pathname}${url.search}` };
  } catch {
    return;
  }
}

function replyJsonResult(text: string, contentType: string): YaohuoActionResult | null {
  const trimmed = text.trim();
  if (!contentType.toLowerCase().includes('application/json') && !trimmed.startsWith('{')) return null;
  let data: unknown;
  try {
    data = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!data || typeof data !== 'object' || typeof (data as Record<string, unknown>).ok !== 'boolean') return null;
  const record = data as Record<string, unknown>;
  const code = typeof record.status === 'string' ? record.status.trim().toUpperCase() : '';
  const message = typeof record.message === 'string' ? record.message.trim() : '';
  if (code === 'NEED_LOGIN') throw actionLoginError('expired');
  if (record.ok === true) {
    return { status: 'confirmed', message: message || '评论成功' };
  }
  throw Object.assign(new Error(message || '回复失败'), { serverRejected: true });
}

function favoriteJsonResult(text: string, contentType: string): YaohuoActionResult | null {
  const trimmed = text.trim();
  if (!contentType.toLowerCase().includes('application/json') && !trimmed.startsWith('{')) return null;
  let data: unknown;
  try {
    data = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!data || typeof data !== 'object' || typeof (data as Record<string, unknown>).ok !== 'boolean') return null;
  const record = data as Record<string, unknown>;
  const code = typeof record.code === 'string' ? record.code.trim().toUpperCase() : '';
  const message = typeof record.message === 'string' ? record.message.trim() : '';
  if (code === 'NEED_LOGIN') throw actionLoginError('expired');
  if (code === 'CSRF_EXPIRED') {
    throw Object.assign(new Error(message || '收藏验证已过期，请刷新后重试'), { serverRejected: true });
  }
  if (record.ok === true) {
    const payload = record.data && typeof record.data === 'object' ? (record.data as Record<string, unknown>) : null;
    const rawFavId = payload && 'favId' in payload && payload.favId != null ? String(payload.favId) : undefined;
    const favoriteId = yaohuoCount(rawFavId);
    return {
      status: 'confirmed',
      message: message || (code === 'REPEAT' ? '已收藏' : '收藏成功'),
      ...(favoriteId ? { favoriteId } : {})
    };
  }
  throw Object.assign(new Error(message || '收藏失败'), { serverRejected: true });
}

function isFavoriteEntryRequest(request: YaohuoActionRequest) {
  const url = new URL(request.path, YAOHUO_BASE_URL);
  if (!YAOHUO_FAVORITE_ENTRY_PATH_PATTERN.test(url.pathname)) return false;
  if (request.method === 'POST') {
    return new URLSearchParams(request.body).get('action')?.toLowerCase() === 'fav';
  }
  return request.method === 'GET' && url.searchParams.get('action')?.toLowerCase() === 'fav';
}

function isFavoriteSuccessUrl(responseUrl: string) {
  try {
    const url = new URL(responseUrl);
    return isYaohuoRequestUrl(url.href) && YAOHUO_FAVORITE_SUCCESS_PATH_PATTERN.test(url.pathname);
  } catch {
    return false;
  }
}

async function reconcileYaohuoFavoriteId({
  id,
  title,
  fetcher,
  signal,
  timeoutMs
}: {
  id: string;
  title: string;
  fetcher: Fetcher;
  signal?: AbortSignal;
  timeoutMs?: number;
}) {
  if (!/^[1-9]\d*$/.test(id)) return undefined;
  if (title.trim()) {
    try {
      const state = await getYaohuoFavoriteState({ id, title, yaohuoFetcher: fetcher, signal, timeoutMs });
      if (state?.bookmarked && state.bookmarkId) return state.bookmarkId;
    } catch (error) {
      if (signal?.aborted) throw error;
    }
  }
  try {
    const path = '/bbs/favlist.aspx?siteid=1000';
    const page = await fetchYaohuoActionHtml({
      request: { path, method: 'GET', headers: { 'cache-control': 'no-store' } },
      path,
      fetcher,
      signal,
      timeoutMs,
      cache: 'no-store'
    });
    if (page.responseUrl && !isFavoriteSuccessUrl(page.responseUrl)) return undefined;
    return parseYaohuoFavoriteRecordId(page.html, id);
  } catch (error) {
    if (signal?.aborted) throw error;
    return undefined;
  }
}

function isFavoriteDeleteRequest(request: YaohuoActionRequest) {
  const url = new URL(request.path, YAOHUO_BASE_URL);
  return (
    request.method === 'POST' &&
    YAOHUO_FAVORITE_SUCCESS_PATH_PATTERN.test(url.pathname) &&
    new URLSearchParams(request.body).get('action')?.toLowerCase() === 'delete'
  );
}

function favoriteDeleteMessage(text: string) {
  let result: unknown;
  try {
    result = JSON.parse(text);
  } catch {
    throw new Error('取消收藏结果无法确认，请刷新原帖核对');
  }
  if (!result || typeof result !== 'object' || !('success' in result))
    throw new Error('取消收藏结果无法确认，请刷新原帖核对');
  if (result.success !== true) {
    throw Object.assign(
      new Error(
        'message' in result && typeof result.message === 'string' && result.message.trim()
          ? result.message.trim()
          : '取消收藏失败'
      ),
      { serverRejected: result.success === false }
    );
  }
  return '已取消收藏';
}

async function fetchYaohuoActionHtml({
  request,
  path,
  fetcher,
  signal,
  timeoutMs,
  cache,
  multipart
}: {
  request: YaohuoActionRequest;
  path: string;
  fetcher: Fetcher;
  signal?: AbortSignal;
  timeoutMs?: number;
  cache?: RequestCache;
  multipart?: FormData;
}) {
  const headers = new Headers(request.headers);
  if (multipart) headers.delete('content-type');
  const init: RequestInit = {
    method: request.method,
    headers: {
      ...YAOHUO_ACTION_HEADERS,
      ...Object.fromEntries(headers),
      'user-agent': await resolveWebViewUserAgent(headers.get('user-agent') || undefined, signal)
    },
    body: request.method === 'POST' ? (multipart ?? request.body) : undefined,
    ...(cache ? { cache } : {})
  };
  const url = `${YAOHUO_BASE_URL}${path}`;
  const response = await fetchWithTimeout(url, multipart ? withUploadTransport(init, {}) : init, {
    fetcher,
    signal,
    timeoutMs
  });
  const html = await response.text();
  const responseUrl = response.url || '';
  const contentType = response.headers.get('content-type') || '';

  if (multipart && response.status >= 300 && response.status < 400) {
    // A held redirect can request login without proving whether the write was applied.
    if (isYaohuoLoginRedirect(response, url)) throw yaohuoLoginRequiredError();
    return { html: '', responseUrl, contentType };
  }
  const loginReason = yaohuoLoginRequirementReason(html, responseUrl);
  if (loginReason) {
    throw actionLoginError(loginReason);
  }
  if (!response.ok) {
    throw new Error(`妖火请求失败：HTTP ${response.status}`);
  }
  return { html, responseUrl, contentType };
}

export async function runYaohuoAction({
  request,
  fetcher = fetch,
  deleteReplyCommitFetcher = fetcher,
  signal,
  timeoutMs,
  trace
}: {
  request: YaohuoActionRequest;
  fetcher?: Fetcher;
  deleteReplyCommitFetcher?: Fetcher;
  signal?: AbortSignal;
  timeoutMs?: number;
  trace?: DiagnosticTrace;
}): Promise<YaohuoActionResult> {
  const requestUrl = new URL(request.path, YAOHUO_BASE_URL);
  const readForm = (path: string) =>
    fetchYaohuoActionHtml({
      request: {
        path,
        method: 'GET',
        headers: { 'cache-control': 'no-cache', 'user-agent': new Headers(request.headers).get('user-agent') || '' }
      },
      path,
      fetcher,
      signal,
      timeoutMs
    });
  if (requestUrl.pathname.toLowerCase() === YAOHUO_FILE_REPLY_PATH || request.replyFiles) {
    const files = request.replyFiles;
    const intent = new URLSearchParams(request.body);
    const id = intent.get('id') || '';
    if (
      request.path.toLowerCase() !== YAOHUO_FILE_REPLY_PATH ||
      request.method !== 'POST' ||
      !files?.length ||
      !/^[1-9]\d*$/.test(id)
    )
      throw new Error('妖火文件回复目标不正确');
    const topicPath = `/bbs-${id}.html`;
    const topic = await readForm(topicPath);
    const topicUrl = requireYaohuoRequestUrl(topic.responseUrl || topicPath);
    if (extractYaohuoTopicParts(topicUrl).id !== id) throw new Error('妖火主题身份不一致');
    const root = parseHtml(topic.html);
    const originalClass = yaohuoReplyForm(root, id, topicUrl)?.fields.get('classid') || undefined;
    const classId = intent.get('classid') || originalClass;
    if (classId && originalClass && classId !== originalClass) throw new Error('妖火主题版块已变化，请刷新后重试');
    const entry = yaohuoFileReplyEntry(root, id, topicUrl);
    if (!entry) throw new Error('当前主题没有可用的妖火文件回复入口');
    const page = await readForm(entry);
    const referer = requireYaohuoRequestUrl(page.responseUrl || entry);
    const location = new URL(referer);
    if (
      location.pathname.toLowerCase() !== YAOHUO_FILE_REPLY_PATH ||
      !matchesYaohuoParameter(location.searchParams, 'id', id, true)
    )
      throw new Error('妖火文件回复表单的目标已变化');
    const fileRoot = parseHtml(page.html);
    if (hasYaohuoRequiresCaptchaScript(fileRoot)) throw actionLoginError('verification');
    const multipart = yaohuoFileReplyBody({ root: fileRoot, baseUrl: referer, intent, classId, files });
    if (trace)
      markDiagnosticStage(trace, 'credential', {
        source: 'yaohuo',
        hasReplyForm: Boolean(multipart),
        isSameOrigin: true
      });
    if (!multipart) throw new Error('无法确认妖火文件回复表单，请刷新后重试');
    const { html, responseUrl, contentType } = await fetchYaohuoActionHtml({
      request: { ...request, headers: { ...request.headers, referer } },
      path: YAOHUO_FILE_REPLY_PATH,
      fetcher,
      signal,
      timeoutMs,
      multipart
    });
    if (responseUrl) {
      if (!isYaohuoRequestUrl(responseUrl)) return { status: 'unknown', message: YAOHUO_ACTION_UNKNOWN_MESSAGE };
      const result = new URL(responseUrl);
      if (
        !matchesYaohuoParameter(result.searchParams, 'id', id, true) ||
        (result.pathname.toLowerCase() !== YAOHUO_FILE_REPLY_PATH && extractYaohuoTopicParts(result.href).id !== id)
      )
        return { status: 'unknown', message: YAOHUO_ACTION_UNKNOWN_MESSAGE };
    }
    return replyJsonResult(html, contentType) ?? actionMessage(html, 'reply');
  }
  const isReply = request.method === 'POST' && YAOHUO_REPLY_PATH_PATTERN.test(requestUrl.pathname);
  const isVote = request.method === 'POST' && YAOHUO_VOTE_PATH_PATTERN.test(requestUrl.pathname);
  const isReplyDelete = request.method === 'GET' && YAOHUO_REPLY_DELETE_PATH_PATTERN.test(requestUrl.pathname);
  const directDeleteCommit = isReplyDelete && requestUrl.searchParams.get('action')?.toLowerCase() === 'godel';
  const isFavorite = isFavoriteEntryRequest(request);
  let favoriteTopicTitle = '';
  if (isReplyDelete) request = { ...request, path: normalizeYaohuoReplyDeletePath(request.path) };
  if (isReply) {
    const body = new URLSearchParams(request.body);
    const topicId = body.get('id') || '';
    if (!/^[1-9]\d*$/.test(topicId)) throw new Error('帖子 id 不正确');
    const topicPath = `/bbs-${topicId}.html`;
    const topicUrl = `${YAOHUO_BASE_URL}${topicPath}`;
    const topic = await readForm(topicPath);
    const isSameOrigin = !topic.responseUrl || isYaohuoRequestUrl(topic.responseUrl);
    if (topic.responseUrl && extractYaohuoTopicParts(topic.responseUrl).id !== topicId)
      throw new Error('妖火主题身份不一致');
    const root = parseHtml(topic.html);
    const quick = yaohuoReplyForm(root, topicId, topic.responseUrl || topicUrl);
    const floor = body.get('reply');
    const authorId = body.get('touserid');
    const expectedBoard = body.get('classid');
    let formRoot = root;
    let form = quick;
    let referer = topicUrl;
    const classId = quick?.fields.get('classid');
    if (expectedBoard && classId && expectedBoard !== classId) throw new Error('妖火主题版块已变化，请刷新后重试');
    if (floor || authorId) {
      if (!isSameOrigin || !classId || !floor || !authorId) throw new Error('无法确认妖火定向回复目标');
      const pagePath = `/bbs/book_re.aspx?${new URLSearchParams({ id: topicId, classid: classId, tofloor: floor })}`;
      const page = await readForm(pagePath);
      const pageUrl = requireYaohuoRequestUrl(page.responseUrl || pagePath);
      const pageLocation = new URL(pageUrl);
      if (
        !YAOHUO_REPLY_PATH_PATTERN.test(pageLocation.pathname) ||
        !matchesYaohuoParameter(pageLocation.searchParams, 'id', topicId) ||
        !matchesYaohuoParameter(pageLocation.searchParams, 'classid', classId, true) ||
        !matchesYaohuoParameter(pageLocation.searchParams, 'tofloor', floor, true)
      )
        throw new Error('妖火定向回复楼层页面不一致');
      const links = parseHtml(page.html)
        .querySelectorAll('a.replyicon[href]')
        .flatMap((link) => {
          if (link.closest('.retext, .post-content, blockquote')) return [];
          try {
            const url = new URL(requireYaohuoRequestUrl(link.getAttribute('href') || '', pageUrl));
            if (
              !YAOHUO_REPLY_PATH_PATTERN.test(url.pathname) ||
              !matchesYaohuoParameter(url.searchParams, 'id', topicId) ||
              !matchesYaohuoParameter(url.searchParams, 'classid', classId, true) ||
              !matchesYaohuoParameter(url.searchParams, 'reply', floor) ||
              !matchesYaohuoParameter(url.searchParams, 'touserid', authorId) ||
              (url.searchParams.get('action') && url.searchParams.get('action')?.toLowerCase() !== 'go')
            )
              return [];
            url.searchParams.delete('sid');
            return [`${url.pathname}${url.search}`];
          } catch {
            return [];
          }
        });
      const paths = [...new Set(links)];
      if (paths.length !== 1) throw new Error('无法确认妖火定向回复楼层或用户');
      const directed = await readForm(paths[0]!);
      referer = requireYaohuoRequestUrl(directed.responseUrl || paths[0]!);
      const formLocation = new URL(referer);
      if (
        !YAOHUO_REPLY_PATH_PATTERN.test(formLocation.pathname) ||
        !matchesYaohuoParameter(formLocation.searchParams, 'id', topicId, true) ||
        !matchesYaohuoParameter(formLocation.searchParams, 'classid', classId, true) ||
        !matchesYaohuoParameter(formLocation.searchParams, 'reply', floor, true) ||
        !matchesYaohuoParameter(formLocation.searchParams, 'touserid', authorId, true)
      )
        throw new Error('妖火定向回复表单的目标已变化');
      formRoot = parseHtml(directed.html);
      form = yaohuoReplyForm(formRoot, topicId, referer, { floor, authorId });
      if (form?.fields.get('classid') !== classId) throw new Error('妖火定向回复表单的版块已变化');
    }
    const token = form?.fields.get('__CSRFToken')?.trim();
    if (trace)
      markDiagnosticStage(trace, 'credential', {
        source: 'yaohuo',
        hasReplyForm: Boolean(form),
        hasCsrfToken: Boolean(token),
        isSameOrigin
      });
    if (hasYaohuoRequiresCaptchaScript(formRoot)) {
      throw actionLoginError('verification');
    }
    if (!form || !token || !isSameOrigin) {
      throw new Error('无法读取妖火回复验证信息，请刷新后重试');
    }
    const fields = form.fields;
    const notifications = body.getAll('sendmsg');
    if (notifications.length && (!form.canNotifyTopicAuthor || notifications.length !== 1 || notifications[0] !== '1'))
      throw new Error('无法确认原站的楼主通知选项，请刷新后重试');
    fields.delete('sendmsg');
    for (const [key, value] of body) {
      if (key === 'sid' || key === 'sendmsg2') continue;
      if (!fields.has(key) || key === 'content' || key === 'face') fields.set(key, value);
    }
    request = {
      ...request,
      path: `${form.action.pathname}${form.action.search}`,
      body: fields.toString(),
      headers: { ...request.headers, referer }
    };
  } else if (isVote) {
    const body = new URLSearchParams(request.body);
    const topicId = body.get('id') || '';
    if (!/^[1-9]\d*$/.test(topicId)) throw new Error('帖子 id 不正确');
    const formPath = `/bbs-${topicId}.html`;
    const formUrl = `${YAOHUO_BASE_URL}${formPath}`;
    const formResponse = await fetchYaohuoActionHtml({
      request: { path: formPath, method: 'GET', headers: { 'cache-control': 'no-store' } },
      path: formPath,
      fetcher,
      signal,
      timeoutMs,
      cache: 'no-store'
    });
    const voteIds = body.getAll('vid');
    const root = parseHtml(formResponse.html);
    if (root.querySelector('body')?.getAttribute('data-has-voted') === 'true')
      throw new Error('无法读取妖火投票验证信息，请刷新后重试');
    const contexts = root
      .querySelectorAll('.vote-container')
      .filter((container) => !container.closest('.bbscontent, .recontent, .list-reply, .line1, .line2, blockquote'))
      .map((container) => {
        try {
          const url = new URL(container.getAttribute('data-vote-url') || '', formUrl);
          const token = container.getAttribute('data-vote-csrf')?.trim();
          if (
            !isYaohuoRequestUrl(url.href) ||
            !YAOHUO_VOTE_PATH_PATTERN.test(url.pathname) ||
            url.search ||
            url.hash ||
            !token
          )
            return null;
          const buttons = container
            .querySelectorAll('.vote-button')
            .filter((button) => voteIds.includes(button.getAttribute('data-vid') || ''));
          const first = buttons[0];
          if (
            !first ||
            buttons.length !== voteIds.length ||
            voteIds.some((id) => buttons.filter((button) => button.getAttribute('data-vid') === id).length !== 1)
          )
            return null;
          const fields = {
            classid: first.getAttribute('data-classid') || '',
            vpage: first.getAttribute('data-vpage') || '',
            lpage: first.getAttribute('data-lpage') || ''
          };
          if (
            buttons.some(
              (button) =>
                button.hasAttribute('disabled') ||
                button.getAttribute('data-id') !== topicId ||
                button.getAttribute('data-siteid') !== body.get('siteid') ||
                !/^[1-9]\d*$/.test(fields.classid) ||
                Boolean(body.get('classid') && fields.classid !== body.get('classid')) ||
                Object.entries(fields).some(([name, value]) => (button.getAttribute(`data-${name}`) || '') !== value)
            )
          )
            return null;
          return { path: url.pathname, token, fields };
        } catch {
          return null;
        }
      })
      .filter((context) => context !== null);
    const context = contexts.length === 1 ? contexts[0] : undefined;
    const isSameOrigin = !formResponse.responseUrl || isYaohuoRequestUrl(formResponse.responseUrl);
    if (trace)
      markDiagnosticStage(trace, 'credential', {
        source: 'yaohuo',
        hasCsrfToken: Boolean(context?.token),
        isSameOrigin
      });
    if (!context || !isSameOrigin) throw new Error('无法读取妖火投票验证信息，请刷新后重试');
    body.set('__CSRFToken', context.token);
    Object.entries(context.fields).forEach(([name, value]) => body.set(name, value));
    request = {
      ...request,
      path: context.path,
      body: body.toString(),
      headers: { ...request.headers, referer: formUrl }
    };
  } else if (isFavorite) {
    const favoriteParams = request.method === 'POST' ? new URLSearchParams(request.body) : requestUrl.searchParams;
    const id = favoriteParams.get('id') || '';
    const classId = favoriteParams.get('classid') || '';
    if (!/^[1-9]\d*$/.test(id) || !classId) throw new Error('原站未确认妖火收藏目标');
    const path = `/bbs-${id}.html`;
    const topic = await fetchYaohuoActionHtml({
      request: { path, method: 'GET', headers: { 'cache-control': 'no-store' } },
      path,
      fetcher,
      signal,
      timeoutMs,
      cache: 'no-store'
    });
    const url = topic.responseUrl || `${YAOHUO_BASE_URL}${path}`;
    const isSameOrigin = !topic.responseUrl || isYaohuoRequestUrl(topic.responseUrl);
    const parsedTopic = parseYaohuoTopicHtml(topic.html, { id, url });
    if (extractYaohuoTopicParts(url).id !== id || parsedTopic.categoryId !== classId)
      throw new Error('原站未确认妖火收藏目标或版块，请刷新主题后重试');
    favoriteTopicTitle = parsedTopic.title;
    const favForm = yaohuoFavoriteForm(parseHtml(topic.html), id, classId, url);
    const token = favForm?.fields.get('__CSRFToken')?.trim();
    if (trace)
      markDiagnosticStage(trace, 'credential', {
        source: 'yaohuo',
        hasCsrfToken: Boolean(token),
        isSameOrigin
      });
    if (!favForm || !token || !isSameOrigin) {
      throw new Error('无法读取妖火收藏验证信息，请刷新后重试');
    }
    const actionUrl = new URL(favForm.action.href);
    actionUrl.searchParams.set('format', 'json');
    request = {
      ...request,
      method: 'POST',
      path: `${actionUrl.pathname}${actionUrl.search}`,
      body: favForm.fields.toString(),
      headers: {
        ...request.headers,
        accept: 'application/json',
        'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
        referer: url
      }
    };
  } else if (isFavoriteDeleteRequest(request)) {
    const tokenPath = '/bbs/favlist.aspx?action=csrftoken&siteid=1000';
    const tokenResponse = await fetchYaohuoActionHtml({
      request: { path: tokenPath, method: 'GET', headers: { accept: 'application/json', 'cache-control': 'no-store' } },
      path: tokenPath,
      fetcher,
      signal,
      timeoutMs,
      cache: 'no-store'
    });
    const isSameOrigin = !tokenResponse.responseUrl || isFavoriteSuccessUrl(tokenResponse.responseUrl);
    let token = '';
    try {
      const data: unknown = JSON.parse(tokenResponse.html);
      if (
        data &&
        typeof data === 'object' &&
        'success' in data &&
        data.success === true &&
        'token' in data &&
        typeof data.token === 'string'
      ) {
        token = data.token.trim();
      }
    } catch {
      token = '';
    }
    if (trace)
      markDiagnosticStage(trace, 'credential', { source: 'yaohuo', hasCsrfToken: Boolean(token), isSameOrigin });
    if (!token || !isSameOrigin) throw new Error('无法读取妖火收藏验证信息，请刷新后重试');
    const body = new URLSearchParams(request.body);
    body.set('__CSRFToken', token);
    request = { ...request, body: body.toString() };
  }
  let { html, responseUrl, contentType } = await fetchYaohuoActionHtml({
    request,
    fetcher: directDeleteCommit ? deleteReplyCommitFetcher : fetcher,
    path: request.path,
    signal,
    timeoutMs
  });

  if (isReplyDelete && !directDeleteCommit) {
    const confirmation = deleteConfirmationRequest(html, requestUrl, responseUrl, request);
    if (confirmation) {
      ({ html, responseUrl, contentType } = await fetchYaohuoActionHtml({
        request: confirmation,
        fetcher: deleteReplyCommitFetcher,
        path: confirmation.path,
        signal,
        timeoutMs
      }));
    } else {
      const tip = yaohuoReceiptTip(parseHtml(html));
      if (tip) assertYaohuoActionSuccess(elementText(tip), true);
      return { status: 'unknown', message: YAOHUO_ACTION_UNKNOWN_MESSAGE };
    }
  }

  if (isFavoriteDeleteRequest(request)) {
    if (responseUrl && !isFavoriteSuccessUrl(responseUrl))
      return { status: 'unknown', message: YAOHUO_ACTION_UNKNOWN_MESSAGE };
    return { status: 'confirmed', message: favoriteDeleteMessage(html) };
  }

  if (request.method === 'POST' && YAOHUO_MESSAGE_REPLY_PATH_PATTERN.test(requestUrl.pathname)) {
    if (responseUrl) {
      const resultUrl = new URL(responseUrl);
      if (!isYaohuoRequestUrl(resultUrl.href) || !YAOHUO_MESSAGE_REPLY_PATH_PATTERN.test(resultUrl.pathname))
        return { status: 'unknown', message: YAOHUO_ACTION_UNKNOWN_MESSAGE };
    }
    return messageReplyResult(html, new URLSearchParams(request.body).get('ajax') === '1');
  }

  if (isFavorite) {
    const expectedTopicId =
      new URLSearchParams(request.body).get('id') ||
      new URL(request.path, YAOHUO_BASE_URL).searchParams.get('id') ||
      '';
    if (responseUrl && !isFavoriteSuccessUrl(responseUrl)) {
      const resultUrl = new URL(responseUrl);
      if (
        !isYaohuoRequestUrl(resultUrl.href) ||
        !YAOHUO_FAVORITE_ENTRY_PATH_PATTERN.test(resultUrl.pathname) ||
        (resultUrl.searchParams.has('id') && resultUrl.searchParams.get('id') !== expectedTopicId)
      )
        return { status: 'unknown', message: YAOHUO_ACTION_UNKNOWN_MESSAGE };
    }
    const jsonReceipt = favoriteJsonResult(html, contentType);
    if (jsonReceipt) {
      if (jsonReceipt.status === 'confirmed' && !jsonReceipt.favoriteId) {
        const reconciledId = await reconcileYaohuoFavoriteId({
          id: expectedTopicId,
          title: favoriteTopicTitle,
          fetcher,
          signal,
          timeoutMs
        });
        if (reconciledId) return { ...jsonReceipt, favoriteId: reconciledId };
        return { status: 'unknown', message: YAOHUO_ACTION_UNKNOWN_MESSAGE };
      }
      return jsonReceipt;
    }
    actionMessage(html);
    if (isFavoriteSuccessUrl(responseUrl)) {
      const favoriteId = parseYaohuoFavoriteRecordId(html, expectedTopicId);
      if (favoriteId) {
        return { status: 'confirmed', message: '收藏成功', favoriteId };
      }
    }
    return { status: 'unknown', message: YAOHUO_ACTION_UNKNOWN_MESSAGE };
  }

  if (responseUrl) {
    const resultUrl = new URL(responseUrl);
    if (!isYaohuoRequestUrl(resultUrl.href) || resultUrl.pathname.toLowerCase() !== requestUrl.pathname.toLowerCase())
      return { status: 'unknown', message: YAOHUO_ACTION_UNKNOWN_MESSAGE };
    const id = new URLSearchParams(request.body).get('id') ?? requestUrl.searchParams.get('id');
    if (resultUrl.searchParams.has('id') && resultUrl.searchParams.get('id') !== id)
      return { status: 'unknown', message: YAOHUO_ACTION_UNKNOWN_MESSAGE };
  }
  if (isReply) {
    const jsonReceipt = replyJsonResult(html, contentType);
    if (jsonReceipt) return jsonReceipt;
  }
  return actionMessage(html, isReply ? 'reply' : isReplyDelete ? 'delete' : isVote ? 'vote' : undefined);
}
