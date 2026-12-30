import { sourceCatalog, type Source } from '@/domain/forum/sourceCatalog';
import {
  canContainCloudflareChallengePage,
  isCloudflareChallengeResponse,
  LinuxDoCloudflareError
} from './cloudflareChallenge';

export type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;

// Local request metadata, never an upstream field or HTTP header.
const REQUEST_BEFORE_SEND = Symbol.for('wz.requestBeforeSend');
const REQUEST_DISPATCH_STATE = Symbol.for('wz.requestDispatchState');
const UPLOAD_TRANSPORT = Symbol.for('wz.uploadTransport');
export type RequestDispatchState = { mayHaveSent: boolean };
export const UPLOAD_SINGLE_SHOT_HEADER = 'X-WZ-Upload-Single-Shot';
// The Android interceptor consumes this flag before sending the request. Applies
// the same redirect/retry guard to JSON transactions as to multipart uploads.
export function withSingleShotRequest(init: RequestInit, readTimeoutMs?: number): RequestInit {
  const headers = new Headers(init.headers);
  headers.set(UPLOAD_SINGLE_SHOT_HEADER, readTimeoutMs ? '1;read-ms=' + readTimeoutMs : '1');
  return { ...init, headers };
}
export const DEFAULT_UPLOAD_STALL_TIMEOUT_MS = 20_000;
export const DEFAULT_UPLOAD_RESPONSE_TIMEOUT_MS = 30_000;

export type UploadProgressPhase = 'preparing' | 'sending' | 'uploading' | 'waiting-response' | 'receiving';

export type UploadProgressEvent = {
  phase: UploadProgressPhase;
  loaded?: number;
  total?: number;
  fraction?: number;
  indeterminate: boolean;
  progressRegressed?: boolean;
};

export type UploadTransportOptions = {
  onProgress?: (event: UploadProgressEvent) => void;
  stallTimeoutMs?: number;
  responseTimeoutMs?: number;
};

const DEFINITIVE_HTTP_REJECTION_STATUSES = [400, 401, 403, 404, 405, 413, 415, 422, 429];

export function isDefinitiveHttpRejection(status: unknown) {
  return typeof status === 'number' && DEFINITIVE_HTTP_REJECTION_STATUSES.includes(status);
}

type GuardedRequestInit = RequestInit & {
  [REQUEST_BEFORE_SEND]?: () => void;
  [REQUEST_DISPATCH_STATE]?: readonly RequestDispatchState[];
  [UPLOAD_TRANSPORT]?: UploadTransportOptions;
};

export function withUploadTransport(init: RequestInit, options: UploadTransportOptions): RequestInit {
  return {
    ...init,
    [UPLOAD_TRANSPORT]: options
  } as RequestInit;
}

export function uploadTransportFromInit(init: RequestInit | undefined): UploadTransportOptions | undefined {
  return (init as GuardedRequestInit | undefined)?.[UPLOAD_TRANSPORT];
}

export function withRequestBeforeSend(
  fetcher: Fetcher,
  assertCurrent: () => void,
  dispatchState?: RequestDispatchState
): Fetcher {
  return async (input, init) => {
    const inherited = (init as GuardedRequestInit | undefined)?.[REQUEST_BEFORE_SEND];
    const beforeSend = () => {
      inherited?.();
      assertCurrent();
    };
    beforeSend();
    return fetcher(input, {
      ...init,
      [REQUEST_BEFORE_SEND]: beforeSend,
      ...(dispatchState
        ? {
            [REQUEST_DISPATCH_STATE]: [
              ...((init as GuardedRequestInit | undefined)?.[REQUEST_DISPATCH_STATE] || []),
              dispatchState
            ]
          }
        : {})
    } as GuardedRequestInit);
  };
}

function prepareRequestDispatch(init: RequestInit, cancellation: Pick<RequestInit, 'signal'> = init) {
  if (cancellation.signal?.aborted) throw new RequestCanceledError();
  const hasUploadTransport = UPLOAD_TRANSPORT in init;
  const {
    [REQUEST_BEFORE_SEND]: beforeSend,
    [REQUEST_DISPATCH_STATE]: dispatchState,
    [UPLOAD_TRANSPORT]: _uploadTransport,
    ...transportInit
  } = init as GuardedRequestInit;
  void _uploadTransport;
  function assertCurrent() {
    if (cancellation.signal?.aborted) throw new RequestCanceledError();
    beforeSend?.();
    if (cancellation.signal?.aborted) throw new RequestCanceledError();
  }
  return {
    init: beforeSend || dispatchState || hasUploadTransport ? transportInit : init,
    assertCurrent,
    commitBeforeSend() {
      assertCurrent();
      for (const observer of dispatchState || []) observer.mayHaveSent = true;
    }
  };
}

export function prepareRequestToSend(init?: RequestInit): RequestInit | undefined {
  if (!init) return init;
  const request = prepareRequestDispatch(init);
  request.commitBeforeSend();
  return request.init;
}

export function prepareDeferredRequestToSend(init?: RequestInit) {
  if (!init) return { init, commitBeforeSend: () => undefined };
  const request = prepareRequestDispatch(init, { signal: init.signal });
  request.assertCurrent();
  return { init: request.init, commitBeforeSend: request.commitBeforeSend };
}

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

export function withFetchGuard(fetcher: Fetcher, assertCurrent: () => void | Promise<void>): Fetcher {
  return async (input, init) => {
    await assertCurrent();
    const response = await fetcher(input, init);
    await assertCurrent();
    return response;
  };
}

export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const REQUEST_TIMEOUT_MESSAGE = '请求超时，请稍后重试';
export const REQUEST_CANCELED_MESSAGE = '请求已取消';
const REQUEST_TIMEOUT_CANCEL = Symbol.for('wz.requestTimeoutCancel');
const REQUEST_BODY_CLEANUP = Symbol.for('wz.requestBodyCleanup');

export class RequestTimeoutError extends Error {
  readonly name = 'RequestTimeoutError';

  constructor() {
    super(REQUEST_TIMEOUT_MESSAGE);
  }
}

export class RequestCanceledError extends Error {
  readonly name = 'RequestCanceledError';

  constructor(options?: ErrorOptions) {
    super(REQUEST_CANCELED_MESSAGE, options);
  }
}

type RequestInitWithTimeout = RequestInit & {
  [REQUEST_TIMEOUT_CANCEL]?: () => void;
  [REQUEST_BODY_CLEANUP]?: (cleanup: () => void) => void;
};

export type RequestOptions = {
  fetcher?: Fetcher;
  signal?: AbortSignal;
  timeoutMs?: number;
};

function scheduleRequestTimeout(callback: () => void, timeoutMs: number) {
  const timer = setTimeout(callback, timeoutMs);
  return () => clearTimeout(timer);
}

export function cancelRequestTimeoutForFallback(init: RequestInit | undefined) {
  (init as RequestInitWithTimeout | undefined)?.[REQUEST_TIMEOUT_CANCEL]?.();
}

export function requestBodyCleanup(init: RequestInit | undefined) {
  return (init as RequestInitWithTimeout | undefined)?.[REQUEST_BODY_CLEANUP];
}

function createRequestTimeoutRace(
  signals: readonly AbortSignal[],
  timeoutMs: number,
  canceledError: () => Error = () => new RequestCanceledError(),
  timeoutError: () => Error = () => new RequestTimeoutError()
) {
  const controller = new AbortController();
  let timedOut = false;
  let cancelTimer: (() => void) | undefined;
  const abortFromParent = () => controller.abort();
  for (const item of signals) {
    if (item.aborted) {
      controller.abort();
      break;
    }
    item.addEventListener('abort', abortFromParent, { once: true });
  }
  const { promise: abortPromise, reject: rejectAbort } = Promise.withResolvers<never>();
  const rejectAborted = () => rejectAbort(timedOut ? timeoutError() : canceledError());
  if (controller.signal.aborted) rejectAborted();
  else controller.signal.addEventListener('abort', rejectAborted, { once: true });
  if (timeoutMs > 0) {
    cancelTimer = scheduleRequestTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
  }
  const cancelTimeout = () => {
    cancelTimer?.();
    cancelTimer = undefined;
  };
  return {
    controller,
    abortPromise,
    isTimedOut: () => timedOut,
    cancelTimeout,
    detachParents: () => signals.forEach((item) => item.removeEventListener('abort', abortFromParent)),
    race: <T>(operation: Promise<T>) => Promise.race<T>([operation, abortPromise]),
    dispose: () => {
      cancelTimeout();
      controller.signal.removeEventListener('abort', rejectAborted);
    }
  };
}

// Wake on cancellation too. The caller checks whether it still owns the next request.
export function waitForNextRequest(delay: number, signal: AbortSignal) {
  if (signal.aborted || delay <= 0) return;
  return new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, Math.min(delay, 2_147_483_647));
    signal.addEventListener('abort', finish, { once: true });
  });
}

export async function withAbortableTimeout<T>(
  task: Promise<T> | ((signal: AbortSignal) => Promise<T>),
  {
    signal,
    scopeSignal,
    timeoutMs = 0,
    canceledError = () => new RequestCanceledError(),
    timeoutError = () => new RequestTimeoutError(),
    deferAbortCleanup
  }: {
    signal?: AbortSignal | null;
    scopeSignal?: AbortSignal;
    timeoutMs?: number;
    canceledError?: () => Error;
    timeoutError?: () => Error;
    deferAbortCleanup?: (cleanup: () => void) => void;
  } = {}
): Promise<T> {
  const parents = [signal, scopeSignal].filter((item): item is AbortSignal => !!item);
  const race = createRequestTimeoutRace(parents, timeoutMs, canceledError, timeoutError);
  try {
    const operation = Promise.resolve().then(() => {
      if (typeof task !== 'function') return task;
      return race.controller.signal.aborted ? race.abortPromise : task(race.controller.signal);
    });
    const result = await race.race(operation);
    if (deferAbortCleanup) deferAbortCleanup(race.detachParents);
    else race.detachParents();
    return result;
  } catch (error) {
    race.detachParents();
    throw error;
  } finally {
    race.dispose();
  }
}

// Pass as the response consumer so cancellation and deadlines also cover the body.
export async function readTextResponse(response: Response) {
  return { response, text: await response.text() };
}

export function fetchWithTimeout(input: string, init?: RequestInit, options?: RequestOptions): Promise<Response>;
export function fetchWithTimeout<T>(
  input: string,
  init: RequestInit,
  options: RequestOptions,
  consumeResponse: (response: Response, signal: AbortSignal) => Promise<T>
): Promise<T>;
export async function fetchWithTimeout(
  input: string,
  init: RequestInit = {},
  { fetcher = fetch, signal, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS }: RequestOptions = {},
  consumeResponse?: (response: Response, signal: AbortSignal) => Promise<unknown>
) {
  let bodyCleanups: (() => void)[] | undefined = consumeResponse ? [] : undefined;
  const race = createRequestTimeoutRace([init.signal, signal].filter(Boolean) as AbortSignal[], timeoutMs);
  try {
    const fetchPromise = Promise.resolve()
      .then(async () => {
        if (race.controller.signal.aborted) return race.abortPromise;
        const requestInit: RequestInitWithTimeout = {
          ...init,
          credentials: init.credentials ?? 'include',
          signal: race.controller.signal,
          [REQUEST_TIMEOUT_CANCEL]: race.cancelTimeout,
          ...(consumeResponse
            ? {
                // A composed transport may retain its abort link until the caller finishes consuming the body.
                [REQUEST_BODY_CLEANUP]: (cleanup: () => void) => {
                  if (bodyCleanups) bodyCleanups.push(cleanup);
                  else cleanup();
                }
              }
            : {})
        };
        const response = await fetcher(input, requestInit);
        if (race.controller.signal.aborted) return race.abortPromise;
        return consumeResponse ? consumeResponse(response, race.controller.signal) : response;
      })
      .catch((error) => {
        if (isAbortLikeError(error) || race.controller.signal.aborted) {
          throw race.isTimedOut() ? new RequestTimeoutError() : new RequestCanceledError({ cause: error });
        }
        throw error;
      });
    return await race.race(fetchPromise);
  } finally {
    race.dispose();
    const cleanups = bodyCleanups;
    bodyCleanups = undefined;
    for (const cleanup of cleanups ?? []) cleanup();
    race.detachParents();
  }
}

function isAbortLikeError(error: unknown) {
  return Boolean(error && typeof error === 'object' && (error as { name?: unknown }).name === 'AbortError');
}
