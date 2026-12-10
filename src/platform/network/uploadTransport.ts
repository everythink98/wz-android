import { Platform } from 'react-native';
import {
  DEFAULT_UPLOAD_RESPONSE_TIMEOUT_MS,
  DEFAULT_UPLOAD_STALL_TIMEOUT_MS,
  RequestCanceledError,
  RequestTimeoutError,
  UPLOAD_SINGLE_SHOT_HEADER,
  uploadTransportFromInit,
  withUploadTransport,
  type UploadProgressEvent,
  type UploadProgressPhase,
  type UploadTransportOptions
} from './request';

export {
  DEFAULT_UPLOAD_RESPONSE_TIMEOUT_MS,
  DEFAULT_UPLOAD_STALL_TIMEOUT_MS,
  UPLOAD_SINGLE_SHOT_HEADER,
  uploadTransportFromInit,
  withUploadTransport,
  type UploadProgressEvent,
  type UploadProgressPhase,
  type UploadTransportOptions
};

const XHR_HEADERS_RECEIVED = 2;
const NULL_BODY_STATUSES = new Set([204, 205, 304]);

type UploadTimer = ReturnType<typeof setTimeout> | undefined;

function cancelTimer(timer: UploadTimer) {
  if (timer !== undefined) clearTimeout(timer);
}

type UploadTransportState =
  | { stage: 'preparing' }
  | { stage: 'sending'; timer: UploadTimer }
  | { stage: 'uploading'; maxLoaded: number; progressRegressed: boolean; timer: UploadTimer }
  | { stage: 'waiting_response'; progressRegressed: boolean; timer: UploadTimer }
  | { stage: 'receiving'; timer: UploadTimer }
  | { stage: 'settled' };

function networkError(error: unknown) {
  return error instanceof TypeError ? error : new TypeError(error instanceof Error ? error.message : String(error));
}

function resolvePhaseTimeoutMs(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value < 0) return fallback;
  return value;
}

function isHeadersLike(value: HeadersInit): value is Headers {
  if (value instanceof Headers) return true;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const candidate = value as unknown as { forEach?: unknown; get?: unknown };
  return typeof candidate.forEach === 'function' && typeof candidate.get === 'function';
}

function forEachRequestHeader(headers: HeadersInit | undefined, visit: (name: string, value: string) => void) {
  if (!headers) return;
  if (isHeadersLike(headers)) {
    headers.forEach((value, name) => visit(name, value));
    return;
  }
  if (Array.isArray(headers)) {
    for (const [name, value] of headers) {
      visit(name, value);
    }
    return;
  }
  for (const [name, value] of Object.entries(headers)) {
    if (value !== undefined) visit(name, String(value));
  }
}

function applyRequestHeaders(xhr: XMLHttpRequest, headers: HeadersInit | undefined) {
  const internalSingleShotHeader = UPLOAD_SINGLE_SHOT_HEADER.toLowerCase();
  forEachRequestHeader(headers, (name, value) => {
    if (name.toLowerCase() === internalSingleShotHeader) return;
    xhr.setRequestHeader(name, value);
  });
  if (Platform.OS === 'android') {
    xhr.setRequestHeader(UPLOAD_SINGLE_SHOT_HEADER, '1');
  }
}

function normalizeXhrBody(body: BodyInit | null | undefined): XMLHttpRequestBodyInit | null {
  if (body == null) return null;
  if (typeof ReadableStream !== 'undefined' && body instanceof ReadableStream) {
    throw new TypeError('ReadableStream request body is not supported by upload XHR transport');
  }
  return body as XMLHttpRequestBodyInit;
}

function parseXhrResponseHeaders(rawHeaders: string | null | undefined): Headers {
  const headers = new Headers();
  if (!rawHeaders) return headers;
  for (const line of rawHeaders.split(/\r?\n/)) {
    if (!line) continue;
    const separatorIndex = line.indexOf(':');
    if (separatorIndex <= 0) continue;
    const name = line.slice(0, separatorIndex).trim();
    if (!name) continue;
    const value = line.slice(separatorIndex + 1).trim();
    try {
      headers.append(name, value);
    } catch {
      // Ignore malformed response header lines instead of discarding a valid response.
    }
  }
  return headers;
}

function buildResponseFromXhr(xhr: XMLHttpRequest): Response {
  const status = xhr.status;
  if (!Number.isInteger(status) || status < 200 || status > 599) {
    throw new TypeError(`Network request failed (status ${String(status)})`);
  }
  const headers = parseXhrResponseHeaders(xhr.getAllResponseHeaders());
  const rawBody =
    typeof xhr.responseText === 'string' ? xhr.responseText : typeof xhr.response === 'string' ? xhr.response : '';
  const body = NULL_BODY_STATUSES.has(status) ? null : rawBody;
  const response = new Response(body, {
    status,
    statusText: typeof xhr.statusText === 'string' ? xhr.statusText : '',
    headers
  });
  const rawResponseUrl = xhr.responseURL;
  const responseUrl = typeof rawResponseUrl === 'string' ? rawResponseUrl : '';
  if (responseUrl && response.url !== responseUrl) {
    Object.defineProperty(response, 'url', {
      value: responseUrl,
      configurable: true
    });
  }
  return response;
}

function abortXhrSafely(xhr: XMLHttpRequest) {
  try {
    xhr.abort();
  } catch {
    // Ignore abort errors from already-closed or synthetic XHR instances.
  }
}

export type UploadTransportHooks = {
  onBeforeSend?: () => void;
};

export function sendUploadViaXhr(
  input: string,
  init: RequestInit | undefined,
  options: UploadTransportOptions,
  createXhr: () => XMLHttpRequest = () => new XMLHttpRequest(),
  hooks?: UploadTransportHooks
): Promise<Response> {
  const signal = init?.signal ?? undefined;
  if (signal?.aborted) {
    return Promise.reject(new RequestCanceledError());
  }

  const stallTimeoutMs = resolvePhaseTimeoutMs(options.stallTimeoutMs, DEFAULT_UPLOAD_STALL_TIMEOUT_MS);
  const responseTimeoutMs = resolvePhaseTimeoutMs(options.responseTimeoutMs, DEFAULT_UPLOAD_RESPONSE_TIMEOUT_MS);

  return new Promise<Response>((resolve, reject) => {
    let xhr: XMLHttpRequest;
    try {
      xhr = createXhr();
    } catch (error) {
      reject(networkError(error));
      return;
    }

    let state: UploadTransportState = { stage: 'preparing' };

    const isPreparing = () => state.stage === 'preparing';

    const emitProgress = (event: UploadProgressEvent) => {
      if (state.stage === 'settled') return;
      try {
        options.onProgress?.(event);
      } catch {
        // Progress observer errors must never corrupt or orphan transport settlement.
      }
    };

    const detachAllListeners = () => {
      xhr.removeEventListener('readystatechange', onReadyStateChange);
      xhr.removeEventListener('load', onLoad);
      xhr.removeEventListener('error', onError);
      xhr.removeEventListener('abort', onAbort);
      xhr.removeEventListener('timeout', onTimeout);
      xhr.upload?.removeEventListener('progress', onUploadProgress);
      signal?.removeEventListener('abort', onSignalAbort);
    };

    const settle = (finish: (started: boolean) => void) => {
      if (state.stage === 'settled') return;
      const previous = state;
      state = { stage: 'settled' };
      if (previous.stage !== 'preparing') cancelTimer(previous.timer);
      detachAllListeners();
      finish(previous.stage !== 'preparing');
    };

    const cancel = (error: Error) => {
      settle((started) => {
        if (started) abortXhrSafely(xhr);
        reject(error);
      });
    };
    const onTimeout = () => cancel(new RequestTimeoutError());
    const onSignalAbort = () => cancel(new RequestCanceledError());
    const armTimer = (durationMs: number) => (durationMs > 0 ? setTimeout(onTimeout, durationMs) : undefined);

    // RN 0.88.1 only dispatches 'progress' on xhr.upload (never onload) and hardcodes lengthComputable=true.
    const onUploadProgress = (event: ProgressEvent) => {
      if (state.stage !== 'sending' && state.stage !== 'uploading') return;
      const rawLoaded = Number(event.loaded);
      const rawTotal = Number(event.total);
      const loaded = Number.isFinite(rawLoaded) && rawLoaded >= 0 ? rawLoaded : 0;
      const validTotal = Number.isFinite(rawTotal) && rawTotal > 0 && loaded <= rawTotal ? rawTotal : undefined;
      const prevMaxLoaded = state.stage === 'uploading' ? state.maxLoaded : 0;
      const progressRegressed = state.stage === 'uploading' && (state.progressRegressed || loaded < state.maxLoaded);
      const progress = progressRegressed ? { loaded, progressRegressed: true } : { loaded };

      if (validTotal !== undefined && loaded === validTotal) {
        cancelTimer(state.timer);
        state = { stage: 'waiting_response', progressRegressed, timer: armTimer(responseTimeoutMs) };
        emitProgress({ phase: 'waiting-response', ...progress, total: validTotal, indeterminate: true });
        return;
      }

      const progressed = loaded > prevMaxLoaded;
      if (progressed) cancelTimer(state.timer);
      state = {
        stage: 'uploading',
        maxLoaded: Math.max(loaded, prevMaxLoaded),
        progressRegressed,
        timer: progressed ? armTimer(stallTimeoutMs) : state.timer
      };

      if (validTotal !== undefined) {
        emitProgress({
          phase: 'uploading',
          ...progress,
          total: validTotal,
          fraction: Math.min(0.99, loaded / validTotal),
          indeterminate: false
        });
      } else {
        emitProgress({ phase: 'uploading', ...progress, indeterminate: true });
      }
    };

    // Phase observation only: never settles here and never reads xhr.responseURL
    // (RN dispatches HEADERS_RECEIVED before setting responseURL, and DONE+status=200 before error on mid-body drop).
    const onReadyStateChange = () => {
      if (state.stage === 'preparing' || state.stage === 'settled' || state.stage === 'receiving') return;
      if (xhr.readyState !== XHR_HEADERS_RECEIVED) return;

      const progressRegressed =
        state.stage === 'uploading' || state.stage === 'waiting_response' ? state.progressRegressed : false;
      const waiting = state.stage === 'waiting_response';
      if (!waiting) cancelTimer(state.timer);
      state = {
        stage: 'receiving',
        timer: waiting ? state.timer : armTimer(responseTimeoutMs)
      };
      emitProgress({
        phase: 'receiving',
        indeterminate: true,
        ...(progressRegressed ? { progressRegressed: true } : {})
      });
    };

    const onLoad = () => {
      settle(() => {
        try {
          resolve(buildResponseFromXhr(xhr));
        } catch (error) {
          reject(error);
        }
      });
    };

    const onError = () => settle(() => reject(new TypeError('Network request failed')));
    const onAbort = () => settle(() => reject(new RequestCanceledError()));

    let body: XMLHttpRequestBodyInit | null;
    try {
      const method = (init?.method || 'GET').toUpperCase();
      xhr.open(method, input, true);
      xhr.timeout = 0;
      xhr.responseType = 'text';
      xhr.withCredentials = init?.credentials !== 'omit';
      applyRequestHeaders(xhr, init?.headers);
      body = normalizeXhrBody(init?.body);

      // Register readystatechange before xhr.send() so RN sets useIncrementalUpdates = true for readWithProgress.
      xhr.addEventListener('readystatechange', onReadyStateChange);
      xhr.addEventListener('load', onLoad);
      xhr.addEventListener('error', onError);
      xhr.addEventListener('abort', onAbort);
      xhr.addEventListener('timeout', onTimeout);
      xhr.upload?.addEventListener('progress', onUploadProgress);
      signal?.addEventListener('abort', onSignalAbort, { once: true });
    } catch (error) {
      settle(() => reject(networkError(error)));
      return;
    }

    emitProgress({
      phase: 'sending',
      indeterminate: true
    });
    if (!isPreparing()) return;

    try {
      hooks?.onBeforeSend?.();
    } catch (error) {
      settle(() => reject(error));
      return;
    }
    if (!isPreparing()) return;

    state = {
      stage: 'sending',
      timer: armTimer(stallTimeoutMs)
    };
    try {
      xhr.send(body);
    } catch (error) {
      settle(() => reject(networkError(error)));
    }
  });
}
