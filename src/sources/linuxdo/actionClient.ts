import {
  fetchWithTimeout,
  isDefinitiveHttpRejection,
  withUploadTransport,
  type Fetcher,
  type RequestOptions,
  type UploadProgressEvent
} from '@/platform/network/request';
import { unauthorizedResponse } from '@/sources/forumAuthorization';
import { isRecord } from '@/domain/shared/record';
import { positiveInteger } from '@/domain/forum/numericValues';
import { assertUploadResponseOrigin } from '@/platform/network/uploadOutcome';
import { withBrowserFetchIntent, type BrowserFetchIntent } from '@/platform/network/browserFetchIntent';
import {
  buildDiscourseActionRequest,
  discourseActionResponseMessage,
  discourseCreatedReplyId,
  discourseWriteEvidence,
  type DiscourseAction,
  type DiscourseActionRequest
} from '@/sources/discourse/actionRequest';
import {
  discourseCreatedOpeningPost,
  discourseLikeReceipt,
  discoursePostFields,
  discourseVoteReceipt,
  isEditableDiscourseReply
} from '@/sources/discourse/model';
import { linuxDoBoostFromData } from './boosts';
import {
  LinuxDoCloudflareError,
  cloudflareChallengeDiagnostics,
  responseRetryAfterMs
} from '@/platform/network/cloudflareChallenge';
import { diagnosticUserAgentHash } from '@/platform/android/userAgent';
import { resolveWebViewUserAgent } from '@/platform/android/resolveWebViewUserAgent';
import {
  diagnosticRequestFields,
  diagnosticTraceForRequest,
  markDiagnosticStage,
  withDiagnosticFetcher
} from '@/platform/diagnostics/diagnostics';
import { diagnosticRef, type DiagnosticFields, type DiagnosticTrace } from '@/platform/diagnostics/diagnosticPolicy';
import { assertLinuxDoCurrentSession, LINUXDO_BASE_URL, linuxDoRequestError } from './protocol';

export class LinuxDoActionProtocolError extends Error {}

const LINUXDO_ACTION_HEADERS = {
  Accept: 'application/json,text/plain,*/*',
  'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
  Origin: LINUXDO_BASE_URL,
  Referer: `${LINUXDO_BASE_URL}/latest`,
  'X-Requested-With': 'XMLHttpRequest'
};

function linuxDoLoginRequiredError(serverRejected: boolean) {
  const error = new Error('linux.do 登录已失效，请重新登录');
  Object.assign(error, {
    source: 'linuxdo',
    status: 401,
    serverRejected,
    loginRequired: true
  });
  return error;
}

export function isLinuxDoActionRejection(error: unknown) {
  return (
    isRecord(error) &&
    (typeof error.serverRejected === 'boolean' ? error.serverRejected : isDefinitiveHttpRejection(error.status))
  );
}

export type LinuxDoInteraction =
  | Extract<
      DiscourseAction,
      { type: 'set-like' | 'toggle-reaction' | 'create-boost' | 'delete-boost' | 'set-bookmark' }
    >
  | (Extract<DiscourseAction, { type: 'vote' }> & { pollId?: string });

function interactionReceipt(action: LinuxDoInteraction, body: unknown, status: number) {
  const { type } = action;
  switch (type) {
    case 'create-boost': {
      const created = linuxDoBoostFromData(body);
      if (created) return { type, created };
      return;
    }
    case 'delete-boost':
      // BoostsController#destroy acknowledges deletion with HTTP 204.
      return status === 204 ? { type, boostId: action.boostId } : undefined;
    case 'set-like': {
      const patch = discourseLikeReceipt(body, Number(action.postId), action.active, status);
      if (patch) return { type, patch };
      return;
    }
    case 'toggle-reaction': {
      const post = discoursePostFields(body);
      if (!post || post.commentId !== Number(action.postId) || !('currentUserReaction' in post)) return;
      return {
        type,
        patch: {
          currentUserReaction: post.currentUserReaction,
          reactionSummary: post.reactionSummary || [],
          likeCount: post.likeCount,
          liked: post.liked,
          canLike: post.canLike
        }
      };
    }
    case 'vote': {
      const poll = discourseVoteReceipt(body, { ...action, postId: String(action.postId) });
      if (poll) return { type, poll };
      return;
    }
    case 'set-bookmark': {
      if (!isRecord(body)) return;
      if (!action.active)
        return body.success === 'OK' || body.success === true ? { type, bookmarkId: undefined } : undefined;
      const bookmarkId =
        positiveInteger(body.id) ??
        positiveInteger(body.bookmark_id) ??
        (isRecord(body.bookmark) ? positiveInteger(body.bookmark.id) : undefined);
      if (bookmarkId !== undefined) return { type, bookmarkId };
      return;
    }
  }
}

export type LinuxDoInteractionReceipt = NonNullable<ReturnType<typeof interactionReceipt>>;

export async function runLinuxDoInteraction(
  action: LinuxDoInteraction,
  transport: Omit<LinuxDoActionOptions, 'request' | 'openingPostEdit'>
) {
  const { data, status } = await sendLinuxDoAction({
    ...transport,
    request: buildDiscourseActionRequest(action),
    interaction: action
  });
  const receipt = interactionReceipt(action, data, status);
  const evidence = discourseWriteEvidence(data, receipt ? 'applied' : undefined);
  if (receipt && evidence === 'success') return receipt;
  if (evidence === 'rejected' && isRecord(data))
    return { type: 'rejected', message: discourseActionResponseMessage(data, '原站拒绝了这次操作') } as const;
  return { type: 'unconfirmed' } as const;
}

type LinuxDoReceiptChecks = {
  openingPostEdit?: {
    checksOriginal: boolean;
    evidence: (data: unknown) => ReturnType<typeof discourseWriteEvidence>;
  };
  interaction?: LinuxDoInteraction;
};

function assessLinuxDoRejection(
  data: Record<string, unknown> | unknown[],
  status: number,
  request?: DiscourseActionRequest,
  { openingPostEdit, interaction }: LinuxDoReceiptChecks = {}
) {
  const payload = Array.isArray(data) ? { errors: data.filter((value) => typeof value === 'string') } : data;
  const created = request?.replyTopicId
    ? discourseCreatedReplyId(payload, request.replyTopicId)
    : request?.method === 'POST' && request.path === '/posts' && discourseCreatedOpeningPost(payload);
  const evidence =
    openingPostEdit?.evidence(payload) ??
    discourseWriteEvidence(
      payload,
      created || (interaction && interactionReceipt(interaction, data, status)) ? 'applied' : undefined
    );
  const contradictory = evidence === 'success' || evidence === 'unknown';
  const editConflict =
    !contradictory &&
    status === 409 &&
    ((typeof payload.error_type === 'string' && /^(?:post_)?edit(?:ing)?_conflict$/.test(payload.error_type)) ||
      // PostsController#update and TopicsController#update return one localized conflict message in errors.
      (openingPostEdit?.checksOriginal === true &&
        isRecord(data) &&
        Object.keys(data).length === 1 &&
        Array.isArray(data.errors) &&
        data.errors.length === 1 &&
        typeof data.errors[0] === 'string' &&
        Boolean(data.errors[0].trim())));
  return {
    payload,
    editConflict,
    serverRejected:
      !contradictory &&
      (isDefinitiveHttpRejection(status) || (status >= 400 && status < 500 && evidence === 'rejected') || editConflict)
  };
}

function linuxDoActionError(
  data: Record<string, unknown> | unknown[],
  response: Response,
  request?: DiscourseActionRequest,
  checks?: LinuxDoReceiptChecks
) {
  const { status } = response;
  const { payload, serverRejected, editConflict } = assessLinuxDoRejection(data, status, request, checks);
  if (status === 401) return linuxDoLoginRequiredError(serverRejected);
  const message = discourseActionResponseMessage(payload, `linux.do 请求失败：HTTP ${status}`);
  const error = linuxDoRequestError(message, status, payload);
  Object.assign(error, { serverRejected, ...(editConflict ? { editConflict: true } : {}) });
  if (status === 429) {
    Object.assign(error, { safeToRetry: true, retryAfterMs: responseRetryAfterMs(response.headers) ?? 0 });
  }
  return error;
}

async function readJsonResponse(
  response: Response,
  diagnostics?: { trace: DiagnosticTrace; fields: DiagnosticFields },
  currentSession = false,
  postDeletion = false
) {
  const text = await response.text();
  if (diagnostics) {
    markDiagnosticStage(diagnostics.trace, 'parse', {
      ...diagnostics.fields,
      state: 'body-ready',
      status: response.status,
      isBodyEmpty: text.length === 0,
      // Size of the consumed UTF-8 text, independent of Content-Length and transfer compression.
      byteCount: new TextEncoder().encode(text).byteLength
    });
  }
  const challenge = cloudflareChallengeDiagnostics(response, text);
  if (challenge) {
    if (diagnostics) markDiagnosticStage(diagnostics.trace, 'guard', { ...diagnostics.fields, ...challenge });
    throw Object.assign(new LinuxDoCloudflareError(), challenge);
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    // Logout markers and HTTP errors can arrive without a JSON body.
  }
  if (currentSession) assertLinuxDoCurrentSession(response, text, data);
  if (Array.isArray(data) || isRecord(data)) return data;
  if (postDeletion && !text && (response.status === 200 || response.status === 204)) return { success: 'OK' };
  if (!text || !response.ok) return {};
  throw new LinuxDoActionProtocolError('linux.do 返回内容格式不正确');
}

export async function getLinuxDoCsrfToken({
  fetcher,
  signal,
  timeoutMs,
  userAgent,
  browserFetchIntent = { owner: 'write', priority: 'write' }
}: {
  fetcher: Fetcher;
  signal?: AbortSignal;
  timeoutMs?: number;
  userAgent?: string;
  browserFetchIntent?: BrowserFetchIntent;
}) {
  const response = await fetchWithTimeout(
    `${LINUXDO_BASE_URL}/session/csrf`,
    withBrowserFetchIntent(
      {
        headers: {
          ...LINUXDO_ACTION_HEADERS,
          'User-Agent': await resolveWebViewUserAgent(userAgent, signal)
        }
      },
      browserFetchIntent
    ),
    { fetcher, signal, timeoutMs }
  );
  const data = await readJsonResponse(response);
  if (!response.ok) {
    throw linuxDoActionError(data, response);
  }
  const token = isRecord(data) ? (typeof data.csrf === 'string' ? data.csrf : data.csrf_token) : undefined;
  if (typeof token !== 'string' || !token.trim()) {
    throw new LinuxDoActionProtocolError('linux.do CSRF 信息不完整');
  }
  return token;
}

export async function loadLinuxDoReplyEditSource({
  topicId,
  commentId,
  floor,
  fetcher,
  signal,
  userAgent
}: {
  topicId: string;
  commentId: number;
  floor?: number;
  fetcher: Fetcher;
  signal: AbortSignal;
  userAgent: string;
}) {
  if (!Number.isSafeInteger(commentId) || commentId <= 0) throw new Error('当前回复缺少有效评论 id');
  const post = await runLinuxDoAction({
    fetcher,
    signal,
    userAgent,
    browserFetchIntent: { owner: 'topic', priority: 'foreground' },
    request: { path: `/posts/${commentId}.json`, method: 'GET', headers: {} }
  });
  if (
    !isRecord(post) ||
    post.id !== commentId ||
    String(post.topic_id) !== topicId ||
    !isEditableDiscourseReply(post, floor) ||
    typeof post.raw !== 'string' ||
    !post.raw.trim()
  )
    throw new Error('原站未确认回复身份、编辑权限或原文');
  return post.raw;
}

type LinuxDoActionOptions = RequestOptions &
  Pick<LinuxDoReceiptChecks, 'openingPostEdit'> & {
    request: DiscourseActionRequest;
    userAgent?: string;
    csrfToken?: string;
    readingDiagnostics?: { trace: DiagnosticTrace; topicId: string };
    onUploadProgress?: (event: UploadProgressEvent) => void;
    browserFetchIntent?: BrowserFetchIntent;
  };

export async function runLinuxDoAction(options: LinuxDoActionOptions) {
  return (await sendLinuxDoAction(options)).data;
}

async function sendLinuxDoAction({
  request,
  fetcher = fetch,
  signal,
  timeoutMs,
  userAgent,
  csrfToken: suppliedCsrf,
  readingDiagnostics,
  onUploadProgress,
  openingPostEdit,
  interaction,
  browserFetchIntent = { owner: 'write', priority: 'write' }
}: LinuxDoActionOptions & LinuxDoReceiptChecks) {
  const checks = { openingPostEdit, interaction };
  const upload = request.method === 'POST' && request.path === '/uploads.json';
  if (upload) onUploadProgress?.({ phase: 'preparing', indeterminate: true });
  const csrfToken =
    request.method === 'GET'
      ? ''
      : suppliedCsrf || (await getLinuxDoCsrfToken({ fetcher, signal, timeoutMs, userAgent, browserFetchIntent }));
  let responseDiagnostics: { trace: DiagnosticTrace; fields: DiagnosticFields } | undefined;
  const requestFetcher =
    readingDiagnostics && request.path === '/topics/timings' && request.method === 'POST'
      ? withDiagnosticFetcher(readingDiagnostics.trace, (input, init) => {
          const trace = diagnosticTraceForRequest(init)!;
          const form = new URLSearchParams(typeof init?.body === 'string' ? init.body : '');
          const fields: DiagnosticFields = {
            ...diagnosticRequestFields(init),
            source: 'linuxdo',
            endpoint: 'action',
            method: 'POST',
            userAgentHash: diagnosticUserAgentHash(new Headers(init?.headers).get('User-Agent') || ''),
            userAgentSource: userAgent ? 'provided' : 'default',
            topicRef: diagnosticRef('topic', `linuxdo:${form.get('topic_id')}`)
          };
          responseDiagnostics = { trace, fields };
          const timings = [...form].filter(([key]) => /^timings\[\d+\]$/.test(key));
          markDiagnosticStage(trace, 'transport', {
            ...fields,
            state: 'summary',
            isTopicIdMatch: form.get('topic_id') === readingDiagnostics.topicId,
            isFormEncoded: new Headers(init?.headers).get('Content-Type') === 'application/x-www-form-urlencoded',
            topicTimeMs: Number(form.get('topic_time') ?? Number.NaN),
            itemCount: timings.length
          });
          for (const [key, milliseconds] of timings) {
            markDiagnosticStage(trace, 'transport', {
              ...fields,
              floor: Number(key.slice(8, -1)),
              postTimeMs: Number(milliseconds)
            });
          }
          return fetcher(input, init);
        })
      : fetcher;
  const init = withBrowserFetchIntent(
    {
      method: request.method,
      headers: {
        ...LINUXDO_ACTION_HEADERS,
        ...request.headers,
        'User-Agent': await resolveWebViewUserAgent(userAgent, signal),
        ...(csrfToken ? { 'X-CSRF-Token': csrfToken } : {})
      },
      body: request.body
    },
    browserFetchIntent
  );
  const response = await fetchWithTimeout(
    `${LINUXDO_BASE_URL}${request.path}`,
    upload ? withUploadTransport(init, { onProgress: onUploadProgress }) : init,
    { fetcher: requestFetcher, signal, timeoutMs }
  ).catch(async (error: unknown) => {
    // Keep the account-expiry error for its owner, but check the same body as
    // a direct response before deciding whether a second write is safe.
    const unauthorized = unauthorizedResponse(error);
    if (!unauthorized || !(error instanceof Error)) throw error;
    const data = await readJsonResponse(unauthorized).catch(() => undefined);
    const serverRejected = !!data && assessLinuxDoRejection(data, unauthorized.status, request, checks).serverRejected;
    throw Object.assign(error, { serverRejected });
  });
  if (upload) assertUploadResponseOrigin(response, LINUXDO_BASE_URL);
  const data = await readJsonResponse(
    response,
    responseDiagnostics,
    request.method === 'GET' && request.path === '/session/current.json',
    request.method === 'DELETE' && /^\/posts\/\d+\.json$/.test(request.path)
  );
  if (!response.ok) {
    const error = linuxDoActionError(data, response, request, checks);
    // UploadsController returns 422 with validation errors for a file it could not create.
    if (
      upload &&
      response.status === 422 &&
      isLinuxDoActionRejection(error) &&
      isRecord(data) &&
      Array.isArray(data.errors) &&
      data.errors.some((item) => typeof item === 'string' && item.trim())
    )
      Object.assign(error, { uploadOutcome: 'rejected' });
    throw error;
  }
  return { data, status: response.status };
}
