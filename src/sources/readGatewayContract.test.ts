import { captureDiagnosticEvents } from '../../tests/helpers/diagnosticEvents';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient } from '@tanstack/react-query';
import { createDiscourseReadingRuntime } from '@/platform/query/discourseReadingRuntime';
import type {
  Category,
  DiscourseTagOption,
  DiscourseUserOption,
  FeedResponse,
  Reply,
  RepliesResponse,
  SearchResponse,
  Source,
  Topic,
  TopicDetail
} from '@/domain/forum/models';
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

const forumMocks = vi.hoisted(() => ({
  getCategories: vi.fn(),
  getCurrentUserIdentity: vi.fn(),
  getFeed: vi.fn(async (_options: { fetcher: Fetcher }): Promise<FeedResponse> => ({
    items: [],
    errors: {},
    hasMore: false,
    nextPage: null
  })),
  getReplies: vi.fn(async (): Promise<RepliesResponse> => ({ items: [], hasMore: false, nextPage: null })),
  getReply: vi.fn(async (): Promise<Reply> => ({ author: '', contentHtml: '', createdAt: '' })),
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
  searchTopics: vi.fn(
    async (_options: {
      source: Source | 'all';
      fetcher: Fetcher;
      fetcherForSource?: (source: Source) => Fetcher;
    }): Promise<SearchResponse> => ({
      items: [],
      errors: {},
      hasMore: false,
      nextPage: null
    })
  )
}));
const linuxDoMocks = vi.hoisted(() => ({
  getLinuxDoEmojiUrls: vi.fn(),
  searchLinuxDoSemantic: vi.fn(async () => ({ items: [], errors: {}, hasMore: false, nextPage: null })),
  searchLinuxDoTags: vi.fn(async (): Promise<DiscourseTagOption[]> => []),
  searchLinuxDoUsers: vi.fn(async (): Promise<DiscourseUserOption[]> => [])
}));
const nodeSeekMocks = vi.hoisted(() => ({
  resolveNodeSeekUser: vi.fn()
}));
const linuxDoLevelMocks = vi.hoisted(() => ({
  getLinuxDoLevelProfile: vi.fn()
}));
const readNetworkRuntimeMocks = vi.hoisted(() => ({
  generation: 0,
  sourceGenerations: new Map<Source, number>(),
  triggerSource: null as Source | null,
  recoverReadNetworkRuntime: vi.fn()
}));

vi.mock('expo-secure-store', () => ({
  deleteItemAsync: vi.fn(),
  getItemAsync: vi.fn(async () => null),
  setItemAsync: vi.fn()
}));
vi.mock('./feedRead', () => ({ ...forumMocks, getSourceCategories: forumMocks.getCategories }));
vi.mock('./searchRead', () => forumMocks);
vi.mock('./sourceRead', () => forumMocks);
vi.mock('@/sources/linuxdo/reader', () => ({
  getLinuxDoEmojiUrls: linuxDoMocks.getLinuxDoEmojiUrls,
  isExplicitlyUnseenLinuxDoTopic: () => false,
  linuxDoTopicRequiresReadingConfirmation: () => false
}));
vi.mock('@/sources/linuxdo/search', () => ({
  searchLinuxDoSemantic: linuxDoMocks.searchLinuxDoSemantic,
  searchLinuxDoTags: linuxDoMocks.searchLinuxDoTags,
  searchLinuxDoUsers: linuxDoMocks.searchLinuxDoUsers
}));
vi.mock('@/sources/nodeseek/reader', () => nodeSeekMocks);
vi.mock('@/sources/linuxdo/level', () => linuxDoLevelMocks);
vi.mock('@/sources/yaohuo/reader', () => ({
  checkYaohuoLoginDirect: vi.fn(),
  getYaohuoFeedDirect: vi.fn(),
  getYaohuoRepliesDirect: vi.fn(),
  getYaohuoTopicDirect: vi.fn(),
  searchYaohuoDirect: vi.fn()
}));
vi.mock('@/platform/network/networkProxy', () => ({
  recoverReadNetworkRuntime: readNetworkRuntimeMocks.recoverReadNetworkRuntime
}));
vi.mock('@/platform/network/readNetworkRuntime', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/platform/network/readNetworkRuntime')>()),
  currentReadNetworkRuntimeGeneration: (source?: Source) =>
    source ? (readNetworkRuntimeMocks.sourceGenerations.get(source) ?? 0) : readNetworkRuntimeMocks.generation,
  getReadNetworkRuntimeSnapshot: () => ({
    generation: readNetworkRuntimeMocks.generation,
    triggerSource: readNetworkRuntimeMocks.triggerSource
  })
}));

import { createReadGateway as createProductionReadGateway, getReplies, getTopic } from './readGateway';

function publishReadRotation(generation: number, source: Source) {
  readNetworkRuntimeMocks.generation = generation;
  readNetworkRuntimeMocks.triggerSource = source;
  readNetworkRuntimeMocks.sourceGenerations.set(source, generation);
}

type ReadGatewayTestDependencies = Omit<
  Parameters<typeof createProductionReadGateway>[0],
  'anonymousFetcher' | 'readSessionRuntimeSnapshot'
> & {
  anonymousFetcher?: Fetcher;
  currentSessionEpoch?: (source: SessionSource) => number;
  isSourceAuthenticated?: (source: SessionSource) => boolean;
  isSourceReadBlocked?: (source: SessionSource) => boolean;
  readSessionRuntimeSnapshot?: (source: SessionSource) => SessionRuntimeSnapshot;
};

function createReadGateway(dependencies: ReadGatewayTestDependencies) {
  const {
    currentSessionEpoch,
    isSourceAuthenticated,
    isSourceReadBlocked,
    readSessionRuntimeSnapshot,
    ...productionDependencies
  } = dependencies;
  return createProductionReadGateway({
    ...productionDependencies,
    anonymousFetcher: dependencies.anonymousFetcher || dependencies.fetcher,
    readSessionRuntimeSnapshot:
      readSessionRuntimeSnapshot ||
      ((source) => {
        const authenticated = isSourceAuthenticated?.(source) === true;
        const authSurfaceOpen = isSourceReadBlocked?.(source) === true;
        return {
          source,
          authenticated,
          authSurfaceOpen,
          identityKey: authenticated ? `${source}:authenticated` : `${source}:anonymous`,
          identityTrust: authenticated ? 'confirmed' : 'none',
          sessionEpoch: currentSessionEpoch?.(source) ?? 0,
          sourceEnabled: dependencies.getEnabledSources?.().includes(source) ?? true
        };
      })
  });
}

describe('source gateway read contract', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    readNetworkRuntimeMocks.generation = 7;
    readNetworkRuntimeMocks.triggerSource = null;
    readNetworkRuntimeMocks.sourceGenerations.clear();
    readNetworkRuntimeMocks.recoverReadNetworkRuntime.mockImplementation(async (source, expectedGeneration) => {
      publishReadRotation(Math.max(readNetworkRuntimeMocks.generation, expectedGeneration + 1), source);
      return {
        ok: true,
        rotated: true,
        previousGeneration: expectedGeneration,
        generation: readNetworkRuntimeMocks.generation,
        canceledQueued: 0,
        canceledRunning: 1
      };
    });
  });

  afterEach(() => {
    setDiagnosticWriter(null);
  });

  it('rejects a captured read for another site or operation even when the cache scopes match', async () => {
    const gateway = createReadGateway({ fetcher: vi.fn(), nodeSeekUserAgent: () => '' });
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
    return {
      source,
      authenticated: false,
      authSurfaceOpen: false,
      identityKey: `${source}:anonymous`,
      identityTrust: 'unknown',
      sessionEpoch: 2,
      sourceEnabled: true,
      ...overrides
    };
  }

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
      return {
        source,
        id,
        title: '公开主题',
        author: 'alice',
        url: 'https://linux.do/t/42',
        createdAt: '',
        replyCount: 0,
        contentHtml: '<p>public</p>',
        replies: []
      };
    });
    const gateway = createReadGateway({
      anonymousFetcher,
      fetcher: managedFetcher,
      nodeSeekUserAgent: () => 'NodeSeek UA',
      readSessionRuntimeSnapshot: (source: SessionRuntimeSnapshot['source']) =>
        runtime(source, {
          authenticated: true,
          authSurfaceOpen: true,
          identityKey: `${source}:authenticated`,
          identityTrust: 'confirmed'
        })
    });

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
    const gateway = createReadGateway({
      anonymousFetcher,
      fetcher: managedFetcher,
      nodeSeekUserAgent: () => 'NodeSeek UA',
      readSessionRuntimeSnapshot: (source: SessionRuntimeSnapshot['source']) =>
        runtime(source, {
          authenticated: true,
          authSurfaceOpen: true,
          identityKey: `${source}:authenticated`,
          identityTrust: 'confirmed'
        })
    });

    await expect(gateway.getCategories({ source: 'yaohuo' })).resolves.toMatchObject({
      items: [{ source: 'yaohuo', id: 'all', name: '全部' }]
    });
    await expect(gateway.getFeed({ source: 'yaohuo' })).rejects.toMatchObject({
      reason: 'identity-pending',
      source: 'yaohuo'
    });

    expect(forumMocks.getCategories).toHaveBeenCalledTimes(1);
    expect(forumMocks.getFeed).not.toHaveBeenCalled();
    expect(managedFetcher).not.toHaveBeenCalled();
    expect(anonymousFetcher).not.toHaveBeenCalled();
  });

  it('settles unknown strict reads as retryable identity-unavailable without transport', async () => {
    const managedFetcher = vi.fn<Fetcher>();
    const anonymousFetcher = vi.fn<Fetcher>();
    const gateway = createReadGateway({
      anonymousFetcher,
      fetcher: managedFetcher,
      nodeSeekUserAgent: () => 'NodeSeek UA',
      readSessionRuntimeSnapshot: (source: SessionRuntimeSnapshot['source']) =>
        runtime(source, { identityTrust: 'unknown' })
    });

    await expect(gateway.getFeed({ source: 'yaohuo' })).rejects.toMatchObject({
      reason: 'identity-unavailable',
      retryable: true,
      source: 'yaohuo'
    });
    expect(forumMocks.getFeed).not.toHaveBeenCalled();
    expect(managedFetcher).not.toHaveBeenCalled();
    expect(anonymousFetcher).not.toHaveBeenCalled();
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
      return {
        source,
        id,
        title: 'private',
        author: 'alice',
        url: '',
        createdAt: '',
        replyCount: 0,
        contentHtml: '',
        replies: []
      };
    });
    const gateway = createReadGateway({
      anonymousFetcher: vi.fn<Fetcher>(),
      fetcher: managedFetcher,
      nodeSeekUserAgent: () => 'NodeSeek UA',
      readSessionRuntimeSnapshot: () => snapshot
    });

    const read = gateway.getTopic({ source: 'linuxdo', id: '42' });
    await vi.waitFor(() => expect(managedFetcher).toHaveBeenCalledTimes(1));
    snapshot = { ...snapshot, authSurfaceOpen: true };
    response.resolve(new Response('private'));

    await expect(read).rejects.toThrow('请求已取消');
  });

  it('routes V2EX search through its explicit public read plan', async () => {
    const anonymousFetcher = vi.fn<Fetcher>(async () => new Response('{}'));
    const managedFetcher = vi.fn<Fetcher>(async () => new Response('{}'));
    forumMocks.searchTopics.mockImplementationOnce(async ({ fetcher }) => {
      await fetcher('https://www.sov2ex.com/api/search?q=read-plan', {
        credentials: 'include'
      });
      return { items: [], errors: {}, hasMore: false, nextPage: null };
    });
    const gateway = createReadGateway({
      anonymousFetcher,
      fetcher: managedFetcher,
      nodeSeekUserAgent: () => ''
    });

    await gateway.searchTopics({ source: 'v2ex', query: 'read-plan' }, { plan: gateway.getReadPlan('v2ex', 'search') });

    expect(anonymousFetcher).toHaveBeenCalledWith(
      'https://www.sov2ex.com/api/search?q=read-plan',
      expect.objectContaining({ credentials: 'omit' })
    );
    expect(managedFetcher).not.toHaveBeenCalled();
  });

  it('preserves a typed login action for anonymous Yaohuo remote reads', async () => {
    const managedFetcher = vi.fn<Fetcher>();
    const anonymousFetcher = vi.fn<Fetcher>();
    const gateway = createReadGateway({
      anonymousFetcher,
      fetcher: managedFetcher,
      nodeSeekUserAgent: () => '',
      readSessionRuntimeSnapshot: (source) => runtime(source, { identityTrust: 'none' })
    });

    await expect(gateway.getTopic({ source: 'yaohuo', id: '42' })).rejects.toMatchObject({
      kind: 'login-required',
      loginRequired: true,
      reason: 'login-required',
      source: 'yaohuo'
    });
    expect(forumMocks.getTopic).not.toHaveBeenCalled();
    expect(managedFetcher).not.toHaveBeenCalled();
    expect(anonymousFetcher).not.toHaveBeenCalled();
  });

  it('keeps public reads available while identity is pending', async () => {
    const blockedSources = new Set<Source>(['nodeseek']);
    const publicTopic: Topic = {
      source: 'v2ex',
      id: 'public',
      title: '公开主题',
      author: 'alice',
      url: 'https://www.v2ex.com/t/public',
      createdAt: '2026-07-24T00:00:00.000Z',
      replyCount: 0
    };
    const stalePrivateTopic: Topic = {
      ...publicTopic,
      source: 'nodeseek',
      id: 'stale-private',
      url: 'https://www.nodeseek.com/post-stale-private-1'
    };
    const publicCategory: Category = {
      source: 'v2ex',
      id: 'public',
      name: '公开分类'
    };
    const stalePrivateCategory: Category = {
      ...publicCategory,
      source: 'nodeseek',
      id: 'stale-private'
    };
    const pendingError = {
      nodeseek: {
        kind: 'ordinary' as const,
        message: 'NodeSeek 暂时不可用',
        retryable: true
      }
    };
    forumMocks.getFeed.mockResolvedValueOnce({
      items: [publicTopic, stalePrivateTopic],
      errors: pendingError,
      hasMore: false,
      nextPage: null
    });
    const gateway = createReadGateway({
      currentSessionEpoch: () => 7,
      fetcher: vi.fn(),
      isSourceAuthenticated: () => true,
      isSourceReadBlocked: (source) => blockedSources.has(source),
      nodeSeekUserAgent: () => 'NodeSeek UA'
    });

    await expect(gateway.getFeed({ source: 'nodeseek' })).resolves.toMatchObject({
      items: [publicTopic, stalePrivateTopic]
    });
    forumMocks.getFeed.mockResolvedValueOnce({
      items: [publicTopic, stalePrivateTopic],
      errors: pendingError,
      hasMore: false,
      nextPage: null
    });

    const aggregate = await gateway.getFeed({ source: 'all' });
    expect(aggregate.items).toEqual([publicTopic, stalePrivateTopic]);
    expect(aggregate.errors).toEqual(pendingError);
    expect(forumMocks.getFeed).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'all'
      })
    );

    forumMocks.getCategories.mockResolvedValueOnce({
      items: [publicCategory, stalePrivateCategory],
      errors: pendingError
    });
    await expect(gateway.getCategories({ source: 'all' })).resolves.toEqual({
      items: [publicCategory, stalePrivateCategory],
      errors: pendingError
    });
  });

  it('keeps anonymous forum search plans transportless', async () => {
    const managedFetcher = vi.fn<Fetcher>();
    const anonymousFetcher = vi.fn<Fetcher>();
    for (let request = 0; request < 2; request += 1) {
      forumMocks.searchTopics.mockImplementationOnce(async ({ fetcher, source }) => {
        await fetcher(`https://example.test/${source}`);
        return { items: [], errors: {}, hasMore: false, nextPage: null };
      });
    }
    const gateway = createReadGateway({
      anonymousFetcher,
      fetcher: managedFetcher,
      readSessionRuntimeSnapshot: (source) => runtime(source, { identityTrust: 'none' }),
      nodeSeekUserAgent: () => 'NodeSeek UA'
    });

    for (const source of ['linuxdo', 'nodeseek'] as const) {
      expect(gateway.getReadPlan(source, 'search')).toMatchObject({
        state: 'ready',
        lane: 'public',
        transport: 'none'
      });
      await expect(gateway.searchTopics({ source, query: 'anonymous' })).rejects.toThrow('本地读取不得发起网络请求');
    }

    expect(managedFetcher).not.toHaveBeenCalled();
    expect(anonymousFetcher).not.toHaveBeenCalled();
  });
  it('rejects disabled direct reads before credentials, user agent, adapter, or transport', async () => {
    const fetcher = vi.fn();
    const nodeSeekUserAgent = vi.fn(() => 'NodeSeek UA');
    const gateway = createReadGateway({
      fetcher,
      getEnabledSources: () => ['v2ex'] as const,
      nodeSeekUserAgent
    });

    for (const read of [
      () => gateway.getFeed({ source: 'nodeseek' }),
      () => gateway.getTopic({ source: 'nodeseek', id: '42' })
    ]) {
      await expect(read()).rejects.toMatchObject({ reason: 'source-disabled', source: 'nodeseek' });
    }

    expect(forumMocks.getFeed).not.toHaveBeenCalled();
    expect(forumMocks.getTopic).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
    expect(nodeSeekUserAgent).not.toHaveBeenCalled();
  });

  it('uses one enabled snapshot for an all-source read and returns an empty aggregate without credentials or transport', async () => {
    const fetcher = vi.fn();
    const nodeSeekUserAgent = vi.fn(() => 'NodeSeek UA');
    const enabledSources = ['v2ex', 'nodeseek'] as const;
    const gateway = createReadGateway({
      fetcher,
      getEnabledSources: () => enabledSources,
      nodeSeekUserAgent
    });

    await gateway.getFeed({ source: 'all' });

    expect(forumMocks.getFeed).toHaveBeenCalledWith(
      expect.objectContaining({ includedSources: ['nodeseek', 'v2ex'], source: 'all' })
    );

    forumMocks.getFeed.mockClear();
    nodeSeekUserAgent.mockClear();
    const emptyGateway = createReadGateway({
      fetcher,
      getEnabledSources: () => [] as const,
      nodeSeekUserAgent
    });

    await expect(emptyGateway.getFeed({ source: 'all' })).resolves.toEqual({
      errors: {},
      hasMore: false,
      items: [],
      nextPage: null
    });
    expect(forumMocks.getFeed).toHaveBeenCalledWith(expect.objectContaining({ includedSources: [], source: 'all' }));
    expect(fetcher).not.toHaveBeenCalled();
    expect(nodeSeekUserAgent).not.toHaveBeenCalled();
  });

  it('cancels an all-source read after its enabled set changes and does not commit later fallback evidence', async () => {
    let enabledSources: readonly Source[] = ['nodeseek'];
    const parsed = Promise.withResolvers<void>();
    const allowFetch = Promise.withResolvers<void>();
    const recoverReadChannel = vi.fn(async () => undefined);
    const fetcher = vi.fn(forumReadEvidenceFetcher(recoverReadChannel));
    forumMocks.getFeed.mockImplementationOnce(async ({ fetcher: scopedFetcher }) => {
      parsed.resolve();
      await allowFetch.promise;
      const response = await scopedFetcher('https://www.nodeseek.com/');
      acceptForumReadResponse(response);
      return { items: [], errors: {}, hasMore: false, nextPage: null };
    });
    const gateway = createReadGateway({
      fetcher,
      getEnabledSources: () => enabledSources,
      nodeSeekUserAgent: () => 'NodeSeek UA'
    });

    const read = gateway.getFeed({ source: 'all' });
    await parsed.promise;
    enabledSources = [];
    allowFetch.resolve();

    await expect(read).rejects.toThrow('请求已取消');
    expect(recoverReadChannel).not.toHaveBeenCalled();
  });

  it.each([
    ['continues when another source becomes enabled', ['nodeseek'], ['nodeseek', 'v2ex'], true],
    ['continues when another source becomes disabled', ['nodeseek', 'v2ex'], ['nodeseek'], true],
    ['cancels when the direct source becomes disabled', ['nodeseek', 'v2ex'], ['v2ex'], false]
  ] as const)('%s during an in-flight direct read', async (_behavior, initialSources, nextSources, remainsCurrent) => {
    let enabledSources: readonly Source[] = initialSources;
    const parsed = Promise.withResolvers<void>();
    const finishRead = Promise.withResolvers<void>();
    const recoverReadChannel = vi.fn(async () => undefined);
    const fetcher = vi.fn(forumReadEvidenceFetcher(recoverReadChannel));
    forumMocks.getFeed.mockImplementationOnce(async ({ fetcher: scopedFetcher }) => {
      const response = await scopedFetcher('https://www.nodeseek.com/');
      acceptForumReadResponse(response);
      parsed.resolve();
      await finishRead.promise;
      return { items: [], errors: {}, hasMore: false, nextPage: null };
    });
    const gateway = createReadGateway({
      fetcher,
      getEnabledSources: () => enabledSources,
      nodeSeekUserAgent: () => 'NodeSeek UA'
    });

    const read = gateway.getFeed({ source: 'nodeseek' });
    await parsed.promise;
    enabledSources = nextSources;
    finishRead.resolve();

    if (remainsCurrent) {
      await expect(read).resolves.toMatchObject({ items: [] });
      expect(recoverReadChannel).toHaveBeenCalledTimes(1);
    } else {
      await expect(read).rejects.toThrow('请求已取消');
      expect(recoverReadChannel).not.toHaveBeenCalled();
    }
  });

  it('rejects a stale all-source context before credentials, user agents, adapter, or transport', async () => {
    const fetcher = vi.fn();
    const isSourceAuthenticated = vi.fn(() => true);
    const linuxDoUserAgent = vi.fn(() => 'linux.do UA');
    const nodeSeekUserAgent = vi.fn(() => 'NodeSeek UA');
    const gateway = createReadGateway({
      fetcher,
      getEnabledSources: () => ['v2ex'] as const,
      isSourceAuthenticated,
      linuxDoUserAgent,
      nodeSeekUserAgent
    });

    const plan = aggregateForumReadPlan('feed', [resolveForumReadPlan('linuxdo', 'feed', true, runtime('linuxdo'))]);
    await expect(gateway.getFeed({ source: 'all' }, { plan })).rejects.toThrow('请求已取消');

    expect(isSourceAuthenticated).not.toHaveBeenCalled();
    expect(linuxDoUserAgent).not.toHaveBeenCalled();
    expect(nodeSeekUserAgent).not.toHaveBeenCalled();
    expect(forumMocks.getFeed).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('keeps a reordered all-source context current when its canonical set is unchanged', async () => {
    const gateway = createReadGateway({
      fetcher: vi.fn(),
      getEnabledSources: () => ['v2ex', 'nodeseek'] as const,
      nodeSeekUserAgent: () => 'NodeSeek UA'
    });

    const plan = aggregateForumReadPlan('feed', [
      gateway.getReadPlan('nodeseek', 'feed'),
      gateway.getReadPlan('v2ex', 'feed')
    ]);
    await expect(gateway.getFeed({ source: 'all' }, { plan })).resolves.toMatchObject({
      items: []
    });
    expect(forumMocks.getFeed).toHaveBeenCalledWith(expect.objectContaining({ includedSources: ['nodeseek', 'v2ex'] }));
  });

  it('terminates an owned disabled-source trace as blocked', async () => {
    const recordedEvents = captureDiagnosticEvents();
    const gateway = createReadGateway({
      fetcher: vi.fn(),
      getEnabledSources: () => ['v2ex'] as const,
      nodeSeekUserAgent: () => 'NodeSeek UA'
    });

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

  it('resolves a NodeSeek username through managed session transport', async () => {
    const signal = new AbortController().signal;
    const fetcher = vi.fn();
    nodeSeekMocks.resolveNodeSeekUser.mockResolvedValueOnce({
      source: 'nodeseek',
      id: '23042',
      username: 'lcy0828',
      displayName: 'lcy0828',
      url: 'https://www.nodeseek.com/space/23042'
    });
    const gateway = createReadGateway({
      currentSessionEpoch: () => 4,
      fetcher,
      isSourceAuthenticated: (source) => source === 'nodeseek',
      nodeSeekUserAgent: () => 'NodeSeek UA'
    });

    await expect(gateway.resolveNodeSeekUser({ username: 'lcy0828', signal })).resolves.toMatchObject({
      id: '23042',
      username: 'lcy0828'
    });
    expect(nodeSeekMocks.resolveNodeSeekUser).toHaveBeenCalledWith('lcy0828', {
      authenticated: true,
      fetcher: expect.any(Function),
      nodeSeekUserAgent: 'NodeSeek UA',
      signal
    });
  });

  it('blocks NodeSeek username resolution at the identity barrier', async () => {
    const gateway = createReadGateway({
      fetcher: vi.fn(),
      isSourceAuthenticated: () => true,
      isSourceReadBlocked: (source) => source === 'nodeseek',
      nodeSeekUserAgent: () => 'NodeSeek UA'
    });

    await expect(gateway.resolveNodeSeekUser({ username: 'alice' })).rejects.toThrow('登录状态暂时无法确认');
    expect(nodeSeekMocks.resolveNodeSeekUser).not.toHaveBeenCalled();
  });

  it('records safe diagnostics for NodeSeek username resolution', async () => {
    const recordedEvents = captureDiagnosticEvents();
    const privateUsername = 'private-resolver-user';
    const fetcher = vi.fn(
      async () =>
        new Response(JSON.stringify({ memberList: [privateUsername] }), {
          headers: { 'content-type': 'application/json' }
        })
    );
    nodeSeekMocks.resolveNodeSeekUser.mockImplementationOnce(async (username, options) => {
      await options.fetcher(`https://www.nodeseek.com/api/account/find/${encodeURIComponent(username)}`, {
        signal: options.signal
      });
      return {
        source: 'nodeseek',
        id: '7',
        username,
        url: 'https://www.nodeseek.com/space/7'
      };
    });
    const gateway = createReadGateway({
      fetcher,
      isSourceAuthenticated: () => true,
      nodeSeekUserAgent: () => 'NodeSeek UA'
    });

    await gateway.resolveNodeSeekUser({ username: privateUsername });

    const serialized = JSON.stringify(recordedEvents);
    expect(recordedEvents.map((event) => event.operation)).toEqual(expect.arrayContaining(['resolveUser']));
    expect(serialized).not.toMatch(/private-resolver-user|account\/find|memberList/i);
  });

  it('drops a resolved username from an old NodeSeek session epoch', async () => {
    let epoch = 4;
    const pending = Promise.withResolvers<{
      source: 'nodeseek';
      id: string;
      username: string;
      url: string;
    }>();
    nodeSeekMocks.resolveNodeSeekUser.mockReturnValueOnce(pending.promise);
    const gateway = createReadGateway({
      currentSessionEpoch: () => epoch,
      fetcher: vi.fn(),
      isSourceAuthenticated: () => true,
      nodeSeekUserAgent: () => 'NodeSeek UA'
    });

    const resolution = gateway.resolveNodeSeekUser({ username: 'alice' });
    await vi.waitFor(() => expect(nodeSeekMocks.resolveNodeSeekUser).toHaveBeenCalledTimes(1));
    epoch += 1;
    pending.resolve({
      source: 'nodeseek',
      id: '7',
      username: 'alice',
      url: 'https://www.nodeseek.com/space/7'
    });

    await expect(resolution).rejects.toThrow('请求已取消');
  });

  it('routes emoji reads through managed credentials, fetcher, diagnostics, and cancellation', async () => {
    const recordedEvents = captureDiagnosticEvents();
    const signal = new AbortController().signal;
    const fetcher = vi.fn(async () => new Response('{}'));
    linuxDoMocks.getLinuxDoEmojiUrls.mockImplementationOnce(async (options) => {
      await options.fetcher?.('https://linux.do/emojis.json', { signal: options.signal });
      return { heart: 'https://linux.do/heart.png' };
    });
    const gateway = createReadGateway({
      fetcher,
      isSourceAuthenticated: (source) => source === 'linuxdo',
      linuxDoUserAgent: () => 'LinuxDo UA',
      nodeSeekUserAgent: () => ''
    });

    await expect(gateway.getEmojiUrls({ source: 'linuxdo', signal })).resolves.toEqual({
      heart: 'https://linux.do/heart.png'
    });

    expect(linuxDoMocks.getLinuxDoEmojiUrls).toHaveBeenCalledWith(
      expect.objectContaining({
        linuxDoAccess: {
          authenticated: true,
          categoryCacheScope: 'authenticated:0',
          identityKey: 'linuxdo:authenticated',
          sessionEpoch: 0,
          userAgent: 'LinuxDo UA',
          onAccountFailure: expect.any(Function)
        },
        signal
      })
    );
    expect(fetcher).toHaveBeenCalledWith('https://linux.do/emojis.json', expect.objectContaining({ signal }));
    expect(recordedEvents.map((event) => event.operation)).toEqual(expect.arrayContaining(['getEmojiUrls']));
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
        nodeSeekUserAgent: () => '',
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
      fetcher: vi.fn(),
      isSourceAuthenticated: (source) => source === 'nodeseek',
      nodeSeekUserAgent: () => 'NodeSeek UA'
    });
    forumMocks.getFeed.mockResolvedValueOnce({
      items: [
        {
          source: 'nodeseek',
          id: 'private-topic-id',
          title: 'private title',
          author: 'private author',
          url: 'https://www.nodeseek.com/private-topic-id',
          createdAt: '2026-07-10T00:00:00.000Z',
          replyCount: 0
        }
      ],
      errors: { linuxdo: { kind: 'ordinary', message: 'private upstream message' } },
      hasMore: true,
      nextPage: 2
    });

    await gateway.getFeed({ source: 'nodeseek' });

    const serialized = JSON.stringify(events);
    expect(events.map(({ phase }) => phase)).toEqual(['intent', 'credential', 'transport', 'parse', 'finish']);
    expect(events.at(-2)).toMatchObject({
      phase: 'parse',
      itemCount: 1,
      partialErrorCount: 1,
      hasMore: true
    });
    expect(events.at(-1)).toMatchObject({ phase: 'finish', outcome: 'partial' });
    expect(events.find(({ phase }) => phase === 'transport')).toMatchObject({ channel: 'direct', state: 'start' });
    expect(forumMocks.getFeed).toHaveBeenCalledWith(
      expect.objectContaining({
        nodeSeekAuthenticated: true,
        nodeSeekUserAgent: 'NodeSeek UA'
      })
    );
    expect(new Set(events.map(({ traceId }) => traceId))).toHaveProperty('size', 1);
    expect(serialized).not.toContain('private-topic-id');
    expect(serialized).not.toContain('private upstream message');
  });

  it('records LinuxDo credential presence without exposing credential contents', async () => {
    const events = captureDiagnosticEvents();
    const gateway = createReadGateway({
      fetcher: vi.fn(),
      isSourceAuthenticated: (source) => source === 'linuxdo',
      linuxDoUserAgent: () => 'LinuxDo UA',
      nodeSeekUserAgent: () => ''
    });

    await gateway.searchTagOptions({ source: 'linuxdo' });

    expect(events.find(({ phase }) => phase === 'credential')).toMatchObject({
      source: 'linuxdo',
      hasCredential: true
    });
    expect(JSON.stringify(events)).not.toMatch(/cookie|token|LinuxDo UA/i);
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
        getEnabledSources: () => (enabled ? ['linuxdo'] : []),
        fetcher: vi.fn(),
        readSessionRuntimeSnapshot: (source) => ({
          source,
          authenticated: true,
          authSurfaceOpen: false,
          identityKey: `${source}:${username}`,
          identityTrust: 'confirmed',
          sessionEpoch: generation,
          sourceEnabled: enabled
        }),
        linuxDoUserAgent: () => 'safe-agent',
        nodeSeekUserAgent: () => ''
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

  it('does not probe credentials before a public all-source read', async () => {
    const recordedEvents = captureDiagnosticEvents();
    const gateway = createReadGateway({
      fetcher: vi.fn(),
      nodeSeekUserAgent: () => ''
    });

    await expect(gateway.getFeed({ source: 'all' })).resolves.toMatchObject({
      items: expect.any(Array),
      errors: expect.any(Object)
    });

    expect(forumMocks.getFeed).toHaveBeenCalledWith(expect.objectContaining({ source: 'all' }));
    expect(recordedEvents.find(({ phase, source }) => phase === 'credential' && source === 'all')).toMatchObject({
      source: 'all',
      hasCredential: false,
      isCredentialKnown: false
    });
  });

  it('skips LinuxDo credentials on its public read lane', async () => {
    const visibleTopic: Topic = {
      source: 'v2ex',
      id: 'visible-topic',
      title: '仍可读取的公开主题',
      author: 'alice',
      url: 'https://www.v2ex.com/t/visible-topic',
      createdAt: '2026-07-19T00:00:00.000Z',
      replyCount: 0
    };
    const unauthoritativeTopic: Topic = {
      source: 'nodeseek',
      id: 'anonymous-topic',
      title: '凭据失败后匿名读取到的主题',
      author: 'bob',
      url: 'https://www.nodeseek.com/post-anonymous-topic-1',
      createdAt: '2026-07-19T00:01:00.000Z',
      replyCount: 0
    };
    forumMocks.getFeed.mockResolvedValueOnce({
      items: [visibleTopic, unauthoritativeTopic],
      errors: {},
      hasMore: false,
      nextPage: null
    });
    const gateway = createReadGateway({
      fetcher: vi.fn(),
      nodeSeekUserAgent: () => ''
    });

    await expect(gateway.getFeed({ source: 'all' })).resolves.toMatchObject({
      items: [visibleTopic, unauthoritativeTopic],
      errors: {}
    });
    expect(forumMocks.getFeed).toHaveBeenCalledWith(expect.not.objectContaining({ unavailableSources: ['linuxdo'] }));
    await expect(gateway.getFeed({ source: 'nodeseek' })).resolves.toBeDefined();
    await expect(gateway.getFeed({ source: 'linuxdo' })).resolves.toBeDefined();
  });

  it('adds gateway stages without finishing a caller-owned trace', async () => {
    const recordedEvents = captureDiagnosticEvents();
    const trace = beginDiagnosticTrace('feed', 'refresh', { source: 'v2ex' });
    const gateway = createReadGateway({
      fetcher: vi.fn(),
      nodeSeekUserAgent: () => ''
    });

    await gateway.getFeed({ source: 'v2ex' }, { trace });

    expect(recordedEvents.map((event) => event.phase)).toEqual(['intent', 'credential', 'transport', 'parse']);
    finishDiagnosticTrace(trace, 'success');
    expect(recordedEvents.map((event) => event.phase).filter((phase) => phase === 'finish')).toHaveLength(1);
  });

  it('rebuilds the shared read runtime and settles a V2EX feed after one direct timeout', async () => {
    const events = captureDiagnosticEvents();
    const fetcher = vi
      .fn<Fetcher>()
      .mockRejectedValueOnce(new RequestTimeoutError())
      .mockResolvedValueOnce(new Response('{}'));
    const readFeed = async ({ fetcher: scopedFetcher }: { fetcher: Fetcher }) => {
      await scopedFetcher('https://www.v2ex.com/?tab=all');
      return { items: [], errors: {}, hasMore: false, nextPage: null };
    };
    forumMocks.getFeed.mockImplementationOnce(readFeed).mockImplementationOnce(readFeed);
    const gateway = createReadGateway({ fetcher, nodeSeekUserAgent: () => '' });

    await expect(gateway.getFeed({ source: 'v2ex' })).resolves.toMatchObject({ items: [], errors: {} });

    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(readNetworkRuntimeMocks.recoverReadNetworkRuntime).toHaveBeenCalledWith(
      'v2ex',
      7,
      expect.objectContaining({ trace: expect.any(Object) })
    );
    expect(browserFetchIntentFromInit(fetcher.mock.calls[0]?.[1])).toEqual({ owner: 'feed', priority: 'foreground' });
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          operation: 'rotate-read-runtime',
          phase: 'intent',
          source: 'v2ex',
          generation: 7,
          reason: 'timeout'
        }),
        expect.objectContaining({
          phase: 'transport',
          source: 'v2ex',
          state: 'retry',
          generation: 8,
          reason: 'timeout',
          retryCount: 1
        })
      ])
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
          publishReadRotation(8, 'v2ex');
          if (laterRotation) publishReadRotation(9, 'linuxdo');
          throw cancellation();
        })
        .mockResolvedValueOnce(new Response('{}'));
      const readFeed = async ({ fetcher: scopedFetcher }: { fetcher: Fetcher }) => {
        await fetchWithTimeout('https://www.v2ex.com/?tab=all', {}, { fetcher: scopedFetcher });
        return { items: [], errors: {}, hasMore: false, nextPage: null };
      };
      forumMocks.getFeed.mockImplementationOnce(readFeed).mockImplementationOnce(readFeed);
      const gateway = createReadGateway({ fetcher, nodeSeekUserAgent: () => '' });

      await expect(gateway.getFeed({ source: 'v2ex' })).resolves.toMatchObject({ items: [], errors: {} });

      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(readNetworkRuntimeMocks.recoverReadNetworkRuntime).not.toHaveBeenCalled();
    }
  );

  it('stops waiting on an account recheck when a LinuxDo read is canceled', async () => {
    const recheck = Promise.withResolvers<boolean>();
    const requestAccountRecheck = vi.fn(() => recheck.promise);
    const fetcher = vi.fn(async () => new Response('unauthorized', { status: 401 }));
    forumMocks.getFeed.mockImplementationOnce(async ({ fetcher: transport }) => {
      await transport('https://linux.do/latest.json');
      return { items: [], errors: {}, hasMore: false, nextPage: null };
    });
    const gateway = createReadGateway({
      fetcher,
      nodeSeekUserAgent: () => 'saved',
      linuxDoUserAgent: () => 'saved',
      isSourceAuthenticated: () => true,
      requestAccountRecheck
    });
    const controller = new AbortController();
    const read = gateway.getFeed({ source: 'linuxdo', signal: controller.signal });
    let canceled = false;
    void read.catch(() => {
      canceled = true;
    });
    try {
      await vi.waitFor(() => expect(requestAccountRecheck).toHaveBeenCalledOnce());
      controller.abort();
      await vi.waitFor(() => expect(canceled).toBe(true), { timeout: 200 });
      expect(fetcher).toHaveBeenCalledOnce();
    } finally {
      recheck.resolve(true);
      await read.catch(() => undefined);
    }
  });

  it('does not replay a cancellation caused by another source rotation', async () => {
    const fetcher = vi.fn<Fetcher>().mockImplementationOnce(async () => {
      publishReadRotation(8, 'linuxdo');
      throw new RequestCanceledError();
    });
    forumMocks.getFeed.mockImplementationOnce(async ({ fetcher: scopedFetcher }) => {
      await scopedFetcher('https://www.v2ex.com/?tab=all');
      return { items: [], errors: {}, hasMore: false, nextPage: null };
    });
    const gateway = createReadGateway({ fetcher, nodeSeekUserAgent: () => '' });

    await expect(gateway.getFeed({ source: 'v2ex' })).rejects.toBeInstanceOf(RequestCanceledError);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(readNetworkRuntimeMocks.recoverReadNetworkRuntime).not.toHaveBeenCalled();
  });

  it.each([403, 429, 200])(
    'does not replay a completed business response after a same-site rotation (%s)',
    async (status) => {
      const fetcher = vi.fn<Fetcher>(async () => {
        publishReadRotation(8, 'v2ex');
        return new Response('fixture', { status });
      });
      const read = async ({ fetcher: scoped }: { fetcher: Fetcher }) => {
        const response = await scoped('https://www.v2ex.com/?tab=all');
        throw new Error(response.ok ? 'invalid listing' : `HTTP ${response.status}`);
      };
      forumMocks.getFeed.mockImplementationOnce(read);
      const gateway = createReadGateway({ fetcher, nodeSeekUserAgent: () => '' });
      await expect(gateway.getFeed({ source: 'v2ex' })).rejects.toThrow(
        status === 200 ? 'invalid listing' : `HTTP ${status}`
      );
      expect(fetcher).toHaveBeenCalledTimes(1);
    }
  );

  it('reuses the shared runtime recovery for one Yaohuo feed timeout', async () => {
    const fetcher = vi
      .fn<Fetcher>()
      .mockRejectedValueOnce(new RequestTimeoutError())
      .mockResolvedValueOnce(new Response('{}'));
    const readFeed = async ({ fetcher: scopedFetcher }: { fetcher: Fetcher }) => {
      await scopedFetcher('https://www.yaohuo.me/bbs/book_list.aspx');
      return { items: [], errors: {}, hasMore: false, nextPage: null };
    };
    forumMocks.getFeed.mockImplementationOnce(readFeed).mockImplementationOnce(readFeed);
    const gateway = createReadGateway({
      fetcher,
      isSourceAuthenticated: (source) => source === 'yaohuo',
      nodeSeekUserAgent: () => ''
    });

    await expect(gateway.getFeed({ source: 'yaohuo' })).resolves.toMatchObject({ items: [], errors: {} });

    expect(readNetworkRuntimeMocks.recoverReadNetworkRuntime).toHaveBeenCalledWith(
      'yaohuo',
      7,
      expect.objectContaining({ trace: expect.any(Object) })
    );
    expect(fetcher.mock.calls.every(([, init]) => browserFetchIntentFromInit(init)?.owner === 'feed')).toBe(true);
  });

  it('stops after one recovery when the replay also times out', async () => {
    const fetcher = vi
      .fn<Fetcher>()
      .mockRejectedValueOnce(new RequestTimeoutError())
      .mockRejectedValueOnce(new RequestTimeoutError());
    const readFeed = async ({ fetcher: scopedFetcher }: { fetcher: Fetcher }) => {
      await scopedFetcher('https://www.v2ex.com/?tab=all');
      return { items: [], errors: {}, hasMore: false, nextPage: null };
    };
    forumMocks.getFeed.mockImplementationOnce(readFeed).mockImplementationOnce(readFeed);
    const gateway = createReadGateway({ fetcher, nodeSeekUserAgent: () => '' });

    await expect(gateway.getFeed({ source: 'v2ex' })).rejects.toBeInstanceOf(RequestTimeoutError);

    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(readNetworkRuntimeMocks.recoverReadNetworkRuntime).toHaveBeenCalledTimes(1);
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
      return {
        source,
        id,
        title: '',
        author: '',
        url: '',
        createdAt: '',
        replyCount: 0,
        contentHtml: '',
        replies: []
      };
    };
    forumMocks.getTopic.mockImplementationOnce(readTopic).mockImplementationOnce(readTopic);
    const gateway = createReadGateway({ fetcher, nodeSeekUserAgent: () => '' });

    await expect(gateway.getTopic({ source: 'v2ex', id: '123' })).resolves.toMatchObject({ id: '123' });

    expect(logicalAttempts).toBe(2);
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
      'https://www.v2ex.com/api/topics/show.json?id=123',
      'https://www.v2ex.com/t/123',
      'https://www.v2ex.com/api/topics/show.json?id=123',
      'https://www.v2ex.com/t/123'
    ]);
    expect(fetcher.mock.calls.every(([, init]) => browserFetchIntentFromInit(init)?.owner === 'topic')).toBe(true);
    expect(readNetworkRuntimeMocks.recoverReadNetworkRuntime).toHaveBeenCalledTimes(1);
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
      const gateway = createReadGateway({ fetcher, nodeSeekUserAgent: () => '' });
      const result = gateway.getFeed({ source: 'v2ex' });

      if (content && replayable) await expect(result).resolves.toMatchObject({ items: [] });
      else await expect(result).rejects.toBe(timeout);

      expect(readNetworkRuntimeMocks.recoverReadNetworkRuntime).toHaveBeenCalledTimes(content && replayable ? 1 : 0);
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
    forumMocks.getFeed.mockImplementationOnce(async ({ fetcher: scopedFetcher }) => {
      await scopedFetcher('https://www.v2ex.com/?tab=all');
      return { items: [], errors: {}, hasMore: false, nextPage: null };
    });
    readNetworkRuntimeMocks.recoverReadNetworkRuntime.mockRejectedValueOnce(new Error('recovery failed'));
    const gateway = createReadGateway({ fetcher, nodeSeekUserAgent: () => '' });

    await expect(gateway.getFeed({ source: 'v2ex' })).rejects.toBe(timeout);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each(['HTTP 500', '解析失败', '登录已失效'])('does not rebuild for an ordinary %s failure', async (message) => {
    const fetcher = vi.fn<Fetcher>().mockRejectedValueOnce(new Error(message));
    forumMocks.getFeed.mockImplementationOnce(async ({ fetcher: scopedFetcher }) => {
      await scopedFetcher('https://www.v2ex.com/?tab=all');
      return { items: [], errors: {}, hasMore: false, nextPage: null };
    });
    const gateway = createReadGateway({ fetcher, nodeSeekUserAgent: () => '' });

    await expect(gateway.getFeed({ source: 'v2ex' })).rejects.toThrow(message);
    expect(readNetworkRuntimeMocks.recoverReadNetworkRuntime).not.toHaveBeenCalled();
  });

  it('does not rebuild after the current page aborts its timed-out read', async () => {
    const controller = new AbortController();
    const fetcher = vi.fn<Fetcher>().mockRejectedValueOnce(new RequestTimeoutError());
    forumMocks.getFeed.mockImplementationOnce(async ({ fetcher: scopedFetcher }) => {
      await scopedFetcher('https://www.v2ex.com/?tab=all');
      return { items: [], errors: {}, hasMore: false, nextPage: null };
    });
    const gateway = createReadGateway({ fetcher, nodeSeekUserAgent: () => '' });

    const read = gateway.getFeed({ source: 'v2ex', signal: controller.signal });
    controller.abort();

    await expect(read).rejects.toBeInstanceOf(RequestTimeoutError);
    expect(readNetworkRuntimeMocks.recoverReadNetworkRuntime).not.toHaveBeenCalled();
  });

  it('does not rebuild or replay a write-owned GET routed through the read boundary', async () => {
    const fetcher = vi.fn<Fetcher>().mockRejectedValueOnce(new RequestTimeoutError());
    forumMocks.getFeed.mockImplementationOnce(async ({ fetcher: scopedFetcher }) => {
      await scopedFetcher(
        'https://www.v2ex.com/write-like-get',
        withBrowserFetchIntent({}, { owner: 'write', priority: 'write' })
      );
      return { items: [], errors: {}, hasMore: false, nextPage: null };
    });
    const gateway = createReadGateway({ fetcher, nodeSeekUserAgent: () => '' });

    await expect(gateway.getFeed({ source: 'v2ex' })).rejects.toBeInstanceOf(RequestTimeoutError);
    expect(readNetworkRuntimeMocks.recoverReadNetworkRuntime).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('does not rebuild or replay a background-owned GET routed through the read boundary', async () => {
    const fetcher = vi.fn<Fetcher>().mockRejectedValueOnce(new RequestTimeoutError());
    forumMocks.getFeed.mockImplementationOnce(async ({ fetcher: scopedFetcher }) => {
      await scopedFetcher(
        'https://www.v2ex.com/background-check',
        withBrowserFetchIntent({}, { owner: 'account', priority: 'background' })
      );
      return { items: [], errors: {}, hasMore: false, nextPage: null };
    });
    const gateway = createReadGateway({ fetcher, nodeSeekUserAgent: () => '' });

    await expect(gateway.getFeed({ source: 'v2ex' })).rejects.toBeInstanceOf(RequestTimeoutError);
    expect(readNetworkRuntimeMocks.recoverReadNetworkRuntime).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each(['nodeseek', 'linuxdo'] as const)('leaves %s recovery behind its parsed WebView evidence', async (source) => {
    forumMocks.getFeed.mockRejectedValueOnce(new RequestTimeoutError());
    const gateway = createReadGateway({ fetcher: vi.fn(), nodeSeekUserAgent: () => '' });

    await expect(gateway.getFeed({ source })).rejects.toBeInstanceOf(RequestTimeoutError);
    expect(readNetworkRuntimeMocks.recoverReadNetworkRuntime).not.toHaveBeenCalled();
  });

  it('does not treat the all-source aggregate timeout as runtime damage', async () => {
    forumMocks.getFeed.mockRejectedValueOnce(new RequestTimeoutError());
    const gateway = createReadGateway({ fetcher: vi.fn(), nodeSeekUserAgent: () => '' });

    await expect(gateway.getFeed({ source: 'all' })).rejects.toBeInstanceOf(RequestTimeoutError);
    expect(readNetworkRuntimeMocks.recoverReadNetworkRuntime).not.toHaveBeenCalled();
  });

  it('classifies an unexpected HTTP-success parse-empty adapter result as a failure', async () => {
    const events = captureDiagnosticEvents();
    const gateway = createReadGateway({
      fetcher: vi.fn(),
      nodeSeekUserAgent: () => ''
    });
    forumMocks.getFeed.mockResolvedValueOnce(
      annotateSourceDiagnosticSummary(
        {
          items: [],
          errors: {},
          hasMore: false,
          nextPage: null
        },
        {
          parserVariant: 'rendered-list',
          candidateCount: 2,
          validCount: 0,
          droppedCount: 2,
          isExpectedEmpty: false
        }
      )
    );

    await gateway.getFeed({ source: 'nodeseek' });

    expect(events.at(-2)).toMatchObject({
      phase: 'parse',
      parserVariant: 'rendered-list',
      candidateCount: 2,
      validCount: 0,
      droppedCount: 2,
      isParseEmpty: true
    });
    expect(events.at(-1)).toMatchObject({ phase: 'finish', outcome: 'failure', reason: 'parse_empty' });
  });

  it('does not report a legal empty search page as parse-empty', async () => {
    const events = captureDiagnosticEvents();
    const gateway = createReadGateway({
      fetcher: vi.fn(),
      nodeSeekUserAgent: () => ''
    });
    forumMocks.searchTopics.mockResolvedValueOnce(
      annotateSourceDiagnosticSummary(
        {
          items: [],
          errors: {},
          hasMore: false,
          nextPage: null
        },
        {
          parserVariant: 'sov2ex-search',
          candidateCount: 0,
          validCount: 0,
          droppedCount: 0,
          isExpectedEmpty: true
        }
      )
    );

    await gateway.searchTopics({ source: 'v2ex', query: 'no-result' });

    const parse = events.at(-2);
    expect(parse).toMatchObject({ phase: 'parse', isExpectedEmpty: true });
    expect(parse).not.toHaveProperty('isParseEmpty', true);
    expect(events.at(-1)).toMatchObject({ phase: 'finish', outcome: 'success' });
  });

  it('defers a caller-owned parse-empty terminal until controller apply and upgrades success to failure', async () => {
    const events = captureDiagnosticEvents();
    const trace = beginDiagnosticTrace('feed', 'load', { source: 'nodeseek' });
    const gateway = createReadGateway({
      fetcher: vi.fn(),
      nodeSeekUserAgent: () => ''
    });
    forumMocks.getFeed.mockResolvedValueOnce(
      annotateSourceDiagnosticSummary(
        {
          items: [],
          errors: {},
          hasMore: false,
          nextPage: null
        },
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

  it('upgrades a caller-owned successful valid result with adapter degradation to partial', async () => {
    const recordedEvents = captureDiagnosticEvents();
    const trace = beginDiagnosticTrace('user', 'open', { source: 'v2ex' });
    const gateway = createReadGateway({
      fetcher: vi.fn(),
      nodeSeekUserAgent: () => ''
    });
    forumMocks.getUserDetails.mockResolvedValueOnce(
      annotateSourceDiagnosticSummary(
        {
          source: 'v2ex',
          id: 'user',
          username: 'user',
          displayName: 'user',
          url: '',
          topics: []
        },
        {
          parserVariant: 'api-user',
          candidateCount: 1,
          validCount: 1,
          droppedCount: 0,
          partialErrorCount: 1,
          hasDegradation: true
        }
      )
    );

    await gateway.getUserDetails({ source: 'v2ex', id: 'user' }, { trace });
    markDiagnosticStage(trace, 'apply', { itemCount: 1 });
    finishDiagnosticTrace(trace, 'success');

    const terminal = recordedEvents.filter(({ phase }) => phase === 'finish');
    expect(terminal).toEqual([expect.objectContaining({ outcome: 'partial' })]);
  });

  it('marks a Yaohuo topic trace partial when optional favorite state is unavailable', async () => {
    const recordedEvents = captureDiagnosticEvents();
    const trace = beginDiagnosticTrace('topic', 'open', { source: 'yaohuo' });
    const topic: Topic = {
      source: 'yaohuo',
      id: 'private-topic-id',
      title: 'private title',
      author: 'private author',
      url: 'https://www.yaohuo.me/bbs-private-topic-id.html',
      createdAt: '',
      replyCount: 0
    };
    const gateway = createReadGateway({
      fetcher: vi.fn(),
      isSourceAuthenticated: (source) => source === 'yaohuo',
      nodeSeekUserAgent: () => ''
    });
    forumMocks.getTopic.mockResolvedValueOnce(
      annotateSourceDiagnosticSummary(
        {
          ...topic,
          contentHtml: '<p>private body</p>',
          replies: []
        },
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
      /private-topic-id|private title|private author|private body|yaohuo\.me|sidyaohuo=secret/
    );
  });

  it.each<Source>(['v2ex', 'linuxdo', 'nodeseek', 'yaohuo'])(
    'keeps all five reads behind the gateway for %s',
    async (source) => {
      const gateway = createReadGateway({
        fetcher: vi.fn(),
        isSourceAuthenticated: () => true,
        nodeSeekUserAgent: () => ''
      });
      await gateway.getFeed({ source });
      await gateway.searchTopics({ source, query: 'codex' });
      await gateway.getTopic({ source, id: 'topic-1' });
      await gateway.getReplies({ source, id: 'topic-1', order: 'oldest', position: { kind: 'start' } });
      await gateway.getUserDetails({ source, id: 'user-1' });

      expect(forumMocks.getFeed).toHaveBeenCalledWith(expect.objectContaining({ source }));
      expect(forumMocks.searchTopics).toHaveBeenCalledWith(expect.objectContaining({ source, query: 'codex' }));
      expect(forumMocks.getTopic).toHaveBeenCalledWith(expect.objectContaining({ source, id: 'topic-1' }));
      expect(forumMocks.getReplies).toHaveBeenCalledWith(
        expect.objectContaining({ source, id: 'topic-1', order: 'oldest', position: { kind: 'start' } })
      );
      expect(forumMocks.getUserDetails).toHaveBeenCalledWith(expect.objectContaining({ source, id: 'user-1' }));
    }
  );

  it('records order, position kind, and resolved page without reply content', async () => {
    const events = captureDiagnosticEvents();
    forumMocks.getReplies.mockResolvedValueOnce({
      items: [{ author: 'private-author', floor: 45, contentHtml: '<p>private-body</p>', createdAt: '' }],
      currentPage: 5,
      currentOffset: 40,
      hasMore: false,
      nextPage: null
    });
    const gateway = createReadGateway({ fetcher: vi.fn(), nodeSeekUserAgent: () => '' });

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

  it('preserves the confirmed-auth decision through the managed gateway', async () => {
    const gateway = createReadGateway({
      fetcher: vi.fn(),
      isSourceAuthenticated: (source) => source === 'linuxdo',
      linuxDoUserAgent: () => 'linux.do UA',
      nodeSeekUserAgent: () => ''
    });

    await gateway.searchTopics({
      source: 'linuxdo',
      query: 'codex'
    });

    expect(forumMocks.searchTopics).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'linuxdo',
        query: 'codex',
        discourseAuth: {
          authenticated: true,
          categoryCacheScope: 'authenticated:0',
          identityKey: 'linuxdo:authenticated',
          sessionEpoch: 0,
          userAgent: 'linux.do UA',
          onAccountFailure: expect.any(Function)
        }
      })
    );
  });

  it('keeps linux.do search candidates and AI reads behind the managed gateway', async () => {
    const recordedEvents = captureDiagnosticEvents();
    const fetcher = vi.fn();
    const gateway = createReadGateway({
      fetcher,
      isSourceAuthenticated: (source) => source === 'linuxdo',
      nodeSeekUserAgent: () => ''
    });
    const tagTrace = beginDiagnosticTrace('search', 'searchTagOptions', { source: 'linuxdo' });
    linuxDoMocks.searchLinuxDoTags.mockResolvedValueOnce([{ name: '人工智能' }]);

    await gateway.searchTagOptions({ source: 'linuxdo', query: '人', categoryId: '4' }, { trace: tagTrace });
    markDiagnosticStage(tagTrace, 'apply', { source: 'linuxdo', itemCount: 1 });
    finishDiagnosticTrace(tagTrace, 'success', { source: 'linuxdo', itemCount: 1 });
    await gateway.searchUserOptions({ source: 'linuxdo', term: 'ali', categoryId: '4' });
    await gateway.searchSemanticTopics({ source: 'linuxdo', query: 'AI tags:人工智能' });

    expect(linuxDoMocks.searchLinuxDoTags).toHaveBeenCalledWith(
      expect.objectContaining({
        query: '人',
        categoryId: '4',
        fetcher: expect.any(Function)
      })
    );
    expect(linuxDoMocks.searchLinuxDoUsers).toHaveBeenCalledWith(
      expect.objectContaining({
        term: 'ali',
        categoryId: '4',
        fetcher: expect.any(Function)
      })
    );
    expect(linuxDoMocks.searchLinuxDoSemantic).toHaveBeenCalledWith(
      'AI tags:人工智能',
      expect.objectContaining({ fetcher: expect.any(Function) })
    );
    const tagEvents = recordedEvents.filter(({ traceId }) => traceId === tagTrace.traceId);
    expect(tagEvents.map(({ phase }) => phase)).toEqual([
      'intent',
      'credential',
      'transport',
      'parse',
      'apply',
      'finish'
    ]);
    expect(tagEvents.find(({ phase }) => phase === 'parse')).toMatchObject({ itemCount: 1 });
    expect(new Set(tagEvents.map(({ traceId }) => traceId))).toHaveProperty('size', 1);
    expect(JSON.stringify(recordedEvents)).not.toContain('快问快答');
    expect(JSON.stringify(recordedEvents)).not.toContain('AI tags:人工智能');
  });

  it('owns NodeSeek identity, session epoch, user agent, and transport for every read path', async () => {
    const fetcher = vi.fn();
    const currentSessionEpoch = vi.fn(() => 4);
    const gateway = createReadGateway({
      currentSessionEpoch,
      fetcher,
      isSourceAuthenticated: (source) => source === 'nodeseek',
      nodeSeekUserAgent: () => 'NodeSeek UA'
    });

    await gateway.getCategories({ source: 'nodeseek' });
    await gateway.getFeed({ source: 'nodeseek' });
    await gateway.searchTopics({ source: 'nodeseek', query: 'codex' });
    await gateway.getTopic({ source: 'nodeseek', id: 'topic-1' });
    await gateway.getReplies({
      source: 'nodeseek',
      id: 'topic-1',
      order: 'oldest',
      position: { kind: 'start' }
    });
    await gateway.getReply({ source: 'linuxdo', id: 'topic-1', floor: 2 });
    await gateway.getUserDetails({ source: 'nodeseek', id: 'user-1' });

    expect(currentSessionEpoch).toHaveBeenCalledWith('nodeseek');
    expect(forumMocks.getCategories).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'nodeseek',
        fetcher: expect.any(Function),
        nodeSeekAuthenticated: true,
        nodeSeekUserAgent: 'NodeSeek UA'
      })
    );
    expect(forumMocks.getFeed).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'nodeseek',
        fetcher: expect.any(Function),
        nodeSeekAuthenticated: true,
        nodeSeekUserAgent: 'NodeSeek UA'
      })
    );
    expect(forumMocks.searchTopics).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'nodeseek',
        fetcher: expect.any(Function),
        nodeSeekAuthenticated: true,
        nodeSeekUserAgent: 'NodeSeek UA'
      })
    );
    expect(forumMocks.getTopic).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'nodeseek',
        fetcher: expect.any(Function),
        nodeSeekAuthenticated: true,
        nodeSeekUserAgent: 'NodeSeek UA'
      })
    );
    expect(forumMocks.getReplies).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'nodeseek',
        fetcher: expect.any(Function),
        nodeSeekAuthenticated: true,
        nodeSeekUserAgent: 'NodeSeek UA'
      })
    );
    expect(forumMocks.getReply).toHaveBeenCalledWith(
      expect.objectContaining({ source: 'linuxdo', id: 'topic-1', floor: 2, fetcher: expect.any(Function) })
    );
    expect(forumMocks.getUserDetails).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'nodeseek',
        id: 'user-1',
        fetcher: expect.any(Function),
        nodeSeekAuthenticated: true,
        nodeSeekUserAgent: 'NodeSeek UA'
      })
    );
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
      const gateway = createReadGateway({
        currentSessionEpoch: () => generation,
        fetcher: vi.fn(),
        isSourceAuthenticated: () => true,
        nodeSeekUserAgent: () => ''
      });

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
      return { items: [], errors: {}, hasMore: false, nextPage: null };
    });
    const gateway = createReadGateway({
      currentSessionEpoch: () => generation,
      fetcher,
      isSourceAuthenticated: (source) => source === 'nodeseek',
      nodeSeekUserAgent: () => 'NodeSeek UA'
    });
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
      return { items: [], errors: {}, hasMore: false, nextPage: null };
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
      queryClient: new QueryClient(),
      scope: () => 'reader',
      send: async () => undefined
    });
    const observe = vi.spyOn(reading, 'observe');
    forumMocks.getFeed.mockImplementationOnce(async () => {
      ready.resolve();
      await resume.promise;
      return { items: [], errors: {}, hasMore: false, nextPage: null };
    });
    const gateway = createReadGateway({
      reading,
      isSourceAuthenticated: (source) => source === 'linuxdo',
      fetcher: vi.fn<Fetcher>(),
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
      return { items: [], errors: {}, hasMore: false, nextPage: null };
    });
    const gateway = createReadGateway({
      currentSessionEpoch: () => generation,
      fetcher,
      isSourceAuthenticated: (source) => source === 'nodeseek',
      nodeSeekUserAgent: () => 'NodeSeek UA'
    });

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
        publishReadRotation(8, 'v2ex');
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
      expect(readNetworkRuntimeMocks.recoverReadNetworkRuntime).not.toHaveBeenCalled();
    } finally {
      await vi.advanceTimersByTimeAsync(3_000);
      await request;
      vi.useRealTimers();
    }
  });

  it('returns typed Yaohuo expiry without invoking a logout command', async () => {
    const gateway = createReadGateway({
      fetcher: vi.fn(),
      isSourceAuthenticated: (source) => source === 'yaohuo',
      nodeSeekUserAgent: () => ''
    });
    forumMocks.getUserDetails.mockRejectedValueOnce(
      Object.assign(new Error('妖火登录已失效'), {
        loginRequired: true,
        reason: 'expired',
        source: 'yaohuo'
      })
    );

    await expect(gateway.getUserDetails({ source: 'yaohuo', id: '7' })).rejects.toMatchObject({
      kind: 'login-expired',
      message: '妖火登录已失效'
    });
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
      return {
        source,
        id,
        title: 'topic',
        author: 'alice',
        url: '',
        createdAt: '',
        replyCount: 0,
        contentHtml: '',
        replies: []
      };
    });
    await expect(gateway.getTopic({ source: 'nodeseek', id: '1' })).resolves.toMatchObject({ id: '1' });
    expect(onSessionExpired).toHaveBeenCalledTimes(1);
  });

  it.each(['current', 'aborted', 'superseded'] as const)(
    'hands off only a current aggregate result before session invalidation: %s',
    async (state) => {
      let epoch = 1;
      const events: string[] = [];
      const pending = Promise.withResolvers<FeedResponse>();
      forumMocks.getFeed.mockReturnValueOnce(pending.promise);
      const gateway = createReadGateway({
        fetcher: vi.fn(),
        getEnabledSources: () => ['nodeseek', 'v2ex'],
        nodeSeekUserAgent: () => 'test',
        isSourceAuthenticated: () => true,
        currentSessionEpoch: () => epoch,
        onSessionExpired: () => {
          events.push('expired');
          epoch += 1;
        }
      });
      const controller = new AbortController();
      const onBeforeSessionChange = vi.fn(() => events.push('handoff'));
      const read = gateway.getFeed({ source: 'all', signal: controller.signal }, { onBeforeSessionChange });
      await vi.waitFor(() => expect(forumMocks.getFeed).toHaveBeenCalledOnce());
      if (state === 'aborted') controller.abort();
      if (state === 'superseded') epoch += 1;
      const response: FeedResponse = {
        items: [
          {
            source: 'v2ex',
            id: '720',
            title: 'Healthy topic',
            author: 'neo',
            url: 'https://www.v2ex.com/t/720',
            createdAt: '2026-10-07',
            replyCount: 0
          }
        ],
        errors: { nodeseek: { kind: 'login-expired', reason: 'http-401', message: 'HTTP 401' } },
        hasMore: false,
        nextPage: null
      };
      pending.resolve(response);
      await expect(read).rejects.toThrow('请求已取消');
      if (state === 'current') {
        expect(events).toEqual(['handoff', 'expired']);
        expect(onBeforeSessionChange).toHaveBeenCalledExactlyOnceWith(response);
      } else {
        expect(onBeforeSessionChange).not.toHaveBeenCalled();
        expect(events).toEqual([]);
      }
    }
  );

  it('cancels an expired Yaohuo read when a newer credential takes ownership', async () => {
    let generation = 7;
    const response = Promise.withResolvers<never>();
    const gateway = createReadGateway({
      currentSessionEpoch: () => generation,
      fetcher: vi.fn(),
      isSourceAuthenticated: () => true,
      nodeSeekUserAgent: () => ''
    });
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

  it('surfaces a Yaohuo verification-required error without mutating session state', async () => {
    const gateway = createReadGateway({
      fetcher: vi.fn(),
      isSourceAuthenticated: (source) => source === 'yaohuo',
      nodeSeekUserAgent: () => ''
    });
    forumMocks.getUserDetails.mockRejectedValueOnce(
      Object.assign(new Error('妖火需要完成访问验证'), {
        loginRequired: true,
        reason: 'verification',
        source: 'yaohuo',
        verificationRequired: true
      })
    );

    await expect(gateway.getUserDetails({ source: 'yaohuo', id: '7' })).rejects.toMatchObject({
      kind: 'verification-required',
      message: '妖火需要完成访问验证'
    });
  });
});
