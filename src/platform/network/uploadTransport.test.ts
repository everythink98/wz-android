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
  RequestTimeoutError
} from './request';
import {
  sendUploadViaXhr,
  UPLOAD_SINGLE_SHOT_HEADER,
  uploadTransportFromInit,
  withUploadTransport,
  type UploadProgressEvent
} from './uploadTransport';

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
    expect(fake.listenerCount()).toBe(0);
    expect(fake.upload.listenerCount()).toBe(0);

    expect(events).toEqual([
      { phase: 'sending', indeterminate: true },
      { phase: 'uploading', loaded: 250, total: 1000, fraction: 0.25, indeterminate: false },
      { phase: 'uploading', loaded: 995, total: 1000, fraction: 0.99, indeterminate: false },
      { phase: 'waiting-response', loaded: 1000, total: 1000, indeterminate: true },
      { phase: 'receiving', indeterminate: true }
    ]);
  });

  it('copies tuple and record headers and omits single-shot header off Android', async () => {
    platform.OS = 'ios';
    const tupleXhr = new FakeUploadXhr();
    const tuplePending = sendUploadViaXhr(
      'https://example.invalid/upload',
      {
        method: 'POST',
        credentials: 'include',
        headers: [
          ['X-One', '1'],
          ['X-Two', '2']
        ]
      },
      {},
      () => tupleXhr.asXhr()
    );
    expect(tupleXhr.withCredentials).toBe(true);
    expect(tupleXhr.requestHeaders['x-one']).toBe('1');
    expect(tupleXhr.requestHeaders['x-two']).toBe('2');
    expect(tupleXhr.requestHeaders[UPLOAD_SINGLE_SHOT_HEADER.toLowerCase()]).toBeUndefined();
    tupleXhr.emitReceiveResponse(200, null, 'https://example.invalid/upload');
    tupleXhr.finish('load');
    await expect(tuplePending).resolves.toMatchObject({ status: 200 });

    const recordXhr = new FakeUploadXhr();
    const recordPending = sendUploadViaXhr(
      'https://example.invalid/upload',
      {
        method: 'POST',
        headers: { 'X-Custom': 'val', [UPLOAD_SINGLE_SHOT_HEADER]: '1' }
      },
      {},
      () => recordXhr.asXhr()
    );
    expect(recordXhr.withCredentials).toBe(true);
    expect(recordXhr.requestHeaders['x-custom']).toBe('val');
    expect(recordXhr.requestHeaders[UPLOAD_SINGLE_SHOT_HEADER.toLowerCase()]).toBeUndefined();
    recordXhr.emitReceiveResponse(200, null, 'https://example.invalid/upload');
    recordXhr.finish('load');
    await expect(recordPending).resolves.toMatchObject({ status: 200 });
  });

  it('handles small fast uploads directly from sending to receiving to load and disarms stall timeout', async () => {
    vi.useFakeTimers();
    const fake = new FakeUploadXhr();
    const events: UploadProgressEvent[] = [];

    const pending = sendUploadViaXhr(
      'https://example.invalid/small',
      { method: 'POST', body: 'ok' },
      { onProgress: (event) => events.push(event), stallTimeoutMs: 1_000, responseTimeoutMs: 5_000 },
      () => fake.asXhr()
    );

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
    const fake = new FakeUploadXhr();
    const events: UploadProgressEvent[] = [];
    let settledCount = 0;
    let rejection: unknown;

    const pending = sendUploadViaXhr(
      'https://example.invalid/drop-mid-body',
      { method: 'POST', body: 'payload' },
      { onProgress: (event) => events.push(event) },
      () => fake.asXhr()
    ).then(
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
    const fake = new FakeUploadXhr();
    const events: UploadProgressEvent[] = [];

    const pending = sendUploadViaXhr(
      'https://example.invalid/stall',
      { method: 'POST', body: 'payload' },
      { onProgress: (event) => events.push(event), stallTimeoutMs: 4_000, responseTimeoutMs: 10_000 },
      () => fake.asXhr()
    );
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
    expect(fake.listenerCount()).toBe(0);
    expect(fake.upload.listenerCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('tracks defensive progressRegressed without resetting stallTimeoutMs', async () => {
    vi.useFakeTimers();
    const fake = new FakeUploadXhr();
    const events: UploadProgressEvent[] = [];

    const pending = sendUploadViaXhr(
      'https://example.invalid/regressed',
      { method: 'POST', body: 'payload' },
      { onProgress: (event) => events.push(event), stallTimeoutMs: 3_000, responseTimeoutMs: 5_000 },
      () => fake.asXhr()
    );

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
    const fake = new FakeUploadXhr();
    const events: UploadProgressEvent[] = [];

    const pending = sendUploadViaXhr(
      'https://example.invalid/unknown-total',
      { method: 'POST', body: 'streamed' },
      { onProgress: (event) => events.push(event), stallTimeoutMs: 3_000, responseTimeoutMs: 5_000 },
      () => fake.asXhr()
    );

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

  it('treats loaded > total as invalid total (indeterminate uploading + stallTimeoutMs) and resumes valid progress until exact completion or HEADERS_RECEIVED', async () => {
    vi.useFakeTimers();
    const fake = new FakeUploadXhr();
    const events: UploadProgressEvent[] = [];

    const pending = sendUploadViaXhr(
      'https://example.invalid/loaded-gt-total',
      { method: 'POST', body: 'streamed' },
      { onProgress: (event) => events.push(event), stallTimeoutMs: 4_000, responseTimeoutMs: 1_000 },
      () => fake.asXhr()
    );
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

    // HEADERS_RECEIVED after loaded > total + valid progress also switches to receiving with responseTimeoutMs.
    const headersXhr = new FakeUploadXhr();
    const headersEvents: UploadProgressEvent[] = [];
    const headersPending = sendUploadViaXhr(
      'https://example.invalid/loaded-gt-total-headers',
      { method: 'POST', body: 'streamed' },
      { onProgress: (event) => headersEvents.push(event), stallTimeoutMs: 4_000, responseTimeoutMs: 1_000 },
      () => headersXhr.asXhr()
    );
    headersXhr.emitUploadProgress(20, 10);
    await vi.advanceTimersByTimeAsync(2_000);
    headersXhr.emitUploadProgress(21, 30);
    headersXhr.emitReceiveResponse(
      200,
      'content-type: text/plain\r\n',
      'https://example.invalid/loaded-gt-total-headers'
    );
    expect(headersEvents.map((event) => event.phase)).toEqual(['sending', 'uploading', 'uploading', 'receiving']);
    const headersTimeout = expect(headersPending).rejects.toBeInstanceOf(RequestTimeoutError);
    await vi.advanceTimersByTimeAsync(1_000);
    await headersTimeout;
    expect(headersXhr.abortCount).toBe(1);
    expect(vi.getTimerCount()).toBe(0);

    // Stalling after loaded > total fires stallTimeoutMs (4000ms), NOT responseTimeoutMs (1000ms).
    const stallXhr = new FakeUploadXhr();
    const stallPending = sendUploadViaXhr(
      'https://example.invalid/loaded-gt-total-stall',
      { method: 'POST', body: 'streamed' },
      { stallTimeoutMs: 4_000, responseTimeoutMs: 1_000 },
      () => stallXhr.asXhr()
    );
    let stallSettled = false;
    void stallPending.then(
      () => {
        stallSettled = true;
      },
      () => {
        stallSettled = true;
      }
    );
    await vi.advanceTimersByTimeAsync(500);
    stallXhr.emitUploadProgress(20, 10);
    await vi.advanceTimersByTimeAsync(3_500);
    expect(stallSettled).toBe(false);
    const stallAssertion = expect(stallPending).rejects.toBeInstanceOf(RequestTimeoutError);
    await vi.advanceTimersByTimeAsync(500);
    await stallAssertion;
    expect(stallXhr.abortCount).toBe(1);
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
    expect(midXhr.listenerCount()).toBe(0);
    expect(midXhr.upload.listenerCount()).toBe(0);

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
    expect(syncXhr.listenerCount()).toBe(0);
    expect(syncXhr.upload.listenerCount()).toBe(0);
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
    expect(identityXhr.listenerCount()).toBe(0);
    expect(identityXhr.upload.listenerCount()).toBe(0);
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
    expect(cancelXhr.listenerCount()).toBe(0);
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
    expect(sendThrowXhr.listenerCount()).toBe(0);
    expect(sendThrowXhr.upload.listenerCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('handles native timeout/abort events, null-body statuses, 3xx redirects, invalid statuses, missing responseURL, and sync send errors', async () => {
    // Native timeout event.
    const timeoutXhr = new FakeUploadXhr();
    const timeoutPending = sendUploadViaXhr('https://example.invalid/t', { method: 'POST' }, {}, () =>
      timeoutXhr.asXhr()
    );
    timeoutXhr.finish('timeout');
    await expect(timeoutPending).rejects.toBeInstanceOf(RequestTimeoutError);

    // External xhr abort event.
    const abortXhr = new FakeUploadXhr();
    const abortPending = sendUploadViaXhr('https://example.invalid/a', { method: 'POST' }, {}, () => abortXhr.asXhr());
    abortXhr.finish('abort');
    await expect(abortPending).rejects.toBeInstanceOf(RequestCanceledError);

    // Null-body statuses (204, 205, 304).
    for (const status of [204, 205, 304]) {
      const fake = new FakeUploadXhr();
      const pending = sendUploadViaXhr('https://example.invalid/null-body', { method: 'POST' }, {}, () => fake.asXhr());
      fake.emitReceiveResponse(status, 'x-test: ok\r\n', 'https://example.invalid/null-body');
      fake.responseText = 'ignored-body';
      fake.finish('load');
      const response = await pending;
      expect(response.status).toBe(status);
      expect(response.url).toBe('https://example.invalid/null-body');
      expect(await response.text()).toBe('');
    }

    // 307 redirect keeps status, Location, and origin responseURL.
    const redirectXhr = new FakeUploadXhr();
    const redirectPending = sendUploadViaXhr('http://127.0.0.1:39082/redirect-307', { method: 'POST' }, {}, () =>
      redirectXhr.asXhr()
    );
    redirectXhr.emitReceiveResponse(
      307,
      'Location: http://127.0.0.1:39083/sink\r\n',
      'http://127.0.0.1:39082/redirect-307'
    );
    redirectXhr.finish('load');
    const redirectResponse = await redirectPending;
    expect(redirectResponse.status).toBe(307);
    expect(redirectResponse.url).toBe('http://127.0.0.1:39082/redirect-307');
    expect(redirectResponse.headers.get('location')).toBe('http://127.0.0.1:39083/sink');

    // Missing responseURL leaves response.url empty (never fabricates from input).
    const emptyUrlXhr = new FakeUploadXhr();
    const emptyUrlPending = sendUploadViaXhr('https://example.invalid/no-url', { method: 'POST' }, {}, () =>
      emptyUrlXhr.asXhr()
    );
    emptyUrlXhr.emitReceiveResponse(200, null, undefined);
    emptyUrlXhr.finish('load');
    const emptyUrlResponse = await emptyUrlPending;
    expect(emptyUrlResponse.url).toBe('');

    // Invalid HTTP statuses reject with TypeError.
    for (const invalidStatus of [0, 199, 600, Number.NaN]) {
      const badXhr = new FakeUploadXhr();
      const badPending = sendUploadViaXhr('https://example.invalid/bad', { method: 'POST' }, {}, () => badXhr.asXhr());
      badXhr.emitReceiveResponse(invalidStatus, null, 'https://example.invalid/bad');
      badXhr.finish('load');
      await expect(badPending).rejects.toBeInstanceOf(TypeError);
    }

    // Synchronous xhr.send() error cleans up timers & listeners and rejects with TypeError.
    vi.useFakeTimers();
    const throwXhr = new FakeUploadXhr();
    throwXhr.throwOnSend = new Error('native send boom');
    await expect(
      sendUploadViaXhr('https://example.invalid/throw', { method: 'POST', body: 'x' }, {}, () => throwXhr.asXhr())
    ).rejects.toBeInstanceOf(TypeError);
    expect(throwXhr.listenerCount()).toBe(0);
    expect(throwXhr.upload.listenerCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);

    // Throwing progress observer never corrupts upload settlement.
    const resilientXhr = new FakeUploadXhr();
    const resilientPending = sendUploadViaXhr(
      'https://example.invalid/observer-error',
      { method: 'POST', body: 'x' },
      {
        onProgress: () => {
          throw new Error('ui observer bug');
        }
      },
      () => resilientXhr.asXhr()
    );
    resilientXhr.emitUploadProgress(50, 100);
    resilientXhr.emitReceiveResponse(200, null, 'https://example.invalid/observer-error');
    resilientXhr.finish('load');
    await expect(resilientPending).resolves.toMatchObject({ status: 200 });
  });
});
