import { createFeedPageReads } from './feedPageReads';
import { inactiveReadingDependencies } from '../../tests/helpers/reading';
import { createSessionRuntimeSnapshot } from '../../tests/helpers/accountSessions';
import { sourceValues } from '@/domain/forum/sourceCatalog';
import { captureDiagnosticEvents } from '../../tests/helpers/diagnosticEvents';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient } from '@tanstack/react-query';
import { createDiscourseReadingRuntime } from './discourseReadingRuntime';
import type { FeedResponse, RepliesResponse, SearchResponse, Source, Topic, TopicDetail } from '@/domain/forum/models';
import {
  beginDiagnosticTrace,
  finishDiagnosticTrace,
  markDiagnosticStage,
  setDiagnosticWriter
} from '@/platform/diagnostics/diagnostics';
import { browserFetchIntentFromInit, withBrowserFetchIntent } from '@/platform/network/browserFetchIntent';
import { fetchWithTimeout, RequestCanceledError, RequestTimeoutError, type Fetcher } from '@/platform/network/request';
import type { SessionRuntimeSnapshot } from '@/domain/session/writableSessionGate';
import type { SessionSource } from '@/domain/forum/sourceCatalog';
import { annotateSourceDiagnosticSummary } from '@/platform/diagnostics/sourceDiagnosticSummary';
import { acceptForumReadResponse, registerForumReadResponseEvidence } from './forumSourceReadAttempt';
import { forumReadEvidenceFetcher } from '../../tests/helpers/forumReadEvidence';
import type { LinuxDoOptions } from '@/sources/linuxdo/reader';
import { aggregateForumReadPlan, resolveForumReadPlan } from '@/domain/forum/readPlan';

const EMPTY_FEED_PAGE: FeedResponse<string> = { items: [], errors: {}, hasMore: false, nextPage: null };

function sampleTopic(source: Source, id: string, overrides: Partial<Topic> = {}): Topic {
  return {
    source,
    id,
    title: '',
    author: 'alice',
    url: '',
    createdAt: '',
    replyCount: 0,
    ...overrides
  };
}

function sampleTopicDetail(source: Source, id: string, overrides: Partial<TopicDetail> = {}): TopicDetail {
  return { ...sampleTopic(source, id, { author: '' }), contentHtml: '', replies: [], ...overrides };
}

const forumMocks = vi.hoisted(() => ({
  getCategories: vi.fn(),
  getFeed: vi.fn(async (_options: { fetcher: Fetcher }): Promise<FeedResponse> => ({
    items: [],
    errors: {},
    hasMore: false,
    nextPage: null
  })),
  getReplies: vi.fn(async (): Promise<RepliesResponse> => ({ items: [], hasMore: false, nextPage: null })),
  getTopic: vi.fn(async ({ id, source }): Promise<TopicDetail> => ({
    source,
    id,
    title: '',
    author: '',
    url: '',
    createdAt: '',
    replyCount: 0,
    contentHtml: '',
    replies: []
  })),
  getUserDetails: vi.fn(async ({ id, source }) => ({ source, id, username: id, displayName: id, url: '', topics: [] })),
  searchTopics: vi.fn(async (_options: { source: Source; fetcher: Fetcher }): Promise<SearchResponse> => ({
    items: [],
    errors: {},
    hasMore: false,
    nextPage: null
  }))
}));
const linuxDoMocks = vi.hoisted(() => ({
  getLinuxDoEmojiUrls: vi.fn()
}));
const linuxDoLevelMocks = vi.hoisted(() => ({
  getLinuxDoLevelProfile: vi.fn()
}));
const recoverReadNetworkRuntime = vi.hoisted(() => vi.fn());

vi.mock('expo-secure-store', async () => (await import('../../tests/helpers/storageMocks')).emptySecureStore());
vi.mock('./feedRead', () => forumMocks);
vi.mock('./searchRead', () => forumMocks);
vi.mock('./sourceRead', () => forumMocks);
vi.mock('@/sources/linuxdo/reader', () => ({
  getLinuxDoEmojiUrls: linuxDoMocks.getLinuxDoEmojiUrls,
  isExplicitlyUnseenLinuxDoTopic: () => false,
  linuxDoTopicRequiresReadingConfirmation: () => false
}));
vi.mock('@/sources/linuxdo/level', () => linuxDoLevelMocks);
vi.mock('@/platform/network/networkProxy', () => ({ recoverReadNetworkRuntime }));

import {
  currentReadNetworkRuntimeGeneration,
  publishReadNetworkRuntimeRotation
} from '@/platform/network/readNetworkRuntime';
import { createReadGateway as createProductionReadGateway, getReplies, getTopic } from './readGateway';
import { expectExcludes, expectNoCalls } from '../../tests/unit/checks';

type ReadGatewayTestDependencies = Partial<Parameters<typeof createProductionReadGateway>[0]> & {
  currentSessionEpoch?: (source: SessionSource) => number;
  isSourceAuthenticated?: (source: SessionSource) => boolean;
  isSourceReadBlocked?: (source: SessionSource) => boolean;
  readSessionRuntimeSnapshot?: (source: SessionSource) => SessionRuntimeSnapshot;
};

function createReadGateway(dependencies: ReadGatewayTestDependencies = {}) {
  const {
    currentSessionEpoch,
    isSourceAuthenticated,
    isSourceReadBlocked,
    readSessionRuntimeSnapshot,
    ...productionDependencies
  } = dependencies;
  const fetcher = dependencies.fetcher ?? vi.fn();
  return createProductionReadGateway({
    ...inactiveReadingDependencies(),
    getVisibleContentSources: () => sourceValues,
    beforeRequest: async () => undefined,
    ...productionDependencies,
    fetcher,
    anonymousFetcher: dependencies.anonymousFetcher || fetcher,
    nodeSeekUserAgent: dependencies.nodeSeekUserAgent ?? (() => ''),
    readSessionRuntimeSnapshot:
      readSessionRuntimeSnapshot ||
      ((source) => {
        const authenticated = isSourceAuthenticated?.(source) === true;
        const sessionTransitionPending = isSourceReadBlocked?.(source) === true;
        return {
          source,
          authenticated,
          sessionTransitionPending,
          identityKey: authenticated ? `${source}:authenticated` : `${source}:anonymous`,
          identityTrust: authenticated ? 'confirmed' : 'none',
          sessionEpoch: currentSessionEpoch?.(source) ?? 0,
          sourceEnabled: dependencies.getVisibleContentSources?.().includes(source) ?? true
        };
      })
  });
}

function gatewayWithRuntime(
  readSessionRuntimeSnapshot: (source: SessionSource) => SessionRuntimeSnapshot,
  fetcher: Fetcher,
  anonymousFetcher: Fetcher
) {
  return createReadGateway({
    readSessionRuntimeSnapshot,
    fetcher,
    anonymousFetcher,
    nodeSeekUserAgent: () => 'NodeSeek UA'
  });
}

function gatewayForSources(
  getVisibleContentSources: () => readonly Source[],
  fetcher: Fetcher = vi.fn(),
  nodeSeekUserAgent = () => 'NodeSeek UA'
) {
  return createReadGateway({ getVisibleContentSources, fetcher, nodeSeekUserAgent });
}

function signedInNodeSeek(fetcher: Fetcher, currentSessionEpoch: () => number) {
  return createReadGateway({
    currentSessionEpoch,
    fetcher,
    isSourceAuthenticated: (source) => source === 'nodeseek',
    nodeSeekUserAgent: () => 'NodeSeek UA'
  });
}

function feedFetcherMock(url = 'https://www.v2ex.com/?tab=all', init?: RequestInit) {
  return async ({ fetcher: scopedFetcher }: { fetcher: Fetcher }) => {
    await scopedFetcher(url, init);
    return EMPTY_FEED_PAGE;
  };
}

describe('source gateway read contract', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    recoverReadNetworkRuntime.mockImplementation(async (source, expectedGeneration) => {
      publishReadNetworkRuntimeRotation(expectedGeneration + 1, source);
      return {
        ok: true,
        rotated: true,
        previousGeneration: expectedGeneration,
        generation: currentReadNetworkRuntimeGeneration(),
        canceledQueued: 0,
        canceledRunning: 1
      };
    });
  });

  afterEach(() => {
    setDiagnosticWriter(null);
  });

  it('rejects a captured read for another site or operation even when the cache scopes match', async () => {
    const gateway = createReadGateway();
    for (const plan of [gateway.getReadPlan('linuxdo', 'topic'), gateway.getReadPlan('v2ex', 'feed')]) {
      expect(plan.cacheScope).toBe(gateway.getReadPlan('v2ex', 'topic').cacheScope);
      await expect(gateway.getTopic({ source: 'v2ex', id: '42' }, { plan })).rejects.toThrow('请求已取消');
    }
    expect(forumMocks.getTopic).not.toHaveBeenCalled();
  });

  function runtime(
    source: SessionRuntimeSnapshot['source'],
    overrides: Partial<SessionRuntimeSnapshot> = {}
  ): SessionRuntimeSnapshot {
    return createSessionRuntimeSnapshot(source, { sessionEpoch: 2, ...overrides });
  }

  const pendingAuthRuntime = (source: SessionSource) =>
    runtime(source, {
      authenticated: true,
      sessionTransitionPending: true,
      identityKey: `${source}:authenticated`,
      identityTrust: 'confirmed'
    });

  it('normalizes missing reply completeness to a conservative partial boundary', async () => {
    await expect(getTopic({ source: 'v2ex', id: 'topic-1' })).resolves.toMatchObject({
      replyCompleteness: 'partial'
    });
    await expect(
      getReplies({ source: 'v2ex', id: 'topic-1', order: 'oldest', position: { kind: 'start' } })
    ).resolves.toMatchObject({ completeness: 'partial' });
  });

  it('executes pending public Topic reads with native clearance and no account credentials', async () => {
    const managedFetcher = vi.fn<Fetcher>();
    const anonymousFetcher = vi.fn<Fetcher>(async () => new Response('public'));
    forumMocks.getTopic.mockImplementationOnce(async ({ fetcher, id, source }) => {
      await fetcher('https://linux.do/t/42.json', { credentials: 'include' });
      return sampleTopicDetail(source, id, {
        title: '公开主题',
        author: 'alice',
        url: 'https://linux.do/t/42',
        contentHtml: '<p>public</p>'
      });
    });
    const gateway = gatewayWithRuntime(pendingAuthRuntime, managedFetcher, anonymousFetcher);

    await expect(gateway.getTopic({ source: 'linuxdo', id: '42' })).resolves.toMatchObject({ id: '42' });

    expect(anonymousFetcher).toHaveBeenCalledWith(
      'https://linux.do/t/42.json',
      expect.objectContaining({ credentials: 'omit' })
    );
    expect(managedFetcher).not.toHaveBeenCalled();
    expect(new Headers(anonymousFetcher.mock.calls[0][1]?.headers).get('X-WZ-Forum-Read-Cookie-Policy')).toBe(
      'clearance-only'
    );
  });

  it('settles pending Yaohuo local categories but blocks remote reads before transport', async () => {
    forumMocks.getCategories.mockResolvedValueOnce({
      items: [{ source: 'yaohuo', id: 'all', name: '全部' }],
      errors: {}
    });
    const managedFetcher = vi.fn<Fetcher>();
    const anonymousFetcher = vi.fn<Fetcher>();
    const gateway = gatewayWithRuntime(pendingAuthRuntime, managedFetcher, anonymousFetcher);

    await expect(gateway.getCategories({ source: 'yaohuo' })).resolves.toMatchObject({
      items: [{ source: 'yaohuo', id: 'all', name: '全部' }]
    });
    await expect(gateway.getFeed({ source: 'yaohuo' })).rejects.toMatchObject({
      reason: 'identity-pending',
      source: 'yaohuo'
    });

    expect(forumMocks.getCategories).toHaveBeenCalledTimes(1);
    expectNoCalls({ getFeed: forumMocks.getFeed, managedFetcher, anonymousFetcher });
  });

  it('settles unknown strict reads as retryable identity-unavailable without transport', async () => {
    const managedFetcher = vi.fn<Fetcher>();
    const anonymousFetcher = vi.fn<Fetcher>();
    const gateway = gatewayWithRuntime(
      (source) => runtime(source, { identityTrust: 'unknown' }),
      managedFetcher,
      anonymousFetcher
    );

    await expect(gateway.getFeed({ source: 'yaohuo' })).rejects.toMatchObject({
      reason: 'identity-unavailable',
      retryable: true,
      source: 'yaohuo'
    });
    expectNoCalls({ getFeed: forumMocks.getFeed, managedFetcher, anonymousFetcher });
  });

  it('rejects a late authenticated result after its read-plan scope changes', async () => {
    const response = Promise.withResolvers<Response>();
    let snapshot = runtime('linuxdo', {
      authenticated: true,
      identityKey: 'linuxdo:42',
      identityTrust: 'confirmed',
      sessionEpoch: 5
    });
    const managedFetcher = vi.fn<Fetcher>(async () => response.promise);
    forumMocks.getTopic.mockImplementationOnce(async ({ fetcher, id, source }) => {
      await fetcher('https://linux.do/t/42.json');
      return sampleTopicDetail(source, id, { title: 'private', author: 'alice' });
    });
    const gateway = gatewayWithRuntime(() => snapshot, managedFetcher, vi.fn<Fetcher>());

    const read = gateway.getTopic({ source: 'linuxdo', id: '42' });
    await vi.waitFor(() => expect(managedFetcher).toHaveBeenCalledTimes(1));
    snapshot = { ...snapshot, sessionTransitionPending: true };
    response.resolve(new Response('private'));

    await expect(read).rejects.toThrow('请求已取消');
  });

  it('preserves a typed login action for anonymous Yaohuo remote reads', async () => {
    const managedFetcher = vi.fn<Fetcher>();
    const anonymousFetcher = vi.fn<Fetcher>();
    const gateway = createReadGateway({
      anonymousFetcher,
      fetcher: managedFetcher,
      readSessionRuntimeSnapshot: (source) => runtime(source, { identityTrust: 'none' })
    });

    await expect(gateway.getTopic({ source: 'yaohuo', id: '42' })).rejects.toMatchObject({
      kind: 'login-required',
      loginRequired: true,
      reason: 'login-required',
      source: 'yaohuo'
    });
    expectNoCalls({ getTopic: forumMocks.getTopic, managedFetcher, anonymousFetcher });
  });

  it('keeps anonymous forum search plans transportless', async () => {
    const managedFetcher = vi.fn<Fetcher>();
    const anonymousFetcher = vi.fn<Fetcher>();
    for (let request = 0; request < 2; request += 1) {
      forumMocks.searchTopics.mockImplementationOnce(async ({ fetcher, source }) => {
        await fetcher(`https://example.test/${source}`);
        return EMPTY_FEED_PAGE;
      });
    }
    const gateway = gatewayWithRuntime(
      (source) => runtime(source, { identityTrust: 'none' }),
      managedFetcher,
      anonymousFetcher
    );

    for (const source of ['linuxdo', 'nodeseek'] as const) {
      expect(gateway.getReadPlan(source, 'search')).toMatchObject({
        state: 'ready',
        lane: 'public',
        transport: 'none'
      });
      await expect(gateway.searchTopics({ source, query: 'anonymous' })).rejects.toThrow('本地读取不得发起网络请求');
    }

    expectNoCalls({ managedFetcher, anonymousFetcher });
  });
  it('rejects disabled direct reads before credentials, user agent, adapter, or transport', async () => {
    const fetcher = vi.fn();
    const nodeSeekUserAgent = vi.fn(() => 'NodeSeek UA');
    const gateway = gatewayForSources(() => ['v2ex'], fetcher, nodeSeekUserAgent);

    for (const read of [
      () => gateway.getFeed({ source: 'nodeseek' }),
      () => gateway.getTopic({ source: 'nodeseek', id: '42' })
    ]) {
      await expect(read()).rejects.toMatchObject({ reason: 'source-disabled', source: 'nodeseek' });
    }

    expectNoCalls({ getFeed: forumMocks.getFeed, getTopic: forumMocks.getTopic, fetcher, nodeSeekUserAgent });
  });

  it('rejects a stale all-source context before credentials, user agents, adapter, or transport', async () => {
    const fetcher = vi.fn();
    const isSourceAuthenticated = vi.fn(() => true);
    const linuxDoUserAgent = vi.fn(() => 'linux.do UA');
    const nodeSeekUserAgent = vi.fn(() => 'NodeSeek UA');
    const gateway = createReadGateway({
      fetcher,
      getVisibleContentSources: () => ['nodeseek'] as const,
      isSourceAuthenticated,
      linuxDoUserAgent,
      nodeSeekUserAgent
    });

    const plan = aggregateForumReadPlan('feed', [resolveForumReadPlan('linuxdo', 'feed', true, runtime('linuxdo'))]);
    await expect(gateway.getFeed({ source: 'all' }, { plan, pageReads: createFeedPageReads() })).rejects.toThrow(
      '请求已取消'
    );

    expectNoCalls({ isSourceAuthenticated, linuxDoUserAgent, nodeSeekUserAgent, getFeed: forumMocks.getFeed, fetcher });
  });

  it('terminates an owned disabled-source trace as blocked', async () => {
    const recordedEvents = captureDiagnosticEvents();
    const gateway = gatewayForSources(() => ['v2ex']);

    await expect(gateway.getFeed({ source: 'nodeseek' })).rejects.toMatchObject({
      reason: 'source-disabled',
      source: 'nodeseek'
    });

    expect(recordedEvents).toEqual([
      expect.objectContaining({ phase: 'intent', source: 'nodeseek' }),
      expect.objectContaining({
        phase: 'finish',
        outcome: 'blocked',
        reason: 'source_disabled',
        source: 'nodeseek'
      })
    ]);
  });

  it('blocks NodeSeek username resolution at the identity barrier', async () => {
    const fetcher = vi.fn();
    const gateway = createReadGateway({
      fetcher,
      isSourceAuthenticated: () => true,
      isSourceReadBlocked: () => true
    });

    await expect(gateway.resolveNodeSeekUser({ username: 'alice' })).rejects.toThrow('登录状态暂时无法确认');
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('drops a resolved username from an old NodeSeek session epoch', async () => {
    let epoch = 4;
    const pending = Promise.withResolvers<Response>();
    const fetcher = vi.fn(() => pending.promise);
    const gateway = signedInNodeSeek(fetcher, () => epoch);
    const resolution = gateway.resolveNodeSeekUser({ username: 'alice' });
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
    epoch++;
    pending.resolve(Response.json({ success: true, memberList: [{ member_id: 7, member_name: 'alice' }] }));
    await expect(resolution).rejects.toBeInstanceOf(RequestCanceledError);
  });

  it.each(['http-first', 'recheck-first'] as const)(
    'reports one account recheck for concurrent LinuxDo login errors: %s',
    async (order) => {
      const onSessionExpired = vi.fn();
      const requestAccountRecheck = vi.fn();
      const fetcher = vi.fn<Fetcher>(async () => new Response('expired', { status: 401 }));
      linuxDoMocks.getLinuxDoEmojiUrls.mockImplementationOnce(async (options: LinuxDoOptions) => {
        if (order === 'recheck-first') options.linuxDoAccess?.onAccountFailure?.('account-recheck-required');
        await options.fetcher?.('https://linux.do/emojis.json').catch(() => undefined);
        if (order === 'http-first') options.linuxDoAccess?.onAccountFailure?.('account-recheck-required');
        return {};
      });
      const gateway = createReadGateway({
        fetcher,
        isSourceAuthenticated: () => true,
        onSessionExpired,
        requestAccountRecheck
      });

      await expect(gateway.getEmojiUrls({ source: 'linuxdo' })).resolves.toEqual({});
      expect(onSessionExpired).not.toHaveBeenCalled();
      expect(requestAccountRecheck).toHaveBeenCalledExactlyOnceWith('linuxdo', 0, expect.any(String));
    }
  );

  it('records one safe partial diagnostic trace for an owned feed read', async () => {
    const events = captureDiagnosticEvents();
    const gateway = createReadGateway({
      isSourceAuthenticated: (source) => source === 'nodeseek',
      nodeSeekUserAgent: () => 'NodeSeek UA'
    });
    forumMocks.getFeed.mockResolvedValueOnce({
      items: [
        sampleTopic('nodeseek', 'private-topic-id', {
          title: 'private title',
          author: 'private author',
          url: 'https://www.nodeseek.com/private-topic-id',
          createdAt: '2026-07-10T00:00:00.000Z'
        })
      ],
      errors: { nodeseek: { kind: 'ordinary', message: 'private upstream message' } },
      hasMore: true,
      nextPage: 2
    });

    await gateway.getFeed({ source: 'nodeseek' });

    const serialized = JSON.stringify(events);
    expect(events.find(({ phase }) => phase === 'parse')).toMatchObject({
      itemCount: 1,
      partialErrorCount: 1,
      hasMore: true
    });
    expect(events.at(-1)).toMatchObject({ phase: 'finish', outcome: 'partial' });
    expect(new Set(events.map(({ traceId }) => traceId))).toHaveProperty('size', 1);
    expectExcludes(serialized, 'private-topic-id', 'private upstream message');
  });

  it.each(['epoch', 'identity', 'disabled'] as const)(
    'revokes the forum level reader when %s changes',
    async (reason) => {
      let generation = 3;
      let username = 'alice';
      let enabled = true;
      const signal = new AbortController().signal;
      const pending = Promise.withResolvers<{ username: string }>();
      linuxDoLevelMocks.getLinuxDoLevelProfile.mockReturnValueOnce(pending.promise);
      const gateway = createReadGateway({
        getVisibleContentSources: () => (enabled ? ['linuxdo'] : []),
        readSessionRuntimeSnapshot: (source) =>
          runtime(source, {
            authenticated: true,
            identityKey: `${source}:${username}`,
            identityTrust: 'confirmed',
            sessionEpoch: generation,
            sourceEnabled: enabled
          }),
        linuxDoUserAgent: () => 'safe-agent'
      });

      const read = gateway.getLinuxDoLevelProfile({ source: 'linuxdo', signal });
      await vi.waitFor(() => expect(linuxDoLevelMocks.getLinuxDoLevelProfile).toHaveBeenCalledTimes(1));

      expect(linuxDoLevelMocks.getLinuxDoLevelProfile).toHaveBeenCalledWith({
        expectedUsername: 'alice',
        userAgent: 'safe-agent',
        fetcher: expect.any(Function),
        isCurrent: expect.any(Function),
        signal
      });

      const ownership = linuxDoLevelMocks.getLinuxDoLevelProfile.mock.lastCall?.[0];
      expect(ownership.isCurrent()).toBe(true);
      if (reason === 'epoch') generation += 1;
      else if (reason === 'identity') username = 'bob';
      else enabled = false;
      expect(ownership.isCurrent()).toBe(false);
      pending.resolve({ username: 'alice' });
      await expect(read).rejects.toThrow('请求已取消');
    }
  );

  it('keeps public NodeSeek and linux.do feeds available without account credentials', async () => {
    const gateway = createReadGateway();
    const publicLinuxDo = expect.objectContaining({ authenticated: false, identityKey: undefined });
    await gateway.getFeed({ source: 'nodeseek' });
    expect(forumMocks.getFeed).toHaveBeenLastCalledWith(
      expect.objectContaining({ source: 'nodeseek', nodeSeekAuthenticated: false })
    );
    await gateway.getFeed({ source: 'linuxdo' });
    expect(forumMocks.getFeed).toHaveBeenLastCalledWith(
      expect.objectContaining({ source: 'linuxdo', discourseAuth: publicLinuxDo })
    );
  });

  it.each([
    ['typed cancellation', () => new RequestCanceledError(), false],
    ['native abort normalized by the timeout wrapper', () => new DOMException('Read interrupted', 'AbortError'), false],
    ['native network cancellation', () => new TypeError('Network request failed'), false],
    ['cancellation delivered after a later source rotates', () => new RequestCanceledError(), true]
  ] as const)(
    'replays a current foreground read rejected by a completed runtime rotation: %s',
    async (_kind, cancellation, laterRotation) => {
      const fetcher = vi
        .fn<Fetcher>()
        .mockImplementationOnce(async () => {
          publishReadNetworkRuntimeRotation(currentReadNetworkRuntimeGeneration() + 1, 'v2ex');
          if (laterRotation) publishReadNetworkRuntimeRotation(currentReadNetworkRuntimeGeneration() + 1, 'linuxdo');
          throw cancellation();
        })
        .mockResolvedValueOnce(new Response('{}'));
      const readFeed = async ({ fetcher: scopedFetcher }: { fetcher: Fetcher }) => {
        await fetchWithTimeout('https://www.v2ex.com/?tab=all', {}, { fetcher: scopedFetcher });
        return EMPTY_FEED_PAGE;
      };
      forumMocks.getFeed.mockImplementationOnce(readFeed).mockImplementationOnce(readFeed);
      const gateway = createReadGateway({ fetcher });

      await expect(gateway.getFeed({ source: 'v2ex' })).resolves.toMatchObject({ items: [], errors: {} });

      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(recoverReadNetworkRuntime).not.toHaveBeenCalled();
    }
  );

  it('stops waiting on an account recheck when a LinuxDo read is canceled', async () => {
    const recheck = Promise.withResolvers<boolean>();
    const requestAccountRecheck = vi.fn(() => recheck.promise);
    const fetcher = vi.fn(async () => new Response('unauthorized', { status: 401 }));
    forumMocks.getFeed.mockImplementationOnce(feedFetcherMock('https://linux.do/latest.json'));
    const gateway = createReadGateway({
      fetcher,
      nodeSeekUserAgent: () => 'saved',
      linuxDoUserAgent: () => 'saved',
      isSourceAuthenticated: () => true,
      requestAccountRecheck
    });
    const controller = new AbortController();
    const read = gateway.getFeed({ source: 'linuxdo', signal: controller.signal });
    let failure: unknown;
    void read.catch((error: unknown) => {
      failure = error;
    });
    try {
      await vi.waitFor(() => expect(requestAccountRecheck).toHaveBeenCalledOnce());
      controller.abort();
      await vi.waitFor(() => expect(failure).toBeInstanceOf(RequestCanceledError), { timeout: 200 });
      expect(fetcher).toHaveBeenCalledOnce();
    } finally {
      recheck.resolve(true);
      await read.catch(() => undefined);
    }
  });

  it('does not replay a cancellation caused by another source rotation', async () => {
    const fetcher = vi.fn<Fetcher>().mockImplementationOnce(async () => {
      publishReadNetworkRuntimeRotation(currentReadNetworkRuntimeGeneration() + 1, 'linuxdo');
      throw new RequestCanceledError();
    });
    forumMocks.getFeed.mockImplementationOnce(feedFetcherMock());
    const gateway = createReadGateway({ fetcher });

    await expect(gateway.getFeed({ source: 'v2ex' })).rejects.toBeInstanceOf(RequestCanceledError);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(recoverReadNetworkRuntime).not.toHaveBeenCalled();
  });

  it.each([403, 429, 200])(
    'does not replay a completed business response after a same-site rotation (%s)',
    async (status) => {
      const fetcher = vi.fn<Fetcher>(async () => {
        publishReadNetworkRuntimeRotation(currentReadNetworkRuntimeGeneration() + 1, 'v2ex');
        return new Response('fixture', { status });
      });
      forumMocks.getFeed.mockImplementationOnce(async ({ fetcher: scoped }: { fetcher: Fetcher }) => {
        const response = await scoped('https://www.v2ex.com/?tab=all');
        throw new Error(response.ok ? 'invalid listing' : `HTTP ${response.status}`);
      });
      const gateway = createReadGateway({ fetcher });
      await expect(gateway.getFeed({ source: 'v2ex' })).rejects.toThrow(
        status === 200 ? 'invalid listing' : `HTTP ${status}`
      );
      expect(fetcher).toHaveBeenCalledTimes(1);
    }
  );

  it('reuses the shared runtime recovery for one Yaohuo feed timeout', async () => {
    const generation = currentReadNetworkRuntimeGeneration();
    const fetcher = vi
      .fn<Fetcher>()
      .mockRejectedValueOnce(new RequestTimeoutError())
      .mockResolvedValueOnce(new Response('{}'));
    const readFeed = feedFetcherMock('https://www.yaohuo.me/bbs/book_list.aspx');
    forumMocks.getFeed.mockImplementationOnce(readFeed).mockImplementationOnce(readFeed);
    const gateway = createReadGateway({
      fetcher,
      isSourceAuthenticated: (source) => source === 'yaohuo'
    });

    await expect(gateway.getFeed({ source: 'yaohuo' })).resolves.toMatchObject({ items: [], errors: {} });

    expect(recoverReadNetworkRuntime).toHaveBeenCalledWith(
      'yaohuo',
      generation,
      expect.objectContaining({ trace: expect.any(Object) })
    );
    expect(fetcher.mock.calls.every(([, init]) => browserFetchIntentFromInit(init)?.owner === 'feed')).toBe(true);
  });

  it('stops after one recovery when the replay also times out', async () => {
    const fetcher = vi
      .fn<Fetcher>()
      .mockRejectedValueOnce(new RequestTimeoutError())
      .mockRejectedValueOnce(new RequestTimeoutError());
    const readFeed = feedFetcherMock();
    forumMocks.getFeed.mockImplementationOnce(readFeed).mockImplementationOnce(readFeed);
    const gateway = createReadGateway({ fetcher });

    await expect(gateway.getFeed({ source: 'v2ex' })).rejects.toBeInstanceOf(RequestTimeoutError);

    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(recoverReadNetworkRuntime).toHaveBeenCalledTimes(1);
  });

  it('restarts the whole logical Topic read instead of retrying only its timed-out HTTP call', async () => {
    const fetcher = vi
      .fn<Fetcher>()
      .mockResolvedValueOnce(new Response('{}'))
      .mockRejectedValueOnce(new RequestTimeoutError())
      .mockResolvedValueOnce(new Response('{}'))
      .mockResolvedValueOnce(new Response('{}'));
    let logicalAttempts = 0;
    const readTopic = async ({ fetcher: scopedFetcher, id, source }: Parameters<typeof getTopic>[0]) => {
      if (!scopedFetcher) throw new Error('missing Topic fetcher');
      logicalAttempts += 1;
      await scopedFetcher(`https://www.v2ex.com/api/topics/show.json?id=${id}`);
      await scopedFetcher(`https://www.v2ex.com/t/${id}`);
      return sampleTopicDetail(source, id);
    };
    forumMocks.getTopic.mockImplementationOnce(readTopic).mockImplementationOnce(readTopic);
    const gateway = createReadGateway({ fetcher });

    await expect(gateway.getTopic({ source: 'v2ex', id: '123' })).resolves.toMatchObject({ id: '123' });

    expect(logicalAttempts).toBe(2);
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
      'https://www.v2ex.com/api/topics/show.json?id=123',
      'https://www.v2ex.com/t/123',
      'https://www.v2ex.com/api/topics/show.json?id=123',
      'https://www.v2ex.com/t/123'
    ]);
    expect(fetcher.mock.calls.every(([, init]) => browserFetchIntentFromInit(init)?.owner === 'topic')).toBe(true);
    expect(recoverReadNetworkRuntime).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['none', [], false, true],
    ['foreground-read', ['foreground-read'], true, true],
    ['unsafe-only', ['unsafe'], false, false],
    ['read-then-unsafe', ['foreground-read', 'unsafe'], true, false],
    ['unsafe-then-read', ['unsafe', 'foreground-read'], true, false]
  ] as const)(
    'preserves dispatch evidence and recovery eligibility for %s',
    async (_name, requests, content, replayable) => {
      const recordedEvents = captureDiagnosticEvents();
      const timeout = new RequestTimeoutError();
      const fetcher = vi.fn<Fetcher>(async () => new Response('{}'));
      forumMocks.getFeed.mockImplementationOnce(async ({ fetcher: scopedFetcher }) => {
        for (const request of requests) {
          await scopedFetcher(
            'https://www.v2ex.com/?tab=all',
            request === 'unsafe' ? withBrowserFetchIntent({}, { owner: 'account', priority: 'background' }) : undefined
          );
        }
        throw timeout;
      });
      const gateway = createReadGateway({ fetcher });
      const result = gateway.getFeed({ source: 'v2ex' });

      if (content && replayable) await expect(result).resolves.toMatchObject({ items: [] });
      else await expect(result).rejects.toBe(timeout);

      expect(recoverReadNetworkRuntime).toHaveBeenCalledTimes(content && replayable ? 1 : 0);
      expect(forumMocks.getFeed).toHaveBeenCalledTimes(content && replayable ? 2 : 1);
      expect(recordedEvents).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            phase: 'guard',
            hasContentRequest: content,
            isReplayable: replayable,
            state: content && replayable ? 'recovery-qualified' : 'recovery-skipped'
          })
        ])
      );
    }
  );

  it('preserves the original timeout when runtime recovery fails before publication', async () => {
    const timeout = new RequestTimeoutError();
    const fetcher = vi.fn<Fetcher>().mockRejectedValueOnce(timeout);
    forumMocks.getFeed.mockImplementationOnce(feedFetcherMock());
    recoverReadNetworkRuntime.mockRejectedValueOnce(new Error('recovery failed'));
    const gateway = createReadGateway({ fetcher });

    await expect(gateway.getFeed({ source: 'v2ex' })).rejects.toBe(timeout);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each(['HTTP 500', '解析失败', '登录已失效'])('does not rebuild for an ordinary %s failure', async (message) => {
    const fetcher = vi.fn<Fetcher>().mockRejectedValueOnce(new Error(message));
    forumMocks.getFeed.mockImplementationOnce(feedFetcherMock());
    const gateway = createReadGateway({ fetcher });

    await expect(gateway.getFeed({ source: 'v2ex' })).rejects.toThrow(message);
    expect(recoverReadNetworkRuntime).not.toHaveBeenCalled();
  });

  it('does not rebuild after the current page aborts its timed-out read', async () => {
    const controller = new AbortController();
    const fetcher = vi.fn<Fetcher>().mockRejectedValueOnce(new RequestTimeoutError());
    forumMocks.getFeed.mockImplementationOnce(feedFetcherMock());
    const gateway = createReadGateway({ fetcher });

    const read = gateway.getFeed({ source: 'v2ex', signal: controller.signal });
    controller.abort();

    await expect(read).rejects.toBeInstanceOf(RequestTimeoutError);
    expect(recoverReadNetworkRuntime).not.toHaveBeenCalled();
  });

  it.each([
    ['write', 'write', 'https://www.v2ex.com/write-like-get'],
    ['background', 'account', 'https://www.v2ex.com/background-check']
  ] as const)(
    'does not rebuild or replay a %s-owned GET routed through the read boundary',
    async (priority, owner, url) => {
      const fetcher = vi.fn<Fetcher>().mockRejectedValueOnce(new RequestTimeoutError());
      forumMocks.getFeed.mockImplementationOnce(feedFetcherMock(url, withBrowserFetchIntent({}, { owner, priority })));
      const gateway = createReadGateway({ fetcher });

      await expect(gateway.getFeed({ source: 'v2ex' })).rejects.toBeInstanceOf(RequestTimeoutError);
      expect(recoverReadNetworkRuntime).not.toHaveBeenCalled();
      expect(fetcher).toHaveBeenCalledTimes(1);
    }
  );

  it('defers a caller-owned parse-empty terminal until controller apply and upgrades success to failure', async () => {
    const events = captureDiagnosticEvents();
    const trace = beginDiagnosticTrace('feed', 'load', { source: 'nodeseek' });
    const gateway = createReadGateway();
    forumMocks.getFeed.mockResolvedValueOnce(
      annotateSourceDiagnosticSummary(
        { ...EMPTY_FEED_PAGE },
        {
          parserVariant: 'embedded-list',
          candidateCount: 1,
          validCount: 0,
          droppedCount: 1,
          isExpectedEmpty: false
        }
      )
    );

    await gateway.getFeed({ source: 'nodeseek' }, { trace });
    expect(events.map((event) => event.phase)).not.toContain('finish');

    markDiagnosticStage(trace, 'apply', { itemCount: 0 });
    finishDiagnosticTrace(trace, 'success');

    expect(events.map(({ phase }) => phase)).toContain('apply');
    expect(events.filter(({ phase }) => phase === 'finish')).toEqual([
      expect.objectContaining({ outcome: 'failure', reason: 'parse_empty' })
    ]);
  });

  it('marks a Yaohuo topic trace partial when optional favorite state is unavailable', async () => {
    const recordedEvents = captureDiagnosticEvents();
    const trace = beginDiagnosticTrace('topic', 'open', { source: 'yaohuo' });
    const topic = sampleTopic('yaohuo', 'private-topic-id', {
      title: 'private title',
      author: 'private author',
      url: 'https://www.yaohuo.me/bbs-private-topic-id.html?sidyaohuo=private-query-marker'
    });
    const gateway = createReadGateway({ isSourceAuthenticated: (source) => source === 'yaohuo' });
    forumMocks.getTopic.mockResolvedValueOnce(
      annotateSourceDiagnosticSummary(
        { ...topic, contentHtml: '<p>private body</p>', replies: [] },
        {
          parserVariant: 'html-topic-with-replies',
          candidateCount: 1,
          validCount: 1,
          droppedCount: 0,
          partialErrorCount: 1,
          hasDegradation: true
        }
      )
    );

    await gateway.getTopic({ source: 'yaohuo', id: topic.id, topic }, { trace });
    markDiagnosticStage(trace, 'apply', { itemCount: 1 });
    finishDiagnosticTrace(trace, 'success');

    const serialized = JSON.stringify(recordedEvents);
    const parseStates = recordedEvents.filter(({ phase }) => phase === 'parse').map(({ state }) => state);
    const terminal = recordedEvents.filter(({ phase }) => phase === 'finish');
    expect(parseStates).toEqual(['source-parsed', 'content-plan-ready', undefined]);
    expect(terminal).toEqual([expect.objectContaining({ outcome: 'partial' })]);
    expect(serialized).not.toMatch(
      /private-topic-id|private title|private author|private body|yaohuo\.me|private-query-marker/
    );
  });

  it('records order, position kind, and resolved page without reply content', async () => {
    const events = captureDiagnosticEvents();
    forumMocks.getReplies.mockResolvedValueOnce({
      items: [{ author: 'private-author', floor: 45, contentHtml: '<p>private-body</p>', createdAt: '' }],
      currentPage: 5,
      currentOffset: 40,
      hasMore: false,
      nextPage: null
    });
    const gateway = createReadGateway();

    await gateway.getReplies({
      source: 'nodeseek',
      id: 'private-topic-id',
      order: 'newest',
      position: { kind: 'start' },
      replyCount: 45
    });

    expect(events.find(({ phase }) => phase === 'intent')).toMatchObject({
      replyOrder: 'newest',
      positionKind: 'start'
    });
    expect(events.find(({ resolvedPage }) => resolvedPage === 5)).toMatchObject({ phase: 'parse' });
    expect(JSON.stringify(events)).not.toMatch(/private-topic-id|private-author|private-body/);
  });

  it.each(['nodeseek', 'linuxdo', 'yaohuo'] as const)(
    'cancels a %s read when its session epoch changes before the response',
    async (source) => {
      let generation = 7;
      const response = Promise.withResolvers<{
        source: typeof source;
        id: string;
        username: string;
        displayName: string;
        url: string;
        topics: never[];
      }>();
      forumMocks.getUserDetails.mockReturnValueOnce(response.promise);
      const gateway = createReadGateway({ currentSessionEpoch: () => generation, isSourceAuthenticated: () => true });

      const read = gateway.getUserDetails({ source, id: '7' });
      await vi.waitFor(() => expect(forumMocks.getUserDetails).toHaveBeenCalledTimes(1));
      generation += 1;
      response.resolve({ source, id: '7', username: 'old-user', displayName: 'Old User', url: '', topics: [] });

      await expect(read).rejects.toThrow('请求已取消');
    }
  );

  it('does not commit parsed fallback evidence after the gateway read is superseded', async () => {
    let generation = 4;
    const parsed = Promise.withResolvers<void>();
    const finishAuxiliaryWork = Promise.withResolvers<void>();
    const recoverReadChannel = vi.fn(async () => undefined);
    const fetcher = vi.fn(forumReadEvidenceFetcher(recoverReadChannel));
    forumMocks.getFeed.mockImplementationOnce(async ({ fetcher: scopedFetcher }) => {
      const response = await scopedFetcher('https://www.nodeseek.com/');
      acceptForumReadResponse(response);
      parsed.resolve();
      await finishAuxiliaryWork.promise;
      return EMPTY_FEED_PAGE;
    });
    const gateway = signedInNodeSeek(fetcher, () => generation);
    const read = gateway.getFeed({ source: 'nodeseek' });
    await parsed.promise;

    generation += 1;
    finishAuxiliaryWork.resolve();

    await expect(read).rejects.toThrow('请求已取消');
    expect(recoverReadChannel).not.toHaveBeenCalled();
  });

  it('does not commit parsed fallback evidence after its AbortSignal is canceled', async () => {
    const controller = new AbortController();
    const parsed = Promise.withResolvers<void>();
    const finishAuxiliaryWork = Promise.withResolvers<void>();
    const recoverReadChannel = vi.fn(async () => undefined);
    const fetcher = vi.fn(forumReadEvidenceFetcher(recoverReadChannel));
    forumMocks.getFeed.mockImplementationOnce(async ({ fetcher: scopedFetcher }) => {
      const response = await scopedFetcher('https://www.nodeseek.com/', { signal: controller.signal });
      acceptForumReadResponse(response);
      parsed.resolve();
      await finishAuxiliaryWork.promise;
      return EMPTY_FEED_PAGE;
    });
    const gateway = createReadGateway({ fetcher, nodeSeekUserAgent: () => 'NodeSeek UA' });
    const read = gateway.getFeed({ source: 'nodeseek', signal: controller.signal });
    await parsed.promise;

    controller.abort();
    finishAuxiliaryWork.resolve();

    await expect(read).resolves.toMatchObject({ items: [] });
    expect(recoverReadChannel).not.toHaveBeenCalled();
  });

  it('discards a canceled LinuxDo account reading observation even when the adapter completed', async () => {
    const controller = new AbortController();
    const ready = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const reading = createDiscourseReadingRuntime({
      onVerificationRequired: () => undefined,
      queryClient: new QueryClient(),
      scope: () => 'reader',
      send: async () => undefined
    });
    const observe = vi.spyOn(reading, 'observe');
    forumMocks.getFeed.mockImplementationOnce(async () => {
      ready.resolve();
      await resume.promise;
      return EMPTY_FEED_PAGE;
    });
    const gateway = createReadGateway({
      reading,
      isSourceAuthenticated: (source) => source === 'linuxdo',
      nodeSeekUserAgent: () => 'fixture'
    });
    try {
      const read = gateway.getFeed({ source: 'linuxdo', signal: controller.signal });
      await ready.promise;
      controller.abort();
      resume.resolve();
      await expect(read).rejects.toBeInstanceOf(RequestCanceledError);
      expect(observe).not.toHaveBeenCalled();
    } finally {
      resume.resolve();
      reading.dispose();
    }
  });

  it('stops committing response evidence when eligibility changes between commits', async () => {
    let generation = 9;
    let requestOrdinal = 0;
    const firstCommit = vi.fn(async () => {
      generation += 1;
    });
    const secondCommit = vi.fn(async () => undefined);
    const fetcher = vi.fn(async (_input: string, init?: RequestInit) => {
      const response = new Response('{}');
      const ordinal = ++requestOrdinal;
      registerForumReadResponseEvidence(init, response, {
        commit: ordinal === 1 ? firstCommit : secondCommit,
        kind: 'fallback',
        ordinal,
        source: 'nodeseek'
      });
      return response;
    });
    forumMocks.getFeed.mockImplementationOnce(async ({ fetcher: scopedFetcher }) => {
      const first = await scopedFetcher('https://www.nodeseek.com/first');
      const second = await scopedFetcher('https://www.nodeseek.com/second');
      acceptForumReadResponse(first);
      acceptForumReadResponse(second);
      return EMPTY_FEED_PAGE;
    });
    const gateway = signedInNodeSeek(fetcher, () => generation);

    await expect(gateway.getFeed({ source: 'nodeseek' })).rejects.toThrow('请求已取消');
    expect(firstCommit).toHaveBeenCalledTimes(1);
    expect(secondCommit).not.toHaveBeenCalled();
  });

  it('bounds a single catalog including its accepted fallback evidence commit', async () => {
    vi.useFakeTimers();
    const finishCommit = Promise.withResolvers<void>();
    const commit = vi.fn(() => finishCommit.promise);
    const fetcher = vi.fn(forumReadEvidenceFetcher(commit));
    const controller = new AbortController();
    forumMocks.getCategories.mockImplementationOnce(async ({ fetcher: scopedFetcher, signal }) => {
      const response = await scopedFetcher('https://www.nodeseek.com/', { signal });
      acceptForumReadResponse(response);
      return { items: [], errors: {} };
    });
    const gateway = createReadGateway({ fetcher, nodeSeekUserAgent: () => 'saved' });
    let failure: unknown;
    const request = gateway.getCategories({ source: 'nodeseek', signal: controller.signal }).catch((error: unknown) => {
      failure = error;
    });
    try {
      await vi.advanceTimersByTimeAsync(4_999);
      expect(commit).toHaveBeenCalledTimes(1);
      expect(failure).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(failure).toMatchObject({ reason: 'aggregate_timeout' });
      expect(fetcher.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    } finally {
      controller.abort();
      finishCommit.resolve();
      await request;
      vi.useRealTimers();
    }
  });

  it.each([500, 3_000])('keeps a catalog rotation replay inside the original read budget: %dms', async (replayMs) => {
    vi.useFakeTimers();
    const beforeRequest = vi.fn(() => new Promise<void>((resolve) => setTimeout(resolve, 7_400)));
    const fetcher = vi
      .fn<Fetcher>()
      .mockImplementationOnce(async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 3_000));
        publishReadNetworkRuntimeRotation(currentReadNetworkRuntimeGeneration() + 1, 'v2ex');
        throw new RequestCanceledError();
      })
      .mockImplementationOnce(async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, replayMs));
        return new Response('{}');
      });
    const readCatalog = async ({ fetcher: scopedFetcher, signal }: { fetcher: Fetcher; signal: AbortSignal }) => {
      await scopedFetcher('https://www.v2ex.com/api/topics/latest.json', { signal });
      return { items: [], errors: {} };
    };
    forumMocks.getCategories.mockImplementationOnce(readCatalog).mockImplementationOnce(readCatalog);
    const gateway = createReadGateway({ fetcher, beforeRequest, nodeSeekUserAgent: () => 'saved' });
    const request = gateway.getCategories({ source: 'v2ex' }).catch((error: unknown) => error);
    try {
      await vi.advanceTimersByTimeAsync(replayMs === 500 ? 10_900 : 12_400);
      expect(await request).toMatchObject(
        replayMs === 500 ? { items: [], errors: {} } : { reason: 'aggregate_timeout' }
      );
      expect(beforeRequest).toHaveBeenCalledTimes(1);
      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(recoverReadNetworkRuntime).not.toHaveBeenCalled();
    } finally {
      await vi.advanceTimersByTimeAsync(3_000);
      await request;
      vi.useRealTimers();
    }
  });

  it.each([
    { reason: 'expired', kind: 'login-expired', message: '妖火登录已失效' },
    { reason: 'verification', kind: 'verification-required', message: '妖火需要完成访问验证' }
  ])('returns typed Yaohuo $kind without mutating session state', async ({ reason, kind, message }) => {
    const onSessionExpired = vi.fn();
    const requestAccountRecheck = vi.fn();
    const gateway = createReadGateway({
      isSourceAuthenticated: (source) => source === 'yaohuo',
      onSessionExpired,
      requestAccountRecheck
    });
    forumMocks.getUserDetails.mockRejectedValueOnce(
      Object.assign(new Error(message), {
        loginRequired: true,
        reason,
        source: 'yaohuo',
        ...(reason === 'verification' ? { verificationRequired: true } : {})
      })
    );

    await expect(gateway.getUserDetails({ source: 'yaohuo', id: '7' })).rejects.toMatchObject({ kind, message });
    expectNoCalls({ onSessionExpired, requestAccountRecheck });
  });

  it('expires the captured authenticated read epoch only for a raw HTTP 401', async () => {
    const onSessionExpired = vi.fn();
    const fetcher = vi
      .fn<Fetcher>()
      .mockResolvedValueOnce(new Response('<html>login</html>', { status: 401 }))
      .mockResolvedValueOnce(new Response('<html>forbidden</html>', { status: 403 }));
    const gateway = createReadGateway({
      fetcher,
      nodeSeekUserAgent: () => 'NodeSeek UA',
      onSessionExpired,
      readSessionRuntimeSnapshot: (source) =>
        runtime(source, {
          authenticated: true,
          identityKey: `${source}:42`,
          identityTrust: 'confirmed',
          sessionEpoch: 6
        })
    });
    forumMocks.getTopic.mockImplementationOnce(async ({ fetcher: request }) => {
      await request('https://www.nodeseek.com/post-1-1.html');
      throw new Error('unreachable');
    });

    await expect(gateway.getTopic({ source: 'nodeseek', id: '1' })).rejects.toMatchObject({
      kind: 'login-expired',
      reason: 'http-401'
    });
    expect(onSessionExpired).toHaveBeenCalledWith('nodeseek', 6);

    forumMocks.getTopic.mockImplementationOnce(async ({ fetcher: request, id, source }) => {
      await request('https://www.nodeseek.com/post-1-1.html');
      return sampleTopicDetail(source, id, { title: 'topic', author: 'alice' });
    });
    await expect(gateway.getTopic({ source: 'nodeseek', id: '1' })).resolves.toMatchObject({ id: '1' });
    expect(onSessionExpired).toHaveBeenCalledTimes(1);
  });

  it('cancels an expired Yaohuo read when a newer credential takes ownership', async () => {
    let generation = 7;
    const response = Promise.withResolvers<never>();
    const gateway = createReadGateway({ currentSessionEpoch: () => generation, isSourceAuthenticated: () => true });
    forumMocks.getUserDetails.mockReturnValueOnce(response.promise);

    const read = gateway.getUserDetails({ source: 'yaohuo', id: '7' });
    await vi.waitFor(() => expect(forumMocks.getUserDetails).toHaveBeenCalledTimes(1));
    generation += 1;
    response.reject(
      Object.assign(new Error('旧妖火登录已失效'), {
        loginRequired: true,
        reason: 'expired',
        source: 'yaohuo'
      })
    );

    await expect(read).rejects.toThrow('请求已取消');
  });
});
