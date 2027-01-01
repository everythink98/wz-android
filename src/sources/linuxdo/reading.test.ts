import { casePairs } from '../../../tests/helpers/casePairs';
import { captureDiagnosticEvents } from '../../../tests/helpers/diagnosticEvents';
import { createDiscourseReadingClock } from '../../../tests/helpers/discourseReadingClock';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QueryClient } from '@tanstack/react-query';
import { createDiscourseReadingRuntime } from '@/sources/discourseReadingRuntime';
import { createLinuxDoReadingSender } from '@/sources/readingDelivery';
import { collectLinuxDoReading, getLinuxDoReadingBatch } from './reading';
import { recordLinuxDoFeedReading } from './feedReadingEvidence';
import { browserFetchIntentFromInit } from '@/platform/network/browserFetchIntent';
import { prepareRequestToSend, type Fetcher } from '@/platform/network/request';
import { fetchLinuxDoJson } from './reader';
import { createLinuxDoWebViewFallbackFetcher } from './browserFallback';
import {
  beginDiagnosticTrace,
  diagnosticRequestFields,
  diagnosticTraceForRequest,
  setDiagnosticWriter,
  withDiagnosticFetcher,
  withNativeDiagnosticRequest
} from '@/platform/diagnostics/diagnostics';

const batch = { topicId: '12', topicTime: 1000, timings: { 1: 1000, 40: 1000 } };
const json = (value: unknown, status = 200, headers = {}) => new Response(JSON.stringify(value), { status, headers });

afterEach(() => {
  setDiagnosticWriter(null);
  vi.useRealTimers();
});

function setupReadingRuntime(fetcher: Fetcher) {
  vi.useFakeTimers();
  const { now, advance } = createDiscourseReadingClock();
  const scope = () => 'alice';
  const sender = createLinuxDoReadingSender({ fetcher, scope, userAgent: () => 'fixture-agent' });
  const runtime = createDiscourseReadingRuntime({
    onVerificationRequired: () => undefined,
    queryClient: new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } }),
    scope,
    send: (batch, identity, signal, context) =>
      sender(batch, identity, signal, undefined, context.recovery, context.beforePost),
    now
  });
  return { runtime, advance };
}

describe('LinuxDo feed reading observations', () => {
  it('keeps trusted progress but only backfills selected public rows using one selection per response', () => {
    const getSelectedFeedTopicIds = vi.fn(() => new Set(['2', '3', '4']));
    const context = { operation: 'feed', source: 'all', scope: 'alice', state: {}, getSelectedFeedTopicIds } as const;
    const reading = { topicId: '1', lastReadPostNumber: 7 };
    const topic = { source: 'linuxdo', id: '1', title: '', author: '', url: '', createdAt: '', reading } as const;
    recordLinuxDoFeedReading(topic, { last_read_post_number: 7 }, 'alice');
    const result = {
      items: [{ source: 'linuxdo', id: '6' }],
      topicUpdates: [
        topic,
        { source: 'linuxdo', id: '2', pinned: true },
        { source: 'linuxdo', id: '3', isPrivateMessage: true, reading: { topicId: '3', lastReadPostNumber: 8 } },
        { source: 'linuxdo', id: '4' },
        { source: 'linuxdo', id: '5' }
      ]
    };
    const { snapshots, missing } = collectLinuxDoReading(result, context);
    expect(snapshots).toEqual([reading]);
    expect([...missing]).toEqual(['6', '4']);
    expect(getSelectedFeedTopicIds).toHaveBeenCalledTimes(1);
  });
});

describe('LinuxDo reading transport', () => {
  it('lets another active reading batch finish when the first waiter cancels during token lookup', async () => {
    const first = new AbortController();
    const entered = Promise.withResolvers<void>();
    let lookups = 0;
    const fetcher = vi.fn<Fetcher>(async (url, init) => {
      if (!url.endsWith('/session/csrf')) return new Response('');
      if (++lookups > 1) return json({ csrf: 'fixture' });
      entered.resolve();
      return new Promise<Response>((_, reject) =>
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      );
    });
    const send = createLinuxDoReadingSender({ fetcher, scope: () => 'alice', userAgent: () => 'fixture' });
    const canceled = send(batch, 'alice', first.signal).catch((error: unknown) => error);
    await entered.promise;
    const active = send(batch, 'alice', new AbortController().signal);
    first.abort();
    await expect(canceled).resolves.toBeInstanceOf(Error);
    await expect(active).resolves.toBeUndefined();
    expect(fetcher.mock.calls.filter(([url]) => url.endsWith('/topics/timings'))).toHaveLength(1);
  });
  it('obtains a new CSRF token when the User-Agent changes within the same identity', async () => {
    let agent = 'first-agent';
    let token = 0;
    const fetcher = vi.fn<Fetcher>(async (url) =>
      url.endsWith('/session/csrf') ? json({ csrf: `token-${++token}` }) : new Response('')
    );
    const send = createLinuxDoReadingSender({ fetcher, scope: () => 'alice', userAgent: () => agent });
    await send(batch, 'alice', new AbortController().signal);
    agent = 'second-agent';
    await send(batch, 'alice', new AbortController().signal);
    await send(batch, 'alice', new AbortController().signal);
    expect(fetcher.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
      '/session/csrf',
      '/topics/timings',
      '/session/csrf',
      '/topics/timings',
      '/topics/timings'
    ]);
    expect(fetcher.mock.calls.slice(2).map(([, init]) => new Headers(init?.headers).get('User-Agent'))).toEqual([
      'second-agent',
      'second-agent',
      'second-agent'
    ]);
    expect(
      fetcher.mock.calls
        .filter(([url]) => url.endsWith('/topics/timings'))
        .map(([, init]) => new Headers(init?.headers).get('X-CSRF-Token'))
    ).toEqual(['token-1', 'token-2', 'token-2']);
  });

  it('keeps a newer identity token when an older identity token request rejects', async () => {
    let identity = 'alice';
    const pending = Promise.withResolvers<Response>();
    const failure = new Error('old token failed');
    const fetcher = vi
      .fn<Fetcher>()
      .mockImplementationOnce(() => pending.promise)
      .mockImplementation(async (url) =>
        url.endsWith('/session/csrf') ? json({ csrf: 'bob-token' }) : new Response('')
      );
    const send = createLinuxDoReadingSender({ fetcher, scope: () => identity, userAgent: () => 'fixture-agent' });
    const old = send(batch, 'alice', new AbortController().signal);
    const rejected = expect(old).rejects.toBe(failure);
    try {
      await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
      identity = 'bob';
      await send(batch, 'bob', new AbortController().signal);
      pending.reject(failure);
      await rejected;
      await send(batch, 'bob', new AbortController().signal);
      expect(fetcher.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
        '/session/csrf',
        '/session/csrf',
        '/topics/timings',
        '/topics/timings'
      ]);
      expect(
        fetcher.mock.calls
          .filter(([url]) => url.endsWith('/topics/timings'))
          .map(([, init]) => new Headers(init?.headers).get('X-CSRF-Token'))
      ).toEqual(['bob-token', 'bob-token']);
    } finally {
      pending.reject(failure);
      await Promise.allSettled([old]);
    }
  });

  it('stops after two explicit invalid-CSRF replies instead of retrying a third timings POST', async () => {
    const fetcher = vi.fn<Fetcher>(async (url) =>
      url.endsWith('/session/csrf') ? json({ csrf: 'fixture' }) : json({ errors: ['CSRF token invalid'] }, 403)
    );
    const send = createLinuxDoReadingSender({ fetcher, scope: () => 'alice', userAgent: () => 'fixture-agent' });
    await expect(send(batch, 'alice', new AbortController().signal)).rejects.toMatchObject({ status: 403 });
    expect(fetcher.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
      '/session/csrf',
      '/topics/timings',
      '/session/csrf',
      '/topics/timings'
    ]);
  });

  it.each(['/session/csrf', '/topics/timings'])(
    'does not send %s after proxy preparation outlives its scope',
    async (path) => {
      let identity = 'alice';
      const pending = Promise.withResolvers<void>();
      const started = Promise.withResolvers<void>();
      const sent: string[] = [];
      const sender = createLinuxDoReadingSender({
        scope: () => identity,
        userAgent: () => 'fixture-agent',
        fetcher: async (url, init) => {
          if (url.endsWith(path)) {
            started.resolve();
            await pending.promise;
          }
          prepareRequestToSend(init);
          sent.push(url);
          return url.endsWith('/session/csrf') ? json({ csrf: 'fixture' }) : new Response('');
        }
      });
      const result = sender(batch, 'alice', new AbortController().signal);
      const rejected = expect(result).rejects.toThrow('请求已取消');
      await started.promise;
      identity = 'bob';
      pending.resolve();
      await rejected;
      expect(sent.some((url) => url.endsWith(path))).toBe(false);
    }
  );

  it('preserves a confirmed timings response when the scope changes after sending', async () => {
    let identity = 'alice';
    const dispatched = Promise.withResolvers<{ path: string; method?: string }>();
    const response = Promise.withResolvers<Response>();
    const onConfirmed = vi.fn();
    const sender = createLinuxDoReadingSender({
      scope: () => identity,
      userAgent: () => 'fixture-agent',
      fetcher: async (url, init) => {
        const request = prepareRequestToSend(init);
        if (url.endsWith('/session/csrf')) return json({ csrf: 'fixture' });
        dispatched.resolve({ path: new URL(url).pathname, method: request?.method });
        return response.promise;
      }
    });
    const sending = sender(batch, 'alice', new AbortController().signal).then(onConfirmed);
    try {
      expect(await Promise.race([dispatched.promise, sending.then(() => null)])).toEqual({
        path: '/topics/timings',
        method: 'POST'
      });
      identity = 'bob';
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(onConfirmed).not.toHaveBeenCalled();
    } finally {
      response.resolve(new Response(''));
      await sending;
    }
    expect(onConfirmed).toHaveBeenCalledExactlyOnceWith(undefined);
  });

  it.each([100_000, 100_001])(
    'checks the batch age at final dispatch after retry and proxy wait (%i ms)',
    async (age) => {
      const release = Promise.withResolvers<void>();
      const queued = Promise.withResolvers<void>();
      let physicalPosts = 0;
      const { runtime, advance } = setupReadingRuntime(async (url, init) => {
        if (url.endsWith('/session/csrf')) return json({ csrf: 'fixture' });
        if (physicalPosts > 0) {
          queued.resolve();
          await release.promise;
        }
        prepareRequestToSend(init);
        return ++physicalPosts === 1 ? json({}, 429, { 'Retry-After': '98' }) : new Response('');
      });
      try {
        const session = runtime.begin('12');
        session.visible([1]);
        session.active(true);
        await advance(1_000);
        session.end();
        await advance(98_000);
        await queued.promise;
        await advance(age - 99_000);
        release.resolve();
        await vi.advanceTimersByTimeAsync(0);
        expect(physicalPosts).toBe(age === 100_000 ? 2 : 1);
        expect(runtime.state()['12'].server.lastReadPostNumber).toBe(age === 100_000 ? 1 : undefined);
      } finally {
        release.resolve();
        runtime.dispose();
      }
    }
  );
  it.each([
    [true, '60'],
    [false, 'Sat, 01 Jan 2000 00:01:00 GMT']
  ] as const)(
    'honors the original CSRF challenge cooldown without repeating the request (header=%s)',
    async (header, retryAfter) => {
      const browser = vi.fn(async () => new Response('unexpected retry'));
      const fetcher = createLinuxDoWebViewFallbackFetcher({
        defaultFetcher: async () =>
          new Response('<title>Just a moment...</title>', {
            status: 429,
            headers: {
              'content-type': 'text/html',
              ...(header ? { 'cf-mitigated': 'challenge' } : {}),
              Date: 'Sat, 01 Jan 2000 00:00:00 GMT',
              'Retry-After': retryAfter,
              'cf-ray': '0123456789abcdef-HKG'
            }
          }),
        webViewFetcher: browser
      });
      const sender = createLinuxDoReadingSender({ fetcher, scope: () => 'alice', userAgent: () => 'fixture-agent' });
      await expect(sender(batch, 'alice', new AbortController().signal)).rejects.toMatchObject({
        reason: 'cloudflare',
        status: 429,
        retryAfterMs: 60000,
        cfRay: '0123456789abcdef-HKG',
        hasCfMitigatedChallenge: header,
        hasCfChallengeBody: true
      });
      expect(browser).not.toHaveBeenCalled();
    }
  );

  it.each(['/session/csrf', '/topics/timings'])(
    'retains challenge evidence and refreshes CSRF for recovery from %s',
    async (path) => {
      let challenge = true;
      const fetcher = vi.fn<Fetcher>(async (url) => {
        if (challenge && url.endsWith(path))
          return new Response('<title>Just a moment...</title>', {
            status: 429,
            headers: {
              'content-type': 'text/html',
              'cf-mitigated': 'challenge',
              'Retry-After': '2',
              'cf-ray': '0123456789abcdef-HKG'
            }
          });
        return url.endsWith('/session/csrf') ? json({ csrf: 'fixture' }) : new Response('');
      });
      const sender = createLinuxDoReadingSender({ fetcher, scope: () => 'alice', userAgent: () => 'fixture-agent' });
      const signal = new AbortController().signal;
      await expect(sender(batch, 'alice', signal)).rejects.toMatchObject({
        reason: 'cloudflare',
        status: 429,
        retryAfterMs: 2000,
        hasCfMitigatedChallenge: true,
        hasCfChallengeBody: true,
        cfRay: '0123456789abcdef-HKG'
      });
      challenge = false;
      await sender(batch, 'alice', signal, undefined, true);
      expect(fetcher.mock.calls.filter(([url]) => url.endsWith('/session/csrf'))).toHaveLength(2);
      const posts = fetcher.mock.calls.filter(([url]) => url.endsWith('/topics/timings'));
      expect(posts.at(-1)?.[1]?.body).toBe(
        new URLSearchParams({
          topic_id: '12',
          topic_time: '1000',
          'timings[1]': '1000',
          'timings[40]': '1000'
        }).toString()
      );
    }
  );
  it.each(['/session/csrf', '/topics/timings'])(
    'retains each reading increment across an HTTP 429 from %s without sending during Retry-After',
    async (rejectedPath) => {
      let rejected = false;
      const accepted: URLSearchParams[] = [];
      const fetcher = vi.fn<Fetcher>(async (url, init) => {
        if (!rejected && url.endsWith(rejectedPath)) {
          rejected = true;
          return new Response('Too many requests', { status: 429, headers: { 'Retry-After': '12' } });
        }
        if (url.endsWith('/session/csrf')) return new Response(JSON.stringify({ csrf: 'fixture' }));
        accepted.push(new URLSearchParams(init?.body as string));
        return new Response('');
      });
      const { runtime, advance } = setupReadingRuntime(fetcher);
      try {
        const session = runtime.begin('12');
        session.visible([1]);
        session.active(true);
        await advance(1000);
        session.visible([2]);
        await advance(5000);
        session.end();
        const beforeRetry = fetcher.mock.calls.length;
        await advance(6000);
        expect(fetcher).toHaveBeenCalledTimes(beforeRetry);
        expect(accepted).toHaveLength(0);
        await advance(1000);
        expect(accepted.map((body) => Object.fromEntries(body))).toEqual([
          { topic_id: '12', topic_time: '1000', 'timings[1]': '1000' },
          { topic_id: '12', topic_time: '5000', 'timings[2]': '5000' }
        ]);
        await advance(30000);
        expect(accepted).toHaveLength(2);
        expect(runtime.state()['12'].server.lastReadPostNumber).toBe(2);
        expect(runtime.state()['12'].anchor).toEqual({ floor: 2 });
      } finally {
        runtime.dispose();
      }
    }
  );

  it('drops an ambiguous HTTP timeout while delivering independently collected reading exactly once', async () => {
    let complete!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      complete = resolve;
    });
    const posts: { body: URLSearchParams; signal?: AbortSignal | null }[] = [];
    const fetcher = vi.fn<Fetcher>(async (url, init) => {
      if (url.endsWith('/session/csrf')) return new Response(JSON.stringify({ csrf: 'fixture' }));
      posts.push({ body: new URLSearchParams(init?.body as string), signal: init?.signal });
      return posts.length === 1 ? pending : new Response('');
    });
    const { runtime, advance } = setupReadingRuntime(fetcher);
    try {
      const session = runtime.begin('12');
      session.visible([1]);
      session.active(true);
      await advance(1000);
      session.visible([2]);
      await advance(5000);
      session.end();
      expect(posts).toHaveLength(1);
      await advance(10000);
      expect(posts[0].signal?.aborted).toBe(true);
      expect(posts.map(({ body }) => Object.fromEntries(body))).toEqual([
        { topic_id: '12', topic_time: '1000', 'timings[1]': '1000' },
        { topic_id: '12', topic_time: '5000', 'timings[2]': '5000' }
      ]);
      complete(new Response(''));
      await advance(30000);
      expect(posts).toHaveLength(2);
      expect(runtime.state()['12'].readPosts).toEqual({ 1: true, 2: true });
      expect(runtime.state()['12'].anchor).toEqual({ floor: 2 });
      const next = runtime.begin('13');
      next.visible([1]);
      next.active(true);
      await advance(1000);
      next.end();
      expect(posts.map(({ body }) => body.get('topic_id'))).toEqual(['12', '12', '13']);
    } finally {
      complete(new Response(''));
      runtime.dispose();
    }
  });

  it('correlates serialized reading and visit fields with consumed responses without exposing private data or adding requests', async () => {
    const events = captureDiagnosticEvents();
    const topicId = '31415926';
    const responses: Response[] = [];
    const postRequests: string[] = [];
    const responseText = JSON.stringify({ fixture: 'PRIVATE_BODY_正文' });
    const fetcher = vi.fn<Fetcher>(async (url, init) => {
      expect(diagnosticTraceForRequest(init)).toBeDefined();
      const nativeHeaders = new Headers(withNativeDiagnosticRequest(init, { latencyMs: 0 })?.headers);
      expect(nativeHeaders.get('X-WZ-Diagnostic-Request')).toBe(diagnosticRequestFields(init).requestId);
      if (url.endsWith('/session/csrf')) return json({ csrf: 'PRIVATE_CSRF' });
      if (url.includes('/topics/timings')) {
        postRequests.push(diagnosticRequestFields(init).requestId!);
        const response = new Response(postRequests.length === 1 ? '' : responseText);
        vi.spyOn(response, 'text');
        vi.spyOn(response, 'clone');
        responses.push(response);
        return response;
      }
      return json({ id: topicId });
    });
    const send = createLinuxDoReadingSender({
      fetcher,
      scope: () => 'PRIVATE_ACCOUNT:1',
      userAgent: () => 'PRIVATE_AGENT'
    });
    const trace = beginDiagnosticTrace('source', 'reading-timings', { source: 'linuxdo' });
    await send(
      { topicId, topicTime: 3750, timings: { 1: 2500, 40: 1250 } },
      'PRIVATE_ACCOUNT:1',
      new AbortController().signal,
      trace
    );
    await send(
      { topicId, topicTime: 2100, timings: { 40: 2100 } },
      'PRIVATE_ACCOUNT:1',
      new AbortController().signal,
      trace
    );
    const visitTrace = beginDiagnosticTrace('source', 'getTopic', { source: 'linuxdo' });
    const topicFetcher = withDiagnosticFetcher(visitTrace, fetcher);
    const visitOptions = { fetcher: topicFetcher, trackView: true };
    await fetchLinuxDoJson(`/t/${topicId}.json`, { track_visit: 'true' }, visitOptions);
    await fetchLinuxDoJson(`/t/${topicId}.json`, undefined, { fetcher: topicFetcher });
    await fetchLinuxDoJson(`/t/${topicId}/posts.json`, { 'post_ids[]': [101, 102] }, visitOptions);
    expect(fetcher).toHaveBeenCalledTimes(6);
    const batchHeaders = new Headers(fetcher.mock.calls.at(-1)?.[1]?.headers);
    expect(batchHeaders.has('Discourse-Track-View')).toBe(false);
    expect(batchHeaders.has('Discourse-Track-View-Topic-Id')).toBe(false);
    expect(fetcher.mock.calls.filter(([url]) => url.endsWith('/session/csrf'))).toHaveLength(1);
    const submitted = events.filter((event) => event.topicTimeMs !== undefined);
    expect(submitted).toMatchObject([
      { requestId: postRequests[0], topicTimeMs: 3750, itemCount: 2, isTopicIdMatch: true, isFormEncoded: true },
      { requestId: postRequests[1], topicTimeMs: 2100, itemCount: 1, isTopicIdMatch: true, isFormEncoded: true }
    ]);
    expect(events.filter((event) => event.postTimeMs !== undefined)).toMatchObject([
      { requestId: postRequests[0], floor: 1, postTimeMs: 2500 },
      { requestId: postRequests[0], floor: 40, postTimeMs: 1250 },
      { requestId: postRequests[1], floor: 40, postTimeMs: 2100 }
    ]);
    expect(events.filter((event) => event.isBodyEmpty !== undefined)).toMatchObject([
      { requestId: postRequests[0], status: 200, isBodyEmpty: true, byteCount: 0 },
      {
        requestId: postRequests[1],
        status: 200,
        isBodyEmpty: false,
        byteCount: new TextEncoder().encode(responseText).byteLength
      }
    ]);
    for (const response of responses) {
      expect(response.text).toHaveBeenCalledTimes(1);
      expect(response.clone).not.toHaveBeenCalled();
    }
    const visits = events.filter((event) => event.isTrackVisit !== undefined && event.state === 'start');
    expect(visits).toMatchObject([
      { isTrackVisit: true, hasTrackView: true, isTrackViewTopicIdMatch: true },
      { isTrackVisit: false, hasTrackView: false, isTrackViewTopicIdMatch: false }
    ]);
    expect(submitted[0].topicRef).toMatch(/^topic-\d+$/);
    expect(visits[0].topicRef).toBe(submitted[0].topicRef);
    expect(JSON.stringify(events)).not.toMatch(/PRIVATE_|31415926|https?:|Cookie|CSRF|User-Agent|正文/);
  });

  it('caches CSRF within the transport identity and accepts empty timings responses at background priority', async () => {
    const fetcher = vi.fn<Fetcher>(async (url) =>
      url.endsWith('/session/csrf') ? json({ csrf: 'test' }) : new Response('')
    );
    let identity = 'alice:1';
    const send = createLinuxDoReadingSender({ fetcher, scope: () => identity, userAgent: () => 'test-agent' });
    await send(batch, identity, new AbortController().signal);
    await send(batch, identity, new AbortController().signal);
    expect(fetcher.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
      '/session/csrf',
      '/topics/timings',
      '/topics/timings'
    ]);
    expect(new URLSearchParams(fetcher.mock.calls[1][1]?.body as string).get('timings[40]')).toBe('1000');
    expect(fetcher.mock.calls.every(([, init]) => browserFetchIntentFromInit(init)?.priority === 'background')).toBe(
      true
    );
    identity = 'bob:2';
    await send(batch, identity, new AbortController().signal);
    expect(fetcher.mock.calls.filter(([url]) => url.endsWith('/session/csrf'))).toHaveLength(2);
  });

  it('stops between CSRF and POST when the account changes', async () => {
    let identity = 'alice';
    const fetcher = vi.fn<Fetcher>(async () => {
      identity = 'bob';
      return json({ csrf: 'test' });
    });
    const send = createLinuxDoReadingSender({ fetcher, scope: () => identity, userAgent: () => 'test-agent' });
    await expect(send(batch, 'alice', new AbortController().signal)).rejects.toThrow();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  function sendTimings(fetcher: Fetcher) {
    const send = createLinuxDoReadingSender({ fetcher, scope: () => 'alice', userAgent: () => 'test-agent' });
    return send(batch, 'alice', new AbortController().signal);
  }

  async function checkTimingsRejection(response: Response, refresh: boolean) {
    let posts = 0;
    const fetcher = vi.fn<Fetcher>(async (url) => {
      if (url.endsWith('/session/csrf')) return json({ csrf: 'test' });
      return ++posts === 1 ? response : new Response('');
    });
    const result = sendTimings(fetcher);
    if (refresh) {
      await result;
      expect(fetcher.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
        '/session/csrf',
        '/topics/timings',
        '/session/csrf',
        '/topics/timings'
      ]);
    } else {
      await expect(result).rejects.toMatchObject({ status: 403, reason: 'permission' });
      await expect(result).rejects.not.toHaveProperty('loginRequired');
      expect(fetcher).toHaveBeenCalledTimes(2);
    }
  }

  it.each(['CSRF token invalid', '没有权限'])('refreshes only an explicit CSRF rejection: %s', async (message) => {
    await checkTimingsRejection(json({ errors: [message] }, 403), message.includes('CSRF'));
  });

  it.each(['BAD CSRF', '没有权限'])('classifies the original plain JSON error array: %s', async (message) => {
    const response = new Response(JSON.stringify([message]), {
      status: 403,
      headers: { 'Content-Type': 'text/plain' }
    });
    await checkTimingsRejection(response, message === 'BAD CSRF');
  });

  it.each([429, 500])('retries only a confirmed unprocessed rejection (HTTP %s)', async (status) => {
    const fetcher = vi.fn<Fetcher>(async (url) =>
      url.endsWith('/session/csrf')
        ? json({ csrf: 'test' })
        : json({ errors: ['try later'] }, status, { 'Retry-After': '12' })
    );
    const result = sendTimings(fetcher);
    await expect(result).rejects.toMatchObject({ status });
    if (status === 429) await expect(result).rejects.toMatchObject({ safeToRetry: true, retryAfterMs: 12000 });
    else await expect(result).rejects.not.toHaveProperty('safeToRetry');
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  const rateLimit = { status: 429, safeToRetry: true, retryAfterMs: 60000 };
  it('preserves Retry-After when obtaining CSRF is rate limited before any timings POST', async () => {
    const fetcher = vi.fn<Fetcher>(async () => json({ errors: ['try later'] }, 429, { 'Retry-After': '60' }));
    await expect(sendTimings(fetcher)).rejects.toMatchObject(rateLimit);
    expect(fetcher.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(['/session/csrf']);
  });

  it.each(['/session/csrf', '/topics/timings'])('preserves a plaintext rate limit from %s', async (path) => {
    const fetcher = vi.fn<Fetcher>(async (url) =>
      url.endsWith(path)
        ? new Response('Too many requests', {
            status: 429,
            headers: { 'Content-Type': 'text/plain', 'Retry-After': '60' }
          })
        : json({ csrf: 'test' })
    );
    await expect(sendTimings(fetcher)).rejects.toMatchObject(rateLimit);
    expect(fetcher).toHaveBeenCalledTimes(path === '/session/csrf' ? 1 : 2);
  });

  it('queries at most 50 unique topic IDs per batch and refuses an endpoint that ignores the filter', async () => {
    const fetcher = vi.fn<Fetcher>(async (url) => {
      const ids = new URL(url).searchParams.getAll('topic_ids[]');
      return json({
        topic_list: { topics: ids.map((id) => ({ id, last_read_post_number: 2, highest_post_number: 3 })) }
      });
    });
    const ids = Array.from({ length: 51 }, (_, index) => String(index + 1));
    expect(await getLinuxDoReadingBatch([...ids, '1'], { fetcher })).toHaveLength(51);
    expect(fetcher).toHaveBeenCalledTimes(2);
    const requested = fetcher.mock.calls.flatMap(([url]) => {
      const params = new URL(url).searchParams;
      const chunk = params.getAll('topic_ids[]');
      expect(chunk.length).toBeLessThanOrEqual(50);
      expect(params.get('per_page')).toBe(String(chunk.length));
      return chunk;
    });
    expect(requested.sort()).toEqual([...ids].sort());
    fetcher.mockResolvedValueOnce(json({ topic_list: { topics: [{ id: 999 }] } }));
    await expect(getLinuxDoReadingBatch(['1'], { fetcher })).rejects.toThrow('未按话题 ID');
    fetcher.mockResolvedValueOnce(json({ topic_list: { topics: [{ id: 51, last_read_post_number: 3 }] } }));
    await expect(getLinuxDoReadingBatch(ids, { fetcher })).rejects.toThrow('未按话题 ID');
  });
});

it.each(casePairs(['background', 'expired', 'topic switch', 'route change'], ['csrf', 'proxy'], 'second'))(
  'holds recovery POST after %s while waiting for %s',
  async (reason, stage) => {
    vi.useFakeTimers();
    let clock = 0;
    const posts: string[] = [];
    let csrfCalls = 0;
    const release = Promise.withResolvers<void>();
    const waiting = Promise.withResolvers<void>();
    const scope = () => 'alice';
    const sender = createLinuxDoReadingSender({
      scope,
      userAgent: () => 'fixture-agent',
      fetcher: async (url, init) => {
        const fetchingCsrf = url.endsWith('/session/csrf');
        if (fetchingCsrf) csrfCalls++;
        if (csrfCalls === 2 && (stage === 'csrf' ? fetchingCsrf : !fetchingCsrf)) {
          waiting.resolve();
          await release.promise;
        }
        prepareRequestToSend(init);
        if (fetchingCsrf) return json({ csrf: 'fixture' });
        posts.push(String(init?.body));
        return posts.length === 1
          ? new Response('<title>Just a moment...</title>', { status: 403, headers: { 'content-type': 'text/html' } })
          : new Response('');
      }
    });
    let recovery!: import('@/domain/session/sessionContracts').LinuxDoReadingRecovery;
    let origin = {};
    const runtime = createDiscourseReadingRuntime({
      queryClient: new QueryClient(),
      scope,
      getReadingOrigin: () => origin,
      now: () => clock,
      onVerificationRequired: (value) => {
        recovery = value;
      },
      send: (batch, identity, signal, context) =>
        sender(batch, identity, signal, undefined, context.recovery, context.beforePost)
    });
    try {
      const session = runtime.begin('12');
      session.visible([1]);
      session.active(true);
      clock = 1000;
      await vi.advanceTimersByTimeAsync(1000);
      expect(posts).toHaveLength(1);
      const pending = recovery.resume();
      await waiting.promise;
      expect(csrfCalls).toBe(2);
      if (reason === 'background') {
        runtime.setAppActive(false);
        runtime.foreground(false);
      } else if (reason === 'topic switch') {
        session.end();
        runtime.begin('13').active(true);
      } else if (reason === 'route change') {
        // Navigation has moved before the host has committed the new screen.
        origin = {};
      } else {
        clock = 100001;
      }
      release.resolve();
      expect(await pending).toBe('stale');
      expect(posts).toHaveLength(1);
      if (reason === 'background') {
        expect(recovery.isCurrent()).toBe(true);
        runtime.setAppActive(true);
        expect(await recovery.resume()).toBe('completed');
        expect(posts).toEqual([posts[0], posts[0]]);
      } else {
        expect(recovery.isCurrent()).toBe(false);
        expect(await recovery.resume()).toBe('stale');
        expect(posts).toHaveLength(1);
      }
    } finally {
      release.resolve();
      runtime.dispose();
    }
  }
);
