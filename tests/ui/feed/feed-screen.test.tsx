import { createTestFeedGateway, defaultControllerSources } from './feedGatewayFixture';
import { createLoggedInSession, createTestSiteSessionViewModel } from '../../helpers/accountSessions';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { cleanup } from '@testing-library/react-native';
import { pressLabels, act, fireEvent, render, within, waitFor } from '../render';
import React, { useState } from 'react';
import { Animated, Platform, StyleSheet, View } from 'react-native';
import {
  createNavigationContainerRef,
  NavigationContainerRefContext,
  type ParamListBase
} from '@react-navigation/native';
import { getNativeAnimatedStyle } from '../nativeHostMocks';
import { createEmptyReaderData } from '@/domain/reader/readerData';
import { projectContentSourcePreferences } from '@/domain/reader/contentSourcePreferences';
import { FeedScreen } from '@/features/feed/FeedScreen';
import { FeedRoute, FeedRouteRuntimeProvider, type FeedRouteRuntimeValue } from '@/features/feed/FeedRoute';
import type { RequestReadVerification } from '@/forum/readRecovery';
import type { ReadGateway } from '@/sources/readGateway';
import { createDiscourseReadingRuntime } from '@/sources/discourseReadingRuntime';
import { useTopicListItemStates } from '@/forum/useTopicListItemStates';
import { RequestCanceledError } from '@/platform/network/request';
import { appQueryClient } from '@/platform/query/serverState';
import { defaultScheduler, focusManager, notifyManager } from '@tanstack/react-query';
import * as secureRandom from '@/platform/android/secureRandom';
import { htmlResponse, jsonResponse, withResponseUrl } from '../../helpers/jsonResponse';
import { QueryTestWrapper } from '../QueryTestWrapper';
import { setStartupTimingRecorder, type StartupPhase } from '@/platform/diagnostics/startupTiming';
import { createTopicListItemStateStore } from '@/domain/forum/topicListItemState';
import { topicKey } from '@/domain/forum/entityKeys';
import { defaultFeedFilters } from '@/domain/forum/feedOptions';
import { NavigationBackdropProvider, NavigationBackdropTarget, NavigationGlass } from '@/ui/navigation/NavigationGlass';
import type { ReadingFilter } from '@/domain/forum/feed';
import type { Category, FeedFilterState, FeedSource, Source, SourceFeedFilter, Topic } from '@/domain/forum/models';
import { layoutEvent } from '../../helpers/nativeEvents';
import { expectLabels, expectNoCalls, expectNoLabels, expectNoTexts, expectTexts } from '../checks';
import { createTestTopic } from '../../helpers/topicFixtures';

type MockTabViewProps = {
  initialLayout?: { width: number };
  lazy?: boolean;
  lazyPreloadDistance?: number;
  animationEnabled?: boolean;
  navigationState: { index: number; routes: { key: string }[] };
  onIndexChange: (index: number) => void;
  onSwipeStart?: () => void;
  renderTabBar?: (input: {
    navigationState: { index: number; routes: { key: string }[] };
    position: Animated.Value;
    jumpTo: (key: string) => void;
  }) => React.ReactNode;
  renderScene: (input: { route: { key: string } }) => React.ReactNode;
};

let mockTabViewProps: MockTabViewProps | null = null;
let mockPagerPosition: Animated.Value;
let mockFlashListMountCount = 0;
let mockFeedPagerRenders = 0;
const mockRefreshLocation = jest.fn<(index: number, top: number) => void>();
const mockFlashListScrollToOffset = jest.fn<(options: { animated: boolean; offset: number }) => void>();
const mockActionOpacityTiming = jest.fn<(value: unknown, options?: unknown) => unknown>((value) => value);
const mockRepeatAnimation = jest.fn((reverse?: boolean) => reverse);
let mockFeedCellsReady = true;
let mockReducedMotion = false;

jest.mock('@react-navigation/native', () => ({
  ...jest.requireActual<typeof import('@react-navigation/native')>('@react-navigation/native'),
  useScrollToTop: () => undefined
}));

jest.mock('react-native-reanimated', () => ({
  __esModule: true,
  ...jest.requireActual<typeof import('react-native-reanimated')>('react-native-reanimated'),
  useReducedMotion: () => mockReducedMotion,
  withRepeat: (value: number, _repetitions: number, reverse?: boolean) => {
    mockRepeatAnimation(reverse);
    return value;
  },
  withTiming: (value: unknown, options?: unknown) => mockActionOpacityTiming(value, options)
}));

beforeEach(() => {
  mockFeedCellsReady = true;
  mockReducedMotion = false;
  mockActionOpacityTiming.mockReset().mockImplementation((value) => value);
  mockRepeatAnimation.mockClear();
  mockPagerPosition = new Animated.Value(0);
  jest.spyOn(global, 'requestAnimationFrame').mockImplementation(() => 0);
  jest.spyOn(global, 'cancelAnimationFrame').mockImplementation(() => undefined);
});

afterEach(() => {
  setStartupTimingRecorder(undefined);
  jest.restoreAllMocks();
});

jest.mock('@shopify/flash-list', () => {
  const ReactModule = require('react') as typeof React;
  const { ScrollView: NativeScrollView, View: NativeView } = require('react-native') as typeof import('react-native');
  return require('../flashListMock').createFlashListMock({
    containerComponent: (props: Record<string, any>) => props.renderScrollComponent ?? NativeScrollView,
    onRender: (props: Record<string, any>) => {
      const data: Topic[] = props.data ?? [];
      const [offsetY, setOffsetY] = ReactModule.useState(0);
      ReactModule.useState(() => {
        mockFlashListMountCount += 1;
        return undefined;
      });
      const cellsReady = mockFeedCellsReady;
      const didLoad = ReactModule.useRef(false);
      ReactModule.useEffect(() => {
        if (!data.length || !cellsReady) return;
        if (didLoad.current) props.onCommitLayoutEffect?.();
        else {
          didLoad.current = true;
          props.onLoad?.();
        }
      }, [data, cellsReady, props.onCommitLayoutEffect, props.onLoad]);
      return {
        beforeItems:
          data.length > 0 && offsetY === 0
            ? ReactModule.createElement(NativeView, { testID: 'mock-feed-first-visible' })
            : null,
        containerProps: {
          rows: data,
          accessibilityLabel: props.refreshControl ? '列表，支持下拉刷新' : '列表，无下拉刷新',
          accessibilityElementsHidden: props.accessibilityElementsHidden,
          contentContainerStyle: props.contentContainerStyle,
          importantForAccessibility: props.importantForAccessibility,
          nestedScrollEnabled: props.nestedScrollEnabled,
          onScroll: (event: { nativeEvent: { contentOffset: { y: number } } }) => {
            setOffsetY(event.nativeEvent.contentOffset.y);
            props.onScroll?.(event);
          },
          onScrollBeginDrag: props.onScrollBeginDrag,
          onScrollEndDrag: props.onScrollEndDrag,
          onMomentumScrollEnd: props.onMomentumScrollEnd,
          pointerEvents: props.pointerEvents,
          refreshControl: props.refreshControl,
          testID: props.testID
        },
        handle: {
          getAbsoluteLastScrollOffset: () => offsetY,
          getLayout: (index: number) =>
            data[index] && cellsReady ? { isHeightMeasured: true, y: 100 * index, height: 100 } : undefined,
          getFirstItemOffset: () => 32,
          scrollToIndex: ({ index, viewOffset }: { index: number; viewOffset: number }) => {
            mockRefreshLocation(index, viewOffset);
            setOffsetY(32 + 100 * index - viewOffset);
          },
          scrollToOffset: (options: { animated: boolean; offset: number }) => {
            mockFlashListScrollToOffset(options);
            setOffsetY(options.offset);
          }
        }
      };
    }
  });
});

jest.mock('react-native-tab-view', () => {
  const ReactModule = require('react') as typeof React;
  const { View: NativeView } = require('react-native') as typeof import('react-native');
  return {
    TabBar: jest.requireActual<typeof import('react-native-tab-view')>('react-native-tab-view').TabBar,
    TabView: (props: MockTabViewProps) => {
      mockTabViewProps = props;
      mockFeedPagerRenders++;
      const jumpTo = (key: string) => {
        const index = props.navigationState.routes.findIndex((route) => route.key === key);
        if (index >= 0) props.onIndexChange(index);
      };
      return ReactModule.createElement(
        ReactModule.Fragment,
        null,
        props.renderTabBar?.({ navigationState: props.navigationState, position: mockPagerPosition, jumpTo }),
        ...props.navigationState.routes.map((route) =>
          ReactModule.createElement(
            NativeView,
            { key: route.key, testID: `mock-feed-scene-${route.key}` },
            props.renderScene({ route })
          )
        )
      );
    }
  };
});

jest.mock('lucide-react-native', () => {
  const ReactModule = require('react') as typeof React;
  const { View: NativeView } = require('react-native') as typeof import('react-native');
  return {
    ChevronDown: () => null,
    SquarePen: () => null,
    Pin: () => null,
    Eye: () => ReactModule.createElement(NativeView, { accessibilityLabel: '浏览统计图标' }),
    MessageCircle: () => ReactModule.createElement(NativeView, { accessibilityLabel: '回复统计图标' })
  };
});

jest.mock('@/ui/avatar/Avatar', () => require('../avatarSourceFixture'));

const readerData = createEmptyReaderData();
const defaultEnabledFeedSources = projectContentSourcePreferences(readerData.settings.contentSources).enabledSources;
const topicStateIndex = createTopicListItemStateStore(readerData);
const topic: Topic = createTestTopic('v2ex', '1', {
  title: 'topic',
  author: 'author',
  createdAt: '2026-07-14T00:00:00.000Z',
  replyCount: 0
});
const categories: Category[] = [
  { source: 'v2ex', id: 'qna', name: '问与答' },
  { source: 'linuxdo', id: '4', name: '开发调优', slug: 'dev' },
  { source: 'nodeseek', id: 'daily', name: '日常' },
  { source: 'yaohuo', id: '177', name: '妖火茶馆' }
];

type FeedProps = React.ComponentProps<typeof FeedScreen>;
function renderFeed(busy: boolean, feedItems: Topic[], overrides: Partial<FeedProps> = {}) {
  return (
    <FeedScreen
      busy={busy}
      categories={[]}
      categoryFilter=""
      feedOutcomeKind={busy ? undefined : feedItems.length ? 'data' : 'empty'}
      feedHasMore={false}
      feedItems={feedItems}
      feedPage={1}
      feedSource="all"
      feedFilters={defaultFeedFilters}
      enabledFeedSources={defaultEnabledFeedSources}
      loadMoreFailureSignal={0}
      loadingMore={false}
      topicStateIndex={topicStateIndex}
      readingFilter="all"
      refreshing={false}
      onCategoryChange={jest.fn()}
      onCreateTopic={jest.fn()}
      onFeedFilterChange={jest.fn()}
      onFeedSourceChange={jest.fn()}
      onManageContentSources={jest.fn()}
      onLoadMore={jest.fn<() => void>()}
      onOpenTopic={jest.fn()}
      onReadingFilterChange={jest.fn()}
      onRefresh={jest.fn()}
      {...overrides}
    />
  );
}

function paginatedFeed(onLoadMore: FeedProps['onLoadMore'], changes: Partial<FeedProps> = {}) {
  return renderFeed(false, [topic], { feedHasMore: true, onLoadMore, ...changes });
}

function authenticatedFeedGateway(fetcher: Parameters<typeof createTestFeedGateway>[0]) {
  return createTestFeedGateway(fetcher, { authenticated: true, userAgent: 'test', includeLinuxDoUserAgent: false });
}

function controllerFeed(props: React.ComponentProps<typeof ControllerFeed>) {
  return (
    <QueryTestWrapper>
      <ControllerFeed {...props} />
    </QueryTestWrapper>
  );
}

function renderControllerFeed(props: React.ComponentProps<typeof ControllerFeed>) {
  return render(controllerFeed(props));
}

function restoredYaohuoSession() {
  const session = createLoggedInSession('yaohuo');
  return createTestSiteSessionViewModel('yaohuo', {
    ...session,
    currentUser: { ...session.currentUser, id: '7' },
    identityTrust: 'unknown',
    hasConfirmedAccount: false,
    restoredAccountPending: true
  });
}

function captureAnimationFrames() {
  const callbacks: FrameRequestCallback[] = [];
  jest.spyOn(global, 'requestAnimationFrame').mockImplementation((callback) => callbacks.push(callback));
  return {
    flushAll: () => act(async () => callbacks.splice(0).forEach((callback) => callback(0))),
    drain: async () => {
      while (callbacks.length > 0) await act(async () => callbacks.shift()?.(16));
    }
  };
}

function ControllerFeed({
  active = true,
  availableNetwork,
  accountSurfaceActive = false,
  nodeSeekSession,
  yaohuoSession = createTestSiteSessionViewModel('yaohuo'),
  checkRestoredAccount = () => undefined,
  catalogCategories = categories,
  dispatch = jest.fn(),
  enabledSources = defaultControllerSources,
  gateway,
  index,
  requestReadVerification = async () => true
}: {
  active?: boolean;
  availableNetwork?: string | null;
  accountSurfaceActive?: boolean;
  nodeSeekSession?: FeedRouteRuntimeValue['account']['sessions']['nodeseek'];
  yaohuoSession?: FeedRouteRuntimeValue['account']['sessions']['yaohuo'];
  checkRestoredAccount?: FeedRouteRuntimeValue['account']['checkRestoredAccount'];
  catalogCategories?: Category[];
  dispatch?: ReturnType<typeof createNavigationContainerRef<ParamListBase>>['dispatch'];
  enabledSources?: Source[];
  gateway: FeedRouteRuntimeValue['account']['readGateway'];
  index?: FeedRouteRuntimeValue['topicStateIndex'];
  requestReadVerification?: RequestReadVerification;
}) {
  const cards = useTopicListItemStates(readerData, gateway.reading.scope());
  const navigation = {
    ...createNavigationContainerRef<ParamListBase>(),
    dispatch,
    isFocused: () => active
  };
  const runtime: FeedRouteRuntimeValue = {
    enabledSources,
    availableNetwork,
    catalogCategories,
    notify: jest.fn(),
    onInitialContentReady: jest.fn(),
    readerDataLoaded: true,
    topicStateIndex: index ?? cards,
    account: {
      accountSurfaceActive,
      sessions: { yaohuo: yaohuoSession, nodeseek: nodeSeekSession },
      checkRestoredAccount,
      readGateway: gateway,
      requestReadVerification,
      showYaohuoLogin: () => undefined
    }
  };
  return (
    <NavigationContainerRefContext.Provider value={navigation}>
      <FeedRouteRuntimeProvider value={runtime}>
        <FeedRoute />
      </FeedRouteRuntimeProvider>
    </NavigationContainerRefContext.Provider>
  );
}

describe('feed initial content readiness', () => {
  // Unmount the real tab bar before RNTL's automatic cleanup yields to its pending list batch.
  afterEach(cleanup);

  it('checks the sole Yaohuo feed after restore and leaves a failed check to manual retry', async () => {
    const enabledSources: Source[] = ['yaohuo'];
    const fetcher = jest.fn<() => Promise<Response>>();
    const gateway = createTestFeedGateway(fetcher, { enabledSources, authenticated: true, identityTrust: 'unknown' });
    const checkRestoredAccount = jest.fn<FeedRouteRuntimeValue['account']['checkRestoredAccount']>();
    const restored = restoredYaohuoSession();
    const props = { enabledSources, gateway, checkRestoredAccount };
    const view = await renderControllerFeed(props);
    const update = (yaohuoSession: typeof restored, accountSurfaceActive = false) =>
      view.rerender(
        <QueryTestWrapper>
          <ControllerFeed {...props} yaohuoSession={yaohuoSession} accountSurfaceActive={accountSurfaceActive} />
        </QueryTestWrapper>
      );
    await update(restored, true);
    expect(checkRestoredAccount).not.toHaveBeenCalled();
    await update(restored);
    expect(view.queryByText('主题读取失败，请重试')).toBeNull();
    await update({ ...restored });
    expect(checkRestoredAccount.mock.calls).toEqual([['yaohuo']]);
    const failed = { ...restored, restoredAccountPending: undefined, lastError: '核对失败' };
    await update(failed);
    await update({ ...failed });
    expect(view.getByText('暂时无法确认妖火登录状态')).toBeTruthy();
    expect(checkRestoredAccount).toHaveBeenCalledTimes(1);
    await fireEvent.press(await view.findByRole('button', { name: '重试' }));
    expect(checkRestoredAccount.mock.calls).toEqual([['yaohuo'], ['yaohuo', 'retry']]);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('checks restored Yaohuo during aggregate loading and joins it on an explicit refresh', async () => {
    const enabledSources: Source[] = ['v2ex', 'yaohuo'];
    const fetcher = jest.fn(async (url: string) =>
      url.includes('yaohuo.me')
        ? htmlResponse('<div class="listdata"><a href="/bbs-2.html">妖火主题</a></div>')
        : htmlResponse('<div class="cell item"><a class="topic-link" href="/t/901#reply0">公开主题</a></div>')
    );
    const restored = restoredYaohuoSession();
    const session = createLoggedInSession('yaohuo', { currentUser: restored.currentUser });
    const check = Promise.withResolvers<{ status: 'same'; session: typeof session }>();
    const checkRestoredAccount = jest.fn(() => check.promise);
    const screen = (yaohuoSession: typeof restored) => {
      const gateway = createTestFeedGateway(fetcher, {
        enabledSources,
        authenticated: true,
        identityTrust: yaohuoSession.identityTrust
      });
      return (
        <QueryTestWrapper>
          <ControllerFeed {...{ gateway, enabledSources, checkRestoredAccount, yaohuoSession }} />
        </QueryTestWrapper>
      );
    };
    const view = await render(screen(restored));
    await view.findByText('公开主题');
    expect(checkRestoredAccount.mock.calls).toEqual([['yaohuo']]);
    await view.rerender(screen({ ...restored, restoredAccountPending: undefined, isVerifying: true }));
    const reads = () => fetcher.mock.calls.filter(([url]) => url.includes('yaohuo.me'));
    expect(reads()).toHaveLength(0);
    let refresh: Promise<void> | undefined;
    await act(async () => {
      refresh = view.getByLabelText('列表，支持下拉刷新').props.refreshControl.props.onRefresh();
    });
    try {
      expect(checkRestoredAccount.mock.calls).toEqual([['yaohuo']]);
      await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
      expect(reads()).toHaveLength(0);
    } finally {
      await act(async () => {
        check.resolve({ status: 'same', session });
        await refresh;
      });
    }
    await view.rerender(screen(createTestSiteSessionViewModel('yaohuo', session)));
    await view.findByText('妖火主题');
    expect(reads()).toHaveLength(1);
    expect(checkRestoredAccount).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])(
    'keeps the actual visible post and its inset when a pull finishes below the top (present %s)',
    async (present) => {
      mockRefreshLocation.mockClear();
      const enabledSources: Source[] = ['v2ex'];
      const pending = Promise.withResolvers<Response>();
      const page = (ids: number[]) =>
        htmlResponse(
          ids
            .map((id) => `<div class="cell item"><a class="topic-link" href="/t/${id}#reply0">主题第${id}条</a></div>`)
            .join('')
        );
      const fetcher = jest.fn(() => pending.promise).mockResolvedValueOnce(page([1, 2, 3]));
      const view = await renderControllerFeed({
        gateway: createTestFeedGateway(fetcher, { enabledSources }),
        enabledSources
      });
      await view.findByText('主题第2条');
      const list = () => view.getByLabelText('列表，支持下拉刷新');
      let refresh: Promise<void> | undefined;
      await act(async () => {
        refresh = list().props.refreshControl.props.onRefresh();
      });
      await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
      await fireEvent.scroll(list(), scrollEvent(147));
      await act(async () => {
        pending.resolve(page(present ? [4, 1, 2, 3] : [4, 1, 3]));
        await refresh;
      });
      if (present) {
        await view.findByText('主题第4条');
        expect(mockRefreshLocation.mock.calls.map(([index, top]) => [list().props.rows[index].id, top])).toEqual([
          ['2', -15]
        ]);
      } else {
        expect(view.queryByText('主题第4条')).toBeNull();
        expect(view.getByText('主题第2条')).toBeTruthy();
        expect(mockRefreshLocation).not.toHaveBeenCalled();
      }
    }
  );

  it.each([
    { select: 'before', visited: [1, 2] },
    { select: 'before', visited: [5] },
    { select: 'before', visited: [10] },
    { select: 'during', visited: [1, 2] },
    { select: 'during', visited: [5] },
    { select: 'before', visited: [1, 2, 5], backfill: 5 },
    { select: 'during', visited: [1, 2, 3], removed: 5 }
  ])(
    'restores by identity when unread is selected $select a refresh marking $visited read (FEED-02, FEED-04)',
    async ({ select, visited, backfill, removed }) => {
      appQueryClient.clear();
      mockRefreshLocation.mockClear();
      const reading = createDiscourseReadingRuntime({
        queryClient: appQueryClient,
        scope: () => 'linuxdo:7',
        send: async () => undefined,
        onVerificationRequired: () => undefined
      });
      const first = Array.from({ length: 10 }, (_, index) => index + 1);
      const page = (ids: number[], read: number[] = [], missing?: number) =>
        jsonResponse({
          topic_list: {
            topics: ids.map((id, index) => ({
              id,
              title: `主题第${id}条`,
              created_at: new Date(Date.UTC(2026, 9, 10, 12, 0, 0) - index * 60_000).toISOString(),
              posts_count: 2,
              highest_post_number: 2,
              last_read_post_number: id === missing ? undefined : read.includes(id) ? 1 : null
            }))
          }
        });
      const pending = Promise.withResolvers<Response>();
      const batch = Promise.withResolvers<Response>();
      const read = jest.fn(() => pending.promise).mockResolvedValueOnce(page(first, [], backfill));
      const gateway = createTestFeedGateway(
        async (url) => {
          const request = new URL(url);
          if (request.pathname === '/filter.json') return page([]);
          if (request.searchParams.has('topic_ids[]')) return batch.promise;
          return read();
        },
        { authenticated: true, reading }
      );
      const view = await renderControllerFeed({ gateway });
      try {
        await view.findByText('主题第5条');
        if (select === 'before') await fireEvent.press(view.getByText('未读'));
        const list = () => view.getByLabelText('列表，支持下拉刷新');
        const rows = () => (list().props.rows as Topic[]).map((item) => item.id);
        let refresh: Promise<void> | undefined;
        await act(async () => {
          refresh = list().props.refreshControl.props.onRefresh();
        });
        await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
        if (select === 'during') await fireEvent.press(view.getByText('未读'));
        if (backfill) {
          // A delayed batch belongs to the old page. Its result is visible before the refresh lands.
          await act(() => batch.resolve(page([backfill], [backfill])));
          await waitFor(() => expect(rows()).toEqual(first.filter((id) => id !== backfill).map(String)));
          await fireEvent.press(view.getByText('已读'));
          expect(rows()).toEqual([String(backfill)]);
          await fireEvent.press(view.getByText('未读'));
        }
        await fireEvent.scroll(list(), scrollEvent(447));
        await act(async () => {
          pending.resolve(page([99, ...first.filter((id) => id !== removed)], visited));
          await refresh;
        });
        if (removed) {
          expect(rows()).toEqual(first.map(String));
          expect(mockRefreshLocation).not.toHaveBeenCalled();
          return;
        }
        const anchor = backfill ? 6 : 5;
        await waitFor(() => expect(rows()).toEqual([99, ...first].filter((id) => !visited.includes(id)).map(String)));
        expect(mockRefreshLocation.mock.calls.map(([index, top]) => [rows()[index], top])).toEqual(
          visited.includes(anchor) ? [] : [[String(anchor), -15]]
        );
      } finally {
        batch.resolve(page([]));
        pending.resolve(page(first));
        await view.unmount();
        reading.dispose();
      }
    }
  );

  it('reports the first painted posts while other aggregate sources are still pending', async () => {
    const onInitialContentReady = jest.fn();
    const phases: StartupPhase[] = [];
    setStartupTimingRecorder((phase) => phases.push(phase));
    try {
      const view = await render(renderFeed(false, [topic], { feedOutcomeKind: undefined, onInitialContentReady }));
      expect(phases).toContain('feed-content');
      expect(phases).not.toContain('feed-terminal');
      expect(onInitialContentReady).not.toHaveBeenCalled();
      expect(view.queryByText('已经到底了')).toBeNull();
      expect(view.getByText('加载其他来源')).toBeTruthy();
      await view.rerender(
        renderFeed(false, [topic], { feedOutcomeKind: undefined, onInitialContentReady, refreshing: true })
      );
      expect(view.getByLabelText('列表，支持下拉刷新').props.refreshControl.props.refreshing).toBe(true);
      expect(view.getByText(topic.title)).toBeTruthy();
      expectNoTexts(view, '加载其他来源', '已经到底了');
      await view.rerender(renderFeed(false, [topic], { feedOutcomeKind: 'data', onInitialContentReady }));
      expect(phases.at(-1)).toBe('feed-terminal');
      expect(phases.filter((phase) => phase === 'feed-terminal')).toHaveLength(1);
      expect(onInitialContentReady).toHaveBeenCalledTimes(1);
    } finally {
      setStartupTimingRecorder(undefined);
    }
  });

  it('numbers successive displayed pages while draining one NodeSeek response', async () => {
    const enabledSources: Source[] = ['nodeseek'];
    const rows = Array.from(
      { length: 61 },
      (_, i) =>
        `<li class="post-list-item"><div class="post-title"><a href="/post-${i + 1}-1">第 ${i + 1} 帖</a></div><span class="info-last-comment-time"><time datetime="2026-10-01T00:00:00Z"></time></span></li>`
    );
    const fetcher = jest.fn(async () => htmlResponse(`<ul class="post-list">${rows.join('')}</ul>`));
    const gateway = createTestFeedGateway(fetcher, { enabledSources });
    const getFeed = jest.spyOn(gateway, 'getFeed');
    const view = await renderControllerFeed({ enabledSources, gateway });
    await fireEvent.press(view.getByTestId('feed-source-nodeseek'));
    await view.findByText('第 30 帖');
    expect(view.queryByText('第 31 帖')).toBeNull();
    const reads = fetcher.mock.calls.length;
    await fireEvent.press(view.getByRole('button', { name: '加载第 2 页' }));
    await view.findByText('第 60 帖');
    expect(view.queryByText('第 61 帖')).toBeNull();
    await fireEvent.press(view.getByRole('button', { name: '加载第 3 页' }));
    await view.findByText('第 61 帖');
    expect(fetcher).toHaveBeenCalledTimes(reads);
    expect(
      getFeed.mock.calls
        .filter(([input]) => input.source === 'nodeseek')
        .map(([{ page, cursor }]) => [
          page,
          typeof cursor === 'object' && cursor?.kind === 'remainder' ? cursor.items.length : 0
        ])
    ).toEqual([
      [1, 0],
      [1, 31],
      [1, 1]
    ]);
  });

  it('recovers an empty first screen on a new connection, even if the old network fails late', async () => {
    const enabledSources: Source[] = ['v2ex'];
    const pending = Promise.withResolvers<Response>();
    const fetcher = jest
      .fn<() => Promise<Response>>()
      .mockImplementationOnce(() => pending.promise)
      .mockRejectedValueOnce(new TypeError('Network request failed'))
      .mockImplementation(async () =>
        htmlResponse('<div class="cell item"><a class="topic-link" href="/t/901#reply0">联网后可阅读</a></div>')
      );
    const gateway = createTestFeedGateway(fetcher, { enabledSources });
    const screen = (availableNetwork: string | null) => controllerFeed({ enabledSources, gateway, availableNetwork });
    const view = await render(screen('wifi'));
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
    for (const network of ['mobile', 'wifi', 'mobile']) await view.rerender(screen(network));
    expect(fetcher).toHaveBeenCalledTimes(1);
    await act(async () => pending.reject(new TypeError('Network request failed')));
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    await view.findByRole('button', { name: '重试' });
    await view.rerender(screen('mobile'));
    await view.rerender(screen(null));
    expect(fetcher).toHaveBeenCalledTimes(2);
    await view.rerender(screen('mobile'));
    await view.findByText('联网后可阅读');
    await view.rerender(screen('wifi'));
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it('waits for the foreground to replace a timed-out first read when the network becomes ready', async () => {
    const enabledSources: Source[] = ['v2ex'];
    const gateway = createTestFeedGateway(
      async () =>
        htmlResponse('<div class="cell item"><a class="topic-link" href="/t/901#reply0">恢复后的首页</a></div>'),
      { enabledSources }
    );
    const getFeed = jest.spyOn(gateway, 'getFeed').mockResolvedValueOnce({
      items: [],
      errors: { v2ex: { kind: 'ordinary', reason: 'preparation_timeout', message: '读取准备超时', retryable: true } }
    });
    const screen = (availableNetwork: string | null) => controllerFeed({ enabledSources, gateway, availableNetwork });
    const view = await render(screen(null));
    try {
      await view.findByRole('button', { name: '重试' });
      await act(async () => focusManager.setFocused(false));
      await view.rerender(screen('wifi'));
      expect(getFeed).toHaveBeenCalledTimes(1);
      await act(async () => focusManager.setFocused(true));
      await view.findByText('恢复后的首页');
      expect(getFeed).toHaveBeenCalledTimes(2);
    } finally {
      focusManager.setFocused(undefined);
    }
  });

  it.each(['canceled', 'parse'] as const)(
    'does not replay a %s read or a failed user retry on a network change',
    async (reason) => {
      const enabledSources: Source[] = ['v2ex'];
      const fetcher = jest
        .fn<() => Promise<Response>>()
        .mockImplementationOnce(async () => {
          if (reason === 'canceled') throw new RequestCanceledError();
          return htmlResponse('<div id="Main"></div>');
        })
        .mockRejectedValue(new TypeError('Network request failed'));
      const gateway = createTestFeedGateway(fetcher, { enabledSources });
      const screen = (availableNetwork: string) => controllerFeed({ enabledSources, gateway, availableNetwork });
      const view = await render(screen('wifi'));
      await view.findByRole('button', { name: '重试' });
      await view.rerender(screen('mobile'));
      expect(fetcher).toHaveBeenCalledTimes(1);
      await fireEvent.press(view.getByRole('button', { name: '重试' }));
      await view.findByRole('button', { name: '重试' });
      await view.rerender(screen('wifi'));
      expect(fetcher).toHaveBeenCalledTimes(2);
    }
  );

  it.each([
    { enabledSources: ['nodeseek', 'v2ex'] },
    { enabledSources: ['nodeseek', 'linuxdo', 'v2ex', 'yaohuo'] }
  ] satisfies { enabledSources: Source[] }[])(
    'keeps a full page and continuation when V2EX returns an empty shell among $enabledSources (FEED-01/04)',
    async ({ enabledSources }) => {
      const fetcher = jest.fn(async (input: string) => {
        const url = new URL(input);
        const following = url.searchParams.has('page') || url.pathname === '/page-2';
        const ids = Array.from({ length: 30 }, (_, index) => (following ? 31 : 1) + index);
        if (url.hostname === 'www.v2ex.com') return htmlResponse('<div id="Main"></div>');
        if (url.hostname === 'linux.do') {
          if (url.pathname === '/filter.json') return jsonResponse({ topic_list: { topics: [] } });
          const topics = ids.map((i) => ({
            id: i,
            title: `L#${i}`,
            created_at: '2026-05-20T00:00:00Z',
            posts_count: 1
          }));
          return jsonResponse({
            topic_list: { topics, more_topics_url: following ? null : '/latest?order=created&page=1' }
          });
        }
        if (url.hostname === 'www.yaohuo.me') {
          return htmlResponse(
            ids.map((i) => `<div class="listdata"><a href="/bbs-${i}.html">Y#${i}</a></div>`).join('') +
              (following ? '' : '<a href="/bbs/book_list.aspx?action=new&page=2">下一页</a>')
          );
        }
        return htmlResponse(
          ids
            .map(
              (i) => `<li class="post-list-item"><div class="post-title"><a href="/post-${i}-1">N#${i}</a></div></li>`
            )
            .join('') + (following ? '' : '<a href="/page-2">下一页</a>')
        );
      });
      const gateway = createTestFeedGateway(fetcher, { enabledSources, authenticated: true });
      const view = await renderControllerFeed({ enabledSources, gateway });
      await view.findByTestId('feed-outcome-partial-all-default');
      const rows = () => view.getAllByText(/^[NLY]#\d+$/).map((node) => node.props.children);
      expect(rows()).toHaveLength(30);
      expect(view.getByRole('button', { name: '重试 V2EX' })).toBeTruthy();
      expect(view.queryByText('已经到底了')).toBeNull();
      await fireEvent.press(view.getByRole('button', { name: '加载第 2 页' }));
      await waitFor(() => expect(new Set(rows()).size).toBe(60));
      expect(fetcher.mock.calls.filter(([url]) => url.includes('v2ex.com'))).toHaveLength(1);
    }
  );

  it.each([false, true])(
    'interleaves on the first and second pull, first pull before settlement=%s (FEED-01/04)',
    async (early) => {
      const enabledSources: Source[] = ['nodeseek', 'v2ex'];
      const ids = [1, 2, 3];
      const wait = Promise.withResolvers<void>();
      let reads = 0;
      const gateway = createTestFeedGateway(
        async (input) => {
          if (input.includes('nodeseek.com')) {
            if (++reads === 1) await wait.promise;
            return htmlResponse(
              ids
                .map(
                  (i) =>
                    `<li class="post-list-item"><div class="post-title"><a href="/post-${i}-1">N#${i}</a></div><span class="info-last-comment-time"><time datetime="2026-10-01T00:00:00Z"></time></span></li>`
                )
                .join('')
            );
          }
          return htmlResponse(
            ids.map((i) => `<div class="cell item"><a class="topic-link" href="/t/${i}">V#${i}</a></div>`).join('')
          );
        },
        { enabledSources }
      );
      const view = await renderControllerFeed({ enabledSources, gateway });
      await view.findByText('V#1');
      const titles = () => view.getAllByText(/^[NV]#\d+$/).map((node) => node.props.children);
      expect(titles()).toEqual(['V#1', 'V#2', 'V#3']);
      if (!early) {
        await act(async () => wait.resolve());
        await view.findByText('N#1');
        expect(titles().slice(0, 3)).toEqual(['V#1', 'V#2', 'V#3']);
      }
      for (let pull = 0; pull < 2; pull++) {
        await act(async () => view.getByLabelText('列表，支持下拉刷新').props.refreshControl.props.onRefresh());
        if (early && !pull) await act(async () => wait.resolve());
        await waitFor(() => expect(titles()).toEqual(['N#1', 'V#1', 'N#2', 'V#2', 'N#3', 'V#3']));
        expect(reads).toBe(pull + 2);
      }
    }
  );

  it.each([true, false])('rechecks an unconfirmed account on home retry (partial list: %s)', async (partial) => {
    const enabledSources: Source[] = partial ? ['nodeseek', 'v2ex'] : ['nodeseek'];
    const account = createLoggedInSession('nodeseek');
    const unconfirmed = createTestSiteSessionViewModel('nodeseek', {
      ...account,
      identityTrust: 'unknown',
      hasConfirmedAccount: false,
      lastError: '核对失败'
    });
    const checkRestoredAccount = jest
      .fn<FeedRouteRuntimeValue['account']['checkRestoredAccount']>()
      .mockResolvedValueOnce({
        status: 'unknown',
        error: '暂时无法核对',
        errorInfo: { kind: 'permission-denied', message: '暂时无法核对', retryable: false }
      })
      .mockResolvedValueOnce({ status: 'same', session: account });
    const guest = jest.fn(() => htmlResponse('<title>Just a moment...</title>', { status: 403 }));
    const other = jest.fn(() =>
      htmlResponse('<div class="cell item"><a class="topic-link" href="/t/1">仍可阅读</a></div>')
    );
    const screen = (confirmed: boolean) =>
      controllerFeed({
        enabledSources,
        checkRestoredAccount,
        nodeSeekSession: confirmed ? createTestSiteSessionViewModel('nodeseek', account) : unconfirmed,
        gateway: createTestFeedGateway(
          async (url) => {
            if (url.includes('v2ex.com')) return other();
            if (!confirmed) return guest();
            return htmlResponse(
              '<li class="post-list-item"><div class="post-title"><a href="/post-711-1">已核对的首页</a></div></li>'
            );
          },
          { enabledSources, authenticated: true, identityTrust: confirmed ? 'confirmed' : 'unknown' }
        )
      });
    const view = await render(screen(false));
    const retry = () => view.findByRole('button', { name: partial ? '重试 NodeSeek' : '重试' });
    const button = await retry();
    expect(checkRestoredAccount).not.toHaveBeenCalled();
    if (partial) {
      await act(async () => view.getByLabelText('列表，支持下拉刷新').props.refreshControl.props.onRefresh());
      await waitFor(() => expect(other).toHaveBeenCalledTimes(2));
      expect(checkRestoredAccount).not.toHaveBeenCalled();
    }
    const before = guest.mock.calls.length;
    await fireEvent.press(partial ? await retry() : button);
    expect(checkRestoredAccount.mock.calls).toEqual([['nodeseek', 'retry']]);
    if (partial) expect(view.getByText('仍可阅读')).toBeTruthy();
    await fireEvent.press(await retry());
    expect(checkRestoredAccount).toHaveBeenCalledTimes(2);
    expect(guest).toHaveBeenCalledTimes(before);
    await view.rerender(screen(true));
    await view.findByText('已核对的首页');
    if (partial) expect(other).toHaveBeenCalledTimes(2);
  });

  it('keeps guest retries public even when the failed response was a verification page', async () => {
    const enabledSources: Source[] = ['nodeseek'];
    const checkRestoredAccount = jest.fn<FeedRouteRuntimeValue['account']['checkRestoredAccount']>();
    let ready = false;
    const gateway = createTestFeedGateway(
      async () =>
        ready
          ? htmlResponse(
              '<li class="post-list-item"><div class="post-title"><a href="/post-712-1">游客帖子</a></div></li>'
            )
          : htmlResponse('<title>Just a moment...</title>', { status: 403 }),
      { enabledSources, identityTrust: 'none' }
    );
    const view = await renderControllerFeed({
      enabledSources,
      gateway,
      checkRestoredAccount,
      nodeSeekSession: createTestSiteSessionViewModel('nodeseek')
    });
    const retry = await view.findByRole('button', { name: '重试' });
    ready = true;
    await fireEvent.press(retry);
    await view.findByText('游客帖子');
    expect(checkRestoredAccount).not.toHaveBeenCalled();
  });

  it('keeps one verification action and an independent retry after closing linux.do verification (FEED-04)', async () => {
    const enabledSources: Source[] = ['linuxdo', 'nodeseek', 'v2ex'];
    const requestReadVerification = jest.fn<RequestReadVerification>().mockResolvedValue(true);
    const linuxDoRequest = jest.fn(() => htmlResponse('<title>Just a moment...</title>', { status: 403 }));
    let ready = false;
    const gateway = createTestFeedGateway(
      async (input) => {
        if (input.includes('linux.do')) return linuxDoRequest();
        if (input.includes('nodeseek.com')) {
          return ready
            ? htmlResponse(
                '<li class="post-list-item"><div class="post-title"><a href="/post-711-1">NS 已恢复</a></div></li>'
              )
            : new Response('', { status: 503 });
        }
        return htmlResponse('<div class="cell item"><a class="topic-link" href="/t/1">仍可阅读</a></div>');
      },
      { enabledSources, authenticated: true }
    );
    const view = await renderControllerFeed({ enabledSources, gateway, requestReadVerification });
    await view.findByRole('button', { name: '验证 linux.do' });
    expect(view.getByText('仍可阅读')).toBeTruthy();
    expect(view.queryByRole('button', { name: /重试.*linux.do|linux.do.*重试/ })).toBeNull();
    const before = linuxDoRequest.mock.calls.length;
    ready = true;
    await fireEvent.press(view.getByRole('button', { name: '重试 NodeSeek' }));
    await view.findByText('NS 已恢复');
    expect(linuxDoRequest).toHaveBeenCalledTimes(before);
    expect(view.queryByRole('button', { name: '重试 NodeSeek' })).toBeNull();
    await fireEvent.press(view.getByRole('button', { name: '验证 linux.do' }));
    expect(requestReadVerification).toHaveBeenLastCalledWith(
      'linuxdo',
      expect.any(String),
      expect.objectContaining({ explicit: true })
    );
  });

  it('offers one local account action without replacing available posts or opening login automatically', async () => {
    const onAction = jest.fn();
    const accountRecovery = { message: '登录妖火后查看', actionLabel: '登录妖火', onAction };
    const view = await render(
      renderFeed(false, [], { feedSource: 'yaohuo', feedOutcomeKind: 'auth', accountRecovery })
    );
    expect(view.getByText('登录妖火后查看')).toBeTruthy();
    expect(view.queryByRole('button', { name: '重试' })).toBeNull();
    expect(onAction).not.toHaveBeenCalled();
    await fireEvent.press(view.getByRole('button', { name: '登录妖火' }));
    expect(onAction).toHaveBeenCalledTimes(1);
    await view.rerender(
      renderFeed(false, [topic], {
        feedOutcomeKind: 'partial',
        failedFeedSources: ['yaohuo'],
        accountRecovery: { ...accountRecovery, message: '暂时无法确认妖火登录状态', actionLabel: '重试' }
      })
    );
    expect(view.getByText(topic.title)).toBeTruthy();
    expect(view.queryByRole('button', { name: '前往 妖火 重试' })).toBeNull();
    await fireEvent.press(view.getByRole('button', { name: '重试' }));
    expect(onAction).toHaveBeenCalledTimes(2);
  });

  it.each([
    [403, true],
    [403, false],
    [503, true],
    [503, false]
  ] as const)('[FEED-04] preserves a partial refresh recovery for %s when moved=%s', async (status, scroll) => {
    const enabledSources: Source[] = ['v2ex', 'linuxdo'];
    const pending = Promise.withResolvers<void>();
    let fail = false,
      later = 0;
    const fetcher = jest.fn(async (input: string) => {
      const url = new URL(input);
      if (url.hostname === 'www.v2ex.com')
        return htmlResponse(
          Array.from(
            { length: 13 },
            (_, k) =>
              '<div class="cell item"><a class="topic-link" href="/t/' + (k + 470) + '#reply0">V主题' + k + '</a></div>'
          ).join('')
        );
      if (fail) {
        later++;
        await pending.promise;
        return status === 403
          ? new Response('<title>Just a moment...</title>', { status: 403, headers: { 'Content-Type': 'text/html' } })
          : new Response('unavailable', { status: 503 });
      }
      return jsonResponse({
        topic_list: {
          topics: url.searchParams.has('order')
            ? Array.from({ length: 10 }, (_, k) => ({
                id: k + 520,
                title: 'L主题' + k,
                created_at: '2026-10-22T00:00:00Z',
                posts_count: 1
              }))
            : []
        }
      });
    });
    const requestReadVerification = jest.fn<RequestReadVerification>().mockResolvedValue(true);
    const gateway = createTestFeedGateway(fetcher, { enabledSources });
    const view = await renderControllerFeed({ enabledSources, gateway, requestReadVerification });
    try {
      await view.findByText('V主题0');
      await view.findByText('L主题2');
      await waitFor(() => expect(appQueryClient.isFetching()).toBe(0));
      const list = () => view.getByLabelText('列表，支持下拉刷新');
      const index = list().props.rows.findIndex((t: Topic) => t.source === 'linuxdo' && t.id === '522');
      expect(index).toBeGreaterThan(0);
      fail = true;
      let refresh: Promise<void> | undefined;
      await act(async () => {
        refresh = list().props.refreshControl.props.onRefresh();
      });
      await waitFor(() => expect(later).toBeGreaterThan(0));
      if (scroll) await fireEvent.scroll(list(), scrollEvent(32 + index * 100 + 15));
      await act(async () => {
        pending.resolve();
        await refresh;
      });
      await waitFor(() => expect(appQueryClient.isFetching()).toBe(0));
      expect(view.queryByText('V主题0')).toBeTruthy();
      if (scroll) expect(view.queryByText('L主题2')).toBeTruthy();
      const action = status === 403 ? '验证 linux.do' : '重试 linux.do';
      await waitFor(() =>
        expect(requestReadVerification.mock.calls.length || view.queryByRole('button', { name: action })).toBeTruthy()
      );
      fail = false;
      if (!requestReadVerification.mock.calls.length) await fireEvent.press(view.getByRole('button', { name: action }));
      expect(requestReadVerification).toHaveBeenCalledTimes(status === 403 ? 1 : 0);
      if (status === 503) {
        await waitFor(() => expect(view.queryByRole('button', { name: action })).toBeNull());
        expect(view.getByText('L主题2')).toBeTruthy();
      }
    } finally {
      pending.resolve();
      await view.unmount();
    }
  });

  it('offers a retry for the failed source while keeping the successful aggregate posts visible', async () => {
    const enabledSources: Source[] = ['v2ex', 'linuxdo'];
    const available = { ...topic, source: 'v2ex' as const, id: '471', title: 'V2EX 仍可阅读' };
    const recovered = { ...topic, source: 'linuxdo' as const, id: '472', title: 'L 站重试成功' };
    let ready = false;
    const fetcher = jest.fn(async (input: string) => {
      const url = new URL(input);
      if (url.hostname === 'www.v2ex.com')
        return htmlResponse(`<div class="cell item"><a class="topic-link" href="/t/471">${available.title}</a></div>`);
      if (!ready) throw new TypeError('Network request failed');
      const rows = url.searchParams.has('order')
        ? [{ id: 472, title: recovered.title, created_at: '2026-05-21T00:00:00Z', posts_count: 1 }]
        : [];
      return jsonResponse({ topic_list: { topics: rows } });
    });
    const gateway = createTestFeedGateway(fetcher, { enabledSources });
    const view = await renderControllerFeed({ enabledSources, gateway, availableNetwork: 'wifi' });
    await waitFor(() => expect(view.getByText(available.title)).toBeTruthy());
    await view.rerender(controllerFeed({ enabledSources, gateway, availableNetwork: 'mobile' }));
    ready = true;
    await fireEvent.press(view.getByRole('button', { name: '重试 linux.do' }));
    await waitFor(() => expect(view.getByText(recovered.title)).toBeTruthy());
    expect(within(view.getByTestId('feed-topic-first')).getByText(available.title)).toBeTruthy();
    expect(view.queryByRole('button', { name: '重试 linux.do' })).toBeNull();
    expect(fetcher.mock.calls.filter(([url]) => url.includes('v2ex.com'))).toHaveLength(1);
  });

  it('retries only the chosen source after leaving Feed, preserving earlier posts and their cursor (FEED-04)', async () => {
    const enabledSources: Source[] = ['v2ex', 'nodeseek'];
    let ready = false;
    const fetcher = jest.fn(async (input: string) => {
      const url = new URL(input);
      if (url.hostname === 'www.nodeseek.com') {
        if (!ready) return new Response('', { status: 503 });
        return htmlResponse(
          '<li class="post-list-item"><div class="post-title"><a href="/post-42-1">NS 已恢复</a></div></li>'
        );
      }
      if (url.pathname === '/recent')
        return htmlResponse('<div class="cell item"><a class="topic-link" href="/t/32">V2EX 后页</a></div>');
      if (ready) return new Response('', { status: 503 });
      return htmlResponse(
        '<div class="cell item"><a class="topic-link" href="/t/31">V2EX 原帖</a></div><a href="/recent">更多</a>'
      );
    });
    const gateway = createTestFeedGateway(fetcher, { enabledSources });
    const props = { enabledSources, gateway };
    const view = await renderControllerFeed(props);
    await view.findByRole('button', { name: '重试 NodeSeek' });
    await view.rerender(controllerFeed({ ...props, active: false }));
    await view.rerender(controllerFeed(props));
    ready = true;
    await fireEvent.press(view.getByRole('button', { name: '重试 NodeSeek' }));
    await view.findByText('NS 已恢复');
    expect(view.getByText('V2EX 原帖')).toBeTruthy();
    expect(fetcher.mock.calls.filter(([url]) => url.includes('v2ex.com'))).toHaveLength(1);
    await fireEvent.press(view.getByRole('button', { name: '加载第 2 页' }));
    await view.findByText('V2EX 后页');
    expect(fetcher.mock.calls.filter(([url]) => url.includes('nodeseek.com'))).toHaveLength(2);
  });

  it.each(['unavailable', 'verification'] as const)(
    'shows a retry action after an initial %s response and preserves recovered posts if refresh fails',
    async (failure) => {
      appQueryClient.clear();
      let failing = true;
      const fetcher = jest.fn(async () => {
        if (failing) {
          return failure === 'verification'
            ? new Response('<title>Just a moment...</title>', { status: 403, headers: { 'Content-Type': 'text/html' } })
            : new Response('unavailable', { status: 503 });
        }
        return Response.json({
          topic_list: {
            topics: [
              { id: 901, title: '重试后的最新主题', slug: 'fresh', created_at: '2026-10-22T00:00:00Z', posts_count: 1 }
            ]
          }
        });
      });
      const requestReadVerification = jest.fn<RequestReadVerification>().mockResolvedValue(true);
      const gateway = createTestFeedGateway(fetcher, { authenticated: true });
      const view = await renderControllerFeed({ gateway, requestReadVerification, availableNetwork: 'wifi' });
      const message = failure === 'verification' ? '需要登录或验证，请完成后重试。' : '主题读取失败，请重试。';
      try {
        await waitFor(() => expect(view.getByText(message)).toBeTruthy());
        expectNoTexts(view, '暂无主题', '当前筛选没有匹配主题');
        if (failure === 'verification')
          expect(requestReadVerification).toHaveBeenCalledWith('linuxdo', expect.any(String), expect.any(Object));
        else expect(requestReadVerification).not.toHaveBeenCalled();
        const initialRequests = fetcher.mock.calls.length;
        await view.rerender(controllerFeed({ gateway, requestReadVerification, availableNetwork: 'mobile' }));
        expect(fetcher).toHaveBeenCalledTimes(initialRequests);
        failing = false;
        await fireEvent.press(view.getByRole('button', { name: '重试' }));
        await waitFor(() => expect(view.getByText('重试后的最新主题')).toBeTruthy());
        expect(fetcher.mock.calls.length).toBeGreaterThan(initialRequests);
        expect(view.queryByText(message)).toBeNull();
        failing = true;
        const list = view.getByLabelText('列表，支持下拉刷新');
        await act(async () => {
          const refresh = list.props.refreshControl.props.onRefresh();
          list.props.onScroll(scrollEvent(447));
          await refresh;
        });
        await waitFor(() =>
          expect(
            view.getByTestId(`feed-outcome-${failure === 'verification' ? 'auth' : 'partial'}-all-default`)
          ).toBeTruthy()
        );
        expect(view.getByText('重试后的最新主题')).toBeTruthy();
        expect(view.getByText(message)).toBeTruthy();
        expect(view.getByRole('button', { name: '重试' })).toBeTruthy();
      } finally {
        await view.unmount();
        appQueryClient.clear();
      }
    }
  );
  it.each(['data', 'error'] as const)(
    'retains the list host during a cold same-source filter ending in %s',
    async (outcome) => {
      const initial = { feedSource: 'linuxdo' as const, enabledFeedSources: ['linuxdo'] as const };
      const view = await render(renderFeed(false, [{ ...topic, source: 'linuxdo' }], initial));
      const mounts = mockFlashListMountCount;
      const host = view.getByLabelText('列表，支持下拉刷新');
      const onRefresh = jest.fn();
      mockFeedCellsReady = false;
      const filtered = () => ({ ...initial, feedFilters: { ...defaultFeedFilters, linuxdo: 'new-topics' as const } });
      await view.rerender(renderFeed(true, [], filtered()));
      expect(view.queryByText(topic.title)).toBeNull();
      const settled = () =>
        renderFeed(false, outcome === 'data' ? [{ ...topic, source: 'linuxdo', title: 'new result' }] : [], {
          ...filtered(),
          feedOutcomeKind: outcome,
          onRefresh
        });
      await view.rerender(settled());
      expect(mockFlashListMountCount).toBe(mounts);
      if (outcome === 'data') {
        const scene = within(view.getByTestId('mock-feed-scene-linuxdo'));
        expect(scene.getByLabelText('加载中')).toBeVisible();
        mockFeedCellsReady = true;
        await view.rerender(settled());
        expect(scene.getByText('new result')).toBeVisible();
        expect(scene.queryByLabelText('加载中')).toBeNull();
      } else {
        expect(view.getByLabelText('列表，支持下拉刷新')).toBe(host);
        await fireEvent.press(view.getByRole('button', { name: '重试' }));
        expect(onRefresh).toHaveBeenCalledTimes(1);
      }
    }
  );

  it('reports empty readiness once after the actual empty state has laid out', async () => {
    const onInitialContentReady = jest.fn();
    const view = await render(renderFeed(true, [], { onInitialContentReady }));

    expect(onInitialContentReady).not.toHaveBeenCalled();
    await view.rerender(renderFeed(false, [], { onInitialContentReady }));
    expect(onInitialContentReady).not.toHaveBeenCalled();
    await fireEvent(view.getByTestId('feed-empty-state'), 'layout');
    await fireEvent(view.getByTestId('feed-empty-state'), 'layout');
    expect(onInitialContentReady).toHaveBeenCalledTimes(1);
    await view.rerender(renderFeed(false, [], { feedSource: 'linuxdo', onInitialContentReady }));
    await fireEvent(view.getByTestId('feed-empty-state'), 'layout');
    expect(onInitialContentReady).toHaveBeenCalledTimes(1);
  });
});

function FeedSourceHarness({ onSourceChange }: { onSourceChange?: (source: FeedSource) => void }) {
  const [feedSource, setFeedSource] = useState<FeedSource>('all');
  return renderFeed(feedSource !== 'all', feedSource === 'all' ? [topic] : [], {
    categories,
    feedSource,
    onFeedSourceChange: (source) => {
      onSourceChange?.(source);
      setFeedSource(source);
    }
  });
}

function FeedFilterHarness() {
  const [{ categoryFilter, feedSource }, setFeedSelection] = useState<{
    categoryFilter: string;
    feedSource: FeedSource;
  }>({
    categoryFilter: '',
    feedSource: 'all'
  });
  const [readingFilter, setReadingFilter] = useState<ReadingFilter>('all');
  const [feedFilters, setFeedFilters] = useState<FeedFilterState>({ ...defaultFeedFilters });
  const changeSource = (source: FeedSource) => {
    setFeedSelection({ categoryFilter: '', feedSource: source });
  };
  const changeFeedFilter = (filter: SourceFeedFilter) => {
    if (feedSource === 'v2ex' || feedSource === 'linuxdo' || feedSource === 'nodeseek') {
      setFeedFilters((current) => ({ ...current, [feedSource]: filter }) as FeedFilterState);
    }
  };

  return renderFeed(false, [topic], {
    categories,
    categoryFilter,
    feedFilters,
    feedFilter:
      feedSource === 'v2ex' || feedSource === 'linuxdo' || feedSource === 'nodeseek'
        ? feedFilters[feedSource]
        : undefined,
    feedOutcomeKind: 'data',
    feedSource,
    readingFilter,
    onCategoryChange: (value) => setFeedSelection((current) => ({ ...current, categoryFilter: value })),
    onFeedFilterChange: changeFeedFilter,
    onFeedSourceChange: changeSource,
    onReadingFilterChange: setReadingFilter
  });
}

function scrollEvent(y: number, contentHeight = 3000, viewportHeight = 1000) {
  return {
    nativeEvent: {
      contentOffset: { y },
      contentSize: { height: contentHeight },
      layoutMeasurement: { height: viewportHeight }
    }
  };
}

describe('Feed loading', () => {
  async function openLatestFeed() {
    appQueryClient.clear();
    const items = [createTestTopic('linuxdo', '1', { title: '原有主题', createdAt: '2026-08-14T00:00:00Z' })];
    const visible = createTestTopic('linuxdo', '41', { title: '确认可见', createdAt: '2026-08-15T00:00:00Z' });
    const watch = jest.fn<ReadGateway['watchLinuxDoNewTopics']>((listener) => {
      if (listener.cursor !== undefined) listener.onCaughtUp?.();
    });
    const load = jest.fn<ReadGateway['getLinuxDoNewTopics']>(async () => ({ items: [visible], errors: {} }));
    const gateway = {
      ...createTestFeedGateway(async () => new Response('{}')),
      getFeed: async () => ({ items, errors: {}, hasMore: false }),
      watchLinuxDoNewTopics: watch,
      getLinuxDoNewTopics: load
    };
    const screen = (active = true, verifying = false) => (
      <QueryTestWrapper>
        <ControllerFeed gateway={gateway} active={active} accountSurfaceActive={verifying} />
      </QueryTestWrapper>
    );
    const view = await render(screen());
    await fireEvent.press(view.getByTestId('feed-source-linuxdo'));
    await waitFor(() => expect(watch).toHaveBeenCalledTimes(1));
    const list = () => view.getByTestId('feed-outcome-data-linuxdo-latest');
    const { id, createdAt } = visible;
    const publish = () => act(() => watch.mock.calls.at(-1)![0].onTopics([{ id, createdAt }], 51));
    return { view, screen, list, publish, watch, load };
  }

  it.each(['source', 'category'])(
    'shows new posts at the top after changing %s without a scroll to zero',
    async (change) => {
      const { view, list, publish, watch } = await openLatestFeed();
      const oldScroll = list().props.onScroll;
      await fireEvent.scroll(list(), scrollEvent(700));
      if (change === 'source') {
        await fireEvent.press(view.getByTestId('feed-source-all'));
        await fireEvent.press(view.getByTestId('feed-source-linuxdo'));
      } else {
        await fireEvent.press(view.getByLabelText('开发调优'));
      }
      await waitFor(() => expect(watch).toHaveBeenCalledTimes(2));
      // A final scroll event from the previous category may arrive after programmatic scrolling.
      if (change === 'category') await act(() => oldScroll(scrollEvent(700)));
      await publish();
      expect(view.queryByText('查看 1 个新帖')).toBeTruthy();
    }
  );

  it('counts publications immediately, waits for catch-up and reads just the newest page on tap', async () => {
    const { view, screen, watch, load } = await openLatestFeed();
    const published = Array.from({ length: 65 }, (_, i) =>
      createTestTopic('linuxdo', String(101 + i), {
        title: '新帖样本 ' + (i + 1),
        createdAt: new Date(Date.UTC(2026, 7, 15, 0, i)).toISOString()
      })
    );
    const messages = published.map(({ id, createdAt }) => ({ id, createdAt }));
    const page = Promise.withResolvers<Awaited<ReturnType<ReadGateway['getLinuxDoNewTopics']>>>();
    load.mockReturnValueOnce(page.promise);
    await act(() => watch.mock.calls[0]![0].onTopics(messages.slice(0, 31), 31));
    expect(view.getByRole('button', { name: '查看 31 个新帖' })).toBeEnabled();
    expect(load).not.toHaveBeenCalled();
    await view.rerender(screen(false));
    watch.mockImplementationOnce(() => undefined);
    await view.rerender(screen());
    const resumed = watch.mock.calls.at(-1)![0];
    expect(resumed.cursor).toBe(31);
    await act(() => resumed.onTopics(messages.slice(28).reverse(), 65));
    await fireEvent.press(view.getByRole('button', { name: '正在加载新帖…', disabled: true }));
    await act(() => resumed.onCaughtUp?.());
    const banner = view.getByRole('button', { name: '查看 65 个新帖' });
    expect(load).not.toHaveBeenCalled();
    expect(view.queryByText(/^新帖样本 /)).toBeNull();
    expect(view.getByText('原有主题')).toBeTruthy();
    await fireEvent.press(banner);
    await fireEvent.press(view.getByRole('button', { name: '正在加载新帖…', disabled: true }));
    expect(load).toHaveBeenCalledTimes(1);
    // The newest publication is hidden on the homepage. Only the returned rows may enter the feed.
    await act(() => page.resolve({ items: published.slice(-31, -1).reverse(), errors: {} }));
    await waitFor(() => expect(view.getAllByText(/^新帖样本 /)).toHaveLength(30));
    expect(within(view.getByTestId('feed-topic-first')).getByText('新帖样本 64')).toBeTruthy();
    expect(view.queryByText('新帖样本 65')).toBeNull();
    expect(within(view.getByTestId('feed-row-linuxdo:1')).getByText('原有主题')).toBeTruthy();
    expect(load).toHaveBeenCalledTimes(1);
    const request = load.mock.calls[0]![0];
    expect('background' in request && request.background).toBeFalsy();
    expect(request.ids).toHaveLength(60);
    expect(new Set(request.ids)).toEqual(new Set(published.slice(-60).map((item) => item.id)));
    await act(() => resumed.onTopics(messages, 66));
    expect(view.queryByText(/查看 \d+ 个新帖/)).toBeNull();
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('resumes linux.do at the saved cursor without revisiting a category or reopening the credential page', async () => {
    appQueryClient.clear();
    const items = [createTestTopic('linuxdo', '1', { title: '原有主题', createdAt: '2026-08-14T00:00:00Z' })];
    const page = Promise.withResolvers<Response>();
    const reads = jest.fn(() => page.promise);
    const positions: number[] = [];
    const busSignals: AbortSignal[] = [];
    let published = false;
    const gateway = {
      ...createTestFeedGateway(
        async (url, init) => {
          if (String(url) === 'https://linux.do/latest') return reads();
          const cursor = Number(new URLSearchParams(String(init?.body)).get('/new'));
          positions.push(cursor);
          busSignals.push(init!.signal!);
          if (cursor < 0)
            return withResponseUrl(jsonResponse([{ channel: '/__status', data: { '/new': 0 } }]), String(url));
          if (cursor === 0 && published)
            return withResponseUrl(
              jsonResponse([
                {
                  channel: '/new',
                  message_id: 1,
                  data: {
                    message_type: 'new_topic',
                    topic_id: 41,
                    payload: { category_id: 4, created_at: '2026-08-15T00:00:00Z', archetype: 'regular' }
                  }
                }
              ]),
              String(url)
            );
          return new Promise<never>(() => {});
        },
        { authenticated: true }
      ),
      getFeed: async () => ({ items, errors: {}, hasMore: false }),
      getLinuxDoNewTopics: async () => ({ items: [createTestTopic('linuxdo', '41', { title: '已确认' })], errors: {} })
    };
    jest.spyOn(secureRandom, 'nativeSecureRandomHex').mockResolvedValue('a'.repeat(32));
    const view = await renderControllerFeed({ gateway });
    try {
      await fireEvent.press(view.getByTestId('feed-source-linuxdo'));
      await waitFor(() => expect(reads).toHaveBeenCalledTimes(1));
      await fireEvent.press(view.getByLabelText('开发调优'));
      await waitFor(() => expect(view.getByLabelText('开发调优，已选择')).toBeTruthy());
      await fireEvent.press(within(view.getByTestId('feed-secondary-linuxdo')).getByLabelText('全部'));
      await act(async () =>
        page.resolve(
          withResponseUrl(
            htmlResponse(
              '<meta name="shared_session_key" content="test-only"><script type="application/json" id="data-preloaded">' +
                '{"siteSettings":{"long_polling_base_url":"https://ping.ldstatic.com"}}</script>'
            ),
            'https://linux.do/latest'
          )
        )
      );
      await waitFor(() => expect(positions).toEqual([-1, 0]));
      expect(reads).toHaveBeenCalledTimes(1);
      await fireEvent.scroll(view.getByTestId('feed-outcome-data-linuxdo-latest'), scrollEvent(0.5));
      await act(async () => focusManager.setFocused(false));
      expect(busSignals[1]!.aborted).toBe(false);
      published = true;
      await act(async () => focusManager.setFocused(true));
      await waitFor(() => expect(positions[2]).toBe(0));
      expect(busSignals[1]!.aborted).toBe(true);
      expect(reads).toHaveBeenCalledTimes(1);
      expect(view.getByText('查看 1 个新帖')).toBeTruthy();
      expect(view.getByText('原有主题')).toBeTruthy();
    } finally {
      await view.unmount();
      focusManager.setFocused(undefined);
    }
  });

  it.each(['momentumScrollEnd', 'scrollEndDrag'])(
    'uses the native %s position even when the last scroll sample was above zero',
    async (endEvent) => {
      const { view, list, publish } = await openLatestFeed();
      try {
        await fireEvent.scroll(list(), scrollEvent(634));
        await fireEvent.scroll(list(), scrollEvent(50));
        await fireEvent(list(), endEvent, scrollEvent(0));
        await act(async () => focusManager.setFocused(false));
        await publish();
        await act(async () => focusManager.setFocused(true));
        await waitFor(() => expect(view.getByRole('button', { name: '查看 1 个新帖' })).toBeTruthy());
        expect(view.getByText('原有主题')).toBeTruthy();
      } finally {
        await view.unmount();
        focusManager.setFocused(undefined);
      }
    }
  );

  it('keeps ordinary linux.do topics readable and retries an incomplete pin lookup in place (FEED-04)', async () => {
    appQueryClient.clear();
    let ready = false;
    const row = { id: 931, title: '普通帖仍可读', created_at: '2026-05-21T00:00:00Z', posts_count: 1 };
    const pin = { ...row, id: 932, title: '置顶已恢复', pinned: true, pinned_globally: true };
    const gateway = createTestFeedGateway(
      async (input) => {
        if (new URL(input).pathname === '/filter.json') {
          return ready ? jsonResponse({ topic_list: { topics: [pin] } }) : new Response('', { status: 503 });
        }
        return jsonResponse({ topic_list: { topics: [row] } });
      },
      { authenticated: true }
    );
    const view = await renderControllerFeed({ gateway });
    try {
      await fireEvent.press(view.getByTestId('feed-source-linuxdo'));
      await waitFor(() => expect(view.getByText(row.title)).toBeTruthy());
      ready = true;
      await fireEvent.press(view.getByRole('button', { name: '置顶未更新，点击重试' }));
      await waitFor(() => expect(view.getByText(pin.title)).toBeTruthy());
      expect(view.getByText(row.title)).toBeTruthy();
      expect(view.queryByText('置顶未更新，点击重试')).toBeNull();
    } finally {
      await view.unmount();
      appQueryClient.clear();
    }
  });

  it('discards a late global pin after opening a linux.do category (FEED-04)', async () => {
    appQueryClient.clear();
    const late = Promise.withResolvers<Response>();
    const row = { id: 941, title: '普通主题', created_at: '2026-05-21T00:00:00Z', posts_count: 1 };
    const pin = { ...row, id: 942, title: '全站公告', pinned: true, pinned_globally: true };
    const categoryRow = { ...row, id: 943, title: '分区主题', category_id: 4 };
    const categoryPin = { ...categoryRow, id: 944, title: '分区公告', pinned: true };
    let refresh = false;
    const slow = jest.fn(() => late.promise);
    const gateway = createTestFeedGateway(
      async (input) => {
        const url = new URL(input);
        if (url.pathname === '/filter.json') {
          if (url.searchParams.get('q') === 'in:pinned =category:dev')
            return jsonResponse({ topic_list: { topics: [categoryPin] } });
          return refresh ? slow() : jsonResponse({ topic_list: { topics: [pin] } });
        }
        return jsonResponse({
          categories: [{ id: 4, name: '开发调优', slug: 'dev' }],
          topic_list: { topics: [url.searchParams.has('category') ? categoryRow : row] }
        });
      },
      { authenticated: true }
    );
    const view = await renderControllerFeed({ gateway });
    try {
      await fireEvent.press(view.getByTestId('feed-source-linuxdo'));
      await waitFor(() => expect(view.getByText(pin.title)).toBeTruthy());
      refresh = true;
      await act(async () => {
        void view.getByLabelText('列表，支持下拉刷新').props.refreshControl.props.onRefresh();
      });
      await waitFor(() => expect(slow).toHaveBeenCalledTimes(1));
      await fireEvent.press(view.getByLabelText('开发调优'));
      await waitFor(() => expect(view.getByText(categoryPin.title)).toBeTruthy());
      await act(async () => late.resolve(jsonResponse({ topic_list: { topics: [pin] } })));
      expect(view.getByText(categoryPin.title)).toBeTruthy();
      expect(view.getByText(categoryRow.title)).toBeTruthy();
      expect(view.queryByText(pin.title)).toBeNull();
      expect(view.queryByText('置顶未更新，点击重试')).toBeNull();
    } finally {
      late.resolve(jsonResponse({ topic_list: { topics: [] } }));
      await view.unmount();
      appQueryClient.clear();
    }
  });

  it('defers an arriving linux.do header until the reader returns to the top', async () => {
    const items = [createTestTopic('linuxdo', '1', { title: '原有主题' })];
    const header = (count: number) =>
      renderFeed(false, items, {
        feedSource: 'linuxdo',
        feedFilter: 'latest',
        feedOutcomeKind: 'data',
        newTopics: { count, loading: false, onPress: jest.fn() },
        pinIndex: count ? 'incomplete' : undefined
      });
    const view = await render(header(0));
    const list = () => view.getByTestId('feed-outcome-data-linuxdo-latest');
    await fireEvent.scroll(list(), scrollEvent(700));
    await view.rerender(header(5));
    expect(view.queryByText('查看 5 个新帖')).toBeNull();
    expect(view.queryByText('置顶未更新，点击重试')).toBeNull();
    await fireEvent.scroll(list(), scrollEvent(0));
    expect(view.getByRole('button', { name: '查看 5 个新帖' })).toBeTruthy();
    expect(view.getByRole('button', { name: '置顶未更新，点击重试' })).toBeTruthy();
    await fireEvent.scroll(list(), scrollEvent(700));
    expect(view.getByText('查看 5 个新帖')).toBeTruthy();
  });

  afterEach(cleanup);

  it('opens a list topic only once when the card is pressed twice before navigation settles', async () => {
    const onOpenTopic = jest.fn();
    const view = await render(renderFeed(false, [topic], { onOpenTopic }));
    const topicCard = view.getByTestId('feed-topic-first');
    const now = jest.spyOn(performance, 'now').mockReturnValue(1_000);

    await fireEvent.press(topicCard);
    await fireEvent.press(topicCard);

    expect(onOpenTopic).toHaveBeenCalledTimes(1);

    now.mockReturnValue(1_500);
    await fireEvent.press(topicCard);
    expect(onOpenTopic).toHaveBeenCalledTimes(2);
  });

  it('renders the enabled sources in user order and exposes a recoverable all-disabled state', async () => {
    const onManageContentSources = jest.fn();
    const onFeedSourceChange = jest.fn();
    const orderedFeed = (enabledFeedSources: Source[]) =>
      renderFeed(false, [topic], {
        enabledFeedSources,
        feedSource: 'v2ex',
        onFeedSourceChange,
        onManageContentSources
      });
    const view = await render(orderedFeed(['nodeseek', 'v2ex']));

    expect(mockTabViewProps?.navigationState.routes.map((route) => route.key)).toEqual(['all', 'nodeseek', 'v2ex']);
    expect(view.getAllByTestId(/^feed-source-(all|nodeseek|v2ex)$/).map((tab) => tab.props.testID)).toEqual([
      'feed-source-all',
      'feed-source-nodeseek',
      'feed-source-v2ex'
    ]);
    expect(view.queryByTestId('feed-source-linuxdo')).toBeNull();
    expect(view.getByTestId('feed-source-v2ex').props.accessibilityState).toMatchObject({ selected: true });

    await view.rerender(orderedFeed(['v2ex', 'nodeseek']));

    expect(mockTabViewProps?.navigationState.routes.map((route) => route.key)).toEqual(['all', 'v2ex', 'nodeseek']);
    expect(view.getByTestId('feed-source-v2ex').props.accessibilityState).toMatchObject({ selected: true });
    expect(onFeedSourceChange).not.toHaveBeenCalled();

    await view.rerender(
      renderFeed(false, [topic], {
        enabledFeedSources: [],
        feedOutcomeKind: 'empty',
        onManageContentSources
      })
    );

    expect(mockTabViewProps?.navigationState.routes.map((route) => route.key)).toEqual(['all']);
    expect(view.queryByText('topic')).toBeNull();
    expect(view.getByTestId('recoverable-empty-state')).toBeTruthy();
    expect(view.getByText('尚未启用内容源')).toBeTruthy();
    expect(view.queryByLabelText('列表，支持下拉刷新')).toBeNull();
    await fireEvent.press(view.getByLabelText('前往更多管理'));
    expect(onManageContentSources).toHaveBeenCalledTimes(1);
  });

  it('prelays each secondary navigation and commits only the final native selection once', async () => {
    const onFeedSourceChange = jest.fn();
    const view = await render(<FeedSourceHarness onSourceChange={onFeedSourceChange} />);
    const incomingScene = within(view.getByTestId('mock-feed-scene-v2ex'));

    expect(view.getByTestId('feed-source-all').props.accessibilityState).toMatchObject({ selected: true });
    expect(view.getByLabelText('未读')).toBeTruthy();
    expect(incomingScene.getByLabelText('加载中')).toBeTruthy();
    expect(
      within(view.getByTestId('feed-secondary-v2ex', { includeHiddenElements: true })).getByText('问与答', {
        includeHiddenElements: true
      })
    ).toBeTruthy();

    await act(async () => mockPagerPosition.setValue(0.9));

    expect(view.getByTestId('feed-source-all').props.accessibilityState).toMatchObject({ selected: true });
    expect(view.getByLabelText('未读')).toBeTruthy();
    expect(onFeedSourceChange).not.toHaveBeenCalled();

    await act(async () => mockTabViewProps?.onIndexChange(1));

    expect(view.getByTestId('feed-source-v2ex').props.accessibilityState).toMatchObject({ selected: true });
    expect(view.getByLabelText('问与答')).toBeEnabled();
    expect(view.queryByLabelText('未读')).toBeNull();
    expect(incomingScene.getByLabelText('加载中')).toBeTruthy();
    expect(onFeedSourceChange).toHaveBeenCalledTimes(1);
    expect(onFeedSourceChange).toHaveBeenCalledWith('v2ex');
    await act(async () => mockTabViewProps?.onIndexChange(1));

    expect(onFeedSourceChange).toHaveBeenCalledTimes(1);
  });

  it('projects saved sorting per scene and blocks inactive filters while closing menus on swipe', async () => {
    const onCategoryChange = jest.fn();
    const onFeedFilterChange = jest.fn();
    const view = await render(
      renderFeed(false, [], {
        categories,
        categoryFilter: '4',
        feedSource: 'linuxdo',
        feedFilter: 'hot',
        feedFilters: { ...defaultFeedFilters, linuxdo: 'hot', v2ex: 'latest' },
        onCategoryChange,
        onFeedFilterChange
      })
    );
    const incoming = within(view.getByTestId('feed-secondary-v2ex', { includeHiddenElements: true }));
    expect(incoming.getByText('最新', { includeHiddenElements: true })).toBeTruthy();
    expect(incoming.getByLabelText('全部，已选择', { includeHiddenElements: true })).toBeTruthy();
    expect(incoming.queryByText('开发调优', { includeHiddenElements: true })).toBeNull();
    await fireEvent.press(incoming.getByLabelText('问与答', { includeHiddenElements: true }));
    await fireEvent.press(incoming.getByLabelText('列表筛选', { includeHiddenElements: true }));
    expectNoCalls({ onCategoryChange, onFeedFilterChange });
    expect(view.queryByLabelText('所有')).toBeNull();

    await fireEvent.press(view.getByLabelText('列表筛选'));
    expect(view.getByLabelText('所有')).toBeTruthy();
    await act(async () => mockTabViewProps?.onSwipeStart?.());
    expect(view.queryByLabelText('所有')).toBeNull();
    expect(view.getByLabelText('开发调优，已选择')).toBeTruthy();
  });

  it('animates the silent skeleton only for the active feed source until it has data', async () => {
    const view = await render(renderFeed(true, []));
    const skeleton = (source: FeedSource) =>
      within(view.getByTestId(`mock-feed-scene-${source}`)).queryByTestId('content-loading-placeholder');
    const preloaded = skeleton('v2ex');

    expect(skeleton('all')).toBeVisible();
    expect(skeleton('v2ex')).toBeVisible();
    expect(view.queryByText('加载中')).toBeNull();
    expect(mockRepeatAnimation).toHaveBeenCalledTimes(1);
    expect(mockRepeatAnimation.mock.calls[0][0]).not.toBe(true);

    await view.rerender(renderFeed(true, [], { active: false }));
    expect(skeleton('all')).toBeTruthy();
    expect(skeleton('v2ex')).toBeTruthy();
    expect(mockRepeatAnimation).toHaveBeenCalledTimes(1);

    await view.rerender(renderFeed(true, [], { feedSource: 'v2ex' }));
    expect(skeleton('all')).toBeTruthy();
    expect(skeleton('v2ex')).toBeVisible();
    expect(skeleton('v2ex') === preloaded).toBe(true);
    expect(view.queryByText('加载中')).toBeNull();
    expect(mockRepeatAnimation).toHaveBeenCalledTimes(2);

    await view.rerender(renderFeed(false, [topic], { feedSource: 'v2ex' }));
    expect(skeleton('v2ex')).toBeNull();
    expect(skeleton('all')).toBeTruthy();
  });

  it('opens a Feed topic from its title and keeps its source, access rules and reading metadata visible', async () => {
    jest.replaceProperty(Platform, 'OS', 'android');
    const onOpenTopic = jest.fn();
    const richTopic: Topic = {
      source: 'linuxdo',
      id: 'rich-feed-topic',
      title: '完整列表样式',
      author: 'Q',
      authorLevelLabel: 'LV 2',
      category: '开发调优',
      url: 'https://linux.do/t/rich-feed-topic',
      createdAt: '2026-07-14T00:00:00.000Z',
      displayTimeText: '今天 08:00',
      replyCount: 23,
      viewCount: 456,
      excerpt: '宽松密度下显示的主题摘要',
      tags: ['Android', '测试', '回归', '第四个标签'],
      pinned: true,
      duplicateSources: ['V2EX', 'NodeSeek'],
      accessRequirement: {
        type: 'level',
        label: '等级限制',
        detail: '需要等级达到 2 才能查看'
      }
    };
    const view = await render(
      renderFeed(false, [richTopic], {
        onOpenTopic,
        topicStateIndex: createTopicListItemStateStore({
          favorites: {
            'linuxdo:rich-feed-topic': { topic: richTopic, savedAt: '2026-07-14T00:00:00.000Z' }
          },
          history: {
            'linuxdo:rich-feed-topic': { topic: richTopic, savedAt: '2026-07-14T00:00:00.000Z' }
          },
          settings: { listDensity: 'loose' }
        })
      })
    );
    const activeScene = within(view.getByTestId('mock-feed-scene-all'));

    expectTexts(activeScene, 'linux.do', '置顶', '开发调优', '需 Lv2', 'Android', '测试', '回归');
    expect(activeScene.queryByText('第四个标签')).toBeNull();
    expectTexts(activeScene, '+1', 'Q · LV 2 · 已收藏', '同链：V2EX、NodeSeek');
    expectLabels(activeScene, 'avatar source linuxdo', '回复统计图标', '浏览统计图标');
    expectTexts(activeScene, '23', '456', '宽松密度下显示的主题摘要');
    const card = activeScene.getByRole('button', { name: /^完整列表样式/ });
    expect(StyleSheet.flatten(card.props.style).opacity).toBeUndefined();
    expect(card.props.nativeBackgroundAndroid).toBeUndefined();
    await fireEvent.press(card);
    expect(onOpenTopic.mock.calls).toEqual([[richTopic]]);
  });

  it('shows the NodeSeek carousel with an aggregate reading filter and replaces it on category change', async () => {
    const enabledSources: Source[] = ['nodeseek'];
    const requestedPaths: string[] = [];
    const categoryResponses: Record<string, { id: number; title: string }> = {
      '/': { id: 90, title: '首页轮播帖' },
      '/categories/daily': { id: 91, title: '日常版轮播帖' },
      '/categories/tech': { id: 92, title: '技术版轮播帖' }
    };
    const fetcher = async (url: string) => {
      const path = new URL(url).pathname;
      requestedPaths.push(path);
      const selected = categoryResponses[path];
      if (!selected) throw new Error('Unexpected NodeSeek path');
      const payload = Buffer.from(
        JSON.stringify({
          allCategory: [
            { key: 'daily', cn_text: '日常' },
            { key: 'tech', cn_text: '技术' }
          ],
          rotateTopics: [{ postId: selected.id, titleText: selected.title }]
        })
      ).toString('base64');
      return new Response(
        `<script>${payload}</script><div id="topic-carousel"></div><ul class="post-list"><li><a href="/post-200-1">普通主题</a></li></ul>`,
        { headers: { 'Content-Type': 'text/html' } }
      );
    };
    const gateway = createTestFeedGateway(fetcher, {
      enabledSources,
      userAgent: 'test',
      includeLinuxDoUserAgent: false
    });
    const view = await renderControllerFeed({
      catalogCategories: [...categories, { source: 'nodeseek', id: 'tech', name: '技术' }],
      enabledSources,
      gateway
    });
    await fireEvent.press(view.getByText('未读'));
    expect(view.getByLabelText('未读，已选择')).toBeTruthy();
    await fireEvent.press(view.getByTestId('feed-source-nodeseek'));
    await waitFor(() => expect(view.getByText('首页轮播帖')).toBeTruthy());
    await fireEvent.press(view.getByText('日常'));
    await waitFor(() => expect(view.getByText('日常版轮播帖')).toBeTruthy());
    expect(view.queryByText('首页轮播帖')).toBeNull();
    await fireEvent.press(view.getByText('技术'));
    await waitFor(() => expect(view.getByText('技术版轮播帖')).toBeTruthy());
    expect(view.queryByText('日常版轮播帖')).toBeNull();
    await fireEvent.press(view.getByText('日常'));
    await waitFor(() => expect(view.getByText('日常版轮播帖')).toBeTruthy());
    expect(view.queryByText('技术版轮播帖')).toBeNull();
    expect(requestedPaths).toEqual(expect.arrayContaining(['/categories/daily', '/categories/tech']));
    await fireEvent.press(view.getByTestId('feed-source-all'));
    expect(view.getByLabelText('未读，已选择')).toBeTruthy();
  });

  it('keeps NodeSeek carousel cards at one height and opens the full topic from an ellipsized title', async () => {
    const first = {
      ...topic,
      source: 'nodeseek' as const,
      id: '91',
      pinned: true,
      tags: ['轮播标签'],
      title: '轮播帖第一条的完整长标题，用于验证省略号只影响卡片里的显示'
    };
    const second = { ...first, id: '90', title: '轮播帖第二条' };
    const regular = { ...first, id: '10', pinned: false, title: '普通主题' };
    const onOpenTopic = jest.fn();
    const props = { feedSource: 'nodeseek' as const, carouselTopics: [first, second], onOpenTopic };
    const view = await render(renderFeed(false, [regular], props));
    const carousel = view.getByTestId('feed-topic-carousel');
    const size = StyleSheet.flatten(carousel.props.style);
    await fireEvent(carousel, 'layout', layoutEvent(size.width, size.height));
    const dots = view.getByLabelText('轮播帖，第 1 条，共 2 条');
    expectNoLabels(view, '上一条轮播帖', '下一条轮播帖');
    const pinnedCard = view.getByRole('button', { name: new RegExp(first.title) });
    expect(within(pinnedCard).queryByText('NodeSeek')).toBeNull();
    expect(within(pinnedCard).getByText('轮播标签')).toBeTruthy();
    expect(within(pinnedCard).getByText(first.title)).toHaveProp('numberOfLines', 1);
    expect(within(pinnedCard).getByText(first.title)).toHaveProp('ellipsizeMode', 'tail');
    expect(pinnedCard).toHaveStyle({ height: size.height - StyleSheet.flatten(dots.props.style).height });
    await fireEvent.press(pinnedCard);
    expect(onOpenTopic).toHaveBeenCalledWith(first);
    expect(within(view.getByTestId('feed-topic-first')).getByText(regular.title)).toHaveProp('numberOfLines', 2);

    await view.rerender(renderFeed(false, [regular], { ...props, readingFilter: 'unread' }));
    expect(view.getByTestId('feed-topic-carousel')).toBeTruthy();
    await view.rerender(renderFeed(false, [regular], { ...props, feedSource: 'all' }));
    expect(view.queryByTestId('feed-topic-carousel')).toBeNull();
  });

  it('schedules NodeSeek autoplay only while the feed is focused and motion is enabled', async () => {
    const schedule = jest.spyOn(global, 'setTimeout');
    const cancel = jest.spyOn(global, 'clearTimeout');
    const first = { ...topic, source: 'nodeseek' as const, id: '91', title: '第一条置顶帖' };
    const second = { ...first, id: '90', title: '第二条置顶帖' };
    const props = { feedSource: 'nodeseek' as const, carouselTopics: [first, second] };
    const rows = [{ ...first, id: '10', title: '普通主题' }];
    const screen = (active: boolean) => renderFeed(false, rows, { ...props, active });
    const view = await render(screen(false));
    expect(schedule).not.toHaveBeenCalledWith(expect.any(Function), 4000);
    await view.rerender(screen(true));
    expect(schedule).toHaveBeenCalledWith(expect.any(Function), 4000);
    const lastSlideTimer = schedule.mock.calls.findLastIndex(([, delay]) => delay === 4000);
    const timer = schedule.mock.results[lastSlideTimer]!.value;
    cancel.mockClear();
    await view.rerender(screen(false));
    expect(cancel.mock.calls).toContainEqual([timer]);
    schedule.mockClear();
    mockReducedMotion = true;
    await view.rerender(screen(true));
    expect(schedule).not.toHaveBeenCalledWith(expect.any(Function), 4000);
  });

  it('lets pull-to-refresh block the list scroll gesture', async () => {
    const { NativeProxy } = jest.requireActual<
      typeof import('react-native-gesture-handler/lib/typescript/v3/NativeProxy')
    >('react-native-gesture-handler/lib/module/v3/NativeProxy');
    const createHandler = jest.spyOn(NativeProxy, 'createGestureHandler');
    const configureHandler = jest.spyOn(NativeProxy, 'setGestureHandlerConfig');
    const configureRelations = jest.spyOn(NativeProxy, 'configureRelations');
    const frames = captureAnimationFrames();

    const view = await render(renderFeed(false, [topic]));
    await frames.flushAll();

    expect(view.getByTestId('feed-outcome-data-all-default').props.nestedScrollEnabled).toBe(false);

    const nativeTags = createHandler.mock.calls
      .filter(([name]) => name === 'NativeViewGestureHandler')
      .map(([, tag]) => tag);
    const scrollTag = configureHandler.mock.calls.find(
      ([, config]) => config.testID === 'feed-outcome-data-all-default'
    )?.[0];
    expect(nativeTags).toContain(scrollTag);
    const relations = new Map(configureRelations.mock.calls);
    const refreshTag = nativeTags.find((tag) => relations.get(tag)?.blocksHandlers?.includes(scrollTag!));
    expect(relations.get(refreshTag!)).toMatchObject({ blocksHandlers: [scrollTag] });
    expect(relations.get(scrollTag!)).toMatchObject({ blocksHandlers: [] });
  });

  it('keeps the bottom bar sampling the active Feed scene when switching between mounted sources', async () => {
    const screen = (feedSource: FeedSource) => (
      <NavigationBackdropProvider>
        {renderFeed(false, [topic], { feedSource })}
        <NavigationGlass variant="control" />
      </NavigationBackdropProvider>
    );
    const view = await render(screen('all'));
    const backdrop = () => view.getByTestId('navigation-glass-control').props.blurTarget?.current;
    const initial = backdrop();
    expect(initial).toBeTruthy();
    for (const source of ['v2ex', 'linuxdo', 'nodeseek', 'yaohuo', 'all'] as const) {
      await view.rerender(screen(source));
      expect(Object.is(backdrop(), initial)).toBe(true);
      const action = view.queryByTestId('feed-create-topic-action', { includeHiddenElements: true });
      if (action) {
        const glass = within(action).getByTestId('navigation-glass', { includeHiddenElements: true });
        expect(Object.is(glass.props.blurTarget?.current, initial)).toBe(true);
      }
    }
  });

  it('keeps the create action on the Feed backdrop when Search takes over the bottom bar', async () => {
    const screen = (feedActive: boolean) => (
      <NavigationBackdropProvider>
        {renderFeed(false, [topic], { active: feedActive })}
        <NavigationBackdropTarget active={!feedActive}>
          <View />
        </NavigationBackdropTarget>
        <NavigationGlass variant="control" />
      </NavigationBackdropProvider>
    );
    const view = await render(screen(true));
    const createGlass = () =>
      within(view.getByTestId('feed-create-topic-action', { includeHiddenElements: true })).getByTestId(
        'navigation-glass',
        { includeHiddenElements: true }
      );
    const tabGlass = () => view.getByTestId('navigation-glass-control');
    const feedTarget: unknown = createGlass().props.blurTarget?.current;
    expect(feedTarget).toBeTruthy();
    expect(tabGlass().props.blurTarget?.current).toBe(feedTarget);

    await view.rerender(screen(false));

    expect(tabGlass().props.blurTarget?.current).toBeTruthy();
    expect(tabGlass().props.blurTarget?.current === feedTarget).toBe(false);
    expect(createGlass().props.blurTarget?.current === feedTarget).toBe(true);
  });

  it('hides creation on downward scrolling, reveals it upward and restores it when returning', async () => {
    const onCreateTopic = jest.fn();
    mockActionOpacityTiming.mockImplementation(() => 0.4);
    const view = await render(renderFeed(false, [topic], { onCreateTopic }));
    const actionOpacity = () =>
      getNativeAnimatedStyle(view.getByTestId('feed-create-topic-action', { includeHiddenElements: true })).opacity;
    const scroll = async (y: number) =>
      act(async () => {
        view.getByTestId('feed-outcome-data-all-default').props.onScroll(scrollEvent(y));
      });
    expect(view.queryByLabelText('回到顶部')).toBeNull();
    expect(view.getByLabelText('发帖')).toBeTruthy();
    expect(view.queryByText('发帖')).toBeNull();
    await scroll(0);
    const initialPagerRenders = mockFeedPagerRenders;
    await scroll(500);
    await waitFor(() => expect(mockActionOpacityTiming).toHaveBeenCalledWith(0, { duration: 160 }));
    expect(view.queryByLabelText('发帖')).toBeNull();
    const hiddenButton = view.getByLabelText('发帖', { includeHiddenElements: true });
    expect(hiddenButton).toBeDisabled();
    expect(StyleSheet.flatten(hiddenButton.props.style).opacity ?? 1).toBe(1);
    expect(
      view.getByTestId('feed-create-topic-action', { includeHiddenElements: true }).props.needsOffscreenAlphaCompositing
    ).toBe(true);
    const hiddenActionStyle = StyleSheet.flatten(
      view.getByTestId('feed-create-topic-action', { includeHiddenElements: true }).props.style
    );
    expect(hiddenActionStyle.transform).toBeUndefined();
    await scroll(495);
    expect(view.queryByLabelText('发帖')).toBeNull();
    await scroll(470);
    await waitFor(() => expect(mockActionOpacityTiming).toHaveBeenCalledWith(1, { duration: 160 }));
    expect(mockFeedPagerRenders - initialPagerRenders).toBe(0);
    await fireEvent.press(view.getByLabelText('发帖'));
    expect(onCreateTopic).toHaveBeenCalledTimes(1);
    await scroll(550);
    expect(view.queryByLabelText('发帖')).toBeNull();
    await waitFor(() => expect(actionOpacity()).toBe(0.4));
    await view.rerender(renderFeed(false, [topic], { active: false, onCreateTopic }));
    expect(view.queryByLabelText('发帖')).toBeNull();
    await waitFor(() => expect(actionOpacity()).toBe(0));
    await fireEvent.press(view.getByLabelText('发帖', { includeHiddenElements: true }));
    expect(onCreateTopic).toHaveBeenCalledTimes(1);
    await view.rerender(renderFeed(false, [topic], { active: true, onCreateTopic }));
    expect(view.getByLabelText('发帖')).toBeTruthy();
    await waitFor(() => expect(actionOpacity()).toBe(0.4));
  });

  it('hides creation for V2EX and restores it when switching to a supported source', async () => {
    const view = await render(renderFeed(false, [topic]));
    await view.rerender(renderFeed(false, [], { enabledFeedSources: ['v2ex'] }));
    expect(view.queryByLabelText('发帖')).toBeNull();
    await view.rerender(renderFeed(false, [], { enabledFeedSources: [] }));
    expect(view.queryByLabelText('发帖')).toBeNull();
    await view.rerender(renderFeed(false, [topic], { enabledFeedSources: ['linuxdo'] }));
    expect(view.getByLabelText('发帖')).toBeTruthy();
    await fireEvent.scroll(view.getByTestId('feed-outcome-data-all-default'), scrollEvent(0));
    await fireEvent.scroll(view.getByTestId('feed-outcome-data-all-default'), scrollEvent(640));
    expect(view.queryByLabelText('发帖')).toBeNull();

    await view.rerender(renderFeed(true, [], { feedSource: 'v2ex' }));
    expect(view.queryByTestId('feed-create-topic-action')).toBeNull();
    await view.rerender(renderFeed(false, [topic], { feedSource: 'v2ex' }));
    expect(view.getByTestId('mock-feed-first-visible')).toBeTruthy();
    expect(view.queryByTestId('feed-create-topic-action')).toBeNull();
    await view.rerender(renderFeed(true, [], { feedSource: 'linuxdo' }));
    expect(view.getByLabelText('发帖')).toBeTruthy();
    await view.rerender(renderFeed(false, [topic], { feedSource: 'linuxdo' }));
    expect(view.getByLabelText('发帖')).toBeTruthy();
  });

  it('resets stable lists for reading and category selections', async () => {
    const frames = captureAnimationFrames();
    const view = await render(<FeedFilterHarness />);
    const scrollAway = async (testID: string) => {
      await act(async () => {
        view.getByTestId(testID).props.onScroll(scrollEvent(640, 1600, 800));
      });
      expect(view.queryByTestId('mock-feed-first-visible')).toBeNull();
    };
    const expectStableReset = async (trigger: () => Promise<unknown>) => {
      const mountsBeforeSelection = mockFlashListMountCount;
      mockFlashListScrollToOffset.mockClear();
      await trigger();
      expect(mockFlashListScrollToOffset).toHaveBeenCalledTimes(1);
      expect(mockFlashListScrollToOffset).toHaveBeenCalledWith({ offset: 0, animated: false });
      expect(mockFlashListMountCount).toBe(mountsBeforeSelection);
      expect(view.getByTestId('mock-feed-first-visible')).toBeTruthy();
      await frames.flushAll();
      expect(mockFlashListScrollToOffset).toHaveBeenCalledTimes(2);
      expect(mockFlashListScrollToOffset).toHaveBeenNthCalledWith(2, { offset: 0, animated: false });
      expect(view.getByTestId('mock-feed-first-visible')).toBeTruthy();
    };

    await scrollAway('feed-outcome-data-all-default');
    await expectStableReset(() => fireEvent.press(view.getByText('未读')));

    await fireEvent.press(view.getByTestId('feed-source-v2ex'));
    await frames.drain();
    await scrollAway('feed-outcome-data-v2ex-all');
    await expectStableReset(() => fireEvent.press(view.getByLabelText('问与答')));
  });

  it('keeps aggregate reading filters local after scrolling and returning from a topic but paginates a single site', async () => {
    appQueryClient.clear();
    const enabledSources: Source[] = ['v2ex'];
    const gateway = createTestFeedGateway(async () => Response.json({}), { enabledSources });
    const getFeed = jest
      .spyOn(gateway, 'getFeed')
      .mockResolvedValueOnce({ items: [topic], errors: {}, hasMore: true, nextPage: 2 })
      .mockResolvedValueOnce({ items: [topic], errors: {}, hasMore: true, nextPage: 2 })
      .mockResolvedValue({ items: [createTestTopic('v2ex', '2', { title: '第二页' })], errors: {}, hasMore: false });
    const dispatch = jest.fn();
    const visited = { [topicKey(topic)]: true };
    const index = createTopicListItemStateStore(readerData);
    const screen = (active: boolean) => (
      <QueryTestWrapper>
        <ControllerFeed
          active={active}
          gateway={gateway}
          enabledSources={enabledSources}
          dispatch={dispatch}
          index={index}
        />
      </QueryTestWrapper>
    );
    const view = await render(screen(true));
    try {
      await waitFor(() => expect(view.getByText('加载第 2 页')).toBeTruthy());
      await fireEvent.press(view.getByText('未读'));
      expect(view.getByLabelText('未读，已选择')).toBeTruthy();
      expect(view.queryByText('加载第 2 页')).toBeNull();
      const list = view.getByLabelText('列表，支持下拉刷新');
      await fireEvent(list, 'scrollBeginDrag');
      await fireEvent.scroll(list, scrollEvent(900, 1800));
      await fireEvent.press(view.getByText(topic.title));
      expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ payload: { name: 'Topic', params: { topic } } }));
      await view.rerender(screen(false));
      await act(() => index.setIndex({ ...readerData, history: visited, favorites: visited }));
      await view.rerender(screen(true));
      expect(view.queryByText(topic.title)).toBeNull();
      expect(view.getByText('当前筛选没有匹配主题')).toBeTruthy();
      for (const label of ['已读', '收藏']) {
        await fireEvent.press(view.getByText(label));
        expect(view.getByText(topic.title)).toBeTruthy();
        expect(view.queryByText('加载第 2 页')).toBeNull();
      }
      await act(() => index.setIndex({ ...readerData, history: visited }));
      expect(view.queryByText(topic.title)).toBeNull();
      await act(() => index.setIndex({ ...readerData, history: visited, favorites: visited }));
      expect(view.getByText(topic.title)).toBeTruthy();
      expect(getFeed).toHaveBeenCalledTimes(1);
      await fireEvent.press(view.getByTestId('feed-source-v2ex'));
      await waitFor(() => expect(view.getByText('加载第 2 页')).toBeTruthy());
      await fireEvent.press(view.getByText('加载第 2 页'));
      await waitFor(() => expect(view.getByText('第二页')).toBeTruthy());
      expect(getFeed.mock.calls.map(([{ source, page }]) => [source, page])).toEqual([
        ['all', 1],
        ['v2ex', 1],
        ['v2ex', 2]
      ]);
    } finally {
      await view.unmount();
      appQueryClient.clear();
    }
  });

  it.each(['failure', 'cancellation', 'success'] as const)(
    'resumes feed pagination after %s before observer state commits without skipping its cursor',
    async (outcome) => {
      appQueryClient.clear();
      const fetcher = jest.fn(async () => Response.json({ topic_list: { topics: [] } }));
      const gateway = authenticatedFeedGateway(fetcher);
      const page = Promise.withResolvers<Awaited<ReturnType<ReadGateway['getFeed']>>>();
      const secondPage = {
        items: [{ ...topic, id: '2', title: '第二页主题' }],
        errors: {},
        hasMore: true,
        nextPage: 3
      };
      const getFeed = jest
        .spyOn(gateway, 'getFeed')
        .mockResolvedValueOnce({ items: [topic], errors: {}, hasMore: true, nextPage: 2 })
        .mockImplementationOnce(() => page.promise)
        .mockResolvedValue({
          items: [{ ...topic, id: '3', title: '恢复后的主题' }],
          errors: {},
          hasMore: false,
          nextPage: null
        });
      const view = await renderControllerFeed({ gateway });
      const notifications: (() => void)[] = [];
      const nearEndEvent = scrollEvent(900, 1800);
      try {
        await waitFor(() => expect(view.getByText('加载第 2 页')).toBeTruthy());
        notifyManager.setScheduler((callback) => notifications.push(callback));
        await fireEvent(view.getByLabelText('列表，支持下拉刷新'), 'scrollBeginDrag');
        await fireEvent.scroll(view.getByLabelText('列表，支持下拉刷新'), nearEndEvent);
        await act(async () => {
          if (outcome === 'failure') page.reject(new Error('第二页快速失败'));
          else if (outcome === 'cancellation') await appQueryClient.cancelQueries();
          else page.resolve(secondPage);
          for (let index = 0; index < 40; index += 1) await Promise.resolve();
        });
        expect(getFeed.mock.calls.map(([request]) => request.page)).toEqual([1, 2]);
        if (outcome === 'success') {
          await fireEvent.press(view.getByText('加载第 2 页'));
          expect(getFeed.mock.calls.map(([request]) => request.page)).toEqual([1, 2]);
        } else if (outcome === 'failure') {
          await fireEvent.scroll(view.getByLabelText('列表，支持下拉刷新'), {
            nativeEvent: { ...nearEndEvent.nativeEvent, contentOffset: { y: 1000 } }
          });
          expect(getFeed.mock.calls.map(([request]) => request.page)).toEqual([1, 2]);
        }
        notifyManager.setScheduler(defaultScheduler);
        await act(async () => notifications.splice(0).forEach((notify) => notify()));
        if (outcome === 'failure') {
          expect(view.getByText(/第二页快速失败/)).toBeTruthy();
          expect(view.getByRole('button', { name: '重试加载第 2 页' })).toBeTruthy();
        }
        if (outcome === 'success') await fireEvent.press(view.getByText('加载第 3 页'));
        else {
          await fireEvent(view.getByLabelText('列表，支持下拉刷新'), 'scrollBeginDrag');
          await fireEvent.scroll(view.getByLabelText('列表，支持下拉刷新'), nearEndEvent);
        }
        expect(getFeed.mock.calls.map(([request]) => request.page)).toEqual([1, 2, outcome === 'success' ? 3 : 2]);
        await waitFor(() => expect(view.getByText('恢复后的主题')).toBeTruthy());
        if (outcome === 'cancellation') {
          await act(async () => page.resolve(secondPage));
          expect(view.queryByText('第二页主题')).toBeNull();
        }
        expect(view.getByText(topic.title)).toBeTruthy();
      } finally {
        notifyManager.setScheduler(defaultScheduler);
        await act(async () => {
          notifications.splice(0).forEach((notify) => notify());
          await appQueryClient.cancelQueries();
          page.resolve(secondPage);
        });
        await view.unmount();
      }
    }
  );

  it('pauses automatic pagination after failure until the user drags the list again', async () => {
    const onLoadMore = jest.fn<() => void>();
    const view = await render(paginatedFeed(onLoadMore));
    await view.rerender(paginatedFeed(onLoadMore, { loadMoreFailureSignal: 1 }));
    const list = view.getByTestId('feed-outcome-data-all-default');
    const nearEndEvent = scrollEvent(900, 1800);

    await act(async () => list.props.onScroll(nearEndEvent));
    expect(onLoadMore).not.toHaveBeenCalled();

    await act(async () => list.props.onScrollBeginDrag());
    await act(async () => list.props.onScroll(nearEndEvent));
    expect(onLoadMore).toHaveBeenCalledTimes(1);
  });

  it('keeps an old feed settlement from unlocking a replacement source request', async () => {
    const oldRequest = Promise.withResolvers<unknown>();
    const currentRequest = Promise.withResolvers<unknown>();
    const onLoadMore = jest
      .fn<() => Promise<unknown>>()
      .mockReturnValueOnce(oldRequest.promise)
      .mockReturnValueOnce(currentRequest.promise)
      .mockResolvedValue('stale');
    const view = await render(paginatedFeed(onLoadMore));
    await fireEvent.press(view.getByText('加载第 2 页'));
    await view.rerender(paginatedFeed(onLoadMore, { feedSource: 'linuxdo' }));
    await fireEvent.press(view.getByText('加载第 2 页'));
    expect(onLoadMore).toHaveBeenCalledTimes(2);
    await act(async () => oldRequest.resolve('failed'));
    await fireEvent.press(view.getByText('加载第 2 页'));
    expect(onLoadMore).toHaveBeenCalledTimes(2);
    await act(async () => currentRequest.reject(new Error('replacement canceled')));
    await fireEvent.press(view.getByText('加载第 2 页'));
    expect(onLoadMore).toHaveBeenCalledTimes(3);
  });

  it('keeps reading, category and per-site sort filters on their supported surfaces', async () => {
    const view = await render(<FeedFilterHarness />);

    await fireEvent.press(view.getByText('未读'));
    expect(view.getByLabelText('未读，已选择')).toBeTruthy();
    expect(view.queryByLabelText('列表筛选')).toBeNull();
    await fireEvent.press(view.getByText('已读'));
    expect(view.getByLabelText('已读，已选择')).toBeTruthy();
    await fireEvent.press(view.getByText('收藏'));
    expect(view.getByLabelText('收藏，已选择')).toBeTruthy();
    await fireEvent.press(within(view.getByTestId('feed-secondary-all')).getByLabelText('全部'));
    expect(view.getByTestId('feed-source-all').props.accessibilityState).toMatchObject({ selected: true });
    expect(within(view.getByTestId('feed-secondary-all')).getByLabelText('全部，已选择')).toBeTruthy();

    await fireEvent.press(view.getByTestId('feed-source-v2ex'));
    await fireEvent.press(view.getByLabelText('列表筛选'));
    expect(view.getByLabelText('最热')).toBeTruthy();
    await fireEvent.press(view.getByLabelText('最新'));
    expect(view.getByText('最新')).toBeTruthy();
    await fireEvent.press(view.getByLabelText('问与答'));
    expect(view.queryByLabelText('列表筛选')).toBeNull();
    await fireEvent.press(view.getAllByLabelText('全部')[1]);
    expect(view.getByLabelText('列表筛选')).toBeTruthy();
    expect(view.getByText('最新')).toBeTruthy();

    await fireEvent.press(view.getByTestId('feed-source-linuxdo'));
    await fireEvent.press(view.getByLabelText('列表筛选'));
    expect(view.getByText('新')).toBeTruthy();
    expectLabels(view, '所有', '话题', '回复');
    await fireEvent.press(view.getByLabelText('所有'));
    expect(view.getByText('新·所有')).toBeTruthy();
    await pressLabels(view, '列表筛选', '热门', '开发调优');
    expect(view.getByLabelText('列表筛选')).toBeTruthy();
    expect(view.getByText('热门')).toBeTruthy();

    await fireEvent.press(view.getByTestId('feed-source-nodeseek'));
    await pressLabels(view, '列表筛选', '新评论');
    expect(view.getByText('新评论')).toBeTruthy();
    await fireEvent.press(view.getByLabelText('日常'));
    expect(view.getByLabelText('列表筛选')).toBeTruthy();
    expect(view.getByText('新评论')).toBeTruthy();
    await pressLabels(view, '列表筛选', '新帖子');
    expect(view.getByText('新帖子')).toBeTruthy();

    await fireEvent.press(view.getByTestId('feed-source-yaohuo'));
    await fireEvent.press(view.getByLabelText('妖火茶馆'));
    expect(view.getByLabelText('妖火茶馆，已选择')).toBeTruthy();
    expect(view.queryByLabelText('列表筛选')).toBeNull();
  });

  it('hands off to the footer load-more button after linux.do overlap budget exhaustion and recovers after a 503 load-more error', async () => {
    appQueryClient.clear();
    const makeRow = (id: number) => ({
      id,
      slug: `topic-${id}`,
      title: `主题 ${id}`,
      created_at: new Date(Date.UTC(2026, 9, 10, 12, 0, 0) - id * 60_000).toISOString(),
      posts_count: 1
    });
    let failPage7Once = true;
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
      if (upstreamPage >= 1 && upstreamPage <= 6) {
        const start = (upstreamPage - 1) * 5 + 1;
        return Response.json({
          topic_list: {
            topics: Array.from({ length: 5 }, (_, index) => makeRow(start + index)),
            more_topics_url: `/latest?order=created&page=${upstreamPage + 1}`
          }
        });
      }
      if (upstreamPage === 7 && failPage7Once) {
        failPage7Once = false;
        return new Response('unavailable', { status: 503 });
      }
      return Response.json({
        topic_list: {
          topics: [makeRow(31), makeRow(32)],
          more_topics_url: null
        }
      });
    });
    const gateway = createTestFeedGateway(fetcher, { identityTrust: 'none' });
    const view = await renderControllerFeed({ gateway });
    try {
      await waitFor(() => expect(view.getByText('主题 1')).toBeTruthy());
      await fireEvent.press(view.getByTestId('feed-source-linuxdo'));
      await waitFor(() => expect(view.getByText('加载第 2 页')).toBeTruthy());

      requestedPages.length = 0;
      await fireEvent.press(view.getByText('加载第 2 页'));
      await waitFor(() => expect(view.getByText('加载第 3 页')).toBeTruthy());
      expect(requestedPages).toEqual(['1', '2', '3', '4', '5', '6']);
      expect(view.getByText('主题 1')).toBeTruthy();

      requestedPages.length = 0;
      const list = view.getByLabelText('列表，支持下拉刷新');
      await act(async () => list.props.onScrollBeginDrag());
      await fireEvent.scroll(list, scrollEvent(900, 1800));
      expect(requestedPages).toEqual([]);
      await fireEvent.press(view.getByText('加载第 3 页'));
      await waitFor(() => expect(view.getByText('重试加载第 3 页')).toBeTruthy());
      expect(requestedPages).toEqual(['7']);
      expect(view.getByText('主题 1')).toBeTruthy();

      requestedPages.length = 0;
      await fireEvent.press(view.getByText('重试加载第 3 页'));
      await waitFor(() => expect(view.getByText('主题 31')).toBeTruthy());
      expect(requestedPages).toEqual(['7']);
      expect(view.getByText('主题 32')).toBeTruthy();
      expect(view.getByTestId('feed-end-of-list')).toBeTruthy();
    } finally {
      await view.unmount();
      appQueryClient.clear();
    }
  });

  it('defaults NodeSeek category feed to replyTime from App Feed state and preserves toggled sort across pagination (#22)', async () => {
    appQueryClient.clear();
    const requestedUrls: string[] = [];
    const makeListHtml = (prefix: string, page: number) => `
      <ul class="post-list">
        <li class="post-list-item">
          <div class="post-title"><a href="/post-${page * 100 + 1}-1">${prefix} 第${page}页</a></div>
          <a href="/categories/daily">日常</a>
        </li>
      </ul>
      ${page === 1 ? '<a class="pager-next" href="/categories/daily/page-2">下一页</a>' : ''}
    `;
    const fetcher = jest.fn(async (input: string) => {
      requestedUrls.push(input);
      const url = new URL(input);
      const sort = url.searchParams.get('sortBy') || 'default';
      if (url.pathname === '/categories/daily/page-2') {
        return new Response(makeListHtml(`日常(${sort})`, 2));
      }
      if (url.pathname === '/categories/daily') {
        return new Response(makeListHtml(`日常(${sort})`, 1));
      }
      return new Response(makeListHtml(`全部(${sort})`, 1));
    });
    const gateway = createTestFeedGateway(fetcher, { enabledSources: ['nodeseek'], identityTrust: 'none' });
    const view = await renderControllerFeed({ enabledSources: ['nodeseek'], gateway });
    try {
      await waitFor(() => expect(view.getByText('全部(postTime) 第1页')).toBeTruthy());
      await fireEvent.press(view.getByTestId('feed-source-nodeseek'));
      await waitFor(() => expect(view.getByText('新帖子')).toBeTruthy());

      requestedUrls.length = 0;
      await fireEvent.press(view.getByLabelText('日常'));
      await waitFor(() => expect(view.getByText('日常(replyTime) 第1页')).toBeTruthy());
      expect(requestedUrls).toEqual(['https://www.nodeseek.com/categories/daily?sortBy=replyTime']);
      expect(view.getByText('新评论')).toBeTruthy();

      requestedUrls.length = 0;
      await pressLabels(view, '列表筛选', '新帖子');
      await waitFor(() => expect(view.getByText('日常(postTime) 第1页')).toBeTruthy());
      expect(requestedUrls).toEqual(['https://www.nodeseek.com/categories/daily?sortBy=postTime']);
      expect(view.getByText('新帖子')).toBeTruthy();

      requestedUrls.length = 0;
      await fireEvent.press(view.getByText('加载第 2 页'));
      await waitFor(() => expect(view.getByText('日常(postTime) 第2页')).toBeTruthy());
      expect(requestedUrls).toEqual(['https://www.nodeseek.com/categories/daily/page-2?sortBy=postTime']);

      await fireEvent.press(within(view.getByTestId('feed-secondary-nodeseek')).getByLabelText('全部'));
      await waitFor(() => expect(view.getByText('新帖子')).toBeTruthy());
    } finally {
      await view.unmount();
      appQueryClient.clear();
    }
  });
});
