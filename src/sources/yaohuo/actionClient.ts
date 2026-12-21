import { YAOHUO_REPLY_DELETE_PATH, type YaohuoActionRequest } from './actionRequest';
import { resolveWebViewUserAgent } from '@/platform/android/resolveWebViewUserAgent';
import {
  fetchWithTimeout,
  withSingleShotRequest,
  withUploadTransport,
  type Fetcher,
  type RequestOptions
} from '@/platform/network/request';
import { elementText, isRecord, parseHtml, textContentFromHtml } from '@/domain/forum/html';
import type { ReplyWriteReceipt } from '@/domain/forum/replyReceipt';
import {
  parseYaohuoFavoriteRecordId,
  yaohuoReplyDeletionBody,
  yaohuoTopicCategoryId,
  yaohuoTopicHeader
} from './topicParser';
import { getYaohuoFavoriteState } from './reader';
import { yaohuoCount } from './normalization';
import {
  checkYaohuoChallenge,
  ensureYaohuoHtmlLoggedIn,
  yaohuoLoginRequiredError,
  yaohuoLoginRequirementReason
} from './sessionParser';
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
  | {
      status: 'confirmed';
      message: string;
      favoriteId?: number;
      replyReceipt?: Extract<ReplyWriteReceipt, { kind: 'confirmed' | 'enqueued' }>;
    }
  | { status: 'unknown'; message: string };

type ActionAccess = { fetcher: Fetcher; signal?: AbortSignal; timeoutMs?: number };

function actionLoginError(reason: 'expired' | 'verification') {
  return Object.assign(yaohuoLoginRequiredError(reason), { serverRejected: reason === 'expired' });
}

function actionMessage(html: string, action?: 'reply' | 'vote'): YaohuoActionResult {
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
    action === 'reply' ? YAOHUO_ACTION_SUCCESS_PATTERN : action === 'vote' ? YAOHUO_VOTE_SUCCESS_PATTERN : undefined;
  if (!successPattern?.test(text) || (action !== 'reply' && !tip)) {
    return { status: 'unknown', message: tip && text.length <= 80 ? text : YAOHUO_ACTION_UNKNOWN_MESSAGE };
  }
  return {
    status: 'confirmed',
    message: text.length > 80 ? '操作已提交' : text,
    ...(action === 'reply' ? { replyReceipt: { kind: 'confirmed' as const } } : {})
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

function replyDeletionResult(
  response: Awaited<ReturnType<typeof fetchYaohuoActionHtml>>,
  trace?: DiagnosticTrace
): YaohuoActionResult {
  const isJson = response.contentType.split(';')[0]?.trim().toLowerCase() === 'application/json';
  const data = isJson ? actionJson(response.html) : null;
  if (trace)
    markDiagnosticStage(trace, 'parse', {
      source: 'yaohuo',
      status: response.status,
      isJson,
      serverConfirmed: data?.ok === true,
      serverRejected: data?.ok === false
    });
  if (typeof data?.ok !== 'boolean') return { status: 'unknown', message: YAOHUO_ACTION_UNKNOWN_MESSAGE };
  if (data.ok) return { status: 'confirmed', message: '回复已删除' };
  if (data.code === 'NEED_LOGIN') throw actionLoginError('expired');
  const message = typeof data.message === 'string' ? data.message.trim() : '';
  const fallback = data.code === 'CSRF_EXPIRED' ? '删除验证已过期，请刷新原帖后重试' : '删除失败，请稍后重试';
  throw Object.assign(new Error(message || fallback), { serverRejected: true });
}

function actionJson(text: string) {
  try {
    const data: unknown = JSON.parse(text);
    return isRecord(data) ? data : null;
  } catch {
    return null;
  }
}

function quickReplyTarget(reply: unknown) {
  if (!isRecord(reply)) return;
  const { id, floor, anchorId } = reply;
  if (
    typeof id !== 'number' ||
    !Number.isSafeInteger(id) ||
    id < 1 ||
    typeof floor !== 'number' ||
    !Number.isSafeInteger(floor) ||
    floor < 1 ||
    anchorId !== `floor-${floor}`
  )
    return;
  return { commentId: id, floor };
}

function quickReplyResult(
  text: string,
  contentType: string,
  status: number,
  trace?: DiagnosticTrace
): YaohuoActionResult {
  const isJson = contentType.toLowerCase().includes('application/json') || text.trimStart().startsWith('{');
  const data = isJson ? actionJson(text) : null;
  const code = typeof data?.status === 'string' ? data.status.trim() : '';
  const ok = data?.ok;
  const target = data?.displayMode === 'reply' ? quickReplyTarget(data.reply) : undefined;
  const pending = data?.displayMode === 'moderating';
  const legacy = !isJson ? actionMessage(text, 'reply') : undefined;
  const httpOk = status >= 200 && status < 300;
  const confirmed =
    httpOk &&
    (legacy?.status === 'confirmed' || (ok === true && code === 'OK' && (data?.displayMode === 'reply' || pending)));
  const rejected = ok === false && !!code && code !== 'OK';
  if (trace)
    markDiagnosticStage(trace, 'parse', {
      source: 'yaohuo',
      status,
      isJson,
      replyCode: code === 'OK' || code === 'CSRFERR' || code === 'NEED_LOGIN' ? code : code ? 'other' : undefined,
      hasReplyFloor: !!target,
      receiptStatus: confirmed ? (pending ? 'enqueued' : 'posted') : rejected ? 'rejected' : 'unknown'
    });
  if (!httpOk && !rejected) {
    // A conflicting success receipt must still require reconciliation before resending.
    throw Object.assign(new Error(`妖火请求失败：HTTP ${status}`), { serverRejected: ok !== true && code !== 'OK' });
  }
  if (legacy) return legacy;
  if (!confirmed && !rejected) return { status: 'unknown', message: YAOHUO_ACTION_UNKNOWN_MESSAGE };
  if (code === 'NEED_LOGIN') throw actionLoginError('expired');
  const message = typeof data?.message === 'string' ? data.message.trim() : '';
  if (rejected) {
    const fallback = code === 'CSRFERR' ? '页面已过期，请刷新后重试' : '回复失败';
    throw Object.assign(new Error(message || fallback), { serverRejected: true });
  }
  if (pending) {
    const notice = '回复已提交，正在等待审核';
    return { status: 'confirmed', message: notice, replyReceipt: { kind: 'enqueued', message: notice } };
  }
  return { status: 'confirmed', message: message || '回复成功', replyReceipt: { kind: 'confirmed', target } };
}

function actionJsonResult(
  action: 'fileReply' | 'favorite',
  text: string,
  contentType: string
): YaohuoActionResult | null {
  if (!contentType.toLowerCase().includes('application/json') && !text.trimStart().startsWith('{')) return null;
  const record = actionJson(text);
  if (typeof record?.ok !== 'boolean') return null;
  const rawCode = action === 'favorite' ? record.code : record.status;
  const code = typeof rawCode === 'string' ? rawCode.trim().toUpperCase() : '';
  const message = typeof record.message === 'string' ? record.message.trim() : '';
  if (code === 'NEED_LOGIN') throw actionLoginError('expired');
  if (action === 'fileReply') {
    if (record.ok === true)
      return { status: 'confirmed', message: message || '评论成功', replyReceipt: { kind: 'confirmed' } };
    throw Object.assign(new Error(message || '回复失败'), { serverRejected: true });
  }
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

function isFavoriteEntryRequest(request: YaohuoActionRequest, url: URL) {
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
}: ActionAccess & { id: string; title: string }) {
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
    const page = await readUncachedActionPage('/bbs/favlist.aspx?siteid=1000', { fetcher, signal, timeoutMs });
    if (page.responseUrl && !isFavoriteSuccessUrl(page.responseUrl)) return undefined;
    return parseYaohuoFavoriteRecordId(page.html, id);
  } catch (error) {
    if (signal?.aborted) throw error;
    return undefined;
  }
}

function isFavoriteDeleteRequest(request: YaohuoActionRequest, url: URL) {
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

function readUncachedActionPage(path: string, access: ActionAccess, headers: Record<string, string> = {}) {
  return fetchYaohuoActionHtml({
    ...access,
    request: { path, method: 'GET', headers: { ...headers, 'cache-control': 'no-store' } },
    cache: 'no-store'
  });
}

async function fetchYaohuoActionHtml({
  request,
  fetcher,
  signal,
  timeoutMs,
  cache,
  multipart
}: ActionAccess & {
  request: YaohuoActionRequest;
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
  const url = `${YAOHUO_BASE_URL}${request.path}`;
  // A reply deletion can charge the account. Never follow a fallback link or resend the POST.
  const transport = request.replyDeletion
    ? withSingleShotRequest({ ...init, redirect: 'manual' })
    : multipart
      ? withUploadTransport(init, {})
      : init;
  const response = await fetchWithTimeout(url, transport, { fetcher, signal, timeoutMs });
  const html = await response.text();
  checkYaohuoChallenge(response, html);
  const responseUrl = response.url || '';
  const contentType = response.headers.get('content-type') || '';

  if ((multipart || request.replyDeletion) && response.status >= 300 && response.status < 400) {
    // A held redirect can request login without proving whether the write was applied.
    if (isYaohuoLoginRedirect(response, url)) throw yaohuoLoginRequiredError();
    return { html: '', responseUrl, contentType, status: response.status };
  }
  // The JSON reply includes user-authored HTML. Only the envelope can signal NEED_LOGIN.
  const isQuickReply = request.method === 'POST' && YAOHUO_REPLY_PATH_PATTERN.test(new URL(url).pathname);
  const isReplyJson =
    (isQuickReply || (request.method === 'POST' && request.path === YAOHUO_REPLY_DELETE_PATH)) &&
    html.trimStart().startsWith('{');
  const loginReason = isReplyJson ? undefined : yaohuoLoginRequirementReason(html, responseUrl);
  if (loginReason) {
    throw actionLoginError(loginReason);
  }
  // QuickReplyAjax.js reads the site's JSON rejection even when the POST returns 403.
  const forbiddenReply =
    isQuickReply &&
    response.status === 403 &&
    (!responseUrl || responseUrl === url) &&
    contentType.split(';')[0]?.trim().toLowerCase() === 'application/json';
  if (!response.ok && !forbiddenReply) {
    throw new Error(`妖火请求失败：HTTP ${response.status}`);
  }
  return { html, responseUrl, contentType, status: response.status };
}

export async function runYaohuoAction({
  request,
  fetcher = fetch,
  signal,
  timeoutMs,
  trace
}: RequestOptions & {
  request: YaohuoActionRequest;
  trace?: DiagnosticTrace;
}): Promise<YaohuoActionResult> {
  const requestUrl = new URL(request.path, YAOHUO_BASE_URL);
  const access = { fetcher, signal, timeoutMs };
  if (YAOHUO_REPLY_DELETE_PATH_PATTERN.test(requestUrl.pathname) || request.replyDeletion) {
    const target = request.replyDeletion;
    if (!target || request.method !== 'POST' || request.path !== YAOHUO_REPLY_DELETE_PATH)
      throw new Error('妖火删除目标不正确');
    const { topicId, classId, floor } = target;
    const query = new URLSearchParams({ id: topicId, classid: classId, tofloor: String(floor) });
    const path = `/bbs/book_re.aspx?${query}`;
    const page = await readUncachedActionPage(path, access);
    const location = new URL(requireYaohuoRequestUrl(page.responseUrl || path));
    if (
      !YAOHUO_REPLY_PATH_PATTERN.test(location.pathname) ||
      !matchesYaohuoParameter(location.searchParams, 'id', topicId) ||
      !matchesYaohuoParameter(location.searchParams, 'classid', classId, true) ||
      !matchesYaohuoParameter(location.searchParams, 'tofloor', String(floor), true)
    )
      throw new Error('妖火目标楼层已变化，请刷新后重试');
    const root = parseHtml(page.html);
    if (hasYaohuoRequiresCaptchaScript(root)) throw actionLoginError('verification');
    const referer = YAOHUO_BASE_URL + path;
    const body = yaohuoReplyDeletionBody(root, referer, target);
    const response = await fetchYaohuoActionHtml({
      ...access,
      request: { ...request, body, headers: { ...request.headers, referer } }
    });
    if (response.responseUrl && response.responseUrl !== requestUrl.href)
      return { status: 'unknown', message: YAOHUO_ACTION_UNKNOWN_MESSAGE };
    return replyDeletionResult(response, trace);
  }
  const readForm = (path: string) =>
    fetchYaohuoActionHtml({
      ...access,
      request: {
        path,
        method: 'GET',
        // The native cookie handler pairs the uncached topic form with its new session before POST.
        headers: {
          'cache-control': 'no-cache, no-store',
          'user-agent': new Headers(request.headers).get('user-agent') || ''
        }
      }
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
      ...access,
      request: { ...request, path: YAOHUO_FILE_REPLY_PATH, headers: { ...request.headers, referer } },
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
    return actionJsonResult('fileReply', html, contentType) ?? actionMessage(html, 'reply');
  }
  const isReply = request.method === 'POST' && YAOHUO_REPLY_PATH_PATTERN.test(requestUrl.pathname);
  const isVote = request.method === 'POST' && YAOHUO_VOTE_PATH_PATTERN.test(requestUrl.pathname);
  const isFavorite = isFavoriteEntryRequest(request, requestUrl);
  const isFavoriteDelete = isFavoriteDeleteRequest(request, requestUrl);
  let favoriteTopicTitle = '';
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
    const siteId = body.get('siteid');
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
    if (
      !form ||
      !token ||
      !isSameOrigin ||
      !classId ||
      !siteId ||
      !matchesYaohuoParameter(form.fields, 'siteid', siteId, true) ||
      !matchesYaohuoParameter(form.action.searchParams, 'siteid', siteId, true)
    ) {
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
    // QuickReplyAjax.js builds its query from the form, independently of the HTML submit URL.
    const query = new URLSearchParams({ format: 'json', siteid: siteId, classid: classId, id: topicId });
    request = {
      ...request,
      path: `${form.action.pathname}?${query}`,
      body: fields.toString(),
      headers: { ...request.headers, referer }
    };
  } else if (isVote) {
    const body = new URLSearchParams(request.body);
    const topicId = body.get('id') || '';
    if (!/^[1-9]\d*$/.test(topicId)) throw new Error('帖子 id 不正确');
    const formPath = `/bbs-${topicId}.html`;
    const formUrl = `${YAOHUO_BASE_URL}${formPath}`;
    const formResponse = await readUncachedActionPage(formPath, access);
    const voteIds = body.getAll('vid');
    const selected = new Set(voteIds);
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
          const found = new Set<string>();
          const buttons = [];
          for (const button of container.querySelectorAll('.vote-button')) {
            const id = button.getAttribute('data-vid') || '';
            if (!selected.has(id)) continue;
            if (found.has(id)) return null;
            found.add(id);
            buttons.push(button);
          }
          const first = buttons[0];
          if (!first || buttons.length !== voteIds.length) return null;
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
    const topic = await readUncachedActionPage(path, access);
    const url = topic.responseUrl || `${YAOHUO_BASE_URL}${path}`;
    const isSameOrigin = !topic.responseUrl || isYaohuoRequestUrl(topic.responseUrl);
    ensureYaohuoHtmlLoggedIn(topic.html, url);
    const root = parseHtml(topic.html);
    if (extractYaohuoTopicParts(url).id !== id || yaohuoTopicCategoryId(root, id, url) !== classId)
      throw new Error('原站未确认妖火收藏目标或版块，请刷新主题后重试');
    favoriteTopicTitle = yaohuoTopicHeader(root).title;
    const favForm = yaohuoFavoriteForm(root, id, classId, url);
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
  } else if (isFavoriteDelete) {
    const tokenPath = '/bbs/favlist.aspx?action=csrftoken&siteid=1000';
    const tokenResponse = await readUncachedActionPage(tokenPath, access, { accept: 'application/json' });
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
  const { html, responseUrl, contentType, status } = await fetchYaohuoActionHtml({ ...access, request });

  if (isFavoriteDelete) {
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
    const jsonReceipt = actionJsonResult('favorite', html, contentType);
    if (jsonReceipt) {
      if (jsonReceipt.status === 'confirmed' && !jsonReceipt.favoriteId) {
        const reconciledId = await reconcileYaohuoFavoriteId({
          ...access,
          id: expectedTopicId,
          title: favoriteTopicTitle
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
  if (isReply) return quickReplyResult(html, contentType, status, trace);
  return actionMessage(html, isVote ? 'vote' : undefined);
}
