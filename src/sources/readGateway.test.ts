import { getEventListeners } from 'node:events';
import { aggregateFeedContext, inactiveReadingDependencies } from '../../tests/helpers/reading';
import { sourceValues } from '@/domain/forum/sourceCatalog';
import { captureDiagnosticEvents } from '../../tests/helpers/diagnosticEvents';
import { jsonResponse, jsonTextResponse, linuxDoListResponse, withResponseUrl } from '../../tests/helpers/jsonResponse';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setDiagnosticWriter } from '@/platform/diagnostics/diagnostics';
import { sourceDiagnosticSummary } from '@/platform/diagnostics/sourceDiagnosticSummary';

const { emptySecureStore } = await vi.hoisted(() => import('../../tests/helpers/storageMocks'));
vi.mock('expo-secure-store', emptySecureStore);
vi.mock('@/platform/network/networkProxy', () => ({
  recoverReadNetworkRuntime: vi.fn()
}));

import { createReadGateway, getTopic } from './readGateway';
import { createFeedPageReads } from './feedPageReads';
import { retainFeedWindow, startFeed } from './feedPages';
import { aggregateForumReadPlan } from '@/domain/forum/readPlan';
import { registerForumReadResponseEvidence } from './forumSourceReadAttempt';
import { readingResumeAnchor, selectDiscourseVisited } from '@/domain/forum/discourseReading';
import type { FeedCursor, Topic } from '@/domain/forum/models';
import { QueryClient } from '@tanstack/react-query';
import { createDiscourseReadingRuntime } from './discourseReadingRuntime';
import { createLinuxDoWebViewFallbackFetcher } from '@/sources/linuxdo/browserFallback';
import { createNodeSeekWebViewFallbackFetcher } from '@/sources/nodeseek/browserFallback';
import { browserFetchIntentFromInit } from '@/platform/network/browserFetchIntent';
import {
  prepareRequestToSend,
  REQUEST_CANCELED_MESSAGE,
  RequestCanceledError,
  withAbortableTimeout
} from '@/platform/network/request';
import type { Fetcher } from '@/platform/network/request';
import type { SessionSource, Source } from '@/domain/forum/sourceCatalog';
import { getDefaultAndroidWebViewUserAgent } from '@/platform/android/androidWebViewUserAgent';
import { recoverReadNetworkRuntime } from '@/platform/network/networkProxy';
import {
  currentReadNetworkRuntimeGeneration,
  publishReadNetworkRuntimeRotation
} from '@/platform/network/readNetworkRuntime';
import { expectCalledOnce, expectNoCalls } from '../../tests/unit/checks';
import { createTestTopic } from '../../tests/helpers/topicFixtures';
import { createTopicEditTransport } from '../../tests/helpers/topicEditingTransport';
import { createTopicProofTransport } from '../../tests/helpers/topicCreationTransport';
import { draftFromTopicEdit, emptyTopicDraft } from '@/domain/forum/topicComposer';
import { publishTopic, saveTopicEdit } from './topicPublishing';

afterEach(() => setDiagnosticWriter(null));

type ReadSessionSnapshot = ReturnType<
  NonNullable<Parameters<typeof createReadGateway>[0]['readSessionRuntimeSnapshot']>
>;

function testReading(scope: () => string | null = () => 'alice') {
  return createDiscourseReadingRuntime({
    onVerificationRequired: () => undefined,
    queryClient: new QueryClient(),
    scope,
    send: async () => undefined
  });
}

function confirmedReadingSession(
  source: SessionSource,
  identityKey = 'alice',
  sessionEpoch = 1,
  overrides: Partial<Omit<ReadSessionSnapshot, 'source'>> = {}
): ReadSessionSnapshot {
  return {
    source,
    authenticated: true,
    identityTrust: 'confirmed',
    identityKey,
    sessionEpoch,
    sessionTransitionPending: false,
    sourceEnabled: true,
    ...overrides
  };
}

function gatewayWith(fetcher: Fetcher, overrides: Partial<Parameters<typeof createReadGateway>[0]> = {}) {
  return createReadGateway({
    ...inactiveReadingDependencies(),
    getVisibleContentSources: () => sourceValues,
    beforeRequest: async () => undefined,
    fetcher,
    anonymousFetcher: fetcher,
    nodeSeekUserAgent: () => 'saved',
    readSessionRuntimeSnapshot: confirmedReadingSession,
    ...overrides
  });
}

it.each([
  ['nodeseek', 'www.nodeseek.com', 'NodeSeek UA'],
  ['linuxdo', 'linux.do', 'LinuxDo UA'],
  ['yaohuo', 'www.yaohuo.me', 'native-provider-user-agent'],
  ['v2ex', 'www.v2ex.com', null]
] as const)('keeps %s reads on the correct account transport through cancellation', async (source, host, userAgent) => {
  const stop: Fetcher = async (url) => {
    if (url === 'https://linux.do/session/csrf.json') return jsonResponse({ csrf: 'fixture' });
    throw new RequestCanceledError();
  };
  const managed = vi.fn(stop);
  const anonymous = vi.fn(stop);
  const gateway = gatewayWith(managed, {
    anonymousFetcher: anonymous,
    linuxDoUserAgent: () => 'LinuxDo UA',
    nodeSeekUserAgent: () => 'NodeSeek UA',
    readSessionRuntimeSnapshot: (site) => confirmedReadingSession(site, site + ':route', 78)
  });
  const topic = createTestTopic(source, '61324', { replyCount: 1 });
  const reads = [
    ['categories', () => gateway.getCategories({ source })],
    ['feed', () => gateway.getFeed({ source })],
    ['search', () => gateway.searchTopics({ source, query: 'codex' }), 'codex'],
    ['topic', () => gateway.getTopic({ source, id: topic.id, topic }), topic.id],
    [
      'replies',
      () => gateway.getReplies({ source, id: topic.id, order: 'oldest', position: { kind: 'start' } }),
      topic.id
    ],
    ['user', () => gateway.getUserDetails({ source, id: '53233' }), '53233']
  ] as const;
  for (const [name, read, target] of reads) {
    managed.mockClear();
    anonymous.mockClear();
    await expect(read(), name).rejects.toBeInstanceOf(RequestCanceledError);
    const [transport, other] = source === 'v2ex' ? [anonymous, managed] : [managed, anonymous];
    expect(other, name).not.toHaveBeenCalled();
    expect(transport, name).toHaveBeenCalled();
    const origin = source === 'v2ex' && name === 'search' ? 'www.sov2ex.com' : host;
    const owner = name === 'categories' ? 'feed' : name === 'replies' ? 'topic' : name;
    for (const [url, init] of transport.mock.calls) {
      expect(new URL(url).origin, name).toBe('https://' + origin);
      expect(new Headers(init?.headers).get('User-Agent'), name).toBe(userAgent);
      expect(browserFetchIntentFromInit(init), name).toEqual({ owner, priority: 'foreground' });
    }
    if (target)
      expect(
        transport.mock.calls.some(([url]) => url.includes(target)),
        name
      ).toBe(true);
  }
});

it('does not publish a superseded emoji read over a newer session success (ACCOUNT-01, TOPIC-01)', async () => {
  const response = (name: string) => Response.json({ standard: [{ name: 'heart', url: '/' + name + '.png' }] });
  const first = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  let epoch = 1;
  const fetcher = vi
    .fn<Fetcher>()
    .mockImplementationOnce(() => {
      started.resolve();
      return first.promise;
    })
    .mockImplementation(async () => response('current'));
  const gateway = gatewayWith(fetcher, {
    readSessionRuntimeSnapshot: (source) => confirmedReadingSession(source, 'linuxdo:user' + epoch, epoch)
  });
  const previous = gateway.getEmojiUrls({ source: 'linuxdo', background: true });
  await started.promise;
  epoch++;
  const current = await gateway.getEmojiUrls({ source: 'linuxdo' });
  expect(current).toEqual({ heart: 'https://linux.do/current.png' });
  expect(fetcher.mock.calls.map(([, init]) => browserFetchIntentFromInit(init))).toEqual([
    { owner: 'topic', priority: 'background' },
    { owner: 'topic', priority: 'foreground' }
  ]);
  first.resolve(response('old'));
  await expect(previous).rejects.toBeInstanceOf(RequestCanceledError);
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it('resolves related topic and search operations from one session per batch (ACCOUNT-01, TOPIC-01)', () => {
  let epoch = 3;
  const snapshot = vi.fn((source: SessionSource) => confirmedReadingSession(source, 'alice', ++epoch));
  const gateway = gatewayWith(vi.fn<Fetcher>(), { readSessionRuntimeSnapshot: snapshot });
  const topics = ['topic', 'replies', 'reply'] as const;
  const first = gateway.getReadPlans('linuxdo', ...topics);
  expect(snapshot).toHaveBeenCalledTimes(1);
  for (const operation of topics)
    expect(first[operation]).toMatchObject({
      source: 'linuxdo',
      operation,
      sessionEpoch: 4,
      cacheScope: 'authenticated:4'
    });
  const searches = ['search', 'search-users', 'search-tags'] as const;
  const next = gateway.getReadPlans('linuxdo', ...searches);
  expect(snapshot).toHaveBeenCalledTimes(2);
  for (const operation of searches)
    expect(next[operation]).toMatchObject({
      source: 'linuxdo',
      operation,
      sessionEpoch: 5,
      cacheScope: 'authenticated:5'
    });
  gateway.getReadPlans('v2ex', 'topic', 'replies');
  expect(snapshot).toHaveBeenCalledTimes(2);
});

it('rejects an old read epoch even when the cache scope string matches (ACCOUNT-01, TOPIC-01)', async () => {
  const fetcher = vi.fn<Fetcher>();
  const gateway = gatewayWith(fetcher);
  const plan = gateway.getReadPlan('linuxdo', 'topic');
  if (plan.state !== 'ready' || plan.lane !== 'authenticated') throw new Error('Expected an authenticated plan');
  await expect(
    gateway.getTopic({ source: 'linuxdo', id: '42' }, { plan: { ...plan, sessionEpoch: plan.sessionEpoch - 1 } })
  ).rejects.toThrow(REQUEST_CANCELED_MESSAGE);
  expect(fetcher).not.toHaveBeenCalled();
});

it.each([
  { name: 'anonymous page', user: null, actual: '/post-42-1', postId: 42, accepted: false },
  { name: 'different member', user: 8, actual: '/post-42-1', postId: 42, accepted: false },
  { name: 'unidentified topic', user: 7, actual: '/setting', postId: undefined, accepted: false },
  {
    name: 'conflicting canonical',
    user: 7,
    actual: '/post-42-1',
    postId: 42,
    canonical: '/post-43-1',
    accepted: false
  },
  { name: 'same member and topic', user: 7, actual: '/post-42-1', postId: 42, accepted: true },
  { name: 'member known only on the home page', user: undefined, actual: '/post-42-1', postId: 42, accepted: false },
  { name: 'missing response address', user: 7, actual: undefined, postId: 42, accepted: false },
  { name: 'topic known only from the address', user: 7, actual: '/post-42-1', postId: undefined, accepted: false },
  { name: 'conflicting embedded IDs', user: 7, actual: '/post-42-1', postId: 42, alternateId: 43, accepted: false },
  { name: 'unexpected response page', user: 7, actual: '/post-42-2', postId: 42, accepted: false },
  { name: 'invalid collection state', user: 7, actual: '/post-42-1', postId: 42, state: 2, accepted: false }
])(
  'uses the site response when checking a NodeSeek collection ($name)',
  async ({ user, actual, postId, accepted, canonical, alternateId, state }) => {
    function pageResponse(input: string) {
      const account = new URL(input).pathname === '/';
      const member = account ? 7 : user;
      const data = {
        ...(member === undefined
          ? {}
          : { user: member === null ? null : { member_id: member, member_name: 'Reader' } }),
        ...(account
          ? {}
          : {
              postData: {
                postId,
                id: alternateId,
                title: 'Topic',
                collected: state ?? false,
                collectionCount: 0,
                comments: [{ commentId: 101, markdown: 'Opening' }]
              }
            })
      };
      return withResponseUrl(
        new Response(
          `${!account && canonical ? `<link rel="canonical" href="${canonical}">` : ''}<script>${Buffer.from(JSON.stringify(data)).toString('base64')}</script>`,
          { headers: { 'content-type': 'text/html' } }
        ),
        account ? input : actual ? `https://www.nodeseek.com${actual}` : ''
      );
    }
    const fetcher = createNodeSeekWebViewFallbackFetcher({
      defaultFetcher: async (input) => pageResponse(input),
      webViewFetcher: async (input) => pageResponse(input)
    });
    const gateway = gatewayWith(fetcher, {
      getVisibleContentSources: () => ['nodeseek'],
      readSessionRuntimeSnapshot: (source) => confirmedReadingSession(source, 'nodeseek:7', 0)
    });
    if (!canonical) expect(await gateway.getTopic({ source: 'nodeseek', id: '42' })).toMatchObject({ title: 'Topic' });
    const verification = gateway.getTopic({
      source: 'nodeseek',
      id: '42',
      nodeSeekVerification: { identityKey: 'nodeseek:7', sessionEpoch: 0 }
    });
    if (accepted) await expect(verification).resolves.toMatchObject({ collected: false, collectionCount: 0 });
    else await expect(verification).rejects.toThrow();
  }
);

it.each([
  { name: 'exact off-first-page reply', userId: 7, ids: [115], verified: true },
  { name: 'response for another member', userId: 8, ids: [115], verified: false },
  { name: 'another reply at the same floor', userId: 7, ids: [120], verified: false },
  { name: 'duplicate comment identity', userId: 7, ids: [115, 115], verified: false }
])('uses the authenticated NodeSeek reply page for the current comment ($name)', async ({ userId, ids, verified }) => {
  const fetcher = vi.fn<Fetcher>(async (input) => {
    const page = new URL(input).pathname.endsWith('-2') ? 2 : 1;
    const data = {
      user: { member_id: userId, member_name: 'Fixture' },
      postData: {
        postId: 42,
        postPage: page,
        postPageCount: 2,
        title: 'Topic',
        comments:
          page === 2
            ? ids.map((commentId) => ({ commentId, floorIndex: 15, upvoted: true, upvoteCount: 0, markdown: 'Reply' }))
            : [{ commentId: 101, markdown: 'Opening' }]
      }
    };
    return withResponseUrl(
      new Response(`<script>${Buffer.from(JSON.stringify(data)).toString('base64')}</script>`),
      input
    );
  });
  const gateway = gatewayWith(fetcher, {
    getVisibleContentSources: () => ['nodeseek'],
    readSessionRuntimeSnapshot: (source) => confirmedReadingSession(source, 'nodeseek:7', 2)
  });
  const read = (sessionEpoch: number) =>
    gateway.getReplies({
      source: 'nodeseek',
      id: '42',
      order: 'oldest',
      position: { kind: 'target', target: { commentId: 115, floor: 15 } },
      nodeSeekVerification: { identityKey: 'nodeseek:7', sessionEpoch, commentId: 115 }
    });
  await expect(read(1)).rejects.toThrow();
  expect(fetcher).not.toHaveBeenCalled();
  if (verified)
    await expect(read(2)).resolves.toMatchObject({ items: [{ commentId: 115, upvoted: true, upvoteCount: 0 }] });
  else await expect(read(2)).rejects.toThrow();
  expect(fetcher.mock.calls[0]?.[0]).toBe('https://www.nodeseek.com/post-42-2');
});

describe('bounded source preparation', () => {
  const nodeSeekPage =
    '<li class="post-list-item"><div class="post-title"><a href="/post-42-1">Topic 42</a></div></li>';
  it.each([false, true])(
    'commits fallback evidence for an aggregate preview only if sources stay enabled (disabled=%s)',
    async (disable) => {
      let enabled: Source[] = ['nodeseek'];
      const recover = vi.fn(async () => undefined);
      const fetcher = vi.fn<Fetcher>(async (_url, init) => {
        const response = new Response(nodeSeekPage);
        registerForumReadResponseEvidence(init, response, {
          source: 'nodeseek',
          kind: 'fallback',
          ordinal: 1,
          commit: recover
        });
        return response;
      });
      const gateway = gatewayWith(fetcher, { getVisibleContentSources: () => enabled });
      const onProgress = vi.fn(() => {
        if (disable) enabled = [];
      });
      const read = gateway.getFeed(
        { source: 'all', opening: startFeed(onProgress) },
        aggregateFeedContext(gateway, enabled)
      );
      if (disable) await expect(read).rejects.toBeInstanceOf(RequestCanceledError);
      else await expect(read).resolves.toMatchObject({ items: [{ source: 'nodeseek', id: '42' }] });
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(onProgress).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          items: [expect.objectContaining({ source: 'nodeseek', id: '42' })]
        })
      );
      expect(recover).toHaveBeenCalledTimes(disable ? 0 : 1);
    }
  );

  it('keeps a parsed site when recovery outlasts its read budget', async () => {
    vi.useFakeTimers();
    const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
    const direct = vi.fn<Fetcher>(() => new Promise<Response>(() => undefined));
    const browser = vi.fn(async () => {
      await wait(6_600);
      return new Response(nodeSeekPage);
    });
    const recover = vi.fn(() => wait(700));
    const enabled: Source[] = ['nodeseek', 'v2ex'];
    const gateway = gatewayWith(
      createNodeSeekWebViewFallbackFetcher({
        defaultFetcher: direct,
        webViewFetcher: browser,
        recoverReadChannel: recover
      }),
      { anonymousFetcher: async () => new Response(page), getVisibleContentSources: () => enabled }
    );
    const previews: string[][] = [];
    const { plan, pageReads } = aggregateFeedContext(gateway, enabled);
    const request = gateway.getFeed(
      {
        source: 'all',
        opening: startFeed((result) => previews.push(result.items.map((row) => row.id)))
      },
      { plan, pageReads }
    );
    try {
      await vi.advanceTimersByTimeAsync(14_999);
      expect.soft(previews).toEqual([['901'], ['901', '42']]);
      expect(recover).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(701);
      const result = await request;
      expect(result.items.map((row) => row.id)).toEqual(['901', '42']);
      expect(result.errors).toEqual({});
      expect(direct).toHaveBeenCalledOnce();
      expect(browser).toHaveBeenCalledOnce();
    } finally {
      pageReads.reset();
      vi.useRealTimers();
    }
  });

  it.each(['timeout', 'cancel'] as const)('never commits late site evidence after %s', async (reason) => {
    vi.useFakeTimers();
    const release = Promise.withResolvers<void>();
    const recover = vi.fn(async () => undefined);
    const gateway = gatewayWith(
      async (_url, init) => {
        const response = new Response(nodeSeekPage);
        registerForumReadResponseEvidence(init, response, {
          source: 'nodeseek',
          kind: 'fallback',
          ordinal: 1,
          commit: recover
        });
        const read = response.text.bind(response);
        response.text = async () => {
          await release.promise;
          return read();
        };
        return response;
      },
      { getVisibleContentSources: () => ['nodeseek'] }
    );
    const pageReads = createFeedPageReads();
    const controller = new AbortController();
    const plan = aggregateForumReadPlan('feed', [gateway.getReadPlan('nodeseek', 'feed')]);
    const onProgress = vi.fn();
    const request = gateway
      .getFeed({ source: 'all', signal: controller.signal, opening: startFeed(onProgress) }, { pageReads, plan })
      .catch((error) => error);
    try {
      await vi.advanceTimersByTimeAsync(14_999);
      if (reason === 'cancel') {
        controller.abort();
        pageReads.reset();
      }
      await vi.advanceTimersByTimeAsync(1);
      if (reason === 'cancel') expect(await request).toBeInstanceOf(RequestCanceledError);
      else expect(await request).toMatchObject({ errors: { nodeseek: { reason: 'aggregate_timeout' } } });
      release.resolve();
      await vi.advanceTimersByTimeAsync(1);
      expectNoCalls({ recover, onProgress });
    } finally {
      release.resolve();
      pageReads.reset();
      vi.useRealTimers();
    }
  });

  it.each(['confirmed', 'in-flight', 'disabled', 'new-login', 'canceled'] as const)(
    'lets only an eligible home consume shared recovery while another site settles (%s)',
    async (change) => {
      let enabled: Source[] = ['nodeseek', 'v2ex', 'yaohuo'];
      let confirmed = false;
      let epoch = 1;
      const sibling = Promise.withResolvers<Response>();
      const nodeSeek = Promise.withResolvers<void>();
      const recover = vi.fn(async () => undefined);
      const fetcher = vi.fn<Fetcher>(async (url, init) => {
        if (url.includes('v2ex.com')) return sibling.promise;
        if (url.includes('yaohuo.me')) return new Response('<div class="listdata"><a href="/bbs-7.html">Y7</a></div>');
        await nodeSeek.promise;
        const response = new Response(nodeSeekPage);
        registerForumReadResponseEvidence(init, response, {
          source: 'nodeseek',
          kind: 'fallback',
          ordinal: 1,
          commit: recover
        });
        return response;
      });
      const gateway = gatewayWith(fetcher, {
        getVisibleContentSources: () => enabled,
        readSessionRuntimeSnapshot: (source) =>
          confirmedReadingSession(source, source + ':7', source === 'nodeseek' ? epoch : 1, {
            identityTrust: source === 'yaohuo' && !confirmed ? 'unknown' : 'confirmed'
          })
      });
      const pageReads = createFeedPageReads();
      const first = new AbortController();
      const preview = vi.fn();
      const load = (signal?: AbortSignal) => {
        const plan = aggregateForumReadPlan(
          'feed',
          enabled.map((site) => gateway.getReadPlan(site, 'feed'))
        );
        pageReads.retain(plan.sites);
        return gateway.getFeed({ source: 'all', signal, opening: startFeed(preview) }, { plan, pageReads });
      };
      const old = load(first.signal).catch((error) => error);
      await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
      if (change !== 'in-flight') {
        nodeSeek.resolve();
        await vi.waitFor(() => expect(preview).toHaveBeenCalledOnce());
      }
      expect.soft(recover).not.toHaveBeenCalled();
      first.abort();
      confirmed = true;
      if (change === 'disabled') enabled = ['v2ex', 'yaohuo'];
      if (change === 'new-login') epoch++;
      const replacement = change === 'canceled' ? undefined : load();
      nodeSeek.resolve();
      sibling.resolve(new Response(page));
      expect(await old).toBeInstanceOf(RequestCanceledError);
      if (replacement) {
        const result = await replacement;
        expect(result.errors).toEqual({});
        expect(result.items.map((row) => row.id).sort()).toEqual(
          change === 'disabled' ? ['7', '901'] : ['42', '7', '901']
        );
        await load();
      }
      expect(fetcher.mock.calls.filter(([url]) => url.includes('nodeseek.com'))).toHaveLength(
        change === 'new-login' ? 2 : 1
      );
      expect(fetcher.mock.calls.filter(([url]) => url.includes('v2ex.com'))).toHaveLength(1);
      expect(recover).toHaveBeenCalledTimes(change === 'disabled' || change === 'canceled' ? 0 : 1);
      pageReads.reset();
    }
  );

  it('shares a page through its recovery acknowledgement but invalidates it on a later rotation', async () => {
    const rotate = () => publishReadNetworkRuntimeRotation(currentReadNetworkRuntimeGeneration() + 1, 'nodeseek');
    const published = Promise.withResolvers<void>();
    const acknowledged = Promise.withResolvers<void>();
    const recover = vi.fn(async () => {
      rotate();
      published.resolve();
      await acknowledged.promise;
    });
    const fetcher = vi.fn<Fetcher>(async (_url, init) => {
      if (fetcher.mock.calls.length > 1) return new Response(nodeSeekPage.replace('post-42', 'post-43'));
      const response = new Response(nodeSeekPage);
      registerForumReadResponseEvidence(init, response, {
        source: 'nodeseek',
        kind: 'fallback',
        ordinal: 1,
        commit: recover
      });
      return response;
    });
    const gateway = gatewayWith(fetcher, { getVisibleContentSources: () => ['nodeseek'] });
    const plan = aggregateForumReadPlan('feed', [gateway.getReadPlan('nodeseek', 'feed')]);
    const pageReads = createFeedPageReads();
    const onProgress = vi.fn();
    const load = () => gateway.getFeed({ source: 'all', opening: startFeed(onProgress) }, { pageReads, plan });
    const initial = load();
    await published.promise;
    const samePage = load();
    await vi.waitFor(() => expect(onProgress).toHaveBeenCalledTimes(2));
    acknowledged.resolve();
    for (const result of await Promise.all([initial, samePage]))
      expect(result.items.map((row) => row.id)).toEqual(['42']);
    expect(fetcher).toHaveBeenCalledOnce();
    expect(recover).toHaveBeenCalledOnce();
    rotate();
    expect((await load()).items.map((row) => row.id)).toEqual(['43']);
    expect(fetcher).toHaveBeenCalledTimes(2);
    pageReads.reset();
  });

  it.each(['all', 'nodeseek'] as const)(
    'admits a restored %s page before its own recovery rotates the read channel',
    async (source) => {
      let confirmed = false;
      const check = new AbortController();
      const recover = vi.fn(async () =>
        publishReadNetworkRuntimeRotation(currentReadNetworkRuntimeGeneration() + 1, 'nodeseek')
      );
      const fetcher = vi.fn<Fetcher>(async (_url, init) => {
        const response = new Response(nodeSeekPage);
        registerForumReadResponseEvidence(init, response, {
          source: 'nodeseek',
          kind: 'fallback',
          ordinal: 1,
          commit: recover
        });
        return response;
      });
      const gateway = gatewayWith(fetcher, {
        getVisibleContentSources: () => ['nodeseek'],
        getRestoringFeedSession: () => ({ signal: check.signal, ready: Promise.resolve(async () => true) }),
        readSessionRuntimeSnapshot: (source) =>
          confirmedReadingSession(source, 'nodeseek:7', 1, {
            identityTrust: confirmed ? 'confirmed' : 'unknown'
          })
      });
      const pageReads = createFeedPageReads();
      gateway.prepareRestoredFeed('nodeseek', pageReads, { source });
      await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
      expect.soft(recover).not.toHaveBeenCalled();
      confirmed = true;
      const site = gateway.getReadPlan('nodeseek', 'feed');
      const plan = source === 'all' ? aggregateForumReadPlan('feed', [site]) : site;
      for (let i = 0; i < (source === 'all' ? 2 : 1); i++) {
        const result = await gateway.getFeed({ source }, { plan, pageReads });
        expect(result.items.map((row) => row.id)).toEqual(['42']);
      }
      expect(fetcher).toHaveBeenCalledOnce();
      expect(recover).toHaveBeenCalledOnce();
      pageReads.reset();
    }
  );

  it.each(['abort', 'source-disabled', 'identity-changed', 'route-replaced'] as const)(
    'rejects late feed progress after %s',
    async (change) => {
      const pending = Promise.withResolvers<Response>();
      const controller = new AbortController();
      const route = new AbortController();
      const getReadRouteSignal = vi.fn(async () => route.signal);
      let enabled: Source[] = ['linuxdo', 'v2ex'];
      let epoch = 0;
      const fetcher = vi.fn<Fetcher>(async (url, init) =>
        url.includes('linux.do')
          ? withAbortableTimeout(() => pending.promise, { signal: init?.signal })
          : new Response(page)
      );
      const gateway = gatewayWith(fetcher, {
        getVisibleContentSources: () => enabled,
        getReadRouteSignal,
        linuxDoUserAgent: () => 'saved',
        readSessionRuntimeSnapshot: (source) => confirmedReadingSession(source, `${source}:user-${epoch}`, epoch)
      });
      const onProgress = vi.fn();
      const context = aggregateFeedContext(gateway, enabled);
      const result = gateway
        .getFeed({ source: 'all', signal: controller.signal, opening: startFeed(onProgress) }, context)
        .catch((error) => error);
      try {
        await vi.waitFor(() => expect(onProgress).toHaveBeenCalledTimes(1));
        const sent = fetcher.mock.calls.length;
        if (change === 'abort') controller.abort();
        else if (change === 'source-disabled') enabled = ['v2ex'];
        else if (change === 'route-replaced') route.abort();
        else epoch++;
        pending.resolve(
          Response.json({
            topic_list: {
              topics: [{ id: 72, title: 'Late response', created_at: '2026-05-20T00:00:00Z', posts_count: 1 }]
            }
          })
        );
        expect(await result).toBeInstanceOf(RequestCanceledError);
        expect(onProgress).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            items: [expect.objectContaining({ source: 'v2ex', id: '901' })],
            errors: {}
          })
        );
        expect(fetcher).toHaveBeenCalledTimes(sent);
      } finally {
        controller.abort();
        pending.resolve(new Response('{}'));
        await result;
      }
    }
  );

  beforeEach(() => {
    vi.mocked(recoverReadNetworkRuntime).mockClear();
    vi.mocked(getDefaultAndroidWebViewUserAgent).mockClear();
  });

  const page =
    '<div class="cell item"><a class="topic-link" href="/t/901#reply0">Fresh topic</a><a class="node" href="/go/create">分享创造</a><strong><a href="/member/neo">neo</a></strong><span title="2026-05-20 00:00:00 +08:00"></span></div>';
  const anonymousSession = (source: SessionSource) => confirmedReadingSession(source, '', 0, { authenticated: false });

  it('uses the authenticated Yaohuo browse catalog for filters and feed cards', async () => {
    const managedFetcher = vi.fn<Fetcher>(
      async (url) =>
        new Response(
          new URL(url).pathname === '/bbs/'
            ? '<a href="/bbs/book_list.aspx?classid=299">当期版块名</a>'
            : '<div class="listdata"><a href="/bbs-123.html?classid=299">主题</a> /作者/阅0</div>'
        )
    );
    const gateway = gatewayWith(managedFetcher, {
      anonymousFetcher: vi.fn<Fetcher>(),
      readSessionRuntimeSnapshot: (source) => confirmedReadingSession(source, `${source}:7`, 0)
    });
    managedFetcher.mockResolvedValueOnce(new Response('<main>站点维护</main>'));
    await expect(gateway.getCategories({ source: 'yaohuo' })).rejects.toThrow('妖火未返回浏览目录');
    const { items: categories } = await gateway.getCategories({ source: 'yaohuo' });
    expect(categories).toEqual([{ source: 'yaohuo', id: '299', name: '当期版块名' }]);
    const feed = await gateway.getFeed({ source: 'yaohuo', category: '299', categories });
    expect(feed.items[0]).toMatchObject({ categoryId: '299', category: '当期版块名' });
    expect(managedFetcher.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
      '/bbs/',
      '/bbs/',
      '/bbs/book_list.aspx'
    ]);
  });

  it('automatically reads fresh posts after slow network preparation without consuming the source budget', async () => {
    vi.useFakeTimers();
    const abort = new AbortController();
    const ready = new Promise<void>((resolve) => setTimeout(resolve, 7_400));
    const send = vi.fn(async (_input: string, init?: RequestInit) => {
      await withAbortableTimeout(() => new Promise<void>((resolve) => setTimeout(resolve, 4_000)), {
        signal: init?.signal
      });
      return new Response(page);
    });
    // Match the production fetcher: initialization is shared, then the final send guard runs.
    const fetcher: Fetcher = async (input, init) => {
      await ready;
      return send(input, prepareRequestToSend(init));
    };
    const gateway = gatewayWith(fetcher, {
      beforeRequest: () => ready,
      getVisibleContentSources: () => ['v2ex'],
      readSessionRuntimeSnapshot: anonymousSession
    });
    const request = gateway.getFeed({ source: 'all', signal: abort.signal }, aggregateFeedContext(gateway, ['v2ex']));
    try {
      await vi.advanceTimersByTimeAsync(7_399);
      expect(send).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(4_001);
      expect(await request).toMatchObject({ items: [{ source: 'v2ex', id: '901' }], errors: {} });
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      abort.abort();
      await Promise.allSettled([request]);
      vi.useRealTimers();
    }
  });

  it.each(['feed', 'categories'] as const)(
    'ends %s preparation without runtime recovery and ignores late readiness',
    async (operation) => {
      vi.useFakeTimers();
      const ready = Promise.withResolvers<void>();
      const send = vi.fn(async () => new Response(page));
      const fetcher: Fetcher = async (_input, init) => {
        await ready.promise;
        prepareRequestToSend(init);
        return send();
      };
      const gateway = gatewayWith(fetcher, {
        beforeRequest: () => ready.promise,
        getVisibleContentSources: () => ['nodeseek'],
        readSessionRuntimeSnapshot: anonymousSession
      });
      let settled = false;
      const request = (
        operation === 'feed'
          ? gateway.getFeed({ source: 'all' }, aggregateFeedContext(gateway, ['nodeseek']))
          : gateway.getCategories({ source: 'nodeseek' })
      ).then(
        (result) => {
          settled = true;
          return result;
        },
        (error: unknown) => {
          settled = true;
          return error;
        }
      );
      try {
        await vi.advanceTimersByTimeAsync(9_999);
        expect.soft(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(await request).toMatchObject(
          operation === 'feed'
            ? { items: [], errors: { nodeseek: { reason: 'preparation_timeout', retryable: true } } }
            : { reason: 'preparation_timeout', retryable: true }
        );
      } finally {
        ready.resolve();
        await vi.advanceTimersByTimeAsync(0);
        await request;
        expectNoCalls({ send, recoverReadNetworkRuntime });
        vi.useRealTimers();
      }
    }
  );

  it.each(
    (['feed', 'categories'] as const).flatMap((operation) =>
      (['network', 'user-agent'] as const).flatMap((stage) =>
        (['cancel', 'epoch', 'disabled', 'surface'] as const).map((change) => ({ operation, stage, change }))
      )
    )
  )('does not fetch $operation after $change during $stage preparation', async ({ operation, stage, change }) => {
    vi.useFakeTimers();
    const ready = Promise.withResolvers<void>();
    const userAgent = Promise.withResolvers<string>();
    vi.mocked(getDefaultAndroidWebViewUserAgent).mockReturnValue(userAgent.promise);
    let epoch = 1;
    let enabled = true;
    let surface = false;
    const beforeRequest = vi.fn(() => (stage === 'network' ? ready.promise : Promise.resolve()));
    const fetcher = vi.fn(async () => new Response('unexpected transport'));
    const gateway = gatewayWith(fetcher, {
      beforeRequest,
      getVisibleContentSources: () => (enabled ? ['nodeseek'] : []),
      nodeSeekUserAgent: () => '',
      readSessionRuntimeSnapshot: (source) =>
        confirmedReadingSession(source, 'nodeseek:7', epoch, {
          sessionTransitionPending: surface,
          sourceEnabled: enabled
        })
    });
    const controller = new AbortController();
    let settled = false;
    const context = aggregateFeedContext(gateway, ['nodeseek']);
    const request = (
      operation === 'feed'
        ? gateway.getFeed({ source: 'all', signal: controller.signal }, context)
        : gateway.getCategories({ source: 'nodeseek', signal: controller.signal })
    ).catch((error: unknown) => {
      settled = true;
      return error;
    });
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(beforeRequest).toHaveBeenCalledTimes(1);
      expect(getDefaultAndroidWebViewUserAgent).toHaveBeenCalledTimes(stage === 'user-agent' ? 1 : 0);
      expect(settled).toBe(false);
      expect(fetcher).not.toHaveBeenCalled();
      if (change === 'cancel') {
        controller.abort();
        context.pageReads.reset();
        await vi.advanceTimersByTimeAsync(0);
        expect(settled).toBe(true);
      } else if (change === 'epoch') epoch++;
      else if (change === 'disabled') enabled = false;
      else surface = true;
      ready.resolve();
      userAgent.resolve('native-provider-user-agent');
      await expect(request).resolves.toMatchObject({ message: '请求已取消' });
      if (stage === 'network') expect(getDefaultAndroidWebViewUserAgent).not.toHaveBeenCalled();
      expectNoCalls({ fetcher, recoverReadNetworkRuntime });
    } finally {
      controller.abort();
      ready.resolve();
      userAgent.resolve('native-provider-user-agent');
      await request;
      vi.mocked(getDefaultAndroidWebViewUserAgent).mockResolvedValue('native-provider-user-agent');
      vi.useRealTimers();
    }
  });

  function guestFeed(enabled: Source[]) {
    const fetcher = vi.fn(async () => new Response(page + page.replace('901', '902')));
    const beforeRequest = vi.fn(async () => undefined);
    const getReadRouteSignal = vi.fn(async () => new AbortController().signal);
    const gateway = gatewayWith(fetcher, {
      beforeRequest,
      getReadRouteSignal,
      getVisibleContentSources: () => [...enabled],
      readSessionRuntimeSnapshot: anonymousSession
    });
    return { gateway, beforeRequest, fetcher, getReadRouteSignal };
  }

  it('serves the local Yaohuo catalog offline for guests', async () => {
    const { gateway, ...network } = guestFeed(['yaohuo']);
    const result = await gateway.getCategories({ source: 'yaohuo' });
    expect(result.items.length).toBeGreaterThan(0);
    expectNoCalls(network);
  });

  it('does not prepare the network when all feed sources are blocked', async () => {
    const { gateway, ...network } = guestFeed(['yaohuo']);
    const result = await gateway.getFeed({ source: 'all' }, aggregateFeedContext(gateway, ['yaohuo']));
    expect(result.items).toEqual([]);
    expectNoCalls(network);
  });

  it.each(['current', 'incomplete plan', 'source added', 'canceled'])(
    'serves a buffered aggregate page offline only for its current plan (%s)',
    async (change) => {
      const enabled: Source[] = ['v2ex'];
      const { gateway, ...network } = guestFeed(enabled);
      const context = aggregateFeedContext(gateway, enabled);
      const controller = new AbortController();
      const request = { source: 'all', limit: 1, signal: controller.signal } as const;
      const first = await gateway.getFeed(request, context);
      expect(first.items.map((item) => item.id)).toEqual(['901']);
      expectCalledOnce(network);
      if (change === 'incomplete plan') enabled.push('yaohuo');
      const second = gateway.getFeed({ ...request, page: first.nextPage!, cursor: first.nextCursor! }, context);
      if (change === 'source added') enabled.push('yaohuo');
      if (change === 'canceled') controller.abort();
      if (change === 'current') expect((await second).items.map((item) => item.id)).toEqual(['902']);
      else await expect(second).rejects.toBeInstanceOf(RequestCanceledError);
      expectCalledOnce(network);
    }
  );

  it('serves the rest of a single-site page even when the route is no longer available', async () => {
    const events = captureDiagnosticEvents();
    const { gateway, getReadRouteSignal, fetcher } = guestFeed(['v2ex']);
    const request = { source: 'v2ex', limit: 1 } as const;
    const first = await gateway.getFeed(request);
    expect(first.items.map((item) => item.id)).toEqual(['901']);
    expect(first.nextCursor).toMatchObject({ kind: 'remainder' });
    expect(events.find(({ phase }) => phase === 'transport')).toMatchObject({ channel: 'direct', state: 'start' });
    const localStart = events.length;
    getReadRouteSignal.mockRejectedValue(new Error('route unavailable'));
    const second = await gateway.getFeed({ ...request, page: first.nextPage!, cursor: first.nextCursor! });
    expect(second.items.map((item) => item.id)).toEqual(['902']);
    expect(events.slice(localStart).some(({ phase }) => phase === 'transport')).toBe(false);
    expectCalledOnce({ getReadRouteSignal, fetcher });
  });

  it('keeps the ready catalog usable while another site waits for its browser identity, fails and retries', async () => {
    const identity = Promise.withResolvers<string>();
    vi.mocked(getDefaultAndroidWebViewUserAgent).mockReturnValueOnce(identity.promise);
    const send = vi.fn<Fetcher>(async (input) =>
      input.includes('v2ex.com')
        ? jsonTextResponse([{ node: { name: 'tech', title: 'Tech' } }])
        : new Response('<a href="/categories/tech">技术</a>')
    );
    const gateway = gatewayWith(send, { nodeSeekUserAgent: () => '' });
    const load = (source: Source) =>
      gateway.getCategories({ source }, { plan: gateway.getReadPlan(source, 'categories') });
    const pending = load('nodeseek');
    await expect(load('v2ex')).resolves.toMatchObject({ items: [{ source: 'v2ex', id: 'tech' }] });
    identity.reject(new Error('provider unavailable'));
    await expect(pending).rejects.toThrow('provider unavailable');
    expect(send).toHaveBeenCalledTimes(1);
    await expect(load('nodeseek')).resolves.toMatchObject({ items: [{ source: 'nodeseek', id: 'tech' }] });
    expect(send).toHaveBeenCalledTimes(2);
    expect(new Headers(send.mock.calls[1][1]?.headers).get('User-Agent')).toBe('native-provider-user-agent');
  });

  it('limits a remote single-source catalog at the source layer after readiness', async () => {
    vi.useFakeTimers();
    const abort = new AbortController();
    const ready = new Promise<void>((resolve) => setTimeout(resolve, 7_400));
    const send = vi.fn((_input: string, init?: RequestInit) =>
      withAbortableTimeout(() => new Promise<Response>(() => undefined), { signal: init?.signal })
    );
    const fetcher: Fetcher = async (input, init) => {
      await ready;
      return send(input, prepareRequestToSend(init));
    };
    const gateway = gatewayWith(fetcher, {
      beforeRequest: () => ready,
      readSessionRuntimeSnapshot: anonymousSession
    });
    let failure: unknown;
    const request = gateway.getCategories({ source: 'v2ex', signal: abort.signal }).catch((error: unknown) => {
      failure = error;
    });
    try {
      await vi.advanceTimersByTimeAsync(12_399);
      expect(failure).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(failure).toMatchObject({ reason: 'aggregate_timeout' });
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      abort.abort();
      await request;
      vi.useRealTimers();
    }
  });
});

describe('source gateway reads', () => {
  it('uses the default WebView agent for Yaohuo edit reads, review and submission (WRITE-07)', async () => {
    const edit = createTopicEditTransport('yaohuo');
    const create = createTopicProofTransport('success');
    const fetchEdit = vi.fn(edit.fetcher);
    const fetchCreate = vi.fn(create.fetcher);
    const target = { source: 'yaohuo' as const, topicId: '123', identityKey: 'yaohuo:42', userAgent: '' };
    const gateway = gatewayWith(fetchEdit, {
      linuxDoUserAgent: () => 'linux.do fixture',
      readSessionRuntimeSnapshot: (source) => confirmedReadingSession(source, target.identityKey)
    });
    const context = await gateway.getTopicEditContext(target);
    const draft = { ...draftFromTopicEdit(context), title: '修改后的主帖标题' };
    const saved = await saveTopicEdit({
      fetcher: fetchEdit,
      userAgent: target.userAgent,
      context,
      draft,
      checkpoint: async () => undefined
    });
    expect(saved.status).toBe('saved');
    expect((await gateway.getTopicEditContext(target)).original.title).toBe(draft.title);
    const post = { ...emptyTopicDraft('yaohuo', target.identityKey), categoryId: '177', title: '新的主帖标题' };
    const published = await publishTopic({
      fetcher: fetchCreate,
      userAgent: target.userAgent,
      input: { draft: post, body: '这是在隔离测试中提交的正常长度正文。' }
    });
    expect(published.status).toBe('posted');
    for (const [, init] of [...fetchEdit.mock.calls, ...fetchCreate.mock.calls]) {
      expect(new Headers(init?.headers).get('User-Agent')).toBe('native-provider-user-agent');
    }
  });

  it('reads interaction settings through the managed topic lane and discards unrelated bootstrap data', async () => {
    const events = captureDiagnosticEvents();
    const signal = new AbortController().signal;
    const fetcher = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response(
          `<script id="data-preloaded" type="application/json">${JSON.stringify({
            currentUser: { username: 'private-user' },
            siteSettings: {
              discourse_reactions_enabled: true,
              discourse_reactions_enabled_reactions: 'heart|bili_057',
              discourse_boosts_enabled: true,
              discourse_boosts_max_per_post: 50
            }
          })}</script>`
        )
    );
    const gateway = gatewayWith(fetcher, {
      readSessionRuntimeSnapshot: (source) => confirmedReadingSession(source, 'linuxdo:7', 4)
    });
    const config = await gateway.getLinuxDoInteractionConfig({ signal });
    expect(config).toMatchObject({ enabledReactions: ['heart', 'bili_057'], boostsEnabled: true });
    expect(config).not.toHaveProperty('currentUser');
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0][0]).toBe('https://linux.do/latest');
    expect(browserFetchIntentFromInit(fetcher.mock.calls[0][1])).toMatchObject({
      owner: 'topic',
      priority: 'foreground'
    });
    expect(events).toContainEqual(
      expect.objectContaining({
        operation: 'getLinuxDoInteractionConfig',
        phase: 'parse',
        state: 'confirmed',
        isReactionsEnabled: true,
        isBoostsEnabled: true,
        itemCount: 2,
        count: 50
      })
    );
    expect(JSON.stringify(events)).not.toMatch(/private-user|bili_057|linuxdo:7/);
  });
  it.each([
    { path: '/site.json', status: 400, recheck: true },
    { path: '/session/current.json', status: 400, recheck: true },
    { path: '/latest', status: 400, recheck: true },
    { path: '/session/current.json', status: 200, recheck: true },
    { path: '/latest', status: 400, challenge: true, recheck: false },
    { path: '/site.json', status: 403, recheck: false },
    { path: '/latest', status: 503, recheck: false },
    { path: '/site.json', status: 400, edit: true, recheck: true }
  ])('rechecks the account only for suspect composer rules: %j', async (scenario) => {
    const requestAccountRecheck = vi.fn();
    const onSessionExpired = vi.fn();
    const fetcher = vi.fn(async (url: string, _init?: RequestInit) => {
      const pathname = new URL(url).pathname;
      if (pathname === scenario.path)
        return withResponseUrl(
          scenario.challenge
            ? new Response('<title>Just a moment...</title>', {
                status: scenario.status,
                headers: { 'Content-Type': 'text/html' }
              })
            : Response.json(scenario.status === 200 ? { current_user: null } : { errors: ['分类读取失败'] }, {
                status: scenario.status
              }),
          url
        );
      if (pathname === '/latest')
        return withResponseUrl(
          new Response(
            `<script id="data-preloaded" type="application/json">${JSON.stringify({ siteSettings: { authorized_extensions: 'png' } })}</script>`
          ),
          url
        );
      if (pathname === '/t/1.json')
        return Response.json({
          id: 1,
          title: '原帖',
          details: { can_edit: true },
          post_stream: { posts: [{ id: 2, post_number: 1 }] }
        });
      if (pathname === '/posts/2.json')
        return Response.json({
          id: 2,
          topic_id: 1,
          post_number: 1,
          user_id: 7,
          username: 'alice',
          raw: '原文',
          can_edit: true
        });
      return withResponseUrl(
        Response.json(
          pathname === '/site.json'
            ? { categories: [{ id: 4, name: '技术', permission: 1 }] }
            : { current_user: { id: 7, username: 'alice', trust_level: 2 } }
        ),
        url
      );
    });
    const gateway = gatewayWith(fetcher, {
      requestAccountRecheck,
      onSessionExpired,
      readSessionRuntimeSnapshot: (source) => confirmedReadingSession(source, 'linuxdo:alice', 4)
    });
    const failure = await (
      scenario.edit
        ? gateway.getTopicEditContext({
            source: 'linuxdo',
            topicId: '1',
            identityKey: 'linuxdo:alice',
            userAgent: 'test'
          })
        : gateway.getLinuxDoTopicCreationContext({ source: 'linuxdo' })
    ).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).toMatchObject(
      scenario.status === 200
        ? { loginRequired: true }
        : { status: scenario.status, ...(scenario.challenge ? { kind: 'verification-required' } : {}) }
    );
    if (scenario.status === 400 && !scenario.challenge) expect(failure).toHaveProperty('kind', 'ordinary');
    expect(requestAccountRecheck).toHaveBeenCalledTimes(Number(scenario.recheck));
    if (scenario.recheck)
      expect(requestAccountRecheck).toHaveBeenCalledWith('linuxdo', 4, expect.stringMatching(/^trace-/));
    expect(onSessionExpired).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledTimes(scenario.edit ? 5 : 3);
    for (const [, init] of fetcher.mock.calls) expect(init?.method || 'GET').toBe('GET');
  });

  it('discards a composer HTTP 400 received after the request is canceled during body reading', async () => {
    let body!: ReadableStreamDefaultController<Uint8Array>;
    const response = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          body = controller;
        }
      }),
      { status: 400 }
    );
    const readBody = vi.spyOn(response, 'text');
    const requestAccountRecheck = vi.fn();
    const onSessionExpired = vi.fn();
    const fetcher = vi.fn(async (url: string) =>
      withResponseUrl(
        url.endsWith('/site.json')
          ? response
          : url.endsWith('/latest')
            ? new Response('<html></html>')
            : Response.json({ current_user: { id: 7, trust_level: 2 } }),
        url
      )
    );
    const gateway = gatewayWith(fetcher, {
      requestAccountRecheck,
      onSessionExpired,
      readSessionRuntimeSnapshot: (source) => confirmedReadingSession(source, 'linuxdo:7', 4)
    });
    const abort = new AbortController();
    const result = gateway
      .getLinuxDoTopicCreationContext({ source: 'linuxdo', signal: abort.signal })
      .catch((error: unknown) => error);
    try {
      await vi.waitFor(() => expect(readBody).toHaveBeenCalledOnce());
      abort.abort();
    } finally {
      body.enqueue(new TextEncoder().encode(JSON.stringify({ errors: ['分类读取失败'] })));
      body.close();
    }
    const failure = await result;
    expect.soft(requestAccountRecheck).not.toHaveBeenCalled();
    expect(onSessionExpired).not.toHaveBeenCalled();
    expect(failure).toBeInstanceOf(RequestCanceledError);
  });

  it('recovers authenticated creation rules through the existing browser fallback without sending writes', async () => {
    const native = vi.fn(async (url: string, _init?: RequestInit) =>
      withResponseUrl(
        url.endsWith('/latest')
          ? new Response('<html><title>Just a moment...</title></html>', {
              status: 403,
              headers: { 'Content-Type': 'text/html' }
            })
          : Response.json(
              url.endsWith('/site.json')
                ? { categories: [{ id: 4, name: '技术', permission: 1 }] }
                : { current_user: { id: 1, username: 'alice', trust_level: 2 } }
            ),
        url
      )
    );
    const preload = JSON.stringify({ siteSettings: JSON.stringify({ authorized_extensions: 'png|pdf' }) });
    const browser = vi.fn(async (url: string, _init?: RequestInit) =>
      withResponseUrl(new Response(`<script id="data-preloaded" type="application/json">${preload}</script>`), url)
    );
    let authenticated = true;
    const gateway = gatewayWith(
      createLinuxDoWebViewFallbackFetcher({ defaultFetcher: native, webViewFetcher: browser }),
      {
        anonymousFetcher: native,
        linuxDoUserAgent: () => 'current-account-agent',
        readSessionRuntimeSnapshot: (source) =>
          confirmedReadingSession(source, 'linuxdo:alice', 1, {
            authenticated,
            identityTrust: authenticated ? 'confirmed' : 'none'
          })
      }
    );
    await expect(gateway.getLinuxDoTopicCreationContext({ source: 'linuxdo' })).resolves.toMatchObject({
      source: 'linuxdo',
      categories: [{ id: '4', canCreate: true }],
      allowedExtensions: ['png', 'pdf']
    });
    expect(native).toHaveBeenCalledTimes(3);
    expect(browser).toHaveBeenCalledTimes(1);
    expect(browser.mock.calls[0]?.[0]).toBe('https://linux.do/latest');
    for (const [, init] of [...native.mock.calls, ...browser.mock.calls]) {
      expect(init?.method || 'GET').toBe('GET');
      expect(init?.credentials).toBe('include');
      expect(new Headers(init?.headers).get('User-Agent')).toBe('current-account-agent');
      expect(browserFetchIntentFromInit(init)).toEqual({ owner: 'topic', priority: 'foreground' });
    }
    native.mockClear();
    browser.mockClear();
    authenticated = false;
    await expect(gateway.getLinuxDoTopicCreationContext({ source: 'linuxdo' })).rejects.toMatchObject({
      loginRequired: true
    });
    expectNoCalls({ native, browser });
  });

  it('ends aggregate pagination after readable sources finish while yaohuo is anonymous', async () => {
    const fetcher = vi.fn(async () => Response.json({ topic_list: { topics: [] }, categories: [] }));
    const gateway = gatewayWith(fetcher, {
      getVisibleContentSources: () => ['linuxdo', 'yaohuo'],
      readSessionRuntimeSnapshot: (source) =>
        confirmedReadingSession(source, `${source}:anonymous`, 1, { authenticated: false, identityTrust: 'none' })
    });

    const result = await gateway.getFeed(
      { source: 'all', limit: 30 },
      aggregateFeedContext(gateway, ['yaohuo', 'linuxdo'])
    );

    expect(result).toMatchObject({ items: [], errors: {}, hasMore: false, nextPage: null });
  });

  it.each(['target', 'start'] as const)(
    'merges topic progress and individual read floors from the existing %s reply request',
    async (kind) => {
      const reading = testReading();
      let privateMessage = false;
      const posts = [1, 2, 3].map((floor) => ({
        id: floor + 10,
        topic_id: 1,
        post_number: floor,
        username: 'alice',
        cooked: '<p>reply</p>',
        created_at: '2026-09-01T00:00:00Z',
        read: floor === 2
      }));
      const fetcher = vi.fn(async (input: string) =>
        jsonTextResponse(
          new URL(input).pathname.endsWith('/posts.json')
            ? { post_stream: { posts: [posts[2]] } }
            : {
                id: 1,
                archetype: privateMessage ? 'private_message' : 'regular',
                last_read_post_number: privateMessage ? 10 : 9,
                highest_post_number: 10,
                unread_posts: 1,
                post_stream: { stream: posts.map((post) => post.id), posts }
              }
        )
      );
      const gateway = gatewayWith(fetcher, { reading, nodeSeekUserAgent: () => 'test' });
      const request = {
        source: 'linuxdo' as const,
        id: '1',
        order: 'oldest' as const,
        position: kind === 'target' ? { kind, target: { floor: 3 } } : { kind }
      };
      const response = await gateway.getReplies(request);
      expect(sourceDiagnosticSummary(response)).toMatchObject({ candidateCount: 2, validCount: 2 });
      expect(response.reading).toMatchObject({
        lastReadPostNumber: 9,
        highestPostNumber: 10,
        unreadPosts: 1,
        readPostNumbers: [2]
      });
      expect(reading.state()['1']).toMatchObject({
        server: { lastReadPostNumber: 9, highestPostNumber: 10 },
        visited: true,
        readPosts: { 2: true }
      });
      expect(response.items.map(({ floor, serverRead }) => [floor, serverRead])).toEqual([
        [2, true],
        [3, false]
      ]);
      expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
        `https://linux.do/t/1${kind === 'target' ? '/3' : ''}.json?include_raw=true`
      ]);
      privateMessage = true;
      const privateResponse = await gateway.getReplies(request);
      expect(sourceDiagnosticSummary(privateResponse)).toMatchObject({ candidateCount: 2, validCount: 2 });
      expect(privateResponse.reading).toBeUndefined();
      expect(reading.state()['1'].server.lastReadPostNumber).toBe(9);
      reading.dispose();
    }
  );

  it('merges account reading only at the authenticated gateway boundary and ignores anonymous read flags', async () => {
    let authenticated = true;
    const reading = testReading(() => (authenticated ? 'alice' : null));
    const fetcher = vi.fn(async () =>
      jsonTextResponse({
        id: 1,
        last_read_post_number: 9,
        highest_post_number: 10,
        post_stream: { posts: [{ post_number: 9, read: true }] }
      })
    );
    const gateway = gatewayWith(fetcher, {
      reading,
      readSessionRuntimeSnapshot: (source) =>
        confirmedReadingSession(source, authenticated ? 'alice' : '', 1, { authenticated })
    });
    await gateway.getTopicReading('1');
    expect(reading.state()['1'].visited).toBe(true);
    authenticated = false;
    reading.sessionChanged();
    await gateway.getTopicReading('1');
    expect(reading.state()).toEqual({});
    await gateway.getReadingBatch(['1']);
    expect(fetcher).toHaveBeenCalledTimes(2);
    reading.dispose();
  });

  it('deduplicates overlapping reading batches without treating missing IDs as unread', async () => {
    const reading = testReading();
    const replies = [Promise.withResolvers<Response>(), Promise.withResolvers<Response>()];
    const fetcher = vi.fn(async () => replies[fetcher.mock.calls.length - 1].promise);
    const gateway = gatewayWith(fetcher, { reading, nodeSeekUserAgent: () => 'test' });
    const first = gateway.getReadingBatch(['1', '2']);
    const second = gateway.getReadingBatch(['2', '3']);
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    replies[0].resolve(linuxDoListResponse([{ id: 2, last_read_post_number: 5 }]));
    replies[1].resolve(linuxDoListResponse([]));
    await expect(first).resolves.toHaveLength(1);
    await expect(second).resolves.toHaveLength(1);
    expect(reading.state()['1']).toBeUndefined();
    expect(reading.state()['2'].visited).toBe(true);
    reading.dispose();
  });

  function sharedReadingFixture() {
    let account = { id: 'alice', epoch: 1 };
    const queryClient = new QueryClient();
    const reading = createDiscourseReadingRuntime({
      onVerificationRequired: () => undefined,
      queryClient,
      scope: () => `${account.id}:${account.epoch}`,
      send: async () => undefined
    });
    const requests: {
      response: PromiseWithResolvers<Response>;
      signal: AbortSignal | null | undefined;
      abort: ReturnType<typeof vi.fn>;
    }[] = [];
    const fetcher = vi.fn<Fetcher>(async (_input, init) => {
      const response = Promise.withResolvers<Response>();
      const signal = init?.signal;
      const abort = vi.fn();
      signal?.addEventListener('abort', abort, { once: true });
      requests.push({ response, signal, abort });
      return response.promise.finally(() => signal?.removeEventListener('abort', abort));
    });
    const gateway = gatewayWith(fetcher, {
      reading,
      readSessionRuntimeSnapshot: (source) => confirmedReadingSession(source, account.id, account.epoch)
    });
    return {
      queryClient,
      reading,
      gateway,
      requests,
      fetcher,
      changeAccount: () => {
        account = { id: 'bob', epoch: account.epoch + 1 };
        reading.sessionChanged();
      }
    };
  }

  async function withSharedReading(run: (fixture: ReturnType<typeof sharedReadingFixture>) => Promise<void>) {
    const fixture = sharedReadingFixture();
    try {
      await run(fixture);
    } finally {
      fixture.reading.dispose();
    }
  }

  it('publishes one complete reading update and returns public topics in the requested order', async () =>
    withSharedReading(async ({ reading, gateway, requests, queryClient }) => {
      const publishedSizes: number[] = [];
      const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
        if (event.type === 'updated') publishedSizes.push(Object.keys(reading.state()).length);
      });
      const ids = Array.from({ length: 50 }, (_, index) => String(index + 1));
      try {
        const result = gateway.getReadingBatch(ids);
        await vi.waitFor(() => expect(requests).toHaveLength(1));
        const publicIds = ids.slice(0, -2);
        const topics = publicIds.map((id) => ({ id, last_read_post_number: 3 })).reverse();
        requests[0].response.resolve(
          linuxDoListResponse([
            ...topics,
            { id: '49', archetype: 'private_message', last_read_post_number: 4 },
            { id: '2', highest_post_number: 80 }
          ])
        );
        const snapshots = await result;
        expect(snapshots.map(({ topicId }) => topicId)).toEqual(publicIds);
        expect(snapshots[1]?.lastReadPostNumber).toBe(3);
        expect(reading.state()['2'].server).toMatchObject({ lastReadPostNumber: 3, highestPostNumber: 80 });
        expect(reading.state()['49']).toBeUndefined();
        expect(reading.state()['50']).toBeUndefined();
        expect(publishedSizes).toEqual([publicIds.length]);
      } finally {
        unsubscribe();
      }
    }));

  it('cancels a later reading waiter without changing another reader or the shared request', async () =>
    withSharedReading(async ({ reading, gateway, requests, fetcher }) => {
      const canceled = new AbortController();
      const first = gateway.getReadingBatch(['2']);
      const second = gateway.getReadingBatch(['2'], canceled.signal).catch((error: unknown) => error);
      await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
      canceled.abort();
      expect(await second).toBeInstanceOf(RequestCanceledError);
      expect(requests[0].abort).not.toHaveBeenCalled();
      requests[0].response.resolve(linuxDoListResponse([{ id: 2, last_read_post_number: 5 }]));

      await expect(first).resolves.toMatchObject([{ topicId: '2', lastReadPostNumber: 5 }]);
      expect(reading.state()['2'].visited).toBe(true);
      expect(getEventListeners(canceled.signal, 'abort')).toHaveLength(0);
    }));

  it('keeps a reading batch alive for Library after its original page cancels', async () =>
    withSharedReading(async ({ reading, gateway, requests, fetcher }) => {
      const canceled = new AbortController();
      const first = gateway.getReadingBatch(['2'], canceled.signal).catch((error: unknown) => error);
      const library = gateway.getReadingBatch(['2']).catch((error: unknown) => error);
      await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
      canceled.abort();
      requests[0].response.resolve(linuxDoListResponse([{ id: 2, last_read_post_number: 5 }]));

      expect(await first).toBeInstanceOf(RequestCanceledError);
      expect(await library).toMatchObject([{ topicId: '2', lastReadPostNumber: 5 }]);
      expect(requests[0].abort).not.toHaveBeenCalled();
      expect(reading.state()['2'].visited).toBe(true);
    }));

  it('aborts only after the last reading waiter leaves and keeps a replacement job registered', async () =>
    withSharedReading(async ({ reading, gateway, requests, fetcher }) => {
      const events = captureDiagnosticEvents();
      const firstController = new AbortController();
      const secondController = new AbortController();
      const first = gateway.getReadingBatch(['2'], firstController.signal).catch((error: unknown) => error);
      const second = gateway.getReadingBatch(['2'], secondController.signal).catch((error: unknown) => error);
      await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
      firstController.abort();
      expect(await first).toBeInstanceOf(RequestCanceledError);
      expect(requests[0].abort).not.toHaveBeenCalled();
      secondController.abort();
      const replacement = gateway.getReadingBatch(['2']);
      expect(await second).toBeInstanceOf(RequestCanceledError);
      await vi.waitFor(() =>
        expect(events).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ operation: 'reading-state', phase: 'finish', outcome: 'canceled' })
          ])
        )
      );
      await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
      const joined = gateway.getReadingBatch(['2']);
      requests[0].response.resolve(linuxDoListResponse([{ id: 2, last_read_post_number: 9 }]));
      requests[1].response.resolve(linuxDoListResponse([{ id: 2, last_read_post_number: 5 }]));

      await expect(replacement).resolves.toMatchObject([{ topicId: '2', lastReadPostNumber: 5 }]);
      await expect(joined).resolves.toMatchObject([{ topicId: '2', lastReadPostNumber: 5 }]);
      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(requests[0].abort).toHaveBeenCalledOnce();
      expect(requests[1].abort).not.toHaveBeenCalled();
      expect(reading.state()['2'].server.lastReadPostNumber).toBe(5);
    }));

  it('rejects an already canceled reading waiter without joining or starting a batch', async () =>
    withSharedReading(async ({ gateway, requests, fetcher }) => {
      const canceled = new AbortController();
      canceled.abort();
      await expect(gateway.getReadingBatch(['2'], canceled.signal)).rejects.toBeInstanceOf(RequestCanceledError);
      expect(fetcher).not.toHaveBeenCalled();
      const live = gateway.getReadingBatch(['2']);
      await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
      await expect(gateway.getReadingBatch(['2'], canceled.signal)).rejects.toBeInstanceOf(RequestCanceledError);
      expect(fetcher).toHaveBeenCalledOnce();
      requests[0].response.resolve(linuxDoListResponse([]));
      await expect(live).resolves.toEqual([]);
      expect(requests[0].abort).not.toHaveBeenCalled();
    }));

  it('keeps reading jobs in the captured account scope and ignores the old account result', async () =>
    withSharedReading(async ({ reading, gateway, requests, fetcher, changeAccount }) => {
      const previous = gateway.getReadingBatch(['2']).catch((error: unknown) => error);
      await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
      changeAccount();
      const current = gateway.getReadingBatch(['2']);
      await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
      requests[0].response.resolve(linuxDoListResponse([{ id: 2, last_read_post_number: 9 }]));
      expect(await previous).toHaveProperty('message', '请求已取消');
      expect(reading.state()['2']).toBeUndefined();
      const joined = gateway.getReadingBatch(['2']);
      requests[1].response.resolve(linuxDoListResponse([{ id: 2, last_read_post_number: 3 }]));

      await expect(current).resolves.toMatchObject([{ topicId: '2', lastReadPostNumber: 3 }]);
      await expect(joined).resolves.toMatchObject([{ topicId: '2', lastReadPostNumber: 3 }]);
      expect(reading.state()['2'].server.lastReadPostNumber).toBe(3);
      expect(fetcher).toHaveBeenCalledTimes(2);
    }));

  it('releases a failed reading job so the same IDs can be fetched again', async () =>
    withSharedReading(async ({ reading, gateway, requests, fetcher }) => {
      const first = gateway.getReadingBatch(['2']).catch((error: unknown) => error);
      const second = gateway.getReadingBatch(['2']).catch((error: unknown) => error);
      await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
      requests[0].response.reject(new Error('batch failed'));
      expect(await first).toHaveProperty('message', 'batch failed');
      expect(await second).toHaveProperty('message', 'batch failed');
      expect(reading.state()['2']).toBeUndefined();
      const retry = gateway.getReadingBatch(['2']);
      await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
      requests[1].response.resolve(linuxDoListResponse([{ id: 2, last_read_post_number: 5 }]));
      await expect(retry).resolves.toMatchObject([{ topicId: '2', lastReadPostNumber: 5 }]);
    }));

  it('retries a LinuxDo read once after Account confirms the same session', async () => {
    const fetcher = vi
      .fn<Fetcher>()
      .mockResolvedValueOnce(new Response('unauthorized', { status: 401 }))
      .mockResolvedValueOnce(Response.json({ categories: [{ id: 5, name: 'Recovered category' }] }));
    const requestAccountRecheck = vi.fn(async () => true);
    const onSessionExpired = vi.fn();
    const gateway = gatewayWith(fetcher, {
      getVisibleContentSources: () => ['linuxdo'],
      linuxDoUserAgent: () => 'saved',
      requestAccountRecheck,
      onSessionExpired,
      readSessionRuntimeSnapshot: (source) => confirmedReadingSession(source, `${source}:7`, 4)
    });
    await expect(gateway.getCategories({ source: 'linuxdo' })).resolves.toMatchObject({ items: [{ id: '5' }] });
    expect(requestAccountRecheck).toHaveBeenCalledTimes(1);
    expect(onSessionExpired).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('reads a partial yaohuo topic seed without duplicating the replies request', async () => {
    const topic: Topic = createTestTopic('yaohuo', '123', {
      title: '妖火帖子',
      createdAt: '2026-05-20T00:00:00.000Z',
      replyCount: 1,
      categoryId: '177'
    });
    const fetcher = vi.fn(async (input: string) =>
      input.includes('book_re.aspx')
        ? new Response(
            '<input name="page" value="1" /><div class="line1">[沙发] 回复内容 <a href="/userinfo.aspx?touserid=1">bob</a> 05-20 10:01</div>'
          )
        : new Response(
            '<div class="content">[标题] 妖火帖子 (阅1) [时间] 2026-05-20 10:00</div><div class="subtitle"><a href="/userinfo.aspx">alice</a></div><div class="bbscontent"><!--listS--><p>body</p><!--listE--></div>更多回帖(1)<a href="/bbs/book_list.aspx?classid=177">妖火茶馆</a>'
          )
    );

    const detail = await getTopic({
      source: 'yaohuo',
      id: topic.id,
      topic,
      fetcher
    });

    expect(detail).toMatchObject({ source: 'yaohuo', id: '123', contentHtml: '<p>body</p>' });
    expect(detail).toMatchObject({ replies: [], replyCompleteness: 'partial', replyHasMore: true });
    expect(detail.preparedContent).toMatchObject({
      contentHtml: '<p>body</p>',
      contentPlan: { rows: [expect.objectContaining({ type: 'richText' })] }
    });
    const paths = fetcher.mock.calls.map(([url]) => new URL(url).pathname);
    expect(paths).toContain('/bbs-123.html');
    expect(paths).not.toContainEqual(expect.stringMatching(/\/book_re\.aspx$/i));
  });
});

let nextAccountFailureEpoch = 1000;

function accountFailureFixture(fetcher: Fetcher, enabledSources: readonly Source[] = ['linuxdo']) {
  const sessionEpoch = nextAccountFailureEpoch++;
  const requestAccountRecheck = vi.fn();
  const onSessionExpired = vi.fn();
  const gateway = gatewayWith(fetcher, {
    getVisibleContentSources: () => enabledSources,
    nodeSeekUserAgent: () => 'audit',
    requestAccountRecheck,
    onSessionExpired,
    readSessionRuntimeSnapshot: (source) => confirmedReadingSession(source, `${source}:7`, sessionEpoch)
  });
  return { gateway, requestAccountRecheck, onSessionExpired };
}

const loginNotice = { errors: ['您需要登录才能执行此操作。'] };
const readableTopicResponse = () =>
  linuxDoListResponse([
    { id: 1, title: 'readable', category_id: 5, created_at: '2026-10-12T00:00:00Z', posts_count: 1 }
  ]);

describe('read authentication failures through the production gateway', () => {
  it('does not let a late feed evict or refetch a newer same-account category scope (ACCOUNT-01, FEED-04)', async () => {
    const late = Promise.withResolvers<Response>();
    const started = Promise.withResolvers<void>();
    let epoch = 310;
    const fetcher = vi.fn<Fetcher>(async (input) => {
      if (input.endsWith('/site.json')) return Response.json({ categories: [{ id: 5, name: '当前分类' }] });
      if (new URL(input).pathname === '/filter.json') return linuxDoListResponse([]);
      started.resolve();
      return late.promise;
    });
    const gateway = gatewayWith(fetcher, {
      readSessionRuntimeSnapshot: (source) => confirmedReadingSession(source, 'linuxdo:alice', epoch)
    });
    const feed = gateway.getFeed({ source: 'linuxdo' });
    await started.promise;
    epoch++;
    await gateway.getCategories({ source: 'linuxdo' });
    late.resolve(readableTopicResponse());
    await expect(feed).rejects.toBeInstanceOf(RequestCanceledError);
    await expect(gateway.getCategories({ source: 'linuxdo' })).resolves.toMatchObject({
      items: [{ name: '当前分类' }]
    });
    expect(fetcher.mock.calls.filter(([url]) => url.endsWith('/site.json'))).toHaveLength(1);
  });

  it('retains a public direct feed on confirmed expiry and reads its next position without revisiting page one', async () => {
    let epoch = 711;
    const positions: string[] = [];
    const gateway = gatewayWith(
      async (input) => {
        const params = new URL(input).searchParams;
        if (!params.has('order')) return linuxDoListResponse([]);
        const page = params.get('page') ?? '0';
        positions.push(page);
        return Response.json({
          topic_list: {
            topics: [{ id: Number(page) + 1, title: 'Public', created_at: '2026-10-12T00:00:00Z', posts_count: 1 }],
            more_topics_url: page === '0' ? '/latest?order=created&page=1' : null
          }
        });
      },
      {
        readSessionRuntimeSnapshot: (source) => ({
          ...confirmedReadingSession(source, 'linuxdo:alice', epoch),
          identityTrust: epoch === 711 ? ('unknown' as const) : ('none' as const),
          authenticated: epoch === 711,
          identityKey: epoch === 711 ? 'linuxdo:alice' : 'linuxdo:anonymous'
        })
      }
    );
    const pageReads = createFeedPageReads();
    const read = (cursor?: FeedCursor | null) =>
      gateway.getFeed(
        { source: 'linuxdo', cursor: cursor ?? undefined, limit: 1 },
        { plan: gateway.getReadPlan('linuxdo', 'feed'), pageReads }
      );
    expect((await read()).items.map((row) => row.id)).toEqual(['1']);
    epoch++;
    const resumed = await read();
    expect(resumed.items.map((row) => row.id)).toEqual(['1']);
    expect((await read(resumed.nextCursor)).items.map((row) => row.id)).toEqual(['2']);
    expect(positions).toEqual(['0', '1']);
  });

  it('only the current provider reports a 401 while composing or retrying an aggregate page', async () => {
    const { gateway, requestAccountRecheck } = accountFailureFixture(async (input) =>
      input.includes('/filter.json') ? linuxDoListResponse([]) : Response.json(loginNotice, { status: 401 })
    );
    const plan = aggregateForumReadPlan('feed', [gateway.getReadPlan('linuxdo', 'feed')]);
    const pageReads = createFeedPageReads();
    const page = await gateway.getFeed({ source: 'all' }, { plan, pageReads });
    expect(page.errors.linuxdo).toBeDefined();
    expect(requestAccountRecheck).toHaveBeenCalledTimes(1);
    const result = await gateway.getFeed(
      { source: 'all', opening: retainFeedWindow([page], ['linuxdo']) },
      { plan, pageReads }
    );
    expect(result.errors.linuxdo).toEqual(page.errors.linuxdo);
    expect(requestAccountRecheck).toHaveBeenCalledTimes(1);
  });

  it('reports each site once when both 401 responses invalidate the aggregate plan', async () => {
    const epochs = { linuxdo: 110, nodeseek: 110 };
    const onSessionExpired = vi.fn((source: SessionSource) => {
      if (source === 'linuxdo' || source === 'nodeseek') epochs[source]++;
    });
    const requestAccountRecheck = vi.fn(() => {
      epochs.linuxdo++;
    });
    const fetcher = vi.fn(async (input: string) =>
      input.includes('nodeseek') || input.endsWith('/site.json')
        ? new Response('expired', { status: 401 })
        : readableTopicResponse()
    );
    const gateway = gatewayWith(fetcher, {
      getVisibleContentSources: () => ['linuxdo', 'nodeseek'],
      nodeSeekUserAgent: () => 'test',
      onSessionExpired,
      requestAccountRecheck,
      readSessionRuntimeSnapshot: (source) =>
        confirmedReadingSession(
          source,
          `${source}:7`,
          source === 'linuxdo' || source === 'nodeseek' ? epochs[source] : 0
        )
    });
    const context = aggregateFeedContext(gateway, ['linuxdo', 'nodeseek']);
    await expect(gateway.getFeed({ source: 'all' }, context)).rejects.toBeInstanceOf(RequestCanceledError);
    expect(onSessionExpired).toHaveBeenCalledExactlyOnceWith('nodeseek', 110);
    expect(requestAccountRecheck).toHaveBeenCalledExactlyOnceWith('linuxdo', 110, expect.any(String));
  });

  it.each(['cancel', 'epoch', 'disabled', 'surface'] as const)(
    'discards a late optional authentication failure after %s',
    async (change) => {
      const pending = Promise.withResolvers<Response>();
      const fetcher = vi.fn(async (input: string) =>
        input.endsWith('/site.json') ? pending.promise : readableTopicResponse()
      );
      let epoch = 120;
      let enabled = true;
      let surface = false;
      const onSessionExpired = vi.fn();
      const requestAccountRecheck = vi.fn();
      const gateway = gatewayWith(fetcher, {
        getVisibleContentSources: () => (enabled ? ['linuxdo'] : []),
        onSessionExpired,
        requestAccountRecheck,
        readSessionRuntimeSnapshot: (source) =>
          confirmedReadingSession(source, 'linuxdo:7', epoch, {
            sessionTransitionPending: surface,
            sourceEnabled: enabled
          })
      });
      const abort = new AbortController();
      const result = gateway.getFeed({ source: 'linuxdo', signal: abort.signal }).catch((error: unknown) => error);
      await vi.waitFor(() => expect(fetcher.mock.calls.some(([url]) => url.endsWith('/site.json'))).toBe(true));
      if (change === 'cancel') abort.abort();
      else if (change === 'epoch') epoch++;
      else if (change === 'disabled') enabled = false;
      else surface = true;
      pending.resolve(new Response('expired', { status: 401 }));
      if (change === 'cancel') expect(await result).toBeInstanceOf(RequestCanceledError);
      else expect(await result).toBeInstanceOf(Error);
      expectNoCalls({ onSessionExpired, requestAccountRecheck });
    }
  );

  it('reports a shared optional category failure for the live reader after the first reader is canceled', async () => {
    const categoryResponse = Promise.withResolvers<Response>();
    const fetcher = vi.fn(async (input: string) =>
      input.endsWith('/site.json') ? categoryResponse.promise : readableTopicResponse()
    );
    const { gateway, onSessionExpired, requestAccountRecheck } = accountFailureFixture(fetcher);
    const canceled = new AbortController();
    const first = gateway.getFeed({ source: 'linuxdo', signal: canceled.signal }).catch((error: unknown) => error);
    await vi.waitFor(() => expect(fetcher.mock.calls.some(([url]) => url.endsWith('/site.json'))).toBe(true));
    const second = gateway.getFeed({ source: 'linuxdo' });
    await vi.waitFor(() => {
      expect(fetcher.mock.calls.filter(([url]) => new URL(url).pathname === '/latest.json')).toHaveLength(2);
    });
    canceled.abort();
    categoryResponse.resolve(new Response('expired', { status: 401 }));
    await expect(first).resolves.toBeInstanceOf(RequestCanceledError);
    await expect(second).resolves.toMatchObject({ items: [{ title: 'readable' }] });
    expect(onSessionExpired).not.toHaveBeenCalled();
    expect(requestAccountRecheck).toHaveBeenCalledOnce();
  });

  it('lets a live category reader dispatch after the first waiter cancels in the native send queue', async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const sent = vi.fn();
    const { gateway } = accountFailureFixture(async (_input, init) => {
      entered.resolve();
      await release.promise;
      prepareRequestToSend(init);
      sent();
      return Response.json({ categories: [{ id: 5, name: '可用分类' }] });
    });
    const abort = new AbortController();
    const first = gateway.getCategories({ source: 'linuxdo', signal: abort.signal }).catch((error: unknown) => error);
    await entered.promise;
    const second = gateway.getCategories({ source: 'linuxdo' });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    abort.abort();
    release.resolve();
    await expect(first).resolves.toBeInstanceOf(RequestCanceledError);
    await expect(second).resolves.toMatchObject({ items: [{ name: '可用分类' }] });
    expect(sent).toHaveBeenCalledTimes(1);
  });
  it.each([403, 404])(
    'rechecks confirmed linux.do identity when topic HTTP %s explicitly requires login',
    async (status) => {
      const { gateway, requestAccountRecheck, onSessionExpired } = accountFailureFixture(async () =>
        Response.json(loginNotice, { status })
      );
      const result = await gateway.getTopic({ source: 'linuxdo', id: '1' }).catch((error: unknown) => error);
      expect.soft(result).toMatchObject({ source: 'linuxdo', title: '受限帖子', accessRequirement: { type: 'login' } });
      expect(requestAccountRecheck).toHaveBeenCalledTimes(1);
      expect(onSessionExpired).not.toHaveBeenCalled();
    }
  );

  it.each([401, 403])(
    'passes authentication failure from optional feed category HTTP %s to Account owner',
    async (status) => {
      const fetcher = vi.fn(async (input: string) =>
        new URL(input).pathname === '/site.json'
          ? Response.json(loginNotice, { status })
          : Response.json({
              topic_list: {
                topics: [
                  {
                    id: 1,
                    title: 'valid feed item',
                    category_id: 5,
                    created_at: '2026-10-12T00:00:00Z',
                    posts_count: 1
                  }
                ]
              }
            })
      );
      const { gateway, requestAccountRecheck, onSessionExpired } = accountFailureFixture(fetcher);
      const result = await gateway.getFeed({ source: 'linuxdo', limit: 1 }).catch((error: unknown) => error);
      expect.soft(result).toMatchObject({ items: [{ id: '1', category: '未分类' }], errors: {} });
      expect(fetcher.mock.calls.map(([url]) => new URL(url).pathname).sort()).toEqual([
        '/filter.json',
        '/latest.json',
        '/site.json'
      ]);
      expect(onSessionExpired).not.toHaveBeenCalled();
      expect(requestAccountRecheck).toHaveBeenCalledTimes(1);
    }
  );

  it.each(['pending check', '401 check', 'same route'] as const)(
    'keeps a topic reading request on its original route through account reconciliation: %s',
    async (stage) => {
      const caller = new AbortController();
      let route = new AbortController();
      const getReadRouteSignal = vi.fn(async () => route.signal);
      const checked = Promise.withResolvers<boolean>();
      const requestAccountRecheck = vi.fn(() => checked.promise);
      const pendingLinuxDoReadRecheck = vi.fn(() =>
        stage === 'pending check' ? checked.promise.then(() => undefined) : undefined
      );
      const defaultFetcher = vi
        .fn<Fetcher>()
        .mockResolvedValueOnce(Response.json({}, { status: 401 }))
        .mockResolvedValueOnce(new Response('', { status: 403, headers: { 'cf-mitigated': 'challenge' } }));
      const webViewFetcher = vi.fn<Fetcher>(async () =>
        Response.json({ id: 1, highest_post_number: 11, last_read_post_number: 10 })
      );
      const gateway = gatewayWith(createLinuxDoWebViewFallbackFetcher({ defaultFetcher, webViewFetcher }), {
        getReadRouteSignal,
        linuxDoUserAgent: () => 'saved',
        pendingLinuxDoReadRecheck,
        requestAccountRecheck
      });
      const settled = vi.fn();
      const request = gateway.getTopicReading('1', { trackVisit: true, signal: caller.signal }).then(settled, settled);
      try {
        const waiting = stage === 'pending check' ? pendingLinuxDoReadRecheck : requestAccountRecheck;
        await vi.waitFor(() => expect(waiting).toHaveBeenCalledOnce());
        if (stage === 'same route') {
          checked.resolve(true);
          await request;
          expect(settled).toHaveBeenCalledWith(expect.objectContaining({ topicId: '1', lastReadPostNumber: 10 }));
          expect(defaultFetcher).toHaveBeenCalledTimes(2);
          expect(webViewFetcher).toHaveBeenCalledOnce();
        } else {
          const previous = route;
          route = new AbortController();
          previous.abort();
          // Cancellation does not depend on a shared account check finishing.
          await vi.waitFor(() => expect(settled).toHaveBeenCalledWith(expect.any(RequestCanceledError)));
          checked.resolve(true);
          await request;
          expect(defaultFetcher).toHaveBeenCalledTimes(stage === 'pending check' ? 0 : 1);
          expect(webViewFetcher).not.toHaveBeenCalled();
        }
        expect(getReadRouteSignal).toHaveBeenCalledOnce();
        expect(caller.signal.aborted).toBe(false);
      } finally {
        checked.resolve(true);
        await request;
      }
    }
  );

  it.each(['transport cancellation', 'route replacement', 'challenge'])(
    'stops a linux.do search after CSRF %s (SEARCH-02)',
    async (interruption) => {
      const route = new AbortController();
      const caller = new AbortController();
      const fetcher = vi.fn<Fetcher>(async (url, init) => {
        if (!url.endsWith('/session/csrf.json')) return Response.json({ topics: [] });
        if (interruption === 'challenge')
          return new Response('', { status: 403, headers: { 'cf-mitigated': 'challenge' } });
        if (interruption === 'transport cancellation')
          return withAbortableTimeout(
            () => {
              route.abort();
              return Promise.withResolvers<Response>().promise;
            },
            { signal: init?.signal, scopeSignal: route.signal }
          );
        route.abort();
        return Response.json({});
      });
      const gateway = gatewayWith(
        fetcher,
        interruption === 'route replacement' ? { getReadRouteSignal: async () => route.signal } : {}
      );
      const result = gateway.searchTopics({ source: 'linuxdo', query: 'AI', signal: caller.signal });
      if (interruption === 'challenge') await expect(result).rejects.toMatchObject({ kind: 'verification-required' });
      else await expect(result).rejects.toBeInstanceOf(RequestCanceledError);
      expect(caller.signal.aborted).toBe(false);
      expect(fetcher.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(['/session/csrf.json']);
    }
  );

  it.each([401, 403])('passes authentication failure from search CSRF HTTP %s to Account owner', async (status) => {
    const fetcher = vi.fn(async (input: string) =>
      new URL(input).pathname === '/session/csrf.json'
        ? Response.json(loginNotice, { status })
        : Response.json({ topics: [], posts: [], grouped_search_result: { more_full_page_results: false } })
    );
    const { gateway, requestAccountRecheck, onSessionExpired } = accountFailureFixture(fetcher);
    const result = await gateway.searchTopics({ source: 'linuxdo', query: 'AI' }).catch((error: unknown) => error);
    expect.soft(result).toMatchObject({ items: [], hasMore: false });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(onSessionExpired).not.toHaveBeenCalled();
    expect(requestAccountRecheck).toHaveBeenCalledTimes(1);
  });

  it.each([
    { confirmed: false, json: false },
    { confirmed: false, json: true },
    { confirmed: true, json: false }
  ])(
    'inspects each forum HTTP 401 only once and classifies the retry independently ($confirmed, $json, ACCOUNT-01)',
    async ({ confirmed, json }) => {
      const first = json
        ? Response.json(loginNotice, { status: 401 })
        : new Response('<html>login</html>', { status: 401, headers: { 'Content-Type': 'text/html' } });
      const second = new Response('<title>Just a moment...</title>', {
        status: 401,
        headers: { 'Content-Type': 'text/html' }
      });
      const firstReads = vi.spyOn(first, 'clone');
      const retryReads = vi.spyOn(second, 'clone');
      const fetcher = vi.fn<Fetcher>().mockResolvedValueOnce(first).mockResolvedValueOnce(second);
      const { gateway, requestAccountRecheck, onSessionExpired } = accountFailureFixture(fetcher);
      requestAccountRecheck.mockResolvedValue(confirmed);
      await expect(gateway.getTopic({ source: 'linuxdo', id: '1' })).rejects.toMatchObject(
        confirmed ? { kind: 'verification-required' } : { reason: 'http-401', status: 401 }
      );
      expect(firstReads).toHaveBeenCalledTimes(json ? 0 : 1);
      expect(retryReads).toHaveBeenCalledTimes(confirmed ? 1 : 0);
      expect(first.bodyUsed || second.bodyUsed).toBe(false);
      expect(fetcher).toHaveBeenCalledTimes(confirmed ? 2 : 1);
      expect(requestAccountRecheck).toHaveBeenCalledOnce();
      expect(onSessionExpired).not.toHaveBeenCalled();
    }
  );

  it('does not recheck ordinary missing topic HTTP 404', async () => {
    const { gateway, requestAccountRecheck, onSessionExpired } = accountFailureFixture(async () =>
      Response.json({ errors: ['页面不存在或已被删除'] }, { status: 404 })
    );
    await expect(gateway.getTopic({ source: 'linuxdo', id: '1' })).rejects.toMatchObject({
      kind: 'ordinary',
      status: 404
    });
    expectNoCalls({ requestAccountRecheck, onSessionExpired });
  });

  it('does not recheck ordinary permission requirement HTTP 403', async () => {
    const { gateway, requestAccountRecheck, onSessionExpired } = accountFailureFixture(async () =>
      Response.json({ errors: ['您没有权限访问此主题。'] }, { status: 403 })
    );
    await expect(gateway.getTopic({ source: 'linuxdo', id: '1' })).resolves.toMatchObject({
      accessRequirement: { type: 'permission' }
    });
    expectNoCalls({ requestAccountRecheck, onSessionExpired });
  });

  it.each([401, 403])('does not recheck Cloudflare challenge HTTP %s', async (status) => {
    const { gateway, requestAccountRecheck, onSessionExpired } = accountFailureFixture(
      async () => new Response('<title>Just a moment...</title>', { status, headers: { 'Content-Type': 'text/html' } })
    );
    await expect(gateway.getTopic({ source: 'linuxdo', id: '1' })).rejects.toMatchObject({
      kind: 'verification-required'
    });
    expectNoCalls({ requestAccountRecheck, onSessionExpired });
  });

  it('rechecks explicit search login failure HTTP 403', async () => {
    const { gateway, requestAccountRecheck, onSessionExpired } = accountFailureFixture(async (input) =>
      new URL(input).pathname === '/session/csrf.json'
        ? Response.json({ csrf: 'synthetic' })
        : Response.json(loginNotice, { status: 403 })
    );
    await expect(gateway.searchTopics({ source: 'linuxdo', query: 'AI' })).rejects.toMatchObject({
      kind: 'login-required',
      reason: 'account-recheck-required'
    });
    expect(requestAccountRecheck).toHaveBeenCalledTimes(1);
    expect(onSessionExpired).not.toHaveBeenCalled();
  });

  it('passes raw HTTP 401 from optional Yaohuo favorite lookup to Account owner', async () => {
    const fetcher = vi.fn(async (input: string) =>
      input.includes('favlist.aspx')
        ? new Response('expired', { status: 401 })
        : new Response(
            '<div class="content">[标题] 妖火帖子 (阅1) [时间] 2026-05-20 10:00</div><div class="subtitle"><a href="/userinfo.aspx">alice</a></div><div class="bbscontent"><!--listS--><p>body</p><!--listE--></div>更多回帖(0)<a href="/bbs/book_list.aspx?classid=177">妖火茶馆</a>'
          )
    );
    const { gateway, onSessionExpired } = accountFailureFixture(fetcher, ['yaohuo']);
    const result = await gateway.getTopic({
      source: 'yaohuo',
      id: '123',
      topic: createTestTopic('yaohuo', '123', { title: '妖火帖子', createdAt: '2026-05-20T00:00:00Z', replyCount: 0 })
    });
    expect.soft(result).toMatchObject({ source: 'yaohuo', id: '123', contentHtml: '<p>body</p>' });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(onSessionExpired).toHaveBeenCalledTimes(1);
  });

  it('does not dispatch more queued NodeSeek polls after a same-account session change (ACCOUNT-01, TOPIC-01)', async () => {
    let epoch = 320;
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const fetcher = vi.fn<Fetcher>(async () => {
      if (fetcher.mock.calls.length === 4) started.resolve();
      await release.promise;
      return new Response('Unavailable', { status: 503 });
    });
    const gateway = gatewayWith(fetcher, {
      readSessionRuntimeSnapshot: (source) => confirmedReadingSession(source, 'nodeseek:7', epoch)
    });
    const read = gateway.getTopicExtras(
      { source: 'nodeseek', pollIds: ['1', '2', '3', '4', '5', '6'] },
      new AbortController().signal,
      { plan: gateway.getReadPlan('nodeseek', 'topic') }
    );
    await started.promise;
    epoch++;
    release.resolve();
    await expect(read).rejects.toBeInstanceOf(RequestCanceledError);
    expect(fetcher).toHaveBeenCalledTimes(4);
  });

  it('passes raw HTTP 401 from optional NodeSeek vote lookup to Account owner', async () => {
    const page =
      '<html><head><title>Poll topic</title></head><body><a class="post-title" href="/post-128-1">Poll topic</a><div class="content-item" data-comment-id="1"><a href="/space/1">alice</a><article class="post-content"><p>主题 <a href="nsapp://vote?id=100">nsapp://vote?id=100</a></p></article></div></body></html>';
    const fetcher = vi.fn(
      async (input: string) =>
        new Response(input.includes('/api/vote/info/100') ? 'expired' : page, {
          status: input.includes('/api/vote/info/100') ? 401 : 200,
          headers: { 'Content-Type': 'text/html' }
        })
    );
    const { gateway, onSessionExpired } = accountFailureFixture(fetcher, ['nodeseek']);
    const result = await gateway.getTopic({ source: 'nodeseek', id: '128' });
    expect.soft(result).toMatchObject({ source: 'nodeseek', id: '128', title: 'Poll topic' });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(onSessionExpired).toHaveBeenCalledTimes(1);
  });

  it('reads the editable reply and its permissions in one topic request', async () => {
    const fetcher = vi.fn(async (input: string) => {
      if (new URL(input).pathname !== '/t/900.json') throw new Error('Unexpected read outside the topic');
      return Response.json({
        id: 900,
        title: 'normal topic',
        slug: 'topic',
        created_at: '2026-10-12T00:00:00Z',
        posts_count: 2,
        post_stream: {
          stream: [1001, 1002],
          posts: [
            {
              id: 1001,
              post_number: 1,
              username: 'alice',
              cooked: '<p>opening</p>',
              created_at: '2026-10-12T00:00:00Z'
            },
            {
              id: 1002,
              post_number: 2,
              username: 'bob',
              cooked: '<p>reply</p>',
              created_at: '2026-10-12T00:01:00Z',
              can_edit: true
            }
          ]
        }
      });
    });
    const { gateway, onSessionExpired, requestAccountRecheck } = accountFailureFixture(fetcher);
    const result = await gateway.getTopic({ source: 'linuxdo', id: '900' });
    expect
      .soft(result)
      .toMatchObject({ id: '900', title: 'normal topic', replies: [{ commentId: 1002, canEdit: true }] });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expectNoCalls({ onSessionExpired, requestAccountRecheck });
  });
});

describe('linux.do explicit unseen reading backfill optimization', () => {
  type ReadingRuntime = ReturnType<typeof createDiscourseReadingRuntime>;

  const createdAt = (minutesAgo: number) =>
    new Date(Date.UTC(2026, 9, 10, 12, 0, 0) - minutesAgo * 60_000).toISOString();

  const makeTopic = (id: number, minutesAgo: number, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    id,
    slug: `topic-${id}`,
    title: `Topic ${id}`,
    created_at: createdAt(minutesAgo),
    posts_count: 5,
    highest_post_number: 5,
    ...extra
  });

  const v2exCell = (id: number, time: string, cls = 'cell item') =>
    `<div class="${cls}"><a class="topic-link" href="/t/${id}#reply0">V2EX ${id}</a><span title="${time}"></span></div>`;

  function backfillGateway(
    reading: ReadingRuntime,
    fetcher: Fetcher,
    options: Partial<
      Pick<Parameters<typeof createReadGateway>[0], 'getVisibleContentSources' | 'readSessionRuntimeSnapshot'>
    > = {}
  ) {
    const gateway = gatewayWith(fetcher, {
      reading,
      linuxDoUserAgent: () => 'test-ua',
      ...options
    });
    return { ...gateway, sources: options.getVisibleContentSources?.() ?? sourceValues };
  }

  async function withReading<T>(reading: ReadingRuntime, run: (reading: ReadingRuntime) => Promise<T>) {
    try {
      return await run(reading);
    } finally {
      reading.dispose();
    }
  }

  async function readBackfilledPage(
    gateway: ReturnType<typeof backfillGateway>,
    source: 'linuxdo' | 'all',
    limit: number,
    prev?: { nextPage?: number | null; nextCursor?: FeedCursor | null },
    cursor = prev?.nextCursor ?? undefined
  ) {
    const options = { limit, ...(prev ? { page: prev.nextPage!, cursor } : {}) };
    const page =
      source === 'all'
        ? await gateway.getFeed({ source, ...options }, aggregateFeedContext(gateway, gateway.sources))
        : await gateway.getFeed({ source, ...options });
    await flushMicrotasks();
    return page;
  }

  function visitedTopic(lastReadPostNumber: number, highestPostNumber: number) {
    return { visited: true, highestKnown: lastReadPostNumber, server: { lastReadPostNumber, highestPostNumber } };
  }

  function createBackfillFetcher(config: {
    v2ex?: (url: URL) => string;
    batch?: (ids: string[]) => readonly unknown[];
    feed: (url: URL) => Response | Promise<Response> | { topics: readonly unknown[]; more_topics_url?: string | null };
    onRequest?: (url: URL) => void;
  }) {
    const batchRequests: string[][] = [];
    const fetcher = vi.fn<Fetcher>(async (input) => {
      const url = new URL(input);
      config.onRequest?.(url);
      if (config.v2ex && url.hostname === 'www.v2ex.com') return new Response(config.v2ex(url));
      if (url.pathname === '/filter.json') return linuxDoListResponse([]);
      const batchIds = url.searchParams.getAll('topic_ids[]');
      if (batchIds.length) {
        batchRequests.push(batchIds);
        return linuxDoListResponse(config.batch ? config.batch(batchIds) : []);
      }
      const result = config.feed(url);
      return result instanceof Response || result instanceof Promise ? result : jsonResponse({ topic_list: result });
    });
    return { fetcher, batchRequests };
  }

  const seedLocalProgress = (reading: ReadingRuntime, topicId: string) => {
    reading.observe(
      [{ topicId, lastReadPostNumber: 3, highestPostNumber: 5, readPostNumbers: [1, 3] }],
      reading.startRequest()
    );
    const session = reading.begin(topicId);
    session.active(true);
    session.visible([3], { floor: 3, rowKey: `row-${topicId}`, offset: 12 });
    session.end();
  };

  const flushMicrotasks = () => new Promise<void>((resolve) => setImmediate(resolve));

  function twoFeedPages(first: readonly unknown[], second: readonly unknown[]) {
    return (url: URL) =>
      Number(url.searchParams.get('page') || 0) === 0
        ? { topics: first, more_topics_url: '/latest?order=created&page=1' }
        : { topics: second, more_topics_url: null };
  }

  it('keeps local progress on explicitly unseen topics without requesting a batch', async () =>
    withReading(testReading(), async (reading) => {
      seedLocalProgress(reading, '101');
      const { fetcher, batchRequests } = createBackfillFetcher({
        feed: () => ({ topics: [makeTopic(101, 2, { unseen: true, highest_post_number: 7 })] })
      });

      const page = await readBackfilledPage(backfillGateway(reading, fetcher), 'linuxdo', 1);

      expect(page.items.map((row) => row.id)).toEqual(['101']);
      expect(batchRequests).toEqual([]);
      expect(reading.state()['101']).toMatchObject({
        visited: true,
        highestKnown: 3,
        readPosts: { 1: true, 3: true },
        server: { lastReadPostNumber: 3, highestPostNumber: 7 }
      });
      const badges = selectDiscourseVisited(reading.state());
      expect(badges.visited.has('101')).toBe(true);
      expect(badges.hasNewReplies.has('101')).toBe(true);
    }));

  it('still backfills unknown reading progress when unseen is not explicitly true and isolates aggregate unseen state across account scopes', async () => {
    let identityKey = 'alice';
    let sessionEpoch = 1;
    await withReading(
      testReading(() => `${identityKey}:${sessionEpoch}`),
      async (reading) => {
        const { fetcher, batchRequests } = createBackfillFetcher({
          v2ex: () => v2exCell(501, '2026-10-10 19:59:00 +08:00'),
          batch: (ids) => ids.map((id) => ({ id: Number(id), last_read_post_number: 2, highest_post_number: 5 })),
          feed: () => ({
            topics: [
              makeTopic(201, 1, { unseen: true, highest_post_number: 5 }),
              makeTopic(205, 2, { unseen: true, highest_post_number: 5 }),
              makeTopic(202, 3, { unseen: false, highest_post_number: 5 }),
              makeTopic(203, 4, { highest_post_number: 6 }),
              makeTopic(204, 5, { unseen: false, last_read_post_number: 4, highest_post_number: 6 })
            ]
          })
        });
        const gateway = backfillGateway(reading, fetcher, {
          getVisibleContentSources: () => ['linuxdo', 'v2ex'],
          readSessionRuntimeSnapshot: (source) => confirmedReadingSession(source, identityKey, sessionEpoch)
        });
        await readBackfilledPage(gateway, 'linuxdo', 5);
        expect(batchRequests).toEqual([['202', '203']]);

        batchRequests.length = 0;
        const aliceAggregate = await readBackfilledPage(gateway, 'all', 2);
        expect(batchRequests).toEqual([]);

        identityKey = 'bob';
        sessionEpoch = 2;
        reading.sessionChanged();
        const bobAggregate = await readBackfilledPage(gateway, 'all', 2, aliceAggregate);
        expect(bobAggregate.items.map((item) => item.id)).toEqual(['201', '501']);
        expect(batchRequests).toEqual([]);
        await readBackfilledPage(gateway, 'all', 2, bobAggregate);
        expect(batchRequests.flat()).toContain('205');
        expect(batchRequests.flat()).toContain('202');
      }
    );
  });

  it.each(['linuxdo', 'all'] as const)(
    'keeps reading backfill in %s feed when unseen is true but reading floor is malformed or highest floor is missing',
    async (feedSource) =>
      withReading(testReading(), async (reading) => {
        const backfillById = new Map<string, Record<string, unknown>>([
          ['301', { id: 301, last_read_post_number: 7, highest_post_number: 12 }],
          ['302', { id: 302, last_read_post_number: null, highest_post_number: 17 }],
          ['303', { id: 303, last_read_post_number: null, highest_post_number: 17 }],
          ['304', { id: 304, last_read_post_number: null, highest_post_number: 9 }]
        ]);
        const { fetcher, batchRequests } = createBackfillFetcher({
          batch: (ids) => ids.map((id) => backfillById.get(id)).filter(Boolean),
          feed: () => ({
            topics: [
              makeTopic(301, 1, { unseen: true, last_read_post_number: '7', highest_post_number: 12 }),
              {
                id: 302,
                slug: 'topic-302',
                title: 'Topic 302',
                created_at: createdAt(2),
                posts_count: 5,
                unseen: true
              },
              makeTopic(303, 3, { unseen: true, highest_post_number: 0 }),
              makeTopic(304, 4, { unseen: true, highest_post_number: 9 }),
              makeTopic(305, 5, { unseen: true, unread_posts: 2 }),
              makeTopic(306, 6, { unseen: true, unread: true })
            ]
          })
        });
        const gateway = backfillGateway(reading, fetcher, { getVisibleContentSources: () => ['linuxdo'] });
        await readBackfilledPage(gateway, feedSource, 10);
        expect(batchRequests).toEqual([['301', '302', '303', '305', '306']]);
        expect(reading.state()['301']).toMatchObject(visitedTopic(7, 12));
        for (const id of ['302', '303']) {
          expect(reading.state()[id], id).toMatchObject({
            visited: false,
            server: { lastReadPostNumber: null, highestPostNumber: 17 }
          });
        }
        expect(reading.state()['304']).toMatchObject({
          visited: false,
          server: { highestPostNumber: 9 }
        });
      })
  );

  it('combines current aggregate reading facts and backfills only the unresolved visible buffer row', async () =>
    withReading(testReading(), async (reading) => {
      const { fetcher, batchRequests } = createBackfillFetcher({
        v2ex: () =>
          v2exCell(701, '2026-10-10 19:59:00 +08:00') +
          v2exCell(702, '2026-10-10 19:58:00 +08:00') +
          v2exCell(703, '2026-10-10 19:40:00 +08:00'),
        batch: (ids) =>
          ids.map((id) => ({
            id: Number(id),
            last_read_post_number: id === '30' ? 7 : 4,
            highest_post_number: id === '30' ? 12 : 8
          })),
        feed: twoFeedPages(
          [
            makeTopic(28, 1, { unseen: true, highest_post_number: 6 }),
            makeTopic(29, 2, { unseen: true, highest_post_number: 6 }),
            makeTopic(30, 3, { unseen: true, highest_post_number: 10 }),
            makeTopic(31, 4, { unseen: true, highest_post_number: 8 })
          ],
          [
            makeTopic(30, 3, { unseen: false, last_read_post_number: 7, highest_post_number: 12 }),
            makeTopic(31, 4, { unseen: false, highest_post_number: 8 }),
            makeTopic(32, 5, { unseen: true, highest_post_number: 5 })
          ]
        )
      });
      const gateway = backfillGateway(reading, fetcher, { getVisibleContentSources: () => ['linuxdo', 'v2ex'] });
      const page1 = await readBackfilledPage(gateway, 'all', 4);
      expect(batchRequests).toEqual([]);
      expect(page1.items.filter((item) => item.source === 'linuxdo').map((item) => item.id)).toEqual(['28', '29']);

      const page2 = await readBackfilledPage(gateway, 'all', 4, page1);

      const topic30 = page2.items.find((item) => item.source === 'linuxdo' && item.id === '30');
      expect(topic30?.reading).toMatchObject({ lastReadPostNumber: 7, highestPostNumber: 12 });
      expect(reading.state()['30']).toMatchObject(visitedTopic(7, 12));
      expect(batchRequests).toEqual([['31']]);
      expect(reading.state()['31']).toMatchObject(visitedTopic(4, 8));
      expect(reading.state()['32']).toMatchObject({
        visited: false,
        server: { highestPostNumber: 5 }
      });

      // Replacing the other site must not backfill the retained window a second time.
      const retained = retainFeedWindow([page1, page2], ['linuxdo']);
      const retry = await gateway.getFeed(
        { source: 'all', opening: retained, limit: 4 },
        aggregateFeedContext(gateway, gateway.sources)
      );
      await flushMicrotasks();
      expect(retry.items.some((row) => row.id === '31' && row.source === 'linuxdo')).toBe(true);
      expect(batchRequests).toEqual([['31']]);
    }));

  it('observes merged reading progress and restores backfill for duplicate IDs within one upstream response', async () =>
    withReading(testReading(), async (reading) => {
      const { fetcher, batchRequests } = createBackfillFetcher({
        batch: (ids) => ids.map((id) => ({ id: Number(id), last_read_post_number: 3, highest_post_number: 5 })),
        feed: () => ({
          topics: [
            makeTopic(40, 1, { unseen: true, highest_post_number: 5 }),
            makeTopic(41, 2, { unseen: true, highest_post_number: 5 }),
            makeTopic(42, 3, { highest_post_number: 5 }),
            makeTopic(40, 1, {
              pinned: true,
              pinned_globally: true,
              required_trust_level: 3,
              last_read_post_number: 7,
              highest_post_number: 12
            }),
            makeTopic(41, 2, { unseen: false, highest_post_number: 5 }),
            makeTopic(42, 3, { last_read_post_number: 7, highest_post_number: 11 })
          ]
        })
      });
      const gateway = backfillGateway(reading, fetcher, { getVisibleContentSources: () => ['linuxdo'] });
      const page1 = await readBackfilledPage(gateway, 'linuxdo', 10);

      expect(page1.items.map((item) => item.id)).toEqual(['40', '41', '42']);
      expect(page1.items[0]).toMatchObject({
        id: '40',
        pinned: true,
        accessRequirement: { type: 'level', label: '需等级', detail: 'Lv3' },
        reading: { topicId: '40', highestPostNumber: 12, readPostNumbers: [] }
      });
      expect(page1.items[0]?.reading?.lastReadPostNumber).toBeUndefined();
      expect(batchRequests).toEqual([['40', '41']]);
      expect(reading.state()['40']).toMatchObject(visitedTopic(3, 5));
      expect(reading.state()['41']).toMatchObject(visitedTopic(3, 5));
      expect(reading.state()['42']).toMatchObject(visitedTopic(7, 11));
    }));

  it.each(['linuxdo', 'all'] as const)(
    'applies 7->2, 7->0, and 7->null reading regressions on already-displayed %s topics via topicUpdates while preserving missing-field, pending-write, and late-callback guards',
    async (feedSource) => {
      let nowMs = 1_000_000;
      const customReading = createDiscourseReadingRuntime({
        onVerificationRequired: () => undefined,
        queryClient: new QueryClient(),
        scope: () => 'alice',
        now: () => nowMs,
        send: async () => new Promise<void>(() => undefined)
      });
      await withReading(customReading, async (reading) => {
        const feedPages: (string | null)[] = [];
        const lateResponse = Promise.withResolvers<Response>();
        const delayFirstPage = vi.fn(() => lateResponse.promise);
        let page1ReadCount = 0;
        const { fetcher, batchRequests } = createBackfillFetcher({
          feed: (url) => {
            feedPages.push(url.searchParams.get('page'));
            if (Number(url.searchParams.get('page') || 0) === 0) {
              page1ReadCount += 1;
              if (page1ReadCount === 2) return delayFirstPage();
              return {
                topics: [501, 502, 503, 504, 505].map((id, i) =>
                  makeTopic(id, i + 1, { last_read_post_number: 7, highest_post_number: 12 })
                ),
                more_topics_url: '/latest?order=created&page=1'
              };
            }
            return {
              topics: [
                makeTopic(501, 1, { last_read_post_number: 2, highest_post_number: 12 }),
                makeTopic(502, 2, { last_read_post_number: 0, highest_post_number: 12 }),
                makeTopic(503, 3, { last_read_post_number: null, highest_post_number: 12 }),
                makeTopic(504, 4, { highest_post_number: 15 }),
                makeTopic(505, 5, { last_read_post_number: 1, highest_post_number: 12 }),
                makeTopic(506, 6, { unseen: true, highest_post_number: 6 })
              ],
              more_topics_url: null
            };
          }
        });
        const gateway = backfillGateway(reading, fetcher, { getVisibleContentSources: () => ['linuxdo'] });
        const page1 = await readBackfilledPage(gateway, feedSource, 5);
        expect(batchRequests).toEqual([]);
        for (const id of ['501', '502', '503', '504'])
          expect(readingResumeAnchor(reading.state()[id])).toEqual({ floor: 8 });

        // Start a local pending-write session on topic 505 so its local progress must survive regression.
        const pendingSession = reading.begin('505');
        pendingSession.visible([9], { floor: 9 });
        pendingSession.active(true);
        nowMs += 2000;
        pendingSession.active(false);

        // Start an older request that will finish AFTER page 2 to verify late-callback protection.
        const stalePage1Promise = readBackfilledPage(gateway, feedSource, 5);
        await vi.waitFor(() => expect(delayFirstPage).toHaveBeenCalledOnce());

        feedPages.length = 0;
        const page2 = await readBackfilledPage(gateway, feedSource, 5, page1);

        expect(feedPages).toEqual(['1']);
        expect(page2.items.map((item) => item.id)).toEqual(['506']);
        expect(batchRequests).toEqual([]);
        expect(reading.state()['501']?.server.lastReadPostNumber).toBe(2);
        expect(readingResumeAnchor(reading.state()['501'])).toEqual({ floor: 3 });
        expect(reading.state()['502']?.server.lastReadPostNumber).toBe(0);
        expect(readingResumeAnchor(reading.state()['502'])).toBeUndefined();
        expect(reading.state()['503']?.server.lastReadPostNumber).toBeNull();
        expect(readingResumeAnchor(reading.state()['503'])).toBeUndefined();
        // Missing field preserves prior floor 7 while accepting newer highest floor 15.
        expect(reading.state()['504']?.server).toMatchObject({ lastReadPostNumber: 7, highestPostNumber: 15 });
        expect(readingResumeAnchor(reading.state()['504'])).toEqual({ floor: 8 });
        // Pending local write (floor 9) protects local progress & prior server floor 7 against server regression (7 -> 1).
        expect(reading.state()['505']?.server.lastReadPostNumber).toBe(7);
        expect(reading.state()['505']?.highestKnown).toBe(9);
        expect(readingResumeAnchor(reading.state()['505'])).toEqual({ floor: 9 });

        // Late-finishing older page-1 response (with stale floor 7) must NOT overwrite page 2's 2/0/null.
        lateResponse.resolve(
          linuxDoListResponse(
            [501, 502, 503].map((id, i) => makeTopic(id, i + 1, { last_read_post_number: 7, highest_post_number: 12 }))
          )
        );
        await stalePage1Promise;
        await flushMicrotasks();
        expect(reading.state()['501']?.server.lastReadPostNumber).toBe(2);
        expect(reading.state()['502']?.server.lastReadPostNumber).toBe(0);
        expect(reading.state()['503']?.server.lastReadPostNumber).toBeNull();
        pendingSession.end();
      });
    }
  );

  it('selectively backfills only finally selected stale-buffer IDs without a cross-page unseen cache, recovers server floor 7, and keeps guest backfill at 0', async () => {
    const runScenario = (authenticated: boolean, staleFloor?: number, carryPriorReading = false) =>
      withReading(
        testReading(() => (authenticated ? 'alice' : null)),
        async (reading) => {
          const requests: string[] = [];
          const { fetcher, batchRequests } = createBackfillFetcher({
            onRequest: (url) => requests.push(`${url.hostname}${url.pathname}${url.search}`),
            v2ex: () => v2exCell(801, '2026-10-10 19:59:00 +08:00') + v2exCell(802, '2026-10-10 19:58:00 +08:00'),
            batch: (ids) =>
              ids.map((id) => ({
                id: Number(id),
                last_read_post_number: staleFloor === undefined ? 7 : 2,
                highest_post_number: 12
              })),
            feed: () => ({
              topics: [
                makeTopic(601, 1, { unseen: true, highest_post_number: 10 }),
                makeTopic(602, 2, {
                  unseen: staleFloor === undefined,
                  highest_post_number: 10,
                  last_read_post_number: staleFloor
                }),
                makeTopic(603, 3, { unseen: true, highest_post_number: 10 })
              ],
              more_topics_url: null
            })
          });
          const gateway = backfillGateway(reading, fetcher, {
            getVisibleContentSources: () => ['linuxdo', 'v2ex'],
            readSessionRuntimeSnapshot: (source) =>
              confirmedReadingSession(source, authenticated ? 'alice' : `${source}:anonymous`, 1, {
                authenticated,
                identityTrust: authenticated ? 'confirmed' : 'none'
              })
          });
          const page1 = await readBackfilledPage(gateway, 'all', 2);
          const page1Requests = [...requests];
          const page1Batches = [...batchRequests];
          if (staleFloor !== undefined) {
            await gateway.getReadingBatch(['602']);
            expect(reading.state()['602']?.server.lastReadPostNumber).toBe(2);
          }

          let cursor = page1.nextCursor ?? undefined;
          if (carryPriorReading && cursor) {
            if (typeof cursor === 'string' || cursor.kind !== 'aggregate')
              throw new Error('Missing aggregate position');
            cursor = {
              ...cursor,
              states: cursor.states.map((state) =>
                state.source !== 'linuxdo'
                  ? state
                  : {
                      ...state,
                      buffer: state.buffer.map((topic, index) =>
                        index
                          ? topic
                          : {
                              ...topic,
                              reading: { topicId: '602', lastReadPostNumber: staleFloor, highestPostNumber: 10 }
                            }
                      )
                    }
              )
            };
          }
          const page2 = await readBackfilledPage(gateway, 'all', 2, page1, cursor);
          return {
            page1,
            page2,
            page1Requests,
            allRequests: requests,
            page1Batches,
            allBatches: batchRequests,
            state: reading.state(),
            badges: selectDiscourseVisited(reading.state())
          };
        }
      );

    const authed = await runScenario(true);
    expect(authed.page1Batches).toEqual([]);
    expect(authed.page1Requests).toHaveLength(3);
    expect(authed.page1Requests).toContain('www.v2ex.com/?tab=all');
    expect(authed.page1Requests.filter((url) => url.startsWith('linux.do'))).toHaveLength(2);
    expect(authed.page1.items.map((item) => `${item.source}:${item.id}`)).toEqual(['linuxdo:601', 'v2ex:801']);
    // Pure-buffer page 2 selects ONLY linuxdo:602 (leaving 603 buffered) and selectively backfills ONLY ['602'].
    expect(authed.page2.items.map((item) => `${item.source}:${item.id}`)).toEqual(['linuxdo:602', 'v2ex:802']);
    expect(authed.allBatches).toEqual([['602']]);
    expect(authed.allRequests.filter((url) => url.startsWith('linux.do'))).toHaveLength(3);
    expect(authed.state['602']).toMatchObject(visitedTopic(7, 12));
    expect(readingResumeAnchor(authed.state['602'])).toEqual({ floor: 8 });
    expect(authed.badges.visited.has('602')).toBe(true);
    expect(authed.badges.hasNewReplies.has('602')).toBe(true);
    expect(authed.state['603']).toBeUndefined();

    const confirmed = await runScenario(true, 7);
    expect(confirmed.page2.items.map((item) => item.id)).toEqual(['602', '802']);
    expect(confirmed.state['602']?.server.lastReadPostNumber).toBe(2);
    expect(confirmed.allBatches).toEqual([['602'], ['602']]);
    const cursor = confirmed.page1.nextCursor;
    if (typeof cursor !== 'object' || cursor?.kind !== 'aggregate') throw new Error('Missing buffered topics');
    const buffered = cursor.states.find((state) => state.source === 'linuxdo')!.buffer[0]!;
    expect(buffered.id).toBe('602');
    expect(buffered.reading).toBeUndefined();

    const prior = await runScenario(true, 7, true);
    expect(prior.state['602']?.server.lastReadPostNumber).toBe(2);
    expect(prior.allBatches).toEqual([['602'], ['602']]);

    const guest = await runScenario(false);
    expect(guest.allBatches).toEqual([]);
  });

  it('restarts a bound aggregate cursor after account switch without displaying or backfilling its old buffer', async () => {
    let identityKey = 'alice';
    let sessionEpoch = 1;
    await withReading(
      testReading(() => `${identityKey}:${sessionEpoch}`),
      async (reading) => {
        const { fetcher, batchRequests } = createBackfillFetcher({
          v2ex: () => v2exCell(901, '2026-10-10 19:59:00 +08:00'),
          batch: (ids) => ids.map((id) => ({ id: Number(id), last_read_post_number: 7, highest_post_number: 12 })),
          feed: (url) => {
            if (identityKey === 'bob') {
              expect(url.searchParams.get('page')).toBeNull();
              return { topics: [makeTopic(801, 1, { last_read_post_number: 2, highest_post_number: 10 })] };
            }
            return {
              topics: [
                makeTopic(701, 1, { unseen: true, highest_post_number: 10 }),
                makeTopic(702, 2, { last_read_post_number: 4, highest_post_number: 10 }),
                makeTopic(703, 3, { unseen: true, highest_post_number: 10 }),
                makeTopic(704, 4, { last_read_post_number: 9, highest_post_number: 10 })
              ]
            };
          }
        });
        const gateway = backfillGateway(reading, fetcher, {
          getVisibleContentSources: () => ['linuxdo', 'v2ex'],
          readSessionRuntimeSnapshot: (source) => confirmedReadingSession(source, identityKey, sessionEpoch)
        });
        const alicePage1 = await readBackfilledPage(gateway, 'all', 2);
        expect(batchRequests).toEqual([]);

        identityKey = 'bob';
        sessionEpoch = 2;
        reading.sessionChanged();
        const bobPage2 = await readBackfilledPage(gateway, 'all', 2, alicePage1);

        expect(bobPage2.items.map((item) => item.id)).toEqual(['801', '901']);
        expect(batchRequests).toEqual([]);
        expect(reading.state()['801']?.server.lastReadPostNumber).toBe(2);
        expect(reading.state()['702']).toBeUndefined();
        expect(reading.state()['703']).toBeUndefined();
        expect(reading.state()['704']).toBeUndefined();
      }
    );
  });

  it('sends conflicting same-response duplicate reading evidence (7 vs 2, 7 vs 0, 7 vs null, unseen vs 7) to batch confirmation while keeping valid-over-missing without backfill', async () =>
    withReading(testReading(), async (reading) => {
      const { fetcher, batchRequests } = createBackfillFetcher({
        batch: (ids) => ids.map((id) => ({ id: Number(id), last_read_post_number: 5, highest_post_number: 12 })),
        feed: () => ({
          topics: [
            makeTopic(801, 1, { highest_post_number: 5 }),
            makeTopic(801, 1, { last_read_post_number: 7, highest_post_number: 12 }),
            makeTopic(802, 2, { last_read_post_number: 7, highest_post_number: 12 }),
            makeTopic(802, 2, { last_read_post_number: 2, highest_post_number: 12 }),
            makeTopic(803, 3, { last_read_post_number: 7, highest_post_number: 12 }),
            makeTopic(803, 3, { last_read_post_number: 0, highest_post_number: 12 }),
            makeTopic(804, 4, { last_read_post_number: 7, highest_post_number: 12 }),
            makeTopic(804, 4, { last_read_post_number: null, highest_post_number: 12 }),
            makeTopic(805, 5, { unseen: true, highest_post_number: 5 }),
            makeTopic(805, 5, { last_read_post_number: 7, highest_post_number: 12 })
          ]
        })
      });
      const gateway = backfillGateway(reading, fetcher, { getVisibleContentSources: () => ['linuxdo'] });
      await readBackfilledPage(gateway, 'linuxdo', 10);

      expect(batchRequests).toEqual([['802', '803', '804', '805']]);
      expect(reading.state()['801']?.server.lastReadPostNumber).toBe(7);
      for (const id of ['802', '803', '804', '805']) expect(reading.state()[id]?.server.lastReadPostNumber).toBe(5);
    }));
});
