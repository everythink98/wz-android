import { inactiveReading } from '../../helpers/reading';
import { queryPlan, aggregateQueryPlan, testReadAccess } from '../../helpers/readPlans';
import { casePairs } from '../../helpers/casePairs';
import { linuxDoWebViewMessage } from '../../helpers/linuxDoWebViewMessage';
import { jsonResponse, withResponseUrl } from '../../helpers/jsonResponse';
import { lastTopicPage, verificationRequiredPage } from '../../helpers/topicPage';
import { afterEach } from '@jest/globals';
import { act, render, renderHook as renderNativeHook, waitFor } from '@testing-library/react-native';
import { actRejectAndWait, actStart, actAndWait } from '../../helpers/actAndWait';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { focusManager, onlineManager } from '@tanstack/react-query';
import { useFeedController } from '@/features/feed/useFeedController';
import { useVerificationController, type LinuxDoRecoveryPanel } from '@/features/account/useVerificationController';
import * as cloudflareEgressDiagnostics from '@/platform/network/cloudflareEgressDiagnostics';
import * as linuxDoLoginInitialization from '@/platform/network/linuxDoLoginInitialization';
import type { SiteSessionState } from '@/domain/session/siteSessionState';
import { useForumCatalogRuntime } from '@/app/useForumCatalogRuntime';
import { createEmptyReaderData, topicKey } from '@/domain/reader/readerData';
import { projectContentSourcePreferences } from '@/domain/reader/contentSourcePreferences';
import { annotateSourceDiagnosticSummary } from '@/platform/diagnostics/sourceDiagnosticSummary';
import { createDiscourseReadingRuntime, discourseReadingQueryKey } from '@/platform/query/discourseReadingRuntime';
import { readingResumeAnchor } from '@/domain/forum/discourseReading';
import { createReadGateway, type ReadGateway } from '@/sources/readGateway';
import { getFeed as getRealFeed } from '@/sources/feedRead';
import { watchLinuxDoNewTopics } from '@/sources/linuxdo/newTopics';
import * as secureRandom from '@/platform/android/secureRandom';
import { appQueryClient, forumQueryKeys } from '@/platform/query/serverState';
import { initialForumSessionEpochs, type ForumSessionEpochs } from '@/platform/query/sessionEpochs';
import { resetForumSourceQueries } from '@/features/account/sessionQueryOwnership';
import type { ReadRecovery } from '@/platform/query/readRecovery';
import { sessionSources, sourceValues, type SessionSource, type Source } from '@/domain/forum/sourceCatalog';
import type { Category, FeedResponse, FeedSource, SourceErrors, Topic } from '@/domain/forum/models';
import { aggregateForumReadPlan, resolveForumReadPlan, type ForumReadOperation } from '@/domain/forum/readPlan';
import { isSessionSource } from '@/domain/forum/sourceCatalog';
import { QueryTestWrapper } from '../QueryTestWrapper';
import { expectCalledOnce, expectNoCalls } from '../checks';
import { createTestTopic, testForumUser } from '../../helpers/topicFixtures';

function renderHook<Result>(callback: () => Result) {
  appQueryClient.clear();
  return renderNativeHook(callback, { wrapper: QueryTestWrapper });
}

const defaultEnabledSources = projectContentSourcePreferences(
  createEmptyReaderData().settings.contentSources
).enabledSources;

type LastFeedPage<T> = { items: T[]; errors: Record<string, never>; hasMore: false; nextPage: null };

type FirstFeedPageWithCursor<T> = {
  items: T[];
  errors: Record<string, never>;
  hasMore: true;
  nextCursor: string;
  nextPage: 2;
};

type CategoryList<T> = { items: T[]; errors: Record<string, never> };

type FeedRuntimeOptions = Omit<Parameters<typeof useFeedController>[0], 'catalogCategories' | 'enabledSources'> & {
  sessionEpochs?: ForumSessionEpochs;
  anonymousSources?: readonly SessionSource[];
  catalogActive?: boolean;
  deferSecondaryCatalogs?: boolean;
  identityBarriers?: readonly SessionSource[];
};

function testReadPlan(
  source: Source,
  operation: ForumReadOperation,
  enabled: boolean,
  identityBarriers: readonly SessionSource[] = [],
  sessionEpochs: ForumSessionEpochs = initialForumSessionEpochs,
  anonymousSources: readonly SessionSource[] = []
) {
  const anonymous = isSessionSource(source) && anonymousSources.includes(source);
  return resolveForumReadPlan(
    source,
    operation,
    enabled,
    isSessionSource(source)
      ? {
          source,
          authenticated: !anonymous,
          sessionTransitionPending: identityBarriers.includes(source),
          identityKey: `${source}:${anonymous ? 'anonymous' : 'test'}`,
          identityTrust: anonymous ? 'none' : 'confirmed',
          sessionEpoch: sessionEpochs[source],
          sourceEnabled: enabled
        }
      : undefined
  );
}

function aggregateReadPlanScope(
  operation: ForumReadOperation,
  enabledSources: readonly Source[] = sourceValues,
  identityBarriers: readonly SessionSource[] = [],
  sessionEpochs: ForumSessionEpochs = initialForumSessionEpochs
) {
  return aggregateForumReadPlan(
    operation,
    enabledSources.map((source) => testReadPlan(source, operation, true, identityBarriers, sessionEpochs))
  ).cacheScope;
}

function feedTopic<S extends Source>(
  source: S,
  id: string,
  title: string,
  details: Partial<Pick<Topic, 'author' | 'createdAt' | 'lastReplyAt' | 'url'>> = {}
) {
  return createTestTopic(source, id, { title, createdAt: '2026-07-20T00:00:00.000Z', replyCount: 0, ...details });
}

function firstFeedPage<T>(items: T[], nextCursor: string): FirstFeedPageWithCursor<T> {
  return { items, errors: {}, hasMore: true, nextCursor, nextPage: 2 };
}

type NewTopicsResponse = Awaited<ReturnType<ReadGateway['getLinuxDoNewTopics']>>;
function mockNewTopics(implementation?: ReadGateway['getLinuxDoNewTopics']) {
  return jest.fn<Promise<NewTopicsResponse>, Parameters<ReadGateway['getLinuxDoNewTopics']>>(implementation);
}
function feedPage(items: Topic[], overrides: Partial<FeedResponse<string>> = {}): FeedResponse<string> {
  return { items, errors: {}, hasMore: false, nextPage: null, ...overrides };
}

function verificationError(source: SessionSource, message = '需要验证', includeFlag = true): SourceErrors {
  return {
    [source]: {
      kind: 'verification-required',
      message,
      ...(includeFlag ? { verificationRequired: true } : {})
    }
  };
}

function ordinaryError(source: Source, message: string, retryable?: boolean): SourceErrors {
  return {
    [source]: {
      kind: 'ordinary',
      message,
      ...(retryable !== undefined ? { retryable } : {})
    }
  };
}

function cloudflareError(message = '网站验证', extra: Record<string, unknown> = {}) {
  return Object.assign(new Error(message), { reason: 'cloudflare', ...extra });
}

function advanceEpoch(
  source: SessionSource,
  epochs: ForumSessionEpochs = initialForumSessionEpochs
): ForumSessionEpochs {
  return { ...epochs, [source]: epochs[source] + 1 };
}

function sourceFeedKey(
  source: Source,
  options: { feedFilter?: 'all' | 'latest' | 'postTime'; category?: string; readPlanScope?: string } = {}
) {
  return forumQueryKeys.feed(queryPlan(source, 'feed', options.readPlanScope ?? 'public:omit'), {
    feedFilter: options.feedFilter ?? 'all',
    ...(options.category ? { category: options.category } : {})
  });
}

function sourceCategoriesKey(source: Source, cacheScope = 'authenticated:0') {
  return forumQueryKeys.categories(queryPlan(source, 'categories', cacheScope));
}

function v2exHtmlItem(id: string | number, title: string, timestamp = '2026-05-20 00:00:00 +08:00') {
  return `<div class="cell item"><a class="topic-link" href="/t/${id}#reply0">${title}</a><a class="node" href="/go/create">create</a><strong><a href="/member/neo">neo</a></strong><span title="${timestamp}"></span></div>`;
}

function discourseList(topics: object[], more_topics_url?: string | null) {
  return Response.json({ topic_list: { topics, more_topics_url } });
}
function discourseTopicRow(id: number, extra: Record<string, unknown> = {}, postsCount = 5) {
  return {
    id,
    slug: `topic-${id}`,
    title: `Topic ${id}`,
    created_at: new Date(Date.UTC(2026, 9, 10, 12, 0, 0) - id * 60_000).toISOString(),
    posts_count: postsCount,
    highest_post_number: postsCount,
    ...extra
  };
}

function createAbortableFeedMock() {
  const requests: {
    context?: Parameters<ReadGateway['getFeed']>[1];
    deferred: PromiseWithResolvers<FeedResponse>;
    signal: AbortSignal;
  }[] = [];
  const getFeed = jest.fn(
    ({ signal }: { signal: AbortSignal }, context?: Parameters<ReadGateway['getFeed']>[1]): Promise<FeedResponse> => {
      const deferred = Promise.withResolvers<FeedResponse>();
      signal.addEventListener('abort', () => deferred.reject(new DOMException('aborted', 'AbortError')), {
        once: true
      });
      requests.push({ context, deferred, signal });
      return deferred.promise;
    }
  );
  return { getFeed, requests };
}

function createTestReadGateway({
  fetcher,
  enabledSources,
  authenticated = () => false,
  identityKey,
  sessionEpoch = () => 0,
  onSessionExpired,
  reading
}: {
  fetcher: Parameters<typeof createReadGateway>[0]['fetcher'];
  enabledSources: readonly Source[];
  authenticated?: (source: SessionSource) => boolean;
  identityKey?: (source: SessionSource, isAuthenticated: boolean) => string;
  sessionEpoch?: (source: SessionSource) => number;
  onSessionExpired?: Parameters<typeof createReadGateway>[0]['onSessionExpired'];
  reading?: Parameters<typeof createReadGateway>[0]['reading'];
}) {
  return createReadGateway({
    beforeRequest: async () => undefined,
    fetcher,
    anonymousFetcher: fetcher,
    getVisibleContentSources: () => enabledSources,
    linuxDoUserAgent: () => 'saved',
    nodeSeekUserAgent: () => 'saved',
    reading: reading ?? inactiveReading(),
    onSessionExpired: onSessionExpired ?? (() => undefined),
    requestAccountRecheck: () => undefined,
    pendingLinuxDoReadRecheck: () => undefined,
    readSessionRuntimeSnapshot: (source) => {
      const isAuthenticated = authenticated(source);
      return {
        source,
        sourceEnabled: enabledSources.includes(source),
        authenticated: isAuthenticated,
        sessionTransitionPending: false,
        identityKey: identityKey
          ? identityKey(source, isAuthenticated)
          : `${source}:${isAuthenticated ? 'test' : 'anonymous'}`,
        identityTrust: isAuthenticated ? 'confirmed' : 'none',
        sessionEpoch: sessionEpoch(source)
      };
    }
  });
}

type FeedControllerOptions = Parameters<typeof useFeedController>[0];
type FeedTestOptions = Partial<FeedRuntimeOptions> & Pick<FeedRuntimeOptions, 'readGateway'>;
function useDirectFeedController(
  options: Partial<FeedControllerOptions> & Pick<FeedControllerOptions, 'readGateway' | 'readerData'>
) {
  return useFeedController({
    ...options,
    active: options.active ?? true,
    catalogCategories: options.catalogCategories ?? [],
    accountSurfaceActive: options.accountSurfaceActive ?? false,
    notify: options.notify ?? jest.fn(),
    readerDataLoaded: options.readerDataLoaded ?? true,
    showLinuxDoVerification: options.showLinuxDoVerification ?? jest.fn(),
    showNodeSeekVerification: options.showNodeSeekVerification ?? jest.fn(),
    requestYaohuoVerification: options.requestYaohuoVerification ?? jest.fn(),
    showYaohuoLogin: options.showYaohuoLogin ?? jest.fn(),
    enabledSources:
      options.enabledSources ??
      projectContentSourcePreferences(options.readerData.settings.contentSources).enabledSources
  });
}

function mockGetFeed(impl: ReadGateway['getFeed'] = async () => lastTopicPage([])) {
  return jest.fn(impl);
}
function mockGetCategories(impl: ReadGateway['getCategories'] = async () => ({ items: [], errors: {} })) {
  return jest.fn(impl);
}

type FeedReads = {
  getFeed?: (
    request: Parameters<ReadGateway['getFeed']>[0] & { signal: AbortSignal },
    context?: Parameters<ReadGateway['getFeed']>[1]
  ) => Promise<FeedResponse>;
  getCategories?: (
    request: { source: Source; signal: AbortSignal },
    context?: Parameters<ReadGateway['getCategories']>[1]
  ) => Promise<{ items: Category[]; errors?: SourceErrors }>;
};
function feedGateway({ getCategories = mockGetCategories(), getFeed = mockGetFeed() }: FeedReads = {}) {
  return { getCategories, getFeed, reading: inactiveReading() } as ReadGateway;
}

function useFeedRuntime({
  catalogActive,
  deferSecondaryCatalogs,
  active = true,
  accountSurfaceActive = false,
  readerData = createEmptyReaderData(),
  ...options
}: FeedTestOptions) {
  const sourceProjection = projectContentSourcePreferences(readerData.settings.contentSources);
  const enabledSources = new Set(sourceProjection.enabledSources);
  const readGateway = {
    ...options.readGateway,
    ...testReadAccess((source: Source, operation: ForumReadOperation) =>
      testReadPlan(
        source,
        operation,
        enabledSources.has(source),
        options.identityBarriers,
        options.sessionEpochs,
        options.anonymousSources
      )
    )
  } as ReadGateway;
  const catalog = useForumCatalogRuntime({
    active: (catalogActive ?? active) && !accountSurfaceActive,
    deferSecondary: deferSecondaryCatalogs,
    enabledFeedSources: sourceProjection.enabledSources,
    readGateway
  });
  return useDirectFeedController({
    ...options,
    active,
    readerData,
    accountSurfaceActive,
    enabledSources: sourceProjection.enabledSources,
    readGateway,
    catalogCategories: catalog.categories
  });
}

function cachedFeed(items: Topic[]) {
  return {
    pages: [{ ...lastTopicPage(items), page: 1 }],
    pageParams: [{ page: 1 }]
  };
}

function initialAggregateFeedKey() {
  return forumQueryKeys.feed(aggregateQueryPlan('feed', defaultEnabledSources, aggregateReadPlanScope('feed')));
}

function startFeedRequest<T>(run: () => Promise<T>) {
  return act(async () => {
    const pending = run();
    await Promise.resolve();
    return { pending };
  });
}

async function renderFeed(run: () => ReturnType<typeof useFeedRuntime>, keepCache = false) {
  const hook = await (keepCache ? renderNativeHook(run, { wrapper: QueryTestWrapper }) : renderHook(run));
  const current = () => hook.result.current;
  const items = () => current().activeFeedState.items;
  return {
    get current() {
      return current();
    },
    get items() {
      return items();
    },
    waitForItems: (...expected: Topic[]) => waitFor(() => expect(items()).toEqual(expected)),
    switchSource: (source: FeedSource) =>
      act(async () => {
        current().changeFeedSource(source);
      }),
    rerender: (props?: Record<string, never>) => hook.rerender(props),
    unmount: hook.unmount,
    loadMore: () => actAndWait(() => current().loadFeed()),
    refresh: () => actAndWait(() => current().refreshFeed()),
    pressBanner: () => act(() => current().newTopics?.onPress()),
    startLoad: () => startFeedRequest(() => current().loadFeed())
  };
}

function resolveInAct<T>(deferred: PromiseWithResolvers<T>, value: T, ...extra: (Promise<unknown> | undefined)[]) {
  return act(async () => {
    deferred.resolve(value);
    await deferred.promise;
    if (extra.length) await Promise.all(extra.filter(Boolean));
  });
}

function resolveSingleTopicFeed<T extends Topic>(pending: PromiseWithResolvers<LastFeedPage<T>>, topic: T) {
  return resolveInAct(pending, lastTopicPage([topic]));
}

async function mountFeedRuntime(
  initial: Partial<FeedRuntimeOptions> & FeedReads,
  {
    keepCache = false,
    onRender
  }: {
    keepCache?: boolean;
    onRender?: (controller: ReturnType<typeof useFeedRuntime>) => void;
  } = {}
) {
  const feedback = {
    notify: jest.fn(),
    showLinuxDoVerification: jest.fn<void, [message?: string, recovery?: ReadRecovery]>(),
    showNodeSeekVerification: jest.fn<void, [message?: string, recovery?: ReadRecovery]>(),
    requestYaohuoVerification: jest.fn<void, [message: string, recovery: ReadRecovery]>(),
    showYaohuoLogin: jest.fn<void, [message?: string]>()
  };
  const { getFeed, getCategories, readGateway = feedGateway({ getFeed, getCategories }), ...overrides } = initial;
  let currentOptions: FeedTestOptions = {
    ...feedback,
    readGateway,
    readerData: createEmptyReaderData(),
    ...overrides
  };
  const run = () => {
    const controller = useFeedRuntime(currentOptions);
    onRender?.(controller);
    return controller;
  };
  const hook = await renderFeed(run, keepCache);
  return Object.assign(hook, {
    ...feedback,

    update(patch: Partial<FeedRuntimeOptions>) {
      currentOptions = { ...currentOptions, ...patch };
      return hook.rerender(undefined);
    },
    updateInAct(patch: Partial<FeedRuntimeOptions>) {
      currentOptions = { ...currentOptions, ...patch };
      return act(async () => hook.rerender(undefined));
    },
    resetSourceEpoch(source: SessionSource, patch: Partial<FeedRuntimeOptions> = {}) {
      const nextEpochs = advanceEpoch(source, currentOptions.sessionEpochs);
      currentOptions = { ...currentOptions, ...patch, sessionEpochs: nextEpochs };
      return act(async () => {
        resetForumSourceQueries(source, appQueryClient);
        await hook.rerender(undefined);
        await Promise.resolve();
      });
    }
  });
}

function readerDataWithEnabledSources(enabledSources: readonly Source[]) {
  const data = createEmptyReaderData();
  const enabled = new Set(enabledSources);
  const ordered = [...enabledSources, ...sourceValues.filter((source) => !enabled.has(source))];
  data.settings.contentSources = ordered.map((source) => ({ source, enabled: enabled.has(source) }));
  return data;
}

function mountFeedSources(sources: readonly Source[], getFeed: FeedReads['getFeed']) {
  return mountFeedRuntime({ readerData: readerDataWithEnabledSources(sources), getFeed });
}
function waitForFeedRequest(getFeed: ReadGateway['getFeed'], source: FeedSource) {
  return waitFor(() => expect(getFeed).toHaveBeenCalledWith(expect.objectContaining({ source }), expect.any(Object)));
}

type NewTopicOptions = FeedReads & {
  guest?: boolean;
  load?: ReadGateway['getLinuxDoNewTopics'];
};
async function mountLinuxDoNewTopics({ guest, load, getFeed = async () => feedPage([]), ...feed }: NewTopicOptions) {
  const watch = jest.fn<void, Parameters<ReadGateway['watchLinuxDoNewTopics']>>();
  const session = await mountFeedRuntime({
    anonymousSources: guest ? ['linuxdo'] : [],
    readGateway: {
      ...feedGateway({ getFeed, ...feed }),
      watchLinuxDoNewTopics: watch,
      getLinuxDoNewTopics: load ?? (async ({ ids }) => feedPage(ids.map((id) => feedTopic('linuxdo', id, '确认可见'))))
    }
  });
  expect(watch).not.toHaveBeenCalled();
  await session.switchSource('linuxdo');
  await waitFor(() => expect(watch).toHaveBeenCalledTimes(1));
  const [listener, plan] = watch.mock.calls[0]!;
  return { session, watch, listener, plan };
}

async function withSubscription(
  options: NewTopicOptions,
  run: (subscription: Awaited<ReturnType<typeof mountLinuxDoNewTopics>>) => Promise<void>,
  reset?: 'timers' | 'focus' | 'both'
) {
  const subscription = await mountLinuxDoNewTopics(options);
  try {
    await run(subscription);
  } finally {
    await subscription.session.unmount();
    if (reset === 'timers' || reset === 'both') jest.useRealTimers();
    if (reset === 'focus' || reset === 'both') focusManager.setFocused(undefined);
  }
}

function setFeedFocus(focused: boolean) {
  return act(async () => focusManager.setFocused(focused));
}

describe('Feed controller sessions', () => {
  it.each(['insert', 'retry'] as const)(
    'keeps a failed next page retryable after a linux.do banner %s (FEED-04)',
    async (action) => {
      const old = feedTopic('linuxdo', '40', '旧主题');
      const fresh = feedTopic('linuxdo', '41', '新主题', { createdAt: '2026-08-15T00:00:00Z' });
      const second = feedTopic('linuxdo', '39', '第二页');
      const load = mockNewTopics();
      if (action === 'retry') load.mockRejectedValueOnce(new Error('offline'));
      load.mockResolvedValue(feedPage([fresh]));
      const getFeed = mockGetFeed(async ({ page }) => {
        if (page === 1) return firstFeedPage([old], 'second');
        throw new Error('page 2 offline');
      });
      await withSubscription({ guest: action === 'insert', load, getFeed }, async ({ session, listener }) => {
        await session.loadMore();
        await waitFor(() => expect(session.current.activeFeedState.loadMoreFailureSignal).toBeGreaterThan(0));
        const { loadMoreFailureSignal } = session.current.activeFeedState;
        const reads = getFeed.mock.calls.length;
        await act(() => listener.onTopics([fresh], 53));
        if (action === 'retry') expect(session.current.newTopics?.retryLabel).toBe('新帖检查失败，点击重试');
        else expect(session.current.newTopics?.count).toBe(1);
        await session.pressBanner();
        await session.waitForItems(fresh, old);
        expect(getFeed).toHaveBeenCalledTimes(reads);
        expect(session.current.activeFeedState).toMatchObject({
          loadMoreFailureSignal,
          loadMoreErrorMessage: 'page 2 offline',
          nextCursor: 'second'
        });
        getFeed.mockResolvedValueOnce(feedPage([second]));
        await session.loadMore();
        await session.waitForItems(fresh, old, second);
        expect(session.current.activeFeedState.loadMoreFailureSignal).toBe(0);
        expect(session.current.activeFeedState.loadMoreErrorMessage).toBeUndefined();
      });
    }
  );

  it('keeps confirmed linux.do overflow for the next banner after a retry', async () => {
    const topics = Array.from({ length: 34 }, (_, i) =>
      feedTopic('linuxdo', String(100 + i), '新帖', { createdAt: new Date(Date.UTC(2026, 7, 1, 0, i)).toISOString() })
    );
    const load = mockNewTopics()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(feedPage(topics.slice(5)))
      .mockResolvedValueOnce(feedPage(topics.slice(0, 5)));
    await withSubscription(
      { load },
      async ({ session, listener }) => {
        jest.useFakeTimers();
        await act(() => listener.onTopics(topics, 100));
        expect(session.current.newTopics?.retryLabel).toBe('新帖检查失败，点击重试');
        await session.pressBanner();
        await act(async () => jest.advanceTimersByTimeAsync(1000));
        expect(session.items).toEqual(topics.slice(4).reverse());
        expect(session.current.newTopics?.count).toBe(4);
        await session.pressBanner();
        await act(async () => jest.advanceTimersByTimeAsync(10));
        expect(session.items).toEqual(topics.slice().reverse());
        expect(load.mock.calls[2]![0].ids).toEqual(topics.slice(0, 5).map((topic) => topic.id));
        expect(load).toHaveBeenCalledTimes(3);
      },
      'timers'
    );
  });

  it.each(['background', 'other list'])(
    'waits for a click after returning from %s to a blocked linux.do batch',
    async (away) => {
      const topic = feedTopic('linuxdo', '41', '新帖');
      const load = mockNewTopics()
        .mockRejectedValueOnce(cloudflareError())
        .mockResolvedValue(feedPage([topic]));
      await withSubscription(
        { load },
        async ({ session, listener }) => {
          await act(() => listener.onTopics([topic], 41));
          expect(session.current.newTopics?.retryLabel).toBe('验证后查看新帖');
          if (away === 'background') {
            await setFeedFocus(false);
            await setFeedFocus(true);
          } else {
            await act(() => session.current.setFeedFilter('hot'));
            expect(session.current.newTopics).toBeUndefined();
            await act(() => session.current.setFeedFilter('latest'));
          }
          expect(load).toHaveBeenCalledTimes(1);
          expect(session.current.newTopics?.retryLabel).toBe('验证后查看新帖');
          expect(session.showLinuxDoVerification).not.toHaveBeenCalled();
          await session.pressBanner();
          const recovery = session.showLinuxDoVerification.mock.calls[0]![1]!;
          expect(load).toHaveBeenCalledTimes(1);
          expect(await act(async () => await recovery.resume())).toBe('completed');
          await session.waitForItems(topic);
          expect(await recovery.resume()).toBe('stale');
          expect(load.mock.calls.map(([request]) => request.ids)).toEqual([['41'], ['41']]);
        },
        'focus'
      );
    }
  );

  it.each([true, false])(
    'counts only confirmed visible linux.do rows after resume and inserts that exact set (guest=%s)',
    async (guest) => {
      const old = feedTopic('linuxdo', '20', '旧帖');
      const next = feedTopic('linuxdo', '21', '已确认', { createdAt: '2026-12-17T06:00:11Z' });
      const hidden = { id: '22', createdAt: '2026-12-17T06:00:35Z' };
      const response = Promise.withResolvers<NewTopicsResponse>();
      const load = mockNewTopics().mockReturnValueOnce(response.promise).mockResolvedValue(feedPage([]));
      await withSubscription(
        {
          guest,
          load,
          getFeed: async () => feedPage([old])
        },
        async ({ session, listener, watch }) => {
          jest.useFakeTimers();
          await setFeedFocus(false);
          await act(() => listener.onTopics([next, hidden], 2));
          expect(load).not.toHaveBeenCalled();
          await setFeedFocus(true);
          expect(watch.mock.calls.at(-1)?.[0].cursor).toBe(2);
          expect(session.current.newTopics?.count ?? 0).toBe(0);
          await resolveInAct(response, feedPage([next]));
          await act(async () => jest.advanceTimersByTimeAsync(5000));
          expect(session.current.newTopics?.count).toBe(1);
          expect(session.items).toEqual([old]);
          expect(load.mock.calls.map(([r]) => r.ids)).toEqual([['21', '22'], ['22'], ['22']]);
          await session.pressBanner();
          expect(session.items).toEqual([next, old]);
          expect(load).toHaveBeenCalledTimes(3);
          expect(session.current.newTopics?.count ?? 0).toBe(0);
        },
        'both'
      );
    }
  );

  it.each([true, false])(
    'keeps the linux.do poll for five minutes in background and checks the latest position on every return (guest=%s)',
    async (guest) => {
      await withSubscription(
        { guest },
        async ({ session, watch, listener }) => {
          const fresh = feedTopic('linuxdo', '81', '后台到达');
          await act(() => listener.onTopics([], 80));
          jest.useFakeTimers();
          await setFeedFocus(false);
          await act(async () => jest.advanceTimersByTimeAsync(299_999));
          expect(listener.signal.aborted).toBe(false);
          await act(() => listener.onTopics([fresh], 81));
          expect(session.items).toEqual([]);
          await act(async () => jest.advanceTimersByTimeAsync(1));
          expect(listener.signal.aborted).toBe(true);
          await act(() => listener.onTopics([{ ...fresh, id: '82' }], 82));
          await setFeedFocus(true);
          expect(watch).toHaveBeenCalledTimes(2);
          const second = watch.mock.calls[1]![0];
          expect(second.cursor).toBe(81);
          expect(session.current.newTopics?.count).toBe(1);
          await setFeedFocus(false);
          await act(async () => jest.advanceTimersByTimeAsync(30_000));
          expect(second.signal.aborted).toBe(false);
          await setFeedFocus(true);
          expect(second.signal.aborted).toBe(true);
          expect(watch).toHaveBeenCalledTimes(3);
          const third = watch.mock.calls[2]![0];
          expect(third.cursor).toBe(81);
          await act(() => third.onTopics([fresh], 82));
          expect(session.current.newTopics?.count).toBe(1);
          await act(async () => jest.advanceTimersByTimeAsync(300_000));
          expect(third.signal.aborted).toBe(false);
          await setFeedFocus(false);
          await session.update({ active: false });
          expect(third.signal.aborted).toBe(true);
          await setFeedFocus(true);
          expect(watch).toHaveBeenCalledTimes(3);
        },
        'both'
      );
    }
  );

  it.each([true, false])(
    'recovers a temporarily missing linux.do post without reloading the returned one (guest=%s)',
    async (guest) => {
      const old = feedTopic('linuxdo', '101', '旧主题', { createdAt: '2026-12-16T20:27:45Z' });
      const earlier = feedTopic('linuxdo', '102', '先发', { createdAt: '2026-12-16T20:34:42Z' });
      const later = feedTopic('linuxdo', '103', '后发', { createdAt: '2026-12-16T20:36:06Z' });
      const load = mockNewTopics()
        .mockResolvedValueOnce(feedPage([later]))
        .mockResolvedValueOnce(feedPage([]))
        .mockResolvedValueOnce(feedPage([earlier]))
        .mockResolvedValueOnce(feedPage([{ ...later, id: '104' }]));
      await withSubscription(
        { guest, load, getFeed: async () => feedPage([old]) },
        async ({ session, listener }) => {
          jest.useFakeTimers();
          await act(() => listener.onTopics([earlier, later], 81));
          expect(session.current.newTopics).toBeUndefined();
          await act(async () => jest.advanceTimersByTimeAsync(5000));
          expect(load.mock.calls.map(([request]) => request.ids)).toEqual([['102', '103'], ['102'], ['102']]);
          expect(session.current.newTopics?.count).toBe(2);
          expect(session.items).toEqual([old]);
          await session.pressBanner();
          expect(session.items.map((t) => t.id)).toEqual(['103', '102', '101']);
          await act(() => listener.onTopics([{ ...later, id: '104' }], 82));
          expect(session.current.newTopics?.count).toBe(1);
        },
        'timers'
      );
    }
  );

  it.each(['not-visible', 'background', 'switched'] as const)(
    'bounds and cancels linux.do visibility retries (%s)',
    async (reason) => {
      const load = jest.fn(async () => feedPage([]));
      await withSubscription(
        { load },
        async ({ session, listener }) => {
          jest.useFakeTimers();
          await act(() => listener.onTopics([feedTopic('linuxdo', '81', '待确认')], 81));
          expect(session.current.newTopics).toBeUndefined();
          if (reason === 'background') await setFeedFocus(false);
          if (reason === 'switched') await act(() => session.current.setFeedFilter('hot'));
          await act(async () => jest.advanceTimersByTimeAsync(60_000));
          expect(load).toHaveBeenCalledTimes(reason === 'not-visible' ? 3 : 1);
          if (reason === 'not-visible') expect(session.current.newTopics).toBeUndefined();
          if (reason === 'background') {
            load.mockResolvedValueOnce(feedPage([feedTopic('linuxdo', '81', '确认可见')]));
            await setFeedFocus(true);
            expect(session.current.newTopics).toMatchObject({ count: 1, loading: false });
          }
        },
        'both'
      );
    }
  );

  it('bounds the linux.do banner request to recent candidates and clears an empty result without highlighting', async () => {
    const load = mockNewTopics(async () => feedPage([]));
    const { session, listener } = await mountLinuxDoNewTopics({ load });
    const recent = Array.from({ length: 1000 }, (_, i) => ({
      id: String(2_000_000 + i),
      createdAt: new Date(Date.UTC(2026, 7, 1, 0, i)).toISOString()
    }));
    jest.useFakeTimers();
    try {
      await act(() => listener.onTopics([...recent].reverse(), 1000));
      expect(session.current.newTopics).toBeUndefined();
      await act(async () => jest.advanceTimersByTimeAsync(5000));
    } finally {
      jest.useRealTimers();
    }
    expect(load).toHaveBeenCalledTimes(3);
    expect(new Set(load.mock.calls[0]![0].ids)).toEqual(new Set(recent.slice(-60).map((t) => t.id)));
    expect(session.current.newTopics).toBeUndefined();
    await session.unmount();
  });

  it('retains the running linux.do batch and subscription when a sibling session changes', async () => {
    const deferred = Promise.withResolvers<NewTopicsResponse>();
    const load = mockNewTopics(() => deferred.promise);
    const { session, watch, listener } = await mountLinuxDoNewTopics({ load });
    const fresh = feedTopic('linuxdo', '48', '新主题');
    await act(() => listener.onTopics([fresh], 47));
    expect(session.current.newTopics).toBeUndefined();
    await session.resetSourceEpoch('nodeseek');
    expect(listener.signal.aborted).toBe(false);
    expect(load.mock.calls[0]![0].signal.aborted).toBe(false);
    expect(watch).toHaveBeenCalledTimes(1);
    expect(load).toHaveBeenCalledTimes(1);
    await resolveInAct(deferred, feedPage([fresh]));
    expect(session.current.newTopics?.count).toBe(1);
    await session.pressBanner();
    await session.waitForItems(fresh);
    await session.unmount();
  });

  it('limits a quiet category replay to the list read and supplies its child categories', async () => {
    const categoryPage = Promise.withResolvers<FeedResponse>();
    let requestedAt = 0;
    const { session, watch } = await mountLinuxDoNewTopics({
      getFeed: async ({ category }) => {
        if (!category) return feedPage([]);
        requestedAt = Date.now();
        return categoryPage.promise;
      },
      getCategories: async ({ source }) => ({
        items:
          source === 'linuxdo'
            ? [
                { id: '11', source, name: '父类' },
                { id: '12', source, name: '子类', parentId: '11' }
              ]
            : []
      })
    });
    const before = Date.now();
    await act(() => session.current.setCategoryFilter('11'));
    await waitFor(() => {
      expect(requestedAt).toBeGreaterThanOrEqual(before);
      expect(Date.now()).toBeGreaterThan(requestedAt);
    });
    await resolveInAct(categoryPage, feedPage([feedTopic('linuxdo', '1', '旧主题')]));
    await waitFor(() => expect(watch.mock.calls.at(-1)?.[0].category).toBe('11'));
    const [listener] = watch.mock.calls.at(-1)!;
    expect(listener.since).toBeGreaterThanOrEqual(before);
    expect(listener.since).toBeLessThanOrEqual(requestedAt);
    expect(listener.parentCategory?.('12')).toBe('11');
    await session.unmount();
  });

  it.each([true, false])(
    'removes stale notifications on successful refresh and keeps concurrent arrivals (same head=%s)',
    async (sameHead) => {
      const old = feedTopic('linuxdo', '40', '旧主题');
      const removed = feedTopic('linuxdo', '41', '已删除');
      const fresh = feedTopic('linuxdo', '42', '刚到');
      const replacement = sameHead
        ? [old]
        : [feedTopic('linuxdo', '43', '更新', { createdAt: '2026-08-05T01:00:00Z' }), old];
      const refresh = Promise.withResolvers<FeedResponse>();
      let attempts = 0;
      const { session, listener } = await mountLinuxDoNewTopics({
        getFeed: async ({ source }) => {
          if (source === 'linuxdo' && ++attempts > 1) {
            if (attempts === 2) throw new Error('offline');
            return refresh.promise;
          }
          return feedPage([old]);
        }
      });
      await act(() => listener.onTopics([removed], 41));
      await session.refresh();
      expect(session.current.newTopics?.count).toBe(1);
      let done: Promise<void>;
      await act(async () => {
        done = session.current.refreshFeed();
      });
      await act(() => listener.onTopics([fresh], 42));
      await resolveInAct(refresh, feedPage(replacement), done!);
      await waitFor(() => expect(session.items).toEqual(replacement));
      expect(session.current.newTopics?.count).toBe(1);
      await session.unmount();
    }
  );

  it.each(['before', 'after', 'backoff'] as const)(
    'reconciles a resumed subscription with the refreshed first page (delivery: %s)',
    async (timing) => {
      const topic = (id: number) =>
        feedTopic('linuxdo', String(id), '主题 ' + id, {
          createdAt: new Date(Date.UTC(2026, 7, 1, 0, id)).toISOString()
        });
      const latest = Array.from({ length: 30 }, (_, index) => topic(70 - index));
      const event = (id: number, position: number) => ({
        channel: '/new',
        message_id: position,
        data: {
          topic_id: id,
          message_type: 'new_topic',
          payload: { archetype: 'regular', created_at: topic(id).createdAt, category_id: 11 }
        }
      });
      const backlog = Array.from({ length: 40 }, (_, index) => event(31 + index, 1001 + index));
      if (timing === 'after') backlog.push(event(71, 1041));
      const feed = Promise.withResolvers<FeedResponse>();
      const delivery = Promise.withResolvers<void>();
      const load = mockNewTopics(async ({ ids }) => feedPage(ids.map((id) => topic(Number(id)))));
      const poll = jest.fn(async (cursor: number) => {
        if (timing === 'backoff' && poll.mock.calls.length === 1) throw new Error('offline');
        await delivery.promise;
        // A live publication delayed until after catch-up can predate even the old list.
        if (timing === 'before' && cursor === 1040) return [event(20, 1041)];
        if (cursor >= 1040) return new Promise<never>(() => {});
        return backlog.filter((message) => message.message_id > cursor);
      });
      const watch = jest.fn<void, Parameters<ReadGateway['watchLinuxDoNewTopics']>>((listener) => {
        if (watch.mock.calls.length === 1) return;
        void watchLinuxDoNewTopics(listener, {
          userAgent: 'test',
          isCurrent: () => !listener.signal.aborted,
          fetcher: async (url, init) => {
            const cursor = Number(new URLSearchParams(String(init?.body)).get('/new'));
            return withResponseUrl(jsonResponse(await poll(cursor)), String(url));
          }
        });
      });
      const random = jest.spyOn(secureRandom, 'nativeSecureRandomHex').mockResolvedValue('a'.repeat(32));
      let reads = 0;
      const session = await mountFeedRuntime({
        isAtTop: () => true,
        readGateway: {
          ...feedGateway({
            getFeed: async ({ source }) => (source === 'linuxdo' && ++reads > 1 ? feed.promise : feedPage([topic(30)]))
          }),
          watchLinuxDoNewTopics: watch,
          getLinuxDoNewTopics: load
        }
      });
      try {
        await session.switchSource('linuxdo');
        await waitFor(() => expect(watch).toHaveBeenCalledTimes(1));
        await act(() => watch.mock.calls[0]![0].onTopics([], 1000));
        jest.useFakeTimers();
        await setFeedFocus(false);
        if (timing !== 'backoff') jest.setSystemTime(Date.now() + 31 * 60_000);
        await setFeedFocus(true);
        expect(poll).toHaveBeenCalledWith(1000);
        const refresh =
          timing === 'backoff' ? (await actStart(() => session.current.refreshFeed())).pending : undefined;
        expect(reads).toBe(2);
        if (timing === 'before') {
          await act(async () => delivery.resolve());
          await act(async () => jest.advanceTimersByTimeAsync(1000));
          expect(poll).toHaveBeenLastCalledWith(1041);
        }
        await resolveInAct(feed, firstFeedPage(latest, 'second'), refresh);
        await act(async () => delivery.resolve());
        await act(async () => jest.advanceTimersByTimeAsync(7500));
        expect(session.items).toEqual(latest);
        expect(poll).toHaveBeenLastCalledWith(timing === 'backoff' ? 1040 : 1041);
        expect(session.current.newTopics?.count ?? 0).toBe(timing === 'backoff' ? 0 : 1);
        if (timing !== 'backoff') {
          await session.pressBanner();
          expect(load.mock.calls[0]![0].ids).toEqual([timing === 'before' ? '20' : '71']);
        }
      } finally {
        await session.unmount();
        jest.useRealTimers();
        focusManager.setFocused(undefined);
        random.mockRestore();
      }
    }
  );

  function pendingFirstPage() {
    const refresh = Promise.withResolvers<FeedResponse>();
    let reads = 0;
    return {
      refresh,
      waitForRefresh: () => waitFor(() => expect(reads).toBe(2)),
      getFeed: async ({ source }: Parameters<ReadGateway['getFeed']>[0]) =>
        source === 'linuxdo' && ++reads === 2 ? refresh.promise : feedPage([feedTopic('linuxdo', '1', '原始')])
    };
  }
  const invalidateLinuxDoFeed = () =>
    appQueryClient.invalidateQueries({ queryKey: [...forumQueryKeys.source('linuxdo'), 'feed'] });
  it('offers verification on a blocked subscription with no visible rows, then resumes that list without changing categories', async () => {
    await withSubscription(
      { getFeed: async () => feedPage([feedTopic('linuxdo', '1', '原有主题')]) },
      async ({ session, watch, listener }) => {
        const renew = jest.fn(async (_signal: AbortSignal) => {});
        await act(() => listener.onTopics([], 1000));
        await act(() => listener.onBlocked?.(renew));
        expect(session.showLinuxDoVerification).not.toHaveBeenCalled();
        expect(session.current.newTopics).toMatchObject({ count: 0, retryLabel: '验证后接收新帖' });
        await session.pressBanner();
        const recovery = session.showLinuxDoVerification.mock.calls[0]![1]!;
        await session.update({ accountSurfaceActive: true });
        expect(renew).not.toHaveBeenCalled();
        expect(await act(async () => await recovery.resume())).toBe('completed');
        await session.update({ accountSurfaceActive: false });
        expect(renew).toHaveBeenCalledTimes(1);
        expect(watch).toHaveBeenCalledTimes(2);
        expect(watch.mock.calls.at(-1)![0].cursor).toBe(1000);
        await act(() => watch.mock.calls.at(-1)![0].onTopics([feedTopic('linuxdo', '2', '新帖')], 1001));
        expect(session.current.newTopics?.count).toBe(1);
        expect(await recovery.resume()).toBe('stale');
      }
    );
  });

  it('resumes a challenged subscription after a successful first-page reload on returning to an invalidated feed', async () => {
    let reads = 0;
    await withSubscription(
      {
        getFeed: async ({ source }) =>
          source === 'linuxdo' ? feedPage([feedTopic('linuxdo', String(++reads), '主题')]) : feedPage([])
      },
      async ({ session, watch, listener }) => {
        const renew = jest.fn(async () => {});
        await act(() => listener.onBlocked?.(renew));
        await session.update({ active: false });
        const first = reads;
        await actAndWait(invalidateLinuxDoFeed);
        await session.update({ active: true });
        await waitFor(() => expect(reads).toBeGreaterThan(first));
        await waitFor(() => expect(session.items[0]?.id).toBe(String(reads)));
        await waitFor(() => expect(watch).toHaveBeenCalledTimes(2));
        expect(renew).not.toHaveBeenCalled();
        expect(session.current.newTopics?.retryLabel).toBeUndefined();
      }
    );
  });

  it('clears a challenge raised immediately before the first-page request starts in the same batch', async () => {
    const { refresh, getFeed, waitForRefresh } = pendingFirstPage();
    await withSubscription({ getFeed }, async ({ session, watch, listener }) => {
      const { pending } = await actStart(() => {
        listener.onBlocked?.(jest.fn(async () => {}));
        return invalidateLinuxDoFeed();
      });
      await waitForRefresh();
      expect(session.current.newTopics?.retryLabel).toBe('验证后接收新帖');
      await resolveInAct(refresh, feedPage([feedTopic('linuxdo', '2', '已更新')]), pending);
      await waitFor(() => expect(session.items[0]?.id).toBe('2'));
      expect(session.current.newTopics?.retryLabel).toBeUndefined();
      expect(watch).toHaveBeenCalledTimes(2);
    });
  });

  it.each([true, false])(
    'orders a complete first-page read and a challenge in one render, challenge first = %s',
    async (challengeFirst) => {
      let reads = 0;
      await withSubscription(
        {
          getFeed: async ({ source }) =>
            source === 'linuxdo' ? feedPage([feedTopic('linuxdo', String(++reads), '刷新')]) : feedPage([])
        },
        async ({ session, watch, listener }) => {
          const before = reads;
          const challenge = () => listener.onBlocked?.(jest.fn(async () => {}));
          await act(async () => {
            if (challengeFirst) challenge();
            const loading = invalidateLinuxDoFeed();
            if (!challengeFirst) challenge();
            await loading;
          });
          await waitFor(() => expect(reads).toBeGreaterThan(before));
          await waitFor(() => expect(session.items[0]?.id).toBe(String(reads)));
          expect(Boolean(session.current.newTopics?.retryLabel)).toBe(!challengeFirst);
          await waitFor(() => expect(watch).toHaveBeenCalledTimes(challengeFirst ? 2 : 1));
        }
      );
    }
  );

  it('does not let an earlier first-page request dismiss a later challenge', async () => {
    const { refresh, getFeed, waitForRefresh } = pendingFirstPage();
    await withSubscription({ getFeed }, async ({ session, watch, listener }) => {
      const { pending } = await actStart(() => session.current.refreshFeed());
      await waitForRefresh();
      await act(() => listener.onBlocked?.(jest.fn(async () => {})));
      await resolveInAct(refresh, feedPage([feedTopic('linuxdo', '2', '已更新')]), pending);
      await waitFor(() => expect(session.items[0]?.id).toBe('2'));
      expect(session.current.newTopics?.retryLabel).toBe('验证后接收新帖');
      expect(watch).toHaveBeenCalledTimes(1);
    });
  });

  it('keeps the latest challenge after refreshing a blocked list and ignores the old verification', async () => {
    await withSubscription(
      { getFeed: async () => feedPage([feedTopic('linuxdo', '1', '已有主题')]) },
      async ({ session, watch, listener }) => {
        const oldRenew = jest.fn(async () => {});
        const currentRenew = jest.fn(async () => {});
        await act(() => listener.onBlocked?.(oldRenew));
        await session.pressBanner();
        const original = session.showLinuxDoVerification.mock.calls[0]![1]!;
        await session.refresh();
        await waitFor(() => expect(watch).toHaveBeenCalledTimes(2));
        await act(() => watch.mock.calls[1]![0].onBlocked?.(currentRenew));
        expect(await original.resume()).toBe('stale');
        expect(session.current.newTopics?.retryLabel).toBe('验证后接收新帖');
        await session.pressBanner();
        const current = session.showLinuxDoVerification.mock.calls[1]![1]!;
        expect(await act(async () => await current.resume())).toBe('completed');
        expect(oldRenew).not.toHaveBeenCalled();
        expect(currentRenew).toHaveBeenCalledTimes(1);
        expect(watch).toHaveBeenCalledTimes(3);
      }
    );
  });

  it('keeps a challenged subscription blocked when only a later page arrives', async () => {
    await withSubscription(
      {
        getFeed: async ({ page }) =>
          page === 1
            ? firstFeedPage([feedTopic('linuxdo', '2', '首页')], 'second')
            : feedPage([feedTopic('linuxdo', '1', '第二页')])
      },
      async ({ session, watch, listener }) => {
        await act(() => listener.onBlocked?.(jest.fn(async () => {})));
        await session.loadMore();
        await waitFor(() => expect(session.items).toHaveLength(2));
        expect(session.current.newTopics?.retryLabel).toBe('验证后接收新帖');
        expect(watch).toHaveBeenCalledTimes(1);
      }
    );
  });

  it('inserts an already confirmed banner without unblocking a challenged subscription', async () => {
    await withSubscription(
      { getFeed: async () => feedPage([feedTopic('linuxdo', '1', '原有主题')]) },
      async ({ session, watch, listener }) => {
        const renew = jest.fn(async (_signal: AbortSignal) => {});
        await act(() => listener.onTopics([feedTopic('linuxdo', '42', '新帖')], 42));
        await waitFor(() => expect(session.current.newTopics?.count).toBe(1));
        await act(() => listener.onBlocked?.(renew));
        expect(listener.signal.aborted).toBe(true);
        await session.pressBanner();
        await waitFor(() => expect(session.items).toHaveLength(2));
        expect(watch).toHaveBeenCalledTimes(1);
        expect(renew).not.toHaveBeenCalled();
        expect(session.current.newTopics?.retryLabel).toBe('验证后接收新帖');
        await session.refresh();
        await waitFor(() => expect(watch).toHaveBeenCalledTimes(2));
      }
    );
  });

  it('waits for a successful feed refresh after a background or feed verification block', async () => {
    const old = feedTopic('linuxdo', '40', '旧主题');
    let blocked = false;
    const { session, watch, listener } = await mountLinuxDoNewTopics({
      getFeed: async () => {
        if (blocked) throw cloudflareError();
        return feedPage([old]);
      }
    });
    await act(() => listener.onTopics([], 1000));
    await act(() => listener.onBlocked?.());
    await session.update({ active: false });
    await session.update({ active: true });
    expect(watch).toHaveBeenCalledTimes(1);
    expect(session.showLinuxDoVerification).not.toHaveBeenCalled();
    await session.refresh();
    await waitFor(() => expect(watch).toHaveBeenCalledTimes(2));
    expect(watch.mock.calls[1]![0].cursor).toBeUndefined();
    blocked = true;
    await session.refresh();
    await waitFor(() => expect(session.showLinuxDoVerification).toHaveBeenCalledTimes(1));
    await session.update({ accountSurfaceActive: true });
    await session.update({ accountSurfaceActive: false });
    expect(watch).toHaveBeenCalledTimes(2);
    expect(watch.mock.calls.at(-1)![0].signal.aborted).toBe(true);
    blocked = false;
    await session.refresh();
    await waitFor(() => expect(watch).toHaveBeenCalledTimes(3));
    await session.unmount();
  });

  it.each(['cancel', 'resume', 'switch', 'aborted'] as const)(
    'recovers only the clicked batch after website verification (%s)',
    async (action) => {
      const old = feedTopic('linuxdo', '40', '旧主题');
      const fresh = feedTopic('linuxdo', '41', '新主题');
      const load = mockNewTopics()
        .mockRejectedValueOnce(cloudflareError())
        .mockResolvedValue(feedPage([fresh]));
      const { session, watch, listener } = await mountLinuxDoNewTopics({ load, getFeed: async () => feedPage([old]) });
      await act(() => listener.onTopics([fresh], 41));
      expect(session.showLinuxDoVerification).not.toHaveBeenCalled();
      expect(session.current.newTopics).toMatchObject({ count: 0, retryLabel: '验证后查看新帖' });
      await session.pressBanner();
      expect(session.showLinuxDoVerification).toHaveBeenCalledTimes(1);
      const recovery = session.showLinuxDoVerification.mock.calls[0]![1]!;
      expect(recovery.explicit).toBe(true);
      await session.update({ accountSurfaceActive: true });
      if (action === 'cancel') {
        await act(() => recovery.cancel!());
        await session.update({ accountSurfaceActive: false });
        expect(session.current.newTopics).toMatchObject({ count: 0, loading: false, retryLabel: '验证后查看新帖' });
        expect(watch).toHaveBeenCalledTimes(1);
      } else if (action === 'switch') await act(() => session.current.setFeedFilter('hot'));
      else if (action === 'aborted') {
        const controller = new AbortController();
        controller.abort();
        expect(await act(async () => await recovery.resume(controller.signal))).toBe('stale');
        await session.update({ accountSurfaceActive: false });
        expect(session.current.newTopics).toMatchObject({ count: 0, loading: false, retryLabel: '验证后查看新帖' });
      } else {
        expect(await act(async () => await recovery.resume())).toBe('completed');
        await session.update({ accountSurfaceActive: false });
        await waitFor(() => expect(session.items.map((t) => t.id)).toContain('41'));
        expect(load.mock.calls[1]![0].ids).toEqual(['41']);
        expect(session.current.newTopics?.count ?? 0).toBe(0);
      }
      expect(await recovery.resume()).toBe('stale');
      expect(load).toHaveBeenCalledTimes(action === 'resume' ? 2 : 1);
      await session.unmount();
    }
  );

  it.each([true, false])(
    'merges delayed linux.do arrivals across loaded pages without moving pins (guest=%s)',
    async (guest) => {
      const at = (minute: number) =>
        feedTopic('linuxdo', String(minute), '主题', {
          createdAt: new Date(Date.UTC(2026, 7, 1, 0, minute)).toISOString()
        });
      const pin = { ...feedTopic('linuxdo', '1', '置顶'), pinned: true };
      const getFeed = mockGetFeed(async ({ page }) => {
        if (page === 1) return firstFeedPage([pin, at(50)], 'second');
        if (page === 2) return feedPage([at(40), at(30)], { hasMore: true, nextPage: 3, nextCursor: 'third' });
        return feedPage([at(10)]);
      });
      const batch = [at(55), at(35), at(25)];
      const { session, listener } = await mountLinuxDoNewTopics({ guest, load: async () => feedPage(batch), getFeed });
      expect(listener.since).toBe(Date.parse(at(50).createdAt));
      await session.loadMore();
      await session.waitForItems(pin, at(50), at(40), at(30));
      await act(() => listener.onTopics(batch, 53));
      expect(session.current.newTopics?.count).toBe(3);
      await session.pressBanner();
      await waitFor(() => expect(session.items).toHaveLength(7));
      expect(session.items).toEqual([pin, at(55), at(50), at(40), at(35), at(30), at(25)]);
      expect(session.current.activeFeedState.nextCursor).toBe('third');
      await session.loadMore();
      await waitFor(() => expect(session.items.at(-1)).toEqual(at(10)));
      await session.unmount();
    }
  );

  it.each([true, false])('restores pending linux.do topics only with their cached list (guest=%s)', async (guest) => {
    const old = feedTopic('linuxdo', '40', '旧主题');
    const fresh = feedTopic('linuxdo', '41', '新主题', { createdAt: '2026-08-15T00:00:00Z' });
    const { session, watch, listener } = await mountLinuxDoNewTopics({ guest, getFeed: async () => feedPage([old]) });
    await act(() => listener.onTopics([fresh], 51));
    await act(() => session.current.setFeedFilter('hot'));
    expect(listener.signal.aborted).toBe(true);
    expect(session.current.newTopics).toBeUndefined();
    await act(() => session.current.setFeedFilter('latest'));
    await waitFor(() => expect(watch).toHaveBeenCalledTimes(2));
    expect(session.items).toEqual([old]);
    expect(session.current.newTopics?.count).toBe(1);
    expect(watch.mock.calls[1]![0].cursor).toBe(51);
    await act(() => session.current.setCategoryFilter('11'));
    await waitFor(() => expect(watch.mock.calls.at(-1)?.[0].category).toBe('11'));
    expect(session.current.newTopics).toBeUndefined();
    expect(watch.mock.calls.at(-1)?.[0].cursor).toBeUndefined();
    await act(() => session.current.setCategoryFilter(''));
    await waitFor(() => expect(session.current.newTopics?.count).toBe(1));
    await session.resetSourceEpoch('linuxdo');
    await waitFor(() => expect(watch.mock.calls.at(-1)?.[0].cursor).toBeUndefined());
    expect(session.current.newTopics).toBeUndefined();
    await session.unmount();
  });

  it.each([true, false])(
    'keeps out-of-order arrivals during a linux.do batch in creation order (guest=%s)',
    async (guest) => {
      const old = feedTopic('linuxdo', '40', '旧主题', { createdAt: '2026-08-05T00:00:00Z' });
      const first = feedTopic('linuxdo', '41', '先到', { createdAt: '2026-08-15T00:00:01Z' });
      const second = feedTopic('linuxdo', '42', '后到', { createdAt: '2026-08-15T00:00:00Z' });
      const result = Promise.withResolvers<NewTopicsResponse>();
      const secondResult = Promise.withResolvers<NewTopicsResponse>();
      const load = mockNewTopics().mockReturnValueOnce(result.promise).mockReturnValueOnce(secondResult.promise);
      const { session, listener } = await mountLinuxDoNewTopics({ guest, load, getFeed: async () => feedPage([old]) });
      await act(() => listener.onTopics([first], 51));
      await act(() => listener.onTopics([second], 52));
      await resolveInAct(result, feedPage([first]));
      expect(session.current.newTopics?.count).toBe(1);
      expect(session.items).toEqual([old]);
      await session.pressBanner();
      await session.waitForItems(first, old);
      await resolveInAct(secondResult, feedPage([second]));
      expect(session.current.newTopics?.count).toBe(1);
      await act(() => listener.onTopics([], 53));
      await session.pressBanner();
      await session.waitForItems(first, second, old);
      expect(load).toHaveBeenLastCalledWith(expect.objectContaining({ ids: [second.id] }), expect.anything());
      expect(session.current.newTopics?.count ?? 0).toBe(0);
      await session.unmount();
    }
  );

  it('keeps a failed batch for retry and discards a late response after the category changes', async () => {
    const old = feedTopic('linuxdo', '21', '旧主题');
    const fresh = feedTopic('linuxdo', '22', '新主题', { createdAt: '2026-08-15T00:00:00Z' });
    const late = Promise.withResolvers<NewTopicsResponse>();
    const load = mockNewTopics().mockRejectedValueOnce(new Error('offline')).mockReturnValueOnce(late.promise);
    const { session, watch, listener } = await mountLinuxDoNewTopics({ load, getFeed: async () => feedPage([old]) });
    await act(() => listener.onTopics([fresh], 42));
    expect(session.notify).not.toHaveBeenCalled();
    expect(session.current.newTopics).toMatchObject({ count: 0, loading: false, retryLabel: '新帖检查失败，点击重试' });
    await session.pressBanner();
    expect(session.current.newTopics?.loading).toBe(true);
    await act(() => session.current.setCategoryFilter('11'));
    expect(load.mock.calls[1]![0].signal.aborted).toBe(true);
    expect(listener.signal.aborted).toBe(true);
    await resolveInAct(late, feedPage([fresh]));
    await waitFor(() => expect(watch.mock.calls.at(-1)?.[0].category).toBe('11'));
    expect(session.items).toEqual([old]);
    expect(session.current.newTopics).toBeUndefined();
    await session.unmount();
  });

  it('resumes from the last cursor, reconciles a manual refresh and stops on other filters', async () => {
    const old = feedTopic('linuxdo', '40', '旧主题');
    const fresh = feedTopic('linuxdo', '41', '新主题', { createdAt: '2026-08-15T00:00:00Z' });
    let items = [old];
    const { session, watch, listener } = await mountLinuxDoNewTopics({ getFeed: async () => feedPage(items) });
    await act(() => listener.onTopics([fresh], 51));
    await session.update({ active: false });
    expect(listener.signal.aborted).toBe(true);
    await session.update({ active: true });
    expect(watch.mock.calls.at(-1)?.[0].cursor).toBe(51);
    expect(session.current.newTopics?.count).toBe(1);
    items = [fresh, old];
    await session.refresh();
    await waitFor(() => expect(session.current.newTopics).toBeUndefined());
    expect(session.items).toEqual(items);
    await act(() => session.current.setFeedFilter('hot'));
    expect(watch.mock.calls.at(-1)?.[0].signal.aborted).toBe(true);
    expect(watch).toHaveBeenCalledTimes(2);
    await session.unmount();
  });

  it.each([true, false])('inserts only one requested linux.do batch on tap (guest=%s)', async (guest) => {
    const pin = { ...feedTopic('linuxdo', '1', '置顶'), pinned: true };
    const old = feedTopic('linuxdo', '2', '原有主题');
    const older = feedTopic('linuxdo', '3', '第二页');
    const getFeed = mockGetFeed(async ({ page }) =>
      page === 1 ? firstFeedPage([pin, old], 'page-two') : feedPage([older])
    );
    const result = Promise.withResolvers<NewTopicsResponse>();
    const load = mockNewTopics()
      .mockReturnValueOnce(result.promise)
      .mockImplementation(async ({ ids }) => feedPage(ids.map((id) => feedTopic('linuxdo', id, '剩余新帖'))));
    const { session, watch, listener, plan } = await mountLinuxDoNewTopics({ guest, load, getFeed });
    expect(plan.lane).toBe(guest ? 'public' : 'authenticated');
    const arrivals = Array.from({ length: 34 }, (_, i) => ({
      id: String(10 + i),
      createdAt: new Date(Date.UTC(2026, 7, 1, 0, i)).toISOString()
    }));
    let cursor = 0;
    const emit = (topics: typeof arrivals) => act(() => listener.onTopics(topics, ++cursor));
    await emit([...arrivals, arrivals[0]!, old]);
    expect(session.current.newTopics).toBeUndefined();
    expect(load).toHaveBeenCalledTimes(1);
    expect(load).toHaveBeenCalledWith(expect.objectContaining({ ids: arrivals.map((t) => t.id) }), plan);
    expect(session.items).toEqual([pin, old]);
    await emit([{ id: '44', createdAt: '2026-08-02T00:00:00Z' }]);
    const batch = arrivals
      .slice(-30)
      .reverse()
      .map((topic) => feedTopic('linuxdo', topic.id, '新主题', topic));
    await resolveInAct(result, feedPage(batch));
    expect(session.current.newTopics?.count).toBe(30);
    expect(session.items).toEqual([pin, old]);
    await act(() => {
      void session.current.newTopics?.onPress();
      void session.current.newTopics?.onPress();
    });
    await session.waitForItems(pin, ...batch, old);
    expect(session.current.newTopics?.count).toBe(5);
    expect(load.mock.calls[1]![0].ids).toEqual(['10', '11', '12', '13', '44']);
    expect(session.current.activeFeedState.nextCursor).toBe('page-two');
    await session.loadMore();
    await waitFor(() => expect(session.items.at(-1)).toEqual(older));
    expect(watch).toHaveBeenCalledTimes(1);
    await session.update({ active: false });
    expect(listener.signal.aborted).toBe(true);
    await session.unmount();
  });

  it.each(['categories', 'next-page', 'cancel'] as const)(
    'restores the original NodeSeek %s while the Feed still observes the public lane',
    async (operation) => {
      const enabledSources: Source[] = ['nodeseek'];
      const readerData = readerDataWithEnabledSources(enabledSources);
      const firstTopic: Topic = feedTopic('nodeseek', '1', '第一条主题');
      const secondTopic = { ...firstTopic, id: '2', url: 'https://www.nodeseek.com/post-2-1' };
      const expectedCategory: Category = { source: 'nodeseek', id: 'tech', name: '技术' };
      const empty = lastTopicPage([]);
      const errors = verificationError('nodeseek', 'NodeSeek 需要验证', false);
      let sessionTransitionPending = false;
      let foregroundReadDuringHandoff = false;
      let failNextRefresh = false;
      const getCategories = mockGetCategories(async (_options, context) => {
        const authenticated = context?.plan?.cacheScope === 'authenticated:0';
        if (operation !== 'categories') return { items: [], errors: {} };
        if (!authenticated) return { items: [], errors: sessionTransitionPending ? errors : {} };
        return foregroundReadDuringHandoff ? { items: [expectedCategory], errors: {} } : { items: [], errors };
      });
      const getFeed = mockGetFeed(async ({ source, page = 1 }, context) => {
        if (source !== 'nodeseek') return empty;
        if (context?.plan?.cacheScope !== 'authenticated:0')
          return sessionTransitionPending ? { ...empty, errors } : empty;
        if (failNextRefresh) return { ...empty, errors };
        if (page === 1) return { ...empty, items: [firstTopic], hasMore: true, nextPage: 2, nextCursor: 'page-2' };
        return foregroundReadDuringHandoff ? { ...empty, items: [secondTopic] } : { ...empty, errors };
      });
      const showNodeSeekVerification = jest.fn<void, [message?: string, recovery?: ReadRecovery]>();
      const readGateway = {
        getCategories,
        getFeed,
        ...testReadAccess((source: Source, requestedOperation: ForumReadOperation) =>
          resolveForumReadPlan(source, requestedOperation, source === 'nodeseek', {
            sourceEnabled: true,
            source: 'nodeseek',
            authenticated: true,
            identityKey: 'nodeseek:test',
            identityTrust: 'confirmed',
            sessionEpoch: 0,
            sessionTransitionPending,
            ...(foregroundReadDuringHandoff ? { foregroundReadDuringHandoff: true } : {})
          })
        )
      } as unknown as ReadGateway;
      const session = await renderFeed(() =>
        useDirectFeedController({
          feedLayoutKey: 'nodeseek',
          accountSurfaceActive: sessionTransitionPending,
          readerData,
          showNodeSeekVerification,
          readGateway
        })
      );
      try {
        await session.switchSource('nodeseek');
        await session.waitForItems(firstTopic);
        if (operation !== 'categories') {
          await session.loadMore();
        }
        await waitFor(() => expect(showNodeSeekVerification).toHaveBeenCalledTimes(1));
        const recovery = showNodeSeekVerification.mock.calls[0][1];
        expect(recovery?.queryKey.slice(0, 3)).toEqual([
          'forum',
          'nodeseek',
          operation === 'categories' ? 'categories' : 'feed'
        ]);
        sessionTransitionPending = true;
        await act(async () => session.rerender(undefined));
        await waitFor(() => {
          expect(session.current.feedOutcomeKind).toBe('auth');
          expect(showNodeSeekVerification).toHaveBeenCalledTimes(1);
        });
        expect(session.items).toEqual([]);
        if (operation === 'cancel') {
          sessionTransitionPending = false;
          await act(async () => session.rerender(undefined));
          await session.waitForItems(firstTopic);
          expect(showNodeSeekVerification).toHaveBeenCalledTimes(1);
          failNextRefresh = true;
          await act(async () => session.current.refreshFeed());
          await waitFor(() => expect(showNodeSeekVerification).toHaveBeenCalledTimes(2));
          return;
        }
        await act(async () => {
          foregroundReadDuringHandoff = true;
          await expect(recovery?.resume()).resolves.toBe('completed');
          sessionTransitionPending = false;
          foregroundReadDuringHandoff = false;
        });
        await act(async () => session.rerender(undefined));
        if (operation === 'categories') {
          await waitFor(() => expect(session.current.categories).toEqual([expectedCategory]));
          expect(
            getCategories.mock.calls.filter(([, context]) => context?.plan?.cacheScope === 'authenticated:0')
          ).toHaveLength(2);
        } else {
          await session.waitForItems(firstTopic, secondTopic);
          expect(
            getFeed.mock.calls.flatMap(([options, context]) =>
              options.source === 'nodeseek' && context?.plan?.cacheScope === 'authenticated:0'
                ? [[options.page, options.cursor]]
                : []
            )
          ).toEqual([
            [1, undefined],
            [2, 'page-2'],
            [2, 'page-2']
          ]);
        }
        expect(showNodeSeekVerification).toHaveBeenCalledTimes(1);
        if (operation === 'next-page') {
          failNextRefresh = true;
          await act(async () => session.current.refreshFeed());
          await waitFor(() => expect(showNodeSeekVerification).toHaveBeenCalledTimes(2));
        }
      } finally {
        await session.unmount();
      }
    }
  );

  it('shows a loading state during a retry after a cached empty feed failed to refresh', async () => {
    const empty: FeedResponse = lastTopicPage([]);
    const next = Promise.withResolvers<FeedResponse>();
    const getFeed = jest
      .fn<Promise<FeedResponse>, Parameters<ReadGateway['getFeed']>>()
      .mockResolvedValueOnce(empty)
      .mockRejectedValueOnce(new Error('更新失败'))
      .mockImplementationOnce(() => next.promise);
    const session = await mountFeedSources(['v2ex'], getFeed);
    await waitFor(() => expect(session.current.feedOutcomeKind).toBe('empty'));
    await session.refresh();
    await waitFor(() => expect(session.current.feedOutcomeKind).toBe('error'));
    const { pending: retry } = await actStart(() => session.current.refreshFeed());
    await waitFor(() => expect(getFeed).toHaveBeenCalledTimes(3));
    try {
      await waitFor(() => expect(session.current.feedBusy).toBe(true));
    } finally {
      await resolveInAct(next, empty, retry);
    }
    await waitFor(() => expect(session.current.feedOutcomeKind).toBe('empty'));
  });

  it('keeps a local reading filter pending until reader history is available', async () => {
    const getFeed = jest.fn(async (): Promise<FeedResponse> => ({ items: [], errors: {}, hasMore: false }));
    const session = await mountFeedRuntime({
      readerData: readerDataWithEnabledSources(['v2ex']),
      readerDataLoaded: false,
      getFeed
    });
    await waitFor(() => expect(session.current.feedOutcomeKind).toBe('empty'));

    await act(() => session.current.setReadingFilter('read'));
    expect(session.current).toMatchObject({ feedBusy: true, feedOutcomeKind: undefined });
    expect(getFeed).toHaveBeenCalledTimes(1);

    await session.update({ readerDataLoaded: true });
    expect(session.current).toMatchObject({ feedBusy: false, feedOutcomeKind: 'empty' });
  });

  it.each(casePairs(['focus', 'source'], ['loadFeed', 'refreshFeed']))(
    'ignores a queued viewport read after the %s changes (%s)',
    async (change, read) => {
      const getFeed = jest.fn(async ({ page }: Parameters<ReadGateway['getFeed']>[0]): Promise<FeedResponse> => ({
        items: [],
        errors: {},
        hasMore: page === 1,
        nextPage: page === 1 ? 2 : null
      }));
      const session = await mountFeedRuntime({ getFeed });
      await waitFor(() => expect(session.current.activeFeedState.hasMore).toBe(true));
      const queuedRead = session.current[read];

      if (change === 'focus') {
        await session.update({ active: false });
      } else {
        await session.switchSource('v2ex');
        await waitFor(() => expect(session.current.activeFeedState.hasMore).toBe(true));
      }
      const expectedCalls = change === 'focus' ? 1 : 2;
      expect(getFeed).toHaveBeenCalledTimes(expectedCalls);
      await actAndWait(() => queuedRead());
      expect(getFeed).toHaveBeenCalledTimes(expectedCalls);
    }
  );

  it('shows first source posts before the aggregate settles without enabling premature pagination or replacing a refresh', async () => {
    const enabledSources: Source[] = ['linuxdo', 'v2ex'];
    const readerData = readerDataWithEnabledSources(enabledSources);
    const pending: ((response: Response) => void)[] = [];
    let version = 1;
    const fetcher = jest.fn(async (url: string, init?: RequestInit) => {
      const request = new URL(url);
      if (request.hostname === 'linux.do') {
        if (!request.searchParams.has('order')) return discourseList([]);
        return new Promise<Response>((resolve, reject) => {
          pending.push(resolve);
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), {
            once: true
          });
        });
      }
      return new Response(v2exHtmlItem(version, `Ready ${version}`));
    });
    const gateway = createTestReadGateway({ fetcher, enabledSources });
    const notify = jest.fn();
    const session = await renderFeed(() => useDirectFeedController({ notify, readerData, readGateway: gateway }));
    const linuxResponse = () =>
      discourseList([
        { id: 71, title: 'Slow connection', slug: 'slow', created_at: '2026-05-20T00:00:00Z', posts_count: 1 }
      ]);
    try {
      await waitFor(() => expect(session.current.shownFeedItems.map(topicKey)).toEqual(['v2ex:1']));
      expect(session.current).toMatchObject({
        feedBusy: false,
        feedOutcomeKind: undefined,
        activeFeedState: { hasMore: false }
      });
      await act(async () => pending.shift()!(linuxResponse()));
      await waitFor(() => expect(session.current.feedOutcomeKind).toBe('data'));
      expect(session.current.shownFeedItems.map(topicKey)).toEqual(['v2ex:1', 'linuxdo:71']);
      version = 2;
      const { pending: refresh } = await actStart(() => session.current.refreshFeed());
      await waitFor(() => expect(pending).toHaveLength(1));
      expect(session.current.shownFeedItems.map(topicKey)).toEqual(['v2ex:1', 'linuxdo:71']);
      expect(session.current.activeFeedState.refreshing).toBe(true);
      await act(async () => {
        pending.shift()!(linuxResponse());
        await refresh;
      });
      await waitFor(() =>
        expect(session.current.shownFeedItems.map(topicKey)).toEqual(expect.arrayContaining(['v2ex:2', 'linuxdo:71']))
      );
      expect(session.current.activeFeedState.refreshing).toBe(false);
      expect(notify).not.toHaveBeenCalled();
    } finally {
      await session.unmount();
    }
  });

  afterEach(async () => {
    await actAndWait(() => new Promise((resolve) => setTimeout(resolve, 0)));
  });

  it('keeps successful aggregate topics when a sibling expires the session and the replacement read fails', async () => {
    const enabledSources: Source[] = ['nodeseek', 'v2ex'];
    const readerData = readerDataWithEnabledSources(enabledSources);
    let nodeSeekEpoch = 0;
    let v2exReads = 0;
    const fetcher = jest.fn(async (url: string) => {
      if (url.includes('nodeseek.com')) return new Response('expired', { status: nodeSeekEpoch === 0 ? 401 : 503 });
      if (++v2exReads > 1) throw new Error('V2EX replacement read failed');
      return new Response(v2exHtmlItem(720, 'Healthy source topic', '2026-10-07 00:01:00 +08:00'));
    });
    const notify = jest.fn();
    const session = await renderFeed(() => {
      const [, setSessionEpochs] = useState(initialForumSessionEpochs);
      const readGateway = useMemo(
        () =>
          createTestReadGateway({
            fetcher,
            enabledSources,
            authenticated: () => nodeSeekEpoch === 0,
            identityKey: (source, auth) => `${source}:${auth ? 'user' : 'anonymous'}`,
            sessionEpoch: () => nodeSeekEpoch,
            onSessionExpired: (source) => {
              nodeSeekEpoch += 1;
              resetForumSourceQueries(source, appQueryClient);
              setSessionEpochs((current) => ({ ...current, [source]: nodeSeekEpoch }));
            }
          }),
        []
      );
      return useDirectFeedController({ notify, readerData, readGateway });
    });

    await waitFor(() => expect(v2exReads).toBe(2));
    await waitFor(() => expect(session.current.feedOutcomeKind).toBe('partial'));
    expect(nodeSeekEpoch).toBe(1);
    expect(session.current.shownFeedItems.map(topicKey)).toEqual(['v2ex:720']);
    expect(session.current).toMatchObject({ feedBusy: false, activeFeedState: { hasMore: false } });
    expect(notify).toHaveBeenCalledWith('HTTP 503');
    await session.unmount();
  });

  it('loads an explicitly selected source immediately and reuses its catalog after the first Feed', async () => {
    const category = { source: 'v2ex' as const, id: 'general', name: 'General' };
    const getCategories = jest.fn(async ({ source }: { source: Source }) => ({
      items: source === 'v2ex' ? [category] : [],
      errors: {}
    }));
    const session = await mountFeedRuntime({
      deferSecondaryCatalogs: true,
      getCategories
    });
    await waitFor(() => expect(getCategories).toHaveBeenCalledTimes(1));
    expect(getCategories.mock.calls.map(([request]) => request.source)).toEqual(['linuxdo']);
    await session.switchSource('v2ex');
    await waitFor(() => expect(session.current.categories).toEqual([category]));
    expect(getCategories).toHaveBeenCalledTimes(2);
    await session.updateInAct({ deferSecondaryCatalogs: false });
    await waitFor(() => expect(getCategories).toHaveBeenCalledTimes(4));
    expect(getCategories.mock.calls.filter(([request]) => request.source === 'v2ex')).toHaveLength(1);
    expect(session.current.categories).toEqual([category]);
  });

  it.each(['refresh', 'reconnect'] as const)(
    'recovers the Yaohuo browse catalog and card labels after %s',
    async (trigger) => {
      const previousOnline = onlineManager.isOnline();
      let catalogReads = 0;
      let recovered = false;
      const fetcher = jest.fn(async (url: string) => {
        if (new URL(url).pathname === '/bbs/') {
          catalogReads++;
          return recovered
            ? new Response(
                '<a href="/bbs/book_list.aspx?classid=177">最新茶馆</a><a href="/bbs/book_list.aspx?classid=666">新分区</a>'
              )
            : new Response('Unavailable', { status: 503 });
        }
        return new Response(
          '<div class="listdata"><a href="/bbs-2.html?classid=177">Fixture topic</a>/读者/阅1/2026-05-20 10:00</div>'
        );
      });
      const gateway = createTestReadGateway({
        fetcher,
        enabledSources: ['yaohuo'],
        authenticated: () => true
      });
      const session = await mountFeedRuntime({
        readerData: readerDataWithEnabledSources(['yaohuo']),
        readGateway: gateway
      });
      try {
        await session.switchSource('yaohuo');
        await waitFor(() => expect(catalogReads).toBeGreaterThan(0));
        await waitFor(() => expect(session.current.shownFeedItems).toMatchObject([{ category: '妖火茶馆' }]));
        const initialCatalogReads = catalogReads;
        recovered = true;
        if (trigger === 'refresh') await act(async () => session.current.refreshFeed());
        else
          await act(async () => {
            onlineManager.setOnline(false);
            onlineManager.setOnline(true);
          });
        await waitFor(() =>
          expect(session.current.feedCategories).toContainEqual({ id: '666', source: 'yaohuo', name: '新分区' })
        );
        expect(session.current.shownFeedItems).toMatchObject([{ id: '2', category: '最新茶馆' }]);
        expect(catalogReads).toBe(initialCatalogReads + 1);
      } finally {
        onlineManager.setOnline(previousOnline);
        await session.unmount();
      }
    }
  );

  it('finishes readable aggregate pages and restores a blocked source only after its real session changes', async () => {
    const enabledSources: Source[] = ['linuxdo', 'yaohuo'];
    const readerData = readerDataWithEnabledSources(enabledSources);
    let authenticated = false;
    let sessionEpochs = initialForumSessionEpochs;
    const fetcher = jest.fn(async (url: string) => {
      if (url.includes('linux.do')) {
        return discourseList([
          { id: 1, title: 'public topic', slug: 'public', created_at: '2026-09-20T00:00:00Z', posts_count: 1 }
        ]);
      }
      if (url.includes('yaohuo.me')) {
        return new Response('<div class="listdata"><a href="/bbs-2.html">authenticated topic</a></div>');
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    const gateway = createTestReadGateway({
      fetcher,
      enabledSources,
      authenticated: (source) => source === 'yaohuo' && authenticated,
      identityKey: (source) => `${source}:${authenticated ? 'confirmed' : 'anonymous'}`,
      sessionEpoch: (source) => sessionEpochs[source]
    });
    const session = await renderFeed(() => useDirectFeedController({ readerData, readGateway: gateway }));
    const identities = () => session.items.map(topicKey);
    await waitFor(() => expect(identities()).toEqual(['linuxdo:1']));
    expect(session.current.activeFeedState.hasMore).toBe(false);
    const initialRequests = fetcher.mock.calls.length;
    await session.loadMore();
    expect(fetcher).toHaveBeenCalledTimes(initialRequests);

    await act(async () => {
      authenticated = true;
      sessionEpochs = advanceEpoch('yaohuo', sessionEpochs);
      await session.rerender({});
    });
    await waitFor(() => expect(identities()).toEqual(expect.arrayContaining(['linuxdo:1', 'yaohuo:2'])));
    expect(identities()).toHaveLength(2);
    expect(session.current.activeFeedState.hasMore).toBe(false);
    expect(fetcher.mock.calls.filter(([url]) => url.includes('yaohuo.me'))).toHaveLength(1);

    await act(async () => {
      authenticated = false;
      sessionEpochs = advanceEpoch('yaohuo', sessionEpochs);
      await session.rerender({});
    });
    await waitFor(() => expect(session.current.feedBusy).toBe(false));
    await waitFor(() => expect(identities()).toEqual(['linuxdo:1']));
    expect(session.current.activeFeedState.hasMore).toBe(false);
    expect(fetcher.mock.calls.filter(([url]) => url.includes('yaohuo.me'))).toHaveLength(1);
    await session.unmount();
  });

  it.each(['success', 'failure'] as const)(
    'keeps the refresh indicator active from the pull callback until %s settles',
    async (outcome) => {
      const response: FeedResponse = lastTopicPage([]);
      const pending = Promise.withResolvers<FeedResponse>();
      const getFeed = jest.fn(async () => response);
      const session = await mountFeedRuntime({ getFeed });
      await waitFor(() => expect(session.current.feedBusy).toBe(false));
      getFeed.mockImplementation(() => pending.promise);
      const canceled = Promise.withResolvers<void>();
      const cancelQueries = appQueryClient.cancelQueries.bind(appQueryClient);
      const cancel = jest.spyOn(appQueryClient, 'cancelQueries').mockImplementationOnce(async (...args) => {
        await cancelQueries(...args);
        await canceled.promise;
      });

      const { refresh } = await act(() => ({ refresh: session.current.refreshFeed() }));
      const refreshingDuringCancel = session.current.activeFeedState.refreshing;
      cancel.mockRestore();
      await act(() => canceled.resolve());

      await waitFor(() => expect(getFeed).toHaveBeenCalledTimes(2));
      const refreshingDuringRead = session.current.activeFeedState.refreshing;
      await act(async () => {
        if (outcome === 'success') pending.resolve(response);
        else pending.reject(new Error('refresh failed'));
        await refresh;
      });
      await waitFor(() => expect(session.current.activeFeedState.refreshing).toBe(false));
      expect(refreshingDuringCancel).toBe(true);
      expect(refreshingDuringRead).toBe(true);
    }
  );

  it('gives the returning page its own refresh indicator until its new request settles', async () => {
    const response: FeedResponse = lastTopicPage([]);
    const getFeed = jest.fn(async () => response);
    const session = await mountFeedRuntime({ getFeed });
    await waitFor(() => expect(session.current.feedBusy).toBe(false));

    const releaseOld = Promise.withResolvers<void>();
    const cancelQueries = appQueryClient.cancelQueries.bind(appQueryClient);
    const cancel = jest.spyOn(appQueryClient, 'cancelQueries').mockImplementationOnce(async (...args) => {
      await cancelQueries(...args);
      await releaseOld.promise;
    });
    const { old } = await act(() => ({ old: session.current.refreshFeed() }));
    cancel.mockRestore();
    expect(session.current.activeFeedState.refreshing).toBe(true);
    await session.updateInAct({ active: false });
    await session.updateInAct({ active: true });
    expect(session.current.activeFeedState.refreshing).toBe(false);

    const page = Promise.withResolvers<FeedResponse>();
    getFeed.mockImplementationOnce(() => page.promise);
    const { current } = await act(() => ({ current: session.current.refreshFeed() }));
    await waitFor(() => expect(getFeed).toHaveBeenCalledTimes(2));
    await act(async () => {
      releaseOld.resolve();
      await old;
    });
    expect(session.current.activeFeedState.refreshing).toBe(true);
    await resolveInAct(page, response, current);
    expect(session.current.activeFeedState.refreshing).toBe(false);
    expect(getFeed).toHaveBeenCalledTimes(2);
  });

  async function startV2exRecovery() {
    const page = Promise.withResolvers<LastFeedPage<Topic>>();
    const getFeed = mockGetFeed(async ({ source }) => (source === 'v2ex' ? page.promise : lastTopicPage([])));
    const session = await mountFeedSources(['v2ex'], getFeed);
    await session.switchSource('v2ex');
    await waitForFeedRequest(getFeed, 'v2ex');
    await waitFor(() => expect(session.current.feedBusy).toBe(true));
    expect(session.current).toMatchObject({ feedBusy: true, feedOutcomeKind: undefined });
    return { session, page };
  }

  it('keeps the current Feed loading until the runtime recovery replay succeeds', async () => {
    const topic: Topic = feedTopic('v2ex', 'runtime-recovered', '重建后的列表', {
      createdAt: '2026-08-14T00:00:00.000Z'
    });
    const { session, page: recoveredFeed } = await startV2exRecovery();

    await resolveSingleTopicFeed(recoveredFeed, topic);

    await session.waitForItems(topic);
    expect(session.current).toMatchObject({ feedBusy: false, feedOutcomeKind: 'data' });
    expect(session.notify).not.toHaveBeenCalled();
  });

  it('leaves Loading and reports the error when the runtime recovery replay also fails', async () => {
    const { session, page: failedFeed } = await startV2exRecovery();

    await actRejectAndWait(
      failedFeed,
      () => expect(failedFeed.promise).rejects.toThrow('请求超时，请稍后重试'),
      new Error('请求超时，请稍后重试')
    );

    await waitFor(() => expect(session.current.feedBusy).toBe(false));
    expect(session.current.feedOutcomeKind).toBe('error');
    expect(session.notify).toHaveBeenCalledWith('请求超时，请稍后重试');
  });

  it('does not pause public Feed or Categories while identity reconciliation is pending', async () => {
    const topic: Topic = feedTopic('linuxdo', 'public-topic', '公开主题', { createdAt: '2026-08-10T00:00:00.000Z' });
    const getCategories = mockGetCategories();
    const getFeed = mockGetFeed(async () => lastTopicPage([topic]));
    const session = await mountFeedRuntime({
      identityBarriers: ['linuxdo'],
      readerData: readerDataWithEnabledSources(['linuxdo']),
      getCategories,
      getFeed
    });

    await waitFor(() => expect(getCategories).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(getFeed).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(session.current.shownFeedItems).toEqual([topic]));
    expect(getCategories.mock.calls[0]?.[1]).toMatchObject({
      plan: { source: 'linuxdo', operation: 'categories', cacheScope: 'public:omit' }
    });
    expect(getFeed.mock.calls[0]?.[1]).toMatchObject({
      plan: { source: 'all', sites: [{ source: 'linuxdo', cacheScope: 'public:omit' }] }
    });
  });

  it('replaces aggregate Feed with the same enabled-source snapshot', async () => {
    const { getFeed, requests } = createAbortableFeedMock();
    const session = await mountFeedSources(['v2ex', 'nodeseek'], getFeed);

    await waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0].context?.plan).toMatchObject({ sites: [{ source: 'v2ex' }, { source: 'nodeseek' }] });

    await session.update({ readerData: readerDataWithEnabledSources(['v2ex']) });

    await waitFor(() => expect(requests).toHaveLength(2));
    expect(requests[0].signal.aborted).toBe(true);
    expect(requests[1].context?.plan).toMatchObject({ sites: [{ source: 'v2ex' }] });
  });

  it('exposes no warm Feed data when all sources are disabled', async () => {
    const topic: Topic = feedTopic('v2ex', 'enabled-topic', '启用来源主题', { createdAt: '2026-08-10T00:00:00.000Z' });
    const getFeed = jest.fn(async () => lastTopicPage([topic]));
    const session = await mountFeedSources(['v2ex', 'nodeseek'], getFeed);

    await session.waitForItems(topic);
    await session.update({ readerData: readerDataWithEnabledSources([]) });

    expect(getFeed).toHaveBeenCalledTimes(1);
    expect(session.items).toEqual([]);
    expect(session.current).toMatchObject({ feedBusy: false, feedOutcomeKind: 'empty' });
  });

  it('gates a disabled direct Feed before fallback, refresh, pagination or reselection can read it', async () => {
    const getFeed = jest.fn(async ({ source }: Parameters<ReadGateway['getFeed']>[0]) =>
      feedPage(
        [
          feedTopic(source === 'all' ? 'v2ex' : source, `${source}-topic`, `${source} topic`, {
            url: `https://example.com/${source}`,
            createdAt: '2026-08-10T00:00:00.000Z'
          })
        ],
        { hasMore: true, nextPage: 2 }
      )
    );
    const cancelQueries = jest.spyOn(appQueryClient, 'cancelQueries');
    const removeQueries = jest.spyOn(appQueryClient, 'removeQueries');
    const session = await mountFeedSources(['v2ex', 'nodeseek'], getFeed);

    await waitFor(() => expect(getFeed).toHaveBeenCalledTimes(1));
    await session.switchSource('v2ex');
    await waitFor(() => expect(getFeed).toHaveBeenCalledTimes(2));
    await act(async () => session.current.setCategoryFilter('qna'));
    await waitFor(() => expect(getFeed).toHaveBeenCalledTimes(3));

    const cancelCountBeforeReorder = cancelQueries.mock.calls.length;
    const removeCountBeforeReorder = removeQueries.mock.calls.length;
    await session.update({ readerData: readerDataWithEnabledSources(['nodeseek', 'v2ex']) });

    expect(session.current).toMatchObject({ feedSource: 'v2ex', categoryFilter: 'qna' });
    expect(getFeed).toHaveBeenCalledTimes(3);
    expect(cancelQueries).toHaveBeenCalledTimes(cancelCountBeforeReorder);
    expect(removeQueries).toHaveBeenCalledTimes(removeCountBeforeReorder);

    await session.update({ readerData: readerDataWithEnabledSources([]) });

    expect(session.current).toMatchObject({ feedSource: 'all', categoryFilter: '' });
    const requestCount = getFeed.mock.calls.length;
    let loadOutcome: Awaited<ReturnType<typeof session.current.loadFeed>> | undefined;
    await act(async () => {
      loadOutcome = await session.current.loadFeed();
      await session.current.refreshFeed();
      session.current.changeFeedSource('v2ex');
      await Promise.resolve();
    });

    expect(loadOutcome).toBe('stale');
    expect(session.current.feedSource).toBe('all');
    expect(getFeed).toHaveBeenCalledTimes(requestCount);
    expect(session.notify).not.toHaveBeenCalled();
    expect(
      appQueryClient
        .getQueryCache()
        .findAll({
          predicate: ({ queryKey }) => queryKey[0] === 'forum' && queryKey[1] === 'v2ex' && queryKey[2] === 'feed'
        })
        .every((query) => query.state.fetchStatus === 'idle')
    ).toBe(true);
    cancelQueries.mockRestore();
    removeQueries.mockRestore();
  });

  it.each([
    { label: 'uncached', withCache: false },
    { label: 'cached', withCache: true }
  ])('replaces an in-flight $label feed during manual refresh', async ({ withCache }) => {
    const { getFeed, requests } = createAbortableFeedMock();
    const session = await mountFeedRuntime({ getFeed });
    await waitFor(() => expect(requests).toHaveLength(1));
    const response = (id: string): FeedResponse =>
      lastTopicPage([feedTopic('v2ex', id, id, { createdAt: '2026-08-05T00:00:00.000Z' })]);
    let staleRefresh: Promise<void> | undefined;
    if (withCache) {
      await resolveInAct(requests[0].deferred, response('cached'));
      await waitFor(() => expect(session.items[0]?.id).toBe('cached'));
      await act(async () => {
        staleRefresh = session.current.refreshFeed();
        await Promise.resolve();
      });
      await waitFor(() => expect(requests).toHaveLength(2));
    }
    session.notify.mockClear();
    let replacement!: Promise<void>;
    await act(async () => {
      replacement = session.current.refreshFeed();
      await Promise.resolve();
    });
    const expectedCalls = withCache ? 3 : 2;
    await waitFor(() => expect(requests).toHaveLength(expectedCalls));
    const replacedRequest = requests[withCache ? 1 : 0];
    const finalRequest = requests.at(-1)!;

    expect(replacedRequest.signal.aborted).toBe(true);
    await resolveInAct(finalRequest.deferred, response('replacement'), replacement, staleRefresh);

    await waitFor(() => expect(session.items[0]?.id).toBe('replacement'));
    expect(session.notify).not.toHaveBeenCalledWith('列表正在更新');
  });

  it('does not replay a cached partial error on returning to Feed or retaining a page across a scope change', async () => {
    const readGateway = feedGateway({
      getFeed: jest.fn(async () =>
        feedPage(
          [feedTopic('linuxdo', 'partial-page-topic', '可用来源主题', { createdAt: '2026-07-26T00:00:00.000Z' })],
          {
            errors: ordinaryError('v2ex', 'V2EX 暂时不可用')
          }
        )
      )
    });
    const session = await mountFeedRuntime({ identityBarriers: [], readGateway });
    await waitFor(() => expect(session.notify).toHaveBeenCalledTimes(1));
    expect(readGateway.getFeed).toHaveBeenCalledTimes(1);

    await session.updateInAct({ active: false });
    await session.updateInAct({ active: true });

    await actAndWait(() => new Promise((resolve) => setTimeout(resolve, 0)));
    expectCalledOnce({ getFeed: readGateway.getFeed, notify: session.notify });
    const next = Promise.withResolvers<FeedResponse>();
    jest.mocked(readGateway.getFeed).mockImplementationOnce(() => next.promise);
    await session.updateInAct({ identityBarriers: ['nodeseek'] });
    await waitFor(() => expect(readGateway.getFeed).toHaveBeenCalledTimes(2));
    try {
      expect(session.items.map((topic) => topic.id)).toEqual(['partial-page-topic']);
      expect(session.notify).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => next.resolve(lastTopicPage([])));
    }
  });

  it.each(['unchanged', 'changed'] as const)(
    'aborts the owned Feed request on leaving and resumes the %s session on return',
    async (mode) => {
      const pendingFeed = Promise.withResolvers<FeedResponse>();
      const getFeed = jest.fn(async (_request: { signal: AbortSignal }) => pendingFeed.promise);
      const session = await mountFeedRuntime({ getFeed });
      await waitFor(() => expect(getFeed).toHaveBeenCalledTimes(1));

      await session.update({ active: false });
      await waitFor(() => expect(getFeed.mock.calls[0]?.[0].signal.aborted).toBe(true));

      await session.update(mode === 'changed' ? { sessionEpochs: advanceEpoch('linuxdo') } : {});
      await resolveInAct(pendingFeed, verificationRequiredPage('linuxdo', '离开页面后的旧请求'));
      expect(getFeed).toHaveBeenCalledTimes(1);
      expect(session.showLinuxDoVerification).not.toHaveBeenCalled();
      const restoredTopics: Topic[] = sourceValues.map((source) =>
        feedTopic(source, `restored-${source}`, `${source} restored`, {
          url: `https://${source}.test/restored`,
          createdAt: '2026-07-26T00:00:00.000Z'
        })
      );
      getFeed.mockResolvedValueOnce(lastTopicPage(restoredTopics));
      await session.updateInAct({ active: true });
      await waitFor(() => expect(session.items).toEqual(restoredTopics));
      expect(getFeed).toHaveBeenCalledTimes(2);
      expect(getFeed.mock.calls[1][0].signal.aborted).toBe(false);
      expect(session.current).toMatchObject({ feedOutcomeKind: 'data', feedBusy: false });
      expect(session.notify).not.toHaveBeenCalled();
      expect(session.showNodeSeekVerification).not.toHaveBeenCalled();
      expect(session.showYaohuoLogin).not.toHaveBeenCalled();
    }
  );

  async function waitForCategoryAbort({ signal }: { signal: AbortSignal }) {
    return new Promise<CategoryList<never>>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    });
  }
  it('pauses categories during verification without canceling the primary Feed read', async () => {
    const getCategories = jest
      .fn(async (_request: { signal: AbortSignal }) => ({ items: [], errors: {} }))
      .mockImplementationOnce(waitForCategoryAbort);
    const pendingFeed = Promise.withResolvers<LastFeedPage<never>>();
    const getFeed = jest.fn(async (_request: { signal: AbortSignal }) => pendingFeed.promise);
    const session = await mountFeedRuntime({ getCategories, getFeed });
    await waitFor(() => {
      expect(getCategories).toHaveBeenCalledTimes(4);
      expect(getFeed).toHaveBeenCalledTimes(1);
    });

    await session.update({ accountSurfaceActive: true });
    await waitFor(() => expect(getCategories.mock.calls[0]?.[0].signal.aborted).toBe(true));
    expect(getFeed.mock.calls[0]?.[0].signal.aborted).toBe(false);
    expect(getCategories).toHaveBeenCalledTimes(4);

    await session.update({ accountSurfaceActive: false });
    await waitFor(() => expect(getCategories).toHaveBeenCalledTimes(5));
    expect(getFeed).toHaveBeenCalledTimes(1);

    await resolveInAct(pendingFeed, lastTopicPage([]));
  });

  it('starts aggregate public lanes without waiting for account bootstrap', async () => {
    const topic: Topic = feedTopic('v2ex', 'public-bootstrap', '公开启动主题', {
      createdAt: '2026-08-10T00:00:00.000Z'
    });
    const getCategories = mockGetCategories();
    const getFeed = mockGetFeed(async () => lastTopicPage([topic]));
    const session = await mountFeedRuntime({
      identityBarriers: sessionSources,
      getCategories,
      getFeed
    });

    await waitFor(() => expect(getFeed).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(getCategories).toHaveBeenCalledTimes(4));
    await session.waitForItems(topic);
    expect(getFeed.mock.calls[0]?.[1]?.plan).toMatchObject({
      sites: [
        { source: 'v2ex', cacheScope: 'public:omit' },
        { source: 'linuxdo', cacheScope: 'public:omit' },
        { source: 'nodeseek', cacheScope: 'public:omit' },
        { source: 'yaohuo', cacheScope: 'blocked:identity-pending' }
      ]
    });
  });

  function mountInitialEpoch(getFeed: ReadGateway['getFeed']) {
    return mountFeedRuntime({ identityBarriers: [], sessionEpochs: initialForumSessionEpochs, getFeed });
  }
  it('keeps unrelated single-source pagination active during aggregate reconciliation', async () => {
    const topics = [1, 2].map((page) =>
      feedTopic('v2ex', `single-source-page-${page}`, `单站第 ${page} 页`, { createdAt: '2026-07-27T00:00:00.000Z' })
    );
    const getFeed = mockGetFeed(async ({ page = 1, source }) => {
      if (source !== 'v2ex') return lastTopicPage([]);
      return page === 1 ? firstFeedPage([topics[0]], 'v2ex-next') : lastTopicPage([topics[1]]);
    });
    const session = await mountInitialEpoch(getFeed);

    await waitFor(() => expect(getFeed).toHaveBeenCalledTimes(1));
    await session.switchSource('v2ex');
    await waitFor(() => {
      expect(session.current.feedSource).toBe('v2ex');
      expect(session.items).toEqual([topics[0]]);
    });

    await session.update({ identityBarriers: [...sessionSources], sessionEpochs: advanceEpoch('nodeseek') });

    const loadOutcome = await act(async () => await session.current.loadFeed());
    expect(loadOutcome).toBe('completed');
    await waitFor(() => expect(session.items).toEqual(topics));
    expect(getFeed.mock.calls.at(-1)?.[0]).toMatchObject({ cursor: 'v2ex-next', page: 2, source: 'v2ex' });
  });

  it('makes a saved authenticated recovery stale when the public plan takes ownership', async () => {
    const topic = feedTopic('linuxdo', 'saved-recovery-topic', '旧恢复命令不可越过新事务', {
      createdAt: '2026-07-27T00:00:00.000Z'
    });
    const getFeed = mockGetFeed(async ({ page = 1, source }) => {
      if (source !== 'linuxdo') return lastTopicPage([]);
      return page === 1
        ? firstFeedPage([topic], 'saved-recovery-cursor')
        : feedPage([], {
            errors: verificationError('linuxdo'),
            hasMore: true,
            nextCursor: 'saved-recovery-cursor',
            nextPage: 2
          });
    });
    const session = await mountFeedRuntime({ identityBarriers: [], getFeed });

    await waitFor(() => expect(getFeed).toHaveBeenCalledTimes(1));
    await session.switchSource('linuxdo');
    await session.waitForItems(topic);
    const loadOutcome = await act(async () => await session.current.loadFeed());
    expect(loadOutcome).toBe('failed');
    await waitFor(() => expect(session.showLinuxDoVerification).toHaveBeenCalledTimes(1));
    const recovery = session.showLinuxDoVerification.mock.calls[0]?.[1];
    expect(recovery).toBeDefined();
    expect(getFeed.mock.calls.filter(([request]) => request.source === 'linuxdo')).toHaveLength(2);

    await session.update({ identityBarriers: ['linuxdo'] });

    const recoveryOutcome = await act(async () => await recovery!.resume());
    expect(recoveryOutcome).toBe('stale');
    expect(getFeed.mock.calls.filter(([request]) => request.source === 'linuxdo')).toHaveLength(3);
    expect(getFeed.mock.calls.at(-1)?.[1]).toMatchObject({ plan: { cacheScope: 'public:omit' } });
  });

  it('keeps shared categories on Search without starting Feed and cancels them after leaving both owners', async () => {
    const getCategories = jest.fn(waitForCategoryAbort);
    const getFeed = mockGetFeed();
    const session = await mountFeedRuntime({
      active: false,
      catalogActive: true,
      getCategories,
      getFeed
    });
    await waitFor(() => expect(getCategories).toHaveBeenCalledTimes(4));
    expect(getFeed).not.toHaveBeenCalled();
    expect(getCategories.mock.calls.every(([{ signal }]) => !signal.aborted)).toBe(true);

    await session.update({ catalogActive: false });
    await waitFor(() => expect(getCategories.mock.calls.every(([{ signal }]) => signal.aborted)).toBe(true));
    expect(getFeed).not.toHaveBeenCalled();
  });

  it('does not replay a stale single-source category panel when shared categories settle on Search', async () => {
    const sharedCategories = Promise.withResolvers<CategoryList<never>>();
    const getCategories = jest.fn(async ({ source }: { source: string }) => {
      if (source !== 'nodeseek') return sharedCategories.promise;
      throw cloudflareError('NodeSeek 分类需要验证', { source: 'nodeseek' });
    });
    const session = await mountFeedRuntime({ catalogActive: true, getCategories });
    await session.switchSource('nodeseek');
    await waitFor(() => expect(session.showNodeSeekVerification).toHaveBeenCalledTimes(1));
    session.showNodeSeekVerification.mockClear();

    await session.update({ active: false });
    await actRejectAndWait(
      sharedCategories,
      () => sharedCategories.promise.catch(() => undefined),
      new Error('共享分类读取失败')
    );

    await actAndWait(() => Promise.resolve());
    expect(session.showNodeSeekVerification).not.toHaveBeenCalled();
  });

  function challengedReads(
    site: Source,
    load: (op: 'categories' | 'feed') => Promise<void>,
    data?: { category: Category; topic: Topic }
  ) {
    return feedGateway({
      getCategories: async ({ source }) => {
        if (source !== site) return { items: [] };
        await load('categories');
        return { items: data ? [data.category] : [] };
      },
      getFeed: async ({ source }) => {
        if (source !== site) return lastTopicPage([]);
        await load('feed');
        return lastTopicPage(data ? [data.topic] : []);
      }
    });
  }

  it.each(['nodeseek', 'yaohuo'] as const)(
    'resumes the %s list and directory together for each challenge order',
    async (site) => {
      for (const order of ['cached-directory', 'list-first', 'together'] as const) {
        const present = jest.fn<void, [message?: string, recovery?: ReadRecovery]>();
        const category: Category = { source: site, id: '7', name: '版块' };
        const topic = feedTopic(site, '7', '主题');
        const second = Promise.withResolvers<void>();
        let verified = false;
        const load = jest.fn(async (kind: 'categories' | 'feed') => {
          if ((kind === 'categories' && order === 'list-first') || (kind === 'feed' && order === 'cached-directory'))
            await second.promise;
          if (!verified) throw cloudflareError();
        });
        const gateway = challengedReads(site, load, { category, topic });
        const visiblePatch = (visible: boolean) => ({ accountSurfaceActive: visible });
        const session = await mountFeedRuntime({
          readGateway: gateway,
          catalogActive: order === 'cached-directory',
          requestYaohuoVerification: present,
          showNodeSeekVerification: present,
          ...visiblePatch(false)
        });
        try {
          if (order === 'cached-directory') await waitFor(() => expect(load).toHaveBeenCalledWith('categories'));
          await session.switchSource(site);
          await waitFor(() => expect(present).toHaveBeenCalledTimes(1));
          const recovery = present.mock.calls[0][1]!;
          await session.update(visiblePatch(true));
          await act(async () => second.resolve());
          await waitFor(() => expect(session.current.feedOutcomeKind).toBe('auth'));
          expect(load).toHaveBeenCalledTimes(2);
          verified = true;
          await act(async () => expect(await recovery.resume()).toBe('completed'));
          await session.update(visiblePatch(false));
          expect(load.mock.calls.map(([op]) => op).sort()).toEqual(['categories', 'categories', 'feed', 'feed']);
          await session.waitForItems(topic);
          expect(session.current.categories).toContainEqual(category);
          expect(present).toHaveBeenCalledTimes(1);
        } finally {
          second.resolve();
          await session.unmount();
        }
      }
    }
  );

  it.each(['switch', 'rejected'] as const)('stops a dual challenge before the second read on %s', async (scenario) => {
    const delayed = Promise.withResolvers<void>();
    const read = jest.fn(async () => {
      if (read.mock.calls.length === 3) {
        await delayed.promise;
        if (scenario === 'switch') return;
      }
      throw cloudflareError();
    });
    const gateway = challengedReads('nodeseek', read);
    const session = await mountFeedRuntime({ readGateway: gateway, catalogActive: false });
    try {
      await session.switchSource('nodeseek');
      await waitFor(() => expect(session.showNodeSeekVerification).toHaveBeenCalledTimes(1));
      expect(read).toHaveBeenCalledTimes(2);
      const recovery = session.showNodeSeekVerification.mock.calls[0][1]!;
      const { pending: resumed } = await actStart(() => recovery.resume());
      expect(read).toHaveBeenCalledTimes(3);
      if (scenario === 'switch') await session.switchSource('v2ex');
      await act(async () => {
        delayed.resolve();
        expect(await resumed).toBe(scenario === 'switch' ? 'stale' : 'verification-required');
      });
      expect(read).toHaveBeenCalledTimes(3);
      expect(session.showNodeSeekVerification).toHaveBeenCalledTimes(1);
    } finally {
      delayed.resolve();
      await session.unmount();
    }
  });

  it.each(['cancel', 'continue', 'challenged', 'refresh-challenged'] as const)(
    'scopes Yaohuo category verification to the failed read on %s',
    async (action) => {
      const category = { source: 'yaohuo' as const, id: 'life', name: '生活' };
      const read = jest.fn(async () => {
        if (
          read.mock.calls.length === 1 ||
          action === 'challenged' ||
          (action === 'refresh-challenged' && read.mock.calls.length === 2)
        )
          throw cloudflareError();
        return { items: [category], errors: {} };
      });
      const session = await mountFeedRuntime({
        catalogActive: action !== 'continue',
        getCategories: async ({ source }) => (source === 'yaohuo' ? read() : { items: [] }),
        accountSurfaceActive: false
      });
      await session.switchSource('yaohuo');
      await waitFor(() => expect(session.requestYaohuoVerification).toHaveBeenCalledTimes(1));
      const recovery = session.requestYaohuoVerification.mock.calls[0][1]!;
      expect(recovery.queryKey.slice(0, 3)).toEqual(['forum', 'yaohuo', 'categories']);
      await session.update({ accountSurfaceActive: true });
      await act(async () => {
        onlineManager.setOnline(false);
        onlineManager.setOnline(true);
      });
      expect(read).toHaveBeenCalledTimes(1);
      await session.update({ accountSurfaceActive: false });
      const canceled = action === 'cancel' || action === 'refresh-challenged';
      if (!canceled) {
        await act(async () =>
          expect(await recovery.resume()).toBe(action === 'continue' ? 'completed' : 'verification-required')
        );
      }
      expect(read).toHaveBeenCalledTimes(canceled ? 1 : 2);
      expect(session.requestYaohuoVerification).toHaveBeenCalledTimes(1);
      if (canceled) {
        await session.refresh();
        expect(read).toHaveBeenCalledTimes(2);
        if (action === 'cancel') {
          await waitFor(() => expect(session.current.categories).toContainEqual(category));
          expect(session.requestYaohuoVerification).toHaveBeenCalledTimes(1);
        } else {
          await waitFor(() => expect(session.requestYaohuoVerification).toHaveBeenCalledTimes(2));
          await act(async () =>
            expect(await session.requestYaohuoVerification.mock.calls[1][1]!.resume()).toBe('completed')
          );
          expect(read).toHaveBeenCalledTimes(3);
        }
      }
      await session.switchSource('linuxdo');
      expect(await recovery.resume()).toBe('stale');
    }
  );

  it('skips the background Feed refresh when Yaohuo verification is visible', async () => {
    const getFeed = jest.fn(async () => lastTopicPage([]));
    const session = await mountFeedRuntime({
      getFeed,
      accountSurfaceActive: false,
      isAtTop: () => true
    });
    await waitFor(() => expect(getFeed).toHaveBeenCalledTimes(1));
    const now = jest.spyOn(Date, 'now');
    try {
      for (const challenge of [true, false]) {
        await session.update({ accountSurfaceActive: challenge });
        await setFeedFocus(false);
        now.mockReturnValue(Date.now() + 31 * 60_000);
        await setFeedFocus(true);
        expect(getFeed).toHaveBeenCalledTimes(challenge ? 1 : 2);
      }
    } finally {
      now.mockRestore();
      focusManager.setFocused(undefined);
    }
  });

  it('offers a scoped Yaohuo Feed read after a website challenge', async () => {
    const read = jest.fn().mockRejectedValueOnce(cloudflareError()).mockResolvedValue(lastTopicPage([]));
    const session = await mountFeedRuntime({
      getFeed: async ({ source }) => (source === 'yaohuo' ? read() : lastTopicPage([]))
    });
    await session.switchSource('yaohuo');
    await waitFor(() => expect(session.requestYaohuoVerification).toHaveBeenCalledTimes(1));
    const recovery = session.requestYaohuoVerification.mock.calls[0][1]!;
    expect(recovery).toBeDefined();
    await act(async () => expect(await recovery.resume()).toBe('completed'));
    expect(read).toHaveBeenCalledTimes(2);
    await session.switchSource('linuxdo');
    expect(await recovery.resume()).toBe('stale');
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('opens Yaohuo login once per explicit Feed intent', async () => {
    let identityBarriers: SessionSource[] = [];
    const category: Category = { source: 'yaohuo', id: 'life', name: '生活' };
    const getFeed = jest.fn(async ({ source }: { source: string }) => {
      if (source !== 'yaohuo') return lastTopicPage([]);
      const identityPending = identityBarriers.includes('yaohuo');
      throw Object.assign(new Error(identityPending ? '正在核对妖火登录状态' : '请先登录该内容源'), {
        kind: identityPending ? 'identity-pending' : 'login-required'
      });
    });
    const session = await mountFeedRuntime({
      anonymousSources: ['yaohuo'],
      identityBarriers,
      getCategories: jest.fn(async ({ source }: { source: Source }) => ({
        items: source === 'yaohuo' ? [category] : [],
        errors: {}
      })),
      getFeed
    });

    await session.switchSource('yaohuo');
    await waitFor(() => expect(session.showYaohuoLogin).toHaveBeenCalledTimes(1));

    const readsBeforeOpen = getFeed.mock.calls.length;
    identityBarriers = ['yaohuo'];
    await session.update({ identityBarriers });
    await waitFor(() => expect(getFeed.mock.calls.length).toBeGreaterThan(readsBeforeOpen));
    await waitFor(() => expect(session.current.feedOutcomeKind).toBe('error'));
    expect(session.showYaohuoLogin).toHaveBeenCalledTimes(1);

    const readsBeforeClose = getFeed.mock.calls.length;
    identityBarriers = [];
    await session.update({ identityBarriers });
    await waitFor(() => expect(getFeed.mock.calls.length).toBeGreaterThan(readsBeforeClose));
    await waitFor(() => expect(session.current.feedOutcomeKind).toBe('auth'));
    await waitFor(() =>
      expect(
        appQueryClient
          .getQueryCache()
          .findAll({ queryKey: ['forum', 'yaohuo', 'feed'] })
          .some((query) => query.getObserversCount() > 0 && query.state.fetchStatus === 'idle')
      ).toBe(true)
    );
    expect(session.showYaohuoLogin).toHaveBeenCalledTimes(1);

    await act(async () => session.current.refreshFeed());
    await waitFor(() => expect(session.showYaohuoLogin).toHaveBeenCalledTimes(2));

    await waitFor(() => expect(session.current.categories).toContainEqual(category));
    await act(async () => session.current.setCategoryFilter(category.id));
    await waitFor(() => expect(session.showYaohuoLogin).toHaveBeenCalledTimes(3));
    const readsBeforeSameCategory = getFeed.mock.calls.length;
    await act(async () => session.current.setCategoryFilter(category.id));
    expect(getFeed).toHaveBeenCalledTimes(readsBeforeSameCategory);
    expect(session.showYaohuoLogin).toHaveBeenCalledTimes(3);

    const previousRefresh = session.current.refreshFeed;
    await session.switchSource('linuxdo');
    await session.switchSource('yaohuo');
    await waitFor(() => expect(session.showYaohuoLogin).toHaveBeenCalledTimes(4));
    const currentReads = getFeed.mock.calls.length;
    await act(async () => previousRefresh());
    expect(getFeed).toHaveBeenCalledTimes(currentReads);
    expect(session.showYaohuoLogin).toHaveBeenCalledTimes(4);
    await act(async () => session.current.refreshFeed());
    await waitFor(() => expect(session.showYaohuoLogin).toHaveBeenCalledTimes(5));
  });

  it('keeps an unrelated source request and categories intact when another credential session changes', async () => {
    const v2exTopic = feedTopic('v2ex', 'v2ex-current', 'V2EX 当前请求');
    const v2exFeed = Promise.withResolvers<LastFeedPage<typeof v2exTopic>>();
    const getCategories = jest.fn(async ({ source }: { source: string }) => ({
      items: source === 'v2ex' ? [{ source: 'v2ex' as const, id: 'go', name: 'Go' }] : [],
      errors: {}
    }));
    const getFeed = jest.fn(async ({ source }: { source: string }) =>
      source === 'v2ex' ? v2exFeed.promise : lastTopicPage([])
    );
    const session = await mountFeedRuntime({ getCategories, getFeed });

    await session.switchSource('v2ex');
    await waitForFeedRequest(getFeed, 'v2ex');
    await waitFor(() =>
      expect(session.current.categories).toContainEqual(expect.objectContaining({ source: 'v2ex', id: 'go' }))
    );

    await act(async () => {
      resetForumSourceQueries('nodeseek', appQueryClient);
    });

    expect(session.current.categories).toContainEqual(expect.objectContaining({ source: 'v2ex', id: 'go' }));
    expect(session.current.feedBusy).toBe(true);

    await resolveSingleTopicFeed(v2exFeed, v2exTopic);
    await session.waitForItems(v2exTopic);
  });

  it('reloads the active source and aggregate presentation after a credential session changes', async () => {
    const oldTopic = feedTopic('nodeseek', 'old', '旧账号主题', { author: 'old-user' });
    const newTopic = { ...oldTopic, id: 'new', title: '新账号主题', author: 'new-user' };
    let nodeSeekReads = 0;
    const session = await mountFeedRuntime({
      sessionEpochs: initialForumSessionEpochs,
      getFeed: mockGetFeed(async ({ source }) => {
        if (source !== 'nodeseek') return lastTopicPage([]);
        return lastTopicPage([++nodeSeekReads === 1 ? oldTopic : newTopic]);
      })
    });

    await session.switchSource('nodeseek');
    await session.waitForItems(oldTopic);

    await session.resetSourceEpoch('nodeseek');

    await session.waitForItems(newTopic);
    expect(nodeSeekReads).toBe(2);
  });

  it('never exposes a warm private feed before this runtime confirms its source identity', async () => {
    const oldPrivateTopic = feedTopic('nodeseek', 'previous-runtime-private', '上次运行的私有主题');
    const safeTopic = feedTopic('v2ex', 'current-runtime-public', '本次运行的公开主题');
    const safeRead = Promise.withResolvers<LastFeedPage<typeof safeTopic>>();
    const readGateway = feedGateway({ getFeed: jest.fn(async () => safeRead.promise) });
    appQueryClient.clear();
    appQueryClient.setQueryData(initialAggregateFeedKey(), cachedFeed([oldPrivateTopic]));
    const renderedKeys: string[][] = [];
    const session = await mountFeedRuntime(
      { identityBarriers: sessionSources, readGateway },
      { keepCache: true, onRender: (controller) => renderedKeys.push(controller.activeFeedState.items.map(topicKey)) }
    );

    await waitFor(() => expect(readGateway.getFeed).toHaveBeenCalledTimes(1));
    expect(renderedKeys.some((keys) => keys.includes(topicKey(oldPrivateTopic)))).toBe(false);

    await resolveSingleTopicFeed(safeRead, safeTopic);
    await session.waitForItems(safeTopic);
  });

  async function mountCachedV2ex(cached: Topic, getFeed: ReadGateway['getFeed'], extra?: Topic) {
    appQueryClient.clear();
    appQueryClient.setQueryData(initialAggregateFeedKey(), cachedFeed([]));
    appQueryClient.setQueryData(sourceFeedKey('v2ex'), cachedFeed([cached]));
    if (extra) {
      appQueryClient.setQueryData(sourceFeedKey('v2ex', { feedFilter: 'latest' }), cachedFeed([extra]));
      appQueryClient.setQueryData(sourceFeedKey('v2ex', { category: 'qna' }), cachedFeed([extra]));
    }
    const session = await mountFeedRuntime({ getFeed }, { keepCache: true });
    await actAndWait(() => Promise.resolve());
    expect(getFeed).not.toHaveBeenCalled();
    await session.switchSource('v2ex');
    return session;
  }

  it('discards target Feed caches and requests fresh data on every activation', async () => {
    const cachedTopic: Topic = feedTopic('v2ex', 'cached-v2ex', '不应回显的 V2EX 缓存', {
      createdAt: '2026-07-30T00:00:00.000Z'
    });
    const cachedLatestTopic = { ...cachedTopic, id: 'cached-v2ex-latest', title: '不应保留的最新缓存' };
    const firstFreshTopic = { ...cachedTopic, id: 'fresh-v2ex-1', title: '第一次新请求' };
    const secondFreshTopic = { ...cachedTopic, id: 'fresh-v2ex-2', title: '第二次新请求' };
    const firstV2exRead = Promise.withResolvers<LastFeedPage<Topic>>();
    const secondV2exRead = Promise.withResolvers<LastFeedPage<Topic>>();
    let v2exReadCount = 0;
    const getFeed = jest.fn(async ({ source }: Parameters<ReadGateway['getFeed']>[0]) => {
      if (source !== 'v2ex') return lastTopicPage([]);
      v2exReadCount += 1;
      return v2exReadCount === 1 ? firstV2exRead.promise : secondV2exRead.promise;
    });
    const latestV2exKey = sourceFeedKey('v2ex', { feedFilter: 'latest' });
    const categoryV2exKey = sourceFeedKey('v2ex', { category: 'qna' });
    const session = await mountCachedV2ex(cachedTopic, getFeed, cachedLatestTopic);
    await waitFor(() => expect(v2exReadCount).toBe(1));
    expect(session.items).toEqual([]);
    expect(appQueryClient.getQueryData(latestV2exKey)).toBeUndefined();
    expect(appQueryClient.getQueryData(categoryV2exKey)).toBeUndefined();

    await resolveSingleTopicFeed(firstV2exRead, firstFreshTopic);
    await session.waitForItems(firstFreshTopic);

    await session.switchSource('v2ex');
    expect(v2exReadCount).toBe(1);
    expect(session.items).toEqual([firstFreshTopic]);

    await session.switchSource('nodeseek');
    await waitFor(() => expect(session.current.feedSource).toBe('nodeseek'));

    await session.switchSource('v2ex');
    await waitFor(() => expect(v2exReadCount).toBe(2));
    expect(session.items).toEqual([]);

    await resolveSingleTopicFeed(secondV2exRead, secondFreshTopic);
    await session.waitForItems(secondFreshTopic);
  });

  it('exposes cached target categories before that source becomes active', async () => {
    const cachedTargetCategory: Category = {
      source: 'nodeseek',
      id: 'cached-target-category',
      name: '目标站缓存分类'
    };
    appQueryClient.clear();
    appQueryClient.setQueryData(sourceCategoriesKey('nodeseek'), { items: [cachedTargetCategory], errors: {} });
    const session = await mountFeedRuntime({}, { keepCache: true });

    expect(session.current.categories).toEqual([cachedTargetCategory]);
    expect((session.current as typeof session.current & { feedCategories?: Category[] }).feedCategories).toEqual([
      cachedTargetCategory
    ]);
  });

  it('requests every selected source and keeps late results route-bound', async () => {
    const createdAt = '2026-07-30T00:00:00.000Z';
    const cachedTopic: Topic = feedTopic('v2ex', 'cached-selected', '不得复用的温缓存目标', { createdAt });
    const lateTopic: Topic = feedTopic('nodeseek', 'late-selected', '迟到的 NodeSeek 结果', { createdAt });
    const finalTopic: Topic = feedTopic('linuxdo', 'final-selected', '最终 linux.do 结果', { createdAt });
    const lateRead = Promise.withResolvers<LastFeedPage<Topic>>();
    const finalRead = Promise.withResolvers<LastFeedPage<Topic>>();
    let v2exReadCount = 0;
    const getFeed = jest.fn(async ({ source }: Parameters<ReadGateway['getFeed']>[0]) => {
      if (source === 'v2ex') {
        v2exReadCount += 1;
        return lastTopicPage([
          { ...cachedTopic, id: `fresh-v2ex-${v2exReadCount}`, title: `V2EX 新请求 ${v2exReadCount}` }
        ]);
      }
      if (source === 'nodeseek') return lateRead.promise;
      if (source === 'linuxdo') return finalRead.promise;
      throw new Error(`unexpected Feed request: ${source}`);
    });
    const session = await mountCachedV2ex(cachedTopic, getFeed);
    await waitFor(() => expect(session.items[0]?.title).toBe('V2EX 新请求 1'));
    expect(getFeed).toHaveBeenCalledTimes(1);

    await session.switchSource('nodeseek');
    await waitFor(() => expect(getFeed).toHaveBeenCalledTimes(2));
    expect(getFeed).toHaveBeenLastCalledWith(expect.objectContaining({ source: 'nodeseek' }), expect.any(Object));
    const nodeSeekControls = {
      setCategory: session.current.setCategoryFilter,
      setFilter: session.current.setFeedFilter
    };

    await session.switchSource('linuxdo');
    await waitFor(() => expect(getFeed).toHaveBeenCalledTimes(3));

    await act(async () => {
      nodeSeekControls.setCategory('daily');
      nodeSeekControls.setFilter('replyTime');
      lateRead.resolve(lastTopicPage([lateTopic]));
      await lateRead.promise;
    });
    expect(session.current).toMatchObject({ feedSource: 'linuxdo', categoryFilter: '', feedFilter: 'latest' });
    expect(session.items).not.toContainEqual(lateTopic);

    await resolveSingleTopicFeed(finalRead, finalTopic);
    await session.waitForItems(finalTopic);

    await session.switchSource('v2ex');
    await waitFor(() => expect(session.items[0]?.title).toBe('V2EX 新请求 2'));
    expect(getFeed).toHaveBeenCalledTimes(4);
  });

  it('isolates switched public Feed and category reads from authenticated caches', async () => {
    const oldPrivateTopic = feedTopic('nodeseek', 'previous-runtime-single-source', '上次运行的单站私有主题');
    const getFeed = mockGetFeed();
    appQueryClient.clear();
    appQueryClient.setQueryData(
      sourceFeedKey('nodeseek', { feedFilter: 'postTime', readPlanScope: 'authenticated:0' }),
      cachedFeed([oldPrivateTopic])
    );
    appQueryClient.setQueryData(sourceCategoriesKey('nodeseek'), {
      items: [{ source: 'nodeseek', id: 'private', name: '上次运行的私有分类' }],
      errors: {}
    });
    const session = await mountFeedRuntime({ identityBarriers: ['nodeseek'], getFeed }, { keepCache: true });

    await session.switchSource('nodeseek');

    expect(session.items).toEqual([]);
    expect(session.current).toMatchObject({ categories: [], feedCategories: [] });
    expect(getFeed.mock.calls.some(([request]) => request.source === 'nodeseek')).toBe(true);
    expect(getFeed.mock.calls.at(-1)?.[1]).toMatchObject({ plan: { cacheScope: 'public:omit' } });

    await session.updateInAct({});

    expect(session.items).toEqual([]);
    expect(session.current).toMatchObject({ categories: [], feedCategories: [] });

    await session.updateInAct({ identityBarriers: [] });

    await waitFor(() =>
      expect(getFeed.mock.calls.filter(([request]) => request.source === 'nodeseek')).toHaveLength(2)
    );
    expect(getFeed.mock.calls.at(-1)?.[1]).toMatchObject({ plan: { cacheScope: 'authenticated:0' } });
    expect(session.items).toEqual([]);
  });

  it('does not project an authenticated error into a pending public Feed', async () => {
    const staleError = Object.assign(new Error('上次运行的验证错误'), {
      kind: 'verification-required' as const,
      source: 'nodeseek' as const,
      verificationRequired: true
    });
    appQueryClient.clear();
    const fail = async () => {
      throw staleError;
    };
    await appQueryClient
      .infiniteQuery({
        queryKey: sourceFeedKey('nodeseek', { feedFilter: 'postTime', readPlanScope: 'authenticated:0' }),
        initialPageParam: { page: 1 },
        getNextPageParam: () => undefined,
        queryFn: fail
      })
      .catch(() => undefined);
    await appQueryClient.query({ queryKey: sourceCategoriesKey('nodeseek'), queryFn: fail }).catch(() => undefined);
    const session = await mountFeedRuntime({ identityBarriers: ['nodeseek'] }, { keepCache: true });

    await act(async () => {
      session.current.changeFeedSource('nodeseek');
      await Promise.resolve();
    });

    await waitFor(() => expect(session.current.feedBusy).toBe(false));
    expect(session.current.feedOutcomeKind).toBe('empty');
    expectNoCalls({ notify: session.notify, showNodeSeekVerification: session.showNodeSeekVerification });
  });

  it('aborts an in-flight aggregate plan before a narrower plan takes ownership', async () => {
    const safeTopic = feedTopic('v2ex', 'in-flight-bootstrap-safe', '启动中的公开主题');
    const safeRead = Promise.withResolvers<LastFeedPage<typeof safeTopic>>();
    const nextRead = Promise.withResolvers<LastFeedPage<typeof safeTopic>>();
    const firstAbort = jest.fn();
    const getFeed = mockGetFeed(async () => nextRead.promise).mockImplementationOnce(async ({ signal }) => {
      signal?.addEventListener('abort', firstAbort, { once: true });
      return safeRead.promise;
    });
    const session = await mountFeedRuntime({ identityBarriers: ['nodeseek', 'linuxdo'], getFeed });
    await waitFor(() => expect(getFeed).toHaveBeenCalledTimes(1));

    await session.update({ identityBarriers: ['linuxdo'] });

    expect(firstAbort).toHaveBeenCalledTimes(1);
    expect(getFeed).toHaveBeenCalledTimes(2);

    await resolveSingleTopicFeed(safeRead, safeTopic);
    expect(session.items).toEqual([]);

    await resolveSingleTopicFeed(nextRead, safeTopic);
    await session.waitForItems(safeTopic);
  });

  it('does not roll back to older warm aggregate lists when the last startup barrier clears', async () => {
    const createdAt = '2026-07-19T00:00:00.000Z';
    const oldSafeTopic = feedTopic('v2ex', 'warm-safe-old', '上次运行的公开主题', { createdAt });
    const safeTopic = feedTopic('v2ex', 'bootstrap-safe-new', '本次启动的公开主题', { createdAt });
    const fullTopic = feedTopic('nodeseek', 'bootstrap-full-new', '身份确认后的完整主题', { createdAt });
    const oldSafeCategory = { source: 'nodeseek' as const, id: 'warm-category-old', name: '上次运行的公开分类' };
    const safeCategory = { source: 'v2ex' as const, id: 'bootstrap-category-new', name: '本次启动的公开分类' };
    const fullCategory = { source: 'nodeseek' as const, id: 'bootstrap-category-full', name: '身份确认后的完整分类' };
    const fullRead = Promise.withResolvers<LastFeedPage<typeof fullTopic>>();
    const fullCategoriesRead = Promise.withResolvers<CategoryList<typeof safeCategory | typeof fullCategory>>();
    const getCategories = mockGetCategories(async (request, context) => {
      if (request?.source === 'v2ex') return { items: [safeCategory], errors: {} };
      if (request?.source === 'nodeseek' && context?.plan?.cacheScope?.startsWith('authenticated:'))
        return fullCategoriesRead.promise;
      return { items: [], errors: {} };
    });
    const getFeed = mockGetFeed(async () => fullRead.promise).mockResolvedValueOnce(lastTopicPage([safeTopic]));
    appQueryClient.clear();
    appQueryClient.setQueryData(initialAggregateFeedKey(), cachedFeed([oldSafeTopic]));
    appQueryClient.setQueryData(sourceCategoriesKey('nodeseek'), { items: [oldSafeCategory], errors: {} });
    const renderedKeys: string[][] = [];
    const session = await mountFeedRuntime(
      { identityBarriers: ['nodeseek'], sessionEpochs: initialForumSessionEpochs, getFeed, getCategories },
      { keepCache: true, onRender: (controller) => renderedKeys.push(controller.activeFeedState.items.map(topicKey)) }
    );
    await session.waitForItems(safeTopic);
    await waitFor(() => expect(session.current.categories).toEqual([safeCategory]));
    const firstSafeFrame = renderedKeys.length - 1;

    await session.update({ identityBarriers: [], sessionEpochs: advanceEpoch('nodeseek') });

    await waitFor(() => expect(getFeed).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(getCategories).toHaveBeenCalledTimes(5));
    expect(session.items).toEqual([safeTopic]);
    expect(session.current.categories).toEqual([safeCategory]);
    expect(renderedKeys.slice(firstSafeFrame)).not.toContainEqual([topicKey(oldSafeTopic)]);

    await act(async () => {
      fullRead.resolve(lastTopicPage([fullTopic]));
      fullCategoriesRead.resolve({ items: [fullCategory], errors: {} });
      await Promise.all([fullRead.promise, fullCategoriesRead.promise]);
    });
    await session.waitForItems(fullTopic);
    await waitFor(() => expect(session.current.categories).toEqual([fullCategory, safeCategory]));
  });

  it.each(['success', 'failure'] as const)(
    'keeps the safe list through a %s after the last startup barrier clears',
    async (outcome) => {
      const safeTopic = feedTopic('v2ex', 'bootstrap-safe', '启动期公开主题');
      const fullTopic = feedTopic('nodeseek', 'bootstrap-complete', '身份确认后的主题');
      const retainedTopics: Topic[] = [safeTopic, feedTopic('linuxdo', 'retained-private', '启动期公开主题')];
      const fullRead = Promise.withResolvers<LastFeedPage<typeof fullTopic>>();
      const getFeed = mockGetFeed(async () => fullRead.promise).mockResolvedValueOnce(
        feedPage(retainedTopics, { hasMore: true, nextPage: 2 })
      );
      const renderedKeys: string[][] = [];
      const session = await mountFeedRuntime(
        { identityBarriers: ['nodeseek'], getFeed },
        { onRender: (controller) => renderedKeys.push(controller.activeFeedState.items.map(topicKey)) }
      );

      await waitFor(() => expect(session.items).toEqual(retainedTopics));
      await session.update({ identityBarriers: [] });
      await waitFor(() => expect(getFeed).toHaveBeenCalledTimes(2));

      expect(session.items).toEqual(retainedTopics);
      expect(session.current).toMatchObject({ feedBusy: false, activeFeedState: { hasMore: false } });
      await expect(session.current.loadFeed()).resolves.toBe('stale');
      expect(getFeed).toHaveBeenCalledTimes(2);
      const firstSafeFrame = renderedKeys.findIndex((keys) => keys.includes(topicKey(safeTopic)));
      expect(renderedKeys.slice(firstSafeFrame)).not.toContainEqual([]);

      await act(async () => {
        if (outcome === 'success') fullRead.resolve(lastTopicPage([fullTopic]));
        else fullRead.reject(new Error('replacement failed'));
        await fullRead.promise.catch(() => undefined);
      });
      await waitFor(() => expect(session.current.feedOutcomeKind).toBe(outcome === 'success' ? 'data' : 'partial'));
      expect(session.items).toEqual(outcome === 'success' ? [fullTopic] : retainedTopics);
      expect(session.current).toMatchObject({ feedBusy: false, activeFeedState: { hasMore: false } });
      expect(renderedKeys.slice(firstSafeFrame)).not.toContainEqual([]);
      if (outcome === 'failure') {
        for (const identityBarriers of [['linuxdo'], []] satisfies SessionSource[][]) {
          await session.update({ identityBarriers });
          await waitFor(() => expect(session.current.feedOutcomeKind).toBe('partial'));
          expect(session.items).toEqual([safeTopic]);
          expect(session.current.activeFeedState.hasMore).toBe(false);
        }
      }
    }
  );

  it('returns to Loading when an identity transition has no safe topic to retain', async () => {
    const fullRead = Promise.withResolvers<LastFeedPage<never>>();
    const getFeed = mockGetFeed(async () => fullRead.promise).mockResolvedValueOnce(lastTopicPage([]));
    const session = await mountFeedRuntime({ identityBarriers: ['nodeseek'], getFeed });

    await waitFor(() => expect(session.current.feedBusy).toBe(false));
    await session.update({ identityBarriers: [] });
    await waitFor(() => expect(getFeed).toHaveBeenCalledTimes(2));
    expect(session.current.feedBusy).toBe(true);

    await resolveInAct(fullRead, lastTopicPage([]));
  });

  async function finishCatalogChange<T extends Category>(
    read: PromiseWithResolvers<CategoryList<T>>,
    session: Awaited<ReturnType<typeof mountFeedRuntime>>,
    expected: Category[]
  ) {
    await act(async () => {
      read.resolve({ items: [], errors: {} });
      await read.promise;
      await new Promise((resolve) => setTimeout(resolve, 0));
      await session.rerender();
      await Promise.resolve();
    });
    expect(session.current.categories).toEqual(expected);
  }

  it('keeps unaffected catalogs visible while hiding categories from old account scopes', async () => {
    const safeCategory = { source: 'v2ex' as const, id: 'v2ex', name: 'V2EX' };
    const privateCategory = { source: 'nodeseek' as const, id: 'nodeseek', name: 'NodeSeek' };
    const unchangedCategory = { source: 'linuxdo' as const, id: 'linuxdo', name: 'linux.do' };
    const fullRead =
      Promise.withResolvers<CategoryList<typeof safeCategory | typeof privateCategory | typeof unchangedCategory>>();
    const changedEpochRead = Promise.withResolvers<CategoryList<typeof safeCategory>>();
    let nodeSeekReads = 0;
    const readGateway = feedGateway({
      getCategories: jest.fn(
        async ({ source }: { source: Source }, context?: Parameters<ReadGateway['getCategories']>[1]) => {
          if (source === 'v2ex') return { items: [safeCategory], errors: {} };
          if (source === 'linuxdo')
            return { items: context?.plan?.cacheScope === 'public:omit' ? [] : [unchangedCategory], errors: {} };
          if (source !== 'nodeseek') return { items: [], errors: {} };
          nodeSeekReads += 1;
          if (nodeSeekReads === 1) return { items: [], errors: {} };
          return nodeSeekReads === 2 ? fullRead.promise : changedEpochRead.promise;
        }
      )
    });
    const renderedCategoryKeys: string[][] = [];
    const session = await mountFeedRuntime(
      { identityBarriers: ['nodeseek'], sessionEpochs: initialForumSessionEpochs, readGateway },
      {
        onRender: (controller) =>
          renderedCategoryKeys.push(controller.categories.map((category) => `${category.source}:${category.id}`))
      }
    );

    await waitFor(() => expect(session.current.categories).toEqual([unchangedCategory, safeCategory]));
    await session.update({ identityBarriers: [] });
    await waitFor(() => expect(readGateway.getCategories).toHaveBeenCalledTimes(5));
    expect(session.current.categories).toEqual([unchangedCategory, safeCategory]);

    await resolveInAct(fullRead, { items: [privateCategory], errors: {} });
    await waitFor(() => expect(session.current.categories).toEqual([privateCategory, unchangedCategory, safeCategory]));

    await session.update({ identityBarriers: ['nodeseek', 'linuxdo'] });
    await waitFor(() => expect(readGateway.getCategories).toHaveBeenCalledTimes(6));
    expect(session.current.categories).toEqual([safeCategory]);

    await session.resetSourceEpoch('nodeseek', { identityBarriers: ['linuxdo'] });
    await waitFor(() => expect(readGateway.getCategories).toHaveBeenCalledTimes(7));
    expect(session.current.categories).toEqual([safeCategory]);
    const firstSafeFrame = renderedCategoryKeys.findIndex((keys) => keys.includes('v2ex:v2ex'));
    expect(renderedCategoryKeys.slice(firstSafeFrame)).not.toContainEqual([]);

    await finishCatalogChange(changedEpochRead, session, [safeCategory]);
  });

  it('replaces only the changed source catalog on a direct session epoch change', async () => {
    const changedCategory = { source: 'nodeseek' as const, id: 'direct-private', name: '旧账号分类' };
    const safeCategory = { source: 'v2ex' as const, id: 'direct-safe', name: 'V2EX 分类' };
    const unchangedCategory = { source: 'linuxdo' as const, id: 'direct-unchanged', name: 'linux.do 分类' };
    const changedEpochRead = Promise.withResolvers<CategoryList<typeof safeCategory>>();
    let changedEpoch = false;
    const getCategories = jest.fn(async ({ source }: { source: Source }) => {
      if (source === 'nodeseek')
        return changedEpoch ? changedEpochRead.promise : { items: [changedCategory], errors: {} };
      return {
        items: source === 'v2ex' ? [safeCategory] : source === 'linuxdo' ? [unchangedCategory] : [],
        errors: {}
      };
    });
    const session = await mountFeedRuntime({
      sessionEpochs: initialForumSessionEpochs,
      getCategories
    });

    await waitFor(() => expect(session.current.categories).toEqual([changedCategory, unchangedCategory, safeCategory]));

    const frameBeforeEpochChange = session.current.categories;
    changedEpoch = true;
    await session.resetSourceEpoch('nodeseek');
    await waitFor(() => expect(getCategories).toHaveBeenCalledTimes(5));
    expect(session.current.categories).not.toContainEqual(changedCategory);
    expect(session.current.categories).not.toBe(frameBeforeEpochChange);
    expect(session.current.categories).toEqual([unchangedCategory, safeCategory]);

    await finishCatalogChange(changedEpochRead, session, [unchangedCategory, safeCategory]);
  });

  it('removes old-plan aggregate data across an epoch change', async () => {
    const oldTopic = feedTopic('nodeseek', 'old-account', '旧账号聚合主题');
    const newTopic = feedTopic('v2ex', 'new-epoch', '新世代公开主题');
    const dirtyPublicTopic = feedTopic('v2ex', 'dirty-public', '待对账期间刷新的公开主题');
    const unchangedManagedTopic = feedTopic('linuxdo', 'unchanged-managed', '未变化来源主题');
    const dirtyRead = Promise.withResolvers<FeedResponse>();
    const newEpochRead = Promise.withResolvers<LastFeedPage<typeof newTopic>>();
    const getFeed = mockGetFeed(async () => newEpochRead.promise)
      .mockResolvedValueOnce(lastTopicPage([oldTopic]))
      .mockImplementationOnce(async () => dirtyRead.promise);
    const session = await mountInitialEpoch(getFeed);

    await session.waitForItems(oldTopic);

    await session.update({ identityBarriers: ['nodeseek'] });
    await waitFor(() => expect(getFeed).toHaveBeenCalledTimes(2));
    expect(session.items).toEqual([]);

    await resolveInAct(
      dirtyRead,
      feedPage([dirtyPublicTopic, unchangedManagedTopic], {
        errors: {
          ...ordinaryError('nodeseek', 'removed-source-error'),
          ...ordinaryError('linuxdo', 'retained-source-error')
        }
      })
    );
    await session.waitForItems(dirtyPublicTopic, unchangedManagedTopic);
    await waitFor(() => expect(session.notify.mock.calls.flat().join(' ')).toContain('retained-source-error'));
    session.notify.mockClear();

    await session.resetSourceEpoch('nodeseek', { identityBarriers: [] });

    await waitFor(() => expect(getFeed).toHaveBeenCalledTimes(3));
    expect(session.items).toEqual([dirtyPublicTopic, unchangedManagedTopic]);
    expect(session.notify).not.toHaveBeenCalled();

    await resolveSingleTopicFeed(newEpochRead, newTopic);
    await session.waitForItems(newTopic);
  });

  async function loadWithNewCursor(
    session: Awaited<ReturnType<typeof renderFeed>>,
    requests: Parameters<ReadGateway['getFeed']>[],
    start: number,
    oldCursor: string,
    newCursor: string
  ) {
    const { pending } = await session.startLoad();
    await waitFor(() =>
      expect(requests.slice(start)).toContainEqual([
        expect.objectContaining({ cursor: newCursor, page: 2 }),
        expect.any(Object)
      ])
    );
    expect(requests.slice(start).some(([request]) => request.cursor === oldCursor)).toBe(false);
    return { pending };
  }

  it('keeps public aggregate pages while dropping a changed private source', async () => {
    const changedTopic = feedTopic('nodeseek', 'direct-epoch-private', '旧账号主题');
    const firstSafeTopic = feedTopic('v2ex', 'direct-epoch-safe-first', '第一页公开主题');
    const secondSafeTopic = feedTopic('v2ex', 'direct-epoch-safe-second', '第二页公开主题');
    const newEpochFirstRead = Promise.withResolvers<FirstFeedPageWithCursor<typeof firstSafeTopic>>();
    const newEpochSecondRead = Promise.withResolvers<LastFeedPage<typeof secondSafeTopic>>();
    const canceledRefreshRead = Promise.withResolvers<FirstFeedPageWithCursor<typeof firstSafeTopic>>();
    let phase: 'initial' | 'changed-epoch' = 'initial';
    let changedEpochFirstPageReads = 0;
    let sessionEpochs = initialForumSessionEpochs;
    let active = true;
    const canceledRefreshSignals: AbortSignal[] = [];
    const getFeed = jest.fn(
      async ({ page = 1, signal }: Parameters<ReadGateway['getFeed']>[0] & { signal: AbortSignal }) => {
        if (phase === 'initial') {
          return page === 1
            ? firstFeedPage([changedTopic, firstSafeTopic], 'direct-old-cursor')
            : lastTopicPage([secondSafeTopic]);
        }
        if (page !== 1) return newEpochSecondRead.promise;
        changedEpochFirstPageReads += 1;
        if (changedEpochFirstPageReads === 2) {
          canceledRefreshSignals.push(signal);
          return canceledRefreshRead.promise;
        }
        if (changedEpochFirstPageReads === 3) throw new Error('manual refresh failed');
        return newEpochFirstRead.promise;
      }
    );
    const readGateway = feedGateway({ getFeed });
    const notify = jest.fn();
    let settleCanceledRefreshInLayout = false;
    const session = await renderFeed(() => {
      const controller = useFeedRuntime({ sessionEpochs, notify, active, readGateway });
      useLayoutEffect(() => {
        if (!settleCanceledRefreshInLayout || active) return;
        settleCanceledRefreshInLayout = false;
        canceledRefreshRead.resolve(firstFeedPage([firstSafeTopic], 'direct-new-cursor'));
      }, [active]);
      return controller;
    });

    await session.waitForItems(changedTopic, firstSafeTopic);
    await session.loadMore();
    await session.waitForItems(changedTopic, firstSafeTopic, secondSafeTopic);

    phase = 'changed-epoch';
    sessionEpochs = advanceEpoch('nodeseek', sessionEpochs);
    const changedEpochCallStart = getFeed.mock.calls.length;
    await act(async () => {
      resetForumSourceQueries('nodeseek', appQueryClient);
      await session.rerender({});
      await Promise.resolve();
    });
    await waitFor(() => expect(getFeed.mock.calls.length).toBeGreaterThan(changedEpochCallStart));
    expect(session.items).toEqual([firstSafeTopic, secondSafeTopic]);

    await resolveInAct(newEpochFirstRead, firstFeedPage([firstSafeTopic], 'direct-new-cursor'));
    await waitFor(() => expect(session.current.activeFeedState.hasMore).toBe(true));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      await session.rerender({});
      await Promise.resolve();
    });
    expect(session.items).toEqual([firstSafeTopic]);

    notify.mockClear();
    const { pending: canceledRefresh } = await startFeedRequest(() => session.current.refreshFeed());
    await waitFor(() => expect(canceledRefreshSignals).toHaveLength(1));
    settleCanceledRefreshInLayout = true;
    active = false;
    await session.rerender({});
    await act(async () => {
      await canceledRefreshRead.promise;
      await canceledRefresh;
    });
    expect(session.current.activeFeedState.refreshing).toBe(false);
    expect(notify).not.toHaveBeenCalled();
    active = true;
    await session.rerender({});
    expect(session.items).toEqual([firstSafeTopic]);

    await session.refresh();
    expect(session.items).toEqual([firstSafeTopic]);
    await session.refresh();
    await session.waitForItems(firstSafeTopic);

    const { pending } = await loadWithNewCursor(
      session,
      getFeed.mock.calls,
      changedEpochCallStart,
      'direct-old-cursor',
      'direct-new-cursor'
    );
    await resolveInAct(newEpochSecondRead, lastTopicPage([secondSafeTopic]), pending);
    await session.waitForItems(firstSafeTopic, secondSafeTopic);
  });

  it('removes authenticated aggregate pages when sources enter public plans', async () => {
    const changedTopic = feedTopic('nodeseek', 'changed-pending-source', '即将换号的来源');
    const retainedTopic = feedTopic('linuxdo', 'retained-pending-source', '仍在对账的未变化来源');
    const safeTopic = feedTopic('v2ex', 'safe-source', '安全来源');
    const secondSafeTopic = feedTopic('v2ex', 'safe-source-page-two', '第二页安全来源');
    const barrierRead = Promise.withResolvers<LastFeedPage<typeof safeTopic>>();
    const changedEpochFirstRead = Promise.withResolvers<FirstFeedPageWithCursor<typeof safeTopic>>();
    const changedEpochSecondRead = Promise.withResolvers<LastFeedPage<typeof secondSafeTopic>>();
    let phase: 'initial' | 'barrier' | 'changed-epoch' = 'initial';
    const getFeed = jest.fn(async ({ page = 1 }: Parameters<ReadGateway['getFeed']>[0]) => {
      if (phase === 'initial') {
        return page === 1
          ? firstFeedPage([changedTopic, retainedTopic, safeTopic], 'old-account-cursor')
          : lastTopicPage([secondSafeTopic]);
      }
      if (phase === 'barrier') return barrierRead.promise;
      return page === 1 ? changedEpochFirstRead.promise : changedEpochSecondRead.promise;
    });
    const session = await mountInitialEpoch(getFeed);

    await session.waitForItems(changedTopic, retainedTopic, safeTopic);
    await session.loadMore();
    await session.waitForItems(changedTopic, retainedTopic, safeTopic, secondSafeTopic);

    phase = 'barrier';
    await session.update({ identityBarriers: ['nodeseek', 'linuxdo'] });
    await waitFor(() => expect(getFeed).toHaveBeenCalledTimes(3));
    await resolveSingleTopicFeed(barrierRead, safeTopic);
    await session.waitForItems(safeTopic);

    phase = 'changed-epoch';
    const changedEpochCallStart = getFeed.mock.calls.length;
    await session.resetSourceEpoch('nodeseek', { identityBarriers: ['linuxdo'] });
    await waitFor(() => expect(getFeed.mock.calls.length).toBeGreaterThan(changedEpochCallStart));
    expect(session.items).toEqual([safeTopic]);

    await resolveInAct(changedEpochFirstRead, firstFeedPage([safeTopic], 'new-account-cursor'));
    await waitFor(() => expect(session.current.activeFeedState.hasMore).toBe(true));
    const { pending } = await loadWithNewCursor(
      session,
      getFeed.mock.calls,
      changedEpochCallStart,
      'old-account-cursor',
      'new-account-cursor'
    );
    expect(session.items).toEqual([safeTopic]);

    await resolveInAct(changedEpochSecondRead, lastTopicPage([secondSafeTopic]), pending);
    await session.waitForItems(safeTopic, secondSafeTopic);
  });

  it('keeps only public aggregate pages while an authenticated plan is unavailable', async () => {
    const firstPage = [
      feedTopic('nodeseek', 'barrier-private-first', '第一页先出现的待对账主题', {
        author: 'bob',
        createdAt: '2026-07-19T00:00:00.000Z',
        lastReplyAt: '2026-07-19T00:00:00.000Z'
      }),
      feedTopic('v2ex', 'barrier-public-second', '第一页公开主题', { lastReplyAt: '2026-07-20T00:00:00.000Z' })
    ];
    const secondPageDetails = {
      author: 'carol',
      createdAt: '2026-07-18T00:00:00.000Z',
      lastReplyAt: '2026-07-27T00:00:00.000Z'
    };
    const secondPageTopic = feedTopic('nodeseek', 'barrier-private-third', '第二页高活跃待对账主题', secondPageDetails);
    const secondPageSafeTopic = feedTopic('v2ex', 'barrier-public-third', '第二页公开主题', secondPageDetails);
    const barrierRead = Promise.withResolvers<LastFeedPage<(typeof firstPage)[number]>>();
    const releaseFirstRead = Promise.withResolvers<FeedResponse>();
    const releaseSecondRead =
      Promise.withResolvers<LastFeedPage<typeof secondPageSafeTopic | typeof secondPageTopic>>();
    let identityBarriers: SessionSource[] = [];
    let barrierCycleStarted = false;
    const readGateway = feedGateway({
      getFeed: jest.fn(async ({ page = 1 }: { page?: number }) => {
        if (identityBarriers.length) {
          barrierCycleStarted = true;
          return barrierRead.promise;
        }
        if (barrierCycleStarted) return page === 1 ? releaseFirstRead.promise : releaseSecondRead.promise;
        return page === 1
          ? feedPage(firstPage, { hasMore: true, nextPage: 2 })
          : lastTopicPage([secondPageSafeTopic, secondPageTopic]);
      })
    });
    const session = await mountFeedRuntime({
      identityBarriers,
      sessionEpochs: initialForumSessionEpochs,
      readGateway
    });
    const loadedKeys = [...firstPage, secondPageSafeTopic, secondPageTopic].map(topicKey);

    await waitFor(() => expect(session.items.map(topicKey)).toEqual(firstPage.map(topicKey)));
    await session.loadMore();
    await waitFor(() => expect(session.items.map(topicKey)).toEqual(loadedKeys));
    identityBarriers = ['nodeseek'];
    await session.update({ identityBarriers });
    await waitFor(() => expect(readGateway.getFeed).toHaveBeenCalledTimes(3));
    expect(session.items.map(topicKey)).toEqual([firstPage[1], secondPageSafeTopic].map(topicKey));

    await resolveSingleTopicFeed(barrierRead, firstPage[1]);
    await waitFor(() => expect(session.current.activeFeedState.refreshing).toBe(false));
    await waitFor(() => expect(session.items.map(topicKey)).toEqual([topicKey(firstPage[1])]));

    identityBarriers = [];
    await session.update({ identityBarriers, sessionEpochs: advanceEpoch('nodeseek') });
    await waitFor(() => expect(readGateway.getFeed).toHaveBeenCalledTimes(4));
    expect(session.items.map(topicKey)).toEqual([topicKey(firstPage[1])]);

    await resolveInAct(releaseFirstRead, feedPage(firstPage, { hasMore: true, nextPage: 2 }));
    await waitFor(() => expect(session.current.activeFeedState.hasMore).toBe(true));
    const { pending: releasedLoad } = await session.startLoad();
    await waitFor(() => expect(readGateway.getFeed).toHaveBeenCalledTimes(5));
    expect(session.items.map(topicKey)).toEqual(firstPage.map(topicKey));

    await resolveInAct(releaseSecondRead, lastTopicPage([secondPageSafeTopic, secondPageTopic]), releasedLoad);
    await waitFor(() => expect(session.items.map(topicKey)).toEqual(loadedKeys));
  });

  it('keeps a pending public single-source Feed available', async () => {
    const getFeed = mockGetFeed();
    const session = await mountFeedRuntime({
      identityBarriers: ['nodeseek'],
      getFeed
    });
    await waitForFeedRequest(getFeed, 'all');

    await act(async () => {
      session.current.changeFeedSource('nodeseek');
      await Promise.resolve();
    });
    await session.refresh();

    expect(getFeed.mock.calls.some(([request]) => request.source === 'nodeseek')).toBe(true);
    expect(getFeed.mock.calls.at(-1)?.[1]).toMatchObject({ plan: { cacheScope: 'public:omit' } });
    await waitFor(() => expect(session.current.feedBusy).toBe(false));
    expect(session.current).toMatchObject({ feedBusy: false, feedOutcomeKind: 'empty' });
  });

  it.each(['same position', 'different buffer', 'after verification'] as const)(
    'checks the aggregate continuation by value across a cache restore (%s)',
    async (scenario) => {
      const first = feedTopic('v2ex', 'one', '已加载的第一页');
      const second = feedTopic('linuxdo', 'two', '第二页');
      const position = (buffer: Topic[]) => ({
        kind: 'aggregate' as const,
        binding: 'same sources and access',
        pinnedKeys: [],
        states: [{ source: 'linuxdo' as const, buffer, continuation: { page: 2 } }]
      });
      let blocked = scenario === 'after verification';
      const getFeed = mockGetFeed(async ({ page }) => {
        if (page === 1)
          return { items: [first], errors: {}, hasMore: true, nextPage: 2, nextCursor: position([second]) };
        if (blocked) {
          blocked = false;
          return verificationRequiredPage('linuxdo', '验证后继续');
        }
        // Even if the provider advertises it again, an equal position must not loop.
        return { items: [second], errors: {}, hasMore: true, nextPage: 2, nextCursor: position([{ ...second }]) };
      });
      const session = await mountFeedRuntime({ getFeed });
      await session.waitForItems(first);
      const load = session.current.loadFeed;
      if (scenario === 'after verification') {
        await actAndWait(() => expect(load()).resolves.toBe('failed'));
        await waitFor(() => expect(session.showLinuxDoVerification).toHaveBeenCalledTimes(1));
      }
      const query = appQueryClient
        .getQueryCache()
        .find<{ pages: FeedResponse[] }>({ queryKey: initialAggregateFeedKey() })!;
      const data = query.state.data!;
      const restored = position(scenario === 'different buffer' ? [] : [{ ...second }]);
      await act(async () => {
        query.setState({ data: { ...data, pages: [{ ...data.pages[0], nextCursor: restored }] } });
      });
      if (scenario === 'different buffer') {
        await expect(load()).resolves.toBe('stale');
        expect(getFeed).toHaveBeenCalledTimes(1);
        return;
      }
      const resume =
        scenario === 'after verification' ? session.showLinuxDoVerification.mock.calls[0]![1]!.resume : load;
      await actAndWait(() => expect(resume()).resolves.toBe('completed'));
      expect(getFeed.mock.calls.map(([request]) => request.page)).toEqual(
        scenario === 'after verification' ? [1, 2, 2] : [1, 2]
      );
      await session.waitForItems(first, second);
      expect(session.current.activeFeedState.hasMore).toBe(false);
      await expect(session.current.loadFeed()).resolves.toBe('stale');
    }
  );

  async function openFeedSource(
    target: FeedSource,
    read: (page: number) => FeedResponse,
    getCategories?: FeedReads['getCategories']
  ) {
    const getFeed = mockGetFeed(async ({ source, page = 1 }) => (source === target ? read(page) : lastTopicPage([])));
    const session = await mountFeedRuntime({ getFeed, getCategories });
    if (target !== 'all') await session.switchSource(target);
    return session;
  }

  it('preserves the loaded feed page while verification resumes pagination', async () => {
    const firstTopic = feedTopic('linuxdo', 'first', '第一页主题');
    const secondTopic = feedTopic('linuxdo', 'second', '第二页主题');
    let pageTwoAttempts = 0;
    const session = await openFeedSource('linuxdo', (page) => {
      if (page === 1) return firstFeedPage([firstTopic], 'page-2');
      pageTwoAttempts += 1;
      return pageTwoAttempts === 1
        ? verificationRequiredPage('linuxdo', 'linux.do 需要验证')
        : lastTopicPage([secondTopic]);
    });
    await session.waitForItems(firstTopic);
    await session.loadMore();

    await waitFor(() => expect(session.showLinuxDoVerification).toHaveBeenCalledTimes(1));
    const recovery = session.showLinuxDoVerification.mock.calls[0]?.[1] as ReadRecovery;
    expect(recovery).toBeDefined();

    expect(session.current.activeFeedState).toMatchObject({
      items: [firstTopic],
      hasMore: true,
      nextCursor: 'page-2',
      loadingMore: false
    });

    await actAndWait(() => expect(recovery.resume()).resolves.toBe('completed'));

    expect(pageTwoAttempts).toBe(2);
    await session.waitForItems(firstTopic, secondTopic);
    expect(session.showLinuxDoVerification).toHaveBeenCalledTimes(1);
  });

  it('reports an ordinary feed recovery failure instead of another verification result', async () => {
    let linuxAttempts = 0;
    const session = await openFeedSource('linuxdo', () => {
      linuxAttempts += 1;
      if (linuxAttempts <= 2) return verificationRequiredPage('linuxdo', 'linux.do 需要验证');
      throw new Error('恢复后网络失败');
    });
    await waitFor(() => expect(session.showLinuxDoVerification).toHaveBeenCalledTimes(1));
    const recovery = session.showLinuxDoVerification.mock.calls[0]?.[1];

    await actAndWait(() => expect(recovery?.resume()).resolves.toBe('verification-required'));
    expect(session.showLinuxDoVerification).toHaveBeenCalledTimes(1);
    await actAndWait(() => expect(recovery?.resume()).resolves.toBe('failed'));
    expect(session.showLinuxDoVerification).toHaveBeenCalledTimes(1);
    expect(linuxAttempts).toBe(3);
  });

  it('resumes aggregate verification without changing or recursively reopening the Feed', async () => {
    const createdAt = '2026-08-17T00:00:00.000Z';
    const v2exTopic = feedTopic('v2ex', 'aggregate-v2ex', '其他来源先正常显示', { createdAt });
    const linuxDoTopic = feedTopic('linuxdo', 'aggregate-linuxdo', '验证后恢复的主题', { createdAt });
    let attempts = 0;
    const getFeed = mockGetFeed(async ({ source }) => {
      expect(source).toBe('all');
      attempts += 1;
      return attempts <= 2
        ? feedPage([v2exTopic], { errors: verificationError('linuxdo', 'linux.do 需要验证') })
        : lastTopicPage([v2exTopic, linuxDoTopic]);
    });
    const session = await mountFeedRuntime({ getFeed });

    await session.waitForItems(v2exTopic);
    expect(session.current).toMatchObject({ feedSource: 'all', feedOutcomeKind: 'partial' });
    expect([!!session.current.verifyLinuxDoFeed, session.notify.mock.calls.length]).toEqual([true, 0]);
    await waitFor(() => expect(session.showLinuxDoVerification).toHaveBeenCalledTimes(1));
    const autoRecovery = session.showLinuxDoVerification.mock.calls[0]?.[1] as ReadRecovery;
    expect([autoRecovery.explicit, autoRecovery.isCurrent?.(), Boolean(autoRecovery.dismissalGroup)]).toEqual([
      undefined,
      true,
      true
    ]);
    await act(async () => session.current.verifyLinuxDoFeed?.());
    expect([session.current.feedSource, session.showLinuxDoVerification.mock.calls.length]).toEqual(['all', 2]);
    const recovery = session.showLinuxDoVerification.mock.calls[1]?.[1] as ReadRecovery;
    expect([recovery.explicit, recovery.isCurrent?.(), recovery.dismissalGroup]).toEqual([
      true,
      true,
      autoRecovery.dismissalGroup
    ]);
    const initialReadPlanScopes = getFeed.mock.calls[0]?.[1]?.plan;

    await actAndWait(() => expect(recovery.resume()).resolves.toBe('verification-required'));
    expect(session.items).toEqual([v2exTopic]);
    expect([session.current.feedSource, Boolean(session.current.verifyLinuxDoFeed)]).toEqual(['all', true]);
    expect(session.showLinuxDoVerification).toHaveBeenCalledTimes(2);

    await actAndWait(() => expect(recovery.resume()).resolves.toBe('completed'));

    await session.waitForItems(v2exTopic, linuxDoTopic);
    expect(session.current).toMatchObject({ feedSource: 'all', feedOutcomeKind: 'data' });
    expect(session.current.verifyLinuxDoFeed).toBeUndefined();
    expect(getFeed).toHaveBeenCalledTimes(3);
    expect(getFeed.mock.calls.slice(1).map((call) => call[1]?.plan)).toEqual([
      initialReadPlanScopes,
      initialReadPlanScopes
    ]);
    expect(session.showLinuxDoVerification).toHaveBeenCalledTimes(2);
    await act(async () => expect(await recovery.resume()).toBe('stale'));
    expect(getFeed).toHaveBeenCalledTimes(3);
  });

  it('preserves loaded pages on a failed first-page refresh and replaces them on recovery', async () => {
    const firstTopic = feedTopic('linuxdo', 'first', '第一页主题');
    const secondTopic = feedTopic('linuxdo', 'second', '第二页主题');
    let requestCount = 0;
    const getFeed = jest.fn(async ({ source, page = 1 }: { source: string; page?: number }) => {
      if (source !== 'linuxdo') return lastTopicPage([]);
      requestCount += 1;
      if (requestCount === 3) {
        return feedPage([], { errors: verificationError('linuxdo', '刷新第一页需要验证'), hasMore: true, nextPage: 3 });
      }
      if (page === 1) return feedPage([firstTopic], { hasMore: true, nextPage: 2 });
      if (page === 2) return feedPage([secondTopic], { hasMore: true, nextPage: 3 });
      return lastTopicPage([{ ...secondTopic, id: 'third', title: '不应跳到第三页' }]);
    });
    const session = await mountFeedRuntime({ getFeed });

    await session.switchSource('linuxdo');
    await session.waitForItems(firstTopic);
    await session.loadMore();
    await session.waitForItems(firstTopic, secondTopic);
    await session.refresh();
    await waitFor(() => expect(session.showLinuxDoVerification).toHaveBeenCalledTimes(1));
    const recovery = session.showLinuxDoVerification.mock.calls[0]?.[1] as ReadRecovery;
    expect(session.items).toEqual([firstTopic, secondTopic]);

    await actAndWait(() => expect(recovery.resume()).resolves.toBe('completed'));

    expect(
      getFeed.mock.calls.filter(([request]) => request.source === 'linuxdo').map(([request]) => request.page || 1)
    ).toEqual([1, 2, 1, 1]);
    await session.waitForItems(firstTopic);
    await session.loadMore();
    await session.waitForItems(firstTopic, secondTopic);
  });

  it.each(['all', 'nodeseek'] as const)(
    'keeps loaded topics as a prefix when %s loads another page',
    async (feedSource) => {
      const firstSource = feedSource === 'all' ? ('v2ex' as const) : ('nodeseek' as const);
      const secondSource = feedSource === 'all' ? ('linuxdo' as const) : ('nodeseek' as const);
      const firstPage = [
        feedTopic(firstSource, `${feedSource}-first`, '第一页首个主题', {
          url: `https://example.com/${feedSource}-first`,
          lastReplyAt: '2026-07-20T00:00:00.000Z'
        }),
        feedTopic(secondSource, `${feedSource}-second`, '第一页第二个主题', {
          author: 'bob',
          url: `https://example.com/${feedSource}-second`,
          createdAt: '2026-07-19T00:00:00.000Z',
          lastReplyAt: '2026-07-19T00:00:00.000Z'
        })
      ];
      const nextPageTopic = feedTopic(firstSource, `${feedSource}-third`, '第二页高活跃主题', {
        author: 'carol',
        url: `https://example.com/${feedSource}-third`,
        createdAt: '2026-07-18T00:00:00.000Z',
        lastReplyAt: '2026-07-27T00:00:00.000Z'
      });
      const session = await openFeedSource(feedSource, (page) =>
        page === 1 ? feedPage(firstPage, { hasMore: true, nextPage: 2 }) : lastTopicPage([nextPageTopic])
      );
      await waitFor(() => expect(session.items.map(topicKey)).toEqual(firstPage.map(topicKey)));

      await session.loadMore();

      await waitFor(() =>
        expect(session.items.map(topicKey)).toEqual([...firstPage.map(topicKey), topicKey(nextPageTopic)])
      );
    }
  );

  it('reports a single-source category error instead of treating it as an empty category list', async () => {
    const getCategories = mockGetCategories(async (request) => ({
      items: [],
      errors: request?.source === 'v2ex' ? ordinaryError('v2ex', '分类读取失败') : {}
    }));
    const session = await mountFeedRuntime({ getCategories });
    const expectRequest = () =>
      waitFor(() =>
        expect(getCategories).toHaveBeenCalledWith(expect.objectContaining({ source: 'v2ex' }), expect.any(Object))
      );
    await expectRequest();
    await waitFor(() => expect(session.current.feedBusy).toBe(false));
    expect(session.notify).not.toHaveBeenCalled();
    await session.switchSource('v2ex');
    await expectRequest();

    await waitFor(() => expect(session.notify).toHaveBeenCalledWith(expect.stringContaining('分类读取失败')));
  });

  it('preserves a single-source list when refresh returns a source error', async () => {
    const firstTopic = feedTopic('v2ex', 'first', '刷新前主题', { createdAt: '2026-07-19T00:00:00.000Z' });
    let v2exRequestCount = 0;
    const session = await openFeedSource(
      'v2ex',
      () => {
        v2exRequestCount += 1;
        return v2exRequestCount === 1
          ? firstFeedPage([firstTopic], 'page-2')
          : feedPage([], { errors: ordinaryError('v2ex', '刷新失败') });
      },
      jest.fn(async () => ({ items: [] }))
    );
    await session.waitForItems(firstTopic);

    await session.refresh();

    expect(session.items).toEqual([firstTopic]);
    expect(session.current.activeFeedState.nextCursor).toBe('page-2');
  });

  it.each(['source-error', 'parse-empty'] as const)(
    'does not append partial aggregate load-more results after %s',
    async (failure) => {
      const createdAt = '2026-07-19T00:00:00.000Z';
      const firstTopic = feedTopic('v2ex', 'first', '首屏主题', { createdAt });
      const partialTopic = feedTopic('linuxdo', 'partial', '半页主题', { createdAt });
      const partialPage = feedPage([partialTopic], {
        errors: failure === 'source-error' ? ordinaryError('yaohuo', 'HTTP 500') : {},
        hasMore: true,
        nextPage: 3,
        nextCursor: 'page-3'
      });
      const secondPage =
        failure === 'parse-empty'
          ? annotateSourceDiagnosticSummary(partialPage, {
              parserVariant: 'aggregate-feed',
              candidateCount: 2,
              validCount: 1,
              droppedCount: 1,
              isParseEmpty: true
            })
          : partialPage;
      const session = await openFeedSource(
        'all',
        (page) => (page === 1 ? firstFeedPage([firstTopic], 'page-2') : secondPage),
        jest.fn(async () => ({ items: [{ source: 'v2ex' as const, id: 'v2ex', name: 'V2EX' }] }))
      );
      await session.waitForItems(firstTopic);
      await session.loadMore();

      expect(session.items).toEqual([firstTopic]);
      expect(session.current.activeFeedState.nextCursor).toBe('page-2');
      await waitFor(() => expect(session.current.activeFeedState.loadMoreFailureSignal).toBeGreaterThan(0));
    }
  );

  it.each(['linuxdo', 'all'] as const)(
    'applies topicUpdates to already-displayed %s feed rows by key without duplicating rows or consuming quota',
    async (mode) => {
      const enabledSources: Source[] = ['linuxdo'];
      const readerData = readerDataWithEnabledSources(enabledSources);
      const requestedPages: (string | null)[] = [];
      const fetcher = jest.fn(async (input: string) => {
        const url = new URL(input);
        if (url.pathname === '/filter.json' || !url.searchParams.has('order')) {
          return discourseList([]);
        }
        const pageParam = url.searchParams.get('page');
        requestedPages.push(pageParam);
        const upstreamPage = Number(pageParam || 0);
        if (upstreamPage === 0)
          return discourseList(
            Array.from({ length: 30 }, (_, index) => discourseTopicRow(index + 1)),
            '/latest?order=created&page=1'
          );
        return discourseList(
          [
            discourseTopicRow(1, { pinned: true, pinned_globally: true }),
            discourseTopicRow(2, { required_trust_level: 3 }),
            ...Array.from({ length: 30 }, (_, index) => discourseTopicRow(index + 31))
          ],
          null
        );
      });
      const gateway = createTestReadGateway({ fetcher, enabledSources });
      const session = await renderFeed(() => useDirectFeedController({ readerData, readGateway: gateway }));
      try {
        if (mode === 'linuxdo') await session.switchSource('linuxdo');
        await waitFor(() => expect(session.items).toHaveLength(30));
        requestedPages.length = 0;

        await session.loadMore();
        await waitFor(() => expect(session.current.activeFeedState.loadingMore).toBe(false));
        expect(requestedPages).toEqual(['1']);

        const items = session.items;
        const ids = items.map((item) => item.id);
        expect(new Set(ids).size).toBe(ids.length);
        expect(items.find((item) => item.id === '2')?.accessRequirement).toMatchObject({
          type: 'level',
          label: '需等级',
          detail: 'Lv3'
        });
        if (mode === 'linuxdo') {
          expect(items).toHaveLength(60);
          expect(items.find((item) => item.id === '1')?.pinned).toBe(true);
        } else {
          expect(items).toHaveLength(59);
          expect(ids).not.toContain('1');
        }
      } finally {
        await session.unmount();
      }
    }
  );

  it('updates feed read-status filter and continue-reading position after stale unseen backfill and topicUpdates floor regression', async () => {
    const enabledSources: Source[] = ['linuxdo'];
    const readerData = readerDataWithEnabledSources(enabledSources);
    let scope: string | null = 'alice';
    let sessionEpochs = { ...initialForumSessionEpochs, linuxdo: 1 };
    const reading = createDiscourseReadingRuntime({
      onVerificationRequired: () => undefined,
      queryClient: appQueryClient,
      scope: () => scope,
      send: async () => undefined
    });
    const observers = (account: string) =>
      appQueryClient
        .getQueryCache()
        .find({ queryKey: discourseReadingQueryKey(account), exact: true })
        ?.getObserversCount() ?? 0;
    const makeRow = (id: number, extra: Record<string, unknown> = {}) => discourseTopicRow(id, extra, 12);
    const batchRequests: string[][] = [];
    const fetcher = jest.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/filter.json') return discourseList([]);
      const batchIds = url.searchParams.getAll('topic_ids[]');
      if (batchIds.length) {
        batchRequests.push(batchIds);
        return discourseList(
          batchIds.map((id) => ({ id: Number(id), last_read_post_number: 7, highest_post_number: 12 }))
        );
      }
      const upstreamPage = Number(url.searchParams.get('page') || 0);
      if (upstreamPage === 0)
        return discourseList(
          [
            makeRow(1, scope === 'alice' ? { last_read_post_number: 7 } : { unseen: true }),
            makeRow(2, { unseen: true, highest_post_number: 12 }),
            ...Array.from({ length: 28 }, (_, index) => makeRow(index + 3, { unseen: true, highest_post_number: 12 }))
          ],
          '/latest?order=created&page=1'
        );
      return discourseList(
        [
          makeRow(1, { last_read_post_number: 2, highest_post_number: 12 }),
          makeRow(2, { unseen: false, highest_post_number: 12 }),
          makeRow(31, { unseen: true, highest_post_number: 12 })
        ],
        null
      );
    });
    const gateway = createTestReadGateway({
      reading,
      fetcher,
      enabledSources,
      authenticated: () => Boolean(scope),
      identityKey: (source) => scope ?? `${source}:anonymous`,
      sessionEpoch: (source) => sessionEpochs[source]
    });
    const session = await renderFeed(() => useDirectFeedController({ readerData, readGateway: gateway }));
    try {
      await waitFor(() => expect(session.items).toHaveLength(30));
      expect(batchRequests).toEqual([]);
      expect(readingResumeAnchor(reading.state()['1'])).toEqual({ floor: 8 });
      expect(observers('alice')).toBe(0);

      await act(() => session.current.setReadingFilter('favorite'));
      expect(observers('alice')).toBe(0);

      await act(() => session.current.setReadingFilter('read'));
      expect(observers('alice')).toBe(1);
      expect(session.current.shownFeedItems.map((item) => item.id)).toEqual(['1']);

      await act(() => session.current.setReadingFilter('all'));
      expect(observers('alice')).toBe(0);
      await session.loadMore();
      await waitFor(() => expect(session.items).toHaveLength(31));
      await waitFor(() => expect(reading.state()['2']?.server.lastReadPostNumber).toBe(7));

      expect(batchRequests).toEqual([['2']]);
      expect(reading.state()['1']?.server.lastReadPostNumber).toBe(2);
      expect(readingResumeAnchor(reading.state()['1'])).toEqual({ floor: 3 });
      expect(readingResumeAnchor(reading.state()['2'])).toEqual({ floor: 8 });

      await act(() => session.current.setReadingFilter('read'));
      expect(session.current.shownFeedItems.map((item) => item.id)).toEqual(['1', '2']);

      await act(() => session.current.setReadingFilter('unread'));
      expect(observers('alice')).toBe(1);
      expect(session.current.shownFeedItems.map((item) => item.id)).not.toContain('2');
      await act(() => session.current.changeFeedSource('linuxdo'));
      expect(observers('alice')).toBe(0);
      await act(() => session.current.changeFeedSource('all'));
      expect(observers('alice')).toBe(1);
      await waitFor(() => expect(session.items).toHaveLength(30));

      scope = 'bob';
      sessionEpochs = { ...sessionEpochs, linuxdo: 2 };
      await session.rerender(undefined);
      expect(observers('alice')).toBe(0);
      expect(observers('bob')).toBe(1);
      await waitFor(() => expect(session.current.shownFeedItems.map((item) => item.id)).toContain('1'));
      scope = null;
      sessionEpochs = { ...sessionEpochs, linuxdo: 3 };
      await session.rerender(undefined);
      expect(observers('bob')).toBe(0);
    } finally {
      await session.unmount();
      reading.dispose();
    }
  });

  describe('aggregate linux.do partial verification', () => {
    const unmounts: (() => Promise<void>)[] = [];
    afterEach(() => unmounts.splice(0).reduce((p, fn) => p.then(fn), Promise.resolve()));
    const base = { author: 'a', createdAt: '2026-08-18T00:00:00Z' };
    const t = (source: Source, id: string): Topic => ({ ...base, source, id, title: id, url: `https://t/${id}` });
    const [v1, v2, ld1, ld2] = [t('v2ex', '1'), t('v2ex', '2'), t('linuxdo', '3'), t('linuxdo', '4')];
    const ldErr = { linuxdo: { kind: 'verification-required' as const, message: '验证', verificationRequired: true } };
    const more = (n: number) => ({ hasMore: true, nextPage: n, nextCursor: `p${n}` });
    const srcs: Source[] = ['v2ex', 'linuxdo'];
    const actP = async <T,>(fn: () => Promise<T> | T): Promise<T> => act(async () => fn());
    const mountAggregate = async (
      getFeed: ReadGateway['getFeed'],
      env: Partial<FeedRuntimeOptions> = {},
      keepCache = false
    ) => {
      const notify = jest.fn();
      const verification = jest.fn<void, [message?: string, recovery?: ReadRecovery]>();
      const noop = jest.fn();
      const readGateway = feedGateway({ getFeed });
      const hook = await renderFeed(
        () =>
          useFeedRuntime({
            active: true,
            accountSurfaceActive: false,
            readerDataLoaded: true,
            readGateway,
            notify,
            showLinuxDoVerification: verification,
            showNodeSeekVerification: noop,
            requestYaohuoVerification: noop,
            showYaohuoLogin: noop,
            readerData: createEmptyReaderData(),
            ...env
          }),
        keepCache
      );
      unmounts.push(() => hook.unmount());
      const cur = () => hook.current;
      const items = () => hook.items;
      const rerender = () => hook.rerender({});
      const state = () => ({
        ...cur(),
        canVerify: !!cur().verifyLinuxDoFeed,
        prompts: verification.mock.calls.length,
        notices: notify.mock.calls.length
      });
      const partial = (ex = {}) =>
        expect(state()).toMatchObject({ feedOutcomeKind: 'partial', canVerify: true, prompts: 1, ...ex });
      const at = (x: Topic[] | number) => waitFor(() => expect(Array.isArray(x) ? items() : items().length).toEqual(x));
      const load = (w: string, x?: Topic[] | number) =>
        actP(async () => expect(await cur().loadFeed()).toBe(w)).then(() => (x === undefined ? undefined : at(x)));
      const verify = async (resume?: string) => {
        const before = verification.mock.calls.length;
        await actP(() => cur().verifyLinuxDoFeed?.());
        const rec = verification.mock.calls.at(-1)?.[1] as ReadRecovery;
        expect([verification.mock.calls.length, rec.explicit, rec.isCurrent?.()]).toEqual([before + 1, true, true]);
        return resume ? actP(async () => expect(await rec.resume()).toBe(resume)).then(() => rec) : rec;
      };
      return { cur, items, at, rerender, notify, verification, state, partial, load, verify };
    };

    it('opens verification when there is no usable first page', async () => {
      const { state } = await mountAggregate(async () => feedPage([], { errors: ldErr }));
      await waitFor(() => expect(state()).toMatchObject({ prompts: 1, feedOutcomeKind: 'auth', canVerify: false }));
    });

    const recoveredState = { feedSource: 'all', feedOutcomeKind: 'data', feedRefreshFailed: false, canVerify: false };

    it('retries the blocked page with its original cursor after verification', async () => {
      const getFeed = mockGetFeed()
        .mockResolvedValueOnce(feedPage([v1], more(2)))
        .mockResolvedValueOnce(feedPage([], { ...more(2), errors: ldErr }))
        .mockResolvedValueOnce(feedPage([ld1]));
      const { state, partial, load, verify, at } = await mountAggregate(getFeed);
      await at([v1]);
      expect(state()).toMatchObject({ canVerify: false, prompts: 0 });
      await load('failed');
      await waitFor(() => partial());
      await verify('completed');
      await at([v1, ld1]);
      expect(state()).toMatchObject(recoveredState);
      expect(getFeed.mock.calls.map(([{ page = 1, cursor }]) => [page, cursor])).toEqual([
        [1, undefined],
        [2, 'p2'],
        [2, 'p2']
      ]);
    });

    it.each(['first page', 'refresh'] as const)(
      'preserves good pages while verification blocks the %s',
      async (origin) => {
        const first = origin === 'first page';
        const err = (message: string) => ({ kind: 'ordinary' as const, message, retryable: true });
        let response = feedPage([v1], { ...more(2), errors: first ? { ...ldErr, nodeseek: err('连接超时') } : {} });
        const { cur, at, notify, verification, state, partial, load, verify } = await mountAggregate(
          async ({ page = 1 }) =>
            page === 1 ? response : feedPage(page === 2 ? [v2] : [], { ...more(3), errors: ldErr })
        );
        await at([v1]);
        if (!first) {
          expect(state()).toMatchObject({ canVerify: false, prompts: 0 });
          response = feedPage([], { errors: ldErr });
          await actP(() => cur().refreshFeed());
          await waitFor(() => partial({ feedRefreshFailed: false }));
        }
        await waitFor(() => partial({ activeFeedState: { hasMore: true, nextCursor: 'p2' } }));
        const firstPrompt = verification.mock.calls[0]?.[1];
        expect(firstPrompt?.explicit).toBeUndefined();
        expect(firstPrompt?.dismissalGroup).toBeTruthy();
        expect(notify.mock.calls).toEqual(first ? [['NodeSeek：连接超时']] : []);
        await load('completed', [v1, v2]);
        partial({ activeFeedState: { hasMore: true, nextCursor: 'p3' }, notices: first ? 1 : 0 });
        await load('failed');
        partial({ activeFeedState: { items: [v1, v2] } });
        if (first) return;
        response = feedPage([], { errors: { ...ldErr, v2ex: err('HTTP 500') } });
        await actP(() => cur().refreshFeed());
        await waitFor(() => partial({ prompts: 2, feedRefreshFailed: true }));
        expect(verification.mock.calls[1]?.[1]?.explicit).toBeUndefined();
        expect(verification.mock.calls[1]?.[1]?.dismissalGroup).not.toBe(firstPrompt?.dismissalGroup);
        expect(notify).toHaveBeenCalledWith('V2EX：HTTP 500');
        response = feedPage([], { errors: { linuxdo: err('连接超时') } });
        await actP(() => cur().refreshFeed());
        await waitFor(() => partial({ prompts: 2, feedRefreshFailed: true }));
        expect(notify).toHaveBeenCalledWith('连接超时');
        response = feedPage([v1, ld1]);
        await verify('completed');
        await at([v1, ld1]);
        expect(state()).toMatchObject(recoveredState);
      }
    );

    const verified = (items: Topic[]) => feedPage(items, { validSources: srcs });
    const partialPage = feedPage([v1], { validSources: ['v2ex'], errors: ldErr });
    const blockedPage = feedPage([], { ...more(2), errors: ldErr, validSources: [] });
    const newEpoch = { ...initialForumSessionEpochs, linuxdo: 1 };

    it.each(['round trip', 'identity barrier'] as const)(
      'invalidates an unopened verification on %s',
      async (change) => {
        const env: Partial<FeedRuntimeOptions> = { identityBarriers: [] };
        const getFeed = mockGetFeed(async ({ source }) =>
          source === 'v2ex' ? feedPage([v2]) : verified([v1])
        ).mockResolvedValueOnce(partialPage);
        const feed = await mountAggregate(getFeed, env);
        await feed.at([v1]);
        await waitFor(() => feed.partial());
        const recovery = await feed.verify();
        if (change === 'round trip') {
          await actP(() => feed.cur().changeFeedSource('v2ex'));
          await feed.at([v2]);
          expect(recovery.isCurrent?.()).toBe(false);
          await actP(() => feed.cur().changeFeedSource('all'));
          await feed.at([v1]);
        } else {
          env.identityBarriers = ['linuxdo'];
          await feed.rerender();
        }
        const calls = getFeed.mock.calls.length;
        await actP(async () => expect(await recovery.resume()).toBe('stale'));
        expect(recovery.isCurrent?.()).toBe(false);
        expect(getFeed).toHaveBeenCalledTimes(calls);
        expect(feed.verification).toHaveBeenCalledTimes(2);
      }
    );

    it.each(['source', 'session'] as const)('discards the verified first page after a new %s', async (change) => {
      const pending = Promise.withResolvers<FeedResponse>();
      const env: Partial<FeedRuntimeOptions> = { sessionEpochs: initialForumSessionEpochs };
      let reads = 0;
      const feed = await mountAggregate(async ({ source }) => {
        if (source === 'v2ex') return feedPage([v2]);
        if (++reads === 1) return partialPage;
        return reads === 2 ? pending.promise : verified([v1]);
      }, env);
      await feed.at([v1]);
      await waitFor(() => feed.partial());
      const recovery = await feed.verify();
      const [resumed] = await actP(() => [recovery.resume()]);
      await waitFor(() => expect(reads).toBe(2));
      if (change === 'source') {
        await actP(() => feed.cur().changeFeedSource('v2ex'));
        await feed.at([v2]);
      } else {
        env.sessionEpochs = newEpoch;
        await feed.rerender();
        await waitFor(() => expect(reads).toBe(3));
      }
      await actP(async () => {
        pending.resolve(feedPage([v1, ld1]));
        expect(await resumed).toBe('stale');
      });
      expect(recovery.isCurrent?.()).toBe(false);
      expect(feed.verification).toHaveBeenCalledTimes(2);
      expect(feed.cur().feedSource).toBe(change === 'source' ? 'v2ex' : 'all');
      expect(feed.items()).toEqual(change === 'source' ? [v2] : [v1]);
    });

    async function pendingNextPage(verificationPage: 1 | 2) {
      const pending = Promise.withResolvers<FeedResponse>();
      const onAbort = jest.fn();
      const env: Partial<FeedRuntimeOptions> = { sessionEpochs: initialForumSessionEpochs };
      const reads = { first: 0, next: 0 };
      const feed = await mountAggregate(async ({ source, page = 1, signal }) => {
        if (source === 'v2ex') return feedPage([v2]);
        if (page === 1) {
          if (++reads.first > 1) return verified([v1, ld1]);
          return { ...(verificationPage === 1 ? partialPage : verified([v1])), ...more(2) };
        }
        if (++reads.next < verificationPage) return blockedPage;
        if (reads.next > verificationPage) return verified([ld2]);
        signal?.addEventListener('abort', onAbort);
        return pending.promise;
      }, env);
      await feed.at([v1]);
      if (verificationPage === 2) await feed.load('failed');
      await waitFor(() => feed.partial());
      const [moreResult] = await actP(() => [feed.cur().loadFeed()]);
      await waitFor(() => expect(feed.cur().activeFeedState.loadingMore).toBe(true));
      const recovery = await feed.verify();
      const finish = (result: FeedResponse) =>
        actP(async () => {
          pending.resolve(result);
          await moreResult;
        });
      return { feed, env, reads, recovery, onAbort, finish };
    }
    const onlyV2ex = feedPage([v2], { validSources: ['v2ex'], errors: ldErr });
    const nextPartial = { ...onlyV2ex, ...more(3) };
    it.each([
      { page: 1, incoming: onlyV2ex, settled: false, first: 2, next: 1 },
      { page: 2, incoming: nextPartial, settled: false, first: 2, next: 2 },
      { page: 2, incoming: nextPartial, settled: true, first: 2, next: 2 },
      { page: 2, incoming: blockedPage, settled: false, first: 1, next: 3 },
      { page: 2, incoming: verified([ld2]), settled: false, first: 1, next: 2 }
    ] as const)(
      'resumes page $page once after concurrent pagination (case $#)',
      async ({ page, incoming, settled, first, next }) => {
        const { feed, recovery, reads, finish } = await pendingNextPage(page);
        if (settled) {
          await finish(incoming);
          await feed.at([v1, v2]);
        }
        const [resume] = await actP(() => [recovery.resume()]);
        if (!settled) {
          expect(reads.first).toBe(1);
          await finish(incoming);
        }
        await actP(async () => expect(await resume).toBe('completed'));
        await feed.at(first === 2 ? [v1, ld1] : [v1, ld2]);
        await actP(async () => expect(await recovery.resume()).toBe('stale'));
        expect(reads).toEqual({ first, next });
        expect(feed.cur().verifyLinuxDoFeed).toBeUndefined();
      }
    );
    it('cancels verification without cancelling concurrent pagination', async () => {
      const { feed, recovery, onAbort, reads, finish } = await pendingNextPage(1);
      const abort = new AbortController();
      const [resumed] = await actP(() => [recovery.resume(abort.signal)]);
      abort.abort();
      await actP(async () => expect(await resumed).toBe('stale'));
      expect(onAbort).not.toHaveBeenCalled();
      expect(reads.first).toBe(1);
      await finish(onlyV2ex);
      await feed.at([v1, v2]);
    });
    it.each([
      { page: 1, change: 'source' },
      { page: 2, change: 'source' },
      { page: 1, change: 'session' },
      { page: 2, change: 'session' }
    ] as const)('retires page $page recovery on a $change change', async ({ page, change }) => {
      const { feed, recovery, reads, finish, env } = await pendingNextPage(page);
      const [resumed] = await actP(() => [recovery.resume()]);
      expect(reads.first).toBe(1);
      if (change === 'source') await actP(() => feed.cur().changeFeedSource('v2ex'));
      else {
        env.sessionEpochs = newEpoch;
        await feed.rerender();
      }
      await finish(page === 1 ? onlyV2ex : nextPartial);
      await actP(async () => expect(await resumed).toBe('stale'));
      expect(reads.next).toBe(page);
      if (change === 'source') {
        expect(feed.cur().feedSource).toBe('v2ex');
        expect(reads.first).toBe(1);
      } else if (page === 1) expect(reads.first).toBe(2);
    });

    it.each(['explicit', 'natural', 'v2ex-only', 'parse-empty'] as const)(
      'keeps linux.do verify on real %s paging',
      async (mode) => {
        const vRow = (id: number) => `<div class="cell item"><a class="topic-link" href="/t/${id}">V${id}</a></div>`;
        const ts = (m: number) => new Date(Date.UTC(2026, 9, 2, 12) + m * 60_000).toISOString();
        const ld = (id: number, m = -id) => ({
          id,
          slug: `l${id}`,
          title: `L${id}`,
          created_at: ts(m),
          posts_count: 1
        });
        let [ph, ldFetches]: ['init' | 'blk' | 'v2ex' | 'ld-empty' | 'ok', number] = ['init', 0];
        const [v2exOnly, nat, parseEmpty] = [mode === 'v2ex-only', mode === 'natural', mode === 'parse-empty'];
        const fetcher = jest.fn(async (input: string) => {
          const { hostname, pathname, searchParams } = new URL(input);
          if (hostname === 'www.v2ex.com') {
            if (ph === 'blk') return new Response('<div id="Main"></div>');
            const p = pathname === '/' ? 0 : Number(searchParams.get('p') || '1');
            const [id0, next] = p === 0 ? [3000, '/recent'] : [2500 - p * 40, p < 4 ? `/recent?p=${p + 1}` : ''];
            const tail = next ? `<a href="${next}">更多</a>` : '';
            return new Response(Array.from({ length: 30 }, (_, i) => vRow(id0 - i)).join('') + tail);
          }
          ldFetches += 1;
          const h403 = { status: 403, headers: { 'content-type': 'text/html' } };
          if (ph === 'blk' || ph === 'v2ex') return new Response('<title>Just a moment...</title>', h403);
          if (ph === 'ld-empty' || !searchParams.has('order')) return discourseList([]);
          const up = Number(searchParams.get('page') || 0);
          const topics = up < 2 ? Array.from({ length: 30 }, (_, i) => ld(up * 30 + i + 1)) : [ld(501, 5)];
          const nextUrl = ['/latest?order=created&page=1', '/latest?order=created&page=2'][up] ?? null;
          return discourseList(topics, up === 0 && v2exOnly ? null : nextUrl);
        });
        const fn = jest.fn(async (req) => getRealFeed({ ...req, includedSources: srcs, fetcher }));
        const f = await mountAggregate(fn, {
          anonymousSources: ['linuxdo'],
          readerData: readerDataWithEnabledSources(srcs)
        });
        await f.at(30).then(() => expect(f.cur().verifyLinuxDoFeed).toBeUndefined());
        if (!v2exOnly && !parseEmpty) await f.load('completed', 60);
        ph = 'blk';
        await actP(() => f.cur().refreshFeed()).then(() => waitFor(() => f.partial({ feedRefreshFailed: false })));
        if (parseEmpty) {
          ph = 'ld-empty';
          const rec = await f.verify('failed');
          await waitFor(() => f.partial({ prompts: 2 }));
          ph = 'ok';
          await actP(async () => expect(await rec.resume()).toBe('completed'));
          await waitFor(() =>
            expect([f.cur().verifyLinuxDoFeed, f.cur().feedOutcomeKind]).toEqual([undefined, 'data'])
          );
          return expect(f.items()).toHaveLength(30);
        }
        if (v2exOnly) ph = 'v2ex';
        const before = ldFetches;
        await f.load('completed', v2exOnly ? 60 : 90).then(() => expect(ldFetches).toBe(before));
        f.partial();
        ph = 'ok';
        await (nat ? f.load('completed') : f.verify('completed'));
        await waitFor(() => expect([f.cur().verifyLinuxDoFeed, f.cur().feedOutcomeKind]).toEqual([undefined, 'data']));
        if (nat) expect([ldFetches > before, f.items().some((x) => x.id === '501')]).toEqual([true, true]);
        else expect(f.items()).toHaveLength(30);
      }
    );

    it.each(['cold-cache', 'rejected-p2-mixed'] as const)('preserves linux.do verify across %s', async (mode) => {
      const ord = { kind: 'ordinary' as const, message: '连接超时', retryable: true };
      const vs = { validSources: srcs };
      if (mode === 'cold-cache') {
        let response = feedPage([v1], { errors: ldErr, validSources: ['v2ex'] });
        const fn = jest.fn(async () => response);
        const a = await mountAggregate(fn);
        await a.at([v1]).then(() => waitFor(() => a.partial({ prompts: 1 })));
        await unmounts.pop()!();
        response = feedPage([v1], { errors: { linuxdo: ord }, validSources: ['v2ex'] });
        const b = await mountAggregate(fn, {}, true);
        await b.at([v1]).then(() => b.partial({ prompts: 0 }));
        await actP(() => b.cur().refreshFeed()).then(() => waitFor(() => b.partial({ prompts: 0 })));
        response = feedPage([v1], { validSources: ['v2ex'] });
        const rec = await b.verify('failed');
        await waitFor(() => b.partial({ prompts: 1 }));
        response = feedPage([v1, ld1], vs);
        await actP(async () => expect(await rec.resume()).toBe('completed'));
        return b.at([v1, ld1]).then(() => expect(b.cur().verifyLinuxDoFeed).toBeUndefined());
      }
      const pending = Promise.withResolvers<FeedResponse>();
      let [p1, p2] = [0, 0];
      const p2Mix = feedPage([ld2], { errors: { v2ex: ord }, validSources: ['linuxdo'] });
      const fn = jest.fn(async ({ page = 1 }: { page?: number }) =>
        page === 1
          ? ++p1 === 1
            ? verificationPageResponse(1, 'partial')
            : feedPage([v1, ld1], vs)
          : ++p2 === 1
            ? p2Mix
            : pending.promise
      );
      const c = await mountAggregate(fn);
      await c.at([v1]).then(() => waitFor(() => c.partial({ prompts: 1 })));
      await c.load('failed').then(() => waitFor(() => c.partial({ prompts: 1, activeFeedState: { items: [v1] } })));
      const [loadMore] = await actP(() => [c.cur().loadFeed()]);
      await waitFor(() => expect(c.cur().activeFeedState.loadingMore).toBe(true));
      const rec = await c.verify();
      const [resume] = await actP(() => [rec.resume()]);
      await actP(async () => {
        pending.resolve(p2Mix);
        await loadMore;
        expect(await resume).toBe('completed');
      });
      await c.at([v1, ld1]).then(() => expect([p1, c.cur().verifyLinuxDoFeed]).toEqual([2, undefined]));
    });

    it('auto-prompts once per pull-to-refresh on identical partial data, and stays quiet on parse-empty or canceled refresh', async () => {
      let ph: 'partial' | 'other-err' | 'parse-empty' | 'cancel' = 'partial';
      const pending = Promise.withResolvers<FeedResponse>();
      let canceledSignal: AbortSignal | undefined;
      const fn = jest.fn(async ({ page = 1, signal }: { page?: number; signal?: AbortSignal }) => {
        if (page > 1 || ph === 'partial') return verificationPageResponse(page, 'partial');
        if (ph === 'other-err')
          return feedPage([], {
            errors: { v2ex: { kind: 'ordinary' as const, message: 'HTTP 502', retryable: true } }
          });
        if (ph === 'parse-empty')
          return annotateSourceDiagnosticSummary(feedPage([], { validSources: [] }), {
            parserVariant: 'aggregate-feed',
            candidateCount: 1,
            validCount: 0,
            droppedCount: 1,
            isParseEmpty: true
          });
        canceledSignal = signal;
        return pending.promise;
      });
      const f = await mountAggregate(fn);
      await f.at([v1]).then(() => waitFor(() => f.partial({ prompts: 1 })));
      const g1 = f.verification.mock.calls[0]?.[1]?.dismissalGroup;
      expect([f.verification.mock.calls[0]?.[1]?.explicit, Boolean(g1)]).toEqual([undefined, true]);
      await f.load('completed', [v1, v2]);
      f.partial({ prompts: 1, activeFeedState: { nextCursor: 'p3' } });

      // Structurally identical partial Page 1 on active pull-to-refresh MUST auto-prompt once with a new round group.
      await actP(() => f.cur().refreshFeed()).then(() => waitFor(() => f.partial({ prompts: 2 })));
      const g2 = f.verification.mock.calls[1]?.[1]?.dismissalGroup;
      expect([f.verification.mock.calls[1]?.[1]?.explicit, Boolean(g2), g2 === g1]).toEqual([undefined, true, false]);

      // Neither a sibling failure nor an empty parse should re-prompt from cached page 1.
      for (const failure of ['other-err', 'parse-empty'] as const) {
        ph = failure;
        await actP(() => f.cur().refreshFeed()).then(() =>
          waitFor(() => f.partial({ prompts: 2, feedRefreshFailed: true }))
        );
      }

      // Canceled refresh resolving late with ldErr must NOT auto-prompt either.
      ph = 'cancel';
      const [refresh] = await actP(() => [f.cur().refreshFeed()]);
      await waitFor(() => expect(canceledSignal).toBeDefined());
      await actP(() =>
        appQueryClient.cancelQueries({ predicate: (q) => q.queryKey[0] === 'forum' && q.queryKey[2] === 'feed' })
      );
      await waitFor(() => expect(canceledSignal?.aborted).toBe(true));
      await actP(async () => {
        pending.resolve(verificationPageResponse(1, 'partial'));
        await refresh;
      });
      f.partial({ prompts: 2 });
    });

    function mockLinuxDoLogin() {
      const initSpy = jest
        .spyOn(linuxDoLoginInitialization, 'waitForLinuxDoLoginInitialization')
        .mockResolvedValue(true);
      const loggedIn: SiteSessionState = {
        site: 'linuxdo',
        status: 'logged-in',
        cookieSummary: ['_forum_session'],
        isVerifying: false,
        currentUser: { ...testForumUser('linuxdo', '42', 'alice'), displayName: 'Alice' },
        lastVerifiedAt: '2026-08-18T00:00:00.000Z'
      };
      return { initSpy, loggedIn };
    }

    function useFeedVerificationPanel(loggedIn: SiteSessionState, notify: jest.Mock, noop: jest.Mock) {
      const [panelVisible, setPanelVisible] = useState(false);
      const [recoveryPanel, setRecoveryPanel] = useState<LinuxDoRecoveryPanel>({
        phase: 'idle',
        dedicated: false,
        results: []
      });
      const visibleRef = useRef(false);
      const sessionRef = useRef(0);
      const webViewRef = useRef({ stopLoading: noop, injectJavaScript: noop });
      const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

      function options(
        getRecoveryScope: () => string,
        isRecoveryRouteFocused?: (key: string) => boolean
      ): Parameters<typeof useVerificationController>[0] {
        return {
          getLinuxDoSurfaceGeneration: () => undefined,
          canOpenLinuxDoPanel: () => true,
          canRecheckPreviousAccount: () => false,
          awaitLinuxDoWebViewUnmount: async () => undefined,
          isRecoveryRouteFocused: () => true,
          onBeforeLinuxDoSurfaceOpened: () => undefined,
          onQueuedLinuxDoLoginCanceled: () => undefined,
          prepareLinuxDoCookieResponseBarrier: async () => undefined,
          awaitLinuxDoCookieHandoff: async () => undefined,
          fetcher: jest.fn(),
          handoffLinuxDoCookies: async () => undefined,
          changeNodeSeekLoginPanel: noop,
          closeYaohuoLoginPanel: noop,
          commitLinuxDoWebViewUserAgent: noop,
          getRecoveryScope: () => ({
            sourceEnabled: true,
            identityKey: getRecoveryScope(),
            identityTrust: 'confirmed',
            sessionEpoch: 0
          }),
          isLinuxDoSurfaceVisible: () => visibleRef.current,
          ...(isRecoveryRouteFocused ? { isRecoveryRouteFocused } : {}),
          linuxDoWebViewMountTimerRef: timerRef,
          linuxDoWebViewRef: webViewRef as never,
          linuxDoWebViewSessionRef: sessionRef,
          notify,
          onLinuxDoSurfaceClosed: () => {
            visibleRef.current = false;
            setPanelVisible(false);
          },
          onLinuxDoSurfaceOpened: () => {
            visibleRef.current = true;
            setPanelVisible(true);
          },
          onLoginWebViewFailure: noop,
          onRecoveryStateChanged: setRecoveryPanel,
          reconcileAccountStatus: async () => ({ status: 'same', session: loggedIn }),
          setLinuxDoWebViewError: noop,
          setLinuxDoWebViewKey: noop,
          setLoadingLinuxDoPage: noop,
          setMountLinuxDoWebView: noop,
          updateLinuxDoSession: noop,
          updateNodeSeekSession: noop
        };
      }
      return { panelVisible, recoveryPanel, sessionRef, options };
    }

    async function mountVerificationFeed(loggedIn: SiteSessionState, readGateway: ReadGateway, sources?: Source[]) {
      const notify = jest.fn();
      const noop = jest.fn();
      const feedOptions = sources
        ? {
            notify,
            readerData: readerDataWithEnabledSources(sources),
            showNodeSeekVerification: noop,
            requestYaohuoVerification: noop,
            showYaohuoLogin: noop
          }
        : {};
      const hook = await renderHook(() => {
        const { panelVisible, recoveryPanel, options } = useFeedVerificationPanel(loggedIn, notify, noop);
        const verification = useVerificationController(options(() => 'linuxdo:test'));
        const feed = useFeedRuntime({
          ...feedOptions,
          readGateway,
          accountSurfaceActive: panelVisible,
          showLinuxDoVerification: verification.showLinuxDoVerification
        });
        return { feed, verification, panelVisible, recoveryPanel };
      });
      unmounts.push(() => hook.unmount());
      return () => hook.result.current;
    }
    it('keeps the clicked banner recoverable through a second explicit website check', async () => {
      const { initSpy, loggedIn } = mockLinuxDoLogin();
      const watch = jest.fn<void, Parameters<ReadGateway['watchLinuxDoNewTopics']>>();
      const fresh = feedTopic('linuxdo', '42', '新帖', { createdAt: '2026-08-19T01:00:00Z' });
      const load = mockNewTopics()
        .mockRejectedValueOnce(cloudflareError())
        .mockRejectedValueOnce(cloudflareError())
        .mockResolvedValueOnce(feedPage([fresh]));
      const readGateway = {
        ...feedGateway({ getFeed: async () => feedPage([ld1]) }),
        watchLinuxDoNewTopics: watch,
        getLinuxDoNewTopics: load
      };
      try {
        const cur = await mountVerificationFeed(loggedIn, readGateway);
        await actP(() => cur().feed.changeFeedSource('linuxdo'));
        await waitFor(() => expect(watch).toHaveBeenCalledTimes(1));
        await actP(() => watch.mock.calls[0]![0].onTopics([fresh], 42));
        await actP(() => cur().feed.newTopics?.onPress());
        await waitFor(() => expect(cur().panelVisible).toBe(true));
        await actP(() => cur().verification.checkLinuxDoCookie());
        await waitFor(() =>
          expect(cur().recoveryPanel).toMatchObject({
            phase: 'result',
            results: [{ outcome: 'verification-required' }]
          })
        );
        await actP(() => cur().verification.retryLinuxDoRecovery());
        expect(cur().recoveryPanel.phase).toBe('web');
        expect(load).toHaveBeenCalledTimes(2);
        await actP(() => cur().verification.checkLinuxDoCookie());
        await waitFor(() => expect(cur().panelVisible).toBe(false));
        expect(load.mock.calls.map(([request]) => request.ids)).toEqual([['42'], ['42'], ['42']]);
        await waitFor(() => expect(cur().feed.activeFeedState.items).toEqual([fresh, ld1]));
        expect(cur().feed.newTopics?.count ?? 0).toBe(0);
      } finally {
        initSpy.mockRestore();
      }
    });

    function verificationPageResponse(page: number, phase: 'partial' | 'empty' | 'ok') {
      if (page > 1) return feedPage([v2], { ...more(3), errors: ldErr, validSources: ['v2ex'] });
      if (phase === 'partial') return feedPage([v1], { ...more(2), errors: ldErr, validSources: ['v2ex'] });
      if (phase === 'empty') return feedPage([v1], { validSources: ['v2ex'] });
      return verified([v1, ld1]);
    }

    it('wires real Feed and Account verification controller across initial block, dismiss, loadMore, identical refresh, manual reopen, and recovery', async () => {
      const { initSpy, loggedIn } = mockLinuxDoLogin();
      let ph: 'partial' | 'empty' | 'ok' = 'partial';
      const getFeed = mockGetFeed(async ({ page = 1 }) => verificationPageResponse(page, ph));
      try {
        const cur = await mountVerificationFeed(loggedIn, feedGateway({ getFeed }), srcs);
        const waitSettle = () => actP(() => new Promise<void>((r) => setTimeout(r, 400)));
        const feedQueryState = () =>
          appQueryClient.getQueryCache().findAll({
            predicate: (q) => q.queryKey[0] === 'forum' && q.queryKey[1] === 'all' && q.queryKey[2] === 'feed'
          })[0]?.state;

        // 1. Initial partial block on "全部" auto-opens verification panel once.
        await waitFor(() => expect(cur().feed.activeFeedState.items).toEqual([v1]));
        await waitFor(() => expect(cur().panelVisible).toBe(true));
        expect(cur().feed).toMatchObject({ feedOutcomeKind: 'partial' });
        expect(Boolean(cur().feed.verifyLinuxDoFeed)).toBe(true);
        expect([feedQueryState()?.errorUpdateCount, feedQueryState()?.dataUpdateCount]).toEqual([0, 1]);

        // 2. User closes panel; same-round loadMore stays quiet and keeps pagination + top verify button.
        await actP(() => cur().verification.closeLinuxDoPanel());
        expect(cur().panelVisible).toBe(false);
        await waitSettle();
        await actP(async () => expect(await cur().feed.loadFeed()).toBe('completed'));
        await waitFor(() => expect(cur().feed.activeFeedState.items).toEqual([v1, v2]));
        expect(cur().panelVisible).toBe(false);
        expect(cur().feed).toMatchObject({
          feedOutcomeKind: 'partial',
          activeFeedState: { hasMore: true, nextCursor: 'p3' }
        });
        expect(Boolean(cur().feed.verifyLinuxDoFeed)).toBe(true);

        // 3. Active pull-to-refresh returning structurally identical partial Page 1 re-opens panel once.
        await actP(() => cur().feed.refreshFeed());
        await waitFor(() => expect(cur().panelVisible).toBe(true));
        expect(feedQueryState()?.errorUpdateCount).toBe(0);
        expect((feedQueryState()?.dataUpdateCount ?? 0) >= 3).toBe(true);

        // 4. User closes again, then clicks top "验证 linux.do" -> manual reopen always works.
        await actP(() => cur().verification.closeLinuxDoPanel());
        expect(cur().panelVisible).toBe(false);
        await waitSettle();
        await actP(() => cur().feed.verifyLinuxDoFeed?.());
        await waitFor(() => expect(cur().panelVisible).toBe(true));

        // 5. Recovery check hitting missing linux.do receipt returns 'failed' & preserves top button; valid read completes.
        ph = 'empty';
        await actP(() => cur().verification.checkLinuxDoCookie());
        await waitFor(() =>
          expect(cur().recoveryPanel).toMatchObject({ phase: 'result', results: [{ outcome: 'failed' }] })
        );
        expect(Boolean(cur().feed.verifyLinuxDoFeed)).toBe(true);

        await actP(() => cur().verification.closeLinuxDoPanel());
        await waitSettle();
        ph = 'ok';
        await actP(() => cur().feed.verifyLinuxDoFeed?.());
        await waitFor(() => expect(cur().panelVisible).toBe(true));
        await actP(() => cur().verification.checkLinuxDoCookie());
        await waitFor(() => expect(cur().feed.activeFeedState.items).toEqual([v1, ld1]));
        await waitFor(() => expect(cur().panelVisible).toBe(false));
        expect(cur().feed).toMatchObject({ feedOutcomeKind: 'data', verifyLinuxDoFeed: undefined });
      } finally {
        initSpy.mockRestore();
      }
    });

    it('resumes the original aggregate Feed read after switching tabs during probe wait, and invalidates stale recoveries on close, route removal, query switch, account switch, or new round', async () => {
      const { initSpy, loggedIn } = mockLinuxDoLogin();
      const makeProbe = () => {
        const settled = Promise.withResolvers<void>();
        return {
          settled,
          probe: {
            settled: settled.promise,
            receive: jest.fn(),
            cancel: jest.fn(),
            snapshot: () => ({
              traceId: 'probe-1',
              startedAt: 0,
              completedAt: undefined,
              fields: { probeNativeResult: 'success' as const, probeWebViewResult: 'success' as const }
            })
          }
        };
      };

      const resolveProbe = (probe: PromiseWithResolvers<void>) =>
        actP(async () => {
          probe.resolve();
          await Promise.resolve();
        });

      const mountLinked = async (
        customGetFeed?: (request: Parameters<ReadGateway['getFeed']>[0]) => Promise<FeedResponse>,
        documentKeyBase = 1000
      ) => {
        let ph: 'partial' | 'ok' = 'partial';
        const getFeed = jest.fn(async (request: Parameters<ReadGateway['getFeed']>[0]) => {
          if (customGetFeed) return customGetFeed(request);
          const { source, page = 1 } = request;
          if (source === 'v2ex') return feedPage([v2], { validSources: ['v2ex'] });
          return verificationPageResponse(page, ph);
        });
        const gw = feedGateway({ getFeed });
        const notify = jest.fn();
        const noop = jest.fn();
        const readerData = readerDataWithEnabledSources(srcs);
        const capturedRecoveries: ReadRecovery[] = [];
        let route = { routeKey: 'feed-tab', routeExists: true, epochs: initialForumSessionEpochs, scope: 'linuxdo:u1' };
        let currentFeed: ReturnType<typeof useFeedRuntime> | null = null;
        let currentPanel!: Pick<
          ReturnType<typeof useFeedVerificationPanel>,
          'panelVisible' | 'recoveryPanel' | 'sessionRef'
        > & {
          verification: ReturnType<typeof useVerificationController>;
        };
        function FeedChild(
          props: Pick<
            FeedRuntimeOptions,
            'active' | 'accountSurfaceActive' | 'sessionEpochs' | 'showLinuxDoVerification'
          >
        ) {
          const feed = useFeedRuntime({
            ...props,
            notify,
            readerData,
            readGateway: gw,
            showNodeSeekVerification: noop,
            requestYaohuoVerification: noop,
            showYaohuoLogin: noop
          });
          useLayoutEffect(() => {
            currentFeed = feed;
            return () => {
              currentFeed = null;
            };
          }, [feed]);
          return null;
        }
        function Harness({ routeKey, routeExists, epochs, scope }: typeof route) {
          const { panelVisible, recoveryPanel, sessionRef, options } = useFeedVerificationPanel(loggedIn, notify, noop);
          const routeKeyRef = useCommittedRef(routeKey);
          const scopeRef = useCommittedRef(scope);
          const verification = useVerificationController({
            ...options(
              () => scopeRef.current,
              (key) => routeKeyRef.current === key
            )
          });
          const presented = Boolean(recoveryPanel.routeKey && routeKey === recoveryPanel.routeKey);
          useEffect(() => {
            if (presented) verification.tryLinuxDoPostChallengeCheck();
          }, [presented, recoveryPanel.routeKey, verification.tryLinuxDoPostChallengeCheck]);
          useEffect(() => {
            const origin = recoveryPanel.routeKey;
            if (origin && routeKey !== origin && !routeExists) {
              verification.closeLinuxDoPanel(true, 'navigation-away');
            }
          }, [recoveryPanel.routeKey, routeExists, routeKey, verification.closeLinuxDoPanel]);
          const prevScopeRef = useRef(scope);
          useEffect(() => {
            if (prevScopeRef.current !== scope && recoveryPanel.phase !== 'idle') {
              verification.closeLinuxDoPanel(true, 'navigation-away');
            }
            prevScopeRef.current = scope;
          }, [recoveryPanel.phase, scope, verification.closeLinuxDoPanel]);
          useLayoutEffect(() => {
            currentPanel = { verification, panelVisible, recoveryPanel, sessionRef };
          }, [panelVisible, recoveryPanel, verification]);
          if (!routeExists) return null;
          return (
            <FeedChild
              active={routeKey === 'feed-tab'}
              accountSurfaceActive={panelVisible}
              sessionEpochs={epochs}
              showLinuxDoVerification={(msg, rec) => {
                if (rec) capturedRecoveries.push(rec);
                return verification.showLinuxDoVerification(msg, rec, 'feed-tab');
              }}
            />
          );
        }
        appQueryClient.clear();
        const renderTree = () => (
          <QueryTestWrapper>
            <Harness {...route} />
          </QueryTestWrapper>
        );
        const view = await render(renderTree());
        unmounts.push(() => view.unmount());
        const cur = () => ({ ...currentPanel, feed: currentFeed });
        const triggerChallengeReady = async () => {
          const { settled, probe } = makeProbe();
          const probeSpy = jest
            .spyOn(cloudflareEgressDiagnostics, 'startCloudflareEgressProbe')
            .mockReturnValueOnce(probe);
          try {
            const key = cur().sessionRef.current;
            await actP(() => {
              cur().verification.observeLinuxDoForumDocument(key, 'challenge-return');
              cur().verification.handleLinuxDoMessage(
                linuxDoWebViewMessage('https://linux.do', {
                  documentKey: `https://linux.do/latest:${documentKeyBase + key}`,
                  status: 'logged-in',
                  hasChallengeMarker: false,
                  hasSessionInitialization: true,
                  userAgent: 'agent'
                }),
                key
              );
            });
          } finally {
            probeSpy.mockRestore();
          }
          return settled;
        };
        return {
          cur,
          getFeed,
          capturedRecoveries,
          setPhase: (next: 'partial' | 'ok') => {
            ph = next;
          },
          setRoute: async (routeKey: string, routeExists = true) => {
            route = { ...route, routeKey, routeExists };
            await view.rerender(renderTree());
          },
          setAccount: async (epoch: number, scope: string) => {
            route = { ...route, epochs: { ...initialForumSessionEpochs, linuxdo: epoch }, scope };
            await view.rerender(renderTree());
          },
          triggerChallengeReady
        };
      };

      async function leaveDuringProbe({ remove = false, checkFirstPage = false } = {}) {
        const screen = await mountLinked();
        if (checkFirstPage) await waitFor(() => expect(screen.cur().feed?.activeFeedState.items).toEqual([v1]));
        await waitFor(() => expect(screen.cur().panelVisible).toBe(true));
        const recovery = screen.capturedRecoveries[0]!;
        const probe = await screen.triggerChallengeReady();
        const before = screen.getFeed.mock.calls.length;
        const aggregateCalls = () => screen.getFeed.mock.calls.filter(([request]) => request.source === 'all');
        const initialAggregateCount = aggregateCalls().length;
        await screen.setRoute('library-tab', !remove);
        const finish = () => {
          screen.setPhase('ok');
          return resolveProbe(probe);
        };
        return { ...screen, before, aggregateCalls, initialAggregateCount, recovery, finish };
      }

      async function expectStale(recovery: ReadRecovery) {
        expect(recovery.isCurrent?.()).toBe(false);
        await actP(async () => expect(await recovery.resume()).toBe('stale'));
      }

      try {
        const happy = await leaveDuringProbe({ checkFirstPage: true });
        await happy.finish();
        expect(happy.getFeed).toHaveBeenCalledTimes(happy.before);
        expect(happy.cur().panelVisible).toBe(true);

        await happy.setRoute('feed-tab', true);
        await waitFor(() => expect(happy.cur().feed?.activeFeedState.items).toEqual([v1, ld1]));
        await waitFor(() => expect(happy.cur().panelVisible).toBe(false));
        expect(happy.cur().recoveryPanel.phase).toBe('idle');
        expect(happy.cur().feed).toMatchObject({ feedOutcomeKind: 'data', verifyLinuxDoFeed: undefined });
        expect(happy.getFeed).toHaveBeenCalledTimes(happy.before + 1);

        const closed = await leaveDuringProbe();
        await actP(() => closed.cur().verification.closeLinuxDoPanel());
        await closed.finish();
        await closed.setRoute('feed-tab', true);
        await actP(() => new Promise<void>((r) => setTimeout(r, 20)));
        expect(closed.getFeed).toHaveBeenCalledTimes(closed.before);
        expect(closed.cur().feed?.activeFeedState.items).toEqual([v1]);

        const removed = await leaveDuringProbe({ remove: true });
        await waitFor(() => expect(removed.cur().panelVisible).toBe(false));
        await removed.finish();
        await expectStale(removed.recovery);
        expect(removed.getFeed).toHaveBeenCalledTimes(removed.before);

        const switched = await leaveDuringProbe();
        await switched.finish();
        await actP(() => switched.cur().feed?.changeFeedSource('v2ex'));
        expect(switched.recovery.isCurrent?.()).toBe(false);
        await switched.setRoute('feed-tab', true);
        await waitFor(() =>
          expect(switched.cur().recoveryPanel).toMatchObject({ phase: 'result', results: [{ outcome: 'stale' }] })
        );

        expect(switched.aggregateCalls()).toHaveLength(switched.initialAggregateCount);
        await actP(() => switched.cur().feed?.changeFeedSource('all'));
        await waitFor(() => expect(switched.cur().feed?.activeFeedState.items).toEqual([v1, ld1]));
        const callsAfterReselectAll = switched.getFeed.mock.calls.length;

        await expectStale(switched.recovery);
        expect(switched.getFeed).toHaveBeenCalledTimes(callsAfterReselectAll);

        const account = await leaveDuringProbe();
        await account.setAccount(1, 'linuxdo:u2');
        await waitFor(() => expect(account.cur().panelVisible).toBe(false));
        await account.finish();
        await expectStale(account.recovery);

        const rounds = await mountLinked();
        await waitFor(() => expect(rounds.cur().panelVisible).toBe(true));
        const round1Recovery = rounds.capturedRecoveries[0]!;
        await actP(() => rounds.cur().verification.closeLinuxDoPanel());
        await actP(() => new Promise<void>((r) => setTimeout(r, 400)));
        await actP(() => rounds.cur().feed?.refreshFeed());
        await waitFor(() => expect(rounds.cur().panelVisible).toBe(true));
        await expectStale(round1Recovery);

        // Page 2 must resume with its original cursor before a healthy invalidation can replay both pages.
        let p2Phase: 'blocked' | 'ok' = 'blocked';
        const p2Requests: string[] = [];
        const p2GetFeed = jest.fn(async ({ page = 1, cursor }: Parameters<ReadGateway['getFeed']>[0]) => {
          p2Requests.push(`${page}:${cursor ?? ''}`);
          if (page === 1) return feedPage([v1, ld1], { ...more(2), validSources: srcs });
          return p2Phase === 'blocked'
            ? feedPage([], { ...more(2), errors: ldErr, validSources: [] })
            : feedPage([v2, ld2], { ...more(3), validSources: srcs });
        });
        const p2 = await mountLinked(p2GetFeed, 2000);

        await waitFor(() => expect(p2.cur().feed?.activeFeedState.items).toEqual([v1, ld1]));
        expect(p2Requests).toEqual(['1:']);

        await actP(async () => expect(await p2.cur().feed?.loadFeed()).toBe('failed'));
        await waitFor(() => expect(p2.cur().panelVisible).toBe(true));
        expect(p2Requests).toEqual(['1:', '2:p2']);

        const p2ProbeSettled = await p2.triggerChallengeReady();

        await p2.setRoute('library-tab');
        p2Phase = 'ok';
        await resolveProbe(p2ProbeSettled);
        expect(p2Requests).toEqual(['1:', '2:p2']);

        await p2.setRoute('feed-tab');
        await waitFor(() => expect(p2.cur().feed?.activeFeedState.items).toEqual([v1, ld1, v2, ld2]));
        await waitFor(() => expect(p2.cur().panelVisible).toBe(false));
        expect(p2Requests).toEqual(['1:', '2:p2', '2:p2']);
        expect(p2.cur().recoveryPanel.phase).toBe('idle');
        expect(p2.cur().feed).toMatchObject({
          feedOutcomeKind: 'data',
          verifyLinuxDoFeed: undefined,
          activeFeedState: { hasMore: true, nextCursor: 'p3' }
        });

        // Healthy Feed invalidated while unfocused (e.g. returning from TopicComposer) still refetches loaded pages on return.
        await p2.setRoute('library-tab');
        await actP(() =>
          appQueryClient.invalidateQueries({
            predicate: ({ queryKey }) => queryKey[0] === 'forum' && queryKey[2] === 'feed',
            refetchType: 'none'
          })
        );
        await p2.setRoute('feed-tab');
        await waitFor(() => expect(p2Requests).toEqual(['1:', '2:p2', '2:p2', '1:', '2:p2']));
      } finally {
        initSpy.mockRestore();
      }
    });
  });
});
