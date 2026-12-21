import { FakeUploadXhr } from '../../../tests/helpers/fakeUploadXhr';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const platform = vi.hoisted(() => ({ OS: 'android' }));

vi.mock('react-native', () => ({
  Platform: platform
}));

import {
  cancelRequestTimeoutForFallback,
  fetchWithTimeout,
  RequestCanceledError,
  RequestTimeoutError,
  UPLOAD_SINGLE_SHOT_HEADER,
  uploadTransportFromInit,
  withUploadTransport,
  type UploadTransportOptions,
  type UploadProgressEvent
} from './request';
import { sendUploadViaXhr } from './uploadTransport';

function post(url: string, init: RequestInit = {}, options: UploadTransportOptions = {}) {
  const fake = new FakeUploadXhr();
  const pending = sendUploadViaXhr(url, { method: 'POST', ...init }, options, () => fake.asXhr());
  return { fake, pending };
}

function trackUpload(
  path: string,
  body: string,
  timeouts: Pick<UploadTransportOptions, 'stallTimeoutMs' | 'responseTimeoutMs'> = {}
) {
  const events: UploadProgressEvent[] = [];
  const upload = post(
    'https://example.invalid/' + path,
    { body },
    { ...timeouts, onProgress: (event) => events.push(event) }
  );
  return { ...upload, events };
}

function expectDetached(xhr: FakeUploadXhr) {
  expect(xhr.listenerCount()).toBe(0);
  expect(xhr.upload.listenerCount()).toBe(0);
}

describe('upload transport XHR state machine', () => {
  beforeEach(() => {
    platform.OS = 'android';
  });

  afterEach(() => {
    vi.useRealTimers();
    platform.OS = 'android';
  });

  it('tracks full phase transitions, defers responseURL until load, preserves colons in headers, and attaches single-shot header on Android', async () => {
    const fake = new FakeUploadXhr();
    const events: UploadProgressEvent[] = [];

    const pending = sendUploadViaXhr(
      'https://tc.qdqqd.com/uploadmt',
      {
        method: 'post',
        credentials: 'omit',
        headers: new Headers([
          ['X-API-Key', 'secret-fixture'],
          ['x-wz-upload-single-shot', '0']
        ]),
        body: 'multipart-fixture'
      },
      { onProgress: (event) => events.push(event) },
      () => fake.asXhr()
    );

    expect(fake.method).toBe('POST');
    expect(fake.url).toBe('https://tc.qdqqd.com/uploadmt');
    expect(fake.asyncFlag).toBe(true);
    expect(fake.timeout).toBe(0);
    expect(fake.responseType).toBe('text');
    expect(fake.withCredentials).toBe(false);
    expect(fake.incrementalEventsAtSend).toBe(true);
    expect(fake.sentBody).toBe('multipart-fixture');
    expect(fake.requestHeaders['x-api-key']).toBe('secret-fixture');
    expect(fake.requestHeaders[UPLOAD_SINGLE_SHOT_HEADER.toLowerCase()]).toBe('1');
    expect(events).toEqual([{ phase: 'sending', indeterminate: true }]);

    fake.emitUploadProgress(250, 1000);
    fake.emitUploadProgress(995, 1000);
    fake.emitUploadProgress(1000, 1000);
    fake.emitReceiveResponse(
      200,
      [
        'content-type: application/json; charset=utf-8',
        'location: http://127.0.0.1:39083/sink?param=a:b',
        'date: Tue, 08 Dec 2026 04:30:00 GMT',
        'retry-after: 0',
        'cf-mitigated: challenge',
        ''
      ].join('\r\n'),
      'https://tc.qdqqd.com/uploadmt',
      'OK'
    );
    expect(fake.responseUrlReadStates).toEqual([]);

    fake.emitLoadingChunk('{"data":"https://cdn.example/img.png"}');
    fake.finish('load');

    const response = await pending;
    expect(response.status).toBe(200);
    expect(response.url).toBe('https://tc.qdqqd.com/uploadmt');
    expect(response.headers.get('location')).toBe('http://127.0.0.1:39083/sink?param=a:b');
    expect(response.headers.get('date')).toBe('Tue, 08 Dec 2026 04:30:00 GMT');
    expect(response.headers.get('retry-after')).toBe('0');
    expect(response.headers.get('cf-mitigated')).toBe('challenge');
    expect(await response.clone().text()).toBe('{"data":"https://cdn.example/img.png"}');
    expect(await response.text()).toBe('{"data":"https://cdn.example/img.png"}');
    expect(fake.responseUrlReadStates).toEqual([4]);
    expectDetached(fake);

    expect(events).toEqual([
      { phase: 'sending', indeterminate: true },
      { phase: 'uploading', loaded: 250, total: 1000, fraction: 0.25, indeterminate: false },
      { phase: 'uploading', loaded: 995, total: 1000, fraction: 0.99, indeterminate: false },
      { phase: 'waiting-response', loaded: 1000, total: 1000, indeterminate: true },
      { phase: 'receiving', indeterminate: true }
    ]);
  });

  it.each([
    {
      kind: 'tuple',
      init: {
        credentials: 'include',
        headers: [
          ['X-One', '1'],
          ['X-Two', '2']
        ]
      } satisfies RequestInit,
      expected: { 'x-one': '1', 'x-two': '2' }
    },
    {
      kind: 'record',
      init: { headers: { 'X-Custom': 'val', [UPLOAD_SINGLE_SHOT_HEADER]: '1' } },
      expected: { 'x-custom': 'val' }
    }
  ])('copies $kind headers and omits single-shot header off Android', async ({ init, expected }) => {
    platform.OS = 'ios';
    const url = 'https://example.invalid/upload';
    const { fake, pending } = post(url, init);
    expect(fake.withCredentials).toBe(true);
    expect(fake.requestHeaders).toMatchObject(expected);
    expect(fake.requestHeaders[UPLOAD_SINGLE_SHOT_HEADER.toLowerCase()]).toBeUndefined();
    fake.emitReceiveResponse(200, null, url);
    fake.finish('load');
    await expect(pending).resolves.toMatchObject({ status: 200 });
  });

  it('handles small fast uploads directly from sending to receiving to load and disarms stall timeout', async () => {
    vi.useFakeTimers();
    const { fake, pending, events } = trackUpload('small', 'ok', { stallTimeoutMs: 1_000, responseTimeoutMs: 5_000 });

    await vi.advanceTimersByTimeAsync(500);
    fake.emitReceiveResponse(200, 'content-type: text/plain\r\n', 'https://example.invalid/small');
    await vi.advanceTimersByTimeAsync(2_000);
    fake.emitLoadingChunk('done');
    fake.finish('load');

    const response = await pending;
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('done');
    expect(events).toEqual([
      { phase: 'sending', indeterminate: true },
      { phase: 'receiving', indeterminate: true }
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not settle at HEADERS_RECEIVED or readystatechange(DONE) with status=200 when mid-body drop fires error', async () => {
    let settledCount = 0;
    let rejection: unknown;
    const { fake, pending: request, events } = trackUpload('drop-mid-body', 'payload');
    const pending = request.then(
      () => {
        settledCount += 1;
      },
      (error: unknown) => {
        settledCount += 1;
        rejection = error;
      }
    );

    fake.emitUploadProgress(100, 100);
    fake.emitReceiveResponse(200, 'content-type: application/json\r\n', 'https://example.invalid/drop-mid-body');
    fake.emitLoadingChunk('{"data":"https://partial');
    expect(fake.responseUrlReadStates).toEqual([]);

    // Step 1 of RN __didCompleteResponse on mid-body drop: readyState becomes DONE while status === 200.
    fake.readyState = 4;
    fake.dispatch('readystatechange');
    await Promise.resolve();
    expect(settledCount).toBe(0);

    // Step 2: RN dispatches 'error' (never 'load').
    fake.dispatch('error');
    await pending;

    expect(settledCount).toBe(1);
    expect(rejection).toBeInstanceOf(TypeError);

    // Late duplicate/spurious callbacks are ignored.
    const eventCountBeforeLate = events.length;
    fake.emitUploadProgress(200, 200);
    fake.dispatch('load');
    fake.dispatch('abort');
    fake.dispatch('timeout');
    expect(events).toHaveLength(eventCountBeforeLate);
    expect(settledCount).toBe(1);
  });

  it('survives a slow continuous upload exceeding fixed fetchWithTimeout timeout after handoff', async () => {
    vi.useFakeTimers();
    const fake = new FakeUploadXhr();
    const events: UploadProgressEvent[] = [];

    const uploadInit = withUploadTransport(
      { method: 'POST', body: 'large-body', credentials: 'omit' },
      { onProgress: (event) => events.push(event), stallTimeoutMs: 4_000, responseTimeoutMs: 4_000 }
    );

    const request = fetchWithTimeout('https://example.invalid/slow-upload', uploadInit, {
      timeoutMs: 3_000,
      fetcher: (input, init) => {
        const spec = uploadTransportFromInit(init)!;
        cancelRequestTimeoutForFallback(init);
        return sendUploadViaXhr(input, init, spec, () => fake.asXhr());
      }
    });

    let settled = false;
    void request.finally(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(fake.sendCount).toBe(1);

    // Continuously advance over 7.5s (> 3s fixed timeout and > 4s single stall window).
    for (const loaded of [100, 200, 300, 400, 500]) {
      await vi.advanceTimersByTimeAsync(1_500);
      expect(settled).toBe(false);
      fake.emitUploadProgress(loaded, 600);
    }

    await vi.advanceTimersByTimeAsync(1_000);
    expect(settled).toBe(false);
    fake.emitUploadProgress(600, 600);
    fake.emitReceiveResponse(200, 'content-type: application/json\r\n', 'https://example.invalid/slow-upload');
    fake.emitLoadingChunk('{"ok":true}');
    fake.finish('load');

    const response = await request;
    expect(response.status).toBe(200);
    expect(response.url).toBe('https://example.invalid/slow-upload');
    expect(await response.json()).toEqual({ ok: true });
    expect(vi.getTimerCount()).toBe(0);
    expect(events.map((event) => event.phase)).toEqual([
      'sending',
      'uploading',
      'uploading',
      'uploading',
      'uploading',
      'uploading',
      'waiting-response',
      'receiving'
    ]);
  });

  it('triggers stallTimeoutMs as RequestTimeoutError when loaded stays stagnant or zero and ignores sync abort inside xhr.abort()', async () => {
    vi.useFakeTimers();
    const { fake, pending } = trackUpload('stall', 'payload', {
      stallTimeoutMs: 4_000,
      responseTimeoutMs: 10_000
    });
    const assertion = expect(pending).rejects.toBeInstanceOf(RequestTimeoutError);

    // Repeated loaded=0 must NOT reset stallTimeoutMs.
    await vi.advanceTimersByTimeAsync(1_500);
    fake.emitUploadProgress(0, 1000);
    await vi.advanceTimersByTimeAsync(1_500);
    fake.emitUploadProgress(0, 1000);

    // First real progress resets stallTimeoutMs.
    await vi.advanceTimersByTimeAsync(500);
    fake.emitUploadProgress(200, 1000);

    // Stagnant loaded=200 must NOT reset stallTimeoutMs.
    await vi.advanceTimersByTimeAsync(2_000);
    fake.emitUploadProgress(200, 1000);
    await vi.advanceTimersByTimeAsync(2_000);

    await assertion;
    expect(fake.abortCount).toBe(1);
    expectDetached(fake);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('tracks defensive progressRegressed without resetting stallTimeoutMs', async () => {
    vi.useFakeTimers();
    const { fake, pending, events } = trackUpload('regressed', 'payload', {
      stallTimeoutMs: 3_000,
      responseTimeoutMs: 5_000
    });

    fake.emitUploadProgress(600, 1000);
    await vi.advanceTimersByTimeAsync(1_500);
    fake.emitUploadProgress(200, 1000);
    await vi.advanceTimersByTimeAsync(1_000);
    fake.emitUploadProgress(500, 1000);
    // 500 is still <= maxLoaded(600), so stall timer was not reset; another 500ms reaches 3000ms.
    const assertion = expect(pending).rejects.toBeInstanceOf(RequestTimeoutError);
    await vi.advanceTimersByTimeAsync(500);
    await assertion;

    expect(events).toEqual([
      { phase: 'sending', indeterminate: true },
      { phase: 'uploading', loaded: 600, total: 1000, fraction: 0.6, indeterminate: false },
      { phase: 'uploading', loaded: 200, total: 1000, fraction: 0.2, indeterminate: false, progressRegressed: true },
      { phase: 'uploading', loaded: 500, total: 1000, fraction: 0.5, indeterminate: false, progressRegressed: true }
    ]);
  });

  it('ignores RN lengthComputable=true when total <= 0 and emits indeterminate uploading progress', async () => {
    vi.useFakeTimers();
    const { fake, pending, events } = trackUpload('unknown-total', 'streamed', {
      stallTimeoutMs: 3_000,
      responseTimeoutMs: 5_000
    });

    fake.emitUploadProgress(1024, 0);
    await vi.advanceTimersByTimeAsync(2_000);
    fake.emitUploadProgress(4096, -1);
    await vi.advanceTimersByTimeAsync(2_000);
    fake.emitReceiveResponse(200, null, 'https://example.invalid/unknown-total');
    fake.finish('load');

    await expect(pending).resolves.toMatchObject({ status: 200 });
    expect(events).toEqual([
      { phase: 'sending', indeterminate: true },
      { phase: 'uploading', loaded: 1024, indeterminate: true },
      { phase: 'uploading', loaded: 4096, indeterminate: true },
      { phase: 'receiving', indeterminate: true }
    ]);
    for (const event of events) {
      expect(event.fraction).toBeUndefined();
      expect(event.total).toBeUndefined();
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it('resumes valid progress after loaded exceeds total and switches to response timeout at exact completion', async () => {
    vi.useFakeTimers();
    const { fake, pending, events } = trackUpload('loaded-gt-total', 'streamed', {
      stallTimeoutMs: 4_000,
      responseTimeoutMs: 1_000
    });
    let settled = false;
    void pending.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      }
    );

    // Event 1: loaded > total must be treated as invalid total (indeterminate uploading, stallTimeoutMs active).
    fake.emitUploadProgress(20, 10);
    expect(events).toEqual([
      { phase: 'sending', indeterminate: true },
      { phase: 'uploading', loaded: 20, indeterminate: true }
    ]);
    expect(events[1]?.total).toBeUndefined();
    expect(events[1]?.fraction).toBeUndefined();

    // Advance past responseTimeoutMs (1000ms) while staying within stallTimeoutMs (4000ms).
    await vi.advanceTimersByTimeAsync(2_000);
    expect(settled).toBe(false);

    // Event 2: valid total resumes determinate uploading and resets stallTimeoutMs.
    fake.emitUploadProgress(21, 30);
    expect(events[2]).toEqual({
      phase: 'uploading',
      loaded: 21,
      total: 30,
      fraction: 21 / 30,
      indeterminate: false
    });

    // Advance 3000ms (total 5000ms > 4000ms from Event 1, but < 4000ms since Event 2 reset stallTimeoutMs).
    await vi.advanceTimersByTimeAsync(3_000);
    expect(settled).toBe(false);

    // Event 3: exact loaded === total transitions to waiting-response and arms responseTimeoutMs (1000ms).
    fake.emitUploadProgress(30, 30);
    expect(events[3]).toEqual({
      phase: 'waiting-response',
      loaded: 30,
      total: 30,
      indeterminate: true
    });

    const assertion = expect(pending).rejects.toBeInstanceOf(RequestTimeoutError);
    await vi.advanceTimersByTimeAsync(1_000);
    await assertion;
    expect(fake.abortCount).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('switches to response timeout at headers after over-total and valid progress', async () => {
    vi.useFakeTimers();
    const { fake, events, pending } = trackUpload('loaded-gt-total-headers', 'streamed', {
      stallTimeoutMs: 4_000,
      responseTimeoutMs: 1_000
    });
    fake.emitUploadProgress(20, 10);
    await vi.advanceTimersByTimeAsync(2_000);
    fake.emitUploadProgress(21, 30);
    fake.emitReceiveResponse(200, 'content-type: text/plain\r\n', 'https://example.invalid/loaded-gt-total-headers');
    expect(events.map((event) => event.phase)).toEqual(['sending', 'uploading', 'uploading', 'receiving']);
    const headersTimeout = expect(pending).rejects.toBeInstanceOf(RequestTimeoutError);
    await vi.advanceTimersByTimeAsync(1_000);
    await headersTimeout;
    expect(fake.abortCount).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps the stall timeout after loaded exceeds total with no further progress', async () => {
    vi.useFakeTimers();
    const { fake, pending } = post(
      'https://example.invalid/loaded-gt-total-stall',
      { body: 'streamed' },
      { stallTimeoutMs: 4_000, responseTimeoutMs: 1_000 }
    );
    let stallSettled = false;
    void pending.then(
      () => {
        stallSettled = true;
      },
      () => {
        stallSettled = true;
      }
    );
    await vi.advanceTimersByTimeAsync(500);
    fake.emitUploadProgress(20, 10);
    await vi.advanceTimersByTimeAsync(3_500);
    expect(stallSettled).toBe(false);
    const stallAssertion = expect(pending).rejects.toBeInstanceOf(RequestTimeoutError);
    await vi.advanceTimersByTimeAsync(500);
    await stallAssertion;
    expect(fake.abortCount).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('triggers responseTimeoutMs as RequestTimeoutError when server hangs in waiting_response or receiving without resetting timer', async () => {
    vi.useFakeTimers();
    const hangXhr = new FakeUploadXhr();

    const hangRequest = fetchWithTimeout(
      'https://example.invalid/hang-after-write',
      withUploadTransport({ method: 'POST', body: 'payload' }, { stallTimeoutMs: 1_000, responseTimeoutMs: 3_000 }),
      {
        timeoutMs: 1_000,
        fetcher: (input, init) => {
          const spec = uploadTransportFromInit(init)!;
          cancelRequestTimeoutForFallback(init);
          return sendUploadViaXhr(input, init, spec, () => hangXhr.asXhr());
        }
      }
    );
    const hangAssertion = expect(hangRequest).rejects.toBeInstanceOf(RequestTimeoutError);

    await vi.advanceTimersByTimeAsync(0);
    // First upload progress completes body write -> waiting_response disarms 1s stall and arms 3s response timeout.
    hangXhr.emitUploadProgress(500, 500);
    await vi.advanceTimersByTimeAsync(2_000);
    // Late duplicate upload progress must not reset responseTimeoutMs.
    hangXhr.emitUploadProgress(500, 500);
    // HEADERS_RECEIVED transitions waiting_response -> receiving WITHOUT resetting responseTimeoutMs.
    hangXhr.emitReceiveResponse(200, 'content-type: application/json\r\n', 'https://example.invalid/hang-after-write');
    await vi.advanceTimersByTimeAsync(1_000);

    await hangAssertion;
    expect(hangXhr.abortCount).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects with RequestCanceledError on parent abort (pre-aborted, mid-upload, and sync-in-onProgress) and drops late events', async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    const createXhr = vi.fn(() => new FakeUploadXhr().asXhr());
    const preEvents: UploadProgressEvent[] = [];
    await expect(
      sendUploadViaXhr(
        'https://example.invalid/pre-aborted',
        { method: 'POST', signal: preAborted.signal },
        { onProgress: (event) => preEvents.push(event) },
        createXhr
      )
    ).rejects.toBeInstanceOf(RequestCanceledError);
    expect(createXhr).not.toHaveBeenCalled();
    expect(preEvents).toEqual([]);

    // Mid-upload abort.
    const midController = new AbortController();
    const midXhr = new FakeUploadXhr();
    const midEvents: UploadProgressEvent[] = [];
    const midPending = sendUploadViaXhr(
      'https://example.invalid/mid-abort',
      { method: 'POST', body: 'payload', signal: midController.signal },
      { onProgress: (event) => midEvents.push(event) },
      () => midXhr.asXhr()
    );
    midXhr.emitUploadProgress(300, 1000);
    midController.abort();
    await expect(midPending).rejects.toBeInstanceOf(RequestCanceledError);
    expect(midXhr.abortCount).toBe(1);
    expectDetached(midXhr);

    // Late callbacks after cancellation must be ignored.
    const countBeforeLate = midEvents.length;
    midXhr.emitUploadProgress(1000, 1000);
    midXhr.emitReceiveResponse(200, null, 'https://example.invalid/mid-abort');
    midXhr.finish('load');
    expect(midEvents).toHaveLength(countBeforeLate);

    // Synchronous abort inside initial 'sending' onProgress prevents xhr.send(), xhr.abort(), and onBeforeSend().
    const syncController = new AbortController();
    const syncXhr = new FakeUploadXhr();
    const onBeforeSend = vi.fn();
    const syncPending = sendUploadViaXhr(
      'https://example.invalid/sync-abort',
      { method: 'POST', body: 'payload', signal: syncController.signal },
      {
        onProgress: (event) => {
          if (event.phase === 'sending') syncController.abort();
        }
      },
      () => syncXhr.asXhr(),
      { onBeforeSend }
    );
    await expect(syncPending).rejects.toBeInstanceOf(RequestCanceledError);
    expect(syncXhr.sendCount).toBe(0);
    expect(syncXhr.abortCount).toBe(0);
    expect(onBeforeSend).not.toHaveBeenCalled();
    expectDetached(syncXhr);
  });

  it('invokes onBeforeSend only after local prep and sending progress, preserves exact errors, and skips xhr.send on failure', async () => {
    vi.useFakeTimers();

    // Exact identity error from onBeforeSend is preserved (not wrapped in TypeError) and xhr.send/abort are never called.
    const identityError = new Error('stale account identity');
    const identityXhr = new FakeUploadXhr();
    const order: string[] = [];
    const identityPending = sendUploadViaXhr(
      'https://example.invalid/before-send-identity',
      { method: 'POST', body: 'payload' },
      {
        onProgress: (event) => {
          order.push(`progress:${event.phase}`);
        },
        stallTimeoutMs: 3_000
      },
      () => identityXhr.asXhr(),
      {
        onBeforeSend: () => {
          order.push('beforeSend');
          throw identityError;
        }
      }
    );
    await expect(identityPending).rejects.toBe(identityError);
    expect(order).toEqual(['progress:sending', 'beforeSend']);
    expect(identityXhr.sendCount).toBe(0);
    expect(identityXhr.abortCount).toBe(0);
    expectDetached(identityXhr);
    expect(vi.getTimerCount()).toBe(0);

    // RequestCanceledError from onBeforeSend is preserved and skips xhr.send/abort.
    const cancelError = new RequestCanceledError();
    const cancelXhr = new FakeUploadXhr();
    const cancelPending = sendUploadViaXhr(
      'https://example.invalid/before-send-cancel',
      { method: 'POST', body: 'payload' },
      {},
      () => cancelXhr.asXhr(),
      {
        onBeforeSend: () => {
          throw cancelError;
        }
      }
    );
    await expect(cancelPending).rejects.toBe(cancelError);
    expect(cancelXhr.sendCount).toBe(0);
    expect(cancelXhr.abortCount).toBe(0);
    expectDetached(cancelXhr);
    expect(vi.getTimerCount()).toBe(0);

    // Local XHR prep failure (ReadableStream body) never invokes onBeforeSend.
    if (typeof ReadableStream !== 'undefined') {
      const prepXhr = new FakeUploadXhr();
      const prepBeforeSend = vi.fn();
      await expect(
        sendUploadViaXhr(
          'https://example.invalid/stream-body',
          { method: 'POST', body: new ReadableStream() },
          {},
          () => prepXhr.asXhr(),
          { onBeforeSend: prepBeforeSend }
        )
      ).rejects.toBeInstanceOf(TypeError);
      expect(prepBeforeSend).not.toHaveBeenCalled();
      expect(prepXhr.sendCount).toBe(0);
      expect(prepXhr.abortCount).toBe(0);
    }

    // Sync throw inside xhr.send() happens AFTER onBeforeSend has committed and cleans up stall timer.
    const sendThrowXhr = new FakeUploadXhr();
    sendThrowXhr.throwOnSend = new Error('socket write failed');
    const committedBeforeSend = vi.fn();
    await expect(
      sendUploadViaXhr(
        'https://example.invalid/send-throw',
        { method: 'POST', body: 'payload' },
        { stallTimeoutMs: 3_000 },
        () => sendThrowXhr.asXhr(),
        { onBeforeSend: committedBeforeSend }
      )
    ).rejects.toBeInstanceOf(TypeError);
    expect(committedBeforeSend).toHaveBeenCalledTimes(1);
    expect(sendThrowXhr.sendCount).toBe(1);
    expectDetached(sendThrowXhr);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ['timeout', 't', RequestTimeoutError],
    ['abort', 'a', RequestCanceledError]
  ] as const)('rejects a native %s event', async (event, path, error) => {
    const { fake, pending } = post('https://example.invalid/' + path);
    fake.finish(event);
    await expect(pending).rejects.toBeInstanceOf(error);
  });

  it.each([204, 205, 304])('drops the response body for %i', async (status) => {
    const url = 'https://example.invalid/null-body';
    const { fake, pending } = post(url);
    fake.emitReceiveResponse(status, 'x-test: ok\r\n', url);
    fake.responseText = 'ignored-body';
    fake.finish('load');
    const response = await pending;
    expect(response.status).toBe(status);
    expect(response.url).toBe(url);
    expect(await response.text()).toBe('');
  });

  it('keeps status, location and original URL on a 307 redirect', async () => {
    const url = 'http://127.0.0.1:39082/redirect-307';
    const { fake, pending } = post(url);
    fake.emitReceiveResponse(307, 'Location: http://127.0.0.1:39083/sink\r\n', url);
    fake.finish('load');
    const response = await pending;
    expect(response.status).toBe(307);
    expect(response.url).toBe(url);
    expect(response.headers.get('location')).toBe('http://127.0.0.1:39083/sink');
  });

  it('leaves the response URL empty when the native response has none', async () => {
    const { fake, pending } = post('https://example.invalid/no-url');
    fake.emitReceiveResponse(200, null, undefined);
    fake.finish('load');
    expect((await pending).url).toBe('');
  });

  it.each([0, 199, 600, Number.NaN])('rejects an invalid HTTP status %s', async (status) => {
    const url = 'https://example.invalid/bad';
    const { fake, pending } = post(url);
    fake.emitReceiveResponse(status, null, url);
    fake.finish('load');
    await expect(pending).rejects.toBeInstanceOf(TypeError);
  });

  it('cleans up listeners and timers on synchronous send failure', async () => {
    vi.useFakeTimers();
    const throwXhr = new FakeUploadXhr();
    throwXhr.throwOnSend = new Error('native send boom');
    await expect(
      sendUploadViaXhr('https://example.invalid/throw', { method: 'POST', body: 'x' }, {}, () => throwXhr.asXhr())
    ).rejects.toBeInstanceOf(TypeError);
    expectDetached(throwXhr);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('settles uploads even when the observer throws', async () => {
    vi.useFakeTimers();
    const { fake, pending } = post(
      'https://example.invalid/observer-error',
      { body: 'x' },
      {
        onProgress: () => {
          throw new Error('ui observer bug');
        }
      }
    );
    fake.emitUploadProgress(50, 100);
    fake.emitReceiveResponse(200, null, 'https://example.invalid/observer-error');
    fake.finish('load');
    await expect(pending).resolves.toMatchObject({ status: 200 });
  });
});
