import { describe, expect, it, vi } from 'vitest';
import {
  cancelRequestTimeoutForFallback,
  fetchWithTimeout,
  isDefinitiveHttpRejection,
  prepareDeferredRequestToSend,
  prepareRequestToSend,
  rejectUnauthorizedResponse,
  uploadTransportFromInit,
  withAbortableTimeout,
  withRequestBeforeSend,
  withUploadTransport,
  RequestCanceledError,
  REQUEST_CANCELED_MESSAGE,
  RequestTimeoutError
} from './request';
import { textFetcher } from '../../../tests/helpers/textFetcher';
import { htmlResponse, withResponseUrl } from '../../../tests/helpers/jsonResponse';
import { yaohuoLoginWithTurnstile } from '../../../tests/helpers/yaohuoLogin';

const REQUEST_TIMEOUT_MESSAGE = '请求超时，请稍后重试';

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

  it('keeps a Yaohuo HTML challenge readable and still rejects an ordinary forum 401', async () => {
    const url = 'https://www.yaohuo.me/bbs/usersuggest.aspx';
    const page = '<form id="challenge-form" action="/cdn-cgi/challenge"></form>';
    const fetcher = (body: string) =>
      rejectUnauthorizedResponse(
        'yaohuo',
        async () => new Response(body, { status: 401, headers: { 'content-type': 'text/html' } })
      );
    const challenge = await fetcher(page)(url);
    await expect(challenge.text()).resolves.toBe(page);
    await expect(fetcher('请先登录')(url)).rejects.toMatchObject({ status: 401, reason: 'http-401' });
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

  it('retains a body-only LINUX DO verification response on a forum write', async () => {
    const fetcher = rejectUnauthorizedResponse(
      'linuxdo',
      async () =>
        new Response('<title>Just a moment...</title>', { status: 401, headers: { 'content-type': 'text/html' } })
    );
    await expect(fetcher('https://linux.do/posts.json', { method: 'POST' })).rejects.toMatchObject({
      verificationRequired: true,
      status: 401
    });
  });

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

  it('always enables the native read-only cookie jar without changing the request', async () => {
    const fetcher = textFetcher('{}');

    await fetchWithTimeout(
      'https://example.com/account',
      {
        method: 'POST',
        credentials: 'include',
        headers: { Cookie: 'session=explicit' },
        body: 'payload'
      },
      { fetcher }
    );

    expect(fetcher).toHaveBeenCalledWith(
      'https://example.com/account',
      expect.objectContaining({
        method: 'POST',
        credentials: 'include',
        headers: { Cookie: 'session=explicit' },
        body: 'payload',
        signal: expect.any(AbortSignal)
      })
    );
  });

  it('passes an abort signal to the fetcher', async () => {
    const fetcher = textFetcher('{}');

    await fetchWithTimeout('https://example.com/feed.json', { headers: { accept: 'application/json' } }, { fetcher });

    expect(fetcher).toHaveBeenCalledWith(
      'https://example.com/feed.json',
      expect.objectContaining({
        headers: { accept: 'application/json' },
        signal: expect.any(AbortSignal)
      })
    );
  });

  it.each(['omit', 'same-origin'] as const)(
    'keeps explicit %s credential policy through the timeout boundary',
    async (credentials) => {
      const fetcher = textFetcher(null);
      await fetchWithTimeout('https://example.invalid/resource', { credentials }, { fetcher });
      expect(fetcher).toHaveBeenCalledWith(
        'https://example.invalid/resource',
        expect.objectContaining({ credentials })
      );
    }
  );

  it('rejects with a clear timeout message when a request exceeds the timeout', async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn(
      (_input: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
          );
        })
    );

    try {
      const request = fetchWithTimeout('https://example.com/feed.json', {}, { fetcher, timeoutMs: 1000 });
      const assertion = expect(request).rejects.toThrow(REQUEST_TIMEOUT_MESSAGE);
      await vi.advanceTimersByTimeAsync(1000);

      await assertion;
      await expect(request).rejects.toBeInstanceOf(RequestTimeoutError);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects with a timeout even when the native fetch ignores abort', async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn(() => new Promise<Response>(() => {}));

    try {
      const request = fetchWithTimeout('https://example.com/feed.json', {}, { fetcher, timeoutMs: 1000 });
      let rejectedMessage = '';
      request.catch((error: unknown) => {
        rejectedMessage = error instanceof Error ? error.message : String(error);
      });

      await vi.advanceTimersByTimeAsync(1000);
      await Promise.resolve();

      expect(rejectedMessage).toBe(REQUEST_TIMEOUT_MESSAGE);
      await expect(request).rejects.toThrow(REQUEST_TIMEOUT_MESSAGE);
      await expect(request).rejects.toBeInstanceOf(RequestTimeoutError);
    } finally {
      vi.useRealTimers();
    }
  });

  it('lets fallback scheduling replace the outer request timeout', async () => {
    vi.useFakeTimers();
    let resolveFallback!: (response: Response) => void;
    const fetcher = vi.fn((_input: string, init?: RequestInit) => {
      cancelRequestTimeoutForFallback(init);
      return new Promise<Response>((resolve) => {
        resolveFallback = resolve;
      });
    });

    try {
      const request = fetchWithTimeout('https://example.com/feed', {}, { fetcher, timeoutMs: 1000 });
      let settled = false;
      void request.finally(() => {
        settled = true;
      });

      await vi.advanceTimersByTimeAsync(2000);
      expect(settled).toBe(false);

      resolveFallback(new Response('ok'));
      await expect(request).resolves.toMatchObject({ ok: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects with a clear cancel message when the caller aborts the request', async () => {
    const controller = new AbortController();
    const fetcher = vi.fn(
      (_input: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
          );
        })
    );

    const request = fetchWithTimeout('https://example.com/feed.json', {}, { fetcher, signal: controller.signal });
    controller.abort();

    await expect(request).rejects.toThrow(REQUEST_CANCELED_MESSAGE);
    await expect(request).rejects.toBeInstanceOf(RequestCanceledError);
  });

  it('rejects with a cancel message even when the native fetch ignores abort', async () => {
    const controller = new AbortController();
    const fetcher = vi.fn(() => new Promise<Response>(() => {}));
    const request = fetchWithTimeout('https://example.com/feed.json', {}, { fetcher, signal: controller.signal });

    controller.abort();

    await expect(request).rejects.toThrow(REQUEST_CANCELED_MESSAGE);
    await expect(request).rejects.toBeInstanceOf(RequestCanceledError);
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
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
    const signal = {
      aborted: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn()
    } as unknown as AbortSignal;
    const fetcher = vi.fn(() => {
      throw new Error('sync failure');
    });

    try {
      await expect(
        fetchWithTimeout('https://example.com/feed.json', {}, { fetcher, signal, timeoutMs: 1000 })
      ).rejects.toThrow('sync failure');

      expect(clearTimeoutSpy).toHaveBeenCalled();
      expect(signal.removeEventListener).toHaveBeenCalledWith('abort', expect.any(Function));
    } finally {
      clearTimeoutSpy.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe('abortable observation ownership', () => {
  it('observes a shared operation through late rejection after its caller cancels', async () => {
    const shared = Promise.withResolvers<string>();
    const parent = new AbortController();
    const canceled = withAbortableTimeout(shared.promise, { signal: parent.signal });
    parent.abort();
    await expect(canceled).rejects.toBeInstanceOf(RequestCanceledError);
    shared.reject(new Error('late underlying failure'));
    await new Promise<void>((resolve) => setImmediate(resolve));
    await expect(withAbortableTimeout(Promise.resolve('ready'))).resolves.toBe('ready');
  });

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
    let activeSignal: AbortSignal | undefined;
    const request = withAbortableTimeout(
      (signal) => {
        activeSignal = signal;
        return pending.promise;
      },
      { signal: parent.signal, timeoutMs: 100, canceledError: () => canceled, timeoutError: () => timedOut }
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
      expect(activeSignal?.aborted).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      await expect(request).rejects.toBe(order === 'caller-first' ? canceled : timedOut);
    } finally {
      pending.resolve('cleanup');
      await Promise.allSettled([request, pending.promise]);
      vi.useRealTimers();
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
        vi.useRealTimers();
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
      await expect(request).rejects.toBeInstanceOf(RequestCanceledError);
    } finally {
      pending.resolve(new Response('cleanup'));
      await Promise.allSettled([request, pending.promise]);
      vi.useRealTimers();
    }
  });
});

describe('composed dispatch proof', () => {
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
          expect(Reflect.ownKeys(prepared!)).not.toContain(Symbol.for('wz.requestDispatchState'));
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

  it('keeps every observer unsent when transport preparation throws synchronously before prepare', async () => {
    const outer = { mayHaveSent: false };
    const inner = { mayHaveSent: false };
    const failure = new Error('synchronous preparation failure');
    const transport = withRequestBeforeSend(
      () => {
        throw failure;
      },
      () => {},
      outer
    );
    const guarded = withRequestBeforeSend(transport, () => {}, inner);
    await expect(guarded('https://example.invalid/proof', { method: 'POST' })).rejects.toBe(failure);
    expect([outer.mayHaveSent, inner.mayHaveSent]).toEqual([false, false]);
  });

  it.each(['signal', 'inner-guard', 'outer-guard'] as const)(
    'does not mark any observer when prepare rejects: %s',
    async (block) => {
      const outer = { mayHaveSent: false };
      const inner = { mayHaveSent: false };
      const controller = new AbortController();
      let admission = true;
      let pending: RequestInit | undefined;
      const order: string[] = [];
      const transport = withRequestBeforeSend(
        async (_input, init) => {
          pending = init;
          return new Response('queued');
        },
        () => {
          order.push('outer');
          if (!admission && block === 'outer-guard') throw new Error('outer stale');
        },
        outer
      );
      const guarded = withRequestBeforeSend(
        transport,
        () => {
          order.push('inner');
          if (!admission && block === 'inner-guard') throw new Error('inner stale');
        },
        inner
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
    const outer = { mayHaveSent: false };
    const inner = { mayHaveSent: false };
    let current = true;
    let sends = 0;
    const transport = withRequestBeforeSend(
      async (_input, init) => {
        prepareRequestToSend(init);
        sends++;
        return new Response('ok');
      },
      () => {
        if (!current) throw new Error('stale');
      },
      outer
    );
    const guarded = withRequestBeforeSend(transport, () => {}, inner);
    await guarded('https://example.invalid/proof', { method: 'POST' });
    current = false;
    await expect(guarded('https://example.invalid/proof', { method: 'POST' })).rejects.toThrow('stale');
    expect(sends).toBe(1);
    expect([outer.mayHaveSent, inner.mayHaveSent]).toEqual([true, true]);
  });

  it('attaches upload transport options via local symbol and strips them in prepareRequestToSend', () => {
    const onProgress = vi.fn();
    const tagged = withUploadTransport(
      { method: 'POST', credentials: 'omit', body: 'payload' },
      { onProgress, stallTimeoutMs: 5_000, responseTimeoutMs: 8_000 }
    );

    expect(uploadTransportFromInit(tagged)).toEqual({
      onProgress,
      stallTimeoutMs: 5_000,
      responseTimeoutMs: 8_000
    });

    const prepared = prepareRequestToSend(tagged);
    expect(prepared).toEqual({ method: 'POST', credentials: 'omit', body: 'payload' });
    expect(uploadTransportFromInit(prepared)).toBeUndefined();
    expect(Reflect.ownKeys(prepared!)).not.toContain(Symbol.for('wz.uploadTransport'));
  });

  it('defers mayHaveSent until commitBeforeSend, strips guard symbols, preserves other symbols, and rechecks abort/identity', async () => {
    const outer = { mayHaveSent: false };
    const inner = { mayHaveSent: false };
    const diagnosticSymbol = Symbol('wz.diagnosticRequest');
    const diagnosticPayload = { traceId: 'trace-1' };
    const controller = new AbortController();
    let current = true;
    const identityError = new Error('stale identity');
    let capturedInit: RequestInit | undefined;

    const transport = withRequestBeforeSend(
      async (_input, init) => {
        capturedInit = init;
        return new Response('ok');
      },
      () => {
        if (!current) throw identityError;
      },
      outer
    );
    const guarded = withRequestBeforeSend(transport, () => {}, inner);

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
    expect(Reflect.ownKeys(prepared.init!)).not.toContain(Symbol.for('wz.requestBeforeSend'));
    expect(Reflect.ownKeys(prepared.init!)).not.toContain(Symbol.for('wz.requestDispatchState'));
    expect(Reflect.ownKeys(prepared.init!)).not.toContain(Symbol.for('wz.uploadTransport'));
    expect((prepared.init as Record<PropertyKey, unknown>)[diagnosticSymbol]).toBe(diagnosticPayload);

    // Identity change before commitBeforeSend rejects with original error and keeps mayHaveSent=false.
    current = false;
    expect(() => prepared.commitBeforeSend()).toThrow(identityError);
    expect([outer.mayHaveSent, inner.mayHaveSent]).toEqual([false, false]);

    // Signal abort before commitBeforeSend rejects with RequestCanceledError and keeps mayHaveSent=false.
    current = true;
    controller.abort();
    expect(() => prepared.commitBeforeSend()).toThrow(RequestCanceledError);
    expect([outer.mayHaveSent, inner.mayHaveSent]).toEqual([false, false]);

    // Fresh non-aborted request commits mayHaveSent=true across all observers on commitBeforeSend().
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

    // Handles undefined init cleanly.
    const empty = prepareDeferredRequestToSend(undefined);
    expect(empty.init).toBeUndefined();
    expect(() => empty.commitBeforeSend()).not.toThrow();
  });

  it('preserves inner RequestTimeoutError after outer timeout handoff while keeping parent abort cancellation', async () => {
    vi.useFakeTimers();
    try {
      const parent = new AbortController();
      const request = fetchWithTimeout(
        'https://example.invalid/upload',
        withUploadTransport({ method: 'POST' }, { responseTimeoutMs: 2_500 }),
        {
          signal: parent.signal,
          timeoutMs: 1_000,
          fetcher: (_input, init) => {
            cancelRequestTimeoutForFallback(init);
            return new Promise<Response>((_resolve, reject) => {
              setTimeout(() => reject(new RequestTimeoutError()), 2_500);
            });
          }
        }
      );
      const assertion = expect(request).rejects.toBeInstanceOf(RequestTimeoutError);
      await vi.advanceTimersByTimeAsync(1_500);
      expect(parent.signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1_000);
      await assertion;
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
