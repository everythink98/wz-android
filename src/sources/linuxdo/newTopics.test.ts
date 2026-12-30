import { formFields } from '../../../tests/helpers/formFields';
import { inactiveReadingDependencies } from '../../../tests/helpers/reading';
import { sourceValues } from '@/domain/forum/sourceCatalog';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { htmlResponse, jsonResponse, linuxDoListResponse, withResponseUrl } from '../../../tests/helpers/jsonResponse';
import { UPLOAD_SINGLE_SHOT_HEADER, type Fetcher } from '@/platform/network/request';
import { readLinuxDoSubscription, watchLinuxDoNewTopics, type NewTopicListener } from './newTopics';
import { getLinuxDoNewTopics } from './reader';
import { createReadGateway } from '@/sources/readGateway';
import { createLinuxDoWebViewFallbackFetcher } from './browserFallback';

vi.mock('@/platform/android/secureRandom', () => ({ nativeSecureRandomHex: async () => 'a'.repeat(32) }));
vi.mock('expo-secure-store', async () => (await import('../../../tests/helpers/storageMocks')).emptySecureStore());
vi.mock('@/platform/network/networkProxy', () => ({ recoverReadNetworkRuntime: vi.fn() }));

const created = '2026-12-16T05:00:00.000Z';
const event = (messageId: number, topicId: number, category = 11, type = 'new_topic') => ({
  channel: '/new',
  message_id: messageId,
  global_id: 5000 + messageId,
  data: {
    topic_id: topicId,
    message_type: type,
    payload: { category_id: category, created_at: created, archetype: 'regular' }
  }
});
const bootstrap = (base: string, url = 'https://linux.do/latest', key = 'test-only') =>
  withResponseUrl(
    htmlResponse(
      '<meta name="shared_session_key" content="' +
        key +
        '">' +
        '<script type="application/json" id="data-preloaded">' +
        JSON.stringify({ siteSettings: JSON.stringify({ long_polling_base_url: base }) }) +
        '</script>'
    ),
    url
  );
const pollResponse = (data: unknown, init?: ResponseInit) =>
  withResponseUrl(jsonResponse(data, init), 'https://ping.ldstatic.com/message-bus/test/poll');

function pollSequence(...pages: unknown[]) {
  const fetcher = vi.fn<Fetcher>();
  for (const page of pages) fetcher.mockResolvedValueOnce(pollResponse(page));
  return fetcher.mockImplementation(() => new Promise(() => {}));
}

const since = Date.parse('2026-12-16T04:59:00Z');

async function collectTopics(
  fetcher: Fetcher,
  durationMs: number,
  listener: Omit<NewTopicListener, 'signal' | 'onTopics'>,
  authenticated = false
) {
  const controller = new AbortController();
  const onTopics = vi.fn();
  const done = watchLinuxDoNewTopics(
    { ...listener, signal: controller.signal, onTopics },
    {
      fetcher,
      userAgent: 'agent',
      isCurrent: () => true,
      loadSubscription: authenticated ? async () => ({ key: 'test-only', muted: new Set<number>() }) : undefined
    }
  );
  try {
    await vi.advanceTimersByTimeAsync(durationMs);
  } finally {
    controller.abort();
    await done;
  }
  return onTopics;
}

afterEach(() => vi.useRealTimers());

it('keeps polling after the wall clock moves backwards during a request', async () => {
  vi.useFakeTimers();
  const fetcher = pollSequence().mockImplementationOnce(async () => {
    vi.setSystemTime(Date.now() - 3_600_000);
    return pollResponse([]);
  });
  await collectTopics(fetcher, 501, { cursor: 80 });
  expect(fetcher).toHaveBeenCalledTimes(2);
});

describe('linux.do new topics', () => {
  it.each([
    [undefined, [21]],
    ['11', [21]],
    ['12', [22]],
    ['13', [23]]
  ] as const)('uses account mutes but preserves explicitly selected categories (%s)', async (category, expected) => {
    vi.useFakeTimers();
    const owner = new AbortController();
    const body = await bootstrap('https://ping.ldstatic.com').text();
    const page = body.replace(
      '{"siteSettings"',
      '{"currentUser":' +
        JSON.stringify(JSON.stringify({ muted_category_ids: [12], indirectly_muted_category_ids: [13] })) +
        ',"siteSettings"'
    );
    const fetcher = pollSequence([event(6, 21, 11), event(7, 22, 12), event(8, 23, 13)]);
    const got = vi.fn();
    const done = watchLinuxDoNewTopics(
      {
        signal: owner.signal,
        category,
        cursor: 5,
        parentCategory: (id) => (id === '11' ? undefined : '11'),
        onTopics: got
      },
      {
        userAgent: 'agent',
        isCurrent: () => true,
        fetcher,
        loadSubscription: (ua) =>
          readLinuxDoSubscription(
            async () => withResponseUrl(htmlResponse(page), 'https://linux.do/latest'),
            owner.signal,
            ua
          )
      }
    );
    try {
      await vi.advanceTimersByTimeAsync(501);
      expect(got).toHaveBeenCalledWith(
        expected.map((id) => expect.objectContaining({ id: String(id) })),
        8
      );
      expect(new URLSearchParams(String(fetcher.mock.calls[1]![1]!.body)).get('/new')).toBe('8');
    } finally {
      owner.abort();
      await done;
    }
  });

  it.each([false, true])(
    'recovers new topics between the list and the first cursor (authenticated=%s)',
    async (authenticated) => {
      vi.useFakeTimers();
      const older = event(48, 8);
      older.data.payload.created_at = '2026-12-16T04:50:00.000Z';
      const delayed = event(52, 12);
      delayed.data.payload.created_at = older.data.payload.created_at;
      const fetcher = vi.fn<Fetcher>(async (_url, init) => {
        const cursor = Number(new URLSearchParams(String(init?.body)).get('/new'));
        if (cursor === -1) return pollResponse([{ channel: '/__status', data: { '/new': 50 } }]);
        if (cursor >= 52) return new Promise(() => {});
        return pollResponse(
          [older, event(49, 9, 4), event(50, 10), event(51, 11), delayed].filter((e) => e.message_id > cursor)
        );
      });
      const onTopics = await collectTopics(fetcher, 1500, { category: '11', since }, authenticated);
      expect(onTopics.mock.calls.flatMap(([topics]) => topics)).toEqual([
        { id: '10', createdAt: created, backlog: true },
        { id: '11', createdAt: created },
        { id: '12', createdAt: delayed.data.payload.created_at }
      ]);
      expect(onTopics).toHaveBeenLastCalledWith(expect.any(Array), 52);
    }
  );

  it.each([false, true])(
    'covers a gap longer than one page before publishing the first cursor (backlog shortened=%s)',
    async (shortened) => {
      vi.useFakeTimers();
      const arrivals = Array.from({ length: 34 }, (_, index) => event(51 + index, index + 1));
      const fetcher: Fetcher = async (_url, init) => {
        const cursor = Number(new URLSearchParams(String(init?.body)).get('/new'));
        if (cursor === -1) return pollResponse([{ channel: '/__status', data: { '/new': 84 } }]);
        if (cursor === 84) return new Promise(() => {});
        if (cursor === 0 && shortened) return pollResponse(arrivals.slice(0, 4));
        return pollResponse(arrivals.filter((e) => e.message_id > cursor));
      };
      const onTopics = await collectTopics(fetcher, 2000, { since });
      expect(onTopics).toHaveBeenCalledTimes(1);
      expect(onTopics).toHaveBeenCalledWith(
        arrivals.map((e) => ({ id: String(e.data.topic_id), createdAt: created, backlog: true })),
        84
      );
    }
  );

  it.each(['filtered', 'skipped', 'sparse'])(
    'checks earlier history once when the first entry in the replay is %s',
    async (gap) => {
      vi.useFakeTimers();
      const status = { channel: '/__status', data: { '/new': 84 } };
      const earlier = Array.from({ length: 15 }, (_, i) => event(40 + i, 100 + i));
      const recent = gap === 'sparse' ? [event(75, 135)] : Array.from({ length: 29 }, (_, i) => event(56 + i, 116 + i));
      const replay = gap === 'skipped' ? [event(55, 115, 11, 'new_post'), ...recent] : [...recent, status];
      const fetcher = pollSequence([status], replay, [...earlier, ...replay]);
      const onTopics = await collectTopics(fetcher, 1500, { since });
      expect(fetcher.mock.calls.map(([, init]) => new URLSearchParams(String(init?.body)).get('/new'))).toEqual([
        '-1',
        '54',
        '0',
        '84'
      ]);
      expect(onTopics.mock.calls).toEqual([
        [
          [...earlier, ...recent].map(({ data }) => ({ id: String(data.topic_id), createdAt: created, backlog: true })),
          84
        ]
      ]);
    }
  );

  it.each([
    { label: 'empty', replay: [], position: 80, ids: [] },
    { label: 'status only', replay: [{ channel: '/__status', data: { '/new': 80 } }], position: 80, ids: [] },
    { label: 'older post', replay: [event(75, 12, 11, 'new_post')], position: 80, ids: [] },
    { label: 'new topic', replay: [event(81, 13)], position: 81, ids: ['13'] },
    {
      label: 'new topic then stale status',
      replay: [event(81, 13), { channel: '/__status', data: { '/new': 80 } }],
      position: 81,
      ids: ['13']
    }
  ])('commits the handshake through an incomplete replay ($label)', async ({ replay, position, ids }) => {
    vi.useFakeTimers();
    const fetcher = pollSequence([{ channel: '/__status', data: { '/new': 80 } }], replay);
    const onTopics = await collectTopics(fetcher, 1000, { since });
    expect(onTopics.mock.calls).toEqual([[ids.map((id) => ({ id, createdAt: created })), position]]);
    expect(formFields(fetcher.mock.calls.at(-1)?.[1]?.body)).toEqual({ '/new': String(position), __seq: '3' });
  });

  it.each(['empty', 'arrivals', 'offline'] as const)('settles the resume barrier once after %s', async (scenario) => {
    vi.useFakeTimers();
    const onCaughtUp = vi.fn();
    const fetcher =
      scenario === 'offline'
        ? pollSequence().mockRejectedValueOnce(new Error('offline'))
        : pollSequence(scenario === 'arrivals' ? [event(81, 1)] : [], [event(82, 2)]);
    const deliveries = await collectTopics(fetcher, 1000, { cursor: 80, onCaughtUp });
    expect(onCaughtUp).toHaveBeenCalledTimes(1);
    if (scenario === 'offline') expect(deliveries).not.toHaveBeenCalled();
    if (scenario === 'arrivals')
      expect(deliveries.mock.invocationCallOrder[0]).toBeLessThan(onCaughtUp.mock.invocationCallOrder[0]!);
  });

  it('does not wait a poll interval between the initial position and the missing history', async () => {
    vi.useFakeTimers();
    const fetcher = pollSequence(
      [{ channel: '/__status', data: { '/new': 84 } }],
      [event(84, 1)],
      [event(54, 2), event(84, 1)]
    );
    const deliveries = await collectTopics(fetcher, 1, { since });
    expect(deliveries).toHaveBeenCalledTimes(1);
    expect(deliveries.mock.calls[0]![0]).toHaveLength(2);
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it('resumes the same cursor after a short transport gap and still backs off on server errors', async () => {
    vi.useFakeTimers();
    const fetcher = pollSequence()
      .mockRejectedValueOnce(new TypeError('Network request failed'))
      .mockResolvedValueOnce(pollResponse({}, { status: 503 }))
      .mockResolvedValueOnce(pollResponse([event(81, 42)]));
    const received = await collectTopics(fetcher, 6001, { cursor: 80 });
    expect(
      fetcher.mock.calls.slice(0, 3).map(([url, init]) => [String(url).endsWith('?dlp=t'), formFields(init?.body)])
    ).toEqual([1, 2, 3].map((sequence) => [true, { '/new': '80', __seq: String(sequence) }]));
    expect(received).toHaveBeenCalledWith([{ id: '42', createdAt: created, backlog: true }], 81);
  });

  it('honors a live status reset and accepts the next publication on the reset channel', async () => {
    vi.useFakeTimers();
    const fetcher = pollSequence([{ channel: '/__status', data: { '/new': 4 } }], [event(5, 42)]);
    const onTopics = await collectTopics(fetcher, 1000, { cursor: 80 });
    expect(formFields(fetcher.mock.calls[1]?.[1]?.body)).toEqual({ '/new': '4', __seq: '2' });
    expect(onTopics.mock.calls).toEqual([
      [[], 4],
      [[{ id: '42', createdAt: created }], 5]
    ]);
  });

  it('counts topics from the selected category tree only and ignores cyclic parent links', async () => {
    vi.useFakeTimers();
    const fetcher = pollSequence([event(81, 1, 11), event(82, 2, 12), event(83, 3, 13), event(84, 4, 14)]);
    const parents = new Map([
      ['12', '11'],
      ['13', '12'],
      ['14', '14']
    ]);
    const onTopics = await collectTopics(fetcher, 500, {
      cursor: 80,
      category: '11',
      parentCategory: (id) => parents.get(id)
    });
    expect(onTopics.mock.calls).toEqual([
      [['1', '2', '3'].map((id) => ({ id, createdAt: created, backlog: true })), 84]
    ]);
  });

  it.each([false, true])(
    'advances /new independently of replies and other categories (authenticated=%s)',
    async (authenticated) => {
      vi.useFakeTimers();
      const controller = new AbortController();
      const { signal } = controller;
      const onTopics = vi.fn();
      const session = vi.fn<Fetcher>(async () => bootstrap('https://ping.ldstatic.com/'));
      const poll = pollSequence(
        [{ channel: '/__status', data: { '/new': 50 } }],
        [
          event(50, 10),
          event(51, 11),
          event(52, 12, 4),
          event(53, 13, 11, 'new_post'),
          { ...event(54, 14), channel: '/latest' }
        ]
      );
      const done = watchLinuxDoNewTopics(
        { category: '11', onTopics, signal },
        {
          fetcher: poll,
          userAgent: 'agent',
          isCurrent: () => true,
          loadSubscription: authenticated ? (ua) => readLinuxDoSubscription(session, signal, ua) : undefined
        }
      );
      await vi.advanceTimersByTimeAsync(1000);
      expect(session).toHaveBeenCalledTimes(authenticated ? 1 : 0);
      expect(onTopics.mock.calls).toEqual([
        [[], 50],
        [[{ id: '11', createdAt: created }], 53]
      ]);
      expect(poll.mock.calls.map(([, init]) => formFields(init?.body))).toEqual([
        { '/new': '-1', __seq: '1' },
        { '/new': '50', __seq: '2' },
        { '/new': '53', __seq: '3' }
      ]);
      for (const [url, init] of poll.mock.calls) {
        expect(url).toBe('https://ping.ldstatic.com/message-bus/' + 'a'.repeat(32) + '/poll');
        expect(init).toMatchObject({ credentials: 'omit', redirect: 'error', method: 'POST' });
        const headers = new Headers(init?.headers);
        expect(headers.get('cookie')).toBeNull();
        expect(headers.get('Dont-Chunk')).toBe('true');
        expect(headers.get(UPLOAD_SINGLE_SHOT_HEADER)).toBe('1;read-ms=90000');
        expect(headers.get('X-Shared-Session-Key')).toBe(authenticated ? 'test-only' : null);
      }
      controller.abort();
      await done;
      expect(poll.mock.calls.at(-1)?.[1]?.signal?.aborted).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    }
  );

  it.each([
    ['embedded widget on a readable page', '', true, false],
    ['interactive challenge', '<form id="challenge-form"></form>', true, true],
    ['active challenge script', '<script>window._cf_chl_opt={}</script>', true, true],
    ['missing subscription data', '', false, true]
  ] as const)('distinguishes %s for an authenticated subscription', async (_, extra, complete, fallback) => {
    const page = await bootstrap('https://ping.ldstatic.com').text();
    const webViewFetcher = vi.fn<Fetcher>(async () => bootstrap('https://ping.ldstatic.com'));
    const transport = createLinuxDoWebViewFallbackFetcher({
      defaultFetcher: async (url) =>
        withResponseUrl(htmlResponse((complete ? page : '') + '<div class="cf-turnstile"></div>' + extra), String(url)),
      webViewFetcher
    });
    await expect(readLinuxDoSubscription(transport, new AbortController().signal, 'agent')).resolves.toMatchObject({
      key: 'test-only'
    });
    expect(webViewFetcher).toHaveBeenCalledTimes(fallback ? 1 : 0);
  });

  it('checks queued posts immediately on resume and continues long polling from the delivered position', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const onTopics = vi.fn();
    const poll = pollSequence([event(81, 11)]);
    const done = watchLinuxDoNewTopics(
      { signal: controller.signal, cursor: 80, onTopics },
      {
        fetcher: poll,
        userAgent: 'agent',
        isCurrent: () => true
      }
    );
    await vi.advanceTimersByTimeAsync(600);
    expect(
      poll.mock.calls.map(([input, init]) => [
        new URL(input).search,
        new URLSearchParams(String(init?.body)).get('/new')
      ])
    ).toEqual([
      ['?dlp=t', '80'],
      ['', '81']
    ]);
    expect(onTopics).toHaveBeenCalledWith([expect.objectContaining({ id: '11' })], 81);
    controller.abort();
    await done;
  });

  it('will not use a key from an unknown or different origin or a different bus host', async () => {
    for (const response of [
      bootstrap('https://ping.ldstatic.com', ''),
      bootstrap('https://ping.ldstatic.com', 'https://other.invalid/latest'),
      bootstrap('https://ping.ldstatic.com.other.invalid')
    ]) {
      await expect(
        readLinuxDoSubscription(async () => response, new AbortController().signal, 'agent')
      ).rejects.toThrow();
    }
  });

  it('stops a blocked subscription until explicit verification and reuses the recovered session on the saved cursor', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const onBlocked = vi.fn();
    const session = {};
    const fetcher = vi.fn<Fetcher>();
    const pages = vi
      .fn<Fetcher>()
      .mockResolvedValueOnce(
        withResponseUrl(
          htmlResponse('', { status: 403, headers: { 'cf-mitigated': 'challenge' } }),
          'https://linux.do/latest'
        )
      )
      .mockResolvedValueOnce(bootstrap('https://ping.ldstatic.com'));
    const loadSubscription = vi.fn((ua: string, owner = controller.signal) =>
      readLinuxDoSubscription(pages, owner, ua)
    );
    const options = { userAgent: 'agent', isCurrent: () => true, session, fetcher, loadSubscription };
    const done = watchLinuxDoNewTopics(
      { signal: controller.signal, cursor: 41, onTopics: vi.fn(), onBlocked },
      options
    );
    await vi.advanceTimersByTimeAsync(120_000);
    controller.abort();
    await done;
    expect(loadSubscription).toHaveBeenCalledTimes(1);
    expect(onBlocked).toHaveBeenCalledTimes(1);
    expect(fetcher).not.toHaveBeenCalled();

    const recovery = new AbortController();
    await onBlocked.mock.calls[0]![0](recovery.signal);
    expect(loadSubscription).toHaveBeenLastCalledWith('agent', recovery.signal);
    const next = new AbortController();
    fetcher.mockResolvedValueOnce(pollResponse([event(42, 100)]));
    const onTopics = vi.fn(() => next.abort());
    await watchLinuxDoNewTopics({ signal: next.signal, cursor: 41, onTopics }, options);
    expect(loadSubscription).toHaveBeenCalledTimes(2);
    expect(new URLSearchParams(String(fetcher.mock.calls[0]![1]?.body)).get('/new')).toBe('41');
    expect(onTopics).toHaveBeenCalledWith([expect.objectContaining({ id: '100' })], 42);
  });

  it('renews a long-running subscription even when HTTP 200 does not signal key expiry', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const loadSubscription = vi.fn(async () => ({ key: 'test-only', muted: new Set<number>() }));
    const fetcher = pollSequence([]);
    const done = watchLinuxDoNewTopics(
      { signal: controller.signal, cursor: 80, onTopics: vi.fn() },
      { userAgent: 'agent', isCurrent: () => true, fetcher, loadSubscription }
    );
    await vi.advanceTimersByTimeAsync(100);
    vi.setSystemTime(Date.now() + 7 * 24 * 60 * 60_000);
    await vi.advanceTimersByTimeAsync(500);
    controller.abort();
    await done;
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(loadSubscription).toHaveBeenCalledTimes(2);
  });

  it('rejects oversized or unsafe topic identifiers before dispatching a URL', async () => {
    const fetcher = vi.fn<Fetcher>();
    for (const ids of [Array.from({ length: 1000 }, (_, i) => String(i + 1)), ['9'.repeat(2500)]]) {
      await expect(getLinuxDoNewTopics(ids, { fetcher, linuxDoAccess: { userAgent: 'agent' } })).rejects.toThrow();
    }
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('shares a signed subscription only within the same account and session and never with guest polls', async () => {
    let epoch = 1;
    let account = 'alice';
    const seen: (string | null)[] = [];
    const loadSubscription = vi.fn(async () =>
      bootstrap('https://ping.ldstatic.com', undefined, account + '-' + epoch)
    );
    const gateway = createReadGateway({
      ...inactiveReadingDependencies(),
      getVisibleContentSources: () => sourceValues,
      beforeRequest: async () => undefined,
      readSessionRuntimeSnapshot: (source) => ({
        source,
        authenticated: !!account,
        sessionEpoch: epoch,
        identityKey: account,
        sessionTransitionPending: false,
        identityTrust: account ? 'confirmed' : 'none',
        sourceEnabled: true
      }),
      linuxDoUserAgent: () => 'agent',
      nodeSeekUserAgent: () => 'agent',
      fetcher: loadSubscription,
      anonymousFetcher: async (_url, init) => {
        seen.push(new Headers(init?.headers).get('X-Shared-Session-Key'));
        return new Promise<never>(() => {});
      }
    });
    const reconnect = async () => {
      const plan = gateway.getReadPlan('linuxdo', 'feed');
      if (plan.state !== 'ready') throw new Error('unexpected blocked plan');
      const controller = new AbortController();
      const before = seen.length;
      gateway.watchLinuxDoNewTopics({ signal: controller.signal, cursor: 5, onTopics: vi.fn() }, plan);
      try {
        await vi.waitFor(() => expect(seen.length).toBe(before + 1));
      } finally {
        controller.abort();
      }
      return plan;
    };
    await reconnect();
    const previous = await reconnect();
    expect(loadSubscription).toHaveBeenCalledTimes(1);
    epoch++;
    const onCaughtUp = vi.fn();
    gateway.watchLinuxDoNewTopics(
      { signal: new AbortController().signal, cursor: 5, onTopics: vi.fn(), onCaughtUp },
      previous
    );
    await reconnect();
    expect(onCaughtUp).toHaveBeenCalledTimes(1);
    account = 'bob';
    await reconnect();
    account = '';
    await reconnect();
    expect(seen).toEqual(['alice-1', 'alice-1', 'alice-2', 'bob-2', null]);
    expect(loadSubscription).toHaveBeenCalledTimes(3);
  });

  it('discards rejected credentials before reconnecting and does not let an old owner overwrite a new one', async () => {
    vi.useFakeTimers();
    const session = {};
    const old = Promise.withResolvers<{ key: string; muted: Set<number> }>();
    const load = vi
      .fn<() => typeof old.promise>()
      .mockReturnValueOnce(old.promise)
      .mockResolvedValueOnce({ key: 'second', muted: new Set() })
      .mockResolvedValueOnce({ key: 'third', muted: new Set() });
    const poll = vi
      .fn<Fetcher>()
      .mockResolvedValueOnce(pollResponse([], { status: 401 }))
      .mockImplementation(() => new Promise(() => {}));
    const connect = (controller: AbortController) =>
      watchLinuxDoNewTopics(
        { cursor: 80, onTopics: vi.fn(), signal: controller.signal },
        { session, userAgent: 'agent', isCurrent: () => true, loadSubscription: load, fetcher: poll }
      );
    const first = new AbortController();
    const previous = connect(first);
    await vi.advanceTimersByTimeAsync(1);
    first.abort();
    const background = new AbortController();
    const onCaughtUp = vi.fn();
    const waiting = watchLinuxDoNewTopics(
      { signal: background.signal, backgroundWindow: () => 'open', cursor: 80, onCaughtUp, onTopics: vi.fn() },
      { session, userAgent: 'agent', isCurrent: () => true, loadSubscription: load, fetcher: poll }
    );
    await vi.advanceTimersByTimeAsync(1);
    background.abort();
    await waiting;
    expect(onCaughtUp).toHaveBeenCalledTimes(1);
    expect(load).toHaveBeenCalledTimes(1);
    const next = new AbortController();
    const connected = connect(next);
    await vi.advanceTimersByTimeAsync(5001);
    old.resolve({ key: 'first', muted: new Set() });
    await previous;
    next.abort();
    await connected;
    const last = new AbortController();
    const resumed = connect(last);
    await vi.advanceTimersByTimeAsync(1);
    last.abort();
    await resumed;
    expect(poll.mock.calls.map(([, init]) => new Headers(init?.headers).get('X-Shared-Session-Key'))).toEqual([
      'second',
      'third',
      'third'
    ]);
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('honors Retry-After and drops a late response after an account change', async () => {
    vi.useFakeTimers();
    const { signal } = new AbortController();
    let current = true;
    const onTopics = vi.fn();
    const poll = vi
      .fn<Fetcher>()
      .mockResolvedValueOnce(pollResponse({}, { status: 429, headers: { 'Retry-After': '12' } }))
      .mockImplementationOnce(async () => {
        current = false;
        return pollResponse([event(81, 11)]);
      });
    const done = watchLinuxDoNewTopics(
      { cursor: 80, onTopics, signal },
      {
        fetcher: poll,
        userAgent: 'agent',
        isCurrent: () => current
      }
    );
    await vi.advanceTimersByTimeAsync(11_999);
    expect(poll).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(poll).toHaveBeenCalledTimes(2);
    expect(onTopics).not.toHaveBeenCalled();
  });

  it('keeps a returned child category but discards a topic moved outside the selected branch', async () => {
    const result = await getLinuxDoNewTopics(['21', '22'], {
      category: '11',
      linuxDoAccess: { userAgent: 'agent' },
      fetcher: async (input) =>
        new URL(input).pathname === '/site.json'
          ? jsonResponse({
              categories: [
                { id: 11, name: '父类' },
                { id: 12, name: '子类', parent_category_id: 11 },
                { id: 4, name: '其他' }
              ]
            })
          : linuxDoListResponse(
              [12, 4].map((category_id, index) => ({
                id: 21 + index,
                title: 'Topic',
                created_at: created,
                posts_count: 1,
                category_id
              }))
            )
    });
    expect(result.items.map((topic) => topic.id)).toEqual(['21']);
  });

  it('requests one page of IDs in creation order, without reading the continuation or pins', async () => {
    const row = (id: number, time: string) => ({
      id,
      title: 'Topic ' + id,
      created_at: time,
      posts_count: 1,
      category_id: 11,
      category_name: '开发调优'
    });
    const fetcher = vi.fn<Fetcher>(async () =>
      linuxDoListResponse(
        [{ ...row(10, created), bumped_at: '2026-12-16T08:00:00Z' }, row(11, '2026-12-16T07:00:00Z')],
        '/latest.json?page=1'
      )
    );
    const result = await getLinuxDoNewTopics(['10', '11', '12'], {
      category: '11',
      fetcher,
      linuxDoAccess: { userAgent: 'agent', authenticated: true }
    });
    const requests = fetcher.mock.calls.filter(([input]) => new URL(input).pathname !== '/site.json');
    expect(requests).toHaveLength(1);
    const url = new URL(requests[0]![0]);
    expect(url.pathname).toBe('/latest.json');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      category: '11',
      order: 'created',
      ascending: 'false',
      topic_ids: '10,11,12'
    });
    expect(result.items.map((topic) => topic.id)).toEqual(['11', '10']);
    expect(result.hasMore).toBe(false);
    await expect(getLinuxDoNewTopics(['12'], { fetcher, linuxDoAccess: { userAgent: 'agent' } })).rejects.toThrow();
  });
});
