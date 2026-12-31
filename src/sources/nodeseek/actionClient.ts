import type { ReplyWriteReceipt } from '@/domain/forum/replyReceipt';
import { nodeSeekActionErrorMessage, nodeSeekCreatedReplyTarget, type NodeSeekActionRequest } from './actionRequest';
import { withBrowserFetchIntent } from '@/platform/network/browserFetchIntent';
import { NODESEEK_VOTE_API_HEADERS, normalizeNodeSeekVoteInfo } from './polls';
import { fetchWithTimeout, isDefinitiveHttpRejection, type RequestOptions } from '@/platform/network/request';
import { unauthorizedResponse } from '@/sources/forumAuthorization';
import { resolveWebViewUserAgent } from '@/platform/android/resolveWebViewUserAgent';
import { isRecord } from '@/domain/shared/record';
import { isNodeSeekChallengeResponse, NODESEEK_BASE_URL } from './protocol';
import { canContainCloudflareChallengePage } from '@/platform/network/cloudflareChallenge';

export class NodeSeekActionProtocolError extends Error {}

export const NODESEEK_ACTION_HEADERS = {
  accept: 'application/json, text/plain, */*',
  'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
  origin: NODESEEK_BASE_URL,
  referer: `${NODESEEK_BASE_URL}/`,
  'sec-fetch-dest': 'empty',
  'sec-fetch-mode': 'cors',
  'sec-fetch-site': 'same-origin',
  'x-requested-with': 'XMLHttpRequest'
};

export function isConfirmedNodeSeekAction(data: unknown): data is Record<string, unknown> & { success: true } {
  return isRecord(data) && data.success === true && !isFailedActionPayload(data);
}

export function nodeSeekReplyReceipt(data: unknown, topicId?: string): ReplyWriteReceipt {
  if (isConfirmedNodeSeekAction(data)) {
    const message = typeof data.message === 'string' ? data.message.trim() : '';
    return { kind: 'confirmed', target: topicId ? nodeSeekCreatedReplyTarget(data, topicId) : undefined, message };
  }
  if (isRecord(data) && data.success === false)
    return { kind: 'rejected', message: nodeSeekActionErrorMessage(data, 200, 'NodeSeek 拒绝了回复请求') };
  return { kind: 'unconfirmed', message: 'NodeSeek 未确认回复已发送' };
}

export function nodeSeekInteractionReceipt(data: unknown, action: 'upvote' | 'like' | 'dislike' | 'collection') {
  if (!isConfirmedNodeSeekAction(data)) return;
  const collection = action === 'collection';
  if (collection && data.message !== 'added' && data.message !== 'removed') return;
  const value = collection ? data.postCollectionCount : data.current;
  return {
    active: !collection || data.message === 'added',
    count: typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
  };
}

export function unconfirmedNodeSeekVerification(error: unknown) {
  if (isRecord(error) && error.reason === 'cloudflare' && error.serverRejected === false) {
    return { status: 'unknown' as const, message: '请到 NodeSeek 原站完成验证并核对本次提交结果，勿重复提交' };
  }
}

function isFailedActionPayload(data: unknown) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return false;
  }
  const record = data as Record<string, unknown>;
  if (record.success === false) {
    return true;
  }
  if (typeof record.error === 'string' ? record.error.trim() : record.error) return true;
  if (Array.isArray(record.errors) ? record.errors.length > 0 : record.errors) return true;
  if (record.success !== true && typeof record.message === 'string') {
    return /high risk|risk|fail|error|invalid|csrf|unauthorized|forbidden|拒绝|失败|错误|风险|无效|登录/i.test(
      record.message
    );
  }
  return false;
}

export function nodeSeekCreatedPollId(data: unknown) {
  const candidates = [
    data,
    data && typeof data === 'object' ? (data as Record<string, unknown>).data : undefined,
    data && typeof data === 'object' ? (data as Record<string, unknown>).vote : undefined
  ];
  for (const candidate of candidates) {
    const raw =
      candidate && typeof candidate === 'object'
        ? ((candidate as Record<string, unknown>).id ??
          (candidate as Record<string, unknown>).voteId ??
          (candidate as Record<string, unknown>).vote_id)
        : candidate;
    const id = String(raw || '').trim();
    if (/^\d+$/.test(id)) return id;
  }
  throw new Error('NodeSeek 未返回投票 id，结果未知，请刷新原站确认');
}

export async function fetchNodeSeekVoteInfo({
  pollId,
  fetcher = fetch,
  signal,
  timeoutMs,
  userAgent
}: RequestOptions & {
  pollId: string;
  userAgent?: string;
}) {
  const cleanPollId = pollId.trim();
  if (!/^\d+$/.test(cleanPollId)) {
    throw new Error('投票 id 不正确');
  }
  const cleanUserAgent = (await resolveWebViewUserAgent(userAgent, signal)).trim();
  const url = `${NODESEEK_BASE_URL}/api/vote/info/${encodeURIComponent(cleanPollId)}`;
  const { response, data } = await fetchWithTimeout(
    url,
    withBrowserFetchIntent(
      {
        method: 'GET',
        headers: {
          ...NODESEEK_ACTION_HEADERS,
          ...NODESEEK_VOTE_API_HEADERS,
          ...(cleanUserAgent ? { 'user-agent': cleanUserAgent } : {})
        }
      },
      { owner: 'write', priority: 'write' }
    ),
    { fetcher, signal, timeoutMs },
    (response) => readNodeSeekActionPayload(response, url)
  );
  if (!response.ok) {
    throw nodeSeekActionError(data, response.status);
  }
  const poll = normalizeNodeSeekVoteInfo(data);
  if (!poll || poll.id !== cleanPollId) {
    throw new NodeSeekActionProtocolError('NodeSeek 返回内容格式不正确');
  }
  return poll;
}

function confirmedNodeSeekRejection(data: unknown, status: number) {
  // A rejection status can contradict a successful write receipt, including on session expiry.
  const success = isRecord(data) ? data.success : undefined;
  return success === false || (success !== true && isDefinitiveHttpRejection(status));
}

export async function runNodeSeekAction({
  request,
  fetcher = fetch,
  signal,
  timeoutMs,
  userAgent
}: RequestOptions & {
  request: NodeSeekActionRequest;
  userAgent?: string;
}) {
  const cleanUserAgent = (await resolveWebViewUserAgent(userAgent, signal)).trim();

  const hasBody = typeof request.body === 'string' && request.body.length > 0;
  const url = `${NODESEEK_BASE_URL}${request.path}`;
  const { response, data, parsedJson } = await fetchWithTimeout(
    url,
    withBrowserFetchIntent(
      {
        method: request.method,
        headers: {
          ...NODESEEK_ACTION_HEADERS,
          ...(hasBody ? { 'content-type': 'application/json', 'x-csrf-challenge': 'simple-token' } : {}),
          ...request.headers,
          ...(cleanUserAgent ? { 'user-agent': cleanUserAgent } : {})
        },
        body: hasBody ? request.body : undefined
      },
      { owner: 'write', priority: 'write' }
    ),
    {
      signal,
      timeoutMs,
      async fetcher(input, init) {
        try {
          return await fetcher(input, init);
        } catch (error) {
          const unauthorized = unauthorizedResponse(error);
          if (!unauthorized || !(error instanceof Error)) throw error;
          const { data } = await readNodeSeekActionPayload(unauthorized, url);
          throw Object.assign(error, { serverRejected: confirmedNodeSeekRejection(data, unauthorized.status) });
        }
      }
    },
    (response) => readNodeSeekActionPayload(response, url)
  );

  if (!response.ok || isFailedActionPayload(data)) {
    throw nodeSeekActionError(
      data,
      response.status,
      request.fallbackErrorMessage,
      confirmedNodeSeekRejection(data, response.status)
    );
  }
  if (!parsedJson) {
    throw new NodeSeekActionProtocolError('NodeSeek 返回内容格式不正确');
  }
  return data;
}

export async function readNodeSeekActionPayload(response: Response, url: string) {
  const readChallengeBody = canContainCloudflareChallengePage(response.headers);
  const body = readChallengeBody ? await response.text().catch(() => '') : undefined;
  if (
    (body !== undefined || response.headers.has('cf-mitigated')) &&
    isNodeSeekChallengeResponse(response, body ?? '', response.url || url)
  ) {
    throw Object.assign(new Error('NodeSeek 需要完成 Cloudflare 验证'), {
      source: 'nodeseek',
      reason: 'cloudflare',
      status: response.status,
      serverRejected: false
    });
  }
  try {
    const data: unknown = body === undefined ? await response.json() : JSON.parse(body);
    return { response, data, parsedJson: true };
  } catch {
    return { response, data: null, parsedJson: false };
  }
}

function nodeSeekActionError(
  data: unknown,
  status: number,
  fallbackErrorMessage?: string,
  confirmedRejection = isDefinitiveHttpRejection(status)
) {
  const message = nodeSeekActionErrorMessage(data, status, fallbackErrorMessage);
  const error = new Error(message);
  Object.assign(error, { serverRejected: confirmedRejection, status });
  if (status === 401 || /登录已失效|重新检测登录|重新登录|请先.*登录/i.test(message)) {
    Object.assign(error, {
      source: 'nodeseek',
      loginRequired: true
    });
  }
  return error;
}
