import { describe, expect, it, vi } from 'vitest';
import { sourceDiagnosticSummary } from '@/platform/diagnostics/sourceDiagnosticSummary';

import { searchLinuxDo, searchLinuxDoSemantic } from './search';

function searchResponse() {
  return new Response(JSON.stringify({ topics: [], posts: [], users: [], grouped_search_result: {} }), {
    headers: { 'content-type': 'application/json' }
  });
}

function searchPage(topics: object[], more: boolean) {
  return { topics, posts: [], users: [], grouped_search_result: { more_full_page_results: more } };
}

function searchTopic(id: number, missingId = false) {
  return {
    ...(missingId ? {} : { id }),
    slug: `topic-${id}`,
    title: `Topic ${id}`,
    created_at: '2026-08-15T00:00:00.000Z',
    posts_count: 1
  };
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
    const offset = lengths.slice(0, page - 1).reduce((sum, length) => sum + length, 0);
    const topics = Array.from({ length: lengths[page - 1]! }, (_, index) => {
      const id = offset + index + 1;
      return searchTopic(id, dropped.has(id));
    });
    return Response.json(searchPage(topics, page < lengths.length));
  });
  const read = (page: number) =>
    searchLinuxDo('pagination', {
      fetcher,
      page,
      linuxDoAccess: { authenticated: true, userAgent: 'LinuxDo WebView UA' }
    });
  return { requests, read };
}

describe('linux.do search', () => {
  it.each([
    [25, 25, 25, 25],
    [25, 50, 10, 30]
  ])(
    'continues through origin pages of lengths %i, %i, %i, %i without overlapping or reloading them',
    async (...lengths) => {
      const source = pagedSearch(new Set(), lengths);
      const responses = [];
      let next: number | null = 1;
      for (const length of lengths) {
        const response = await source.read(next!);
        responses.push(response);
        expect(response.items).toHaveLength(length);
        expect(source.requests).toHaveLength(responses.length);
        next = response.nextPage ?? null;
      }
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
    async (name, search, expected) => {
      const read = (body: string) =>
        search('android', {
          linuxDoAccess: { authenticated: true, userAgent: 'search-test' },
          fetcher: async (url: string) => (url.endsWith('/session/csrf.json') ? Response.json({}) : new Response(body))
        });
      await expect(read(JSON.stringify(searchPage([searchTopic(1, true)], false)))).rejects.toMatchObject({
        reason: 'parse_empty',
        message: name === 'semantic' ? '无法解析 AI 搜索结果，请重试' : '无法解析搜索结果，请重试'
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

  it('skips malformed rows without filling from a later page or losing its continuation', async () => {
    const dropped = new Set([1, 3, 4, 5]);
    const source = pagedSearch(dropped, [3, 2, 1]);
    const first = await source.read(1);
    expect(first.items.map((item) => item.id)).toEqual(['2']);
    expect(sourceDiagnosticSummary(first)).toMatchObject({ candidateCount: 3, validCount: 1 });
    expect(source.requests).toEqual([1]);
    await expect(source.read(first.nextPage!)).rejects.toMatchObject({ reason: 'parse_empty' });
    expect(source.requests).toEqual([1, 2]);
    dropped.clear();
    const second = await source.read(first.nextPage!);
    expect(second.items.map((item) => item.id)).toEqual(['4', '5']);
    const last = await source.read(second.nextPage!);
    expect(last.items.map((item) => item.id)).toEqual(['6']);
    expect(last.nextPage).toBeNull();
    expect(source.requests).toEqual([1, 2, 2, 3]);
  });

  it.each([-1e20, Infinity, 1.5])('stops invalid page %s before dispatching a search request', async (page) => {
    const source = pagedSearch();
    await expect(source.read(page)).resolves.toMatchObject({ items: [], hasMore: false, nextPage: null });
    expect(source.requests).toEqual([]);
  });

  it('preserves text that only resembles a callout after removing a marker from a search excerpt', async () => {
    const data = searchPage([searchTopic(2, true), { ...searchTopic(1), excerpt: '[[!TIP]!note]正文' }], false);
    const result = await searchLinuxDoSemantic('正文', { fetcher: async () => Response.json(data) });
    expect(result.items[0]).toMatchObject({ excerpt: '[!note]正文', isAiGenerated: true });
    expect(sourceDiagnosticSummary(result)).toMatchObject({ candidateCount: 2, validCount: 1, droppedCount: 1 });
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
