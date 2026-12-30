import { jsonResponse, jsonTextResponse, linuxDoListResponse } from '../../tests/helpers/jsonResponse';
import { encodeNodeSeekPayload, nodeSeekRotatingTopic } from '../../tests/helpers/nodeSeekPayload';
import { captureDiagnosticEvents } from '../../tests/helpers/diagnosticEvents';
import { describe, expect, it, vi } from 'vitest';

const { emptySecureStore } = await vi.hoisted(() => import('../../tests/helpers/storageMocks'));
vi.mock('expo-secure-store', emptySecureStore);
vi.mock('react-native', () => ({ NativeModules: {} }));

import { getCategories, getFeed as directFeed, type FeedRequest } from './feedRead';
import { createReadGateway } from './readGateway';
import { aggregateFeedContext, inactiveReadingDependencies } from '../../tests/helpers/reading';
import { createSessionRuntimeSnapshot, confirmedSessionSnapshot } from '../../tests/helpers/accountSessions';
import { sourceValues, sourceForForumHost } from '@/domain/forum/sourceCatalog';
import { createFeedPageProjection, previewFeed, startFeed } from './feedPages';
import type { FeedResponse, Source } from '@/domain/forum/models';
import { accessRequirementLevelValue } from '@/domain/forum/presentation';
import type { Fetcher } from '@/platform/network/request';
import { beginDiagnosticTrace, setDiagnosticWriter } from '@/platform/diagnostics/diagnostics';
import { sourceDiagnosticSummary } from '@/platform/diagnostics/sourceDiagnosticSummary';
import { isExplicitlyUnseenLinuxDoTopic } from '@/sources/linuxdo/feedReadingEvidence';
import * as v2exReader from '@/sources/v2ex/reader';
import { expectFeedPageIds, orderedFeedFetcher } from '../../tests/helpers/linuxDoFeed';
import { createTestTopic } from '../../tests/helpers/topicFixtures';

type FeedOptions = Omit<FeedRequest, 'source'> & {
  sources?: readonly Source[];
  fetcher: Fetcher;
  signedIn?: readonly Source[];
  diagnosticTrace?: ReturnType<typeof beginDiagnosticTrace>;
};

function readAggregate({
  sources = sourceValues,
  fetcher,
  signedIn = ['yaohuo'],
  diagnosticTrace,
  ...options
}: FeedOptions) {
  const gateway = createReadGateway({
    ...inactiveReadingDependencies(),
    getVisibleContentSources: () => sources,
    beforeRequest: async () => undefined,
    fetcher,
    anonymousFetcher: fetcher,
    nodeSeekUserAgent: () => 'fixture',
    linuxDoUserAgent: () => 'fixture',
    readSessionRuntimeSnapshot: (site) =>
      signedIn.includes(site)
        ? confirmedSessionSnapshot(site, site + ':fixture', 1)
        : createSessionRuntimeSnapshot(site, { identityTrust: 'none' })
  });
  return gateway.getFeed(
    { source: 'all', ...options },
    { ...aggregateFeedContext(gateway, sources), trace: diagnosticTrace }
  );
}

function nextPosition(previous: FeedResponse) {
  return { page: previous.nextPage!, cursor: previous.nextCursor ?? undefined };
}

function nextFeedPage(options: FeedOptions, previous: FeedResponse) {
  return readAggregate({ ...options, ...nextPosition(previous) });
}

async function readAggregatePair(fetcher: Fetcher, limit = 2) {
  const options = { limit, fetcher };
  const first = await readAggregate(options);
  const second = await readAggregate({ ...options, page: first.nextPage ?? 2, cursor: first.nextCursor ?? undefined });
  return { first, second };
}

function aggregateCursor({ nextCursor }: FeedResponse) {
  if (typeof nextCursor !== 'object' || nextCursor?.kind !== 'aggregate') throw new Error('Missing aggregate position');
  return nextCursor;
}

function positions(response: FeedResponse) {
  return Object.fromEntries(
    aggregateCursor(response).states.flatMap((state) =>
      state.continuation ? [[state.source, state.continuation]] : []
    )
  );
}

const linuxDoTopic = (id: number) => ({
  id,
  slug: `topic-${id}`,
  title: `Topic ${id}`,
  created_at: new Date(Date.UTC(2026, 9, 1, 12, 0, 0) - id * 60_000).toISOString(),
  posts_count: 1
});

it('applies updates for later feed rows once without changing the original first page', () => {
  const head = createTestTopic('linuxdo', '1', {});
  const later = createTestTopic('linuxdo', '2', {});
  const pinned = { ...later, pinned: true };
  const first = { items: [head], errors: {}, topicUpdates: [pinned] };
  const second = { items: [head, later], errors: {} };
  const project = createFeedPageProjection();
  expect(project([first], 'all').items).toEqual([head]);
  expect(project([first, second], 'linuxdo').items).toEqual([head, pinned]);
  expect(project([first, second], 'all').items).toEqual([head]);
  expect(project([{ items: [head], errors: {} }, second], 'all').items).toEqual([head, later]);
  expect(first.items).toEqual([head]);
});

it('fills aggregate pages with unique candidates and merges access before buffering the remainder', async () => {
  const head = Array.from({ length: 30 }, (_, i) => linuxDoTopic(i + 1));
  const next = [
    { ...linuxDoTopic(11), required_trust_level: 3 },
    ...head.slice(1).map(({ id }) => linuxDoTopic(id + 99))
  ];
  const fetcher = vi.fn(async (input: string) => {
    const url = new URL(input);
    if (url.pathname === '/filter.json') return linuxDoListResponse([]);
    return url.searchParams.has('page')
      ? linuxDoListResponse(next)
      : linuxDoListResponse(head, '/latest?order=created&page=1');
  });
  const options = { sources: ['linuxdo'] as const, limit: 30, fetcher };
  const first = await readAggregate({ ...options, limit: 10 });
  expect(first.items.map((item) => item.id)).toEqual(head.slice(0, 10).map(({ id }) => String(id)));
  fetcher.mockClear();
  const second = await nextFeedPage(options, first);
  expect(second.items.map((item) => item.id)).toEqual([
    ...head.slice(10).map(({ id }) => String(id)),
    ...Array.from({ length: 10 }, (_, i) => String(101 + i))
  ]);
  expect(second.items[0].accessRequirement).toMatchObject({ type: 'level', label: '需等级' });
  expect(accessRequirementLevelValue(second.items[0].accessRequirement)).toBe(3);
  const third = await nextFeedPage(options, second);
  expect(third.items.map((item) => item.id)).toEqual(Array.from({ length: 19 }, (_, i) => String(111 + i)));
  expect(third.hasMore).toBe(false);
  expect(fetcher.mock.calls.map(([input]) => new URL(input).searchParams.get('page'))).toEqual(['1']);
});

const nodeSeekPayload = encodeNodeSeekPayload({
  rotateTopics: [nodeSeekRotatingTopic(1, 'NodeSeek', 'alice', '2026-05-20T00:00:00.000Z')],
  allCategory: [{ key: 'tech', cn_text: '技术' }]
});

describe('feed read', () => {
  const nodeSeekRow = (id: number, date: string, pinned = false) => `
    <li class="post-list-item"><div class="post-title"><a href="/post-${id}-1">Topic ${id}</a>${
      pinned ? '<span title="置顶"><svg class="pined"><use href="#pin" /></svg></span>' : ''
    }</div><span class="info-last-comment-time"><time datetime="${date}"></time></span></li>`;

  it('excludes pinned topics from the aggregate preview and page while keeping them in the source feed', async () => {
    const fetcher = vi.fn(
      async (url: string) =>
        new Response(
          new URL(url).hostname === 'www.v2ex.com'
            ? `<div class="cell item"><a class="topic-link" href="/t/1">V2EX 1</a></div>
         <div class="cell item"><a class="topic-link" href="/t/6">V2EX 6</a></div>`
            : nodeSeekRow(1, '2026-03-01T00:00:00Z', true) +
                nodeSeekRow(2, '2026-02-01T00:00:00Z', true) +
                nodeSeekRow(1, '2026-10-01T00:00:00Z') +
                nodeSeekRow(3, '2026-09-01T00:00:00Z') +
                nodeSeekRow(4, '2026-08-01T00:00:00Z')
        )
    );
    const onProgress = vi.fn<(response: FeedResponse) => void>();
    const result = await readAggregate({
      sources: ['nodeseek', 'v2ex'],
      limit: 4,
      fetcher,
      opening: startFeed(onProgress)
    });
    expect(
      onProgress.mock.lastCall?.[0].items.filter((item) => item.source === 'nodeseek').map((item) => item.id)
    ).toEqual(['3', '4']);
    expect(result.items.filter((item) => item.source === 'nodeseek').map((item) => item.id)).toEqual(['3', '4']);
    expect(result.items.filter((item) => item.source === 'v2ex').map((item) => item.id)).toEqual(['1', '6']);
    expect(result.hasMore).toBe(false);

    const singleSource = await directFeed({ source: 'nodeseek', limit: 5, fetcher });
    expect(singleSource.items.filter((item) => item.pinned).map((item) => item.id)).toEqual(['1', '2']);
  });

  it('keeps the next page available when the aggregate first page contains only pinned topics', async () => {
    const fetcher = vi.fn(
      async (url: string) =>
        new Response(
          new URL(url).pathname === '/recent'
            ? '<div class="cell item"><a class="topic-link" href="/t/3">Regular topic</a></div>'
            : [1, 2]
                .map(
                  (id) => `<div class="cell item" style="background-image: url(/corner_star.png)">
                  <a class="topic-link" href="/t/${id}">Pinned topic ${id}</a></div>`
                )
                .join('') + '<a href="/recent">更多新主题</a>'
        )
    );
    const options = { sources: ['v2ex'], limit: 1, fetcher } satisfies FeedOptions;
    const onProgress = vi.fn();
    const first = await readAggregate({ ...options, opening: startFeed(onProgress) });
    expect(first).toMatchObject({ items: [], errors: {}, hasMore: true, nextPage: 2 });
    expect(onProgress).not.toHaveBeenCalled();
    expect(sourceDiagnosticSummary(first)).toMatchObject({ isExpectedEmpty: true, isParseEmpty: false });

    const second = await readAggregate({ ...options, page: 2, cursor: first.nextCursor ?? undefined });
    expect(second.items.map(({ id }) => id)).toEqual(['3']);
  });

  it('drops a buffered topic when the next source page marks it pinned', async () => {
    const cached = nodeSeekRow(1, '2026-10-01T00:00:00Z');
    const fetcher = vi.fn(
      async (url: string) =>
        new Response(
          new URL(url).pathname === '/page-2'
            ? nodeSeekRow(1, '2026-10-01T00:00:00Z', true) + nodeSeekRow(2, '2026-09-01T00:00:00Z')
            : nodeSeekRow(3, '2026-10-02T00:00:00Z') + cached + '<a href="/page-2">下一页</a>'
        )
    );
    const options = { sources: ['nodeseek'] as const, fetcher };
    const first = await readAggregate({ ...options, limit: 1 });
    expect(first.items.map(({ id }) => id)).toEqual(['3']);
    const result = await nextFeedPage({ ...options, limit: 2 }, first);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(result.items.map(({ id }) => id)).toEqual(['2']);
    expect(result.hasMore).toBe(false);
  });

  it('excludes a known pinned topic when it returns without its badge on a later source page', async () => {
    const fetcher = vi.fn(
      async (url: string) =>
        new Response(
          new URL(url).pathname === '/page-2'
            ? nodeSeekRow(1, '2026-10-01T00:00:00Z') + nodeSeekRow(3, '2026-08-01T00:00:00Z')
            : nodeSeekRow(1, '2026-10-01T00:00:00Z', true) +
                nodeSeekRow(2, '2026-09-01T00:00:00Z') +
                '<a href="/page-2">下一页</a>'
        )
    );
    const options = { sources: ['nodeseek'], limit: 2, fetcher } satisfies FeedOptions;
    const first = await readAggregate(options);
    expect(first.items.map(({ id }) => id)).toEqual(['2']);
    expect(first.hasMore).toBe(true);

    const second = await readAggregate({ ...options, page: 2, cursor: first.nextCursor ?? undefined });
    expect(second.items.map(({ id }) => id)).toEqual(['3']);
    expect(second.hasMore).toBe(false);

    fetcher.mockResolvedValueOnce(new Response(nodeSeekRow(1, '2026-10-01T00:00:00Z')));
    const refreshed = await readAggregate(options);
    expect(refreshed.items.map(({ id }) => id)).toEqual(['1']);
  });

  it.each([
    { hasMore: false, nextPage: 3 },
    { hasMore: true, nextPage: 2, nextCursor: 'same' }
  ])('stops a source whose adapter has no advancing position %j', async (answer) => {
    const adapter = vi
      .spyOn(v2exReader, 'getV2exFeed')
      .mockResolvedValueOnce({ items: [], errors: {}, hasMore: true, nextPage: 2, nextCursor: 'same' })
      .mockResolvedValueOnce({ items: [], errors: {}, ...answer });
    try {
      const options = { sources: ['v2ex'] as const, fetcher: vi.fn() };
      const result = await nextFeedPage(options, await readAggregate(options));
      expect(result).toMatchObject({ hasMore: false, nextPage: null, nextCursor: undefined });
      expect(adapter).toHaveBeenCalledTimes(2);
    } finally {
      adapter.mockRestore();
    }
  });

  it.each(['items', 'topicUpdates'] as const)(
    'isolates a mislabelled feed source before previewing or buffering %s',
    async (field) => {
      const adapter = vi.spyOn(v2exReader, 'getV2exFeed').mockResolvedValueOnce({
        items: [createTestTopic('v2ex', '1', {})],
        errors: {},
        [field]: [createTestTopic('yaohuo', '7', {})]
      });
      try {
        const onProgress = vi.fn();
        const result = await readAggregate({
          sources: ['v2ex'],
          fetcher: vi.fn(),
          opening: startFeed(onProgress)
        });
        expect(onProgress).not.toHaveBeenCalled();
        expect(result).toMatchObject({ items: [], validSources: [], errors: { v2ex: { kind: 'ordinary' } } });
        expect(result.topicUpdates).toBeUndefined();
        expect(result.nextCursor).toBeUndefined();
      } finally {
        adapter.mockRestore();
      }
    }
  );

  it('isolates a category whose source disagrees with the requested adapter', async () => {
    const adapter = vi.spyOn(v2exReader, 'getV2exCategories').mockResolvedValueOnce({
      items: [{ id: '7', name: 'Other', source: 'yaohuo' }],
      errors: {}
    });
    try {
      await expect(getCategories({ source: 'v2ex' })).rejects.toThrow('返回内容与请求来源不一致');
    } finally {
      adapter.mockRestore();
    }
  });

  it('drains buffered rows and keeps a new opaque position on the same upstream page', async () => {
    const topic = (id: string) => createTestTopic('v2ex', id, { title: id, author: 'tester' });
    const adapter = vi
      .spyOn(v2exReader, 'getV2exFeed')
      .mockResolvedValueOnce({
        items: [topic('0'), topic('1'), topic('2')],
        errors: {},
        hasMore: true,
        nextPage: 2,
        nextCursor: 'old'
      })
      .mockResolvedValueOnce({ items: [topic('3')], errors: {}, hasMore: true, nextPage: 2, nextCursor: 'new' })
      .mockResolvedValueOnce({ items: [], errors: {}, hasMore: false, nextPage: null });
    try {
      const options = { sources: ['v2ex'] as const, limit: 1, fetcher: vi.fn() };
      let result = await readAggregate(options);
      for (const id of ['0', '1', '2', '3']) {
        expect(result.items.map((item) => item.id)).toEqual([id]);
        if (id !== '3') expect(adapter).toHaveBeenCalledTimes(1);
        result = await nextFeedPage(options, result);
      }
      expect(result).toMatchObject({ items: [], hasMore: false });
      expect(adapter.mock.calls.map(([options]) => [options?.page, options?.cursor])).toEqual([
        [1, undefined],
        [2, 'old'],
        [2, 'new']
      ]);
    } finally {
      adapter.mockRestore();
    }
  });

  it('shows completed sources while a cold connection is still reading, then keeps visible posts in order', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const progress = vi.fn();
    const fetcher = vi.fn(async (input: string, init?: RequestInit) => {
      if (input.includes('nodeseek.com')) {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 6_000);
          init?.signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              reject(new DOMException('aborted', 'AbortError'));
            },
            { once: true }
          );
        });
        return new Response(`<script id="__NODESEEK_DATA__" type="application/json">${nodeSeekPayload}</script>`);
      }
      return new Response(
        [901, 902, 903]
          .map(
            (id) =>
              `<div class="cell item"><a class="topic-link" href="/t/${id}#reply0">Ready ${id}</a><a class="node" href="/go/create">create</a><strong><a href="/member/neo">neo</a></strong><span title="2026-05-20 00:00:00 +08:00"></span></div>`
          )
          .join('')
      );
    });
    const request = readAggregate({
      limit: 2,
      sources: ['nodeseek', 'v2ex'],
      fetcher,
      signal: controller.signal,
      opening: startFeed(progress)
    });
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(progress).toHaveBeenCalledWith(
        expect.objectContaining({ items: [expect.objectContaining({ id: '901' })] })
      );
      await vi.advanceTimersByTimeAsync(6_000);
      const result = await request;
      expect(result.errors).toEqual({});
      expect(result.items.map((item) => item.id)).toEqual(['901', '1']);
      expect(
        progress.mock.calls
          .flatMap(([value]) => value.items)
          .every((item) => result.items.some((final) => final.id === item.id))
      ).toBe(true);
    } finally {
      controller.abort();
      await request.catch(() => undefined);
      vi.useRealTimers();
    }
  });

  it('keeps activity order independent of all 24 return orders and drains the remaining candidates once', async () => {
    const order: Source[] = ['linuxdo', 'nodeseek', 'v2ex', 'yaohuo'];
    function permutations(sites: Source[]): Source[][] {
      if (!sites.length) return [[]];
      return sites.flatMap((s) => permutations(sites.filter((other) => other !== s)).map((rest) => [s, ...rest]));
    }
    const ids = Array.from({ length: 15 }, (_, i) => i + 1);
    const pages = {
      linuxdo: () =>
        linuxDoListResponse(
          ids.map((id) => ({ id, title: `L${id}`, created_at: '2026-10-01T00:00:00Z', posts_count: 1 }))
        ),
      nodeseek: () => new Response(ids.map((id) => nodeSeekRow(id, '2026-09-01T00:00:00Z')).join('')),
      v2ex: () => new Response(ids.map((id) => v2exAllRow(id, `V${id}`, '2026-08-01 00:00:00 +08:00')).join('')),
      yaohuo: () =>
        new Response(
          ids
            .map((id) => `<div class="listdata"><a href="/bbs-${id}.html">Y${id}</a>/tester/阅1/2026-05-20 10:00</div>`)
            .join('')
        )
    };
    const expected = ids.flatMap((id) => order.map((source) => `${source}:${id}`));
    vi.useFakeTimers();
    try {
      for (const permutation of permutations(order)) {
        const seen: Source[] = [];
        const options: FeedOptions = {
          signedIn: ['linuxdo', 'yaohuo'],
          fetcher: async (input) => {
            const source = sourceForForumHost(new URL(input).hostname);
            if (!source) throw new Error('Unexpected source');
            if (new URL(input).pathname === '/filter.json') return linuxDoListResponse([]);
            await new Promise((resolve) => setTimeout(resolve, 1 + permutation.indexOf(source)));
            seen.push(source);
            return pages[source]();
          }
        };
        const pending = readAggregate(options);
        await vi.advanceTimersByTimeAsync(4);
        const first = await pending;
        expect(first.errors).toEqual({});
        expect(seen).toEqual(permutation);
        expect(first.items.map((item) => `${item.source}:${item.id}`)).toEqual(expected.slice(0, 30));
        const second = await nextFeedPage(options, first);
        expect(seen).toEqual(permutation);
        expect(second.items.map((item) => `${item.source}:${item.id}`)).toEqual([
          ...ids.slice(8).flatMap((id) => [`linuxdo:${id}`, `nodeseek:${id}`, `v2ex:${id - 1}`, `yaohuo:${id - 1}`]),
          'v2ex:15',
          'yaohuo:15'
        ]);
        expect(second.hasMore).toBe(false);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('retains only currently admitted preview rows when a site joins the aggregate (FEED-01)', async () => {
    const visiblePrefix = [createTestTopic('v2ex', '1', { title: 'Old' }), createTestTopic('yaohuo', '9', {})];
    const pending = Promise.withResolvers<Response>();
    const onProgress = vi.fn<(page: FeedResponse) => void>();
    const request = readAggregate({
      sources: ['nodeseek', 'v2ex'],
      limit: 3,
      opening: startFeed(onProgress, previewFeed(visiblePrefix)),
      fetcher: async (url) =>
        url.includes('nodeseek.com') ? new Response(nodeSeekRow(2, '2026-10-01T00:00:00Z')) : pending.promise
    });
    try {
      await vi.waitFor(() => expect(onProgress).toHaveBeenCalled());
      expect(onProgress.mock.lastCall?.[0].items.map((t) => t.id)).toEqual(['1', '2']);
    } finally {
      pending.resolve(new Response(v2exAllRow(1, 'Current', '2026-08-01 00:00:00 +08:00')));
      await request;
    }
    expect((await request).items.map((t) => t.title)).toEqual(['Current', 'Topic 2']);
  });

  it('drains a producer cursor to completion without reading its buffered page again', async () => {
    const fetcher = vi.fn(async (input: string) =>
      input.includes('linux.do')
        ? jsonResponse({
            topic_list: {
              topics: [1, 2, 3].map((id) => ({
                id,
                title: `Producer ${id}`,
                slug: 'producer',
                created_at: `2026-05-20T00:00:0${4 - id}Z`,
                posts_count: 1
              }))
            },
            categories: [],
            users: []
          })
        : new Response('<div id="Main"></div>')
    );
    const options = { sources: ['linuxdo', 'v2ex'] as const, limit: 2, fetcher };
    const first = await readAggregate(options);
    expect(first.items.map((topic) => topic.id)).toEqual(['1', '2']);
    expect(first.hasMore).toBe(true);
    const firstPageRequests = fetcher.mock.calls.length;

    const second = await readAggregate({
      ...options,
      page: first.nextPage ?? 2,
      cursor: first.nextCursor ?? undefined
    });

    expect(second.items.map((topic) => topic.id)).toEqual(['3']);
    expect(second).toMatchObject({ hasMore: false, nextPage: null });
    expect(positions(second)).toEqual({ v2ex: { page: 1 } });
    expect(fetcher).toHaveBeenCalledTimes(firstPageRequests);
  });

  it('keeps all-source Android feed balanced across local source adapters', async () => {
    const manyNodeSeekTopics = encodeNodeSeekPayload({
      rotateTopics: Array.from({ length: 4 }, (_, index) =>
        nodeSeekRotatingTopic(200 + index, `NodeSeek ${index}`, 'alice', `2026-05-20T00:0${index}:00.000Z`)
      )
    });
    const fetcher = vi.fn(async (input: string) => {
      if (input.includes('nodeseek.com')) {
        return new Response(`<script>${manyNodeSeekTopics}</script>`);
      }
      if (input.includes('linux.do')) {
        return jsonResponse({
          topic_list: {
            topics: [
              {
                id: 301,
                title: 'linux.do topic',
                slug: 'linux-topic',
                created_at: '2026-05-19T00:00:00.000Z',
                bumped_at: '2026-05-19T00:00:00.000Z',
                posts_count: 1
              }
            ]
          },
          users: []
        });
      }
      if (input === 'https://www.v2ex.com/?tab=all') {
        return new Response(`
          <div class="cell item">
            <span class="item_title"><a class="topic-link" href="/t/401#reply0">V2EX topic</a></span>
            <span class="topic_info"><a class="node" href="/go/create">分享创造</a> &nbsp;•&nbsp; <strong><a href="/member/neo">neo</a></strong> &nbsp;•&nbsp; <span title="2026-05-18 08:00:00 +08:00"></span></span>
          </div>
        `);
      }
      throw new Error(`unexpected ${input}`);
    });

    const result = await readAggregate({ limit: 3, fetcher });

    expect(result.items.map((item) => item.source)).toEqual(['nodeseek', 'linuxdo', 'v2ex']);
  });

  it('keeps NodeSeek next pages available in the aggregated Android feed when the first source page is shorter than the aggregate fetch window', async () => {
    const pageOne = encodeNodeSeekPayload({
      rotateTopics: [
        nodeSeekRotatingTopic(201, 'NodeSeek page 1 newer', 'alice', '2026-05-20T00:01:00.000Z'),
        nodeSeekRotatingTopic(200, 'NodeSeek page 1 older', 'alice', '2026-05-20T00:00:00.000Z')
      ]
    });
    const pageTwo = encodeNodeSeekPayload({
      rotateTopics: [
        nodeSeekRotatingTopic(199, 'NodeSeek page 2 newer', 'alice', '2026-05-19T00:01:00.000Z'),
        nodeSeekRotatingTopic(198, 'NodeSeek page 2 older', 'alice', '2026-05-19T00:00:00.000Z')
      ]
    });
    const fetcher = vi.fn(async (input: string) => {
      if (input.includes('nodeseek.com/page-2')) {
        return new Response(`<script>${pageTwo}</script>`);
      }
      if (input.includes('nodeseek.com')) {
        return new Response(`<script>${pageOne}</script><a href="/page-2">下一页</a>`);
      }
      if (input.includes('linux.do')) {
        return jsonResponse({ topic_list: { topics: [] }, categories: [] });
      }
      return jsonResponse([]);
    });

    const { first, second } = await readAggregatePair(fetcher);

    expect(first.items.map((item) => item.id)).toEqual(['201', '200']);
    expect(first.hasMore).toBe(true);
    expect(second.items.map((item) => item.id)).toEqual(['199', '198']);
    expect(fetcher.mock.calls.map((call) => call[0]).join('\n')).toContain('https://www.nodeseek.com/page-2');
  });

  function v2exAllRow(id: number, title: string, time: string) {
    return `<div class="cell item"><a class="topic-link" href="/t/${id}#reply0">${title}</a><a class="node" href="/go/create">分享创造</a><strong><a href="/member/neo">neo</a></strong><span title="${time}"></span></div>`;
  }

  function v2exRecentRow(id: number, title: string, time: string) {
    return `<div class="cell"><a class="topic-link" href="/t/${id}#reply1">${title}</a><a class="node" href="/go/create">分享创造</a><a href="/member/neo">neo</a><span title="${time}"></span></div>`;
  }

  function v2exPaginationFetcher(nodeSeek: string, all: string, recent: string) {
    return vi.fn(async (input: string) => {
      if (input.includes('nodeseek.com')) return new Response(`<script>${nodeSeek}</script>`);
      if (input.includes('linux.do')) return jsonResponse({ topic_list: { topics: [] }, categories: [] });
      if (input === 'https://www.v2ex.com/?tab=all') return new Response(all);
      if (input.includes('/recent?p=1')) return new Response(recent);
      throw new Error(`unexpected ${input}`);
    });
  }

  it('drains a direct V2EX page before advancing and discards buffered rows on an account change', async () => {
    const all = [5, 4, 3].map((id) => v2exAllRow(id, 'Topic ' + id, '2026-05-20 00:00:00 +08:00')).join('');
    const recent = [4, 2].map((id) => v2exRecentRow(id, 'Topic ' + id, '2026-05-20 00:00:00')).join('');
    const fetcher = v2exPaginationFetcher('', all + '<a href="/recent">更多新主题</a>', recent);
    const options = { source: 'v2ex' as const, limit: 1, siteScope: 'initial', fetcher };
    const first = await directFeed(options);
    const second = await directFeed({ ...options, ...nextPosition(first) });
    const third = await directFeed({ ...options, ...nextPosition(second) });
    expect([first, second, third].map((page) => page.items.map((item) => item.id))).toEqual([['5'], ['4'], ['3']]);
    expect(fetcher).toHaveBeenCalledTimes(1);
    const next = await directFeed({ ...options, ...nextPosition(third) });
    expect(next.items.map((item) => item.id)).toEqual(['2']);

    fetcher.mockResolvedValueOnce(new Response(v2exAllRow(7, 'Fresh', '2026-05-20 01:00:00 +08:00')));
    const fresh = await directFeed({
      ...options,
      page: 7,
      cursor: first.nextCursor!,
      siteScope: 'new'
    });
    expect(fresh.items.map((item) => item.id)).toEqual(['7']);
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
      'https://www.v2ex.com/?tab=all',
      'https://www.v2ex.com/recent?p=1',
      'https://www.v2ex.com/?tab=all'
    ]);
  });

  function nodeSeekPageOfThirty(firstId: number, date: string) {
    return encodeNodeSeekPayload({
      rotateTopics: Array.from({ length: 30 }, (_item, index) =>
        nodeSeekRotatingTopic(
          firstId - index,
          `NodeSeek ${index}`,
          'alice',
          `${date}T00:${String(59 - index).padStart(2, '0')}:00.000Z`
        )
      )
    });
  }

  it('does not over-fetch linux.do pages for the first aggregated Android feed page', async () => {
    const nodeSeekPage = nodeSeekPageOfThirty(600, '2026-05-20');
    const fetcher = vi.fn(async (input: string) => {
      if (input.includes('nodeseek.com')) {
        return new Response(`<script>${nodeSeekPage}</script>`);
      }
      if (input === 'https://www.v2ex.com/?tab=all') {
        return new Response('');
      }
      if (input.includes('linux.do/latest.json')) {
        const page = Number(new URL(input).searchParams.get('page') || '0');
        const baseId = 500 - page * 30;
        return jsonResponse({
          topic_list: {
            more_topics_url: '/latest.json?page=next',
            topics: Array.from({ length: 30 }, (_item, index) => ({
              id: baseId - index,
              title: `linux.do ${page}-${index}`,
              slug: `linux-do-${page}-${index}`,
              created_at: `2026-05-20T00:${String(29 - index).padStart(2, '0')}:00.000Z`,
              posts_count: 1
            }))
          },
          categories: []
        });
      }
      throw new Error(`unexpected ${input}`);
    });

    const result = await readAggregate({ limit: 30, fetcher });

    const linuxDoCalls = fetcher.mock.calls
      .map((call) => call[0])
      .filter((input) => input.includes('linux.do/latest.json'));
    expect(linuxDoCalls).toContain('https://linux.do/latest.json?order=created&ascending=false');
    expect(result.items.some((item) => item.source === 'linuxdo')).toBe(true);
    expect(linuxDoCalls.length).toBeLessThanOrEqual(2);
    expect(linuxDoCalls.join('\n')).not.toContain('page=2');
  });

  it('refills an exhausted source in the aggregated Android feed even when other source buffers can fill the page', async () => {
    const nodeSeekPage = encodeNodeSeekPayload({
      rotateTopics: [
        nodeSeekRotatingTopic(400, 'NodeSeek newest', 'alice', '2026-05-19T00:04:30.000Z'),
        nodeSeekRotatingTopic(399, 'NodeSeek buffered newer', 'alice', '2026-05-19T00:03:00.000Z'),
        nodeSeekRotatingTopic(398, 'NodeSeek buffered older', 'alice', '2026-05-19T00:01:00.000Z'),
        nodeSeekRotatingTopic(397, 'NodeSeek buffered oldest', 'alice', '2026-05-19T00:00:00.000Z')
      ]
    });
    const fetcher = v2exPaginationFetcher(
      nodeSeekPage,
      `
          ${v2exAllRow(501, 'V2EX all newest', '2026-05-20 00:05:00 +08:00')}
          ${v2exAllRow(500, 'V2EX all older', '2026-05-20 00:04:00 +08:00')}
          <a href="/recent">更多新主题</a>
        `,
      `
          ${v2exRecentRow(501, 'V2EX latest newest', '2026-05-20 00:05:00')}
          ${v2exRecentRow(500, 'V2EX latest older', '2026-05-20 00:04:00')}
          ${v2exRecentRow(499, 'V2EX html newer', '2026-05-20 00:03:30')}
          ${v2exRecentRow(498, 'V2EX html older', '2026-05-20 00:02:00')}
        `
    );

    const { first, second } = await readAggregatePair(fetcher);

    expect(first.items.map((item) => `${item.source}:${item.id}`)).toEqual(['v2ex:501', 'nodeseek:400']);
    expect(second.items.map((item) => `${item.source}:${item.id}`)).toEqual(['v2ex:500', 'nodeseek:399']);
    expect(fetcher.mock.calls.map((call) => call[0]).join('\n')).toContain('https://www.v2ex.com/recent?p=1');
  });

  it('does not skip V2EX recent page one in the aggregated Android feed', async () => {
    const nodeSeekPage = nodeSeekPageOfThirty(900, '2026-05-19');
    const item = (id: number, title: string, time: string, className = 'cell') => `
      <div class="${className}">
        <a class="topic-link" href="/t/${id}#reply0">${title}</a>
        <a class="node" href="/go/create">分享创造</a>
        <a href="/member/neo">neo</a>
        <span title="${time}"></span>
      </div>
    `;
    const fetcher = vi.fn(async (input: string) => {
      if (input.includes('nodeseek.com')) {
        return new Response(`<script>${nodeSeekPage}</script>`);
      }
      if (input.includes('linux.do')) {
        return jsonResponse({ topic_list: { topics: [] }, categories: [] });
      }
      if (input === 'https://www.v2ex.com/?tab=all') {
        return new Response(
          Array.from({ length: 20 }, (_unused, index) =>
            item(
              800 - index,
              `all ${index}`,
              `2026-05-20 00:${String(59 - index).padStart(2, '0')}:00 +08:00`,
              'cell item'
            )
          ).join('') + '<a href="/recent">更多新主题</a>'
        );
      }
      if (input === 'https://www.v2ex.com/recent?p=1') {
        return new Response(
          Array.from({ length: 20 }, (_unused, index) =>
            item(700 - index, `recent p1 ${index}`, `2026-05-20 00:${String(39 - index).padStart(2, '0')}:00`)
          ).join('') + '<a href="/recent?p=2">下一页</a>'
        );
      }
      if (input === 'https://www.v2ex.com/recent?p=2') {
        return new Response(
          Array.from({ length: 20 }, (_unused, index) =>
            item(600 - index, `recent p2 ${index}`, `2026-05-19 23:${String(59 - index).padStart(2, '0')}:00`)
          ).join('')
        );
      }
      throw new Error(`unexpected ${input}`);
    });

    await readAggregatePair(fetcher, 30);

    const calls = fetcher.mock.calls.map((call) => call[0]);
    expect(calls.indexOf('https://www.v2ex.com/recent?p=1')).toBeGreaterThanOrEqual(0);
    expect(calls.indexOf('https://www.v2ex.com/recent?p=2')).toBeGreaterThan(
      calls.indexOf('https://www.v2ex.com/recent?p=1')
    );
  });

  it('retries a failed source on the next aggregated Android feed page', async () => {
    const nodeSeekPage = encodeNodeSeekPayload({
      rotateTopics: [nodeSeekRotatingTopic(700, 'NodeSeek recovered', 'alice', '2026-05-20T00:03:00.000Z')]
    });
    let nodeSeekCalls = 0;
    const fetcher = vi.fn(async (input: string) => {
      if (input.includes('nodeseek.com')) {
        nodeSeekCalls += 1;
        if (nodeSeekCalls === 1) {
          throw new Error('NodeSeek temporary failure');
        }
        return new Response(`<script>${nodeSeekPage}</script>`);
      }
      if (input.includes('linux.do')) {
        return jsonResponse({
          topic_list: {
            topics: [
              {
                id: 710,
                title: 'linux.do topic',
                slug: 'linux-do-topic',
                created_at: '2026-05-20T00:02:00.000Z',
                posts_count: 1
              }
            ]
          },
          categories: []
        });
      }
      if (input === 'https://www.v2ex.com/?tab=all') {
        return new Response(`
          <div class="cell item"><a class="topic-link" href="/t/720#reply0">V2EX topic</a><a class="node" href="/go/create">分享创造</a><strong><a href="/member/neo">neo</a></strong><span title="2026-05-20 00:01:00 +08:00"></span></div>
        `);
      }
      return jsonResponse([]);
    });

    const { first, second } = await readAggregatePair(fetcher);

    expect(JSON.stringify(first.errors?.nodeseek)).toContain('NodeSeek temporary failure');
    expect(first.nextCursor).toBeTruthy();
    expect(second.items.map((item) => `${item.source}:${item.id}`)).toContain('nodeseek:700');
    expect(nodeSeekCalls).toBe(2);
  });

  it('does not create an empty retry cursor when all aggregated Android feed sources fail', async () => {
    const fetcher = vi.fn(async () => {
      throw new Error('temporary failure');
    });

    const result = await readAggregate({ limit: 2, fetcher });

    expect(result.items).toEqual([]);
    expect(result.hasMore).toBe(false);
    expect(result.nextCursor).toBeUndefined();
    expect(Object.keys(result.errors || {})).toEqual(['nodeseek', 'linuxdo', 'v2ex', 'yaohuo']);
  });

  it('bounds hanging feed sources without delaying completed posts', async () => {
    vi.useFakeTimers();
    const diagnosticEvents = captureDiagnosticEvents();
    const diagnosticTrace = beginDiagnosticTrace('feed', 'load', { source: 'all' });
    const hangingAborts = vi.fn();
    const fetcher = vi.fn((input: string, init?: RequestInit) => {
      if (input.includes('nodeseek.com')) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => {
              hangingAborts();
              reject(new DOMException('aborted', 'AbortError'));
            },
            { once: true }
          );
        });
      }
      if (input === 'https://www.v2ex.com/?tab=all') {
        return Promise.resolve(
          new Response(
            '<div class="cell item"><a class="topic-link" href="/t/901#reply0">V2EX ready</a><a class="node" href="/go/create">分享创造</a><strong><a href="/member/neo">neo</a></strong><span title="2026-05-20 00:00:00 +08:00"></span></div>'
          )
        );
      }
      return Promise.reject(new Error(`unexpected ${input}`));
    });
    const feedController = new AbortController();
    let feedResult: FeedResponse | undefined;
    const onProgress = vi.fn();
    const feedPromise = readAggregate({
      limit: 2,
      diagnosticTrace,
      fetcher,
      signal: feedController.signal,
      sources: ['nodeseek', 'v2ex'],
      opening: startFeed(onProgress)
    }).then((result) => {
      feedResult = result;
    });
    try {
      await vi.advanceTimersByTimeAsync(14_999);
      expect(feedResult).toBeUndefined();
      expect(onProgress).toHaveBeenCalledWith(
        expect.objectContaining({ items: [expect.objectContaining({ id: '901' })] })
      );
      await vi.advanceTimersByTimeAsync(1);
      const feedAtBudget = feedResult;
      if (!feedAtBudget) feedController.abort();
      await feedPromise;
      expect(feedAtBudget?.items).toEqual([expect.objectContaining({ source: 'v2ex', id: '901' })]);
      expect(feedAtBudget?.errors.nodeseek).toBeTruthy();
      expect(feedAtBudget?.nextCursor).toBeTruthy();
      expect(hangingAborts).toHaveBeenCalledOnce();
      const childTerminals = diagnosticEvents.filter(
        (event) => event.phase === 'transport' && typeof event.latencyMs === 'number' && event.source !== 'all'
      );
      expect(childTerminals).toHaveLength(2);
      expect(childTerminals).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ source: 'nodeseek', state: 'timeout', latencyMs: 15_000 }),
          expect.objectContaining({ source: 'v2ex', state: 'success' })
        ])
      );
    } finally {
      setDiagnosticWriter(null);
      vi.useRealTimers();
    }
  });

  it('preserves the successful feed when another source resets its connection', async () => {
    const reset = Object.assign(new Error('Connection reset by peer'), { code: 'ECONNRESET' });
    const fetcher = vi.fn(async (input: string) => {
      if (input.includes('nodeseek.com')) throw reset;
      if (input === 'https://www.v2ex.com/?tab=all') {
        return new Response(
          '<div class="cell item"><a class="topic-link" href="/t/901#reply0">Ready topic</a><a class="node" href="/go/create">分享创造</a><strong><a href="/member/neo">neo</a></strong><span title="2026-05-20 00:00:00 +08:00"></span></div>'
        );
      }
      throw new Error('Unexpected source in the reset fixture');
    });

    await expect(readAggregate({ fetcher, sources: ['nodeseek', 'v2ex'] })).resolves.toMatchObject({
      items: [{ source: 'v2ex', id: '901' }],
      errors: { nodeseek: expect.anything() },
      hasMore: false,
      nextPage: null
    });
  });

  it('does not advertise another page when every source times out or returns a shell', async () => {
    vi.useFakeTimers();
    try {
      const fetcher = vi.fn((input: string, init?: RequestInit) => {
        if (input.includes('nodeseek.com')) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), {
              once: true
            });
          });
        }
        if (input === 'https://www.v2ex.com/?tab=all') {
          return Promise.resolve(new Response('<div id="Main"></div>'));
        }
        return Promise.reject(new Error(`unexpected ${input}`));
      });
      const request = readAggregate({
        fetcher,
        sources: ['nodeseek', 'v2ex']
      });

      await vi.advanceTimersByTimeAsync(15_000);

      await expect(request).resolves.toMatchObject({
        items: [],
        errors: { nodeseek: expect.anything(), v2ex: { reason: 'parse_empty' } },
        hasMore: false,
        nextPage: null
      });
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('preserves the current page and opaque source cursor when every source times out', async () => {
    const first = await readAggregate({
      fetcher: async (url) => {
        if (url.includes('linux.do')) return linuxDoListResponse([linuxDoTopic(1)], '/latest?order=created&page=1');
        if (url.includes('nodeseek.com'))
          return new Response(nodeSeekRow(1, '2026-10-01T00:00:00Z') + '<a href="/page-2">下一页</a>');
        if (url.includes('v2ex.com'))
          return new Response(v2exAllRow(1, 'V', '2026-08-01 00:00:00 +08:00') + '<a href="/recent">更多新主题</a>');
        return new Response(
          '<div class="listdata"><a href="/bbs-1.html">Y</a>/tester/阅1/2026-05-20 10:00</div><a href="/bbs/book_list.aspx?page=2">下一页</a>'
        );
      }
    });
    const before = positions(first);
    expect(Object.keys(before).sort()).toEqual([...sourceValues].sort());
    expect(before.v2ex).toEqual({ page: 2, cursor: expect.any(String) });
    vi.useFakeTimers();
    try {
      const fetcher = vi.fn(
        (_input: string, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), {
              once: true
            });
          })
      );
      const request = nextFeedPage({ fetcher }, first);

      await vi.advanceTimersByTimeAsync(15_000);
      const result = await request;
      expect(result.hasMore).toBe(false);
      expect(positions(result)).toEqual(before);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('confines aggregate feed and cursor retries to the included source snapshot', async () => {
    const fetcher = vi.fn(
      async (_input: string) =>
        new Response(v2exAllRow(401, 'V2EX topic', '2026-05-20 00:00:00 +08:00') + '<a href="/recent">更多新主题</a>')
    );
    const options = { sources: ['v2ex'] as const, fetcher };
    const result = await readAggregate(options);
    expect(result.items.map((item) => item.source)).toEqual(['v2ex']);
    expect(fetcher.mock.calls.map(([input]) => input)).toEqual(['https://www.v2ex.com/?tab=all']);
    fetcher.mockRejectedValueOnce(new Error('temporary failure'));
    const retry = await nextFeedPage(options, result);
    expect(fetcher.mock.calls.slice(1).map(([input]) => input)).toEqual(['https://www.v2ex.com/recent?p=1']);
    expect(positions(retry)).toEqual(positions(result));
  });

  it('discards blocked source buffers and cursors without consuming a transport or another page', async () => {
    const fetcher = vi.fn();
    const first = await readAggregate({
      sources: ['yaohuo'],
      limit: 1,
      fetcher: async () =>
        new Response(
          [1, 2]
            .map((id) => `<div class="listdata"><a href="/bbs-${id}.html">Y${id}</a>/tester/阅1/2026-05-20 10:00</div>`)
            .join('') + '<a href="/bbs/book_list.aspx?page=2">下一页</a>'
        )
    });
    const cursor = aggregateCursor(first);
    expect(cursor.states[0].buffer).toHaveLength(1);
    expect(cursor.states[0].continuation).toBeDefined();

    await expect(readAggregate({ page: 2, cursor, sources: ['yaohuo'], signedIn: [], fetcher })).resolves.toMatchObject(
      {
        items: [],
        errors: {},
        hasMore: false,
        nextPage: null,
        nextCursor: undefined
      }
    );
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('returns an empty feed without credentials or transport when no sources are enabled', async () => {
    const fetcher = vi.fn();

    await expect(readAggregate({ fetcher, sources: [] })).resolves.toMatchObject({
      errors: {},
      validSources: [],
      hasMore: false,
      items: [],
      nextCursor: undefined,
      nextPage: null
    });
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe('linux.do feed pagination through single-site and aggregate entries', () => {
  function linuxDoFeed(fetcher: Fetcher, limit: number): FeedOptions {
    return { limit, fetcher, sources: ['linuxdo'] };
  }

  it('keeps the ordinary linux.do head within the aggregate budget even when the pin index stalls (FEED-04)', async () => {
    vi.useFakeTimers();
    const fetcher: Fetcher = async (input) => {
      if (new URL(input).pathname === '/filter.json') return new Promise<Response>(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 2_741));
      return linuxDoListResponse([linuxDoTopic(1)]);
    };
    try {
      const pending = readAggregate({
        ...linuxDoFeed(fetcher, 1),
        timeoutMs: 3_000,
        signedIn: ['linuxdo'] as const
      });
      await vi.advanceTimersByTimeAsync(3_000);
      expect(await pending).toMatchObject({ items: [{ id: '1' }], errors: {} });
    } finally {
      vi.useRealTimers();
    }
  });

  it('continues to the first normal linux.do page when the pin index fails and the first page is all pins', async () => {
    const pins = [1, 2].map((id) => ({
      ...linuxDoTopic(id),
      pinned: true,
      pinned_globally: true,
      last_read_post_number: 1,
      highest_post_number: 1
    }));
    const requests: string[] = [];
    const fetcher = vi.fn(async (input: string) => {
      const url = new URL(input);
      requests.push(url.pathname + url.search);
      if (url.pathname === '/filter.json')
        return jsonTextResponse({ errors: ['Pin index unavailable'] }, { status: 503 });
      const page = Number(url.searchParams.get('page') || 0);
      const topics =
        page === 0 ? pins : page === 1 ? [linuxDoTopic(1), linuxDoTopic(3)] : [linuxDoTopic(2), linuxDoTopic(4)];
      return linuxDoListResponse(topics, page < 2 ? `/latest?order=created&page=${page + 1}` : null);
    });
    const options = {
      sources: ['linuxdo'] as const,
      limit: 30,
      signedIn: ['linuxdo'] as const,
      fetcher
    };
    const first = await readAggregate(options);
    expect(first.items.map(({ id }) => id)).toEqual(['3']);
    expect(first.topicUpdates?.filter((item) => item.pinned).map((item) => [item.id, item.reading])).toEqual([
      ['1', undefined],
      ['2', undefined]
    ]);
    expect(requests).toEqual([
      '/latest.json?order=created&ascending=false',
      '/filter.json?q=in%3Apinned',
      '/latest.json?order=created&ascending=false&page=1'
    ]);
    const second = await nextFeedPage(options, first);
    expect(second.items.map(({ id }) => id)).toEqual(['4']);
    expect(second.hasMore).toBe(false);
  });

  it('restarts the aggregate on a changed filter before applying prior buffers and pin keys', async () => {
    const first = await readAggregate(
      linuxDoFeed(
        async () =>
          linuxDoListResponse(
            [{ ...linuxDoTopic(31), pinned: true, pinned_globally: true }, linuxDoTopic(32), linuxDoTopic(33)],
            '/latest?order=created&page=1'
          ),
        1
      )
    );
    const cursor = aggregateCursor(first);
    expect(first.items.map((item) => item.id)).toEqual(['32']);
    const pages: (string | null)[] = [];
    const fetcher = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.searchParams.has('order')) {
        pages.push(url.searchParams.get('page'));
        expect(url.searchParams.get('category')).toBe('42');
        return linuxDoListResponse([linuxDoTopic(31)]);
      }
      return linuxDoListResponse([]);
    });
    const result = await readAggregate({
      sources: ['linuxdo'],
      page: 2,
      cursor,
      category: '42',
      fetcher
    });
    expect(pages).toEqual([null]);
    expect(result.items.map((item) => item.id)).toEqual(['31']);
    expect(result.hasMore).toBe(false);
  });

  it.each([3, 30])(
    'returns the %s-row upstream aggregate linux.do head without filling after pin dedupe',
    async (size) => {
      const rows = Array.from({ length: size }, (_, index) => ({
        ...linuxDoTopic(index + 1),
        ...(index === 0 ? { pinned: true, pinned_globally: true } : {})
      }));
      const fetcher = vi.fn(async (input: string) => {
        const url = new URL(input);
        if (url.pathname === '/filter.json') return linuxDoListResponse([rows[0]]);
        if (url.searchParams.get('page')) return linuxDoListResponse([linuxDoTopic(31)]);
        return linuxDoListResponse(rows, '/latest?order=created&page=1');
      });
      const options = {
        sources: ['linuxdo'] as const,
        limit: 30,
        signedIn: ['linuxdo'] as const,
        fetcher
      };
      const result = await readAggregate(options);
      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(result.items.map((item) => item.id)).toEqual(rows.slice(1).map((item) => String(item.id)));
      const next = await readAggregate({ ...options, page: result.nextPage!, cursor: result.nextCursor! });
      expect(next.items.map((item) => item.id)).toEqual(['31']);
      expect(fetcher).toHaveBeenCalledTimes(3);
    }
  );

  it('returns the first usable linux.do page after retrying a failed aggregate head', async () => {
    let latestReady = false;
    const pin = { ...linuxDoTopic(1), pinned: true, pinned_globally: true };
    const linuxDoRequests: [string, string | null][] = [];
    const fetcher = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.hostname === 'www.v2ex.com') {
        return new Response('<div class="cell item"><a class="topic-link" href="/t/101#reply0">V2EX 101</a></div>');
      }
      const page = url.searchParams.get('page');
      linuxDoRequests.push([url.pathname, page]);
      if (!latestReady || page) return new Response(null, { status: 503 });
      if (url.pathname === '/filter.json') return linuxDoListResponse([pin]);
      return linuxDoListResponse(
        [pin, ...Array.from({ length: 29 }, (_, index) => linuxDoTopic(index + 2))],
        '/latest?order=created&page=1'
      );
    });
    const options = {
      sources: ['linuxdo', 'v2ex'] as const,
      limit: 30,
      signedIn: ['linuxdo'] as const,
      fetcher
    };
    const initial = await readAggregate(options);
    expect(initial.items.map((item) => item.source)).toEqual(['v2ex']);
    expect(initial.errors.linuxdo).toBeDefined();
    expect(initial.nextCursor).toBeTruthy();
    latestReady = true;
    linuxDoRequests.length = 0;
    const retried = await readAggregate({ ...options, page: initial.nextPage!, cursor: initial.nextCursor! });

    expect(retried.items.filter((item) => item.source === 'linuxdo').map((item) => item.id)).toEqual(
      Array.from({ length: 29 }, (_, index) => String(index + 2))
    );
    expect(retried.errors).toEqual({});
    expect(retried.hasMore).toBe(true);
    expect(linuxDoRequests).toEqual([
      ['/latest.json', null],
      ['/filter.json', null]
    ]);
  });

  it('loads 30 regular aggregate topics after two pages containing 60 indexed pins', async () => {
    const pages: (string | null)[] = [];
    const topicsAt = (page: number) =>
      Array.from({ length: 30 }, (_, index) => ({
        ...linuxDoTopic(page * 30 + index + 1),
        ...(page < 2 ? { pinned: true, pinned_globally: true } : {})
      }));
    const fetcher = vi.fn(async (input: string) => {
      const url = new URL(input);
      const pageParam = url.searchParams.get('page');
      const page = Number(pageParam || 0);
      const pinned = url.pathname === '/filter.json';
      if (!pinned) pages.push(pageParam);
      return linuxDoListResponse(
        topicsAt(page),
        pinned
          ? page === 0
            ? '/filter?q=in%3Apinned&page=1'
            : null
          : page < 2
            ? `/latest?order=created&page=${page + 1}`
            : null
      );
    });
    const result = await readAggregate({
      sources: ['linuxdo'],
      limit: 30,
      signedIn: ['linuxdo'] as const,
      fetcher
    });
    expect(pages).toEqual([null, '1', '2']);
    expect(fetcher).toHaveBeenCalledTimes(5);
    expectFeedPageIds(result.items, 61);
    expect(result).toMatchObject({ hasMore: false, errors: {} });
  });

  it('preserves linux.do overflow cursor across buffered multi-source aggregate pages', async () => {
    const linuxDoPages: (string | null)[] = [];
    const pages = new Map<number, ReturnType<typeof linuxDoTopic>[]>([
      [0, [linuxDoTopic(1), linuxDoTopic(2)]],
      [1, [linuxDoTopic(3), linuxDoTopic(4), linuxDoTopic(5)]],
      [2, [linuxDoTopic(6)]]
    ]);
    const fetcher = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.hostname === 'www.v2ex.com') {
        return new Response(
          '<div class="cell item"><a class="topic-link" href="/t/101#reply0">V2EX 101</a></div>' +
            '<div class="cell item"><a class="topic-link" href="/t/102#reply0">V2EX 102</a></div>'
        );
      }
      if (!url.searchParams.has('order')) return linuxDoListResponse([]);
      const pageParam = url.searchParams.get('page');
      linuxDoPages.push(pageParam);
      const page = Number(pageParam || 0);
      return linuxDoListResponse(pages.get(page) ?? [], page < 2 ? '/latest?page=next' : null);
    });

    const options = {
      sources: ['linuxdo', 'v2ex'] as const,
      limit: 2,
      fetcher
    };
    const seenLinuxDoIds: string[] = [];
    let current = await readAggregate(options);
    seenLinuxDoIds.push(...current.items.filter((item) => item.source === 'linuxdo').map((item) => item.id));
    for (let guard = 0; guard < 6 && current.hasMore; guard++) {
      current = await nextFeedPage(options, current);
      seenLinuxDoIds.push(...current.items.filter((item) => item.source === 'linuxdo').map((item) => item.id));
    }

    expect(linuxDoPages).toEqual([null, '1', '2']);
    expect(seenLinuxDoIds).toEqual(['1', '2', '3', '4', '5', '6']);
    expect(current).toMatchObject({ hasMore: false, nextPage: null, nextCursor: undefined });
  });

  it('applies newly pinned exclusion and newly added level requirements to buffered linux.do topics across aggregate pages', async () => {
    const fetcher = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.hostname === 'www.v2ex.com') {
        return new Response(
          '<div class="cell item"><a class="topic-link" href="/t/501#reply0">V2EX 501</a><span title="2026-10-01 20:05:00 +08:00"></span></div>' +
            '<div class="cell item"><a class="topic-link" href="/t/502#reply0">V2EX 502</a><span title="2026-10-01 20:04:00 +08:00"></span></div>' +
            '<div class="cell item"><a class="topic-link" href="/t/503#reply0">V2EX 503</a><span title="2026-10-01 19:50:00 +08:00"></span></div>'
        );
      }
      if (!url.searchParams.has('order')) return linuxDoListResponse([]);
      const upstreamPage = Number(url.searchParams.get('page') || 0);
      if (upstreamPage === 0) {
        return linuxDoListResponse(
          [linuxDoTopic(1), linuxDoTopic(2), linuxDoTopic(3), linuxDoTopic(4)],
          '/latest?order=created&page=1'
        );
      }
      if (upstreamPage === 1) {
        return linuxDoListResponse(
          [
            { ...linuxDoTopic(3), pinned: true, pinned_globally: true },
            { ...linuxDoTopic(4), required_trust_level: 3 },
            linuxDoTopic(5),
            linuxDoTopic(6)
          ],
          '/latest?order=created&page=2'
        );
      }
      return linuxDoListResponse([linuxDoTopic(3), linuxDoTopic(7)], null);
    });

    const options = {
      sources: ['linuxdo', 'v2ex'] as const,
      limit: 4,
      fetcher
    };
    const first = await readAggregate(options);
    expect(first.items.filter((item) => item.source === 'linuxdo').map((item) => item.id)).toEqual(['1', '2']);
    expect(first).toMatchObject({ hasMore: true, nextPage: 2 });

    const second = await nextFeedPage(options, first);
    const secondLinuxDo = second.items.filter((item) => item.source === 'linuxdo');
    expect(secondLinuxDo.map((item) => item.id)).not.toContain('3');
    const updatedLevelTopic = secondLinuxDo.find((item) => item.id === '4');
    expect(updatedLevelTopic?.accessRequirement).toMatchObject({ type: 'level', label: '需等级' });
    expect(accessRequirementLevelValue(updatedLevelTopic?.accessRequirement)).toBe(3);

    const allSubsequentIds: string[] = [];
    let current = second;
    for (let guard = 0; guard < 4 && current.hasMore; guard++) {
      current = await nextFeedPage(options, current);
      allSubsequentIds.push(...current.items.filter((item) => item.source === 'linuxdo').map((item) => item.id));
    }
    expect(allSubsequentIds).not.toContain('3');
    expect(allSubsequentIds).toContain('7');
    expect(current.hasMore).toBe(false);
  });

  it.each([false, true])('keeps aggregate buffer rows with only current reading evidence: %s', async (hasUpdates) => {
    const fetcher = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.hostname === 'www.v2ex.com') {
        return new Response(
          '<div class="cell item"><a class="topic-link" href="/t/601#reply0">V2EX 601</a><span title="2026-10-01 20:05:00 +08:00"></span></div>' +
            '<div class="cell item"><a class="topic-link" href="/t/602#reply0">V2EX 602</a><span title="2026-10-01 20:04:00 +08:00"></span></div>' +
            '<div class="cell item"><a class="topic-link" href="/t/603#reply0">V2EX 603</a><span title="2026-10-01 19:50:00 +08:00"></span></div>'
        );
      }
      if (url.pathname === '/filter.json' || !url.searchParams.has('order')) {
        return linuxDoListResponse([]);
      }
      const upstreamPage = Number(url.searchParams.get('page') || 0);
      if (upstreamPage === 0) {
        return linuxDoListResponse(
          [
            { ...linuxDoTopic(1), unseen: true, highest_post_number: 5 },
            { ...linuxDoTopic(2), unseen: true, highest_post_number: 5 },
            { ...linuxDoTopic(30), unseen: true, highest_post_number: 10 },
            { ...linuxDoTopic(31), unseen: true, highest_post_number: 8 }
          ],
          '/latest?order=created&page=1'
        );
      }
      return linuxDoListResponse(
        hasUpdates
          ? [
              { ...linuxDoTopic(30), unseen: false, last_read_post_number: 7, highest_post_number: 12 },
              { ...linuxDoTopic(31), unseen: false, highest_post_number: 8 },
              { ...linuxDoTopic(32), unseen: true, highest_post_number: 6 }
            ]
          : [],
        null
      );
    });

    const options = {
      sources: ['linuxdo', 'v2ex'] as const,
      limit: 4,
      signedIn: ['linuxdo'] as const,
      fetcher
    };
    const first = await readAggregate(options);
    expect(first.items.filter((item) => item.source === 'linuxdo').map((item) => item.id)).toEqual(['1', '2']);
    expect(first.hasMore).toBe(true);

    const second = await nextFeedPage(options, first);
    const secondLinuxDo = second.items.filter((item) => item.source === 'linuxdo');
    expect(secondLinuxDo.map((item) => item.id)).toEqual(hasUpdates ? ['30', '31', '32'] : ['30', '31']);
    expect(secondLinuxDo.map((topic) => topic.reading)).toEqual(
      hasUpdates
        ? [
            { topicId: '30', highestPostNumber: 12, lastReadPostNumber: 7, readPostNumbers: [] },
            { topicId: '31', highestPostNumber: 8, readPostNumbers: [] },
            { topicId: '32', highestPostNumber: 6, readPostNumbers: [] }
          ]
        : [undefined, undefined]
    );
    expect(isExplicitlyUnseenLinuxDoTopic(secondLinuxDo[0])).toBe(false);
    expect(isExplicitlyUnseenLinuxDoTopic(secondLinuxDo[1])).toBe(false);
    if (hasUpdates) expect(isExplicitlyUnseenLinuxDoTopic(secondLinuxDo[2])).toBe(true);
  });

  it('keeps other aggregate sources advancing and returns a manually continuable cursor when linux.do exhausts its overlap budget', async () => {
    const linuxDoPages: (string | null)[] = [];
    const fetcher = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.hostname === 'www.v2ex.com') {
        if (url.pathname === '/recent') {
          return new Response(
            '<div class="cell"><a class="topic-link" href="/t/903#reply0">V2EX 903</a><span title="2026-10-01 19:50:00 +08:00"></span></div>'
          );
        }
        return new Response(
          '<div class="cell item"><a class="topic-link" href="/t/901#reply0">V2EX 901</a><span title="2026-10-01 20:05:00 +08:00"></span></div>' +
            '<div class="cell item"><a class="topic-link" href="/t/902#reply0">V2EX 902</a><span title="2026-10-01 20:04:00 +08:00"></span></div>' +
            '<a href="/recent">更多新主题</a>'
        );
      }
      if (!url.searchParams.has('order')) return linuxDoListResponse([]);
      const pageParam = url.searchParams.get('page');
      linuxDoPages.push(pageParam);
      const upstreamPage = Number(pageParam || 0);
      if (upstreamPage === 0) {
        return linuxDoListResponse(
          Array.from({ length: 16 }, (_, index) => linuxDoTopic(index + 1)),
          '/latest?order=created&page=1'
        );
      }
      if (upstreamPage >= 1 && upstreamPage <= 6) {
        return linuxDoListResponse([linuxDoTopic(upstreamPage)], `/latest?order=created&page=${upstreamPage + 1}`);
      }
      return linuxDoListResponse(upstreamPage === 7 ? [linuxDoTopic(17), linuxDoTopic(18)] : [], null);
    });

    const options = { sources: ['linuxdo', 'v2ex'] as const, limit: 8, fetcher };
    const first = await readAggregate(options);
    expect(linuxDoPages).toEqual([null]);
    expect(first.items.filter((item) => item.source === 'linuxdo').map((item) => item.id)).toEqual([
      '1',
      '2',
      '3',
      '4',
      '5',
      '6'
    ]);
    expect(first.items.filter((item) => item.source === 'v2ex').map((item) => item.id)).toEqual(['901', '902']);

    linuxDoPages.length = 0;
    const drain = await nextFeedPage(options, first);
    expect(linuxDoPages).toEqual([]);
    expect(drain.items.map((item) => `${item.source}:${item.id}`)).toEqual([
      'linuxdo:7',
      'v2ex:903',
      'linuxdo:8',
      'linuxdo:9',
      'linuxdo:10',
      'linuxdo:11',
      'linuxdo:12',
      'linuxdo:13'
    ]);

    linuxDoPages.length = 0;
    const second = await nextFeedPage(options, drain);
    expect(linuxDoPages).toEqual(['1', '2', '3', '4', '5', '6']);
    expect(second.items.map((item) => `${item.source}:${item.id}`)).toEqual(['linuxdo:14', 'linuxdo:15', 'linuxdo:16']);
    expect(second).toMatchObject({ hasMore: true, manualContinuation: true, nextPage: 4 });
    expect(second.nextCursor).toBeTruthy();

    linuxDoPages.length = 0;
    const third = await nextFeedPage(options, second);
    expect(linuxDoPages).toEqual(['7']);
    expect(third.items.map((item) => `${item.source}:${item.id}`)).toEqual(['linuxdo:17', 'linuxdo:18']);
    expect(third).toMatchObject({ hasMore: false, nextPage: null, nextCursor: undefined });
  });

  it('forwards already-displayed linux.do metadata updates via aggregate topicUpdates without consuming the 30-item quota or duplicating rows', async () => {
    const requestedPages: (string | null)[] = [];
    const fetcher = orderedFeedFetcher(requestedPages, (upstreamPage) => {
      if (upstreamPage === 0) {
        return linuxDoListResponse(
          Array.from({ length: 30 }, (_, index) => linuxDoTopic(index + 1)),
          '/latest?order=created&page=1'
        );
      }
      return linuxDoListResponse(
        [
          { ...linuxDoTopic(1), pinned: true, pinned_globally: true },
          { ...linuxDoTopic(2), required_trust_level: 3 },
          ...Array.from({ length: 30 }, (_, index) => linuxDoTopic(index + 31))
        ],
        null
      );
    });

    const options = linuxDoFeed(fetcher, 30);
    const first = await readAggregate(options);
    expect(requestedPages).toEqual([null]);
    expect(first.items).toHaveLength(30);

    requestedPages.length = 0;
    const second = await nextFeedPage(options, first);
    expect(requestedPages).toEqual(['1']);
    expectFeedPageIds(second.items, 31);
    const updates = second.topicUpdates;
    expect(updates?.map((item) => item.id)).toEqual(['1', '2']);
    expect(updates?.find((item) => item.id === '1')?.pinned).toBe(true);
    expect(updates?.find((item) => item.id === '2')?.accessRequirement).toMatchObject({
      type: 'level',
      label: '需等级'
    });
  });

  it('reports validSources accurately across fetches, buffer drains, and per-source parse_empty', async () => {
    const row = (id: number) => `<div class="cell item"><a class="topic-link" href="/t/${id}">V${id}</a></div>`;
    let emptySite: 'none' | 'linuxdo' | 'v2ex' = 'none';
    const fetcher = vi.fn(async (input: string) => {
      const { hostname, pathname, searchParams } = new URL(input);
      if (hostname === 'www.v2ex.com') {
        if (emptySite === 'v2ex') return new Response('<div id="Main"></div>');
        const [b, tail] = pathname === '/' ? [200, '<a href="/recent">更多</a>'] : [150, ''];
        return new Response(Array.from({ length: 9 }, (_, i) => row(b - i)).join('') + tail);
      }
      if (emptySite === 'linuxdo' || !searchParams.has('order')) return linuxDoListResponse([]);
      const first = !searchParams.get('page');
      const topics = first ? Array.from({ length: 9 }, (_, i) => linuxDoTopic(i + 1)) : [linuxDoTopic(101)];
      return linuxDoListResponse(topics, first ? '/latest?order=created&page=1' : null);
    });
    const opts = { sources: ['v2ex', 'linuxdo'] as const, limit: 6, fetcher };
    const p1 = await readAggregate(opts);
    expect({ v: p1.validSources, n: p1.items.length }).toEqual({ v: ['linuxdo', 'v2ex'], n: 6 });
    fetcher.mockClear();
    const p2 = await nextFeedPage(opts, p1);
    expect({ v: p2.validSources, n: p2.items.length, c: fetcher.mock.calls.length }).toEqual({ v: [], n: 6, c: 0 });
    const p3 = await nextFeedPage(opts, p2);
    expect(p3.validSources).toContain('linuxdo');
    expect(fetcher.mock.calls.some(([url]) => url.includes('linux.do'))).toBe(true);
    emptySite = 'linuxdo';
    const withoutLinuxDo = await readAggregate(opts);
    expect(withoutLinuxDo.validSources).toEqual(['v2ex']);
    expect(withoutLinuxDo.errors.linuxdo).toMatchObject({ kind: 'ordinary', reason: 'parse_empty' });
    expect(sourceDiagnosticSummary(withoutLinuxDo)).toMatchObject({ isParseEmpty: false, hasDegradation: true });
    emptySite = 'v2ex';
    const withoutV2ex = await readAggregate(opts);
    expect(withoutV2ex.validSources).toEqual(['linuxdo']);
    expect(withoutV2ex.errors.v2ex).toMatchObject({ kind: 'ordinary', reason: 'parse_empty' });
    expect(sourceDiagnosticSummary(withoutV2ex)).toMatchObject({ isParseEmpty: false, hasDegradation: true });
    const none = await readAggregate({ ...opts, sources: ['v2ex'] });
    expect(none).toMatchObject({ hasMore: false, items: [], errors: { v2ex: { reason: 'parse_empty' } } });
    expect(sourceDiagnosticSummary(none)).toMatchObject({ isParseEmpty: true, isExpectedEmpty: false });
  });
});
