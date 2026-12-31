import { isRecord } from '@/domain/shared/record';
import type { SessionSource, Source } from '@/domain/forum/sourceCatalog';
import type { RequestAccountRecheck } from '@/domain/session/sessionContracts';
import { isCloudflareChallengeResponse } from '@/platform/network/cloudflareChallenge';
import { withAbortableTimeout } from '@/platform/network/request';
import { classifyForumUnauthorizedResponse, isForumResponseOrigin } from './forumAuthorization';
import { discourseActionResponseMessage } from '@/sources/discourse/actionRequest';
import { isRawUnauthorized } from '@/platform/network/writeOutcome';
import { isLinuxDoCloudflareError } from './errors';
import { linuxDoRequestError } from '@/sources/linuxdo/protocol';
import { errorRequiresAccountRecheck } from './sourceErrors';

type ForumSessionFailure = 'http-401' | 'account-recheck-required' | 'verification-required';

export function forumSessionFailure(error: unknown): ForumSessionFailure | undefined {
  if (isRawUnauthorized(error)) return 'http-401';
  if (errorRequiresAccountRecheck(error)) return 'account-recheck-required';
  if (isLinuxDoCloudflareError(error)) return 'verification-required';
}

// The caller checks ownership. A challenge belongs to the current view and cannot expire the account.
export function reportForumSessionFailure(
  reason: ForumSessionFailure | undefined,
  { source, sessionEpoch }: { source: SessionSource; sessionEpoch: number },
  account: {
    onSessionExpired: (site: SessionSource, epoch: number) => void;
    requestAccountRecheck: RequestAccountRecheck;
  },
  parentTraceId?: string
) {
  if (reason === 'http-401') account.onSessionExpired(source, sessionEpoch);
  else if (reason === 'account-recheck-required' && (source === 'linuxdo' || source === 'nodeseek')) {
    if (parentTraceId) account.requestAccountRecheck(source, sessionEpoch, parentTraceId);
    else account.requestAccountRecheck(source, sessionEpoch);
  }
}

export async function classifyForumSessionResponse(
  source: Source,
  input: string,
  response: Response,
  signal?: AbortSignal
): Promise<ForumSessionFailure | undefined> {
  if (response.status === 401) return classifyForumUnauthorizedResponse(source, input, response, signal);
  if (
    source !== 'linuxdo' ||
    ![403, 404].includes(response.status) ||
    signal?.aborted ||
    !isForumResponseOrigin(source, input, response)
  )
    return;
  let body: string;
  try {
    body = await withAbortableTimeout(() => response.clone().text(), { signal });
  } catch {
    return;
  }
  if (
    signal?.aborted ||
    isCloudflareChallengeResponse({ headers: response.headers, status: response.status, bodyText: body })
  )
    return;
  let data: unknown;
  try {
    data = JSON.parse(body);
  } catch {
    data = undefined;
  }
  const payload = Array.isArray(data) ? { errors: data.filter((value) => typeof value === 'string') } : data;
  const message = isRecord(payload) ? discourseActionResponseMessage(payload, body) : body;
  if (errorRequiresAccountRecheck(linuxDoRequestError(message, response.status, payload)))
    return 'account-recheck-required';
}

// One account check is shared by concurrent requests in a single read. A
// rejected write can request that check, but only reads can use its result.
export function linuxDoRecheck(start: () => void | Promise<boolean>) {
  let pending: Promise<boolean | void> | undefined;
  return {
    get requested() {
      return !!pending;
    },
    async canResume(method: string | undefined, signal?: AbortSignal | null, scopeSignal?: AbortSignal) {
      pending ??= Promise.resolve(start());
      if (!/^(GET|HEAD)$/i.test(method ?? 'GET')) return false;
      return !!(await withAbortableTimeout(pending, { signal: signal ?? undefined, scopeSignal }));
    }
  };
}
