import { describe, expect, it, vi } from 'vitest';

import { searchLinuxDo, searchLinuxDoSemantic } from './search';

function searchResponse() {
  return new Response(JSON.stringify({ topics: [], posts: [], users: [], grouped_search_result: {} }), {
    headers: { 'content-type': 'application/json' }
  });
}

function pagedSearch(dropped: ReadonlySet<number> = new Set(), lengths = [50, 50, 50, 50]) {
  const requests: number[] = [];
  const fetcher = vi.fn(async (input: string) => {
    const url = new URL(input);
    if (url.pathname === '/session/csrf.json') return Response.json({ csrf: 'page-token' });
    if (url.origin !== 'https://linux.do' || !['/search', '/search.json'].includes(url.pathname))
      throw new Error(`Unexpected local search request: ${url.pathname}`);
    const page = Number(url.searchParams.get('page'));
    if (!Number.isSafeInteger(page) || page < 1 || page > lengths.length)
      throw new Error('Unexpected upstream search page');
    requests.push(page);
    return Response.json({
      topics: Array.from({ length: lengths[page - 1]! }, (_, index) => {
        const id = lengths.slice(0, page - 1).reduce((sum, length) => sum + length, 0) + index + 1;
        return {
          ...(dropped.has(id) ? {} : { id }),
          slug: `topic-${id}`,
          title: `Topic ${id}`,
          created_at: '2026-08-15T00:00:00.000Z',
          posts_count: 1
        };
      }),
      posts: [],
      users: [],
      grouped_search_result: { more_full_page_results: page < lengths.length }
    });
  });
  const read = (
    page: number,
    limit: number,
    continuation?: Awaited<ReturnType<typeof searchLinuxDo>>['continuation']
  ) =>
    searchLinuxDo('pagination', {
      fetcher,
      limit,
      page,
      continuation,
      linuxDoAccess: { authenticated: true, userAgent: 'LinuxDo WebView UA' }
    });
  return { requests, read };
}

describe('linux.do search', () => {
  it('returns a fully buffered tail without hitting a rate-limited transport', async () => {
    const source = pagedSearch(new Set(), [35, 40]);
    const first = await source.read(1, 50);
    expect(first.items).toHaveLength(50);
    expect(first.hasMore).toBe(true);

    const fetcher = vi.fn(async () => new Response('', { status: 429 }));
    const last = await searchLinuxDo('pagination', {
      fetcher,
      limit: 50,
      page: 2,
      continuation: first.continuation,
      linuxDoAccess: { authenticated: true, userAgent: 'LinuxDo WebView UA' }
    });
    expect(last.items.map((item) => Number(item.id))).toEqual(Array.from({ length: 25 }, (_, index) => index + 51));
    expect(last).toMatchObject({ hasMore: false, nextPage: null });
    expect(source.requests).toEqual([1, 2]);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([
    [25, 25, 25, 25],
    [25, 50, 10, 30]
  ])(
    'continues through origin pages of lengths %i, %i, %i, %i without overlapping or reloading them',
    async (...lengths) => {
      const source = pagedSearch(new Set(), lengths);
      const first = await source.read(1, 50);
      const second = await source.read(2, 50, first.continuation);
      const responses = second.hasMore
        ? [first, second, await source.read(3, 50, second.continuation)]
        : [first, second];
      const count = lengths.reduce((sum, length) => sum + length, 0);
      expect(responses.flatMap((part) => part.items.map((item) => Number(item.id)))).toEqual(
        Array.from({ length: count }, (_, index) => index + 1)
      );
      expect(responses.at(-1)).toMatchObject({ hasMore: false, nextPage: null });
      expect(source.requests).toEqual([1, 2, 3, 4]);
    }
  );
  it('propagates rate limiting during the optional CSRF read and stops an empty server page', async () => {
    const limited = vi.fn(async (url: string) =>
      url.endsWith('/session/csrf.json') ? new Response('', { status: 429 }) : Response.json({ topics: [] })
    );
    const access = { linuxDoAccess: { authenticated: true, userAgent: 'fixture' } };
    await expect(searchLinuxDo('test', { ...access, fetcher: limited })).rejects.toMatchObject({ status: 429 });
    expect(limited).toHaveBeenCalledTimes(1);
    const empty = await searchLinuxDo('test', {
      ...access,
      fetcher: async () => Response.json({ topics: [], grouped_search_result: { more_full_page_results: true } })
    });
    expect(empty).toMatchObject({ hasMore: false, nextPage: null });
  });
  it.each([
    ['standard', searchLinuxDo, { noMatches: true }],
    ['semantic', searchLinuxDoSemantic, {}]
  ] as const)(
    'distinguishes the %s zero-match envelope from an incomplete or failed response',
    async (_name, search, expected) => {
      const read = (body: string) =>
        search('android', {
          linuxDoAccess: { authenticated: true, userAgent: 'search-test' },
          fetcher: async (url: string) => (url.endsWith('/session/csrf.json') ? Response.json({}) : new Response(body))
        });
      const empty = { posts: [], grouped_search_result: { post_ids: [], error: null } };
      await expect(read(JSON.stringify(empty))).resolves.toMatchObject({
        items: [],
        hasMore: false,
        nextPage: null,
        ...expected
      });
      await expect(read('{"topics":[]}')).resolves.toMatchObject({ items: [], hasMore: false, ...expected });

      for (const body of [
        '',
        '{}',
        JSON.stringify({ ...empty, topics: null }),
        JSON.stringify({ ...empty, topics: {} }),
        JSON.stringify({ ...empty, posts: [{ id: 1, topic_id: 2 }] }),
        JSON.stringify({ ...empty, grouped_search_result: { post_ids: [1] } }),
        JSON.stringify({ ...empty, topics: [], grouped_search_result: { post_ids: [1] } })
      ]) {
        await expect(read(body)).rejects.toThrow();
      }
      await expect(
        read(JSON.stringify({ ...empty, grouped_search_result: { post_ids: [], error: '原站搜索繁忙' } }))
      ).rejects.toThrow('原站搜索繁忙');
      await expect(read(JSON.stringify({ ...empty, topics: [], errors: ['请求受限'] }))).rejects.toThrow('请求受限');
    }
  );

  it.each([undefined, {}, { authenticated: false }])(
    'refuses search without authenticated proof %j before transport',
    async (linuxDoAccess) => {
      const fetcher = vi.fn();

      await expect(searchLinuxDo('performance', { fetcher, linuxDoAccess })).rejects.toMatchObject({
        kind: 'login-required',
        source: 'linuxdo'
      });
      expect(fetcher).not.toHaveBeenCalled();
    }
  );

  it('does not reuse a CSRF token after the authenticated transport changes', async () => {
    const firstFetcher = vi.fn(async (input: string, _init?: RequestInit) =>
      input.endsWith('/session/csrf.json')
        ? new Response(JSON.stringify({ csrf: 'first-account-token' }))
        : searchResponse()
    );
    const secondFetcher = vi.fn(async (input: string, _init?: RequestInit) =>
      input.endsWith('/session/csrf.json')
        ? new Response(JSON.stringify({ csrf: 'second-account-token' }))
        : searchResponse()
    );
    const access = { authenticated: true, userAgent: 'LinuxDo WebView UA' };

    await searchLinuxDo('first account', { fetcher: firstFetcher, linuxDoAccess: access });
    await searchLinuxDo('second account', { fetcher: secondFetcher, linuxDoAccess: access });

    expect(secondFetcher).toHaveBeenCalledTimes(2);
    expect(secondFetcher.mock.calls[0]?.[0]).toBe('https://linux.do/session/csrf.json');
    expect(new Headers(secondFetcher.mock.calls[1]?.[1]?.headers).get('X-CSRF-Token')).toBe('second-account-token');
  });

  it('trusts the search cursor instead of probing one extra result', async () => {
    const topics = Array.from({ length: 30 }, (_, index) => ({
      id: index + 1,
      slug: `topic-${index + 1}`,
      title: `Topic ${index + 1}`,
      created_at: '2026-08-15T00:00:00.000Z',
      posts_count: 1
    }));
    const fetcher = vi.fn(async (input: string) =>
      input.endsWith('/session/csrf.json')
        ? new Response(JSON.stringify({ csrf: 'token' }))
        : new Response(
            JSON.stringify({
              topics,
              posts: [],
              users: [],
              grouped_search_result: { more_full_page_results: true }
            })
          )
    );

    const result = await searchLinuxDo('performance', {
      fetcher,
      limit: 30,
      linuxDoAccess: { authenticated: true, userAgent: 'LinuxDo WebView UA' }
    });

    expect(result.items).toHaveLength(30);
    expect(result).toMatchObject({ hasMore: true, nextPage: 2 });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each([30, 50])('preserves raw search windows and their requests when all rows parse (limit %s)', async (limit) => {
    const source = pagedSearch();
    let continuation: Awaited<ReturnType<typeof searchLinuxDo>>['continuation'];
    for (const page of [1, 2, 3, 4]) {
      const result = await source.read(page, limit, continuation);
      continuation = result.continuation;
      expect(result.items.map((topic) => Number(topic.id))).toEqual(
        Array.from({ length: limit }, (_, index) => (page - 1) * limit + index + 1)
      );
      expect(result).toMatchObject({ hasMore: page * limit < 200, nextPage: page * limit < 200 ? page + 1 : null });
    }
    expect(source.requests).toEqual(limit === 30 ? [1, 2, 3] : [1, 2, 3, 4]);
  });

  it.each([30, 50])(
    'consumes malformed rows in their raw search window without overlapping later pages (limit %s)',
    async (limit) => {
      const dropped = new Set([1, 12, 25]);
      const source = pagedSearch(dropped);
      const ids: number[] = [];
      let continuation: Awaited<ReturnType<typeof searchLinuxDo>>['continuation'];
      for (const page of [1, 2, 3, 4]) {
        const result = await source.read(page, limit, continuation);
        continuation = result.continuation;
        const pageIds = result.items.map((topic) => Number(topic.id));
        expect(pageIds).toEqual(
          Array.from({ length: limit }, (_, index) => (page - 1) * limit + index + 1).filter((id) => !dropped.has(id))
        );
        ids.push(...pageIds);
        expect(result).toMatchObject({ hasMore: page * limit < 200, nextPage: page * limit < 200 ? page + 1 : null });
      }
      expect(ids).toEqual(Array.from({ length: limit * 4 }, (_, index) => index + 1).filter((id) => !dropped.has(id)));
      expect(new Set(ids).size).toBe(ids.length);
      expect(source.requests).toEqual(limit === 30 ? [1, 2, 3] : [1, 2, 3, 4]);
    }
  );

  it.each([30, 50])(
    'continues after a completely malformed raw window without filling from the next window (limit %s)',
    async (limit) => {
      const source = pagedSearch(new Set(Array.from({ length: limit }, (_, index) => index + 1)));
      const first = await source.read(1, limit);
      expect(first).toMatchObject({ items: [], hasMore: true, nextPage: 2 });
      expect(source.requests).toEqual([1]);
      const next = await source.read(2, limit, first.continuation);
      expect(next.items.map((topic) => Number(topic.id))).toEqual(
        Array.from({ length: limit }, (_, index) => limit + index + 1)
      );
    }
  );

  it('ends at an exhausted raw tail even when every returned row is malformed', async () => {
    const source = pagedSearch(new Set(Array.from({ length: 20 }, (_, index) => 181 + index)));
    await expect(source.read(7, 30)).resolves.toMatchObject({ items: [], hasMore: false, nextPage: null });
    expect(source.requests).toEqual([1, 2, 3, 4]);
  });

  it('retains fractional Array.slice endpoints without fetching past the requested raw interval', async () => {
    const source = pagedSearch();
    expect((await source.read(1, 2.5)).items.map((topic) => topic.id)).toEqual(['1', '2']);
    expect((await source.read(2, 2.5)).items.map((topic) => topic.id)).toEqual(['3', '4', '5']);
    expect(source.requests).toEqual([1, 1]);
  });

  it('retains a nonfinite raw interval without dispatching a search request', async () => {
    for (const options of [
      { page: Infinity, limit: 30 },
      { page: 1, limit: Infinity }
    ]) {
      const fetcher = vi.fn(async () => searchResponse());
      await expect(
        searchLinuxDo('number boundary', {
          ...options,
          fetcher,
          linuxDoAccess: { authenticated: true, userAgent: 'LinuxDo WebView UA' }
        })
      ).resolves.toMatchObject({ items: [], hasMore: false, nextPage: null });
      expect(fetcher).not.toHaveBeenCalled();
    }
  });

  it('extracts raw search blurb HTML once while keeping already-normalized topic excerpts and plain titles un-decoded', async () => {
    const fetcher = vi.fn(async (input: string) =>
      input.endsWith('/session/csrf.json')
        ? Response.json({ csrf: 'blurb-token' })
        : Response.json({
            topics: [
              {
                id: 501,
                slug: 'blurb-topic',
                title: 'Plain &copy; &amp; &#128; title',
                created_at: '2026-08-15T00:00:00.000Z',
                posts_count: 1,
                excerpt: '<p>ignored fallback</p>'
              },
              {
                id: 502,
                slug: 'excerpt-fallback-topic',
                fancy_title: '&#128; &#0; &#x1F600 &Lt; &Gt; &unknownref; &amp;copy;',
                created_at: '2026-08-15T00:00:00.000Z',
                posts_count: 1,
                excerpt: '<p>&amp;copy; &amp;lt;tag&amp;gt; &#128; &#x1F600 &Lt; &Gt; &unknownref;</p>'
              }
            ],
            posts: [
              { topic_id: 501, post_number: 2, username: 'earlier', blurb: 'Earlier result' },
              {
                topic_id: 501,
                post_number: 3,
                username: 'reply-author',
                blurb: '<span class="search-highlight">&amp;copy;</span> &#128; &#0; &#x1F600 &Lt; &Gt; &unknownref;'
              }
            ],
            users: [],
            grouped_search_result: { more_full_page_results: false }
          })
    );

    const result = await searchLinuxDo('copy', {
      fetcher,
      limit: 30,
      linuxDoAccess: { authenticated: true, userAgent: 'LinuxDo WebView UA' }
    });

    expect(result.items[0]).toMatchObject({
      id: '501',
      matchedReplyAuthor: { author: 'reply-author' },
      title: 'Plain &copy; &amp; &#128; title',
      excerpt: '&copy; € \uFFFD 😀 ≪ ≫ &unknownref;'
    });
    expect(result.items[1]).toMatchObject({
      id: '502',
      title: '€ \uFFFD 😀 ≪ ≫ &unknownref; &copy;',
      excerpt: '&copy; &lt;tag&gt; € 😀 ≪ ≫ &unknownref;'
    });
    expect(result.items[0]?.viewCount).toBeUndefined();
    expect(result.items[1]?.viewCount).toBeUndefined();
    expect(result.items[1]?.matchedReplyAuthor).toBeUndefined();
  });

  it('decodes data-preloaded attribute JSON once without double-decoding embedded HTML entity text', async () => {
    const { linuxDoPreloadedData } = await import('./preloadedData');
    const encodedPayload = JSON.stringify({
      topic: JSON.stringify({ title: 'Literal &copy; &amp;copy; title' })
    })
      .replace(/&/g, '&amp;')
      .replace(/"/g, '&quot;');
    const parsed = linuxDoPreloadedData(`<div id="data-preloaded" data-preloaded="${encodedPayload}"></div>`);
    expect(JSON.parse(String(parsed.topic))).toEqual({ title: 'Literal &copy; &amp;copy; title' });
  });
});
