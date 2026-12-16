import { afterEach, describe, expect, it, vi } from 'vitest';
import { htmlResponse, jsonResponse, linuxDoListResponse, withResponseUrl } from '../../../tests/helpers/jsonResponse';
import { UPLOAD_SINGLE_SHOT_HEADER, type Fetcher } from '@/platform/network/request';
import { readLinuxDoSubscriptionKey, watchLinuxDoNewTopics } from './newTopics';
import { getLinuxDoNewTopics } from './reader';

vi.mock('@/platform/android/secureRandom', () => ({ nativeSecureRandomHex: async () => 'a'.repeat(32) }));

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
const bootstrap = (base: string, url = 'https://linux.do/latest') =>
  withResponseUrl(
    htmlResponse(
      '<meta name="shared_session_key" content="test-only">' +
        '<script type="application/json" id="data-preloaded">' +
        JSON.stringify({ siteSettings: JSON.stringify({ long_polling_base_url: base }) }) +
        '</script>'
    ),
    url
  );
const pollResponse = (data: unknown, init?: ResponseInit) =>
  withResponseUrl(jsonResponse(data, init), 'https://ping.ldstatic.com/message-bus/test/poll');

afterEach(() => vi.useRealTimers());

describe('linux.do new topics', () => {
  it.each([false, true])(
    'recovers new topics between the list and the first cursor (authenticated=%s)',
    async (authenticated) => {
      vi.useFakeTimers();
      const controller = new AbortController();
      const onTopics = vi.fn();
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
      const done = watchLinuxDoNewTopics(
        { category: '11', signal: controller.signal, onTopics, since: Date.parse('2026-12-16T04:59:00Z') },
        {
          fetcher,
          userAgent: 'agent',
          isCurrent: () => true,
          loadSessionKey: authenticated ? async () => 'test-only' : undefined
        }
      );
      await vi.advanceTimersByTimeAsync(1500);
      controller.abort();
      await done;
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
      const controller = new AbortController();
      const arrivals = Array.from({ length: 34 }, (_, index) => event(51 + index, index + 1));
      const onTopics = vi.fn();
      const done = watchLinuxDoNewTopics(
        { signal: controller.signal, onTopics, since: Date.parse('2026-12-16T04:59:00Z') },
        {
          userAgent: 'agent',
          isCurrent: () => true,
          fetcher: async (_url, init) => {
            const cursor = Number(new URLSearchParams(String(init?.body)).get('/new'));
            if (cursor === -1) return pollResponse([{ channel: '/__status', data: { '/new': 84 } }]);
            if (cursor === 84) return new Promise(() => {});
            if (cursor === 0 && shortened) return pollResponse(arrivals.slice(0, 4));
            return pollResponse(arrivals.filter((e) => e.message_id > cursor));
          }
        }
      );
      await vi.advanceTimersByTimeAsync(2000);
      controller.abort();
      await done;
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
      const controller = new AbortController();
      const onTopics = vi.fn();
      const status = { channel: '/__status', data: { '/new': 84 } };
      const earlier = Array.from({ length: 15 }, (_, i) => event(40 + i, 100 + i));
      const recent = gap === 'sparse' ? [event(75, 135)] : Array.from({ length: 29 }, (_, i) => event(56 + i, 116 + i));
      const replay = gap === 'skipped' ? [event(55, 115, 11, 'new_post'), ...recent] : [...recent, status];
      const fetcher = vi
        .fn<Fetcher>()
        .mockResolvedValueOnce(pollResponse([status]))
        .mockResolvedValueOnce(pollResponse(replay))
        .mockResolvedValueOnce(pollResponse([...earlier, ...replay]))
        .mockImplementation(() => new Promise(() => {}));
      const done = watchLinuxDoNewTopics(
        { signal: controller.signal, onTopics, since: Date.parse('2026-12-16T04:59:00Z') },
        { userAgent: 'agent', isCurrent: () => true, fetcher }
      );
      await vi.advanceTimersByTimeAsync(1500);
      controller.abort();
      await done;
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
    { replay: [], position: 80, ids: [] },
    { replay: [{ channel: '/__status', data: { '/new': 80 } }], position: 80, ids: [] },
    { replay: [event(75, 12, 11, 'new_post')], position: 80, ids: [] },
    { replay: [event(81, 13)], position: 81, ids: ['13'] },
    { replay: [event(81, 13), { channel: '/__status', data: { '/new': 80 } }], position: 81, ids: ['13'] }
  ])('commits the handshake through an incomplete replay ($position, $ids)', async ({ replay, position, ids }) => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const onTopics = vi.fn();
    const fetcher = vi
      .fn<Fetcher>()
      .mockResolvedValueOnce(pollResponse([{ channel: '/__status', data: { '/new': 80 } }]))
      .mockResolvedValueOnce(pollResponse(replay))
      .mockImplementation(() => new Promise(() => {}));
    const done = watchLinuxDoNewTopics(
      { signal: controller.signal, onTopics, since: Date.parse('2026-12-16T04:59:00Z') },
      { userAgent: 'agent', isCurrent: () => true, fetcher }
    );
    await vi.advanceTimersByTimeAsync(1000);
    controller.abort();
    await done;
    expect(onTopics.mock.calls).toEqual([[ids.map((id) => ({ id, createdAt: created })), position]]);
    expect(fetcher.mock.calls.at(-1)?.[1]?.body).toBe('%2Fnew=' + position + '&__seq=3');
  });

  it('honors a live status reset and accepts the next publication on the reset channel', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const onTopics = vi.fn();
    const fetcher = vi
      .fn<Fetcher>()
      .mockResolvedValueOnce(pollResponse([{ channel: '/__status', data: { '/new': 4 } }]))
      .mockResolvedValueOnce(pollResponse([event(5, 42)]))
      .mockImplementation(() => new Promise(() => {}));
    const done = watchLinuxDoNewTopics(
      { signal: controller.signal, cursor: 80, onTopics },
      { userAgent: 'agent', isCurrent: () => true, fetcher }
    );
    await vi.advanceTimersByTimeAsync(1000);
    controller.abort();
    await done;
    expect(fetcher.mock.calls[1]?.[1]?.body).toBe('%2Fnew=4&__seq=2');
    expect(onTopics.mock.calls).toEqual([
      [[], 4],
      [[{ id: '42', createdAt: created }], 5]
    ]);
  });

  it('counts topics from the selected category tree only and ignores cyclic parent links', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const onTopics = vi.fn();
    const fetcher = vi
      .fn<Fetcher>()
      .mockResolvedValueOnce(pollResponse([event(81, 1, 11), event(82, 2, 12), event(83, 3, 13), event(84, 4, 14)]))
      .mockImplementation(() => new Promise(() => {}));
    const parents = new Map([
      ['12', '11'],
      ['13', '12'],
      ['14', '14']
    ]);
    const done = watchLinuxDoNewTopics(
      { signal: controller.signal, onTopics, cursor: 80, category: '11', parentCategory: (id) => parents.get(id) },
      { userAgent: 'agent', isCurrent: () => true, fetcher }
    );
    await vi.advanceTimersByTimeAsync(500);
    controller.abort();
    await done;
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
      const poll = vi
        .fn<Fetcher>()
        .mockResolvedValueOnce(pollResponse([{ channel: '/__status', data: { '/new': 50 } }]))
        .mockResolvedValueOnce(
          pollResponse([
            event(50, 10),
            event(51, 11),
            event(52, 12, 4),
            event(53, 13, 11, 'new_post'),
            { ...event(54, 14), channel: '/latest' }
          ])
        )
        .mockImplementation(() => new Promise(() => {}));
      const done = watchLinuxDoNewTopics(
        { category: '11', onTopics, signal },
        {
          fetcher: poll,
          userAgent: 'agent',
          isCurrent: () => true,
          loadSessionKey: authenticated ? (ua) => readLinuxDoSubscriptionKey(session, signal, ua) : undefined
        }
      );
      await vi.advanceTimersByTimeAsync(1000);
      expect(session).toHaveBeenCalledTimes(authenticated ? 1 : 0);
      expect(onTopics.mock.calls).toEqual([
        [[], 50],
        [[{ id: '11', createdAt: created }], 53]
      ]);
      expect(poll.mock.calls.map(([, init]) => init?.body)).toEqual([
        '%2Fnew=-1&__seq=1',
        '%2Fnew=50&__seq=2',
        '%2Fnew=53&__seq=3'
      ]);
      for (const [url, init] of poll.mock.calls) {
        expect(url).toBe('https://ping.ldstatic.com/message-bus/' + 'a'.repeat(32) + '/poll');
        expect(init).toMatchObject({ credentials: 'omit', redirect: 'error', method: 'POST' });
        const headers = new Headers(init?.headers);
        expect(headers.get('cookie')).toBeNull();
        expect(headers.get('Dont-Chunk')).toBe('true');
        expect(headers.get(UPLOAD_SINGLE_SHOT_HEADER)).toBe('1');
        expect(headers.get('X-Shared-Session-Key')).toBe(authenticated ? 'test-only' : null);
      }
      controller.abort();
      await done;
      expect(poll.mock.calls.at(-1)?.[1]?.signal?.aborted).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    }
  );

  it('will not use a key from an unknown or different origin or a different bus host', async () => {
    for (const response of [
      bootstrap('https://ping.ldstatic.com', ''),
      bootstrap('https://ping.ldstatic.com', 'https://other.invalid/latest'),
      bootstrap('https://ping.ldstatic.com.other.invalid')
    ]) {
      await expect(
        readLinuxDoSubscriptionKey(async () => response, new AbortController().signal, 'agent')
      ).rejects.toThrow();
    }
  });

  it('stops bootstrapping in the background when the forum requires verification', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const { signal } = controller;
    const onBlocked = vi.fn();
    const fetcher = vi.fn<Fetcher>();
    const loadSessionKey = vi.fn((ua: string) =>
      readLinuxDoSubscriptionKey(
        async () =>
          withResponseUrl(
            htmlResponse('', { status: 403, headers: { 'cf-mitigated': 'challenge' } }),
            'https://linux.do/latest'
          ),
        signal,
        ua
      )
    );
    const done = watchLinuxDoNewTopics(
      { signal, onTopics: vi.fn(), onBlocked },
      { userAgent: 'agent', isCurrent: () => true, fetcher, loadSessionKey }
    );
    await vi.advanceTimersByTimeAsync(120_000);
    controller.abort();
    await done;
    expect(loadSessionKey).toHaveBeenCalledTimes(1);
    expect(onBlocked).toHaveBeenCalledTimes(1);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('renews a long-running subscription even when HTTP 200 does not signal key expiry', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const loadSessionKey = vi.fn(async () => 'test-only');
    const fetcher = vi
      .fn<Fetcher>()
      .mockResolvedValueOnce(pollResponse([]))
      .mockImplementation(() => new Promise(() => {}));
    const done = watchLinuxDoNewTopics(
      { signal: controller.signal, cursor: 80, onTopics: vi.fn() },
      { userAgent: 'agent', isCurrent: () => true, fetcher, loadSessionKey }
    );
    await vi.advanceTimersByTimeAsync(100);
    vi.setSystemTime(Date.now() + 7 * 24 * 60 * 60_000);
    await vi.advanceTimersByTimeAsync(500);
    controller.abort();
    await done;
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(loadSessionKey).toHaveBeenCalledTimes(2);
  });

  it('rejects oversized or unsafe topic identifiers before dispatching a URL', async () => {
    const fetcher = vi.fn<Fetcher>();
    for (const ids of [Array.from({ length: 1000 }, (_, i) => String(i + 1)), ['9'.repeat(2500)]]) {
      await expect(getLinuxDoNewTopics(ids, { fetcher, linuxDoAccess: { userAgent: 'agent' } })).rejects.toThrow();
    }
    expect(fetcher).not.toHaveBeenCalled();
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
