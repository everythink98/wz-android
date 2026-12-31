import { sourceCatalog, type Source } from '@/domain/forum/sourceCatalog';
import {
  canContainCloudflareChallengePage,
  isCloudflareChallengeResponse,
  LinuxDoCloudflareError
} from '@/platform/network/cloudflareChallenge';
import { type Fetcher, withAbortableTimeout } from '@/platform/network/request';

async function isUnauthorizedChallenge(input: string, response: Response, signal?: AbortSignal | null) {
  if (isCloudflareChallengeResponse(response)) return true;
  if (!canContainCloudflareChallengePage(response.headers)) return false;
  const bodyText = await withAbortableTimeout(() => response.clone().text(), { signal }).catch(() => undefined);
  return isCloudflareChallengeResponse({
    status: response.status,
    headers: response.headers,
    bodyText,
    url: response.url || input
  });
}

export function isForumResponseOrigin(source: Source, input: string, response: Response) {
  try {
    const origin = new URL(sourceCatalog[source].baseUrl).origin;
    return new URL(input).origin === origin && (!response.url || new URL(response.url).origin === origin);
  } catch {
    return false;
  }
}

type UnauthorizedReason = 'http-401' | 'verification-required';

export async function classifyForumUnauthorizedResponse(
  source: Source,
  input: string,
  response: Response,
  signal?: AbortSignal | null
): Promise<UnauthorizedReason | undefined> {
  if (response.status !== 401 || signal?.aborted || !isForumResponseOrigin(source, input, response)) return;
  const challenge = await isUnauthorizedChallenge(input, response, signal);
  if (!signal?.aborted) return challenge ? 'verification-required' : 'http-401';
}

// An authentication failure can still contain a write receipt. Keep the body
// available to the site adapter without including it in serialized errors.
const UNAUTHORIZED_RESPONSE = Symbol('unauthorizedResponse');
export function unauthorizedResponse(error: unknown): Response | undefined {
  return error instanceof Error
    ? (error as Error & { [UNAUTHORIZED_RESPONSE]?: Response })[UNAUTHORIZED_RESPONSE]
    : undefined;
}

export function requireForumAuthorization(
  source: Source,
  response: Response,
  method: string | undefined,
  reason: UnauthorizedReason | undefined
) {
  if (reason === 'verification-required' && source === 'linuxdo') throw new LinuxDoCloudflareError(response);
  if (reason !== 'http-401') return response;
  const error = Object.assign(
    new Error(source === 'linuxdo' ? 'linux.do 登录状态暂时无法确认，请稍后重试' : '登录状态已失效'),
    {
      status: 401,
      reason,
      ...(source === 'linuxdo' && { kind: 'ordinary' })
    }
  );
  if (method && !['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase()))
    Object.defineProperty(error, UNAUTHORIZED_RESPONSE, { value: response });
  throw error;
}

export function rejectUnauthorizedResponse(source: Source, fetcher: Fetcher): Fetcher {
  return async (input, init) => {
    const response = await fetcher(input, init);
    if (response.status !== 401) return response;
    const reason = await classifyForumUnauthorizedResponse(source, input, response, init?.signal);
    return requireForumAuthorization(source, response, init?.method, reason);
  };
}
