import { afterEach } from '@jest/globals';
import { act, render, renderHook as renderNativeHook, waitFor } from '@testing-library/react-native';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { onlineManager } from '@tanstack/react-query';
import { useFeedController } from '@/features/feed/useFeedController';
import { useVerificationController, type LinuxDoRecoveryPanel } from '@/features/account/useVerificationController';
import * as cloudflareEgressDiagnostics from '@/platform/network/cloudflareEgressDiagnostics';
import * as linuxDoLoginInitialization from '@/platform/network/linuxDoLoginInitialization';
import type { SiteSessionState } from '@/domain/session/siteSessionState';
import { useForumCatalogRuntime } from '@/app/useForumCatalogRuntime';
import { createEmptyReaderData, topicKey } from '@/domain/reader/readerData';
import { canonicalEnabledSourcesKey, projectContentSourcePreferences } from '@/domain/reader/contentSourcePreferences';
import { annotateSourceDiagnosticSummary } from '@/platform/diagnostics/sourceDiagnosticSummary';
import { createDiscourseReadingRuntime, discourseReadingQueryKey } from '@/platform/query/discourseReadingRuntime';
import { readingResumeAnchor } from '@/domain/forum/discourseReading';
import { createReadGateway, type ReadGateway } from '@/sources/readGateway';
import { getFeed as getRealFeed } from '@/sources/feedRead';
import { appQueryClient, forumQueryKeys } from '@/platform/query/serverState';
import { initialForumSessionEpochs, type ForumSessionEpochs } from '@/platform/query/sessionEpochs';
import { resetForumSourceQueries } from '@/features/account/sessionQueryOwnership';
import type { ReadRecovery } from '@/platform/query/readRecovery';
import { sessionSources, sourceValues, type SessionSource, type Source } from '@/domain/forum/sourceCatalog';
import type { Category, FeedResponse, SourceErrors, Topic } from '@/domain/forum/models';
import { aggregateForumReadPlan, resolveForumReadPlan, type ForumReadOperation } from '@/domain/forum/readPlan';
import { isSessionSource } from '@/domain/forum/sourceCatalog';
import { QueryTestWrapper } from '../QueryTestWrapper';

function renderHook<Result>(callback: () => Result) {
  appQueryClient.clear();
  return renderNativeHook(callback, { wrapper: QueryTestWrapper });
}

const defaultEnabledSourcesKey = canonicalEnabledSourcesKey(createEmptyReaderData().settings.contentSources);

type FeedRuntimeOptions = Omit<
  Parameters<typeof useFeedController>[0],
  'catalogCategories' | 'enabledSources' | 'enabledSourcesKey'
> & {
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
          authSurfaceOpen: identityBarriers.includes(source),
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

function useFeedRuntime({ catalogActive, deferSecondaryCatalogs, ...options }: FeedRuntimeOptions) {
  const sourceProjection = projectContentSourcePreferences(options.readerData.settings.contentSources);
  const enabledSources = new Set(sourceProjection.enabledSources);
  const readGateway = {
    ...options.readGateway,
    getReadPlan: (source: Source, operation: ForumReadOperation) =>
      testReadPlan(
        source,
        operation,
        enabledSources.has(source),
        options.identityBarriers,
        options.sessionEpochs,
        options.anonymousSources
      )
  } as ReadGateway;
  const catalog = useForumCatalogRuntime({
    active: (catalogActive ?? options.active) && !options.linuxDoVerificationActive,
    deferSecondary: deferSecondaryCatalogs,
    enabledFeedSources: sourceProjection.enabledSources,
    readGateway,
    sessionEpochs: options.sessionEpochs
  });
  return useFeedController({
    ...options,
    enabledSources: sourceProjection.enabledSources,
    enabledSourcesKey: canonicalEnabledSourcesKey(options.readerData.settings.contentSources),
    readGateway,
    catalogCategories: catalog.categories
  });
}

function readerDataWithEnabledSources(enabledSources: readonly Source[]) {
  const data = createEmptyReaderData();
  const enabled = new Set(enabledSources);
  return {
    ...data,
    settings: {
      ...data.settings,
      contentSources: [
        ...enabledSources.map((source) => ({ source, enabled: true })),
        ...sourceValues.filter((source) => !enabled.has(source)).map((source) => ({ source, enabled: false }))
      ]
    }
  };
}

describe('Feed controller sessions', () => {
  it.each(['categories', 'next-page', 'cancel'] as const)(
    'restores the original NodeSeek %s while the Feed still observes the public lane',
    async (operation) => {
      const enabledSources: Source[] = ['nodeseek'];
      const readerData = readerDataWithEnabledSources(enabledSources);
      const firstTopic: Topic = {
        source: 'nodeseek',
        id: '1',
        title: '第一条主题',
        url: 'https://www.nodeseek.com/post-1-1',
        author: 'alice',
        createdAt: '2026-07-20T00:00:00.000Z',
        replyCount: 0
      };
      const secondTopic = { ...firstTopic, id: '2', url: 'https://www.nodeseek.com/post-2-1' };
      const expectedCategory: Category = { source: 'nodeseek', id: 'tech', name: '技术' };
      const empty = { items: [], errors: {}, hasMore: false, nextPage: null };
      const errors: SourceErrors = {
        nodeseek: { kind: 'verification-required', message: 'NodeSeek 需要验证' }
      };
      let authSurfaceOpen = false;
      let foregroundReadDuringHandoff = false;
      let failNextRefresh = false;
      const getCategories = jest
        .fn<ReturnType<ReadGateway['getCategories']>, Parameters<ReadGateway['getCategories']>>()
        .mockImplementation(async (_options, context) => {
          const authenticated = context?.plan?.cacheScope === 'authenticated:0';
          if (operation !== 'categories') return { items: [], errors: {} };
          if (!authenticated) return { items: [], errors: authSurfaceOpen ? errors : {} };
          return foregroundReadDuringHandoff ? { items: [expectedCategory], errors: {} } : { items: [], errors };
        });
      const getFeed = jest
        .fn<ReturnType<ReadGateway['getFeed']>, Parameters<ReadGateway['getFeed']>>()
        .mockImplementation(async ({ source, page = 1 }, context) => {
          if (source !== 'nodeseek') return empty;
          if (context?.plan?.cacheScope !== 'authenticated:0') return authSurfaceOpen ? { ...empty, errors } : empty;
          if (failNextRefresh) return { ...empty, errors };
          if (page === 1) return { ...empty, items: [firstTopic], hasMore: true, nextPage: 2, nextCursor: 'page-2' };
          return foregroundReadDuringHandoff ? { ...empty, items: [secondTopic] } : { ...empty, errors };
        });
      const showNodeSeekVerification = jest.fn<void, [message?: string, recovery?: ReadRecovery]>();
      const readGateway = {
        getCategories,
        getFeed,
        getReadPlan: (source: Source, requestedOperation: ForumReadOperation) =>
          resolveForumReadPlan(source, requestedOperation, source === 'nodeseek', {
            source: 'nodeseek',
            authenticated: true,
            identityKey: 'nodeseek:test',
            identityTrust: 'confirmed',
            sessionEpoch: 0,
            authSurfaceOpen,
            ...(foregroundReadDuringHandoff ? { foregroundReadDuringHandoff: true } : {})
          })
      } as unknown as ReadGateway;
      const hook = await renderHook(() =>
        useFeedController({
          active: true,
          enabledSources,
          enabledSourcesKey: 'nodeseek',
          feedLayoutKey: 'nodeseek',
          catalogCategories: [],
          linuxDoVerificationActive: false,
          nodeSeekVerificationActive: authSurfaceOpen,
          notify: jest.fn(),
          readerData,
          readerDataLoaded: true,
          showLinuxDoVerification: jest.fn(),
          showNodeSeekVerification,
          showYaohuoLogin: jest.fn(),
          readGateway
        })
      );
      try {
        await act(async () => hook.result.current.changeFeedSource('nodeseek'));
        await waitFor(() => expect(hook.result.current.activeFeedState.items).toEqual([firstTopic]));
        if (operation !== 'categories') {
          await act(async () => {
            await hook.result.current.loadFeed();
          });
        }
        await waitFor(() => expect(showNodeSeekVerification).toHaveBeenCalledTimes(1));
        const recovery = showNodeSeekVerification.mock.calls[0][1];
        expect(recovery?.queryKey.slice(0, 3)).toEqual([
          'forum',
          'nodeseek',
          operation === 'categories' ? 'categories' : 'feed'
        ]);
        authSurfaceOpen = true;
        await act(async () => hook.rerender(undefined));
        await waitFor(() => {
          expect(hook.result.current.feedOutcomeKind).toBe('auth');
          expect(showNodeSeekVerification).toHaveBeenCalledTimes(1);
        });
        expect(hook.result.current.activeFeedState.items).toEqual([]);
        if (operation === 'cancel') {
          authSurfaceOpen = false;
          await act(async () => hook.rerender(undefined));
          await waitFor(() => expect(hook.result.current.activeFeedState.items).toEqual([firstTopic]));
          expect(showNodeSeekVerification).toHaveBeenCalledTimes(1);
          failNextRefresh = true;
          await act(async () => hook.result.current.refreshFeed());
          await waitFor(() => expect(showNodeSeekVerification).toHaveBeenCalledTimes(2));
          return;
        }
        await act(async () => {
          foregroundReadDuringHandoff = true;
          await expect(recovery?.resume()).resolves.toBe('completed');
          authSurfaceOpen = false;
          foregroundReadDuringHandoff = false;
        });
        await act(async () => hook.rerender(undefined));
        if (operation === 'categories') {
          await waitFor(() => expect(hook.result.current.categories).toEqual([expectedCategory]));
          expect(
            getCategories.mock.calls.filter(([, context]) => context?.plan?.cacheScope === 'authenticated:0')
          ).toHaveLength(2);
        } else {
          await waitFor(() => expect(hook.result.current.activeFeedState.items).toEqual([firstTopic, secondTopic]));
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
          await act(async () => hook.result.current.refreshFeed());
          await waitFor(() => expect(showNodeSeekVerification).toHaveBeenCalledTimes(2));
        }
      } finally {
        await hook.unmount();
      }
    }
  );

  it('shows a loading state during a retry after a cached empty feed failed to refresh', async () => {
    const empty: FeedResponse = { items: [], errors: {}, hasMore: false, nextPage: null };
    const next = Promise.withResolvers<FeedResponse>();
    const getFeed = jest
      .fn<Promise<FeedResponse>, Parameters<ReadGateway['getFeed']>>()
      .mockResolvedValueOnce(empty)
      .mockRejectedValueOnce(new Error('更新失败'))
      .mockImplementationOnce(() => next.promise);
    const readGateway = {
      getFeed,
      getCategories: jest.fn(async () => ({ items: [], errors: {} }))
    } as unknown as ReadGateway;
    const readerData = readerDataWithEnabledSources(['v2ex']);
    const hook = await renderHook(() =>
      useFeedRuntime({
        active: true,
        linuxDoVerificationActive: false,
        readerData,
        readerDataLoaded: true,
        notify: jest.fn(),
        showLinuxDoVerification: jest.fn(),
        showNodeSeekVerification: jest.fn(),
        showYaohuoLogin: jest.fn(),
        readGateway
      })
    );
    await waitFor(() => expect(hook.result.current.feedOutcomeKind).toBe('empty'));
    await act(async () => {
      await hook.result.current.refreshFeed();
    });
    await waitFor(() => expect(hook.result.current.feedOutcomeKind).toBe('error'));
    let retry: Promise<void> | undefined;
    await act(async () => {
      retry = hook.result.current.refreshFeed();
    });
    await waitFor(() => expect(getFeed).toHaveBeenCalledTimes(3));
    try {
      await waitFor(() => expect(hook.result.current.feedBusy).toBe(true));
    } finally {
      await act(async () => {
        next.resolve(empty);
        await retry;
      });
    }
    await waitFor(() => expect(hook.result.current.feedOutcomeKind).toBe('empty'));
  });

  it('keeps a local reading filter pending until reader history is available', async () => {
    let readerDataLoaded = false;
    const getFeed = jest.fn(async (): Promise<FeedResponse> => ({ items: [], errors: {}, hasMore: false }));
    const readGateway = {
      getFeed,
      getCategories: jest.fn(async () => ({ items: [], errors: {} }))
    } as unknown as ReadGateway;
    const readerData = readerDataWithEnabledSources(['v2ex']);
    const hook = await renderHook(() =>
      useFeedRuntime({
        active: true,
        linuxDoVerificationActive: false,
        notify: jest.fn(),
        readerData,
        readerDataLoaded,
        readGateway,
        showLinuxDoVerification: jest.fn(),
        showNodeSeekVerification: jest.fn(),
        showYaohuoLogin: jest.fn()
      })
    );
    await waitFor(() => expect(hook.result.current.feedOutcomeKind).toBe('empty'));

    await act(() => hook.result.current.setReadingFilter('read'));
    expect(hook.result.current.feedBusy).toBe(true);
    expect(hook.result.current.feedOutcomeKind).toBeUndefined();
    expect(getFeed).toHaveBeenCalledTimes(1);

    readerDataLoaded = true;
    await hook.rerender(undefined);
    expect(hook.result.current.feedBusy).toBe(false);
    expect(hook.result.current.feedOutcomeKind).toBe('empty');
  });

  it.each([
    ['focus', 'loadFeed'],
    ['focus', 'refreshFeed'],
    ['source', 'loadFeed'],
    ['source', 'refreshFeed']
  ] as const)('ignores a queued viewport read after the %s changes (%s)', async (change, read) => {
    let active = true;
    const getFeed = jest.fn(async ({ page }: Parameters<ReadGateway['getFeed']>[0]): Promise<FeedResponse> => {
      return { items: [], errors: {}, hasMore: page === 1, nextPage: page === 1 ? 2 : null };
    });
    const readGateway = {
      getFeed,
      getCategories: jest.fn(async () => ({ items: [], errors: {} }))
    } as unknown as ReadGateway;
    const readerData = createEmptyReaderData();
    const hook = await renderHook(() =>
      useFeedRuntime({
        active,
        linuxDoVerificationActive: false,
        notify: jest.fn(),
        readerData,
        readerDataLoaded: true,
        readGateway,
        showLinuxDoVerification: jest.fn(),
        showNodeSeekVerification: jest.fn(),
        showYaohuoLogin: jest.fn()
      })
    );
    await waitFor(() => expect(hook.result.current.activeFeedState.hasMore).toBe(true));
    const queuedRead = hook.result.current[read];

    if (change === 'focus') {
      active = false;
      await hook.rerender(undefined);
    } else {
      await act(async () => {
        hook.result.current.changeFeedSource('v2ex');
      });
      await waitFor(() => expect(hook.result.current.activeFeedState.hasMore).toBe(true));
    }
    const expectedCalls = change === 'focus' ? 1 : 2;
    expect(getFeed).toHaveBeenCalledTimes(expectedCalls);
    await act(async () => {
      await queuedRead();
    });
    expect(getFeed).toHaveBeenCalledTimes(expectedCalls);
  });

  it('shows first source posts before the aggregate settles without enabling premature pagination or replacing a refresh', async () => {
    const enabledSources: Source[] = ['linuxdo', 'v2ex'];
    const readerData = readerDataWithEnabledSources(enabledSources);
    const pending: ((response: Response) => void)[] = [];
    let version = 1;
    const fetcher = jest.fn(async (url: string, init?: RequestInit) => {
      const request = new URL(url);
      if (request.hostname === 'linux.do') {
        if (!request.searchParams.has('order')) return Response.json({ topic_list: { topics: [] } });
        return new Promise<Response>((resolve, reject) => {
          pending.push(resolve);
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), {
            once: true
          });
        });
      }
      return new Response(
        `<div class="cell item"><a class="topic-link" href="/t/${version}#reply0">Ready ${version}</a><a class="node" href="/go/create">create</a><strong><a href="/member/neo">neo</a></strong><span title="2026-05-20 00:00:00 +08:00"></span></div>`
      );
    });
    const gateway = createReadGateway({
      fetcher,
      anonymousFetcher: fetcher,
      getEnabledSources: () => enabledSources,
      linuxDoUserAgent: () => 'saved',
      nodeSeekUserAgent: () => 'saved',
      readSessionRuntimeSnapshot: (source) => ({
        source,
        sourceEnabled: enabledSources.includes(source),
        authenticated: false,
        authSurfaceOpen: false,
        identityKey: `${source}:anonymous`,
        identityTrust: 'none',
        sessionEpoch: 0
      })
    });
    const notify = jest.fn();
    const hook = await renderHook(() =>
      useFeedController({
        active: true,
        enabledSources,
        enabledSourcesKey: canonicalEnabledSourcesKey(readerData.settings.contentSources),
        catalogCategories: [],
        linuxDoVerificationActive: false,
        notify,
        readerData,
        readerDataLoaded: true,
        showLinuxDoVerification: jest.fn(),
        showNodeSeekVerification: jest.fn(),
        showYaohuoLogin: jest.fn(),
        readGateway: gateway
      })
    );
    const linuxResponse = () =>
      Response.json({
        topic_list: {
          topics: [
            { id: 71, title: 'Slow connection', slug: 'slow', created_at: '2026-05-20T00:00:00Z', posts_count: 1 }
          ]
        }
      });
    try {
      await waitFor(() => expect(hook.result.current.shownFeedItems.map(topicKey)).toEqual(['v2ex:1']));
      expect(hook.result.current.feedBusy).toBe(false);
      expect(hook.result.current.activeFeedState.hasMore).toBe(false);
      expect(hook.result.current.feedOutcomeKind).toBeUndefined();
      await act(async () => pending.shift()!(linuxResponse()));
      await waitFor(() => expect(hook.result.current.feedOutcomeKind).toBe('data'));
      expect(hook.result.current.shownFeedItems.map(topicKey)).toEqual(['v2ex:1', 'linuxdo:71']);
      version = 2;
      let refresh: Promise<unknown> | undefined;
      await act(async () => {
        refresh = hook.result.current.refreshFeed();
      });
      await waitFor(() => expect(pending).toHaveLength(1));
      expect(hook.result.current.shownFeedItems.map(topicKey)).toEqual(['v2ex:1', 'linuxdo:71']);
      expect(hook.result.current.activeFeedState.refreshing).toBe(true);
      await act(async () => {
        pending.shift()!(linuxResponse());
        await refresh;
      });
      await waitFor(() =>
        expect(hook.result.current.shownFeedItems.map(topicKey)).toEqual(
          expect.arrayContaining(['v2ex:2', 'linuxdo:71'])
        )
      );
      expect(hook.result.current.activeFeedState.refreshing).toBe(false);
      expect(notify).not.toHaveBeenCalled();
    } finally {
      await hook.unmount();
    }
  });

  afterEach(async () => {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  });

  it('keeps successful aggregate topics when a sibling expires the session and the replacement read fails', async () => {
    const enabledSources: Source[] = ['nodeseek', 'v2ex'];
    const readerData = readerDataWithEnabledSources(enabledSources);
    let nodeSeekEpoch = 0;
    let v2exReads = 0;
    const fetcher = jest.fn(async (url: string) => {
      if (url.includes('nodeseek.com')) return new Response('expired', { status: nodeSeekEpoch === 0 ? 401 : 503 });
      if (++v2exReads > 1) throw new Error('V2EX replacement read failed');
      return new Response(
        '<div class="cell item"><a class="topic-link" href="/t/720#reply0">Healthy source topic</a><a class="node" href="/go/create">create</a><strong><a href="/member/neo">neo</a></strong><span title="2026-10-07 00:01:00 +08:00"></span></div>'
      );
    });
    const notify = jest.fn();
    const hook = await renderHook(() => {
      const [sessionEpochs, setSessionEpochs] = useState(initialForumSessionEpochs);
      const readGateway = useMemo(
        () =>
          createReadGateway({
            fetcher,
            anonymousFetcher: fetcher,
            getEnabledSources: () => enabledSources,
            nodeSeekUserAgent: () => 'test',
            readSessionRuntimeSnapshot: (source) => ({
              source,
              sourceEnabled: enabledSources.includes(source),
              authenticated: nodeSeekEpoch === 0,
              authSurfaceOpen: false,
              identityKey: `${source}:${nodeSeekEpoch === 0 ? 'user' : 'anonymous'}`,
              identityTrust: nodeSeekEpoch === 0 ? 'confirmed' : 'none',
              sessionEpoch: nodeSeekEpoch
            }),
            onSessionExpired: (source) => {
              nodeSeekEpoch += 1;
              resetForumSourceQueries(source, appQueryClient);
              setSessionEpochs((current) => ({ ...current, [source]: nodeSeekEpoch }));
            }
          }),
        []
      );
      return useFeedController({
        active: true,
        enabledSources,
        enabledSourcesKey: canonicalEnabledSourcesKey(readerData.settings.contentSources),
        catalogCategories: [],
        sessionEpochs,
        linuxDoVerificationActive: false,
        notify,
        readerData,
        readerDataLoaded: true,
        showLinuxDoVerification: jest.fn(),
        showNodeSeekVerification: jest.fn(),
        showYaohuoLogin: jest.fn(),
        readGateway
      });
    });

    await waitFor(() => expect(v2exReads).toBe(2));
    await waitFor(() => expect(hook.result.current.feedOutcomeKind).toBe('partial'));
    expect(nodeSeekEpoch).toBe(1);
    expect(hook.result.current.shownFeedItems.map(topicKey)).toEqual(['v2ex:720']);
    expect(hook.result.current.activeFeedState.hasMore).toBe(false);
    expect(hook.result.current.feedBusy).toBe(false);
    expect(notify).toHaveBeenCalledWith('HTTP 503');
    await hook.unmount();
  });

  it('loads an explicitly selected source immediately and reuses its catalog after the first Feed', async () => {
    const category = { source: 'v2ex' as const, id: 'general', name: 'General' };
    const getCategories = jest.fn(async ({ source }: { source: Source }) => ({
      items: source === 'v2ex' ? [category] : [],
      errors: {}
    }));
    let deferSecondaryCatalogs = true;
    const hook = await renderHook(() =>
      useFeedRuntime({
        deferSecondaryCatalogs,
        linuxDoVerificationActive: false,
        notify: jest.fn(),
        readerData: createEmptyReaderData(),
        readerDataLoaded: true,
        active: true,
        showLinuxDoVerification: jest.fn(),
        showNodeSeekVerification: jest.fn(),
        showYaohuoLogin: jest.fn(),
        readGateway: {
          getCategories,
          getFeed: jest.fn(async () => ({ items: [], errors: {}, hasMore: false, nextPage: null }))
        } as unknown as ReadGateway
      })
    );
    await waitFor(() => expect(getCategories).toHaveBeenCalledTimes(1));
    expect(getCategories.mock.calls.map(([request]) => request.source)).toEqual(['linuxdo']);
    await act(async () => hook.result.current.changeFeedSource('v2ex'));
    await waitFor(() => expect(hook.result.current.categories).toEqual([category]));
    expect(getCategories).toHaveBeenCalledTimes(2);
    deferSecondaryCatalogs = false;
    await act(async () => hook.rerender({}));
    await waitFor(() => expect(getCategories).toHaveBeenCalledTimes(4));
    expect(getCategories.mock.calls.filter(([request]) => request.source === 'v2ex')).toHaveLength(1);
    expect(hook.result.current.categories).toEqual([category]);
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
      const readerData = readerDataWithEnabledSources(['yaohuo']);
      const gateway = createReadGateway({
        fetcher,
        anonymousFetcher: fetcher,
        getEnabledSources: () => ['yaohuo'],
        nodeSeekUserAgent: () => 'test',
        readSessionRuntimeSnapshot: (source) => ({
          source,
          sourceEnabled: true,
          authenticated: true,
          authSurfaceOpen: false,
          identityKey: `${source}:test`,
          identityTrust: 'confirmed',
          sessionEpoch: 0
        })
      });
      const hook = await renderHook(() =>
        useFeedRuntime({
          active: true,
          readerData,
          readerDataLoaded: true,
          linuxDoVerificationActive: false,
          notify: jest.fn(),
          showLinuxDoVerification: jest.fn(),
          showNodeSeekVerification: jest.fn(),
          showYaohuoLogin: jest.fn(),
          readGateway: gateway
        })
      );
      try {
        await act(async () => hook.result.current.changeFeedSource('yaohuo'));
        await waitFor(() => expect(catalogReads).toBeGreaterThan(0));
        await waitFor(() => expect(hook.result.current.shownFeedItems).toMatchObject([{ category: '妖火茶馆' }]));
        const initialCatalogReads = catalogReads;
        recovered = true;
        if (trigger === 'refresh') await act(async () => hook.result.current.refreshFeed());
        else
          await act(async () => {
            onlineManager.setOnline(false);
            onlineManager.setOnline(true);
          });
        await waitFor(() =>
          expect(hook.result.current.feedCategories).toContainEqual({ id: '666', source: 'yaohuo', name: '新分区' })
        );
        expect(hook.result.current.shownFeedItems).toMatchObject([{ id: '2', category: '最新茶馆' }]);
        expect(catalogReads).toBe(initialCatalogReads + 1);
      } finally {
        onlineManager.setOnline(previousOnline);
        await hook.unmount();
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
        return Response.json({
          topic_list: {
            topics: [
              { id: 1, title: 'public topic', slug: 'public', created_at: '2026-09-20T00:00:00Z', posts_count: 1 }
            ]
          }
        });
      }
      if (url.includes('yaohuo.me')) {
        return new Response('<div class="listdata"><a href="/bbs-2.html">authenticated topic</a></div>');
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    const gateway = createReadGateway({
      fetcher,
      anonymousFetcher: fetcher,
      getEnabledSources: () => enabledSources,
      nodeSeekUserAgent: () => 'test',
      readSessionRuntimeSnapshot: (source) => ({
        source,
        sourceEnabled: enabledSources.includes(source),
        authenticated: source === 'yaohuo' && authenticated,
        authSurfaceOpen: false,
        identityKey: `${source}:${authenticated ? 'confirmed' : 'anonymous'}`,
        identityTrust: source === 'yaohuo' && authenticated ? 'confirmed' : 'none',
        sessionEpoch: sessionEpochs[source]
      })
    });
    const hook = await renderHook(() =>
      useFeedController({
        active: true,
        readerData,
        readerDataLoaded: true,
        enabledSources,
        enabledSourcesKey: canonicalEnabledSourcesKey(readerData.settings.contentSources),
        catalogCategories: [],
        sessionEpochs,
        linuxDoVerificationActive: false,
        notify: jest.fn(),
        showLinuxDoVerification: jest.fn(),
        showNodeSeekVerification: jest.fn(),
        showYaohuoLogin: jest.fn(),
        readGateway: gateway
      })
    );
    const identities = () => hook.result.current.activeFeedState.items.map((topic) => `${topic.source}:${topic.id}`);
    await waitFor(() => expect(identities()).toEqual(['linuxdo:1']));
    expect(hook.result.current.activeFeedState.hasMore).toBe(false);
    const initialRequests = fetcher.mock.calls.length;
    await act(async () => {
      await hook.result.current.loadFeed();
    });
    expect(fetcher).toHaveBeenCalledTimes(initialRequests);

    await act(async () => {
      authenticated = true;
      sessionEpochs = { ...sessionEpochs, yaohuo: sessionEpochs.yaohuo + 1 };
      await hook.rerender({});
    });
    await waitFor(() => expect(identities()).toEqual(expect.arrayContaining(['linuxdo:1', 'yaohuo:2'])));
    expect(identities()).toHaveLength(2);
    expect(hook.result.current.activeFeedState.hasMore).toBe(false);
    expect(fetcher.mock.calls.filter(([url]) => url.includes('yaohuo.me'))).toHaveLength(1);

    await act(async () => {
      authenticated = false;
      sessionEpochs = { ...sessionEpochs, yaohuo: sessionEpochs.yaohuo + 1 };
      await hook.rerender({});
    });
    await waitFor(() => expect(hook.result.current.feedBusy).toBe(false));
    await waitFor(() => expect(identities()).toEqual(['linuxdo:1']));
    expect(hook.result.current.activeFeedState.hasMore).toBe(false);
    expect(fetcher.mock.calls.filter(([url]) => url.includes('yaohuo.me'))).toHaveLength(1);
    await hook.unmount();
  });

  it.each(['success', 'failure'] as const)(
    'keeps the refresh indicator active from the pull callback until %s settles',
    async (outcome) => {
      type FeedResult = Awaited<ReturnType<ReadGateway['getFeed']>>;
      const response: FeedResult = { items: [], errors: {}, hasMore: false, nextPage: null };
      const pending = Promise.withResolvers<FeedResult>();
      const getFeed = jest.fn(async () => response);
      const hook = await renderHook(() =>
        useFeedRuntime({
          linuxDoVerificationActive: false,
          notify: jest.fn(),
          readerData: createEmptyReaderData(),
          readerDataLoaded: true,
          active: true,
          showLinuxDoVerification: jest.fn(),
          showNodeSeekVerification: jest.fn(),
          showYaohuoLogin: jest.fn(),
          readGateway: {
            getCategories: jest.fn(async () => ({ items: [], errors: {} })),
            getFeed
          } as unknown as ReadGateway
        })
      );
      await waitFor(() => expect(hook.result.current.feedBusy).toBe(false));
      getFeed.mockImplementation(() => pending.promise);
      const canceled = Promise.withResolvers<void>();
      const cancelQueries = appQueryClient.cancelQueries.bind(appQueryClient);
      const cancel = jest.spyOn(appQueryClient, 'cancelQueries').mockImplementationOnce(async (...args) => {
        await cancelQueries(...args);
        await canceled.promise;
      });

      let refresh: Promise<void> | undefined;
      await act(() => {
        refresh = hook.result.current.refreshFeed();
      });
      const refreshingDuringCancel = hook.result.current.activeFeedState.refreshing;
      cancel.mockRestore();
      await act(() => canceled.resolve());

      await waitFor(() => expect(getFeed).toHaveBeenCalledTimes(2));
      const refreshingDuringRead = hook.result.current.activeFeedState.refreshing;
      await act(async () => {
        if (outcome === 'success') pending.resolve(response);
        else pending.reject(new Error('refresh failed'));
        await refresh;
      });
      await waitFor(() => expect(hook.result.current.activeFeedState.refreshing).toBe(false));
      expect(refreshingDuringCancel).toBe(true);
      expect(refreshingDuringRead).toBe(true);
    }
  );

  it('keeps the current Feed loading until the runtime recovery replay succeeds', async () => {
    const topic: Topic = {
      source: 'v2ex',
      id: 'runtime-recovered',
      title: '重建后的列表',
      author: 'alice',
      url: 'https://www.v2ex.com/t/runtime-recovered',
      createdAt: '2026-08-14T00:00:00.000Z',
      replyCount: 0
    };
    const recoveredFeed = Promise.withResolvers<{
      items: Topic[];
      errors: Record<string, never>;
      hasMore: false;
      nextPage: null;
    }>();
    const getFeed = jest.fn(async ({ source }: { source: string }) =>
      source === 'v2ex' ? recoveredFeed.promise : { items: [], errors: {}, hasMore: false as const, nextPage: null }
    );
    const notify = jest.fn();
    const hook = await renderHook(() =>
      useFeedRuntime({
        linuxDoVerificationActive: false,
        notify,
        readerData: readerDataWithEnabledSources(['v2ex']),
        readerDataLoaded: true,
        active: true,
        showLinuxDoVerification: jest.fn(),
        showNodeSeekVerification: jest.fn(),
        showYaohuoLogin: jest.fn(),
        readGateway: {
          getCategories: jest.fn(async () => ({ items: [], errors: {} })),
          getFeed
        } as unknown as ReadGateway
      })
    );

    await act(async () => hook.result.current.changeFeedSource('v2ex'));
    await waitFor(() =>
      expect(getFeed).toHaveBeenCalledWith(expect.objectContaining({ source: 'v2ex' }), expect.any(Object))
    );
    expect(hook.result.current.feedBusy).toBe(true);
    expect(hook.result.current.feedOutcomeKind).toBeUndefined();

    await act(async () => {
      recoveredFeed.resolve({ items: [topic], errors: {}, hasMore: false, nextPage: null });
      await recoveredFeed.promise;
    });

    await waitFor(() => expect(hook.result.current.activeFeedState.items).toEqual([topic]));
    expect(hook.result.current.feedBusy).toBe(false);
    expect(hook.result.current.feedOutcomeKind).toBe('data');
    expect(notify).not.toHaveBeenCalled();
  });

  it('leaves Loading and reports the error when the runtime recovery replay also fails', async () => {
    const failedFeed = Promise.withResolvers<{
      items: Topic[];
      errors: Record<string, never>;
      hasMore: false;
      nextPage: null;
    }>();
    const getFeed = jest.fn(async ({ source }: { source: string }) =>
      source === 'v2ex' ? failedFeed.promise : { items: [], errors: {}, hasMore: false as const, nextPage: null }
    );
    const notify = jest.fn();
    const hook = await renderHook(() =>
      useFeedRuntime({
        linuxDoVerificationActive: false,
        notify,
        readerData: readerDataWithEnabledSources(['v2ex']),
        readerDataLoaded: true,
        active: true,
        showLinuxDoVerification: jest.fn(),
        showNodeSeekVerification: jest.fn(),
        showYaohuoLogin: jest.fn(),
        readGateway: {
          getCategories: jest.fn(async () => ({ items: [], errors: {} })),
          getFeed
        } as unknown as ReadGateway
      })
    );

    await act(async () => hook.result.current.changeFeedSource('v2ex'));
    await waitFor(() => expect(hook.result.current.feedBusy).toBe(true));

    await act(async () => {
      failedFeed.reject(new Error('请求超时，请稍后重试'));
      await expect(failedFeed.promise).rejects.toThrow('请求超时，请稍后重试');
    });

    await waitFor(() => expect(hook.result.current.feedBusy).toBe(false));
    expect(hook.result.current.feedOutcomeKind).toBe('error');
    expect(notify).toHaveBeenCalledWith('请求超时，请稍后重试');
  });

  it('does not pause public Feed or Categories while identity reconciliation is pending', async () => {
    const topic: Topic = {
      source: 'linuxdo',
      id: 'public-topic',
      title: '公开主题',
      author: 'alice',
      url: 'https://linux.do/t/public-topic',
      createdAt: '2026-08-10T00:00:00.000Z',
      replyCount: 0
    };
    const getCategories = jest.fn(
      async (
        _request: Parameters<ReadGateway['getCategories']>[0],
        _context?: Parameters<ReadGateway['getCategories']>[1]
      ) => ({
        items: [],
        errors: {}
      })
    );
    const getFeed = jest.fn(
      async (_request: Parameters<ReadGateway['getFeed']>[0], _context?: Parameters<ReadGateway['getFeed']>[1]) => ({
        items: [topic],
        errors: {},
        hasMore: false,
        nextPage: null
      })
    );
    const hook = await renderHook(() =>
      useFeedRuntime({
        active: true,
        identityBarriers: ['linuxdo'],
        linuxDoVerificationActive: false,
        notify: jest.fn(),
        readerData: readerDataWithEnabledSources(['linuxdo']),
        readerDataLoaded: true,
        readGateway: { getCategories, getFeed } as unknown as ReadGateway,
        showLinuxDoVerification: jest.fn(),
        showNodeSeekVerification: jest.fn(),
        showYaohuoLogin: jest.fn()
      })
    );

    await waitFor(() => expect(getCategories).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(getFeed).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(hook.result.current.shownFeedItems).toEqual([topic]));
    expect(getCategories.mock.calls[0]?.[1]).toMatchObject({
      plan: { source: 'linuxdo', operation: 'categories', cacheScope: 'public:omit' }
    });
    expect(getFeed.mock.calls[0]?.[1]).toMatchObject({
      plan: { source: 'all', sites: [{ source: 'linuxdo', cacheScope: 'public:omit' }] }
    });
  });

  it('replaces aggregate Feed with the same enabled-source snapshot', async () => {
    type FeedResult = Awaited<ReturnType<ReadGateway['getFeed']>>;
    const requests: {
      context?: Parameters<ReadGateway['getFeed']>[1];
      deferred: ReturnType<typeof Promise.withResolvers<FeedResult>>;
      signal: AbortSignal;
    }[] = [];
    const getFeed = jest.fn(
      ({ signal }: { signal: AbortSignal }, context?: Parameters<ReadGateway['getFeed']>[1]): Promise<FeedResult> => {
        const deferred = Promise.withResolvers<FeedResult>();
        signal.addEventListener('abort', () => deferred.reject(new DOMException('aborted', 'AbortError')), {
          once: true
        });
        requests.push({ context, deferred, signal });
        return deferred.promise;
      }
    );
    const readGateway = {
      getCategories: jest.fn(async () => ({ items: [], errors: {} })),
      getFeed
    } as unknown as ReadGateway;
    let readerData = readerDataWithEnabledSources(['v2ex', 'nodeseek']);
    const hook = await renderHook(() =>
      useFeedRuntime({
        linuxDoVerificationActive: false,
        notify: jest.fn(),
        readerData,
        readerDataLoaded: true,
        active: true,
        showLinuxDoVerification: jest.fn(),
        showNodeSeekVerification: jest.fn(),
        showYaohuoLogin: jest.fn(),
        readGateway
      })
    );

    await waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0].context?.plan).toMatchObject({ sites: [{ source: 'v2ex' }, { source: 'nodeseek' }] });

    readerData = readerDataWithEnabledSources(['v2ex']);
    await hook.rerender({});

    await waitFor(() => expect(requests).toHaveLength(2));
    expect(requests[0].signal.aborted).toBe(true);
    expect(requests[1].context?.plan).toMatchObject({ sites: [{ source: 'v2ex' }] });
  });

  it('exposes no warm Feed data when all sources are disabled', async () => {
    const topic: Topic = {
      source: 'v2ex',
      id: 'enabled-topic',
      title: '启用来源主题',
      author: 'alice',
      url: 'https://www.v2ex.com/t/enabled-topic',
      createdAt: '2026-08-10T00:00:00.000Z',
      replyCount: 0
    };
    const getFeed = jest.fn(async () => ({ items: [topic], errors: {}, hasMore: false, nextPage: null }));
    const readGateway = {
      getCategories: jest.fn(async () => ({ items: [], errors: {} })),
      getFeed
    } as unknown as ReadGateway;
    let readerData = readerDataWithEnabledSources(['v2ex', 'nodeseek']);
    const hook = await renderHook(() =>
      useFeedRuntime({
        linuxDoVerificationActive: false,
        notify: jest.fn(),
        readerData,
        readerDataLoaded: true,
        active: true,
        showLinuxDoVerification: jest.fn(),
        showNodeSeekVerification: jest.fn(),
        showYaohuoLogin: jest.fn(),
        readGateway
      })
    );

    await waitFor(() => expect(hook.result.current.activeFeedState.items).toEqual([topic]));
    readerData = readerDataWithEnabledSources([]);
    await hook.rerender({});

    expect(getFeed).toHaveBeenCalledTimes(1);
    expect(hook.result.current.activeFeedState.items).toEqual([]);
    expect(hook.result.current.feedBusy).toBe(false);
    expect(hook.result.current.feedOutcomeKind).toBe('empty');
  });

  it('gates a disabled direct Feed before fallback, refresh, pagination or reselection can read it', async () => {
    const getFeed = jest.fn(async ({ source }: Parameters<ReadGateway['getFeed']>[0]) => ({
      items: [
        {
          source: source === 'all' ? 'v2ex' : source,
          id: `${source}-topic`,
          title: `${source} topic`,
          author: 'alice',
          url: `https://example.com/${source}`,
          createdAt: '2026-08-10T00:00:00.000Z',
          replyCount: 0
        }
      ],
      errors: {},
      hasMore: true,
      nextPage: 2
    }));
    const readGateway = {
      getCategories: jest.fn(async () => ({ items: [], errors: {} })),
      getFeed
    } as unknown as ReadGateway;
    const notify = jest.fn();
    const cancelQueries = jest.spyOn(appQueryClient, 'cancelQueries');
    const removeQueries = jest.spyOn(appQueryClient, 'removeQueries');
    let readerData = readerDataWithEnabledSources(['v2ex', 'nodeseek']);
    const hook = await renderHook(() =>
      useFeedRuntime({
        linuxDoVerificationActive: false,
        notify,
        readerData,
        readerDataLoaded: true,
        active: true,
        showLinuxDoVerification: jest.fn(),
        showNodeSeekVerification: jest.fn(),
        showYaohuoLogin: jest.fn(),
        readGateway
      })
    );

    await waitFor(() => expect(getFeed).toHaveBeenCalledTimes(1));
    await act(async () => hook.result.current.changeFeedSource('v2ex'));
    await waitFor(() => expect(getFeed).toHaveBeenCalledTimes(2));
    await act(async () => hook.result.current.setCategoryFilter('qna'));
    await waitFor(() => expect(getFeed).toHaveBeenCalledTimes(3));

    const cancelCountBeforeReorder = cancelQueries.mock.calls.length;
    const removeCountBeforeReorder = removeQueries.mock.calls.length;
    readerData = readerDataWithEnabledSources(['nodeseek', 'v2ex']);
    await hook.rerender({});

    expect(hook.result.current.feedSource).toBe('v2ex');
    expect(hook.result.current.categoryFilter).toBe('qna');
    expect(getFeed).toHaveBeenCalledTimes(3);
    expect(cancelQueries).toHaveBeenCalledTimes(cancelCountBeforeReorder);
    expect(removeQueries).toHaveBeenCalledTimes(removeCountBeforeReorder);

    readerData = readerDataWithEnabledSources([]);
    await hook.rerender({});

    expect(hook.result.current.feedSource).toBe('all');
    expect(hook.result.current.categoryFilter).toBe('');
    const requestCount = getFeed.mock.calls.length;
    let loadOutcome: Awaited<ReturnType<typeof hook.result.current.loadFeed>> | undefined;
    await act(async () => {
      loadOutcome = await hook.result.current.loadFeed();
      await hook.result.current.refreshFeed();
      hook.result.current.changeFeedSource('v2ex');
      await Promise.resolve();
    });

    expect(loadOutcome).toBe('stale');
    expect(hook.result.current.feedSource).toBe('all');
    expect(getFeed).toHaveBeenCalledTimes(requestCount);
    expect(notify).not.toHaveBeenCalled();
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
    type FeedResult = Awaited<ReturnType<ReadGateway['getFeed']>>;
    const requests: {
      deferred: ReturnType<typeof Promise.withResolvers<FeedResult>>;
      signal: AbortSignal;
    }[] = [];
    const getFeed = jest.fn(({ signal }: { signal: AbortSignal }) => {
      const deferred = Promise.withResolvers<FeedResult>();
      signal.addEventListener('abort', () => deferred.reject(new DOMException('aborted', 'AbortError')), {
        once: true
      });
      requests.push({ deferred, signal });
      return deferred.promise;
    });
    const readGateway = {
      getCategories: jest.fn(async () => ({ items: [], errors: {} })),
      getFeed
    } as unknown as ReadGateway;
    const notify = jest.fn();
    const hook = await renderHook(() =>
      useFeedRuntime({
        linuxDoVerificationActive: false,
        notify,
        readerData: createEmptyReaderData(),
        readerDataLoaded: true,
        active: true,
        showLinuxDoVerification: jest.fn(),
        showNodeSeekVerification: jest.fn(),
        showYaohuoLogin: jest.fn(),
        readGateway
      })
    );
    await waitFor(() => expect(requests).toHaveLength(1));
    const response = (id: string): FeedResult => ({
      items: [
        {
          source: 'v2ex',
          id,
          title: id,
          author: 'alice',
          url: `https://www.v2ex.com/t/${id}`,
          createdAt: '2026-08-05T00:00:00.000Z',
          replyCount: 0
        }
      ],
      errors: {},
      hasMore: false,
      nextPage: null
    });
    let staleRefresh: Promise<void> | undefined;
    if (withCache) {
      await act(async () => {
        requests[0].deferred.resolve(response('cached'));
        await requests[0].deferred.promise;
      });
      await waitFor(() => expect(hook.result.current.activeFeedState.items[0]?.id).toBe('cached'));
      await act(async () => {
        staleRefresh = hook.result.current.refreshFeed();
        await Promise.resolve();
      });
      await waitFor(() => expect(requests).toHaveLength(2));
    }
    notify.mockClear();
    let replacement!: Promise<void>;
    await act(async () => {
      replacement = hook.result.current.refreshFeed();
      await Promise.resolve();
    });
    const expectedCalls = withCache ? 3 : 2;
    await waitFor(() => expect(requests).toHaveLength(expectedCalls));
    const replacedRequest = requests[withCache ? 1 : 0];
    const finalRequest = requests.at(-1)!;

    expect(replacedRequest.signal.aborted).toBe(true);
    await act(async () => {
      finalRequest.deferred.resolve(response('replacement'));
      await Promise.all([replacement, staleRefresh].filter(Boolean));
    });

    await waitFor(() => expect(hook.result.current.activeFeedState.items[0]?.id).toBe('replacement'));
    expect(notify).not.toHaveBeenCalledWith('列表正在更新');
  });

  it('does not replay a cached partial error on returning to Feed or retaining a page across a scope change', async () => {
    const partialErrors = {
      v2ex: {
        kind: 'ordinary' as const,
        message: 'V2EX 暂时不可用'
      }
    };
    const readGateway = {
      getCategories: jest.fn(async () => ({ items: [], errors: {} })),
      getFeed: jest.fn(async () => ({
        items: [
          {
            source: 'linuxdo' as const,
            id: 'partial-page-topic',
            title: '可用来源主题',
            author: 'alice',
            url: 'https://linux.do/t/partial-page-topic',
            createdAt: '2026-07-26T00:00:00.000Z',
            replyCount: 0
          }
        ],
        errors: partialErrors,
        hasMore: false,
        nextPage: null
      }))
    } as unknown as ReadGateway;
    const notify = jest.fn();
    let active = true;
    let identityBarriers: SessionSource[] = [];
    const hook = await renderHook(() =>
      useFeedRuntime({
        identityBarriers,
        linuxDoVerificationActive: false,
        notify,
        readerData: createEmptyReaderData(),
        readerDataLoaded: true,
        active,
        showLinuxDoVerification: jest.fn(),
        showNodeSeekVerification: jest.fn(),
        showYaohuoLogin: jest.fn(),
        readGateway
      })
    );
    await waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
    expect(readGateway.getFeed).toHaveBeenCalledTimes(1);

    active = false;
    await act(async () => hook.rerender({}));
    active = true;
    await act(async () => hook.rerender({}));

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(readGateway.getFeed).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledTimes(1);
    const next = Promise.withResolvers<FeedResponse>();
    jest.mocked(readGateway.getFeed).mockImplementationOnce(() => next.promise);
    identityBarriers = ['nodeseek'];
    await act(async () => hook.rerender({}));
    await waitFor(() => expect(readGateway.getFeed).toHaveBeenCalledTimes(2));
    try {
      expect(hook.result.current.activeFeedState.items.map((topic) => topic.id)).toEqual(['partial-page-topic']);
      expect(notify).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => {
        next.resolve({ items: [], errors: {}, hasMore: false, nextPage: null });
      });
    }
  });

  it.each(['unchanged', 'changed'] as const)(
    'aborts the owned Feed request on leaving and resumes the %s session on return',
    async (session) => {
      const pendingFeed = Promise.withResolvers<FeedResponse>();
      const feedSignals: AbortSignal[] = [];
      const getFeed = jest.fn(async ({ signal }: { signal: AbortSignal }) => {
        feedSignals.push(signal);
        return pendingFeed.promise;
      });
      const showLinuxDoVerification = jest.fn<void, [message?: string, recovery?: ReadRecovery]>();
      const showNodeSeekVerification = jest.fn<void, [message?: string]>();
      const showYaohuoLogin = jest.fn<void, [message?: string]>();
      const notify = jest.fn();
      const readGateway = {
        getCategories: jest.fn(async () => ({ items: [], errors: {} })),
        getFeed
      } as unknown as ReadGateway;
      let sessionEpochs = initialForumSessionEpochs;
      let active = true;
      const hook = await renderHook(() =>
        useFeedRuntime({
          sessionEpochs,
          linuxDoVerificationActive: false,
          notify,
          readerData: createEmptyReaderData(),
          readerDataLoaded: true,
          active,
          showLinuxDoVerification,
          showNodeSeekVerification,
          showYaohuoLogin,
          readGateway
        })
      );
      await waitFor(() => expect(getFeed).toHaveBeenCalledTimes(1));

      active = false;
      await hook.rerender({});
      await waitFor(() => expect(feedSignals[0]?.aborted).toBe(true));

      if (session === 'changed') sessionEpochs = { ...initialForumSessionEpochs, linuxdo: 1 };
      await hook.rerender({});
      await act(async () => {
        pendingFeed.resolve({
          items: [],
          errors: {
            linuxdo: {
              kind: 'verification-required',
              message: '离开页面后的旧请求',
              verificationRequired: true
            }
          },
          hasMore: false,
          nextPage: null
        });
        await pendingFeed.promise;
      });
      expect(getFeed).toHaveBeenCalledTimes(1);
      expect(showLinuxDoVerification).not.toHaveBeenCalled();
      const restoredTopics: Topic[] = sourceValues.map((source) => ({
        source,
        id: `restored-${source}`,
        title: `${source} restored`,
        author: 'alice',
        url: `https://${source}.test/restored`,
        createdAt: '2026-07-26T00:00:00.000Z',
        replyCount: 0
      }));
      getFeed.mockResolvedValueOnce({ items: restoredTopics, errors: {}, hasMore: false, nextPage: null });
      active = true;
      await act(async () => hook.rerender({}));
      await waitFor(() => expect(hook.result.current.activeFeedState.items).toEqual(restoredTopics));
      expect(getFeed).toHaveBeenCalledTimes(2);
      expect(getFeed.mock.calls[1][0].signal.aborted).toBe(false);
      expect(hook.result.current.feedOutcomeKind).toBe('data');
      expect(hook.result.current.feedBusy).toBe(false);
      expect(notify).not.toHaveBeenCalled();
      expect(showNodeSeekVerification).not.toHaveBeenCalled();
      expect(showYaohuoLogin).not.toHaveBeenCalled();
    }
  );

  it('pauses categories during verification without canceling the primary Feed read', async () => {
    const categorySignals: AbortSignal[] = [];
    const getCategories = jest.fn(async ({ signal }: { signal: AbortSignal }) => {
      categorySignals.push(signal);
      if (categorySignals.length === 1) {
        return new Promise<{ items: never[]; errors: Record<string, never> }>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      }
      return { items: [], errors: {} };
    });
    const pendingFeed = Promise.withResolvers<{
      items: never[];
      errors: Record<string, never>;
      hasMore: false;
      nextPage: null;
    }>();
    const feedSignals: AbortSignal[] = [];
    const getFeed = jest.fn(async ({ signal }: { signal: AbortSignal }) => {
      feedSignals.push(signal);
      return pendingFeed.promise;
    });
    const readGateway = {
      getCategories,
      getFeed
    } as unknown as ReadGateway;
    let linuxDoVerificationActive = false;
    const hook = await renderHook(() =>
      useFeedRuntime({
        linuxDoVerificationActive,
        notify: jest.fn(),
        readerData: createEmptyReaderData(),
        readerDataLoaded: true,
        active: true,
        showLinuxDoVerification: jest.fn(),
        showNodeSeekVerification: jest.fn(),
        showYaohuoLogin: jest.fn(),
        readGateway
      })
    );
    await waitFor(() => {
      expect(getCategories).toHaveBeenCalledTimes(4);
      expect(getFeed).toHaveBeenCalledTimes(1);
    });

    linuxDoVerificationActive = true;
    await hook.rerender({});
    await waitFor(() => expect(categorySignals[0]?.aborted).toBe(true));
    expect(feedSignals[0]?.aborted).toBe(false);
    expect(getCategories).toHaveBeenCalledTimes(4);

    linuxDoVerificationActive = false;
    await hook.rerender({});
    await waitFor(() => expect(getCategories).toHaveBeenCalledTimes(5));
    expect(getFeed).toHaveBeenCalledTimes(1);

    await act(async () => {
      pendingFeed.resolve({ items: [], errors: {}, hasMore: false, nextPage: null });
      await pendingFeed.promise;
    });
  });

  it('starts aggregate public lanes without waiting for account bootstrap', async () => {
    const topic: Topic = {
      source: 'v2ex',
      id: 'public-bootstrap',
      title: '公开启动主题',
      author: 'alice',
      url: 'https://www.v2ex.com/t/public-bootstrap',
      createdAt: '2026-08-10T00:00:00.000Z',
      replyCount: 0
    };
    const getCategories = jest.fn(async () => ({ items: [], errors: {} }));
    const getFeed = jest.fn(
      async (_request: Parameters<ReadGateway['getFeed']>[0], _context?: Parameters<ReadGateway['getFeed']>[1]) => ({
        items: [topic],
        errors: {},
        hasMore: false,
        nextPage: null
      })
    );
    const hook = await renderHook(() =>
      useFeedRuntime({
        identityBarriers: sessionSources,
        linuxDoVerificationActive: false,
        notify: jest.fn(),
        readerData: createEmptyReaderData(),
        readerDataLoaded: true,
        active: true,
        showLinuxDoVerification: jest.fn(),
        showNodeSeekVerification: jest.fn(),
        showYaohuoLogin: jest.fn(),
        readGateway: { getCategories, getFeed } as unknown as ReadGateway
      })
    );

    await waitFor(() => expect(getFeed).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(getCategories).toHaveBeenCalledTimes(4));
    await waitFor(() => expect(hook.result.current.activeFeedState.items).toEqual([topic]));
    expect(getFeed.mock.calls[0]?.[1]?.plan).toMatchObject({
      sites: [
        { source: 'v2ex', cacheScope: 'public:omit' },
        { source: 'linuxdo', cacheScope: 'public:omit' },
        { source: 'nodeseek', cacheScope: 'public:omit' },
        { source: 'yaohuo', cacheScope: 'blocked:identity-pending' }
      ]
    });
  });

  it('keeps unrelated single-source pagination active during aggregate reconciliation', async () => {
    const topics = [1, 2].map((page) => ({
      source: 'v2ex' as const,
      id: `single-source-page-${page}`,
      title: `单站第 ${page} 页`,
      author: 'alice',
      url: `https://www.v2ex.com/t/single-source-page-${page}`,
      createdAt: '2026-07-27T00:00:00.000Z',
      replyCount: 0
    }));
    const getFeed = jest.fn(
      async (
        { page = 1, source }: { page?: number; source: string },
        _context?: Parameters<ReadGateway['getFeed']>[1]
      ) => {
        if (source !== 'v2ex') {
          return { items: [], errors: {}, hasMore: false as const, nextPage: null };
        }
        return page === 1
          ? {
              items: [topics[0]],
              errors: {},
              hasMore: true as const,
              nextCursor: 'v2ex-next',
              nextPage: 2 as const
            }
          : {
              items: [topics[1]],
              errors: {},
              hasMore: false as const,
              nextPage: null
            };
      }
    );
    const readGateway = {
      getCategories: jest.fn(async () => ({ items: [], errors: {} })),
      getFeed
    } as unknown as ReadGateway;
    let identityBarriers: SessionSource[] = [];
    let sessionEpochs: ForumSessionEpochs = initialForumSessionEpochs;
    const hook = await renderHook(() =>
      useFeedRuntime({
        identityBarriers,
        sessionEpochs,
        linuxDoVerificationActive: false,
        notify: jest.fn(),
        readerData: createEmptyReaderData(),
        readerDataLoaded: true,
        active: true,
        showLinuxDoVerification: jest.fn(),
        showNodeSeekVerification: jest.fn(),
        showYaohuoLogin: jest.fn(),
        readGateway
      })
    );

    await waitFor(() => expect(getFeed).toHaveBeenCalledTimes(1));
    await act(async () => {
      hook.result.current.changeFeedSource('v2ex');
    });
    await waitFor(() => {
      expect(hook.result.current.feedSource).toBe('v2ex');
      expect(hook.result.current.activeFeedState.items).toEqual([topics[0]]);
    });

    identityBarriers = [...sessionSources];
    sessionEpochs = { ...sessionEpochs, nodeseek: sessionEpochs.nodeseek + 1 };
    await hook.rerender({});

    let loadOutcome: Awaited<ReturnType<typeof hook.result.current.loadFeed>> | undefined;
    await act(async () => {
      loadOutcome = await hook.result.current.loadFeed();
    });
    expect(loadOutcome).toBe('completed');
    await waitFor(() => expect(hook.result.current.activeFeedState.items).toEqual(topics));
    expect(getFeed.mock.calls.at(-1)?.[0]).toMatchObject({
      cursor: 'v2ex-next',
      page: 2,
      source: 'v2ex'
    });
  });

  it('makes a saved authenticated recovery stale when the public plan takes ownership', async () => {
    const topic = {
      source: 'v2ex' as const,
      id: 'saved-recovery-topic',
      title: '旧恢复命令不可越过新事务',
      author: 'alice',
      url: 'https://www.v2ex.com/t/saved-recovery-topic',
      createdAt: '2026-07-27T00:00:00.000Z',
      replyCount: 0
    };
    const verificationError = {
      linuxdo: {
        kind: 'verification-required' as const,
        message: '需要验证',
        verificationRequired: true
      }
    };
    const getFeed = jest.fn(
      async (
        { page = 1, source }: { page?: number; source: string },
        _context?: Parameters<ReadGateway['getFeed']>[1]
      ) => {
        if (source !== 'linuxdo') {
          return { items: [], errors: {}, hasMore: false as const, nextPage: null };
        }
        return page === 1
          ? {
              items: [{ ...topic, source: 'linuxdo' as const, url: 'https://linux.do/t/saved-recovery-topic' }],
              errors: {},
              hasMore: true as const,
              nextCursor: 'saved-recovery-cursor',
              nextPage: 2 as const
            }
          : {
              items: [],
              errors: verificationError,
              hasMore: true as const,
              nextCursor: 'saved-recovery-cursor',
              nextPage: 2 as const
            };
      }
    );
    const showLinuxDoVerification = jest.fn<void, [message?: string, recovery?: ReadRecovery]>();
    const readGateway = {
      getCategories: jest.fn(async () => ({ items: [], errors: {} })),
      getFeed
    } as unknown as ReadGateway;
    let identityBarriers: SessionSource[] = [];
    const hook = await renderHook(() =>
      useFeedRuntime({
        identityBarriers,
        linuxDoVerificationActive: false,
        notify: jest.fn(),
        readerData: createEmptyReaderData(),
        readerDataLoaded: true,
        active: true,
        showLinuxDoVerification,
        showNodeSeekVerification: jest.fn(),
        showYaohuoLogin: jest.fn(),
        readGateway
      })
    );

    await waitFor(() => expect(getFeed).toHaveBeenCalledTimes(1));
    await act(async () => {
      hook.result.current.changeFeedSource('linuxdo');
    });
    await waitFor(() =>
      expect(hook.result.current.activeFeedState.items).toEqual([
        { ...topic, source: 'linuxdo', url: 'https://linux.do/t/saved-recovery-topic' }
      ])
    );
    let loadOutcome: Awaited<ReturnType<typeof hook.result.current.loadFeed>> | undefined;
    await act(async () => {
      loadOutcome = await hook.result.current.loadFeed();
    });
    expect(loadOutcome).toBe('failed');
    await waitFor(() => expect(showLinuxDoVerification).toHaveBeenCalledTimes(1));
    const recovery = showLinuxDoVerification.mock.calls[0]?.[1];
    expect(recovery).toBeDefined();
    expect(getFeed.mock.calls.filter(([request]) => request.source === 'linuxdo')).toHaveLength(2);

    identityBarriers = ['linuxdo'];
    await hook.rerender({});

    let recoveryOutcome: Awaited<ReturnType<ReadRecovery['resume']>> | undefined;
    await act(async () => {
      recoveryOutcome = await recovery!.resume();
    });
    expect(recoveryOutcome).toBe('stale');
    expect(getFeed.mock.calls.filter(([request]) => request.source === 'linuxdo')).toHaveLength(3);
    expect(getFeed.mock.calls.at(-1)?.[1]).toMatchObject({ plan: { cacheScope: 'public:omit' } });
  });

  it('keeps shared categories on Search without starting Feed and cancels them after leaving both owners', async () => {
    const categorySignals: AbortSignal[] = [];
    const getCategories = jest.fn(async ({ signal }: { signal: AbortSignal }) => {
      categorySignals.push(signal);
      return new Promise<{ items: never[]; errors: Record<string, never> }>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    });
    const getFeed = jest.fn(
      async (_options: Parameters<ReadGateway['getFeed']>[0], _context?: Parameters<ReadGateway['getFeed']>[1]) => ({
        items: [],
        errors: {},
        hasMore: false,
        nextPage: null
      })
    );
    const readGateway = {
      getCategories,
      getFeed
    } as unknown as ReadGateway;
    let catalogActive = true;
    const hook = await renderHook(() =>
      useFeedRuntime({
        linuxDoVerificationActive: false,
        notify: jest.fn(),
        readerData: createEmptyReaderData(),
        readerDataLoaded: true,
        active: false,
        catalogActive,
        showLinuxDoVerification: jest.fn(),
        showNodeSeekVerification: jest.fn(),
        showYaohuoLogin: jest.fn(),
        readGateway
      })
    );
    await waitFor(() => expect(getCategories).toHaveBeenCalledTimes(4));
    expect(getFeed).not.toHaveBeenCalled();
    expect(categorySignals.every((signal) => !signal.aborted)).toBe(true);

    catalogActive = false;
    await hook.rerender({});
    await waitFor(() => expect(categorySignals.every((signal) => signal.aborted)).toBe(true));
    expect(getFeed).not.toHaveBeenCalled();
  });

  it('does not replay a stale single-source category panel when shared categories settle on Search', async () => {
    const sharedCategories = Promise.withResolvers<{ items: never[]; errors: Record<string, never> }>();
    const getCategories = jest.fn(async ({ source }: { source: string }) => {
      if (source !== 'nodeseek') {
        return sharedCategories.promise;
      }
      throw Object.assign(new Error('NodeSeek 分类需要验证'), {
        source: 'nodeseek',
        reason: 'cloudflare'
      });
    });
    const showNodeSeekVerification = jest.fn<void, [message?: string]>();
    const readGateway = {
      getCategories,
      getFeed: jest.fn(async () => ({ items: [], errors: {}, hasMore: false, nextPage: null }))
    } as unknown as ReadGateway;
    let active = true;
    const hook = await renderHook(() =>
      useFeedRuntime({
        linuxDoVerificationActive: false,
        notify: jest.fn(),
        readerData: createEmptyReaderData(),
        readerDataLoaded: true,
        active,
        catalogActive: true,
        showLinuxDoVerification: jest.fn(),
        showNodeSeekVerification,
        showYaohuoLogin: jest.fn(),
        readGateway
      })
    );
    await act(async () => hook.result.current.changeFeedSource('nodeseek'));
    await waitFor(() => expect(showNodeSeekVerification).toHaveBeenCalledTimes(1));
    showNodeSeekVerification.mockClear();

    active = false;
    await hook.rerender({});
    await act(async () => {
      sharedCategories.reject(new Error('共享分类读取失败'));
      await sharedCategories.promise.catch(() => undefined);
    });

    await act(async () => {
      await Promise.resolve();
    });
    expect(showNodeSeekVerification).not.toHaveBeenCalled();
  });

  it('opens Yaohuo login once per explicit Feed intent', async () => {
    let identityBarriers: SessionSource[] = [];
    const category: Category = { source: 'yaohuo', id: 'life', name: '生活' };
    const getFeed = jest.fn(async ({ source }: { source: string }) => {
      if (source !== 'yaohuo') {
        return { items: [], errors: {}, hasMore: false, nextPage: null };
      }
      const identityPending = identityBarriers.includes('yaohuo');
      throw Object.assign(new Error(identityPending ? '正在核对妖火登录状态' : '请先登录该内容源'), {
        kind: identityPending ? 'identity-pending' : 'login-required'
      });
    });
    const showYaohuoLogin = jest.fn<void, [message?: string]>();
    const hook = await renderHook(() =>
      useFeedRuntime({
        anonymousSources: ['yaohuo'],
        identityBarriers,
        linuxDoVerificationActive: false,
        notify: jest.fn(),
        readerData: createEmptyReaderData(),
        readerDataLoaded: true,
        active: true,
        showLinuxDoVerification: jest.fn(),
        showNodeSeekVerification: jest.fn(),
        showYaohuoLogin,
        readGateway: {
          getCategories: jest.fn(async ({ source }: { source: Source }) => ({
            items: source === 'yaohuo' ? [category] : [],
            errors: {}
          })),
          getFeed
        } as unknown as ReadGateway
      })
    );

    await act(async () => hook.result.current.changeFeedSource('yaohuo'));
    await waitFor(() => expect(showYaohuoLogin).toHaveBeenCalledTimes(1));

    const readsBeforeOpen = getFeed.mock.calls.length;
    identityBarriers = ['yaohuo'];
    await hook.rerender({});
    await waitFor(() => expect(getFeed.mock.calls.length).toBeGreaterThan(readsBeforeOpen));
    expect(showYaohuoLogin).toHaveBeenCalledTimes(1);

    const readsBeforeClose = getFeed.mock.calls.length;
    identityBarriers = [];
    await hook.rerender({});
    await waitFor(() => expect(getFeed.mock.calls.length).toBeGreaterThan(readsBeforeClose));
    await waitFor(() =>
      expect(
        appQueryClient
          .getQueryCache()
          .findAll({ queryKey: ['forum', 'yaohuo', 'feed'] })
          .some((query) => query.getObserversCount() > 0 && query.state.fetchStatus === 'idle')
      ).toBe(true)
    );
    expect(showYaohuoLogin).toHaveBeenCalledTimes(1);

    await act(async () => hook.result.current.refreshFeed());
    await waitFor(() => expect(showYaohuoLogin).toHaveBeenCalledTimes(2));

    await waitFor(() => expect(hook.result.current.categories).toContainEqual(category));
    await act(async () => hook.result.current.setCategoryFilter(category.id));
    await waitFor(() => expect(showYaohuoLogin).toHaveBeenCalledTimes(3));
    const readsBeforeSameCategory = getFeed.mock.calls.length;
    await act(async () => hook.result.current.setCategoryFilter(category.id));
    expect(getFeed).toHaveBeenCalledTimes(readsBeforeSameCategory);
    expect(showYaohuoLogin).toHaveBeenCalledTimes(3);

    await act(async () => hook.result.current.changeFeedSource('linuxdo'));
    await act(async () => hook.result.current.changeFeedSource('yaohuo'));
    await waitFor(() => expect(showYaohuoLogin).toHaveBeenCalledTimes(4));
  });

  it('keeps an unrelated source request and categories intact when another credential session changes', async () => {
    const v2exTopic = {
      source: 'v2ex' as const,
      id: 'v2ex-current',
      title: 'V2EX 当前请求',
      author: 'alice',
      url: 'https://www.v2ex.com/t/v2ex-current',
      createdAt: '2026-07-20T00:00:00.000Z',
      replyCount: 0
    };
    const v2exFeed = Promise.withResolvers<{
      items: (typeof v2exTopic)[];
      errors: Record<string, never>;
      hasMore: boolean;
      nextPage: null;
    }>();
    const getCategories = jest.fn(async ({ source }: { source: string }) => ({
      items: source === 'v2ex' ? [{ source: 'v2ex' as const, id: 'go', name: 'Go' }] : [],
      errors: {}
    }));
    const getFeed = jest.fn(async ({ source }: { source: string }) =>
      source === 'v2ex' ? v2exFeed.promise : { items: [], errors: {}, hasMore: false, nextPage: null }
    );
    const readGateway = {
      getCategories,
      getFeed
    } as unknown as ReadGateway;
    const readerData = createEmptyReaderData();
    const notify = jest.fn();
    const showLinuxDoVerification = jest.fn();
    const showNodeSeekVerification = jest.fn();
    const showYaohuoLogin = jest.fn();
    const hook = await renderHook(() =>
      useFeedRuntime({
        linuxDoVerificationActive: false,
        notify,
        readerData,
        readerDataLoaded: true,
        active: true,
        showLinuxDoVerification,
        showNodeSeekVerification,
        showYaohuoLogin,
        readGateway
      })
    );

    await act(async () => hook.result.current.changeFeedSource('v2ex'));
    await waitFor(() =>
      expect(getFeed).toHaveBeenCalledWith(expect.objectContaining({ source: 'v2ex' }), expect.any(Object))
    );
    await waitFor(() =>
      expect(hook.result.current.categories).toContainEqual(expect.objectContaining({ source: 'v2ex', id: 'go' }))
    );

    await act(async () => {
      resetForumSourceQueries('nodeseek', appQueryClient);
    });

    expect(hook.result.current.categories).toContainEqual(expect.objectContaining({ source: 'v2ex', id: 'go' }));
    expect(hook.result.current.feedBusy).toBe(true);

    await act(async () => {
      v2exFeed.resolve({ items: [v2exTopic], errors: {}, hasMore: false, nextPage: null });
      await v2exFeed.promise;
    });
    await waitFor(() => expect(hook.result.current.activeFeedState.items).toEqual([v2exTopic]));
  });

  it('reloads the active source and aggregate presentation after a credential session changes', async () => {
    const oldTopic = {
      source: 'nodeseek' as const,
      id: 'old',
      title: '旧账号主题',
      author: 'old-user',
      url: 'https://www.nodeseek.com/post-old-1',
      createdAt: '2026-07-20T00:00:00.000Z',
      replyCount: 0
    };
    const newTopic = { ...oldTopic, id: 'new', title: '新账号主题', author: 'new-user' };
    let nodeSeekReads = 0;
    const readGateway = {
      getCategories: jest.fn(async () => ({ items: [], errors: {} })),
      getFeed: jest.fn(async ({ source }: { source: string }) => {
        if (source !== 'nodeseek') {
          return { items: [], errors: {}, hasMore: false, nextPage: null };
        }
        nodeSeekReads += 1;
        return {
          items: [nodeSeekReads === 1 ? oldTopic : newTopic],
          errors: {},
          hasMore: false,
          nextPage: null
        };
      })
    } as unknown as ReadGateway;
    const notify = jest.fn();
    const readerData = createEmptyReaderData();
    const showLinuxDoVerification = jest.fn();
    const showNodeSeekVerification = jest.fn();
    const showYaohuoLogin = jest.fn();
    let sessionEpochs = initialForumSessionEpochs;
    const hook = await renderHook(() =>
      useFeedRuntime({
        sessionEpochs,
        linuxDoVerificationActive: false,
        notify,
        readerData,
        readerDataLoaded: true,
        active: true,
        showLinuxDoVerification,
        showNodeSeekVerification,
        showYaohuoLogin,
        readGateway
      })
    );

    await act(async () => hook.result.current.changeFeedSource('nodeseek'));
    await waitFor(() => expect(hook.result.current.activeFeedState.items).toEqual([oldTopic]));

    await act(async () => {
      resetForumSourceQueries('nodeseek', appQueryClient);
      sessionEpochs = { ...sessionEpochs, nodeseek: sessionEpochs.nodeseek + 1 };
      await hook.rerender({});
    });

    await waitFor(() => expect(hook.result.current.activeFeedState.items).toEqual([newTopic]));
    expect(nodeSeekReads).toBe(2);
  });

  it('never exposes a warm private feed before this runtime confirms its source identity', async () => {
    const oldPrivateTopic = {
      source: 'nodeseek' as const,
      id: 'previous-runtime-private',
      title: '上次运行的私有主题',
      author: 'alice',
      url: 'https://www.nodeseek.com/post-previous-runtime-private-1',
      createdAt: '2026-07-20T00:00:00.000Z',
      replyCount: 0
    };
    const safeTopic = {
      ...oldPrivateTopic,
      source: 'v2ex' as const,
      id: 'current-runtime-public',
      title: '本次运行的公开主题',
      url: 'https://www.v2ex.com/t/current-runtime-public'
    };
    const safeRead = Promise.withResolvers<{
      items: (typeof safeTopic)[];
      errors: Record<string, never>;
      hasMore: false;
      nextPage: null;
    }>();
    const readGateway = {
      getCategories: jest.fn(async () => ({ items: [], errors: {} })),
      getFeed: jest.fn(async () => safeRead.promise)
    } as unknown as ReadGateway;
    appQueryClient.clear();
    appQueryClient.setQueryData(
      forumQueryKeys.feed({
        enabledSourcesKey: defaultEnabledSourcesKey,
        readPlanScope: aggregateReadPlanScope('feed'),
        scope: initialForumSessionEpochs,
        source: 'all'
      }),
      {
        pages: [
          {
            items: [oldPrivateTopic],
            errors: {},
            hasMore: false,
            nextPage: null,
            page: 1
          }
        ],
        pageParams: [{ page: 1 }]
      }
    );
    const renderedKeys: string[][] = [];
    const hook = await renderNativeHook(
      () => {
        const controller = useFeedRuntime({
          identityBarriers: sessionSources,
          linuxDoVerificationActive: false,
          notify: jest.fn(),
          readerData: createEmptyReaderData(),
          readerDataLoaded: true,
          active: true,
          showLinuxDoVerification: jest.fn(),
          showNodeSeekVerification: jest.fn(),
          showYaohuoLogin: jest.fn(),
          readGateway
        });
        renderedKeys.push(controller.activeFeedState.items.map(topicKey));
        return controller;
      },
      { wrapper: QueryTestWrapper }
    );

    await waitFor(() => expect(readGateway.getFeed).toHaveBeenCalledTimes(1));
    expect(renderedKeys.some((keys) => keys.includes(topicKey(oldPrivateTopic)))).toBe(false);

    await act(async () => {
      safeRead.resolve({ items: [safeTopic], errors: {}, hasMore: false, nextPage: null });
      await safeRead.promise;
    });
    await waitFor(() => expect(hook.result.current.activeFeedState.items).toEqual([safeTopic]));
  });

  it('discards target Feed caches and requests fresh data on every activation', async () => {
    const cachedTopic: Topic = {
      source: 'v2ex',
      id: 'cached-v2ex',
      title: '不应回显的 V2EX 缓存',
      author: 'alice',
      url: 'https://www.v2ex.com/t/cached-v2ex',
      createdAt: '2026-07-30T00:00:00.000Z',
      replyCount: 0
    };
    const cachedLatestTopic = { ...cachedTopic, id: 'cached-v2ex-latest', title: '不应保留的最新缓存' };
    const firstFreshTopic = { ...cachedTopic, id: 'fresh-v2ex-1', title: '第一次新请求' };
    const secondFreshTopic = { ...cachedTopic, id: 'fresh-v2ex-2', title: '第二次新请求' };
    const firstV2exRead = Promise.withResolvers<{
      items: Topic[];
      errors: Record<string, never>;
      hasMore: false;
      nextPage: null;
    }>();
    const secondV2exRead = Promise.withResolvers<{
      items: Topic[];
      errors: Record<string, never>;
      hasMore: false;
      nextPage: null;
    }>();
    let v2exReadCount = 0;
    const getFeed = jest.fn(async ({ source }: Parameters<ReadGateway['getFeed']>[0]) => {
      if (source === 'v2ex') {
        v2exReadCount += 1;
        return v2exReadCount === 1 ? firstV2exRead.promise : secondV2exRead.promise;
      }
      return { items: [], errors: {}, hasMore: false, nextPage: null };
    });
    const cachedFeed = (items: Topic[]) => ({
      pages: [{ items, errors: {}, hasMore: false, nextPage: null, page: 1 }],
      pageParams: [{ page: 1 }]
    });
    const defaultV2exKey = forumQueryKeys.feed({
      feedFilter: 'all',
      readPlanScope: 'public:omit',
      scope: initialForumSessionEpochs,
      source: 'v2ex'
    });
    const latestV2exKey = forumQueryKeys.feed({
      feedFilter: 'latest',
      readPlanScope: 'public:omit',
      scope: initialForumSessionEpochs,
      source: 'v2ex'
    });
    const categoryV2exKey = forumQueryKeys.feed({
      category: 'qna',
      feedFilter: 'all',
      readPlanScope: 'public:omit',
      scope: initialForumSessionEpochs,
      source: 'v2ex'
    });
    appQueryClient.clear();
    appQueryClient.setQueryData(
      forumQueryKeys.feed({
        enabledSourcesKey: defaultEnabledSourcesKey,
        readPlanScope: aggregateReadPlanScope('feed'),
        scope: initialForumSessionEpochs,
        source: 'all'
      }),
      cachedFeed([])
    );
    appQueryClient.setQueryData(defaultV2exKey, cachedFeed([cachedTopic]));
    appQueryClient.setQueryData(latestV2exKey, cachedFeed([cachedLatestTopic]));
    appQueryClient.setQueryData(categoryV2exKey, cachedFeed([cachedLatestTopic]));
    const readGateway = {
      getCategories: jest.fn(async () => ({ items: [], errors: {} })),
      getFeed
    } as unknown as ReadGateway;
    const hook = await renderNativeHook(
      () =>
        useFeedRuntime({
          linuxDoVerificationActive: false,
          notify: jest.fn(),
          readerData: createEmptyReaderData(),
          readerDataLoaded: true,
          active: true,
          showLinuxDoVerification: jest.fn(),
          showNodeSeekVerification: jest.fn(),
          showYaohuoLogin: jest.fn(),
          readGateway
        }),
      { wrapper: QueryTestWrapper }
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(getFeed).not.toHaveBeenCalled();

    await act(async () => {
      hook.result.current.changeFeedSource('v2ex');
    });
    await waitFor(() => expect(v2exReadCount).toBe(1));
    expect(hook.result.current.activeFeedState.items).toEqual([]);
    expect(appQueryClient.getQueryData(latestV2exKey)).toBeUndefined();
    expect(appQueryClient.getQueryData(categoryV2exKey)).toBeUndefined();

    await act(async () => {
      firstV2exRead.resolve({ items: [firstFreshTopic], errors: {}, hasMore: false, nextPage: null });
      await firstV2exRead.promise;
    });
    await waitFor(() => expect(hook.result.current.activeFeedState.items).toEqual([firstFreshTopic]));

    await act(async () => {
      hook.result.current.changeFeedSource('v2ex');
    });
    expect(v2exReadCount).toBe(1);
    expect(hook.result.current.activeFeedState.items).toEqual([firstFreshTopic]);

    await act(async () => {
      hook.result.current.changeFeedSource('nodeseek');
    });
    await waitFor(() => expect(hook.result.current.feedSource).toBe('nodeseek'));

    await act(async () => {
      hook.result.current.changeFeedSource('v2ex');
    });
    await waitFor(() => expect(v2exReadCount).toBe(2));
    expect(hook.result.current.activeFeedState.items).toEqual([]);

    await act(async () => {
      secondV2exRead.resolve({ items: [secondFreshTopic], errors: {}, hasMore: false, nextPage: null });
      await secondV2exRead.promise;
    });
    await waitFor(() => expect(hook.result.current.activeFeedState.items).toEqual([secondFreshTopic]));
  });

  it('exposes cached target categories before that source becomes active', async () => {
    const cachedTargetCategory: Category = {
      source: 'nodeseek',
      id: 'cached-target-category',
      name: '目标站缓存分类'
    };
    appQueryClient.clear();
    appQueryClient.setQueryData(
      forumQueryKeys.categories('nodeseek', initialForumSessionEpochs, undefined, 'authenticated:0'),
      {
        items: [cachedTargetCategory],
        errors: {}
      }
    );
    const readGateway = {
      getCategories: jest.fn(async () => ({ items: [], errors: {} })),
      getFeed: jest.fn(async () => ({ items: [], errors: {}, hasMore: false, nextPage: null }))
    } as unknown as ReadGateway;
    const hook = await renderNativeHook(
      () =>
        useFeedRuntime({
          linuxDoVerificationActive: false,
          notify: jest.fn(),
          readerData: createEmptyReaderData(),
          readerDataLoaded: true,
          active: true,
          showLinuxDoVerification: jest.fn(),
          showNodeSeekVerification: jest.fn(),
          showYaohuoLogin: jest.fn(),
          readGateway
        }),
      { wrapper: QueryTestWrapper }
    );

    expect(hook.result.current.categories).toEqual([cachedTargetCategory]);
    expect(
      (hook.result.current as typeof hook.result.current & { feedCategories?: Category[] }).feedCategories
    ).toEqual([cachedTargetCategory]);
  });

  it('requests every selected source and keeps late results route-bound', async () => {
    const cachedTopic: Topic = {
      source: 'v2ex',
      id: 'cached-selected',
      title: '不得复用的温缓存目标',
      author: 'alice',
      url: 'https://www.v2ex.com/t/cached-selected',
      createdAt: '2026-07-30T00:00:00.000Z',
      replyCount: 0
    };
    const lateTopic: Topic = {
      ...cachedTopic,
      source: 'nodeseek',
      id: 'late-selected',
      title: '迟到的 NodeSeek 结果',
      url: 'https://www.nodeseek.com/post-late-selected-1'
    };
    const finalTopic: Topic = {
      ...cachedTopic,
      source: 'linuxdo',
      id: 'final-selected',
      title: '最终 linux.do 结果',
      url: 'https://linux.do/t/final-selected'
    };
    const lateRead = Promise.withResolvers<{
      items: Topic[];
      errors: Record<string, never>;
      hasMore: false;
      nextPage: null;
    }>();
    const finalRead = Promise.withResolvers<{
      items: Topic[];
      errors: Record<string, never>;
      hasMore: false;
      nextPage: null;
    }>();
    let v2exReadCount = 0;
    const getFeed = jest.fn(async ({ source }: Parameters<ReadGateway['getFeed']>[0]) => {
      if (source === 'v2ex') {
        v2exReadCount += 1;
        return {
          items: [{ ...cachedTopic, id: `fresh-v2ex-${v2exReadCount}`, title: `V2EX 新请求 ${v2exReadCount}` }],
          errors: {},
          hasMore: false,
          nextPage: null
        };
      }
      if (source === 'nodeseek') {
        return lateRead.promise;
      }
      if (source === 'linuxdo') {
        return finalRead.promise;
      }
      throw new Error(`unexpected Feed request: ${source}`);
    });
    const cachedFeed = (items: Topic[]) => ({
      pages: [{ items, errors: {}, hasMore: false, nextPage: null, page: 1 }],
      pageParams: [{ page: 1 }]
    });
    appQueryClient.clear();
    appQueryClient.setQueryData(
      forumQueryKeys.feed({
        enabledSourcesKey: defaultEnabledSourcesKey,
        readPlanScope: aggregateReadPlanScope('feed'),
        scope: initialForumSessionEpochs,
        source: 'all'
      }),
      cachedFeed([])
    );
    appQueryClient.setQueryData(
      forumQueryKeys.feed({
        feedFilter: 'all',
        readPlanScope: 'public:omit',
        scope: initialForumSessionEpochs,
        source: 'v2ex'
      }),
      cachedFeed([cachedTopic])
    );
    const readGateway = {
      getCategories: jest.fn(async () => ({ items: [], errors: {} })),
      getFeed
    } as unknown as ReadGateway;
    const hook = await renderNativeHook(
      () =>
        useFeedRuntime({
          linuxDoVerificationActive: false,
          notify: jest.fn(),
          readerData: createEmptyReaderData(),
          readerDataLoaded: true,
          active: true,
          showLinuxDoVerification: jest.fn(),
          showNodeSeekVerification: jest.fn(),
          showYaohuoLogin: jest.fn(),
          readGateway
        }),
      { wrapper: QueryTestWrapper }
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(getFeed).not.toHaveBeenCalled();

    await act(async () => {
      hook.result.current.changeFeedSource('v2ex');
    });
    await waitFor(() => expect(hook.result.current.activeFeedState.items[0]?.title).toBe('V2EX 新请求 1'));
    expect(getFeed).toHaveBeenCalledTimes(1);

    await act(async () => {
      hook.result.current.changeFeedSource('nodeseek');
    });
    await waitFor(() => expect(getFeed).toHaveBeenCalledTimes(2));
    expect(getFeed).toHaveBeenLastCalledWith(expect.objectContaining({ source: 'nodeseek' }), expect.any(Object));
    const nodeSeekControls = {
      setCategory: hook.result.current.setCategoryFilter,
      setFilter: hook.result.current.setFeedFilter
    };

    await act(async () => {
      hook.result.current.changeFeedSource('linuxdo');
    });
    await waitFor(() => expect(getFeed).toHaveBeenCalledTimes(3));

    await act(async () => {
      nodeSeekControls.setCategory('daily');
      nodeSeekControls.setFilter('replyTime');
      lateRead.resolve({ items: [lateTopic], errors: {}, hasMore: false, nextPage: null });
      await lateRead.promise;
    });
    expect(hook.result.current.feedSource).toBe('linuxdo');
    expect(hook.result.current.categoryFilter).toBe('');
    expect(hook.result.current.feedFilter).toBe('latest');
    expect(hook.result.current.activeFeedState.items).not.toContainEqual(lateTopic);

    await act(async () => {
      finalRead.resolve({ items: [finalTopic], errors: {}, hasMore: false, nextPage: null });
      await finalRead.promise;
    });
    await waitFor(() => expect(hook.result.current.activeFeedState.items).toEqual([finalTopic]));

    await act(async () => {
      hook.result.current.changeFeedSource('v2ex');
    });
    await waitFor(() => expect(hook.result.current.activeFeedState.items[0]?.title).toBe('V2EX 新请求 2'));
    expect(getFeed).toHaveBeenCalledTimes(4);
  });

  it('isolates switched public Feed and category reads from authenticated caches', async () => {
    const oldPrivateTopic = {
      source: 'nodeseek' as const,
      id: 'previous-runtime-single-source',
      title: '上次运行的单站私有主题',
      author: 'alice',
      url: 'https://www.nodeseek.com/post-previous-runtime-single-source-1',
      createdAt: '2026-07-20T00:00:00.000Z',
      replyCount: 0
    };
    const getFeed = jest.fn(
      async (_options: Parameters<ReadGateway['getFeed']>[0], _context?: Parameters<ReadGateway['getFeed']>[1]) => ({
        items: [],
        errors: {},
        hasMore: false,
        nextPage: null
      })
    );
    const readGateway = {
      getCategories: jest.fn(async () => ({ items: [], errors: {} })),
      getFeed
    } as unknown as ReadGateway;
    appQueryClient.clear();
    appQueryClient.setQueryData(
      forumQueryKeys.feed({
        feedFilter: 'postTime',
        readPlanScope: 'authenticated:0',
        scope: initialForumSessionEpochs,
        source: 'nodeseek'
      }),
      {
        pages: [
          {
            items: [oldPrivateTopic],
            errors: {},
            hasMore: false,
            nextPage: null,
            page: 1
          }
        ],
        pageParams: [{ page: 1 }]
      }
    );
    appQueryClient.setQueryData(
      forumQueryKeys.categories('nodeseek', initialForumSessionEpochs, undefined, 'authenticated:0'),
      {
        items: [{ source: 'nodeseek', id: 'private', name: '上次运行的私有分类' }],
        errors: {}
      }
    );
    let identityBarriers: SessionSource[] = ['nodeseek'];
    const hook = await renderNativeHook(
      () =>
        useFeedRuntime({
          identityBarriers,
          linuxDoVerificationActive: false,
          notify: jest.fn(),
          readerData: createEmptyReaderData(),
          readerDataLoaded: true,
          active: true,
          showLinuxDoVerification: jest.fn(),
          showNodeSeekVerification: jest.fn(),
          showYaohuoLogin: jest.fn(),
          readGateway
        }),
      { wrapper: QueryTestWrapper }
    );

    await act(async () => hook.result.current.changeFeedSource('nodeseek'));

    expect(hook.result.current.activeFeedState.items).toEqual([]);
    expect(hook.result.current.categories).toEqual([]);
    expect(hook.result.current.feedCategories).toEqual([]);
    expect(getFeed.mock.calls.some(([request]) => request.source === 'nodeseek')).toBe(true);
    expect(getFeed.mock.calls.at(-1)?.[1]).toMatchObject({ plan: { cacheScope: 'public:omit' } });

    await act(async () => hook.rerender({}));

    expect(hook.result.current.activeFeedState.items).toEqual([]);
    expect(hook.result.current.categories).toEqual([]);
    expect(hook.result.current.feedCategories).toEqual([]);

    identityBarriers = [];
    await act(async () => hook.rerender({}));

    await waitFor(() =>
      expect(getFeed.mock.calls.filter(([request]) => request.source === 'nodeseek')).toHaveLength(2)
    );
    expect(getFeed.mock.calls.at(-1)?.[1]).toMatchObject({ plan: { cacheScope: 'authenticated:0' } });
    expect(hook.result.current.activeFeedState.items).toEqual([]);
  });

  it('does not project an authenticated error into a pending public Feed', async () => {
    const sourceFeedKey = forumQueryKeys.feed({
      feedFilter: 'postTime',
      readPlanScope: 'authenticated:0',
      scope: initialForumSessionEpochs,
      source: 'nodeseek'
    });
    const staleError = Object.assign(new Error('上次运行的验证错误'), {
      kind: 'verification-required' as const,
      source: 'nodeseek' as const,
      verificationRequired: true
    });
    appQueryClient.clear();
    await appQueryClient
      .infiniteQuery({
        queryKey: sourceFeedKey,
        initialPageParam: { page: 1 },
        getNextPageParam: () => undefined,
        queryFn: async () => {
          throw staleError;
        }
      })
      .catch(() => undefined);
    await appQueryClient
      .query({
        queryKey: forumQueryKeys.categories('nodeseek', initialForumSessionEpochs, undefined, 'authenticated:0'),
        queryFn: async () => {
          throw staleError;
        }
      })
      .catch(() => undefined);
    const notify = jest.fn();
    const showNodeSeekVerification = jest.fn();
    const readGateway = {
      getCategories: jest.fn(async () => ({ items: [], errors: {} })),
      getFeed: jest.fn(async () => ({ items: [], errors: {}, hasMore: false, nextPage: null }))
    } as unknown as ReadGateway;
    const hook = await renderNativeHook(
      () =>
        useFeedRuntime({
          identityBarriers: ['nodeseek'],
          linuxDoVerificationActive: false,
          notify,
          readerData: createEmptyReaderData(),
          readerDataLoaded: true,
          active: true,
          showLinuxDoVerification: jest.fn(),
          showNodeSeekVerification,
          showYaohuoLogin: jest.fn(),
          readGateway
        }),
      { wrapper: QueryTestWrapper }
    );

    await act(async () => {
      hook.result.current.changeFeedSource('nodeseek');
      await Promise.resolve();
    });

    await waitFor(() => expect(hook.result.current.feedBusy).toBe(false));
    expect(hook.result.current.feedOutcomeKind).toBe('empty');
    expect(notify).not.toHaveBeenCalled();
    expect(showNodeSeekVerification).not.toHaveBeenCalled();
  });

  it('aborts an in-flight aggregate plan before a narrower plan takes ownership', async () => {
    const safeTopic = {
      source: 'v2ex' as const,
      id: 'in-flight-bootstrap-safe',
      title: '启动中的公开主题',
      author: 'alice',
      url: 'https://www.v2ex.com/t/in-flight-bootstrap-safe',
      createdAt: '2026-07-20T00:00:00.000Z',
      replyCount: 0
    };
    const safeRead = Promise.withResolvers<{
      items: (typeof safeTopic)[];
      errors: Record<string, never>;
      hasMore: false;
      nextPage: null;
    }>();
    const nextRead = Promise.withResolvers<{
      items: (typeof safeTopic)[];
      errors: Record<string, never>;
      hasMore: false;
      nextPage: null;
    }>();
    const firstAbort = jest.fn();
    let feedReadCount = 0;
    const readGateway = {
      getCategories: jest.fn(async () => ({ items: [], errors: {} })),
      getFeed: jest.fn(async ({ signal }: { signal?: AbortSignal }) => {
        feedReadCount += 1;
        if (feedReadCount === 1) {
          signal?.addEventListener('abort', firstAbort, { once: true });
          return safeRead.promise;
        }
        return nextRead.promise;
      })
    } as unknown as ReadGateway;
    let identityBarriers: SessionSource[] = ['nodeseek', 'linuxdo'];
    const hook = await renderHook(() =>
      useFeedRuntime({
        identityBarriers,
        linuxDoVerificationActive: false,
        notify: jest.fn(),
        readerData: createEmptyReaderData(),
        readerDataLoaded: true,
        active: true,
        showLinuxDoVerification: jest.fn(),
        showNodeSeekVerification: jest.fn(),
        showYaohuoLogin: jest.fn(),
        readGateway
      })
    );
    await waitFor(() => expect(readGateway.getFeed).toHaveBeenCalledTimes(1));

    identityBarriers = ['linuxdo'];
    await hook.rerender({});

    expect(firstAbort).toHaveBeenCalledTimes(1);
    expect(readGateway.getFeed).toHaveBeenCalledTimes(2);

    await act(async () => {
      safeRead.resolve({ items: [safeTopic], errors: {}, hasMore: false, nextPage: null });
      await safeRead.promise;
    });
    expect(hook.result.current.activeFeedState.items).toEqual([]);

    await act(async () => {
      nextRead.resolve({ items: [safeTopic], errors: {}, hasMore: false, nextPage: null });
      await nextRead.promise;
    });
    await waitFor(() => expect(hook.result.current.activeFeedState.items).toEqual([safeTopic]));
  });

  it('does not roll back to older warm aggregate lists when the last startup barrier clears', async () => {
    const oldSafeTopic = {
      source: 'v2ex' as const,
      id: 'warm-safe-old',
      title: '上次运行的公开主题',
      author: 'alice',
      url: 'https://www.v2ex.com/t/warm-safe-old',
      createdAt: '2026-07-19T00:00:00.000Z',
      replyCount: 0
    };
    const safeTopic = {
      ...oldSafeTopic,
      id: 'bootstrap-safe-new',
      title: '本次启动的公开主题',
      url: 'https://www.v2ex.com/t/bootstrap-safe-new'
    };
    const fullTopic = {
      ...safeTopic,
      source: 'nodeseek' as const,
      id: 'bootstrap-full-new',
      title: '身份确认后的完整主题',
      url: 'https://www.nodeseek.com/post-bootstrap-full-new-1'
    };
    const oldSafeCategory = { source: 'nodeseek' as const, id: 'warm-category-old', name: '上次运行的公开分类' };
    const safeCategory = { source: 'v2ex' as const, id: 'bootstrap-category-new', name: '本次启动的公开分类' };
    const fullCategory = { source: 'nodeseek' as const, id: 'bootstrap-category-full', name: '身份确认后的完整分类' };
    const fullRead = Promise.withResolvers<{
      items: (typeof fullTopic)[];
      errors: Record<string, never>;
      hasMore: false;
      nextPage: null;
    }>();
    const fullCategoriesRead = Promise.withResolvers<{
      items: (typeof safeCategory | typeof fullCategory)[];
      errors: Record<string, never>;
    }>();
    let feedReadCount = 0;
    const readGateway = {
      getCategories: jest.fn(
        async ({ source }: { source: Source }, context?: Parameters<ReadGateway['getCategories']>[1]) => {
          if (source === 'v2ex') return { items: [safeCategory], errors: {} };
          if (source === 'nodeseek' && context?.plan?.cacheScope?.startsWith('authenticated:'))
            return fullCategoriesRead.promise;
          return { items: [], errors: {} };
        }
      ),
      getFeed: jest.fn(async () => {
        feedReadCount += 1;
        return feedReadCount === 1
          ? { items: [safeTopic], errors: {}, hasMore: false as const, nextPage: null }
          : fullRead.promise;
      })
    } as unknown as ReadGateway;
    appQueryClient.clear();
    appQueryClient.setQueryData(
      forumQueryKeys.feed({
        enabledSourcesKey: defaultEnabledSourcesKey,
        readPlanScope: aggregateReadPlanScope('feed'),
        scope: initialForumSessionEpochs,
        source: 'all'
      }),
      {
        pages: [
          {
            items: [oldSafeTopic],
            errors: {},
            hasMore: false,
            nextPage: null,
            page: 1
          }
        ],
        pageParams: [{ page: 1 }]
      }
    );
    appQueryClient.setQueryData(
      forumQueryKeys.categories('nodeseek', initialForumSessionEpochs, undefined, 'authenticated:0'),
      {
        items: [oldSafeCategory],
        errors: {}
      }
    );
    let identityBarriers: SessionSource[] = ['nodeseek'];
    let sessionEpochs = initialForumSessionEpochs;
    const renderedKeys: string[][] = [];
    const hook = await renderNativeHook(
      () => {
        const controller = useFeedRuntime({
          identityBarriers,
          sessionEpochs,
          linuxDoVerificationActive: false,
          notify: jest.fn(),
          readerData: createEmptyReaderData(),
          readerDataLoaded: true,
          active: true,
          showLinuxDoVerification: jest.fn(),
          showNodeSeekVerification: jest.fn(),
          showYaohuoLogin: jest.fn(),
          readGateway
        });
        renderedKeys.push(controller.activeFeedState.items.map(topicKey));
        return controller;
      },
      { wrapper: QueryTestWrapper }
    );
    await waitFor(() => expect(hook.result.current.activeFeedState.items).toEqual([safeTopic]));
    await waitFor(() => expect(hook.result.current.categories).toEqual([safeCategory]));
    const firstSafeFrame = renderedKeys.length - 1;

    identityBarriers = [];
    sessionEpochs = { ...sessionEpochs, nodeseek: sessionEpochs.nodeseek + 1 };
    await hook.rerender({});

    await waitFor(() => expect(readGateway.getFeed).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(readGateway.getCategories).toHaveBeenCalledTimes(5));
    expect(hook.result.current.activeFeedState.items).toEqual([safeTopic]);
    expect(hook.result.current.categories).toEqual([safeCategory]);
    expect(renderedKeys.slice(firstSafeFrame)).not.toContainEqual([topicKey(oldSafeTopic)]);

    await act(async () => {
      fullRead.resolve({ items: [fullTopic], errors: {}, hasMore: false, nextPage: null });
      fullCategoriesRead.resolve({ items: [fullCategory], errors: {} });
      await Promise.all([fullRead.promise, fullCategoriesRead.promise]);
    });
    await waitFor(() => expect(hook.result.current.activeFeedState.items).toEqual([fullTopic]));
    await waitFor(() => expect(hook.result.current.categories).toEqual([fullCategory, safeCategory]));
  });

  it.each(['success', 'failure'] as const)(
    'keeps the safe list through a %s after the last startup barrier clears',
    async (outcome) => {
      const safeTopic = {
        source: 'v2ex' as const,
        id: 'bootstrap-safe',
        title: '启动期公开主题',
        author: 'alice',
        url: 'https://www.v2ex.com/t/bootstrap-safe',
        createdAt: '2026-07-20T00:00:00.000Z',
        replyCount: 0
      };
      const fullTopic = {
        ...safeTopic,
        source: 'nodeseek' as const,
        id: 'bootstrap-complete',
        title: '身份确认后的主题',
        url: 'https://www.nodeseek.com/post-bootstrap-complete-1'
      };
      const retainedTopics: Topic[] = [
        safeTopic,
        {
          ...safeTopic,
          source: 'linuxdo',
          id: 'retained-private',
          url: 'https://linux.do/t/retained-private'
        }
      ];
      const fullRead = Promise.withResolvers<{
        items: (typeof fullTopic)[];
        errors: Record<string, never>;
        hasMore: false;
        nextPage: null;
      }>();
      let readCount = 0;
      const readGateway = {
        getCategories: jest.fn(async () => ({ items: [], errors: {} })),
        getFeed: jest.fn(async () => {
          readCount += 1;
          return readCount === 1
            ? { items: retainedTopics, errors: {}, hasMore: true as const, nextPage: 2 }
            : fullRead.promise;
        })
      } as unknown as ReadGateway;
      let identityBarriers: SessionSource[] = ['nodeseek'];
      const renderedKeys: string[][] = [];
      const hook = await renderHook(() => {
        const controller = useFeedRuntime({
          identityBarriers,
          linuxDoVerificationActive: false,
          notify: jest.fn(),
          readerData: createEmptyReaderData(),
          readerDataLoaded: true,
          active: true,
          showLinuxDoVerification: jest.fn(),
          showNodeSeekVerification: jest.fn(),
          showYaohuoLogin: jest.fn(),
          readGateway
        });
        renderedKeys.push(controller.activeFeedState.items.map(topicKey));
        return controller;
      });

      await waitFor(() => expect(hook.result.current.activeFeedState.items).toEqual(retainedTopics));
      identityBarriers = [];
      await hook.rerender({});
      await waitFor(() => expect(readGateway.getFeed).toHaveBeenCalledTimes(2));

      expect(hook.result.current.activeFeedState.items).toEqual(retainedTopics);
      expect(hook.result.current.feedBusy).toBe(false);
      expect(hook.result.current.activeFeedState.hasMore).toBe(false);
      await expect(hook.result.current.loadFeed()).resolves.toBe('stale');
      expect(readGateway.getFeed).toHaveBeenCalledTimes(2);
      const firstSafeFrame = renderedKeys.findIndex((keys) => keys.includes(topicKey(safeTopic)));
      expect(renderedKeys.slice(firstSafeFrame)).not.toContainEqual([]);

      await act(async () => {
        if (outcome === 'success') fullRead.resolve({ items: [fullTopic], errors: {}, hasMore: false, nextPage: null });
        else fullRead.reject(new Error('replacement failed'));
        await fullRead.promise.catch(() => undefined);
      });
      await waitFor(() => expect(hook.result.current.feedOutcomeKind).toBe(outcome === 'success' ? 'data' : 'partial'));
      expect(hook.result.current.activeFeedState.items).toEqual(outcome === 'success' ? [fullTopic] : retainedTopics);
      expect(hook.result.current.feedBusy).toBe(false);
      expect(hook.result.current.activeFeedState.hasMore).toBe(false);
      expect(renderedKeys.slice(firstSafeFrame)).not.toContainEqual([]);
      if (outcome === 'failure') {
        for (const barriers of [['linuxdo'], []] satisfies SessionSource[][]) {
          identityBarriers = barriers;
          await hook.rerender({});
          await waitFor(() => expect(hook.result.current.feedOutcomeKind).toBe('partial'));
          expect(hook.result.current.activeFeedState.items).toEqual([safeTopic]);
          expect(hook.result.current.activeFeedState.hasMore).toBe(false);
        }
      }
    }
  );

  it('returns to Loading when an identity transition has no safe topic to retain', async () => {
    const fullRead = Promise.withResolvers<{
      items: never[];
      errors: Record<string, never>;
      hasMore: false;
      nextPage: null;
    }>();
    let readCount = 0;
    const readGateway = {
      getCategories: jest.fn(async () => ({ items: [], errors: {} })),
      getFeed: jest.fn(async () => {
        readCount += 1;
        return readCount === 1 ? { items: [], errors: {}, hasMore: false as const, nextPage: null } : fullRead.promise;
      })
    } as unknown as ReadGateway;
    let identityBarriers: SessionSource[] = ['nodeseek'];
    const hook = await renderHook(() =>
      useFeedRuntime({
        identityBarriers,
        linuxDoVerificationActive: false,
        notify: jest.fn(),
        readerData: createEmptyReaderData(),
        readerDataLoaded: true,
        active: true,
        showLinuxDoVerification: jest.fn(),
        showNodeSeekVerification: jest.fn(),
        showYaohuoLogin: jest.fn(),
        readGateway
      })
    );

    await waitFor(() => expect(hook.result.current.feedBusy).toBe(false));
    identityBarriers = [];
    await hook.rerender({});
    await waitFor(() => expect(readGateway.getFeed).toHaveBeenCalledTimes(2));
    expect(hook.result.current.feedBusy).toBe(true);

    await act(async () => {
      fullRead.resolve({ items: [], errors: {}, hasMore: false, nextPage: null });
      await fullRead.promise;
    });
  });

  it('keeps unaffected catalogs visible while hiding categories from old account scopes', async () => {
    const safeCategory = { source: 'v2ex' as const, id: 'v2ex', name: 'V2EX' };
    const privateCategory = { source: 'nodeseek' as const, id: 'nodeseek', name: 'NodeSeek' };
    const unchangedCategory = { source: 'linuxdo' as const, id: 'linuxdo', name: 'linux.do' };
    const fullRead = Promise.withResolvers<{
      items: (typeof safeCategory | typeof privateCategory | typeof unchangedCategory)[];
      errors: Record<string, never>;
    }>();
    const changedEpochRead = Promise.withResolvers<{
      items: (typeof safeCategory)[];
      errors: Record<string, never>;
    }>();
    let nodeSeekReads = 0;
    const readGateway = {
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
      ),
      getFeed: jest.fn(async () => ({ items: [], errors: {}, hasMore: false, nextPage: null }))
    } as unknown as ReadGateway;
    let identityBarriers: SessionSource[] = ['nodeseek'];
    let sessionEpochs = initialForumSessionEpochs;
    const renderedCategoryKeys: string[][] = [];
    const hook = await renderHook(() => {
      const controller = useFeedRuntime({
        identityBarriers,
        sessionEpochs,
        linuxDoVerificationActive: false,
        notify: jest.fn(),
        readerData: createEmptyReaderData(),
        readerDataLoaded: true,
        active: true,
        showLinuxDoVerification: jest.fn(),
        showNodeSeekVerification: jest.fn(),
        showYaohuoLogin: jest.fn(),
        readGateway
      });
      renderedCategoryKeys.push(controller.categories.map((category) => `${category.source}:${category.id}`));
      return controller;
    });

    await waitFor(() => expect(hook.result.current.categories).toEqual([unchangedCategory, safeCategory]));
    identityBarriers = [];
    await hook.rerender({});
    await waitFor(() => expect(readGateway.getCategories).toHaveBeenCalledTimes(5));
    expect(hook.result.current.categories).toEqual([unchangedCategory, safeCategory]);

    await act(async () => {
      fullRead.resolve({ items: [privateCategory], errors: {} });
      await fullRead.promise;
    });
    await waitFor(() =>
      expect(hook.result.current.categories).toEqual([privateCategory, unchangedCategory, safeCategory])
    );

    identityBarriers = ['nodeseek', 'linuxdo'];
    await hook.rerender({});
    await waitFor(() => expect(readGateway.getCategories).toHaveBeenCalledTimes(6));
    expect(hook.result.current.categories).toEqual([safeCategory]);

    sessionEpochs = { ...sessionEpochs, nodeseek: sessionEpochs.nodeseek + 1 };
    identityBarriers = ['linuxdo'];
    await act(async () => {
      resetForumSourceQueries('nodeseek', appQueryClient);
      await hook.rerender({});
      await Promise.resolve();
    });
    await waitFor(() => expect(readGateway.getCategories).toHaveBeenCalledTimes(7));
    expect(hook.result.current.categories).toEqual([safeCategory]);
    const firstSafeFrame = renderedCategoryKeys.findIndex((keys) => keys.includes('v2ex:v2ex'));
    expect(renderedCategoryKeys.slice(firstSafeFrame)).not.toContainEqual([]);

    await act(async () => {
      changedEpochRead.resolve({ items: [], errors: {} });
      await changedEpochRead.promise;
      await new Promise((resolve) => setTimeout(resolve, 0));
      await hook.rerender({});
      await Promise.resolve();
    });
    expect(hook.result.current.categories).toEqual([safeCategory]);
  });

  it('replaces only the changed source catalog on a direct session epoch change', async () => {
    const changedCategory = { source: 'nodeseek' as const, id: 'direct-private', name: '旧账号分类' };
    const safeCategory = { source: 'v2ex' as const, id: 'direct-safe', name: 'V2EX 分类' };
    const unchangedCategory = { source: 'linuxdo' as const, id: 'direct-unchanged', name: 'linux.do 分类' };
    const changedEpochRead = Promise.withResolvers<{
      items: (typeof safeCategory)[];
      errors: Record<string, never>;
    }>();
    let changedEpoch = false;
    let sessionEpochs = initialForumSessionEpochs;
    const getCategories = jest.fn(async ({ source }: { source: Source }) => {
      if (source === 'nodeseek')
        return changedEpoch ? changedEpochRead.promise : { items: [changedCategory], errors: {} };
      return {
        items: source === 'v2ex' ? [safeCategory] : source === 'linuxdo' ? [unchangedCategory] : [],
        errors: {}
      };
    });
    const readGateway = {
      getCategories,
      getFeed: jest.fn(async () => ({ items: [], errors: {}, hasMore: false, nextPage: null }))
    } as unknown as ReadGateway;
    const hook = await renderHook(() =>
      useFeedRuntime({
        sessionEpochs,
        linuxDoVerificationActive: false,
        notify: jest.fn(),
        readerData: createEmptyReaderData(),
        readerDataLoaded: true,
        active: true,
        showLinuxDoVerification: jest.fn(),
        showNodeSeekVerification: jest.fn(),
        showYaohuoLogin: jest.fn(),
        readGateway
      })
    );

    await waitFor(() =>
      expect(hook.result.current.categories).toEqual([changedCategory, unchangedCategory, safeCategory])
    );

    const frameBeforeEpochChange = hook.result.current.categories;
    changedEpoch = true;
    sessionEpochs = { ...sessionEpochs, nodeseek: sessionEpochs.nodeseek + 1 };
    await act(async () => {
      resetForumSourceQueries('nodeseek', appQueryClient);
      await hook.rerender({});
      await Promise.resolve();
    });
    await waitFor(() => expect(getCategories).toHaveBeenCalledTimes(5));
    expect(hook.result.current.categories).not.toContainEqual(changedCategory);
    expect(hook.result.current.categories).not.toBe(frameBeforeEpochChange);
    expect(hook.result.current.categories).toEqual([unchangedCategory, safeCategory]);

    await act(async () => {
      changedEpochRead.resolve({ items: [], errors: {} });
      await changedEpochRead.promise;
      await new Promise((resolve) => setTimeout(resolve, 0));
      await hook.rerender({});
      await Promise.resolve();
    });
    expect(hook.result.current.categories).toEqual([unchangedCategory, safeCategory]);
  });

  it('removes old-plan aggregate data across an epoch change', async () => {
    const oldTopic = {
      source: 'nodeseek' as const,
      id: 'old-account',
      title: '旧账号聚合主题',
      author: 'alice',
      url: 'https://www.nodeseek.com/post-old-account-1',
      createdAt: '2026-07-20T00:00:00.000Z',
      replyCount: 0
    };
    const newTopic = {
      ...oldTopic,
      source: 'v2ex' as const,
      id: 'new-epoch',
      title: '新世代公开主题',
      url: 'https://www.v2ex.com/t/new-epoch'
    };
    const dirtyPublicTopic = {
      ...newTopic,
      id: 'dirty-public',
      title: '待对账期间刷新的公开主题',
      url: 'https://www.v2ex.com/t/dirty-public'
    };
    const unchangedManagedTopic = {
      ...newTopic,
      source: 'linuxdo' as const,
      id: 'unchanged-managed',
      title: '未变化来源主题',
      url: 'https://linux.do/t/unchanged-managed'
    };
    const dirtyRead = Promise.withResolvers<{
      items: (typeof oldTopic | typeof dirtyPublicTopic | typeof unchangedManagedTopic)[];
      errors: SourceErrors;
      hasMore: false;
      nextPage: null;
    }>();
    const newEpochRead = Promise.withResolvers<{
      items: (typeof newTopic)[];
      errors: Record<string, never>;
      hasMore: false;
      nextPage: null;
    }>();
    let readCount = 0;
    const readGateway = {
      getCategories: jest.fn(async () => ({ items: [], errors: {} })),
      getFeed: jest.fn(async () => {
        readCount += 1;
        if (readCount === 1) {
          return { items: [oldTopic], errors: {}, hasMore: false, nextPage: null };
        }
        return readCount === 2 ? dirtyRead.promise : newEpochRead.promise;
      })
    } as unknown as ReadGateway;
    let identityBarriers: SessionSource[] = [];
    let sessionEpochs = initialForumSessionEpochs;
    const notify = jest.fn();
    const hook = await renderHook(() => {
      const controller = useFeedRuntime({
        identityBarriers,
        sessionEpochs,
        linuxDoVerificationActive: false,
        notify,
        readerData: createEmptyReaderData(),
        readerDataLoaded: true,
        active: true,
        showLinuxDoVerification: jest.fn(),
        showNodeSeekVerification: jest.fn(),
        showYaohuoLogin: jest.fn(),
        readGateway
      });
      return controller;
    });

    await waitFor(() => expect(hook.result.current.activeFeedState.items).toEqual([oldTopic]));

    identityBarriers = ['nodeseek'];
    await hook.rerender({});
    await waitFor(() => expect(readGateway.getFeed).toHaveBeenCalledTimes(2));
    expect(hook.result.current.activeFeedState.items).toEqual([]);

    await act(async () => {
      dirtyRead.resolve({
        items: [dirtyPublicTopic, unchangedManagedTopic],
        errors: {
          nodeseek: { kind: 'ordinary', message: 'removed-source-error' },
          linuxdo: { kind: 'ordinary', message: 'retained-source-error' }
        },
        hasMore: false,
        nextPage: null
      });
      await dirtyRead.promise;
    });
    await waitFor(() => {
      expect(hook.result.current.activeFeedState.items).toEqual([dirtyPublicTopic, unchangedManagedTopic]);
    });
    await waitFor(() => expect(notify.mock.calls.flat().join(' ')).toContain('retained-source-error'));
    notify.mockClear();

    await act(async () => {
      resetForumSourceQueries('nodeseek', appQueryClient);
      sessionEpochs = { ...sessionEpochs, nodeseek: sessionEpochs.nodeseek + 1 };
      identityBarriers = [];
      await hook.rerender({});
      await Promise.resolve();
    });

    await waitFor(() => expect(readGateway.getFeed).toHaveBeenCalledTimes(3));
    expect(hook.result.current.activeFeedState.items).toEqual([dirtyPublicTopic, unchangedManagedTopic]);
    expect(notify).not.toHaveBeenCalled();

    await act(async () => {
      newEpochRead.resolve({ items: [newTopic], errors: {}, hasMore: false, nextPage: null });
      await newEpochRead.promise;
    });
    await waitFor(() => expect(hook.result.current.activeFeedState.items).toEqual([newTopic]));
  });

  it('keeps public aggregate pages while dropping a changed private source', async () => {
    const changedTopic = {
      source: 'nodeseek' as const,
      id: 'direct-epoch-private',
      title: '旧账号主题',
      author: 'alice',
      url: 'https://www.nodeseek.com/post-direct-epoch-private-1',
      createdAt: '2026-07-20T00:00:00.000Z',
      replyCount: 0
    };
    const firstSafeTopic = {
      ...changedTopic,
      source: 'v2ex' as const,
      id: 'direct-epoch-safe-first',
      title: '第一页公开主题',
      url: 'https://www.v2ex.com/t/direct-epoch-safe-first'
    };
    const secondSafeTopic = {
      ...firstSafeTopic,
      id: 'direct-epoch-safe-second',
      title: '第二页公开主题',
      url: 'https://www.v2ex.com/t/direct-epoch-safe-second'
    };
    const newEpochFirstRead = Promise.withResolvers<{
      items: (typeof firstSafeTopic)[];
      errors: Record<string, never>;
      hasMore: true;
      nextCursor: string;
      nextPage: 2;
    }>();
    const newEpochSecondRead = Promise.withResolvers<{
      items: (typeof secondSafeTopic)[];
      errors: Record<string, never>;
      hasMore: false;
      nextPage: null;
    }>();
    const canceledRefreshRead = Promise.withResolvers<{
      items: (typeof firstSafeTopic)[];
      errors: Record<string, never>;
      hasMore: true;
      nextCursor: string;
      nextPage: 2;
    }>();
    let phase: 'initial' | 'changed-epoch' = 'initial';
    let changedEpochFirstPageReads = 0;
    let sessionEpochs = initialForumSessionEpochs;
    let active = true;
    const canceledRefreshSignals: AbortSignal[] = [];
    const getFeed = jest.fn(async ({ page = 1, signal }: { page?: number; cursor?: string; signal: AbortSignal }) => {
      if (phase === 'initial') {
        return page === 1
          ? {
              items: [changedTopic, firstSafeTopic],
              errors: {},
              hasMore: true as const,
              nextCursor: 'direct-old-cursor',
              nextPage: 2 as const
            }
          : { items: [secondSafeTopic], errors: {}, hasMore: false as const, nextPage: null };
      }
      if (page !== 1) {
        return newEpochSecondRead.promise;
      }
      changedEpochFirstPageReads += 1;
      if (changedEpochFirstPageReads === 2) {
        canceledRefreshSignals.push(signal);
        return canceledRefreshRead.promise;
      }
      if (changedEpochFirstPageReads === 3) {
        throw new Error('manual refresh failed');
      }
      return newEpochFirstRead.promise;
    });
    const readGateway = {
      getCategories: jest.fn(async () => ({ items: [], errors: {} })),
      getFeed
    } as unknown as ReadGateway;
    const notify = jest.fn();
    let settleCanceledRefreshInLayout = false;
    const hook = await renderHook(() => {
      const controller = useFeedRuntime({
        sessionEpochs,
        linuxDoVerificationActive: false,
        notify,
        readerData: createEmptyReaderData(),
        readerDataLoaded: true,
        active,
        showLinuxDoVerification: jest.fn(),
        showNodeSeekVerification: jest.fn(),
        showYaohuoLogin: jest.fn(),
        readGateway
      });
      useLayoutEffect(() => {
        if (!settleCanceledRefreshInLayout || active) {
          return;
        }
        settleCanceledRefreshInLayout = false;
        canceledRefreshRead.resolve({
          items: [firstSafeTopic],
          errors: {},
          hasMore: true,
          nextCursor: 'direct-new-cursor',
          nextPage: 2
        });
      }, [active]);
      return controller;
    });

    await waitFor(() => expect(hook.result.current.activeFeedState.items).toEqual([changedTopic, firstSafeTopic]));
    await act(async () => {
      await hook.result.current.loadFeed();
    });
    await waitFor(() =>
      expect(hook.result.current.activeFeedState.items).toEqual([changedTopic, firstSafeTopic, secondSafeTopic])
    );

    phase = 'changed-epoch';
    sessionEpochs = { ...sessionEpochs, nodeseek: sessionEpochs.nodeseek + 1 };
    const changedEpochCallStart = getFeed.mock.calls.length;
    await act(async () => {
      resetForumSourceQueries('nodeseek', appQueryClient);
      await hook.rerender({});
      await Promise.resolve();
    });
    await waitFor(() => expect(getFeed.mock.calls.length).toBeGreaterThan(changedEpochCallStart));
    expect(hook.result.current.activeFeedState.items).toEqual([firstSafeTopic, secondSafeTopic]);

    await act(async () => {
      newEpochFirstRead.resolve({
        items: [firstSafeTopic],
        errors: {},
        hasMore: true,
        nextCursor: 'direct-new-cursor',
        nextPage: 2
      });
      await newEpochFirstRead.promise;
    });
    await waitFor(() => expect(hook.result.current.activeFeedState.hasMore).toBe(true));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      await hook.rerender({});
      await Promise.resolve();
    });
    expect(hook.result.current.activeFeedState.items).toEqual([firstSafeTopic]);

    notify.mockClear();
    let canceledRefresh: Promise<void> | undefined;
    await act(async () => {
      canceledRefresh = hook.result.current.refreshFeed();
      await Promise.resolve();
    });
    await waitFor(() => expect(canceledRefreshSignals).toHaveLength(1));
    settleCanceledRefreshInLayout = true;
    active = false;
    await hook.rerender({});
    await act(async () => {
      await canceledRefreshRead.promise;
      await canceledRefresh;
    });
    expect(hook.result.current.activeFeedState.refreshing).toBe(false);
    expect(notify).not.toHaveBeenCalled();
    active = true;
    await hook.rerender({});
    expect(hook.result.current.activeFeedState.items).toEqual([firstSafeTopic]);

    await act(async () => {
      await hook.result.current.refreshFeed();
    });
    expect(hook.result.current.activeFeedState.items).toEqual([firstSafeTopic]);
    await act(async () => {
      await hook.result.current.refreshFeed();
    });
    await waitFor(() => expect(hook.result.current.activeFeedState.items).toEqual([firstSafeTopic]));

    let loadMore: Promise<unknown> | undefined;
    await act(async () => {
      loadMore = hook.result.current.loadFeed();
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(getFeed.mock.calls.slice(changedEpochCallStart)).toContainEqual([
        expect.objectContaining({ cursor: 'direct-new-cursor', page: 2 }),
        expect.any(Object)
      ])
    );
    expect(
      getFeed.mock.calls.slice(changedEpochCallStart).some(([request]) => request.cursor === 'direct-old-cursor')
    ).toBe(false);
    await act(async () => {
      newEpochSecondRead.resolve({
        items: [secondSafeTopic],
        errors: {},
        hasMore: false,
        nextPage: null
      });
      await newEpochSecondRead.promise;
      await loadMore;
    });
    await waitFor(() => expect(hook.result.current.activeFeedState.items).toEqual([firstSafeTopic, secondSafeTopic]));
  });

  it('removes authenticated aggregate pages when sources enter public plans', async () => {
    const changedTopic = {
      source: 'nodeseek' as const,
      id: 'changed-pending-source',
      title: '即将换号的来源',
      author: 'alice',
      url: 'https://www.nodeseek.com/post-changed-pending-source-1',
      createdAt: '2026-07-20T00:00:00.000Z',
      replyCount: 0
    };
    const retainedTopic = {
      ...changedTopic,
      source: 'linuxdo' as const,
      id: 'retained-pending-source',
      title: '仍在对账的未变化来源',
      url: 'https://linux.do/t/retained-pending-source'
    };
    const safeTopic = {
      ...changedTopic,
      source: 'v2ex' as const,
      id: 'safe-source',
      title: '安全来源',
      url: 'https://www.v2ex.com/t/safe-source'
    };
    const secondSafeTopic = {
      ...safeTopic,
      id: 'safe-source-page-two',
      title: '第二页安全来源',
      url: 'https://www.v2ex.com/t/safe-source-page-two'
    };
    const barrierRead = Promise.withResolvers<{
      items: (typeof safeTopic)[];
      errors: Record<string, never>;
      hasMore: false;
      nextPage: null;
    }>();
    const changedEpochFirstRead = Promise.withResolvers<{
      items: (typeof safeTopic)[];
      errors: Record<string, never>;
      hasMore: true;
      nextCursor: string;
      nextPage: 2;
    }>();
    const changedEpochSecondRead = Promise.withResolvers<{
      items: (typeof secondSafeTopic)[];
      errors: Record<string, never>;
      hasMore: false;
      nextPage: null;
    }>();
    let phase: 'initial' | 'barrier' | 'changed-epoch' = 'initial';
    let identityBarriers: SessionSource[] = [];
    let sessionEpochs = initialForumSessionEpochs;
    const getFeed = jest.fn(async ({ page = 1 }: { page?: number; cursor?: string }) => {
      if (phase === 'initial') {
        return page === 1
          ? {
              items: [changedTopic, retainedTopic, safeTopic],
              errors: {},
              hasMore: true as const,
              nextCursor: 'old-account-cursor',
              nextPage: 2 as const
            }
          : { items: [secondSafeTopic], errors: {}, hasMore: false as const, nextPage: null };
      }
      if (phase === 'barrier') {
        return barrierRead.promise;
      }
      return page === 1 ? changedEpochFirstRead.promise : changedEpochSecondRead.promise;
    });
    const readGateway = {
      getCategories: jest.fn(async () => ({ items: [], errors: {} })),
      getFeed
    } as unknown as ReadGateway;
    const hook = await renderHook(() =>
      useFeedRuntime({
        identityBarriers,
        sessionEpochs,
        linuxDoVerificationActive: false,
        notify: jest.fn(),
        readerData: createEmptyReaderData(),
        readerDataLoaded: true,
        active: true,
        showLinuxDoVerification: jest.fn(),
        showNodeSeekVerification: jest.fn(),
        showYaohuoLogin: jest.fn(),
        readGateway
      })
    );

    await waitFor(() =>
      expect(hook.result.current.activeFeedState.items).toEqual([changedTopic, retainedTopic, safeTopic])
    );
    await act(async () => {
      await hook.result.current.loadFeed();
    });
    await waitFor(() =>
      expect(hook.result.current.activeFeedState.items).toEqual([
        changedTopic,
        retainedTopic,
        safeTopic,
        secondSafeTopic
      ])
    );

    phase = 'barrier';
    identityBarriers = ['nodeseek', 'linuxdo'];
    await hook.rerender({});
    await waitFor(() => expect(readGateway.getFeed).toHaveBeenCalledTimes(3));
    await act(async () => {
      barrierRead.resolve({ items: [safeTopic], errors: {}, hasMore: false, nextPage: null });
      await barrierRead.promise;
    });
    await waitFor(() => expect(hook.result.current.activeFeedState.items).toEqual([safeTopic]));

    phase = 'changed-epoch';
    sessionEpochs = { ...sessionEpochs, nodeseek: sessionEpochs.nodeseek + 1 };
    identityBarriers = ['linuxdo'];
    const changedEpochCallStart = getFeed.mock.calls.length;
    await act(async () => {
      resetForumSourceQueries('nodeseek', appQueryClient);
      await hook.rerender({});
      await Promise.resolve();
    });
    await waitFor(() => expect(getFeed.mock.calls.length).toBeGreaterThan(changedEpochCallStart));
    expect(hook.result.current.activeFeedState.items).toEqual([safeTopic]);

    await act(async () => {
      changedEpochFirstRead.resolve({
        items: [safeTopic],
        errors: {},
        hasMore: true,
        nextCursor: 'new-account-cursor',
        nextPage: 2
      });
      await changedEpochFirstRead.promise;
    });
    await waitFor(() => expect(hook.result.current.activeFeedState.hasMore).toBe(true));
    let changedEpochLoad: Promise<unknown> | undefined;
    await act(async () => {
      changedEpochLoad = hook.result.current.loadFeed();
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(getFeed.mock.calls.slice(changedEpochCallStart)).toContainEqual([
        expect.objectContaining({ cursor: 'new-account-cursor', page: 2 }),
        expect.any(Object)
      ])
    );
    expect(
      getFeed.mock.calls.slice(changedEpochCallStart).some(([request]) => request.cursor === 'old-account-cursor')
    ).toBe(false);
    expect(hook.result.current.activeFeedState.items).toEqual([safeTopic]);

    await act(async () => {
      changedEpochSecondRead.resolve({
        items: [secondSafeTopic],
        errors: {},
        hasMore: false,
        nextPage: null
      });
      await changedEpochSecondRead.promise;
      await changedEpochLoad;
    });
    await waitFor(() => expect(hook.result.current.activeFeedState.items).toEqual([safeTopic, secondSafeTopic]));
  });

  it('keeps only public aggregate pages while an authenticated plan is unavailable', async () => {
    const firstPage = [
      {
        source: 'nodeseek' as const,
        id: 'barrier-private-first',
        title: '第一页先出现的待对账主题',
        author: 'bob',
        url: 'https://www.nodeseek.com/post-barrier-private-first-1',
        createdAt: '2026-07-19T00:00:00.000Z',
        lastReplyAt: '2026-07-19T00:00:00.000Z',
        replyCount: 0
      },
      {
        source: 'v2ex' as const,
        id: 'barrier-public-second',
        title: '第一页公开主题',
        author: 'alice',
        url: 'https://www.v2ex.com/t/barrier-public-second',
        createdAt: '2026-07-20T00:00:00.000Z',
        lastReplyAt: '2026-07-20T00:00:00.000Z',
        replyCount: 0
      }
    ];
    const secondPageTopic = {
      source: 'nodeseek' as const,
      id: 'barrier-private-third',
      title: '第二页高活跃待对账主题',
      author: 'carol',
      url: 'https://www.nodeseek.com/post-barrier-private-third-1',
      createdAt: '2026-07-18T00:00:00.000Z',
      lastReplyAt: '2026-07-27T00:00:00.000Z',
      replyCount: 0
    };
    const secondPageSafeTopic = {
      ...secondPageTopic,
      source: 'v2ex' as const,
      id: 'barrier-public-third',
      title: '第二页公开主题',
      url: 'https://www.v2ex.com/t/barrier-public-third'
    };
    const barrierRead = Promise.withResolvers<{
      items: (typeof firstPage)[number][];
      errors: Record<string, never>;
      hasMore: false;
      nextPage: null;
    }>();
    const releaseFirstRead = Promise.withResolvers<{
      items: (typeof firstPage)[number][];
      errors: Record<string, never>;
      hasMore: true;
      nextPage: 2;
    }>();
    const releaseSecondRead = Promise.withResolvers<{
      items: (typeof secondPageSafeTopic | typeof secondPageTopic)[];
      errors: Record<string, never>;
      hasMore: false;
      nextPage: null;
    }>();
    let identityBarriers: SessionSource[] = [];
    let sessionEpochs = initialForumSessionEpochs;
    let barrierCycleStarted = false;
    const readGateway = {
      getCategories: jest.fn(async () => ({ items: [], errors: {} })),
      getFeed: jest.fn(async ({ page = 1 }: { page?: number }) => {
        if (identityBarriers.length) {
          barrierCycleStarted = true;
          return barrierRead.promise;
        }
        if (barrierCycleStarted) {
          return page === 1 ? releaseFirstRead.promise : releaseSecondRead.promise;
        }
        return page === 1
          ? { items: firstPage, errors: {}, hasMore: true, nextPage: 2 }
          : { items: [secondPageSafeTopic, secondPageTopic], errors: {}, hasMore: false, nextPage: null };
      })
    } as unknown as ReadGateway;
    const hook = await renderHook(() =>
      useFeedRuntime({
        identityBarriers,
        sessionEpochs,
        linuxDoVerificationActive: false,
        notify: jest.fn(),
        readerData: createEmptyReaderData(),
        readerDataLoaded: true,
        active: true,
        showLinuxDoVerification: jest.fn(),
        showNodeSeekVerification: jest.fn(),
        showYaohuoLogin: jest.fn(),
        readGateway
      })
    );
    const loadedKeys = [...firstPage, secondPageSafeTopic, secondPageTopic].map(topicKey);

    await waitFor(() =>
      expect(hook.result.current.activeFeedState.items.map(topicKey)).toEqual(firstPage.map(topicKey))
    );
    await act(async () => {
      await hook.result.current.loadFeed();
    });
    await waitFor(() => expect(hook.result.current.activeFeedState.items.map(topicKey)).toEqual(loadedKeys));
    identityBarriers = ['nodeseek'];
    await hook.rerender({});
    await waitFor(() => expect(readGateway.getFeed).toHaveBeenCalledTimes(3));
    expect(hook.result.current.activeFeedState.items.map(topicKey)).toEqual(
      [firstPage[1], secondPageSafeTopic].map(topicKey)
    );

    await act(async () => {
      barrierRead.resolve({ items: [firstPage[1]], errors: {}, hasMore: false, nextPage: null });
      await barrierRead.promise;
    });
    await waitFor(() => expect(hook.result.current.activeFeedState.refreshing).toBe(false));
    await waitFor(() =>
      expect(hook.result.current.activeFeedState.items.map(topicKey)).toEqual([topicKey(firstPage[1])])
    );

    identityBarriers = [];
    sessionEpochs = { ...sessionEpochs, nodeseek: sessionEpochs.nodeseek + 1 };
    await hook.rerender({});
    await waitFor(() => expect(readGateway.getFeed).toHaveBeenCalledTimes(4));
    expect(hook.result.current.activeFeedState.items.map(topicKey)).toEqual([topicKey(firstPage[1])]);

    await act(async () => {
      releaseFirstRead.resolve({
        items: firstPage,
        errors: {},
        hasMore: true,
        nextPage: 2
      });
      await releaseFirstRead.promise;
    });
    await waitFor(() => expect(hook.result.current.activeFeedState.hasMore).toBe(true));
    let releasedLoad: Promise<unknown> | undefined;
    await act(async () => {
      releasedLoad = hook.result.current.loadFeed();
      await Promise.resolve();
    });
    await waitFor(() => expect(readGateway.getFeed).toHaveBeenCalledTimes(5));
    expect(hook.result.current.activeFeedState.items.map(topicKey)).toEqual(firstPage.map(topicKey));

    await act(async () => {
      releaseSecondRead.resolve({
        items: [secondPageSafeTopic, secondPageTopic],
        errors: {},
        hasMore: false,
        nextPage: null
      });
      await releaseSecondRead.promise;
      await releasedLoad;
    });
    await waitFor(() => expect(hook.result.current.activeFeedState.items.map(topicKey)).toEqual(loadedKeys));
  });

  it('keeps a pending public single-source Feed available', async () => {
    const getFeed = jest.fn(
      async (_options: Parameters<ReadGateway['getFeed']>[0], _context?: Parameters<ReadGateway['getFeed']>[1]) => ({
        items: [],
        errors: {},
        hasMore: false,
        nextPage: null
      })
    );
    const readGateway = {
      getCategories: jest.fn(async () => ({ items: [], errors: {} })),
      getFeed
    } as unknown as ReadGateway;
    const hook = await renderHook(() =>
      useFeedRuntime({
        identityBarriers: ['nodeseek'],
        linuxDoVerificationActive: false,
        notify: jest.fn(),
        readerData: createEmptyReaderData(),
        readerDataLoaded: true,
        active: true,
        showLinuxDoVerification: jest.fn(),
        showNodeSeekVerification: jest.fn(),
        showYaohuoLogin: jest.fn(),
        readGateway
      })
    );
    await waitFor(() =>
      expect(getFeed).toHaveBeenCalledWith(expect.objectContaining({ source: 'all' }), expect.any(Object))
    );

    await act(async () => {
      hook.result.current.changeFeedSource('nodeseek');
      await Promise.resolve();
    });
    await act(async () => {
      await hook.result.current.refreshFeed();
    });

    expect(getFeed.mock.calls.some(([request]) => request.source === 'nodeseek')).toBe(true);
    expect(getFeed.mock.calls.at(-1)?.[1]).toMatchObject({ plan: { cacheScope: 'public:omit' } });
    await waitFor(() => expect(hook.result.current.feedBusy).toBe(false));
    expect(hook.result.current.feedBusy).toBe(false);
    expect(hook.result.current.feedOutcomeKind).toBe('empty');
  });

  it('preserves the loaded feed page while verification resumes pagination', async () => {
    const firstTopic = {
      source: 'linuxdo' as const,
      id: 'first',
      title: '第一页主题',
      author: 'alice',
      url: 'https://linux.do/t/first',
      createdAt: '2026-07-20T00:00:00.000Z',
      replyCount: 0
    };
    const secondTopic = {
      ...firstTopic,
      id: 'second',
      title: '第二页主题',
      url: 'https://linux.do/t/second'
    };
    let pageTwoAttempts = 0;
    const readGateway = {
      getCategories: jest.fn(async () => ({ items: [], errors: {} })),
      getFeed: jest.fn(async ({ source, page = 1 }: { source: string; page?: number }) => {
        if (source !== 'linuxdo') {
          return { items: [], errors: {}, hasMore: false, nextPage: null };
        }
        if (page === 1) {
          return { items: [firstTopic], errors: {}, hasMore: true, nextPage: 2, nextCursor: 'page-2' };
        }
        pageTwoAttempts += 1;
        return pageTwoAttempts === 1
          ? {
              items: [],
              errors: {
                linuxdo: {
                  kind: 'verification-required' as const,
                  message: 'linux.do 需要验证',
                  verificationRequired: true
                }
              },
              hasMore: false,
              nextPage: null
            }
          : { items: [secondTopic], errors: {}, hasMore: false, nextPage: null };
      })
    } as unknown as ReadGateway;
    const readerData = createEmptyReaderData();
    const notify = jest.fn();
    const showLinuxDoVerification = jest.fn();
    const showNodeSeekVerification = jest.fn();
    const showYaohuoLogin = jest.fn();
    const hook = await renderHook(() =>
      useFeedRuntime({
        linuxDoVerificationActive: false,
        notify,
        readerData,
        readerDataLoaded: true,
        active: true,
        showLinuxDoVerification,
        showNodeSeekVerification,
        showYaohuoLogin,
        readGateway
      })
    );

    await act(async () => hook.result.current.changeFeedSource('linuxdo'));
    await waitFor(() => expect(hook.result.current.activeFeedState.items).toEqual([firstTopic]));
    await act(async () => {
      await hook.result.current.loadFeed();
    });

    await waitFor(() => expect(showLinuxDoVerification).toHaveBeenCalledTimes(1));
    const recovery = showLinuxDoVerification.mock.calls[0]?.[1] as ReadRecovery;
    expect(recovery).toBeDefined();

    expect(hook.result.current.activeFeedState).toMatchObject({
      items: [firstTopic],
      hasMore: true,
      nextCursor: 'page-2',
      loadingMore: false
    });

    await act(async () => {
      await expect(recovery.resume()).resolves.toBe('completed');
    });

    expect(pageTwoAttempts).toBe(2);
    await waitFor(() => expect(hook.result.current.activeFeedState.items).toEqual([firstTopic, secondTopic]));
    expect(showLinuxDoVerification).toHaveBeenCalledTimes(1);
  });

  it('reports an ordinary feed recovery failure instead of another verification result', async () => {
    let linuxAttempts = 0;
    const readGateway = {
      getCategories: jest.fn(async () => ({ items: [], errors: {} })),
      getFeed: jest.fn(async ({ source }: { source: string }) => {
        if (source !== 'linuxdo') {
          return { items: [], errors: {}, hasMore: false, nextPage: null };
        }
        linuxAttempts += 1;
        if (linuxAttempts <= 2) {
          return {
            items: [],
            errors: {
              linuxdo: {
                kind: 'verification-required' as const,
                message: 'linux.do 需要验证',
                verificationRequired: true
              }
            },
            hasMore: false,
            nextPage: null
          };
        }
        throw new Error('恢复后网络失败');
      })
    } as unknown as ReadGateway;
    const showLinuxDoVerification = jest.fn();
    const hook = await renderHook(() =>
      useFeedRuntime({
        linuxDoVerificationActive: false,
        notify: jest.fn(),
        readerData: createEmptyReaderData(),
        readerDataLoaded: true,
        active: true,
        showLinuxDoVerification,
        showNodeSeekVerification: jest.fn(),
        showYaohuoLogin: jest.fn(),
        readGateway
      })
    );

    await act(async () => hook.result.current.changeFeedSource('linuxdo'));
    await waitFor(() => expect(showLinuxDoVerification).toHaveBeenCalledTimes(1));
    const recovery = showLinuxDoVerification.mock.calls[0]?.[1];

    await act(async () => {
      await expect(recovery?.resume()).resolves.toBe('verification-required');
    });
    expect(showLinuxDoVerification).toHaveBeenCalledTimes(1);
    await act(async () => {
      await expect(recovery?.resume()).resolves.toBe('failed');
    });
    expect(showLinuxDoVerification).toHaveBeenCalledTimes(1);
    expect(linuxAttempts).toBe(3);
  });

  it('resumes aggregate verification without changing or recursively reopening the Feed', async () => {
    const v2exTopic = {
      source: 'v2ex' as const,
      id: 'aggregate-v2ex',
      title: '其他来源先正常显示',
      author: 'alice',
      url: 'https://www.v2ex.com/t/aggregate-v2ex',
      createdAt: '2026-08-17T00:00:00.000Z',
      replyCount: 0
    };
    const linuxDoTopic = {
      ...v2exTopic,
      source: 'linuxdo' as const,
      id: 'aggregate-linuxdo',
      title: '验证后恢复的主题',
      url: 'https://linux.do/t/aggregate-linuxdo'
    };
    let attempts = 0;
    const getFeed = jest.fn(
      async ({ source }: Parameters<ReadGateway['getFeed']>[0], _context?: Parameters<ReadGateway['getFeed']>[1]) => {
        expect(source).toBe('all');
        attempts += 1;
        return attempts <= 2
          ? {
              items: [v2exTopic],
              errors: {
                linuxdo: {
                  kind: 'verification-required' as const,
                  message: 'linux.do 需要验证',
                  verificationRequired: true
                }
              },
              hasMore: false,
              nextPage: null
            }
          : { items: [v2exTopic, linuxDoTopic], errors: {}, hasMore: false, nextPage: null };
      }
    );
    const notify = jest.fn();
    const showLinuxDoVerification = jest.fn<void, [message?: string, recovery?: ReadRecovery]>();
    const hook = await renderHook(() =>
      useFeedRuntime({
        linuxDoVerificationActive: false,
        notify,
        readerData: createEmptyReaderData(),
        readerDataLoaded: true,
        active: true,
        showLinuxDoVerification,
        showNodeSeekVerification: jest.fn(),
        showYaohuoLogin: jest.fn(),
        readGateway: {
          getCategories: jest.fn(async () => ({ items: [], errors: {} })),
          getFeed
        } as unknown as ReadGateway
      })
    );

    await waitFor(() => expect(hook.result.current.activeFeedState.items).toEqual([v2exTopic]));
    expect(hook.result.current).toMatchObject({ feedSource: 'all', feedOutcomeKind: 'partial' });
    expect([!!hook.result.current.verifyLinuxDoFeed, notify.mock.calls.length]).toEqual([true, 0]);
    await waitFor(() => expect(showLinuxDoVerification).toHaveBeenCalledTimes(1));
    const autoRecovery = showLinuxDoVerification.mock.calls[0]?.[1] as ReadRecovery;
    expect([autoRecovery.explicit, autoRecovery.isCurrent?.(), Boolean(autoRecovery.dismissalGroup)]).toEqual([
      undefined,
      true,
      true
    ]);
    await act(async () => hook.result.current.verifyLinuxDoFeed?.());
    expect([hook.result.current.feedSource, showLinuxDoVerification.mock.calls.length]).toEqual(['all', 2]);
    const recovery = showLinuxDoVerification.mock.calls[1]?.[1] as ReadRecovery;
    expect([recovery.explicit, recovery.isCurrent?.(), recovery.dismissalGroup]).toEqual([
      true,
      true,
      autoRecovery.dismissalGroup
    ]);
    const initialReadPlanScopes = getFeed.mock.calls[0]?.[1]?.plan;

    await act(async () => {
      await expect(recovery.resume()).resolves.toBe('verification-required');
    });
    expect(hook.result.current.activeFeedState.items).toEqual([v2exTopic]);
    expect([hook.result.current.feedSource, Boolean(hook.result.current.verifyLinuxDoFeed)]).toEqual(['all', true]);
    expect(showLinuxDoVerification).toHaveBeenCalledTimes(2);

    await act(async () => {
      await expect(recovery.resume()).resolves.toBe('completed');
    });

    await waitFor(() => expect(hook.result.current.activeFeedState.items).toEqual([v2exTopic, linuxDoTopic]));
    expect(hook.result.current).toMatchObject({ feedSource: 'all', feedOutcomeKind: 'data' });
    expect(hook.result.current.verifyLinuxDoFeed).toBeUndefined();
    expect(getFeed).toHaveBeenCalledTimes(3);
    expect(getFeed.mock.calls.slice(1).map((call) => call[1]?.plan)).toEqual([
      initialReadPlanScopes,
      initialReadPlanScopes
    ]);
    expect(showLinuxDoVerification).toHaveBeenCalledTimes(2);
    await act(async () => expect(await recovery.resume()).toBe('stale'));
    expect(getFeed).toHaveBeenCalledTimes(3);
  });

  it('preserves loaded pages on a failed first-page refresh and replaces them on recovery', async () => {
    const firstTopic = {
      source: 'linuxdo' as const,
      id: 'first',
      title: '第一页主题',
      author: 'alice',
      url: 'https://linux.do/t/first',
      createdAt: '2026-07-20T00:00:00.000Z',
      replyCount: 0
    };
    const secondTopic = { ...firstTopic, id: 'second', title: '第二页主题', url: 'https://linux.do/t/second' };
    let requestCount = 0;
    const getFeed = jest.fn(async ({ source, page = 1 }: { source: string; page?: number }) => {
      if (source !== 'linuxdo') return { items: [], errors: {}, hasMore: false, nextPage: null };
      requestCount += 1;
      if (requestCount === 3) {
        return {
          items: [],
          errors: {
            linuxdo: {
              kind: 'verification-required' as const,
              message: '刷新第一页需要验证',
              verificationRequired: true
            }
          },
          hasMore: true,
          nextPage: 3
        };
      }
      if (page === 1) return { items: [firstTopic], errors: {}, hasMore: true, nextPage: 2 };
      if (page === 2) return { items: [secondTopic], errors: {}, hasMore: true, nextPage: 3 };
      return {
        items: [{ ...secondTopic, id: 'third', title: '不应跳到第三页' }],
        errors: {},
        hasMore: false,
        nextPage: null
      };
    });
    const readGateway = {
      getCategories: jest.fn(async () => ({ items: [], errors: {} })),
      getFeed
    } as unknown as ReadGateway;
    const showLinuxDoVerification = jest.fn();
    const hook = await renderHook(() =>
      useFeedRuntime({
        linuxDoVerificationActive: false,
        notify: jest.fn(),
        readerData: createEmptyReaderData(),
        readerDataLoaded: true,
        active: true,
        showLinuxDoVerification,
        showNodeSeekVerification: jest.fn(),
        showYaohuoLogin: jest.fn(),
        readGateway
      })
    );

    await act(async () => hook.result.current.changeFeedSource('linuxdo'));
    await waitFor(() => expect(hook.result.current.activeFeedState.items).toEqual([firstTopic]));
    await act(async () => {
      await hook.result.current.loadFeed();
    });
    await waitFor(() => expect(hook.result.current.activeFeedState.items).toEqual([firstTopic, secondTopic]));
    await act(async () => {
      await hook.result.current.refreshFeed();
    });
    await waitFor(() => expect(showLinuxDoVerification).toHaveBeenCalledTimes(1));
    const recovery = showLinuxDoVerification.mock.calls[0]?.[1] as ReadRecovery;
    expect(hook.result.current.activeFeedState.items).toEqual([firstTopic, secondTopic]);

    await act(async () => {
      await expect(recovery.resume()).resolves.toBe('completed');
    });

    expect(
      getFeed.mock.calls.filter(([request]) => request.source === 'linuxdo').map(([request]) => request.page || 1)
    ).toEqual([1, 2, 1, 1]);
    await waitFor(() => expect(hook.result.current.activeFeedState.items).toEqual([firstTopic]));
    await act(async () => {
      await hook.result.current.loadFeed();
    });
    await waitFor(() => expect(hook.result.current.activeFeedState.items).toEqual([firstTopic, secondTopic]));
  });

  it.each(['all', 'nodeseek'] as const)(
    'keeps loaded topics as a prefix when %s loads another page',
    async (feedSource) => {
      const firstSource = feedSource === 'all' ? ('v2ex' as const) : ('nodeseek' as const);
      const secondSource = feedSource === 'all' ? ('linuxdo' as const) : ('nodeseek' as const);
      const firstPage = [
        {
          source: firstSource,
          id: `${feedSource}-first`,
          title: '第一页首个主题',
          author: 'alice',
          url: `https://example.com/${feedSource}-first`,
          createdAt: '2026-07-20T00:00:00.000Z',
          lastReplyAt: '2026-07-20T00:00:00.000Z',
          replyCount: 0
        },
        {
          source: secondSource,
          id: `${feedSource}-second`,
          title: '第一页第二个主题',
          author: 'bob',
          url: `https://example.com/${feedSource}-second`,
          createdAt: '2026-07-19T00:00:00.000Z',
          lastReplyAt: '2026-07-19T00:00:00.000Z',
          replyCount: 0
        }
      ];
      const nextPageTopic = {
        source: firstSource,
        id: `${feedSource}-third`,
        title: '第二页高活跃主题',
        author: 'carol',
        url: `https://example.com/${feedSource}-third`,
        createdAt: '2026-07-18T00:00:00.000Z',
        lastReplyAt: '2026-07-27T00:00:00.000Z',
        replyCount: 0
      };
      const readGateway = {
        getCategories: jest.fn(async () => ({ items: [], errors: {} })),
        getFeed: jest.fn(async ({ source, page = 1 }: { source: string; page?: number }) => {
          if (source !== feedSource) {
            return { items: [], errors: {}, hasMore: false, nextPage: null };
          }
          return page === 1
            ? { items: firstPage, errors: {}, hasMore: true, nextPage: 2 }
            : { items: [nextPageTopic], errors: {}, hasMore: false, nextPage: null };
        })
      } as unknown as ReadGateway;
      const hook = await renderHook(() =>
        useFeedRuntime({
          linuxDoVerificationActive: false,
          notify: jest.fn(),
          readerData: createEmptyReaderData(),
          readerDataLoaded: true,
          active: true,
          showLinuxDoVerification: jest.fn(),
          showNodeSeekVerification: jest.fn(),
          showYaohuoLogin: jest.fn(),
          readGateway
        })
      );

      if (feedSource !== 'all') {
        await act(async () => hook.result.current.changeFeedSource(feedSource));
      }
      await waitFor(() =>
        expect(hook.result.current.activeFeedState.items.map(topicKey)).toEqual(firstPage.map(topicKey))
      );

      await act(async () => {
        await hook.result.current.loadFeed();
      });

      await waitFor(() =>
        expect(hook.result.current.activeFeedState.items.map(topicKey)).toEqual([
          ...firstPage.map(topicKey),
          topicKey(nextPageTopic)
        ])
      );
    }
  );

  it('reports a single-source category error instead of treating it as an empty category list', async () => {
    const readGateway = {
      getCategories: jest.fn(async ({ source }: { source: string }) =>
        source !== 'v2ex'
          ? { items: [], errors: {} }
          : { items: [], errors: { v2ex: { kind: 'ordinary' as const, message: '分类读取失败' } } }
      ),
      getFeed: jest.fn(async () => ({ items: [], errors: {}, hasMore: false, nextPage: null }))
    } as unknown as ReadGateway;
    const notify = jest.fn();
    const readerData = createEmptyReaderData();
    const showLinuxDoVerification = jest.fn();
    const showNodeSeekVerification = jest.fn();
    const showYaohuoLogin = jest.fn();
    const hook = await renderHook(() =>
      useFeedRuntime({
        linuxDoVerificationActive: false,
        notify,
        readerData,
        readerDataLoaded: true,
        active: true,
        showLinuxDoVerification,
        showNodeSeekVerification,
        showYaohuoLogin,
        readGateway
      })
    );

    await waitFor(() =>
      expect(readGateway.getCategories).toHaveBeenCalledWith(
        expect.objectContaining({ source: 'v2ex' }),
        expect.any(Object)
      )
    );
    await waitFor(() => expect(hook.result.current.feedBusy).toBe(false));
    expect(notify).not.toHaveBeenCalled();
    await act(async () => {
      hook.result.current.changeFeedSource('v2ex');
    });
    await waitFor(() =>
      expect(readGateway.getCategories).toHaveBeenCalledWith(
        expect.objectContaining({ source: 'v2ex' }),
        expect.any(Object)
      )
    );

    await waitFor(() => expect(notify).toHaveBeenCalledWith(expect.stringContaining('分类读取失败')));
  });

  it('preserves a single-source list when refresh returns a source error', async () => {
    const firstTopic = {
      source: 'v2ex' as const,
      id: 'first',
      title: '刷新前主题',
      author: 'alice',
      url: 'https://www.v2ex.com/t/first',
      createdAt: '2026-07-19T00:00:00.000Z',
      replyCount: 0
    };
    let v2exRequestCount = 0;
    const readGateway = {
      getCategories: jest.fn(async () => ({ items: [] })),
      getFeed: jest.fn(async ({ source }: { source: string }) => {
        if (source !== 'v2ex') {
          return { items: [], errors: {}, hasMore: false, nextPage: null };
        }
        v2exRequestCount += 1;
        return v2exRequestCount === 1
          ? { items: [firstTopic], errors: {}, hasMore: true, nextPage: 2, nextCursor: 'page-2' }
          : {
              items: [],
              errors: { v2ex: { kind: 'ordinary' as const, message: '刷新失败' } },
              hasMore: false,
              nextPage: null
            };
      })
    } as unknown as ReadGateway;
    const notify = jest.fn();
    const readerData = createEmptyReaderData();
    const showLinuxDoVerification = jest.fn();
    const showNodeSeekVerification = jest.fn();
    const showYaohuoLogin = jest.fn();
    const hook = await renderHook(() =>
      useFeedRuntime({
        linuxDoVerificationActive: false,
        notify,
        readerData,
        readerDataLoaded: true,
        active: true,
        showLinuxDoVerification,
        showNodeSeekVerification,
        showYaohuoLogin,
        readGateway
      })
    );

    await act(async () => {
      hook.result.current.changeFeedSource('v2ex');
    });
    await waitFor(() => expect(hook.result.current.activeFeedState.items).toEqual([firstTopic]));

    await act(async () => {
      await hook.result.current.refreshFeed();
    });

    expect(hook.result.current.activeFeedState.items).toEqual([firstTopic]);
    expect(hook.result.current.activeFeedState.nextCursor).toBe('page-2');
  });

  it.each(['source-error', 'parse-empty'] as const)(
    'does not append partial aggregate load-more results after %s',
    async (failure) => {
      const firstTopic = {
        source: 'v2ex' as const,
        id: 'first',
        title: '首屏主题',
        author: 'alice',
        url: 'https://www.v2ex.com/t/first',
        createdAt: '2026-07-19T00:00:00.000Z',
        replyCount: 0
      };
      const partialTopic = {
        ...firstTopic,
        source: 'linuxdo' as const,
        id: 'partial',
        title: '半页主题',
        url: 'https://linux.do/t/partial'
      };
      const partialPage = {
        items: [partialTopic],
        errors: failure === 'source-error' ? { yaohuo: { kind: 'ordinary' as const, message: 'HTTP 500' } } : {},
        hasMore: true,
        nextPage: 3,
        nextCursor: 'page-3'
      };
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
      const readGateway = {
        getCategories: jest.fn(async () => ({ items: [{ source: 'v2ex' as const, id: 'v2ex', name: 'V2EX' }] })),
        getFeed: jest.fn(async ({ page = 1 }: { page?: number }) =>
          page === 1
            ? { items: [firstTopic], errors: {}, hasMore: true, nextPage: 2, nextCursor: 'page-2' }
            : secondPage
        )
      } as unknown as ReadGateway;
      const readerData = createEmptyReaderData();
      const notify = jest.fn();
      const showLinuxDoVerification = jest.fn();
      const showNodeSeekVerification = jest.fn();
      const showYaohuoLogin = jest.fn();
      const hook = await renderHook(() =>
        useFeedRuntime({
          linuxDoVerificationActive: false,
          notify,
          readerData,
          readerDataLoaded: true,
          active: true,
          showLinuxDoVerification,
          showNodeSeekVerification,
          showYaohuoLogin,
          readGateway
        })
      );

      await waitFor(() => expect(hook.result.current.activeFeedState.items).toEqual([firstTopic]));
      await act(async () => {
        await hook.result.current.loadFeed();
      });

      expect(hook.result.current.activeFeedState.items).toEqual([firstTopic]);
      expect(hook.result.current.activeFeedState.nextCursor).toBe('page-2');
      await waitFor(() => expect(hook.result.current.activeFeedState.loadMoreFailureSignal).toBeGreaterThan(0));
    }
  );

  it.each(['linuxdo', 'all'] as const)(
    'applies topicUpdates to already-displayed %s feed rows by key without duplicating rows or consuming quota',
    async (mode) => {
      const enabledSources: Source[] = ['linuxdo'];
      const readerData = readerDataWithEnabledSources(enabledSources);
      const makeRow = (id: number, extra: Record<string, unknown> = {}) => ({
        id,
        slug: `topic-${id}`,
        title: `Topic ${id}`,
        created_at: new Date(Date.UTC(2026, 9, 10, 12, 0, 0) - id * 60_000).toISOString(),
        posts_count: 5,
        highest_post_number: 5,
        ...extra
      });
      const requestedPages: (string | null)[] = [];
      const fetcher = jest.fn(async (input: string) => {
        const url = new URL(input);
        if (url.pathname === '/filter.json' || !url.searchParams.has('order')) {
          return Response.json({ topic_list: { topics: [] } });
        }
        const pageParam = url.searchParams.get('page');
        requestedPages.push(pageParam);
        const upstreamPage = Number(pageParam || 0);
        if (upstreamPage === 0) {
          return Response.json({
            topic_list: {
              topics: Array.from({ length: 30 }, (_, index) => makeRow(index + 1)),
              more_topics_url: '/latest?order=created&page=1'
            }
          });
        }
        return Response.json({
          topic_list: {
            topics: [
              makeRow(1, { pinned: true, pinned_globally: true }),
              makeRow(2, { required_trust_level: 3 }),
              ...Array.from({ length: 30 }, (_, index) => makeRow(index + 31))
            ],
            more_topics_url: null
          }
        });
      });
      const gateway = createReadGateway({
        fetcher,
        anonymousFetcher: fetcher,
        getEnabledSources: () => enabledSources,
        linuxDoUserAgent: () => 'saved',
        nodeSeekUserAgent: () => 'saved',
        readSessionRuntimeSnapshot: (source) => ({
          source,
          sourceEnabled: true,
          authenticated: false,
          authSurfaceOpen: false,
          identityKey: `${source}:anonymous`,
          identityTrust: 'none',
          sessionEpoch: 0
        })
      });
      const hook = await renderHook(() =>
        useFeedController({
          active: true,
          enabledSources,
          enabledSourcesKey: canonicalEnabledSourcesKey(readerData.settings.contentSources),
          catalogCategories: [],
          linuxDoVerificationActive: false,
          notify: jest.fn(),
          readerData,
          readerDataLoaded: true,
          showLinuxDoVerification: jest.fn(),
          showNodeSeekVerification: jest.fn(),
          showYaohuoLogin: jest.fn(),
          readGateway: gateway
        })
      );
      try {
        if (mode === 'linuxdo') {
          await act(async () => hook.result.current.changeFeedSource('linuxdo'));
        }
        await waitFor(() => expect(hook.result.current.activeFeedState.items).toHaveLength(30));
        requestedPages.length = 0;

        await act(async () => {
          await hook.result.current.loadFeed();
        });
        await waitFor(() => expect(hook.result.current.activeFeedState.loadingMore).toBe(false));
        expect(requestedPages).toEqual(['1']);

        const items = hook.result.current.activeFeedState.items;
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
        await hook.unmount();
      }
    }
  );

  it('updates feed read-status filter and continue-reading position after stale unseen backfill and topicUpdates floor regression', async () => {
    const enabledSources: Source[] = ['linuxdo'];
    const readerData = readerDataWithEnabledSources(enabledSources);
    let scope: string | null = 'alice';
    let sessionEpochs = { ...initialForumSessionEpochs, linuxdo: 1 };
    const reading = createDiscourseReadingRuntime({
      queryClient: appQueryClient,
      scope: () => scope,
      send: async () => undefined
    });
    const observers = (account: string) =>
      appQueryClient
        .getQueryCache()
        .find({ queryKey: discourseReadingQueryKey(account), exact: true })
        ?.getObserversCount() ?? 0;
    const makeRow = (id: number, extra: Record<string, unknown> = {}) => ({
      id,
      slug: `topic-${id}`,
      title: `Topic ${id}`,
      created_at: new Date(Date.UTC(2026, 9, 10, 12, 0, 0) - id * 60_000).toISOString(),
      posts_count: 12,
      highest_post_number: 12,
      ...extra
    });
    const batchRequests: string[][] = [];
    const fetcher = jest.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/filter.json') {
        return Response.json({ topic_list: { topics: [] } });
      }
      const batchIds = url.searchParams.getAll('topic_ids[]');
      if (batchIds.length) {
        batchRequests.push(batchIds);
        return Response.json({
          topic_list: {
            topics: batchIds.map((id) => ({ id: Number(id), last_read_post_number: 7, highest_post_number: 12 }))
          }
        });
      }
      const upstreamPage = Number(url.searchParams.get('page') || 0);
      if (upstreamPage === 0) {
        return Response.json({
          topic_list: {
            topics: [
              makeRow(1, scope === 'alice' ? { last_read_post_number: 7 } : { unseen: true }),
              makeRow(2, { unseen: true, highest_post_number: 12 }),
              ...Array.from({ length: 28 }, (_, index) => makeRow(index + 3, { unseen: true, highest_post_number: 12 }))
            ],
            more_topics_url: '/latest?order=created&page=1'
          }
        });
      }
      return Response.json({
        topic_list: {
          topics: [
            makeRow(1, { last_read_post_number: 2, highest_post_number: 12 }),
            makeRow(2, { unseen: false, highest_post_number: 12 }),
            makeRow(31, { unseen: true, highest_post_number: 12 })
          ],
          more_topics_url: null
        }
      });
    });
    const gateway = createReadGateway({
      reading,
      fetcher,
      anonymousFetcher: fetcher,
      getEnabledSources: () => enabledSources,
      linuxDoUserAgent: () => 'saved',
      nodeSeekUserAgent: () => 'saved',
      readSessionRuntimeSnapshot: (source) => ({
        source,
        sourceEnabled: true,
        authenticated: Boolean(scope),
        authSurfaceOpen: false,
        identityKey: scope ?? `${source}:anonymous`,
        identityTrust: scope ? 'confirmed' : 'none',
        sessionEpoch: sessionEpochs[source]
      })
    });
    const hook = await renderHook(() =>
      useFeedController({
        active: true,
        enabledSources,
        enabledSourcesKey: canonicalEnabledSourcesKey(readerData.settings.contentSources),
        catalogCategories: [],
        sessionEpochs,
        linuxDoVerificationActive: false,
        notify: jest.fn(),
        readerData,
        readerDataLoaded: true,
        showLinuxDoVerification: jest.fn(),
        showNodeSeekVerification: jest.fn(),
        showYaohuoLogin: jest.fn(),
        readGateway: gateway
      })
    );
    try {
      await waitFor(() => expect(hook.result.current.activeFeedState.items).toHaveLength(30));
      expect(batchRequests).toEqual([]);
      expect(readingResumeAnchor(reading.state()['1'])).toEqual({ floor: 8 });
      expect(observers('alice')).toBe(0);

      await act(() => hook.result.current.setReadingFilter('favorite'));
      expect(observers('alice')).toBe(0);

      await act(() => hook.result.current.setReadingFilter('read'));
      expect(observers('alice')).toBe(1);
      expect(hook.result.current.shownFeedItems.map((item) => item.id)).toEqual(['1']);

      await act(() => hook.result.current.setReadingFilter('all'));
      expect(observers('alice')).toBe(0);
      await act(async () => {
        await hook.result.current.loadFeed();
      });
      await waitFor(() => expect(hook.result.current.activeFeedState.items).toHaveLength(31));
      await waitFor(() => expect(reading.state()['2']?.server.lastReadPostNumber).toBe(7));

      expect(batchRequests).toEqual([['2']]);
      expect(reading.state()['1']?.server.lastReadPostNumber).toBe(2);
      expect(readingResumeAnchor(reading.state()['1'])).toEqual({ floor: 3 });
      expect(readingResumeAnchor(reading.state()['2'])).toEqual({ floor: 8 });

      await act(() => hook.result.current.setReadingFilter('read'));
      expect(hook.result.current.shownFeedItems.map((item) => item.id)).toEqual(['1', '2']);

      await act(() => hook.result.current.setReadingFilter('unread'));
      expect(observers('alice')).toBe(1);
      expect(hook.result.current.shownFeedItems.map((item) => item.id)).not.toContain('2');
      await act(() => hook.result.current.changeFeedSource('linuxdo'));
      expect(observers('alice')).toBe(0);
      await act(() => hook.result.current.changeFeedSource('all'));
      expect(observers('alice')).toBe(1);
      await waitFor(() => expect(hook.result.current.activeFeedState.items).toHaveLength(30));

      scope = 'bob';
      sessionEpochs = { ...sessionEpochs, linuxdo: 2 };
      await hook.rerender(undefined);
      expect(observers('alice')).toBe(0);
      expect(observers('bob')).toBe(1);
      await waitFor(() => expect(hook.result.current.shownFeedItems.map((item) => item.id)).toContain('1'));
      scope = null;
      sessionEpochs = { ...sessionEpochs, linuxdo: 3 };
      await hook.rerender(undefined);
      expect(observers('bob')).toBe(0);
    } finally {
      await hook.unmount();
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
    const pg = (items: Topic[], e = {}): FeedResponse => ({ items, errors: {}, hasMore: false, nextPage: null, ...e });
    const more = (n: number) => ({ hasMore: true, nextPage: n, nextCursor: `p${n}` });
    const srcs: Source[] = ['v2ex', 'linuxdo'];
    const actP = async <T,>(fn: () => Promise<T> | T): Promise<T> => act(async () => fn());
    const mountAgg = async (
      getFeed: ReadGateway['getFeed'],
      env: Partial<FeedRuntimeOptions> = {},
      keepCache = false
    ) => {
      const [nt, sh, noop] = [jest.fn(), jest.fn<void, [m?: string, r?: ReadRecovery]>(), jest.fn()];
      const gw = { getCategories: jest.fn(async () => ({ items: [], errors: {} })), getFeed } as unknown as ReadGateway;
      const o = { active: true, linuxDoVerificationActive: false, readerDataLoaded: true, readGateway: gw };
      const cb = { notify: nt, showLinuxDoVerification: sh, showNodeSeekVerification: noop, showYaohuoLogin: noop };
      const run = () => useFeedRuntime({ ...o, ...cb, readerData: createEmptyReaderData(), ...env });
      const hook = await (keepCache ? renderNativeHook(run, { wrapper: QueryTestWrapper }) : renderHook(run));
      unmounts.push(() => hook.unmount());
      const cur = () => hook.result.current;
      const [items, rerender] = [() => cur().activeFeedState.items, () => hook.rerender({})];
      const st = () => ({ ...cur(), v: !!cur().verifyLinuxDoFeed, m: sh.mock.calls.length, n: nt.mock.calls.length });
      const partial = (ex = {}) => expect(st()).toMatchObject({ feedOutcomeKind: 'partial', v: true, m: 1, ...ex });
      const at = (x: Topic[] | number) => waitFor(() => expect(Array.isArray(x) ? items() : items().length).toEqual(x));
      const load = (w: string, x?: Topic[] | number) =>
        actP(async () => expect(await cur().loadFeed()).toBe(w)).then(() => (x === undefined ? undefined : at(x)));
      const verify = async (resume?: string) => {
        const before = sh.mock.calls.length;
        await actP(() => cur().verifyLinuxDoFeed?.());
        const rec = sh.mock.calls.at(-1)?.[1] as ReadRecovery;
        expect([sh.mock.calls.length, rec.explicit, rec.isCurrent?.()]).toEqual([before + 1, true, true]);
        return resume ? actP(async () => expect(await rec.resume()).toBe(resume)).then(() => rec) : rec;
      };
      return { cur, items, at, rerender, nt, sh, st, partial, load, verify };
    };

    it.each(['page1-partial', 'refresh-blocked', 'page2-blocked'] as const)('handles %s', async (mode) => {
      const [init, p2] = [mode === 'page1-partial', mode === 'page2-blocked'];
      if (init)
        await mountAgg(jest.fn(async () => pg([], { errors: ldErr }))).then((z) =>
          waitFor(() => expect(z.st()).toMatchObject({ m: 1, feedOutcomeKind: 'auth', v: false }))
        );
      const err = (message: string) => ({ kind: 'ordinary' as const, message, retryable: true });
      let [ph, p2Calls] = ['init', 0];
      const fn = jest.fn(async ({ page = 1 }: { page?: number; cursor?: string }) => {
        if (page > 1 && p2) return ++p2Calls === 1 ? pg([], { ...more(2), errors: ldErr }) : pg([ld1]);
        if (page > 1) return pg(page === 2 ? [v2] : [], { ...more(3), errors: ldErr });
        if (ph === 'init') return pg([v1], { ...more(2), errors: init ? { ...ldErr, nodeseek: err('连接超时') } : {} });
        const errors =
          ph === 'ok'
            ? {}
            : ph === 'timeout'
              ? { linuxdo: err('连接超时') }
              : ph === 'mixed'
                ? { ...ldErr, v2ex: err('HTTP 500') }
                : ldErr;
        return pg(ph === 'ok' ? [v1, ld1] : [], { errors });
      });
      const { cur, at, nt, sh, st, partial, load, verify } = await mountAgg(fn);
      await at([v1]).then(() =>
        !init ? expect([cur().verifyLinuxDoFeed, sh.mock.calls.length]).toEqual([undefined, 0]) : undefined
      );
      if (p2) await load('failed').then(() => waitFor(() => partial()));
      else {
        if (!init) {
          ph = 'blk';
          await actP(() => cur().refreshFeed()).then(() => waitFor(() => partial({ feedRefreshFailed: false })));
        }
        await waitFor(() => partial({ activeFeedState: { hasMore: true, nextCursor: 'p2' } }));
        const firstGroup = sh.mock.calls[0]?.[1]?.dismissalGroup;
        expect([sh.mock.calls[0]?.[1]?.explicit, Boolean(firstGroup)]).toEqual([undefined, true]);
        expect(nt.mock.calls).toEqual(init ? [['NodeSeek：连接超时']] : []);
        await load('completed', [v1, v2]);
        partial({ activeFeedState: { hasMore: true, nextCursor: 'p3' }, n: init ? 1 : 0 });
        await load('failed').then(() => partial({ activeFeedState: { items: [v1, v2] } }));
        if (init) return;
        ph = 'mixed';
        await actP(() => cur().refreshFeed()).then(() => waitFor(() => partial({ m: 2, feedRefreshFailed: true })));
        expect(sh.mock.calls[1]?.[1]?.explicit).toBeUndefined();
        expect(sh.mock.calls[1]?.[1]?.dismissalGroup).not.toBe(firstGroup);
        expect(nt).toHaveBeenCalledWith('V2EX：HTTP 500');
        ph = 'timeout';
        await actP(() => cur().refreshFeed()).then(() => waitFor(() => partial({ m: 2, feedRefreshFailed: true })));
        expect(nt).toHaveBeenCalledWith('连接超时');
        ph = 'ok';
      }
      await verify('completed').then(() => at([v1, ld1]));
      expect(st()).toMatchObject({ feedSource: 'all', feedOutcomeKind: 'data', feedRefreshFailed: false, v: false });
      if (p2) expect(fn.mock.calls.map(([r]) => `${r.page || 1}:${r.cursor ?? ''}`)).toEqual(['1:', '2:p2', '2:p2']);
    });

    const cases =
      'pre/switch-ret pre/barrier mid/switch mid/epoch partial/ok partial/switch partial/epoch partial/abort retry/ok retry/settled retry/fail retry/recovered retry/switch retry/epoch';
    it.each(cases.split(' '))('handles recovery invalidation and in-flight loadMore (%s)', async (spec) => {
      const [phase, action] = spec.split('/');
      const [isPre, isMid, retry] = [phase === 'pre', phase === 'mid', phase === 'retry'];
      const onePg = isPre || isMid;
      const [pending, onAbort] = [Promise.withResolvers<FeedResponse>(), jest.fn()];
      let [p1, p2] = [0, 0];
      const vs = { validSources: srcs };
      const p2Blocked = pg([], { ...more(2), errors: ldErr, validSources: [] });
      const fn = jest.fn(async ({ source, page = 1, signal }: Parameters<ReadGateway['getFeed']>[0]) => {
        if (source === 'v2ex') return pg([v2]);
        if (page === 1 && ++p1 === 1)
          return pg([v1], {
            validSources: retry ? srcs : ['v2ex'],
            ...(onePg ? {} : more(2)),
            errors: retry ? {} : ldErr
          });
        if (page === 1) return isMid && p1 === 2 ? pending.promise : pg(onePg ? [v1] : [v1, ld1], vs);
        if (++p2 === 1 && retry) return p2Blocked;
        if (p2 > (retry ? 2 : 1)) return pg([ld2], vs);
        signal?.addEventListener('abort', onAbort);
        return pending.promise;
      });
      const env: Partial<FeedRuntimeOptions> = { identityBarriers: [], sessionEpochs: initialForumSessionEpochs };
      const { cur, items, at, rerender, sh, load, verify } = await mountAgg(fn, env);
      await at([v1]).then(() => (retry ? load('failed') : undefined));
      await waitFor(() => expect([!!cur().verifyLinuxDoFeed, sh.mock.calls.length]).toEqual([true, 1]));
      const [loadMore] = onePg ? [] : await actP(() => [cur().loadFeed()]);
      if (!onePg) await waitFor(() => expect(cur().activeFeedState.loadingMore).toBe(true));
      const rec = await verify();
      const p2Res =
        action === 'fail'
          ? p2Blocked
          : action === 'recovered'
            ? pg([ld2], vs)
            : pg([v2], { validSources: ['v2ex'], ...(retry ? more(3) : {}), errors: ldErr });
      const settle = () =>
        actP(async () => {
          pending.resolve(isMid ? pg([v1, ld1]) : p2Res);
          await loadMore;
        });
      if (action === 'settled') await settle().then(() => at([v1, v2]));
      const abort = new AbortController();
      const [resume] = isPre ? [] : await actP(() => [rec.resume(abort.signal)]);
      if (isMid) await waitFor(() => expect(p1).toBe(2));
      else if (!isPre && action !== 'settled') expect(p1).toBe(1);
      if (action === 'abort') {
        abort.abort();
        await actP(async () => expect(await resume).toBe('stale'));
        expect([onAbort.mock.calls.length, p1]).toEqual([0, 1]);
        return settle().then(() => at([v1, v2]));
      }
      if (action === 'switch-ret' || action === 'switch') {
        await actP(() => cur().changeFeedSource('v2ex')).then(() => (onePg ? at([v2]) : undefined));
        if (action === 'switch-ret') {
          expect(rec.isCurrent?.()).toBe(false);
          await actP(() => cur().changeFeedSource('all')).then(() => at([v1]));
        }
      } else if (action === 'barrier' || action === 'epoch') {
        if (action === 'barrier') env.identityBarriers = ['linuxdo'];
        else env.sessionEpochs = { ...initialForumSessionEpochs, linuxdo: 1 };
        await rerender().then(() => (isMid ? waitFor(() => expect(p1).toBe(3)) : undefined));
      }
      if (isPre) {
        const calls = fn.mock.calls.length;
        await actP(async () => expect(await rec.resume()).toBe('stale'));
        return expect([rec.isCurrent?.(), fn.mock.calls.length, sh.mock.calls.length]).toEqual([false, calls, 2]);
      }
      const done = ['ok', 'settled', 'fail', 'recovered'].includes(action);
      if (action !== 'settled') await settle();
      await actP(async () => expect(await resume).toBe(done ? 'completed' : 'stale'));
      if (action === 'fail' || action === 'recovered') {
        await at([v1, ld2]).then(() => actP(async () => expect(await rec.resume()).toBe('stale')));
        return expect([p1, p2, cur().verifyLinuxDoFeed]).toEqual([1, action === 'fail' ? 3 : 2, undefined]);
      }
      if (done) {
        await at([v1, ld1]).then(() => actP(async () => expect(await rec.resume()).toBe('stale')));
        return expect([p1, cur().verifyLinuxDoFeed]).toEqual([2, undefined]);
      }
      if (isMid) {
        const sw = action === 'switch';
        expect([rec.isCurrent?.(), cur().feedSource, sh.mock.calls.length]).toEqual([false, sw ? 'v2ex' : 'all', 2]);
        return expect(items()).toEqual([sw ? v2 : v1]);
      }
      if (action === 'switch') return expect([p1, p2, cur().feedSource]).toEqual([1, retry ? 2 : 1, 'v2ex']);
      expect([p2, retry ? 2 : p1]).toEqual([retry ? 2 : 1, 2]);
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
          if (ph === 'ld-empty' || !searchParams.has('order')) return Response.json({ topic_list: { topics: [] } });
          const up = Number(searchParams.get('page') || 0);
          const topics = up < 2 ? Array.from({ length: 30 }, (_, i) => ld(up * 30 + i + 1)) : [ld(501, 5)];
          const nextUrl = ['/latest?order=created&page=1', '/latest?order=created&page=2'][up] ?? null;
          return Response.json({ topic_list: { topics, more_topics_url: up === 0 && v2exOnly ? null : nextUrl } });
        });
        const fn = jest.fn(async (req) => getRealFeed({ ...req, includedSources: srcs, fetcher }));
        const f = await mountAgg(fn, { anonymousSources: ['linuxdo'], readerData: readerDataWithEnabledSources(srcs) });
        await f.at(30).then(() => expect(f.cur().verifyLinuxDoFeed).toBeUndefined());
        if (!v2exOnly && !parseEmpty) await f.load('completed', 60);
        ph = 'blk';
        await actP(() => f.cur().refreshFeed()).then(() => waitFor(() => f.partial({ feedRefreshFailed: false })));
        if (parseEmpty) {
          ph = 'ld-empty';
          const rec = await f.verify('failed');
          await waitFor(() => f.partial({ m: 2 }));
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
        let ph: 'init' | 'timeout' | 'empty' | 'ok' = 'init';
        const fn = jest.fn(async () =>
          ph === 'init'
            ? pg([v1], { errors: ldErr, validSources: ['v2ex'] })
            : ph === 'timeout'
              ? pg([v1], { errors: { linuxdo: ord }, validSources: ['v2ex'] })
              : ph === 'empty'
                ? pg([v1], { validSources: ['v2ex'] })
                : pg([v1, ld1], vs)
        );
        const a = await mountAgg(fn);
        await a.at([v1]).then(() => waitFor(() => a.partial({ m: 1 })));
        await unmounts.pop()!();
        ph = 'timeout';
        const b = await mountAgg(fn, {}, true);
        await b.at([v1]).then(() => b.partial({ m: 0 }));
        await actP(() => b.cur().refreshFeed()).then(() => waitFor(() => b.partial({ m: 0 })));
        ph = 'empty';
        const rec = await b.verify('failed');
        await waitFor(() => b.partial({ m: 1 }));
        ph = 'ok';
        await actP(async () => expect(await rec.resume()).toBe('completed'));
        return b.at([v1, ld1]).then(() => expect(b.cur().verifyLinuxDoFeed).toBeUndefined());
      }
      const pending = Promise.withResolvers<FeedResponse>();
      let [p1, p2] = [0, 0];
      const p2Mix = pg([ld2], { errors: { v2ex: ord }, validSources: ['linuxdo'] });
      const fn = jest.fn(async ({ page = 1 }: { page?: number }) =>
        page === 1
          ? ++p1 === 1
            ? pg([v1], { ...more(2), errors: ldErr, validSources: ['v2ex'] })
            : pg([v1, ld1], vs)
          : ++p2 === 1
            ? p2Mix
            : pending.promise
      );
      const c = await mountAgg(fn);
      await c.at([v1]).then(() => waitFor(() => c.partial({ m: 1 })));
      await c.load('failed').then(() => waitFor(() => c.partial({ m: 1, activeFeedState: { items: [v1] } })));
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
        if (page > 1) return pg([v2], { ...more(3), errors: ldErr, validSources: ['v2ex'] });
        if (ph === 'partial') return pg([v1], { ...more(2), errors: ldErr, validSources: ['v2ex'] });
        if (ph === 'other-err')
          return pg([], { errors: { v2ex: { kind: 'ordinary' as const, message: 'HTTP 502', retryable: true } } });
        if (ph === 'parse-empty')
          return annotateSourceDiagnosticSummary(pg([], { validSources: [] }), {
            parserVariant: 'aggregate-feed',
            candidateCount: 1,
            validCount: 0,
            droppedCount: 1,
            isParseEmpty: true
          });
        canceledSignal = signal;
        return pending.promise;
      });
      const f = await mountAgg(fn);
      await f.at([v1]).then(() => waitFor(() => f.partial({ m: 1 })));
      const g1 = f.sh.mock.calls[0]?.[1]?.dismissalGroup;
      expect([f.sh.mock.calls[0]?.[1]?.explicit, Boolean(g1)]).toEqual([undefined, true]);
      await f.load('completed', [v1, v2]);
      f.partial({ m: 1, activeFeedState: { nextCursor: 'p3' } });

      // Structurally identical partial Page 1 on active pull-to-refresh MUST auto-prompt once with a new round group.
      await actP(() => f.cur().refreshFeed()).then(() => waitFor(() => f.partial({ m: 2 })));
      const g2 = f.sh.mock.calls[1]?.[1]?.dismissalGroup;
      expect([f.sh.mock.calls[1]?.[1]?.explicit, Boolean(g2), g2 === g1]).toEqual([undefined, true, false]);

      // Other source error on refresh must NOT auto-prompt from stale cached p1.errors, while keeping top verify button.
      ph = 'other-err';
      await actP(() => f.cur().refreshFeed()).then(() => waitFor(() => f.partial({ m: 2, feedRefreshFailed: true })));

      // Parse-empty refresh must NOT auto-prompt from stale cached p1.errors, while keeping top verify button.
      ph = 'parse-empty';
      await actP(() => f.cur().refreshFeed()).then(() => waitFor(() => f.partial({ m: 2, feedRefreshFailed: true })));

      // Canceled refresh resolving late with ldErr must NOT auto-prompt either.
      ph = 'cancel';
      const [refresh] = await actP(() => [f.cur().refreshFeed()]);
      await waitFor(() => expect(canceledSignal).toBeDefined());
      await actP(() =>
        appQueryClient.cancelQueries({ predicate: (q) => q.queryKey[0] === 'forum' && q.queryKey[2] === 'feed' })
      );
      await waitFor(() => expect(canceledSignal?.aborted).toBe(true));
      await actP(async () => {
        pending.resolve(pg([v1], { ...more(2), errors: ldErr, validSources: ['v2ex'] }));
        await refresh;
      });
      f.partial({ m: 2 });
    });

    it('wires real Feed and Account verification controller across initial block, dismiss, loadMore, identical refresh, manual reopen, and recovery', async () => {
      const initSpy = jest
        .spyOn(linuxDoLoginInitialization, 'waitForLinuxDoLoginInitialization')
        .mockResolvedValue(true);
      const loggedIn: SiteSessionState = {
        site: 'linuxdo',
        status: 'logged-in',
        cookieSummary: ['_forum_session'],
        isVerifying: false,
        currentUser: {
          source: 'linuxdo',
          id: '42',
          username: 'alice',
          displayName: 'Alice',
          url: 'https://linux.do/u/alice'
        },
        lastVerifiedAt: '2026-08-18T00:00:00.000Z'
      };
      let ph: 'partial' | 'empty' | 'ok' = 'partial';
      const getFeed = jest.fn(async ({ page = 1 }: { page?: number }) => {
        if (page > 1) return pg([v2], { ...more(3), errors: ldErr, validSources: ['v2ex'] });
        if (ph === 'partial') return pg([v1], { ...more(2), errors: ldErr, validSources: ['v2ex'] });
        if (ph === 'empty') return pg([v1], { validSources: ['v2ex'] });
        return pg([v1, ld1], { validSources: srcs });
      });
      const gw = { getCategories: jest.fn(async () => ({ items: [], errors: {} })), getFeed } as unknown as ReadGateway;
      const notify = jest.fn();
      const noop = jest.fn();
      const readerData = readerDataWithEnabledSources(srcs);
      try {
        const hook = await renderHook(() => {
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
          const checkIdRef = useRef(0);
          const verification = useVerificationController({
            changeNodeSeekLoginPanel: noop,
            checkingRequestIdRef: checkIdRef,
            closeYaohuoLoginPanel: noop,
            commitLinuxDoWebViewUserAgent: noop,
            getRecoveryScope: () => 'linuxdo:test',
            isLinuxDoSurfaceVisible: () => visibleRef.current,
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
            setChecking: noop,
            setLinuxDoWebViewError: noop,
            setLinuxDoWebViewKey: noop,
            setLoadingLinuxDoPage: noop,
            setMountLinuxDoWebView: noop,
            updateLinuxDoSession: noop,
            updateNodeSeekSession: noop
          });
          const feed = useFeedRuntime({
            active: true,
            linuxDoVerificationActive: panelVisible,
            notify,
            readerData,
            readerDataLoaded: true,
            readGateway: gw,
            showLinuxDoVerification: verification.showLinuxDoVerification,
            showNodeSeekVerification: noop,
            showYaohuoLogin: noop
          });
          return { feed, verification, panelVisible, recoveryPanel };
        });
        unmounts.push(() => hook.unmount());
        const cur = () => hook.result.current;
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
      const initSpy = jest
        .spyOn(linuxDoLoginInitialization, 'waitForLinuxDoLoginInitialization')
        .mockResolvedValue(true);
      const loggedIn: SiteSessionState = {
        site: 'linuxdo',
        status: 'logged-in',
        cookieSummary: ['_forum_session'],
        isVerifying: false,
        currentUser: {
          source: 'linuxdo',
          id: '42',
          username: 'alice',
          displayName: 'Alice',
          url: 'https://linux.do/u/alice'
        },
        lastVerifiedAt: '2026-08-18T00:00:00.000Z'
      };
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

      const mountLinked = async () => {
        let ph: 'partial' | 'ok' = 'partial';
        const getFeed = jest.fn(async ({ source, page = 1 }: { source: string; page?: number }) => {
          if (source === 'v2ex') return pg([v2], { validSources: ['v2ex'] });
          if (page > 1) return pg([v2], { ...more(3), errors: ldErr, validSources: ['v2ex'] });
          return ph === 'partial'
            ? pg([v1], { ...more(2), errors: ldErr, validSources: ['v2ex'] })
            : pg([v1, ld1], { validSources: srcs });
        });
        const gw = {
          getCategories: jest.fn(async () => ({ items: [], errors: {} })),
          getFeed
        } as unknown as ReadGateway;
        const notify = jest.fn();
        const noop = jest.fn();
        const readerData = readerDataWithEnabledSources(srcs);
        const capturedRecoveries: ReadRecovery[] = [];
        let activeRouteKey = 'feed-tab';
        let feedRouteExists = true;
        let sessionEpochs = initialForumSessionEpochs;
        let recoveryScope = 'linuxdo:u1';
        const feedBox: { current: ReturnType<typeof useFeedRuntime> | null } = { current: null };
        const stateBox: {
          current: {
            verification: ReturnType<typeof useVerificationController>;
            panelVisible: boolean;
            recoveryPanel: LinuxDoRecoveryPanel;
            sessionRef: React.MutableRefObject<number>;
          } | null;
        } = { current: null };
        function FeedChild({
          active,
          panelVisible,
          epochs,
          showVerification
        }: {
          active: boolean;
          panelVisible: boolean;
          epochs: ForumSessionEpochs;
          showVerification: (msg?: string, rec?: ReadRecovery) => void | boolean | Promise<void | boolean>;
        }) {
          const feed = useFeedRuntime({
            active,
            linuxDoVerificationActive: panelVisible,
            notify,
            readerData,
            readerDataLoaded: true,
            readGateway: gw,
            sessionEpochs: epochs,
            showLinuxDoVerification: showVerification,
            showNodeSeekVerification: noop,
            showYaohuoLogin: noop
          });
          useLayoutEffect(() => {
            feedBox.current = feed;
            return () => {
              feedBox.current = null;
            };
          }, [feed]);
          return null;
        }
        function Harness({
          routeKey,
          routeExists,
          epochs,
          scope
        }: {
          routeKey: string;
          routeExists: boolean;
          epochs: ForumSessionEpochs;
          scope: string;
        }) {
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
          const checkIdRef = useRef(0);
          const routeKeyRef = useRef(routeKey);
          const scopeRef = useRef(scope);
          useLayoutEffect(() => {
            routeKeyRef.current = routeKey;
            scopeRef.current = scope;
          }, [routeKey, scope]);
          const verification = useVerificationController({
            fetcher: jest.fn() as never,
            changeNodeSeekLoginPanel: noop,
            checkingRequestIdRef: checkIdRef,
            closeYaohuoLoginPanel: noop,
            commitLinuxDoWebViewUserAgent: noop,
            getRecoveryScope: () => scopeRef.current,
            isLinuxDoSurfaceVisible: () => visibleRef.current,
            isRecoveryRouteFocused: (key) => routeKeyRef.current === key,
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
            setChecking: noop,
            setLinuxDoWebViewError: noop,
            setLinuxDoWebViewKey: noop,
            setLoadingLinuxDoPage: noop,
            setMountLinuxDoWebView: noop,
            updateLinuxDoSession: noop,
            updateNodeSeekSession: noop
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
            stateBox.current = { verification, panelVisible, recoveryPanel, sessionRef };
          }, [panelVisible, recoveryPanel, verification]);
          if (!routeExists) {
            return null;
          }
          return (
            <FeedChild
              active={routeKey === 'feed-tab'}
              panelVisible={panelVisible}
              epochs={epochs}
              showVerification={(msg, rec) => {
                if (rec) capturedRecoveries.push(rec);
                return verification.showLinuxDoVerification(msg, rec, 'feed-tab');
              }}
            />
          );
        }
        appQueryClient.clear();
        const renderTree = () => (
          <QueryTestWrapper>
            <Harness
              routeKey={activeRouteKey}
              routeExists={feedRouteExists}
              epochs={sessionEpochs}
              scope={recoveryScope}
            />
          </QueryTestWrapper>
        );
        const view = await render(renderTree());
        unmounts.push(() => view.unmount());
        const cur = () => ({ ...stateBox.current!, feed: feedBox.current });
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
                {
                  nativeEvent: {
                    url: 'https://linux.do',
                    data: JSON.stringify({
                      type: 'linuxdo-webview',
                      documentKey: `https://linux.do/latest:${1000 + key}`,
                      status: 'logged-in',
                      hasChallengeMarker: false,
                      hasSessionInitialization: true,
                      userAgent: 'agent'
                    })
                  }
                } as never,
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
          setRoute: async (route: string, exists = true) => {
            activeRouteKey = route;
            feedRouteExists = exists;
            await view.rerender(renderTree());
          },
          setAccount: async (epoch: number, scope: string) => {
            sessionEpochs = { ...initialForumSessionEpochs, linuxdo: epoch };
            recoveryScope = scope;
            await view.rerender(renderTree());
          },
          triggerChallengeReady
        };
      };

      try {
        // 1. Happy path: open panel -> waiting probe -> switch tab -> probe settles -> return to "全部" -> auto-check resumes & shows linux.do posts.
        const happy = await mountLinked();
        await waitFor(() => expect(happy.cur().feed?.activeFeedState.items).toEqual([v1]));
        await waitFor(() => expect(happy.cur().panelVisible).toBe(true));
        const happyProbe = await happy.triggerChallengeReady();
        const callsBeforeLeave = happy.getFeed.mock.calls.length;

        await happy.setRoute('library-tab', true);
        happy.setPhase('ok');
        await actP(async () => {
          happyProbe.resolve();
          await Promise.resolve();
        });
        expect(happy.getFeed).toHaveBeenCalledTimes(callsBeforeLeave);
        expect(happy.cur().panelVisible).toBe(true);

        await happy.setRoute('feed-tab', true);
        await waitFor(() => expect(happy.cur().feed?.activeFeedState.items).toEqual([v1, ld1]));
        await waitFor(() => expect(happy.cur().panelVisible).toBe(false));
        expect(happy.cur().recoveryPanel.phase).toBe('idle');
        expect(happy.cur().feed).toMatchObject({ feedOutcomeKind: 'data', verifyLinuxDoFeed: undefined });
        expect(happy.getFeed).toHaveBeenCalledTimes(callsBeforeLeave + 1);

        // 2. Closing the panel invalidates the recovery; returning to "全部" must not resume it.
        const closed = await mountLinked();
        await waitFor(() => expect(closed.cur().panelVisible).toBe(true));
        const closedProbe = await closed.triggerChallengeReady();
        const closedCalls = closed.getFeed.mock.calls.length;
        await closed.setRoute('library-tab', true);
        await actP(() => closed.cur().verification.closeLinuxDoPanel());
        closed.setPhase('ok');
        await actP(async () => {
          closedProbe.resolve();
          await Promise.resolve();
        });
        await closed.setRoute('feed-tab', true);
        await actP(() => new Promise<void>((r) => setTimeout(r, 20)));
        expect(closed.getFeed).toHaveBeenCalledTimes(closedCalls);
        expect(closed.cur().feed?.activeFeedState.items).toEqual([v1]);

        // 3. Removing the origin Feed route invalidates the old recovery permanently (even if route returns).
        const removed = await mountLinked();
        await waitFor(() => expect(removed.cur().panelVisible).toBe(true));
        const removedRecovery = removed.capturedRecoveries[0]!;
        const removedProbe = await removed.triggerChallengeReady();
        const removedCalls = removed.getFeed.mock.calls.length;
        await removed.setRoute('library-tab', false);
        await waitFor(() => expect(removed.cur().panelVisible).toBe(false));
        removed.setPhase('ok');
        await actP(async () => {
          removedProbe.resolve();
          await Promise.resolve();
        });
        expect(removedRecovery.isCurrent?.()).toBe(false);
        await actP(async () => expect(await removedRecovery.resume()).toBe('stale'));
        expect(removed.getFeed).toHaveBeenCalledTimes(removedCalls);

        // 4. Switching query ("all" -> "v2ex", and even "v2ex" -> "all") invalidates the old recovery as stale.
        const switched = await mountLinked();
        await waitFor(() => expect(switched.cur().panelVisible).toBe(true));
        const switchedRecovery = switched.capturedRecoveries[0]!;
        const switchedProbe = await switched.triggerChallengeReady();
        const allCallsBeforeSwitch = switched.getFeed.mock.calls.filter(([req]) => req.source === 'all').length;
        await switched.setRoute('library-tab', true);
        switched.setPhase('ok');
        await actP(async () => {
          switchedProbe.resolve();
          await Promise.resolve();
        });
        await actP(() => switched.cur().feed?.changeFeedSource('v2ex'));
        expect(switchedRecovery.isCurrent?.()).toBe(false);
        await switched.setRoute('feed-tab', true);
        await waitFor(() =>
          expect(switched.cur().recoveryPanel).toMatchObject({ phase: 'result', results: [{ outcome: 'stale' }] })
        );
        expect(switched.getFeed.mock.calls.filter(([req]) => req.source === 'all')).toHaveLength(allCallsBeforeSwitch);
        await actP(() => switched.cur().feed?.changeFeedSource('all'));
        await waitFor(() => expect(switched.cur().feed?.activeFeedState.items).toEqual([v1, ld1]));
        const callsAfterReselectAll = switched.getFeed.mock.calls.length;
        expect(switchedRecovery.isCurrent?.()).toBe(false);
        await actP(async () => expect(await switchedRecovery.resume()).toBe('stale'));
        expect(switched.getFeed).toHaveBeenCalledTimes(callsAfterReselectAll);

        // 5. Switching account invalidates the old recovery and never resumes under the new account.
        const acc = await mountLinked();
        await waitFor(() => expect(acc.cur().panelVisible).toBe(true));
        const accRecovery = acc.capturedRecoveries[0]!;
        const accProbe = await acc.triggerChallengeReady();
        await acc.setRoute('library-tab', true);
        await acc.setAccount(1, 'linuxdo:u2');
        await waitFor(() => expect(acc.cur().panelVisible).toBe(false));
        acc.setPhase('ok');
        await actP(async () => {
          accProbe.resolve();
          await Promise.resolve();
        });
        expect(accRecovery.isCurrent?.()).toBe(false);
        await actP(async () => expect(await accRecovery.resume()).toBe('stale'));

        // 6. Starting a new verification round (pull-to-refresh after dismiss) invalidates the previous round's recovery.
        const rounds = await mountLinked();
        await waitFor(() => expect(rounds.cur().panelVisible).toBe(true));
        const round1Recovery = rounds.capturedRecoveries[0]!;
        await actP(() => rounds.cur().verification.closeLinuxDoPanel());
        await actP(() => new Promise<void>((r) => setTimeout(r, 400)));
        await actP(() => rounds.cur().feed?.refreshFeed());
        await waitFor(() => expect(rounds.cur().panelVisible).toBe(true));
        expect(round1Recovery.isCurrent?.()).toBe(false);
        await actP(async () => expect(await round1Recovery.resume()).toBe('stale'));

        // 7. Page 1 OK -> Page 2 blocked -> switch tab during probe wait -> probe settles -> return to "全部":
        //    must resume exact Page 2 (1 -> 2 -> 2) without firing a premature Page 1 refetch (1 -> 2 -> 1), and display Page 2 linux.do posts.
        let p2Phase: 'blocked' | 'ok' = 'blocked';
        const p2Requests: string[] = [];
        const p2GetFeed = jest.fn(async ({ page = 1, cursor }: { page?: number; cursor?: string }) => {
          p2Requests.push(`${page}:${cursor ?? ''}`);
          if (page === 1) return pg([v1, ld1], { ...more(2), validSources: srcs });
          return p2Phase === 'blocked'
            ? pg([], { ...more(2), errors: ldErr, validSources: [] })
            : pg([v2, ld2], { ...more(3), validSources: srcs });
        });
        const p2Gw = {
          getCategories: jest.fn(async () => ({ items: [], errors: {} })),
          getFeed: p2GetFeed
        } as unknown as ReadGateway;
        const p2FeedBox: { current: ReturnType<typeof useFeedRuntime> | null } = { current: null };
        const p2StateBox: {
          current: {
            verification: ReturnType<typeof useVerificationController>;
            panelVisible: boolean;
            recoveryPanel: LinuxDoRecoveryPanel;
            sessionRef: React.MutableRefObject<number>;
          } | null;
        } = { current: null };
        const p2Noop = jest.fn();
        const p2Notify = jest.fn();
        const p2ReaderData = readerDataWithEnabledSources(srcs);
        let p2RouteKey = 'feed-tab';
        function P2FeedChild({
          active,
          panelVisible,
          showVerification
        }: {
          active: boolean;
          panelVisible: boolean;
          showVerification: (msg?: string, rec?: ReadRecovery) => void | boolean | Promise<void | boolean>;
        }) {
          const feed = useFeedRuntime({
            active,
            linuxDoVerificationActive: panelVisible,
            notify: p2Notify,
            readerData: p2ReaderData,
            readerDataLoaded: true,
            readGateway: p2Gw,
            sessionEpochs: initialForumSessionEpochs,
            showLinuxDoVerification: showVerification,
            showNodeSeekVerification: p2Noop,
            showYaohuoLogin: p2Noop
          });
          useLayoutEffect(() => {
            p2FeedBox.current = feed;
            return () => {
              p2FeedBox.current = null;
            };
          }, [feed]);
          return null;
        }
        function P2Harness({ routeKey }: { routeKey: string }) {
          const [panelVisible, setPanelVisible] = useState(false);
          const [recoveryPanel, setRecoveryPanel] = useState<LinuxDoRecoveryPanel>({
            phase: 'idle',
            dedicated: false,
            results: []
          });
          const visibleRef = useRef(false);
          const sessionRef = useRef(0);
          const webViewRef = useRef({ stopLoading: p2Noop, injectJavaScript: p2Noop });
          const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
          const checkIdRef = useRef(0);
          const routeKeyRef = useRef(routeKey);
          useLayoutEffect(() => {
            routeKeyRef.current = routeKey;
          }, [routeKey]);
          const verification = useVerificationController({
            fetcher: jest.fn() as never,
            changeNodeSeekLoginPanel: p2Noop,
            checkingRequestIdRef: checkIdRef,
            closeYaohuoLoginPanel: p2Noop,
            commitLinuxDoWebViewUserAgent: p2Noop,
            getRecoveryScope: () => 'linuxdo:u1',
            isLinuxDoSurfaceVisible: () => visibleRef.current,
            isRecoveryRouteFocused: (key) => routeKeyRef.current === key,
            linuxDoWebViewMountTimerRef: timerRef,
            linuxDoWebViewRef: webViewRef as never,
            linuxDoWebViewSessionRef: sessionRef,
            notify: p2Notify,
            onLinuxDoSurfaceClosed: () => {
              visibleRef.current = false;
              setPanelVisible(false);
            },
            onLinuxDoSurfaceOpened: () => {
              visibleRef.current = true;
              setPanelVisible(true);
            },
            onLoginWebViewFailure: p2Noop,
            onRecoveryStateChanged: setRecoveryPanel,
            reconcileAccountStatus: async () => ({ status: 'same', session: loggedIn }),
            setChecking: p2Noop,
            setLinuxDoWebViewError: p2Noop,
            setLinuxDoWebViewKey: p2Noop,
            setLoadingLinuxDoPage: p2Noop,
            setMountLinuxDoWebView: p2Noop,
            updateLinuxDoSession: p2Noop,
            updateNodeSeekSession: p2Noop
          });
          const presented = Boolean(recoveryPanel.routeKey && routeKey === recoveryPanel.routeKey);
          useEffect(() => {
            if (presented) verification.tryLinuxDoPostChallengeCheck();
          }, [presented, recoveryPanel.routeKey, verification.tryLinuxDoPostChallengeCheck]);
          useLayoutEffect(() => {
            p2StateBox.current = { verification, panelVisible, recoveryPanel, sessionRef };
          }, [panelVisible, recoveryPanel, verification]);
          return (
            <P2FeedChild
              active={routeKey === 'feed-tab'}
              panelVisible={panelVisible}
              showVerification={(msg, rec) => verification.showLinuxDoVerification(msg, rec, 'feed-tab')}
            />
          );
        }
        appQueryClient.clear();
        const renderP2 = () => (
          <QueryTestWrapper>
            <P2Harness routeKey={p2RouteKey} />
          </QueryTestWrapper>
        );
        const p2View = await render(renderP2());
        unmounts.push(() => p2View.unmount());
        const p2Cur = () => ({ ...p2StateBox.current!, feed: p2FeedBox.current! });

        // Page 1 loads cleanly.
        await waitFor(() => expect(p2Cur().feed.activeFeedState.items).toEqual([v1, ld1]));
        expect(p2Requests).toEqual(['1:']);

        // Page 2 hits linux.do verification -> panel opens.
        await actP(async () => expect(await p2Cur().feed.loadFeed()).toBe('failed'));
        await waitFor(() => expect(p2Cur().panelVisible).toBe(true));
        expect(p2Requests).toEqual(['1:', '2:p2']);

        // CDK returns and probe starts waiting.
        const { settled: p2ProbeSettled, probe: p2Probe } = makeProbe();
        const p2ProbeSpy = jest
          .spyOn(cloudflareEgressDiagnostics, 'startCloudflareEgressProbe')
          .mockReturnValueOnce(p2Probe);
        try {
          const p2Key = p2Cur().sessionRef.current;
          await actP(() => {
            p2Cur().verification.observeLinuxDoForumDocument(p2Key, 'challenge-return');
            p2Cur().verification.handleLinuxDoMessage(
              {
                nativeEvent: {
                  url: 'https://linux.do',
                  data: JSON.stringify({
                    type: 'linuxdo-webview',
                    documentKey: `https://linux.do/latest:${2000 + p2Key}`,
                    status: 'logged-in',
                    hasChallengeMarker: false,
                    hasSessionInitialization: true,
                    userAgent: 'agent'
                  })
                }
              } as never,
              p2Key
            );
          });
        } finally {
          p2ProbeSpy.mockRestore();
        }

        // Switch away to another tab while waiting, probe settles while unfocused.
        p2RouteKey = 'library-tab';
        await p2View.rerender(renderP2());
        p2Phase = 'ok';
        await actP(async () => {
          p2ProbeSettled.resolve();
          await Promise.resolve();
        });
        expect(p2Requests).toEqual(['1:', '2:p2']);

        // Return to "全部": must NOT fire a premature Page 1 refetch; must resume Page 2 and show Page 2 posts.
        p2RouteKey = 'feed-tab';
        await p2View.rerender(renderP2());
        await waitFor(() => expect(p2Cur().feed.activeFeedState.items).toEqual([v1, ld1, v2, ld2]));
        await waitFor(() => expect(p2Cur().panelVisible).toBe(false));
        expect(p2Requests).toEqual(['1:', '2:p2', '2:p2']);
        expect(p2Cur().recoveryPanel.phase).toBe('idle');
        expect(p2Cur().feed).toMatchObject({
          feedOutcomeKind: 'data',
          verifyLinuxDoFeed: undefined,
          activeFeedState: { hasMore: true, nextCursor: 'p3' }
        });

        // Healthy Feed invalidated while unfocused (e.g. returning from TopicComposer) still refetches loaded pages on return.
        p2RouteKey = 'library-tab';
        await p2View.rerender(renderP2());
        await actP(() =>
          appQueryClient.invalidateQueries({
            predicate: ({ queryKey }) => queryKey[0] === 'forum' && queryKey[2] === 'feed',
            refetchType: 'none'
          })
        );
        p2RouteKey = 'feed-tab';
        await p2View.rerender(renderP2());
        await waitFor(() => expect(p2Requests).toEqual(['1:', '2:p2', '2:p2', '1:', '2:p2']));
      } finally {
        initSpy.mockRestore();
      }
    });
  });
});
