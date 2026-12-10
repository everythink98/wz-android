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

export function prepareRequestToSend(init?: RequestInit): RequestInit | undefined {
  if (!init) return init;
  if (init.signal?.aborted) throw new RequestCanceledError();
  const hasUploadTransport = UPLOAD_TRANSPORT in init;
  const {
    [REQUEST_BEFORE_SEND]: beforeSend,
    [REQUEST_DISPATCH_STATE]: dispatchState,
    [UPLOAD_TRANSPORT]: _uploadTransport,
    ...transportInit
  } = init as GuardedRequestInit;
  void _uploadTransport;
  beforeSend?.();
  if (init.signal?.aborted) throw new RequestCanceledError();
  for (const observer of dispatchState || []) observer.mayHaveSent = true;
  return beforeSend || dispatchState || hasUploadTransport ? transportInit : init;
}

export type PreparedDeferredRequest = {
  init: RequestInit | undefined;
  commitBeforeSend: () => void;
};

export function prepareDeferredRequestToSend(init?: RequestInit): PreparedDeferredRequest {
  if (!init) {
    return { init, commitBeforeSend: () => undefined };
  }
  const signal = init.signal;
  if (signal?.aborted) throw new RequestCanceledError();
  const hasUploadTransport = UPLOAD_TRANSPORT in init;
  const {
    [REQUEST_BEFORE_SEND]: beforeSend,
    [REQUEST_DISPATCH_STATE]: dispatchState,
    [UPLOAD_TRANSPORT]: _uploadTransport,
    ...transportInit
  } = init as GuardedRequestInit;
  void _uploadTransport;
  beforeSend?.();
  if (signal?.aborted) throw new RequestCanceledError();
  return {
    init: beforeSend || dispatchState || hasUploadTransport ? transportInit : init,
    commitBeforeSend: () => {
      if (signal?.aborted) throw new RequestCanceledError();
      beforeSend?.();
      if (signal?.aborted) throw new RequestCanceledError();
      for (const observer of dispatchState || []) observer.mayHaveSent = true;
    }
  };
}

async function isLinuxDoUnauthorizedChallenge(response: Response, signal?: AbortSignal | null) {
  if (isCloudflareChallengeResponse(response)) return true;
  if (!canContainCloudflareChallengePage(response.headers)) return false;
  const bodyText = await withAbortableTimeout(() => response.clone().text(), { signal }).catch(() => undefined);
  return isCloudflareChallengeResponse({ status: response.status, headers: response.headers, bodyText });
}

export function isForumResponseOrigin(source: Source, input: string, response: Response) {
  try {
    const origin = new URL(sourceCatalog[source].baseUrl).origin;
    return new URL(input).origin === origin && (!response.url || new URL(response.url).origin === origin);
  } catch {
    return false;
  }
}

export async function classifyForumUnauthorizedResponse(
  source: Source,
  input: string,
  response: Response,
  signal?: AbortSignal | null
): Promise<'http-401' | 'verification-required' | undefined> {
  if (response.status !== 401 || signal?.aborted || !isForumResponseOrigin(source, input, response)) return;
  const challenge =
    source === 'linuxdo'
      ? await isLinuxDoUnauthorizedChallenge(response, signal)
      : isCloudflareChallengeResponse(response);
  if (!signal?.aborted) return challenge ? 'verification-required' : 'http-401';
}

export function rejectUnauthorizedResponse(source: Source, fetcher: Fetcher): Fetcher {
  return async (input, init) => {
    const response = await fetcher(input, init);
    if (response.status !== 401) return response;
    const reason = await classifyForumUnauthorizedResponse(source, input, response, init?.signal);
    if (reason === 'verification-required' && source === 'linuxdo') throw new LinuxDoCloudflareError(response);
    if (reason !== 'http-401') return response;
    if (source === 'linuxdo') {
      throw Object.assign(new Error('linux.do 登录状态暂时无法确认，请稍后重试'), {
        status: 401,
        reason: 'http-401',
        kind: 'ordinary'
      });
    }
    throw Object.assign(new Error('登录状态已失效'), { status: 401, reason: 'http-401' });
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

export interface FetchWithTimeoutOptions {
  fetcher?: Fetcher;
  signal?: AbortSignal;
  timeoutMs?: number;
}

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

export async function withAbortableTimeout<T>(
  task: Promise<T> | ((signal: AbortSignal) => Promise<T>),
  {
    signal,
    timeoutMs = 0,
    canceledError = () => new RequestCanceledError(),
    timeoutError = () => new RequestTimeoutError(),
    deferAbortCleanup
  }: {
    signal?: AbortSignal | null;
    timeoutMs?: number;
    canceledError?: () => Error;
    timeoutError?: () => Error;
    deferAbortCleanup?: (cleanup: () => void) => void;
  } = {}
): Promise<T> {
  const controller = new AbortController();
  let timedOut = false;
  let cancelTimeout: (() => void) | undefined;
  const abortFromParent = () => controller.abort();
  if (signal?.aborted) controller.abort();
  else signal?.addEventListener('abort', abortFromParent, { once: true });
  const { promise: abortPromise, reject: rejectAbort } = Promise.withResolvers<never>();
  const rejectAborted = () => rejectAbort(timedOut ? timeoutError() : canceledError());
  if (controller.signal.aborted) rejectAborted();
  else controller.signal.addEventListener('abort', rejectAborted, { once: true });
  const timeoutPromise =
    timeoutMs > 0
      ? new Promise<never>((_resolve, reject) => {
          cancelTimeout = scheduleRequestTimeout(() => {
            timedOut = true;
            controller.abort();
            reject(timeoutError());
          }, timeoutMs);
        })
      : undefined;
  try {
    const operation = Promise.resolve().then(() => {
      if (typeof task !== 'function') return task;
      return controller.signal.aborted ? abortPromise : task(controller.signal);
    });
    const result = await Promise.race<T>(
      timeoutPromise ? [operation, abortPromise, timeoutPromise] : [operation, abortPromise]
    );
    const detachParent = () => signal?.removeEventListener('abort', abortFromParent);
    if (deferAbortCleanup) deferAbortCleanup(detachParent);
    else detachParent();
    return result;
  } catch (error) {
    signal?.removeEventListener('abort', abortFromParent);
    throw error;
  } finally {
    cancelTimeout?.();
    controller.signal.removeEventListener('abort', rejectAborted);
  }
}

export function fetchWithTimeout(
  input: string,
  init?: RequestInit,
  options?: FetchWithTimeoutOptions
): Promise<Response>;
export function fetchWithTimeout<T>(
  input: string,
  init: RequestInit,
  options: FetchWithTimeoutOptions,
  consumeResponse: (response: Response) => Promise<T>
): Promise<T>;
export async function fetchWithTimeout(
  input: string,
  init: RequestInit = {},
  { fetcher = fetch, signal, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS }: FetchWithTimeoutOptions = {},
  consumeResponse?: (response: Response) => Promise<unknown>
) {
  let bodyCleanups: (() => void)[] | undefined = consumeResponse ? [] : undefined;
  const controller = new AbortController();
  let timedOut = false;
  let cancelTimeout: (() => void) | undefined;
  const signals = [init.signal, signal].filter(Boolean) as AbortSignal[];
  const abortFromParent = () => controller.abort();
  for (const item of signals) {
    if (item.aborted) {
      controller.abort();
      break;
    }
    item.addEventListener('abort', abortFromParent, { once: true });
  }

  const { promise: abortPromise, reject: rejectAbort } = Promise.withResolvers<never>();
  const rejectAborted = () => rejectAbort(timedOut ? new RequestTimeoutError() : new RequestCanceledError());
  if (controller.signal.aborted) rejectAborted();
  else controller.signal.addEventListener('abort', rejectAborted, { once: true });
  const timeoutPromise =
    timeoutMs > 0
      ? new Promise<never>((_resolve, reject) => {
          cancelTimeout = scheduleRequestTimeout(() => {
            timedOut = true;
            controller.abort();
            reject(new RequestTimeoutError());
          }, timeoutMs);
        })
      : undefined;
  try {
    const fetchPromise = Promise.resolve()
      .then(async () => {
        if (controller.signal.aborted) return abortPromise;
        const requestInit: RequestInitWithTimeout = {
          ...init,
          credentials: init.credentials ?? 'include',
          signal: controller.signal,
          [REQUEST_TIMEOUT_CANCEL]: () => {
            cancelTimeout?.();
            cancelTimeout = undefined;
          },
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
        if (controller.signal.aborted) return abortPromise;
        return consumeResponse ? consumeResponse(response) : response;
      })
      .catch((error) => {
        if (isAbortLikeError(error) || controller.signal.aborted) {
          throw timedOut ? new RequestTimeoutError() : new RequestCanceledError({ cause: error });
        }
        throw error;
      });
    return await Promise.race(
      timeoutPromise ? [fetchPromise, abortPromise, timeoutPromise] : [fetchPromise, abortPromise]
    );
  } finally {
    cancelTimeout?.();
    controller.signal.removeEventListener('abort', rejectAborted);
    const cleanups = bodyCleanups;
    bodyCleanups = undefined;
    for (const cleanup of cleanups ?? []) cleanup();
    for (const item of signals) {
      item.removeEventListener('abort', abortFromParent);
    }
  }
}

function isAbortLikeError(error: unknown) {
  return Boolean(error && typeof error === 'object' && (error as { name?: unknown }).name === 'AbortError');
}
