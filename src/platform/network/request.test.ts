import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type Fetcher,
  cancelRequestTimeoutForFallback,
  fetchWithTimeout,
  isDefinitiveHttpRejection,
  prepareDeferredRequestToSend,
  prepareRequestToSend,
  rejectUnauthorizedResponse,
  withAbortableTimeout,
  withRequestBeforeSend,
  withUploadTransport,
  RequestCanceledError,
  RequestTimeoutError
} from './request';
import { pendingFetch } from '../../../tests/helpers/pendingFetch';
import { textFetcher } from '../../../tests/helpers/textFetcher';
import { htmlResponse, withResponseUrl } from '../../../tests/helpers/jsonResponse';
import { yaohuoLoginWithTurnstile } from '../../../tests/helpers/yaohuoLogin';

const REQUEST_TIMEOUT_MESSAGE = '请求超时，请稍后重试';

afterEach(() => {
  if (vi.isFakeTimers()) vi.useRealTimers();
});

describe('Android request helpers', () => {
  it('keeps a timed-out write unsent when asynchronous transport preparation settles later', async () => {
    const prepared = Promise.withResolvers<void>();
    const finished = Promise.withResolvers<void>();
    const dispatch = { mayHaveSent: false };
    const transport = vi.fn(async () => new Response('{}'));
    const fetcher = withRequestBeforeSend(
      async (_input, init) => {
        try {
          await prepared.promise;
          prepareRequestToSend(init);
          return await transport();
        } finally {
          finished.resolve();
        }
      },
      () => undefined,
      dispatch
    );
    await expect(
      fetchWithTimeout('https://example.invalid/write', { method: 'POST' }, { fetcher, timeoutMs: 1 })
    ).rejects.toBeInstanceOf(RequestTimeoutError);
    expect(dispatch.mayHaveSent).toBe(false);
    prepared.resolve();
    await finished.promise;
    expect(transport).not.toHaveBeenCalled();
    expect(dispatch.mayHaveSent).toBe(false);
  });

  it('marks a write as possibly sent only after the final transport guard and strips local metadata', async () => {
    const dispatch = { mayHaveSent: false };
    let current = true;
    let pending: RequestInit | undefined;
    const request = withRequestBeforeSend(
      async (_input, init) => {
        pending = init;
        return new Response('{}');
      },
      () => {
        if (!current) throw new Error('stale');
      },
      dispatch
    );
    await request('https://example.invalid/write', { method: 'POST', body: 'payload' });
    expect(dispatch.mayHaveSent).toBe(false);
    current = false;
    expect(() => prepareRequestToSend(pending)).toThrow('stale');
    expect(dispatch.mayHaveSent).toBe(false);
    current = true;
    expect(prepareRequestToSend(pending)).toEqual({ method: 'POST', body: 'payload' });
    expect(dispatch.mayHaveSent).toBe(true);
  });

  it('keeps a write unsent when its final guard cancels the request', async () => {
    const controller = new AbortController();
    const dispatch = { mayHaveSent: false };
    const guard = vi
      .fn()
      .mockImplementationOnce(() => undefined)
      .mockImplementation(() => controller.abort());
    const request = withRequestBeforeSend(
      async (_url, init) => {
        prepareRequestToSend(init);
        return new Response();
      },
      guard,
      dispatch
    );
    await expect(
      request('https://example.invalid/write', { method: 'POST', signal: controller.signal })
    ).rejects.toThrow(RequestCanceledError);
    expect(dispatch.mayHaveSent).toBe(false);
  });

  it('rejects a raw HTTP 401 only for the request forum origin', async () => {
    const forumUrl = 'https://www.nodeseek.com/api/issue-42';
    const unauthorized = rejectUnauthorizedResponse('nodeseek', textFetcher('<html>login</html>', { status: 401 }));

    await expect(unauthorized(forumUrl)).rejects.toMatchObject({
      status: 401,
      reason: 'http-401'
    });

    for (const [url, status] of [
      ['https://api.nodeimage.com/api/upload', 401],
      ['https://www.nodeseek.com.example.test/api', 401],
      [forumUrl, 403],
      [forumUrl, 429]
    ] as const) {
      const response = new Response('', { status });
      await expect(rejectUnauthorizedResponse('nodeseek', async () => response)(url)).resolves.toBe(response);
    }
  });

  it('recognizes the Yaohuo login document behind a 401 without masking challenge evidence', async () => {
    const input = 'https://www.yaohuo.me/bbs/usersuggest.aspx';
    const loginUrl = 'https://www.yaohuo.me/WapLogin.aspx?back=%2Fbbs%2F&SiteID=1000';
    const classify = (responseUrl: string, extra = '', form = yaohuoLoginWithTurnstile) =>
      rejectUnauthorizedResponse('yaohuo', async () =>
        withResponseUrl(htmlResponse(form + extra, { status: 401 }), responseUrl)
      )(input);
    await expect(classify(loginUrl)).rejects.toMatchObject({ reason: 'http-401' });
    const formatted = yaohuoLoginWithTurnstile.replace('<input', '<pre><input').replace('<div', '</pre><div');
    await expect(classify(loginUrl, '', formatted)).rejects.toMatchObject({ reason: 'http-401' });
    await expect(classify(input)).resolves.toMatchObject({ status: 401 });
    await expect(classify(loginUrl, '<script>window._cf_chl_opt={}</script>')).resolves.toMatchObject({
      status: 401
    });
  });

  it.each([
    ['<script>const sample="window._cf_chl_opt";</script>', false],
    ['<script>const sample=/window._cf_chl_opt/;</script>', false],
    ['<script>/* init */ window /* detect */ ._cf_chl_opt={}</script>', true],
    ['<pre><script>window._cf_chl_opt={}</script></pre>', true],
    ['<script>/* window._cf_chl_opt={} */</script>', false],
    ['<script>// window._cf_chl_opt={}\nstart()</script>', false],
    ['<form id="challenge-form"></form>', true],
    ['<form id = "challenge-form"></form>', true],
    ['<form id=challenge-form></form>', true],
    ['<form id="challenge&#45;form"></form>', true],
    ['<form id="ch&#97;llenge-form"></form>', true],
    ['<textarea><form id="challenge-form"></form></textarea>', false],
    ['<template><form id="challenge-form"></form></template>', false],
    ['<form id="not-a-challenge-form-example"></form>', false],
    ['<div class="cf-turnstile"><input type="hidden" name="cf-turnstile-response"></div>', false],
    ['<!-- <form id="challenge-form"></form> -->', false],
    ['<!-- <form id="challenge-form"></form> --><script></script>', false],
    ['<div data-id="challenge-form"></div>', false]
  ] as const)(
    'uses only real Yaohuo challenge elements in a login 401 with %s (ACCOUNT-01)',
    async (extra, challenge) => {
      const url = 'https://www.yaohuo.me/waplogin.aspx?siteid=1000';
      const login =
        '<form name="login" method="post"><input id="logname" name="logname"><input id="password" name="logpass"></form>';
      const response = withResponseUrl(htmlResponse(login + extra, { status: 401 }), url);
      const result = rejectUnauthorizedResponse('yaohuo', async () => response)(url);
      if (challenge) await expect(result).resolves.toBe(response);
      else await expect(result).rejects.toMatchObject({ reason: 'http-401', status: 401 });
    }
  );

  it.each([
    [401, true],
    [429, true],
    [408, false],
    [409, false],
    [503, false],
    [undefined, false]
  ])('classifies definitive HTTP rejection for status %s as %s', (status, expected) => {
    expect(isDefinitiveHttpRejection(status)).toBe(expected);
  });

  it.each([true, false])('rejects at the deadline (transport honors abort: %s)', async (nativeAbort) => {
    vi.useFakeTimers();
    const request = fetchWithTimeout(
      'https://example.com/feed.json',
      {},
      { fetcher: pendingFetch(nativeAbort), timeoutMs: 1000 }
    );
    await Promise.all([
      expect(request).rejects.toMatchObject({ message: REQUEST_TIMEOUT_MESSAGE }),
      vi.advanceTimersByTimeAsync(1000)
    ]);
    await expect(request).rejects.toBeInstanceOf(RequestTimeoutError);
  });

  it.each(['before-call', 'before-dispatch'] as const)('does not start a canceled fetch: %s', async (timing) => {
    const parent = new AbortController();
    const fetcher = textFetcher('unused');
    if (timing === 'before-call') parent.abort();
    const request = fetchWithTimeout('https://example.invalid', {}, { fetcher, signal: parent.signal });
    if (timing === 'before-dispatch') parent.abort();
    await expect(request).rejects.toBeInstanceOf(RequestCanceledError);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('cleans timers and abort listeners when the fetcher throws synchronously', async () => {
    vi.useFakeTimers();
    const { signal } = new AbortController();
    const add = vi.spyOn(signal, 'addEventListener');
    const remove = vi.spyOn(signal, 'removeEventListener');
    const fetcher = vi.fn(() => {
      throw new Error('sync failure');
    });

    await expect(
      fetchWithTimeout('https://example.com/feed.json', {}, { fetcher, signal, timeoutMs: 1000 })
    ).rejects.toThrow('sync failure');

    expect(vi.getTimerCount()).toBe(0);
    for (const [type, listener] of add.mock.calls) {
      if (type === 'abort') expect(remove).toHaveBeenCalledWith(type, listener);
    }
  });
});

describe('abortable observation ownership', () => {
  it.each(['before-call', 'before-dispatch'] as const)('does not start canceled preparation: %s', async (timing) => {
    const parent = new AbortController();
    const prepare = vi.fn(async () => 'ready');
    if (timing === 'before-call') parent.abort();
    const request = withAbortableTimeout(prepare, { signal: parent.signal });
    if (timing === 'before-dispatch') parent.abort();
    await expect(request).rejects.toBeInstanceOf(RequestCanceledError);
    expect(prepare).not.toHaveBeenCalled();
  });

  it.each(['caller-first', 'deadline-first'] as const)('preserves the first cancellation cause: %s', async (order) => {
    vi.useFakeTimers();
    const parent = new AbortController();
    const pending = Promise.withResolvers<string>();
    const canceled = new Error('caller canceled');
    const timedOut = new Error('observation deadline');
    const timeoutError = vi.fn(() => timedOut);
    const canceledError = vi.fn(() => canceled);
    let activeSignal: AbortSignal | undefined;
    const request = withAbortableTimeout(
      (signal) => {
        activeSignal = signal;
        return pending.promise;
      },
      { signal: parent.signal, timeoutMs: 100, canceledError, timeoutError }
    );
    const rejected = expect(request).rejects.toBe(order === 'caller-first' ? canceled : timedOut);
    try {
      await vi.advanceTimersByTimeAsync(0);
      if (order === 'caller-first') parent.abort();
      await vi.advanceTimersByTimeAsync(100);
      await rejected;
      if (order === 'deadline-first') parent.abort();
      pending.resolve('late underlying result');
      await pending.promise;
      expect(timeoutError).toHaveBeenCalledTimes(order === 'deadline-first' ? 1 : 0);
      expect(canceledError).toHaveBeenCalledTimes(order === 'caller-first' ? 1 : 0);
      expect(activeSignal?.aborted).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      pending.resolve('cleanup');
      await Promise.allSettled([request, pending.promise]);
    }
  });

  it.each(['resolve', 'throw'] as const)(
    'releases its timer and parent listener after an operation %s',
    async (outcome) => {
      vi.useFakeTimers();
      const parent = new AbortController();
      const add = vi.spyOn(parent.signal, 'addEventListener');
      const remove = vi.spyOn(parent.signal, 'removeEventListener');
      const failure = new Error('synchronous preparation failure');
      let activeSignal: AbortSignal | undefined;
      try {
        const request = withAbortableTimeout(
          (signal) => {
            activeSignal = signal;
            if (outcome === 'throw') throw failure;
            return Promise.resolve('ready');
          },
          { signal: parent.signal, timeoutMs: 100 }
        );
        if (outcome === 'throw') await expect(request).rejects.toBe(failure);
        else await expect(request).resolves.toBe('ready');
        expect(remove).toHaveBeenCalledWith('abort', add.mock.calls[0]?.[1]);
        expect(vi.getTimerCount()).toBe(0);
        parent.abort();
        expect(activeSignal?.aborted).toBe(false);
      } finally {
        add.mockRestore();
        remove.mockRestore();
      }
    }
  );

  it('keeps caller cancellation after fallback consumes its outer timeout', async () => {
    vi.useFakeTimers();
    const parent = new AbortController();
    const pending = Promise.withResolvers<Response>();
    const fetcher = vi.fn((_input: string, init?: RequestInit) => {
      cancelRequestTimeoutForFallback(init);
      cancelRequestTimeoutForFallback(init);
      return pending.promise;
    });
    const request = fetchWithTimeout(
      'https://example.invalid/fallback',
      {},
      { fetcher, signal: parent.signal, timeoutMs: 100 }
    );
    const rejected = expect(request).rejects.toBeInstanceOf(RequestCanceledError);
    try {
      await vi.advanceTimersByTimeAsync(200);
      expect(vi.getTimerCount()).toBe(0);
      parent.abort();
      await rejected;
      pending.resolve(new Response('late fallback'));
      await pending.promise;
    } finally {
      pending.resolve(new Response('cleanup'));
      await Promise.allSettled([request, pending.promise]);
    }
  });
});

describe('composed dispatch proof', () => {
  function guardedTransport(dispatch: Fetcher, outerGuard: () => void = () => {}, innerGuard: () => void = () => {}) {
    const outer = { mayHaveSent: false };
    const inner = { mayHaveSent: false };
    const transport = withRequestBeforeSend(dispatch, outerGuard, outer);
    return { outer, inner, guarded: withRequestBeforeSend(transport, innerGuard, inner) };
  }

  it.each(['success', 'sync-throw'] as const)(
    'marks every nested observer after final prepare: %s',
    async (outcome) => {
      const outer = { mayHaveSent: false };
      const inner = { mayHaveSent: false };
      let sends = 0;
      const failure = new Error('synchronous transport failure after prepare');
      const transport = withRequestBeforeSend(
        (_input, init) => {
          const prepared = prepareRequestToSend(init);
          expect(prepared).toStrictEqual({ method: 'POST' });
          sends++;
          if (outcome === 'sync-throw') throw failure;
          return Promise.resolve(new Response('ok'));
        },
        () => {},
        outer
      );
      const guarded = withRequestBeforeSend(
        withRequestBeforeSend(transport, () => {}),
        () => {},
        inner
      );
      if (outcome === 'sync-throw')
        await expect(guarded('https://example.invalid/proof', { method: 'POST' })).rejects.toBe(failure);
      else
        await expect(guarded('https://example.invalid/proof', { method: 'POST' })).resolves.toMatchObject({ ok: true });
      expect(sends).toBe(1);
      expect(outer.mayHaveSent).toBe(true);
      expect(inner.mayHaveSent).toBe(true);
    }
  );

  it.each(['signal', 'inner-guard', 'outer-guard'] as const)(
    'does not mark any observer when prepare rejects: %s',
    async (block) => {
      const controller = new AbortController();
      let admission = true;
      let pending: RequestInit | undefined;
      const order: string[] = [];
      const { outer, inner, guarded } = guardedTransport(
        async (_input, init) => {
          pending = init;
          return new Response('queued');
        },
        () => {
          order.push('outer');
          if (!admission && block === 'outer-guard') throw new Error('outer stale');
        },
        () => {
          order.push('inner');
          if (!admission && block === 'inner-guard') throw new Error('inner stale');
        }
      );
      await guarded('https://example.invalid/proof', { method: 'POST', signal: controller.signal });
      order.length = 0;
      admission = false;
      if (block === 'signal') controller.abort();
      expect(() => prepareRequestToSend(pending)).toThrow(
        block === 'signal' ? '请求已取消' : block === 'inner-guard' ? 'inner stale' : 'outer stale'
      );
      expect(order).toEqual(block === 'signal' ? [] : block === 'inner-guard' ? ['inner'] : ['inner', 'outer']);
      expect([outer.mayHaveSent, inner.mayHaveSent]).toEqual([false, false]);
    }
  );

  it('keeps reused dispatch observers monotonic across a later rejected request', async () => {
    let current = true;
    let sends = 0;
    const { outer, inner, guarded } = guardedTransport(
      async (_input, init) => {
        prepareRequestToSend(init);
        sends++;
        return new Response('ok');
      },
      () => {
        if (!current) throw new Error('stale');
      }
    );
    await guarded('https://example.invalid/proof', { method: 'POST' });
    current = false;
    await expect(guarded('https://example.invalid/proof', { method: 'POST' })).rejects.toThrow('stale');
    expect(sends).toBe(1);
    expect([outer.mayHaveSent, inner.mayHaveSent]).toEqual([true, true]);
  });

  it('defers mayHaveSent until commitBeforeSend, strips guard symbols, preserves other symbols, and rechecks abort/identity', async () => {
    const diagnosticSymbol = Symbol('wz.diagnosticRequest');
    const diagnosticPayload = { traceId: 'trace-1' };
    const controller = new AbortController();
    let current = true;
    const identityError = new Error('stale identity');
    let capturedInit: RequestInit | undefined;

    const { outer, inner, guarded } = guardedTransport(
      async (_input, init) => {
        capturedInit = init;
        return new Response('ok');
      },
      () => {
        if (!current) throw identityError;
      }
    );

    const tagged = withUploadTransport(
      {
        method: 'POST',
        body: 'payload',
        signal: controller.signal,
        [diagnosticSymbol]: diagnosticPayload
      } as RequestInit,
      { stallTimeoutMs: 5_000 }
    );

    await guarded('https://example.invalid/deferred', tagged);

    const prepared = prepareDeferredRequestToSend(capturedInit);
    expect([outer.mayHaveSent, inner.mayHaveSent]).toEqual([false, false]);
    expect(Object.getOwnPropertySymbols(prepared.init!)).toEqual([diagnosticSymbol]);
    expect((prepared.init as Record<PropertyKey, unknown>)[diagnosticSymbol]).toBe(diagnosticPayload);

    current = false;
    expect(() => prepared.commitBeforeSend()).toThrow(identityError);
    expect([outer.mayHaveSent, inner.mayHaveSent]).toEqual([false, false]);

    current = true;
    controller.abort();
    expect(() => prepared.commitBeforeSend()).toThrow(RequestCanceledError);
    expect([outer.mayHaveSent, inner.mayHaveSent]).toEqual([false, false]);

    const freshController = new AbortController();
    await guarded(
      'https://example.invalid/deferred',
      withUploadTransport({ method: 'POST', signal: freshController.signal }, {})
    );
    const freshPrepared = prepareDeferredRequestToSend(capturedInit);
    expect([outer.mayHaveSent, inner.mayHaveSent]).toEqual([false, false]);
    freshPrepared.commitBeforeSend();
    expect([outer.mayHaveSent, inner.mayHaveSent]).toEqual([true, true]);

    // Aborting inside beforeSend without throwing still prevents marking mayHaveSent=true.
    const selfAbortOuter = { mayHaveSent: false };
    const selfAbortController = new AbortController();
    let selfAbortInit: RequestInit | undefined;
    let shouldSelfAbort = false;
    const selfAbortGuarded = withRequestBeforeSend(
      async (_input, init) => {
        selfAbortInit = init;
        return new Response('ok');
      },
      () => {
        if (shouldSelfAbort) selfAbortController.abort();
      },
      selfAbortOuter
    );
    await selfAbortGuarded('https://example.invalid/self-abort', {
      method: 'POST',
      signal: selfAbortController.signal
    });
    const selfAbortPrepared = prepareDeferredRequestToSend(selfAbortInit);
    shouldSelfAbort = true;
    expect(() => selfAbortPrepared.commitBeforeSend()).toThrow(RequestCanceledError);
    expect(selfAbortOuter.mayHaveSent).toBe(false);

    const empty = prepareDeferredRequestToSend(undefined);
    expect(empty.init).toBeUndefined();
    expect(() => empty.commitBeforeSend()).not.toThrow();
  });

  it('lets the inner upload deadline reject the request after timeout handoff', async () => {
    vi.useFakeTimers();
    const parent = new AbortController();
    const innerTimeout = new RequestTimeoutError();
    const settled = vi.fn();
    const request = fetchWithTimeout(
      'https://example.invalid/upload',
      withUploadTransport({ method: 'POST' }, { responseTimeoutMs: 2_500 }),
      {
        signal: parent.signal,
        timeoutMs: 1_000,
        fetcher: (_input, init) => {
          cancelRequestTimeoutForFallback(init);
          return new Promise<Response>((_resolve, reject) => {
            setTimeout(() => reject(innerTimeout), 2_500);
          });
        }
      }
    );
    const rejection = request.finally(settled).then(
      () => undefined,
      (error: unknown) => error
    );
    await vi.advanceTimersByTimeAsync(1_500);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await rejection).toBe(innerTimeout);
    expect(parent.signal.aborted).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});
