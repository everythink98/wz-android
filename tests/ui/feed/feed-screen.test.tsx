import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { cleanup } from '@testing-library/react-native';
import { pressLabels, pressTexts, act, fireEvent, render, within, waitFor } from '../render';
import React, { useState } from 'react';
import { Animated, Platform, StyleSheet, View } from 'react-native';
import { BottomTabBarHeightContext } from '@react-navigation/bottom-tabs';
import { getNativeAnimatedStyle } from '../nativeHostMocks';
import { createEmptyReaderData } from '@/domain/reader/readerData';
import { projectContentSourcePreferences } from '@/domain/reader/contentSourcePreferences';
import { FeedScreen } from '@/features/feed/FeedScreen';
import { useFeedController } from '@/features/feed/useFeedController';
import { createReadGateway, type ReadGateway } from '@/sources/readGateway';
import { appQueryClient } from '@/platform/query/serverState';
import { defaultScheduler, focusManager, notifyManager } from '@tanstack/react-query';
import * as secureRandom from '@/platform/android/secureRandom';
import { htmlResponse, jsonResponse, withResponseUrl } from '../../helpers/jsonResponse';
import { QueryTestWrapper } from '../QueryTestWrapper';
import { setStartupTimingRecorder, type StartupPhase } from '@/platform/diagnostics/startupTiming';
import { createTheme } from '@/ui/theme/tokens';
import { createTopicListItemStateIndex } from '@/domain/forum/topicListItemState';
import { defaultFeedFilters } from '@/domain/forum/feedOptions';
import { NavigationBackdropProvider, NavigationBackdropTarget, NavigationGlass } from '@/ui/navigation/NavigationGlass';
import * as loadingPlaceholder from '@/ui/controls/ContentLoadingPlaceholder';
import type { ReadingFilter } from '@/domain/forum/feed';
import type { Category, FeedFilterState, FeedSource, Source, SourceFeedFilter, Topic } from '@/domain/forum/models';
import type { ReadRecovery } from '@/platform/query/readRecovery';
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
  renderLazyPlaceholder?: (input: { route: { key: string } }) => React.ReactNode;
  renderScene: (input: { route: { key: string } }) => React.ReactNode;
};

let mockTabViewProps: MockTabViewProps | null = null;
let mockPagerPosition: Animated.Value;
let mockFlashListMountCount = 0;
let mockFeedPagerRenders = 0;
const mockFlashListRenderItemByTopicId = new Map<string, unknown>();
const mockFlashListScrollToOffset = jest.fn<(options: { animated: boolean; offset: number }) => void>();
const mockActionOpacityTiming = jest.fn<(value: unknown, options?: unknown) => unknown>((value) => value);
const mockRepeatAnimation = jest.fn((reverse?: boolean) => reverse);
let mockFeedCellsReady = true;
let mockReducedMotion = false;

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
    includeMappingHelper: (_item: unknown, index: number) => String(index),
    containerComponent: (props: Record<string, any>) => props.renderScrollComponent ?? NativeScrollView,
    onRender: (props: Record<string, any>) => {
      const data: Topic[] = props.data ?? [];
      if (data[0]) mockFlashListRenderItemByTopicId.set(data[0].id, props.renderItem);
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
          getLayout: () => (data.length && cellsReady ? { isHeightMeasured: true } : undefined),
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
const theme = createTheme(readerData.settings);
const topicStateIndex = createTopicListItemStateIndex(readerData);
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

function renderFeed(
  busy: boolean,
  feedItems: Topic[],
  overrides: Partial<React.ComponentProps<typeof FeedScreen>> & {
    enabledFeedSources?: readonly Source[];
    onManageContentSources?: () => void;
  } = {}
) {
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

const defaultControllerSources: Source[] = ['linuxdo'];

function createTestFeedGateway(
  fetcher: Parameters<typeof createReadGateway>[0]['fetcher'],
  options: {
    enabledSources?: Source[];
    authenticated?: boolean;
    identityTrust?: 'confirmed' | 'unknown' | 'none';
    userAgent?: string;
    includeLinuxDoUserAgent?: boolean;
  } = {}
) {
  const enabledSources = options.enabledSources ?? defaultControllerSources;
  const authenticated = options.authenticated ?? false;
  const userAgent = options.userAgent ?? 'saved';
  return createReadGateway({
    fetcher,
    anonymousFetcher: fetcher,
    getEnabledSources: () => enabledSources,
    ...(options.includeLinuxDoUserAgent === false ? {} : { linuxDoUserAgent: () => userAgent }),
    nodeSeekUserAgent: () => userAgent,
    readSessionRuntimeSnapshot: (source) => ({
      source,
      sourceEnabled: enabledSources.includes(source),
      authenticated,
      authSurfaceOpen: false,
      identityKey: authenticated ? `${source}:7` : `${source}:anonymous`,
      identityTrust: options.identityTrust ?? (authenticated ? 'confirmed' : 'unknown'),
      sessionEpoch: 0
    })
  });
}

function renderControllerFeed(props: React.ComponentProps<typeof ControllerFeed>) {
  return render(
    <QueryTestWrapper>
      <ControllerFeed {...props} />
    </QueryTestWrapper>
  );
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
  linuxDoVerificationActive = false,
  catalogCategories = categories,
  enabledSources = defaultControllerSources,
  gateway,
  showLinuxDoVerification = () => undefined
}: {
  active?: boolean;
  linuxDoVerificationActive?: boolean;
  catalogCategories?: Category[];
  enabledSources?: Source[];
  gateway: ReadGateway;
  showLinuxDoVerification?: Parameters<typeof useFeedController>[0]['showLinuxDoVerification'];
}) {
  const data = React.useMemo(
    () => ({
      ...readerData,
      settings: {
        ...readerData.settings,
        contentSources: readerData.settings.contentSources.map((entry) => ({
          ...entry,
          enabled: enabledSources.includes(entry.source)
        }))
      }
    }),
    [enabledSources]
  );
  const controller = useFeedController({
    enabledSources,
    enabledSourcesKey: enabledSources.join('|'),
    active,
    catalogCategories,
    linuxDoVerificationActive,
    notify: jest.fn(),
    readerData: data,
    readerDataLoaded: true,
    showLinuxDoVerification,
    showNodeSeekVerification: () => undefined,
    showYaohuoLogin: () => undefined,
    readGateway: gateway
  });
  return renderFeed(controller.feedBusy, controller.shownFeedItems, {
    active,
    feedScope: controller.feedScope,
    newTopics: controller.newTopics,
    categories: controller.feedCategories,
    carouselTopics: controller.carouselTopics,
    categoryFilter: controller.categoryFilter,
    feedOutcomeKind: controller.feedOutcomeKind,
    feedRefreshFailed: controller.feedRefreshFailed,
    feedHasMore: controller.activeFeedState.hasMore,
    feedManualContinuation: controller.activeFeedState.manualContinuation,
    feedPage: controller.activeFeedState.page,
    feedSource: controller.feedSource,
    feedFilters: controller.feedFilters,
    feedFilter: controller.feedFilter,
    enabledFeedSources: controller.enabledFeedSources,
    failedFeedSources: controller.failedFeedSources,
    loadMoreFailureSignal: controller.activeFeedState.loadMoreFailureSignal,
    loadMoreErrorMessage: controller.activeFeedState.loadMoreErrorMessage,
    loadingMore: controller.activeFeedState.loadingMore,
    refreshing: controller.activeFeedState.refreshing,
    readingFilter: controller.readingFilter,
    onFeedSourceChange: controller.changeFeedSource,
    onFeedFilterChange: controller.setFeedFilter,
    onCategoryChange: controller.setCategoryFilter,
    onReadingFilterChange: controller.setReadingFilter,
    onLoadMore: controller.loadFeed,
    onRefresh: controller.refreshFeed,
    onVerifyLinuxDo: controller.verifyLinuxDoFeed
  });
}

describe('feed initial content readiness', () => {
  // Unmount the real tab bar before RNTL's automatic cleanup yields to its pending list batch.
  afterEach(cleanup);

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

  it('offers a retry for the failed source while keeping the successful aggregate posts visible', async () => {
    const enabledSources: Source[] = ['v2ex', 'linuxdo'];
    const available = { ...topic, source: 'v2ex' as const, id: '471', title: 'V2EX 仍可阅读' };
    const recovered = { ...topic, source: 'linuxdo' as const, id: '472', title: 'L 站重试成功' };
    const getFeed = jest.fn<ReadGateway['getFeed']>(async ({ source }) =>
      source === 'all'
        ? {
            items: [available],
            hasMore: false,
            nextPage: null,
            errors: { linuxdo: { kind: 'ordinary', message: 'Connection reset', retryable: true } }
          }
        : { items: [recovered], hasMore: false, nextPage: null, errors: {} }
    );
    const fetcher = jest.fn(async () => new Response('{}'));
    const gateway = {
      ...createTestFeedGateway(fetcher, { enabledSources }),
      getFeed
    };
    const view = await renderControllerFeed({ enabledSources, gateway });
    await waitFor(() => expect(view.getByText(available.title)).toBeTruthy());
    await fireEvent.press(view.getByRole('button', { name: '前往 linux.do 重试' }));
    await waitFor(() => expect(view.getByText(recovered.title)).toBeTruthy());
    expect(getFeed.mock.calls.map(([request]) => request.source)).toEqual(['all', 'linuxdo']);
  });

  it.each(['initial', 'pull-to-refresh'] as const)('keeps linux.do verify & paging on %s block', async (trigger) => {
    appQueryClient.clear();
    const sources: Source[] = ['v2ex', 'linuxdo'];
    const p1: Topic = { ...topic, source: 'v2ex', id: `${trigger}-1`, title: 'V2EX 第一页可读' };
    const p2: Topic = { ...p1, id: `${trigger}-2`, title: 'V2EX 第二页可读' };
    const ld: Topic = { ...p1, source: 'linuxdo', id: 'agg-ld', title: 'L站恢复', url: 'https://linux.do/t/1' };
    const err = { linuxdo: { kind: 'verification-required' as const, message: '验证', verificationRequired: true } };
    const pg = (items: Topic[], extra = {}) => ({ items, errors: {}, hasMore: false, nextPage: null, ...extra });
    const more = (nextPage: number) => ({ hasMore: true, nextPage, nextCursor: `c${nextPage}` });
    const vs = { validSources: sources };
    const init = trigger === 'initial';
    let phase: 'initial' | 'blocked' | 'recovered' = init ? 'blocked' : 'initial';
    const getFeed = jest.fn<ReadGateway['getFeed']>(async ({ source, page = 1 }) => {
      expect(source).toBe('all');
      if (page === 2) return pg([p2], { ...more(3), errors: init ? err : {}, validSources: init ? ['v2ex'] : [] });
      if (phase === 'initial') return pg([p1], { ...more(2), ...vs });
      if (phase === 'blocked')
        return pg(init ? [p1] : [], { errors: err, validSources: init ? ['v2ex'] : [], ...(init ? more(2) : {}) });
      return pg([p1, ld], vs);
    });
    const show = jest.fn<(message?: string, recovery?: ReadRecovery) => void>();
    const plan = { state: 'ready', lane: 'public', transport: 'native-no-cookie', cacheScope: 'public:omit' };
    const getReadPlan = (source: Source, operation: string) => ({ source, operation, ...plan });
    const gw = { getFeed, getReadPlan } as unknown as ReadGateway;
    const view = await renderControllerFeed({ enabledSources: sources, gateway: gw, showLinuxDoVerification: show });
    const { getByRole, getByTestId, getByText, queryByTestId, queryByText } = view;
    try {
      await waitFor(() => expect(getByText(p1.title)).toBeTruthy());
      if (!init) {
        expect(queryByTestId('feed-verify-linuxdo')).toBeNull();
        expect(getByRole('button', { name: '加载第 2 页' })).toBeEnabled();
        phase = 'blocked';
        await act(async () => view.getByLabelText('列表，支持下拉刷新').props.refreshControl.props.onRefresh());
      }
      await waitFor(() => expect(getByTestId('feed-outcome-partial-all-default')).toBeTruthy());
      await waitFor(() => expect(show).toHaveBeenCalledTimes(1));
      const autoRecovery = show.mock.calls[0]?.[1];
      expect([
        autoRecovery?.explicit,
        Boolean(autoRecovery?.dismissalGroup),
        queryByText('需要登录或验证，请完成后重试。')
      ]).toEqual([undefined, true, null]);
      expect([getByText(p1.title), getByRole('button', { name: '验证 linux.do' })]).toHaveLength(2);
      expect(getByRole('button', { name: '加载第 2 页' })).toBeEnabled();
      await fireEvent.press(getByRole('button', { name: '加载第 2 页' }));
      await waitFor(() => expect(getByText(p2.title)).toBeTruthy());
      expect(getByRole('button', { name: '加载第 3 页' })).toBeEnabled();
      expect([getByTestId('feed-outcome-partial-all-default'), getByTestId('feed-verify-linuxdo')]).toHaveLength(2);
      expect(show).toHaveBeenCalledTimes(1);
      await act(async () => view.getByLabelText('列表，支持下拉刷新').props.refreshControl.props.onRefresh());
      await waitFor(() => expect(show).toHaveBeenCalledTimes(2));
      expect(show.mock.calls[1]?.[1]?.explicit).toBeUndefined();
      expect(show.mock.calls[1]?.[1]?.dismissalGroup).not.toBe(autoRecovery?.dismissalGroup);
      phase = 'recovered';
      await fireEvent.press(getByTestId('feed-verify-linuxdo'));
      expect(getByTestId('feed-source-all').props.accessibilityState).toMatchObject({ selected: true });
      const recovery = show.mock.calls[2]?.[1];
      expect([show.mock.calls.length, recovery?.explicit]).toEqual([3, true]);
      await act(async () => expect(await recovery?.resume()).toBe('completed'));
      await waitFor(() => expect([getByText(ld.title), getByTestId('feed-outcome-data-all-default')]).toHaveLength(2));
      expect(getByTestId('feed-source-all').props.accessibilityState).toMatchObject({ selected: true });
      expect(queryByTestId('feed-verify-linuxdo')).toBeNull();
    } finally {
      await view.unmount();
      appQueryClient.clear();
    }
  });

  it('coexists linux.do verification button with sibling retries and preserves filter-empty copy', async () => {
    const [onVerifyLinuxDo, onFeedSourceChange] = [jest.fn(), jest.fn()];
    const partial = { feedOutcomeKind: 'partial' as const, onVerifyLinuxDo };
    const opts = { ...partial, failedFeedSources: ['nodeseek'] as Source[], onFeedSourceChange };
    const view = await render(renderFeed(false, [topic], opts));
    expect(view.getByRole('button', { name: '前往 NodeSeek 重试' })).toBeTruthy();
    await fireEvent.press(view.getByTestId('feed-verify-linuxdo'));
    expect([onVerifyLinuxDo.mock.calls.length, onFeedSourceChange.mock.calls.length]).toEqual([1, 0]);
    await view.rerender(renderFeed(false, [], { ...partial, readingFilter: 'unread' }));
    expect(view.queryByText('需要登录或验证，请完成后重试。')).toBeNull();
    expect([view.getByText('当前筛选没有匹配主题'), view.getByTestId('feed-verify-linuxdo')]).toHaveLength(2);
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
      const showLinuxDoVerification = jest.fn<Parameters<typeof useFeedController>[0]['showLinuxDoVerification']>();
      const gateway = createTestFeedGateway(fetcher, { authenticated: true });
      const view = await renderControllerFeed({ gateway, showLinuxDoVerification });
      const message = failure === 'verification' ? '需要登录或验证，请完成后重试。' : '主题读取失败，请重试。';
      try {
        await waitFor(() => expect(view.getByText(message)).toBeTruthy());
        expectNoTexts(view, '暂无主题', '当前筛选没有匹配主题');
        if (failure === 'verification') expect(showLinuxDoVerification).toHaveBeenCalled();
        else expect(showLinuxDoVerification).not.toHaveBeenCalled();
        const initialRequests = fetcher.mock.calls.length;
        failing = false;
        await fireEvent.press(view.getByRole('button', { name: '重试' }));
        await waitFor(() => expect(view.getByText('重试后的最新主题')).toBeTruthy());
        expect(fetcher.mock.calls.length).toBeGreaterThan(initialRequests);
        expect(view.queryByText(message)).toBeNull();
        failing = true;
        await act(async () => view.getByLabelText('列表，支持下拉刷新').props.refreshControl.props.onRefresh());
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

  it.each(['success', 'failure'] as const)(
    'keeps the controller-driven list mounted through a pending cold filter and %s',
    async (outcome) => {
      appQueryClient.clear();
      const pending = Promise.withResolvers<Response>();
      const response = (title: string) =>
        Response.json({
          topic_list: { topics: [{ id: 1, title, slug: 'sample', created_at: '2026-05-20T00:00:00Z', posts_count: 1 }] }
        });
      const urls: string[] = [];
      const fetcher = async (url: string) => {
        urls.push(url);
        return url.includes('/new.json') ? pending.promise : response('真实初始主题');
      };
      const gateway = createTestFeedGateway(fetcher, {
        authenticated: true,
        userAgent: 'test',
        includeLinuxDoUserAgent: false
      });
      const view = await renderControllerFeed({ gateway });
      await waitFor(() => expect(view.getByText('真实初始主题')).toBeTruthy());
      await fireEvent.press(view.getByTestId('feed-source-linuxdo'));
      await waitFor(() => expect(view.getByText('真实初始主题')).toBeTruthy());
      const mounts = mockFlashListMountCount;
      await fireEvent.press(view.getByLabelText('列表筛选'));
      await fireEvent.press(view.getByText('话题'));
      await waitFor(() => expect(urls.some((url) => url.includes('/new.json'))).toBe(true));
      expect(view.queryByText('真实初始主题')).toBeNull();
      expect(mockFlashListMountCount).toBe(mounts);
      await act(async () =>
        pending.resolve(outcome === 'success' ? response('新筛选结果') : new Response('unavailable', { status: 503 }))
      );
      if (outcome === 'success') await waitFor(() => expect(view.getByText('新筛选结果')).toBeTruthy());
      else await waitFor(() => expect(view.getByTestId('feed-empty-state')).toBeTruthy());
      expect(mockFlashListMountCount).toBe(mounts);
      await view.unmount();
      appQueryClient.clear();
    }
  );
  it.each(['data', 'error'] as const)(
    'retains the list host during a cold same-source filter ending in %s',
    async (outcome) => {
      const initial = { feedSource: 'linuxdo' as const, enabledFeedSources: ['linuxdo'] as const };
      const view = await render(renderFeed(false, [{ ...topic, source: 'linuxdo' }], initial));
      const mounts = mockFlashListMountCount;
      mockFeedCellsReady = false;
      await view.rerender(
        renderFeed(true, [], { ...initial, feedFilters: { ...defaultFeedFilters, linuxdo: 'new-topics' } })
      );
      expect(view.queryByText(topic.title)).toBeNull();
      await view.rerender(
        renderFeed(false, outcome === 'data' ? [{ ...topic, source: 'linuxdo', title: 'new result' }] : [], {
          ...initial,
          feedFilters: { ...defaultFeedFilters, linuxdo: 'new-topics' },
          feedOutcomeKind: outcome
        })
      );
      expect(mockFlashListMountCount).toBe(mounts);
      if (outcome === 'data') {
        const scene = within(view.getByTestId('mock-feed-scene-linuxdo'));
        expect(scene.getByLabelText('加载中')).toBeVisible();
        mockFeedCellsReady = true;
        await view.rerender(
          renderFeed(false, [{ ...topic, source: 'linuxdo', title: 'new result' }], {
            ...initial,
            feedFilters: { ...defaultFeedFilters, linuxdo: 'new-topics' },
            feedOutcomeKind: 'data'
          })
        );
        expect(scene.getByText('new result')).toBeVisible();
        expect(scene.queryByLabelText('加载中')).toBeNull();
      }
    }
  );
  it.each(['empty', 'error', 'auth', 'disabled'] as const)('does not count %s as visible posts', async (outcome) => {
    const phases: StartupPhase[] = [];
    setStartupTimingRecorder((phase) => phases.push(phase));
    const view = await render(
      renderFeed(false, outcome === 'disabled' ? [topic] : [], {
        ...(outcome === 'disabled' ? { enabledFeedSources: [] } : { feedOutcomeKind: outcome })
      })
    );
    expect(phases).toEqual([]);
    await fireEvent(view.getByTestId('feed-empty-state'), 'layout');
    await fireEvent(view.getByTestId('feed-empty-state'), 'layout');
    expect(phases).toEqual([outcome === 'error' || outcome === 'auth' ? 'feed-error' : 'feed-empty', 'feed-terminal']);
  });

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

function FeedSortHarness({ onFilterChange }: { onFilterChange: (filter: SourceFeedFilter) => void }) {
  const [filter, setFilter] = useState<SourceFeedFilter>('postTime');
  return renderFeed(false, [{ ...topic, source: 'nodeseek' }], {
    feedFilter: filter,
    feedSource: 'nodeseek',
    onFeedFilterChange: (value) => {
      onFilterChange(value);
      setFilter(value);
    }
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
    const items = [createTestTopic('linuxdo', '1', { title: '原有主题' })];
    const watch = jest.fn<ReadGateway['watchLinuxDoNewTopics']>();
    const load = jest.fn(async () => ({
      items: [createTestTopic('linuxdo', '41', { title: '确认可见' })],
      errors: {}
    }));
    const gateway = {
      ...createTestFeedGateway(async () => new Response('{}')),
      getFeed: async () => ({ items, errors: {}, hasMore: false }),
      watchLinuxDoNewTopics: watch,
      getLinuxDoNewTopics: load
    };
    const screen = (active = true, verifying = false) => (
      <QueryTestWrapper>
        <ControllerFeed gateway={gateway} active={active} linuxDoVerificationActive={verifying} />
      </QueryTestWrapper>
    );
    const view = await render(screen());
    await fireEvent.press(view.getByTestId('feed-source-linuxdo'));
    await waitFor(() => expect(watch).toHaveBeenCalledTimes(1));
    const list = () => view.getByTestId('feed-outcome-data-linuxdo-latest');
    const publish = () =>
      act(() => watch.mock.calls.at(-1)![0].onTopics([{ id: '41', createdAt: '2026-08-15T00:00:00Z' }], 51));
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

  it.each(['route', 'verification'])(
    'keeps the existing banner in place during a %s pause without allowing a new load',
    async (reason) => {
      const { view, screen, list, publish, watch, load } = await openLatestFeed();
      await publish();
      await fireEvent.scroll(list(), scrollEvent(700));
      expect(view.getByText('查看 1 个新帖')).toBeTruthy();
      await view.rerender(screen(reason !== 'route', reason === 'verification'));
      expect(watch.mock.calls[0]![0].signal.aborted).toBe(true);
      const pausedBanner = view.getByRole('button', { name: '查看 1 个新帖', disabled: true });
      await fireEvent.press(pausedBanner);
      expect(load).toHaveBeenCalledTimes(1);
      expect(view.queryByText('确认可见')).toBeNull();
      await view.rerender(screen());
      await fireEvent.press(view.getByText('查看 1 个新帖'));
      expect(load).toHaveBeenCalledTimes(1);
    }
  );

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

  it('defers an arriving linux.do header until the reader returns to the top', async () => {
    const items = [createTestTopic('linuxdo', '1', { title: '原有主题' })];
    const header = (count: number) =>
      renderFeed(false, items, {
        feedSource: 'linuxdo',
        feedFilter: 'latest',
        feedOutcomeKind: 'data',
        newTopics: { count, loading: false, onPress: jest.fn() }
      });
    const view = await render(header(0));
    const list = () => view.getByTestId('feed-outcome-data-linuxdo-latest');
    await fireEvent.scroll(list(), scrollEvent(700));
    await view.rerender(header(5));
    expect(view.queryByText('查看 5 个新帖')).toBeNull();
    await fireEvent.scroll(list(), scrollEvent(0));
    expect(view.getByRole('button', { name: '查看 5 个新帖' })).toBeTruthy();
    await fireEvent.scroll(list(), scrollEvent(700));
    expect(view.getByText('查看 5 个新帖')).toBeTruthy();
  });

  it('loads the new-topic batch from the linux.do latest header without pulling the list to refresh', async () => {
    const onPress = jest.fn();
    const onRefresh = jest.fn();
    const items = [createTestTopic('linuxdo', '1', { title: '原有主题' })];
    const header = (loading: boolean, feedFilter: 'latest' | 'hot' = 'latest') =>
      renderFeed(false, items, {
        feedSource: 'linuxdo',
        feedFilter,
        newTopics: { count: 5, loading, onPress },
        onRefresh
      });
    const view = await render(header(false));
    await fireEvent.press(view.getByRole('button', { name: '查看 5 个新帖' }));
    expect(onPress).toHaveBeenCalledTimes(1);
    expect(onRefresh).not.toHaveBeenCalled();
    await view.rerender(header(true));
    await fireEvent.press(view.getByRole('button', { name: '正在加载新帖…' }));
    expect(onPress).toHaveBeenCalledTimes(1);
    expect(view.getByText('原有主题')).toBeTruthy();
    await view.rerender(header(false, 'hot'));
    expect(view.queryByText('查看 5 个新帖')).toBeNull();
  });

  afterEach(cleanup);

  it('keeps initial loading, topics, refresh feedback, and the list end clear of measured navigation overlays', async () => {
    const view = await render(
      <BottomTabBarHeightContext.Provider value={100}>{renderFeed(true, [])}</BottomTabBarHeightContext.Provider>
    );
    await fireEvent(view.getByTestId('feed-primary-header'), 'layout', layoutEvent(400, 110));
    await fireEvent(view.getByTestId('feed-secondary-all'), 'layout', layoutEvent(400, 62, 110));

    expect(
      StyleSheet.flatten(within(view.getByTestId('mock-feed-scene-all')).getByTestId('feed-loading-scene').props.style)
    ).toMatchObject({ paddingTop: 172 });
    await view.rerender(
      <BottomTabBarHeightContext.Provider value={100}>{renderFeed(false, [topic])}</BottomTabBarHeightContext.Provider>
    );
    const list = view.getByLabelText('列表，支持下拉刷新');
    expect(StyleSheet.flatten(list.props.contentContainerStyle)).toMatchObject({ paddingTop: 172, paddingBottom: 116 });
    expect(list.props.refreshControl.props.progressViewOffset).toBe(172);
    expect(StyleSheet.flatten(view.getByTestId('feed-category-viewport').props.style).top).toBe(110);
    expect(view.getByTestId('feed-topic-first')).toBeTruthy();
  });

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
    const view = await render(
      renderFeed(false, [topic], {
        enabledFeedSources: ['nodeseek', 'v2ex'],
        feedSource: 'v2ex',
        onFeedSourceChange,
        onManageContentSources
      })
    );

    expect(mockTabViewProps?.navigationState.routes.map((route) => route.key)).toEqual(['all', 'nodeseek', 'v2ex']);
    expect(view.getAllByTestId(/^feed-source-(all|nodeseek|v2ex)$/).map((tab) => tab.props.testID)).toEqual([
      'feed-source-all',
      'feed-source-nodeseek',
      'feed-source-v2ex'
    ]);
    expect(view.queryByTestId('feed-source-linuxdo')).toBeNull();
    expect(view.getByTestId('feed-source-v2ex').props.accessibilityState).toMatchObject({ selected: true });

    await view.rerender(
      renderFeed(false, [topic], {
        enabledFeedSources: ['v2ex', 'nodeseek'],
        feedSource: 'v2ex',
        onFeedSourceChange,
        onManageContentSources
      })
    );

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
    expect(view.getByLabelText('问与答')).toBeTruthy();
    expect(view.getByLabelText('问与答').props.accessibilityState).toMatchObject({ disabled: false });
    expect(view.queryByLabelText('未读')).toBeNull();
    expect(incomingScene.getByLabelText('加载中')).toBeTruthy();
    expect(onFeedSourceChange).toHaveBeenCalledTimes(1);
    expect(onFeedSourceChange).toHaveBeenCalledWith('v2ex');
    await act(async () => mockTabViewProps?.onIndexChange(1));

    expect(onFeedSourceChange).toHaveBeenCalledTimes(1);
  });

  it('keeps secondary navigation on its bottom border inside the scene', async () => {
    const view = await render(renderFeed(false, [topic]));
    const secondary = within(view.getByTestId('feed-secondary-all')).getByText('全部');

    expect(StyleSheet.flatten(secondary.parent?.props.style)).toMatchObject({
      backgroundColor: 'transparent',
      borderBottomColor: theme.primaryStrong,
      borderBottomWidth: 2
    });
  });

  it('lays out a cold adjacent scene before the swipe selects it', async () => {
    const onFeedSourceChange = jest.fn();
    const view = await render(renderFeed(false, [topic], { onFeedSourceChange }));
    const incomingScene = () => within(view.getByTestId('mock-feed-scene-v2ex'));

    expect(incomingScene().getByLabelText('加载中')).toBeTruthy();
    expect(view.queryByText('正在切换来源...')).toBeNull();
    expect(mockTabViewProps).toMatchObject({
      animationEnabled: false,
      initialLayout: { width: expect.any(Number) },
      lazy: true,
      lazyPreloadDistance: 1
    });

    await act(async () => mockTabViewProps?.onIndexChange(1));

    expect(onFeedSourceChange).toHaveBeenCalledTimes(1);
    expect(onFeedSourceChange).toHaveBeenCalledWith('v2ex');
    expect(incomingScene().getByLabelText('加载中')).toBeTruthy();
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

  it('keeps inactive sources lightweight and mounts one rich list', async () => {
    const onFeedSourceChange = jest.fn();
    const freshV2exTopic: Topic = {
      ...topic,
      source: 'v2ex',
      id: 'v2ex-fresh',
      title: 'V2EX 新请求主题',
      url: 'https://www.v2ex.com/t/v2ex-fresh'
    };
    mockFlashListMountCount = 0;
    const view = await render(
      renderFeed(false, [topic], {
        onFeedSourceChange
      })
    );
    const incomingScene = within(view.getByTestId('mock-feed-scene-v2ex'));

    expect(incomingScene.getByLabelText('加载中')).toBeTruthy();
    expect(incomingScene.queryByText('V2EX 新请求主题', { includeHiddenElements: true })).toBeNull();
    expect(mockFlashListMountCount).toBe(1);

    await act(async () => mockTabViewProps?.onIndexChange(1));

    expect(onFeedSourceChange).toHaveBeenCalledTimes(1);
    expect(onFeedSourceChange).toHaveBeenCalledWith('v2ex');
    expect(mockFlashListMountCount).toBe(1);
    expect(incomingScene.getByLabelText('加载中')).toBeTruthy();

    await view.rerender(
      renderFeed(false, [freshV2exTopic], {
        feedSource: 'v2ex',
        onFeedSourceChange
      })
    );

    expect(mockFlashListMountCount).toBe(2);
    expect(within(view.getByTestId('mock-feed-scene-v2ex')).getByText('V2EX 新请求主题')).toBeTruthy();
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

  it('keeps the prelaid loading scene mounted until the target source has data', async () => {
    const onFeedSourceChange = jest.fn();
    mockFlashListMountCount = 0;
    const view = await render(renderFeed(false, [topic], { onFeedSourceChange }));

    expect(mockFlashListMountCount).toBe(1);
    await act(async () => mockTabViewProps?.onIndexChange(1));
    await view.rerender(
      renderFeed(true, [], {
        feedSource: 'v2ex',
        onFeedSourceChange
      })
    );

    expect(within(view.getByTestId('mock-feed-scene-v2ex')).getByLabelText('加载中')).toBeTruthy();
    expect(mockFlashListMountCount).toBe(1);

    await view.rerender(
      renderFeed(
        false,
        [
          {
            ...topic,
            source: 'v2ex',
            id: 'v2ex-loaded',
            title: 'V2EX 已加载主题',
            url: 'https://www.v2ex.com/t/v2ex-loaded'
          }
        ],
        {
          feedSource: 'v2ex',
          onFeedSourceChange
        }
      )
    );

    expect(mockFlashListMountCount).toBe(2);
    expect(within(view.getByTestId('mock-feed-scene-v2ex')).getByText('V2EX 已加载主题')).toBeTruthy();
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
        topicStateIndex: {
          favorites: {
            'linuxdo:rich-feed-topic': { topic: richTopic, savedAt: '2026-07-14T00:00:00.000Z' }
          },
          history: {
            'linuxdo:rich-feed-topic': { topic: richTopic, savedAt: '2026-07-14T00:00:00.000Z' }
          },
          listDensity: 'loose'
        }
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

  it('keeps a distant source-bar target lightweight until its data arrives', async () => {
    const onFeedSourceChange = jest.fn();
    const sourceTopic = (source: Topic['source'], id: string, title: string): Topic => ({
      ...topic,
      source,
      id,
      title,
      url: `https://example.com/${id}`
    });
    mockFlashListMountCount = 0;
    const view = await render(
      renderFeed(false, [sourceTopic('nodeseek', 'node-live', 'NodeSeek 当前主题')], {
        feedSource: 'nodeseek',
        onFeedSourceChange
      })
    );

    expect(view.getAllByTestId(/^feed-outcome-/, { includeHiddenElements: true })).toHaveLength(1);
    const mountsBeforeSelection = mockFlashListMountCount;

    await fireEvent.press(view.getByTestId('feed-source-all'));

    expect(onFeedSourceChange).toHaveBeenCalledTimes(1);
    expect(onFeedSourceChange).toHaveBeenCalledWith('all');
    expect(within(view.getByTestId('mock-feed-scene-all')).getByLabelText('加载中')).toBeTruthy();
    expect(mockFlashListMountCount).toBe(mountsBeforeSelection);
    await view.rerender(
      renderFeed(false, [sourceTopic('v2ex', 'all-fresh', '全部新请求主题')], {
        feedSource: 'all',
        onFeedSourceChange
      })
    );
    expect(within(view.getByTestId('mock-feed-scene-all')).getByText('全部新请求主题')).toBeTruthy();
    expect(mockFlashListMountCount).toBe(mountsBeforeSelection + 1);
  });

  it.each(['error', 'auth'] as const)('offers refresh above retained topics after a new feed %s', async (kind) => {
    const onRefresh = jest.fn();
    const onLoadMore = jest.fn<() => void>();
    const view = await render(
      renderFeed(false, [topic], { feedHasMore: true, feedOutcomeKind: kind, onRefresh, onLoadMore })
    );
    expect(view.queryByTestId('feed-end-of-list')).toBeNull();
    const list = view.getByLabelText('列表，支持下拉刷新');
    await act(async () => list.props.onScrollBeginDrag());
    await fireEvent.scroll(list, scrollEvent(900, 1800));
    expect(onLoadMore).not.toHaveBeenCalled();
    await fireEvent.press(view.getByRole('button', { name: '重试' }));
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it.each(['data', 'empty', 'partial', 'error', 'auth'] as const)(
    'exposes the settled %s outcome for the active source and filter',
    async (kind) => {
      const view = await render(
        renderFeed(false, kind === 'data' || kind === 'partial' ? [topic] : [], {
          feedFilter: 'postTime',
          feedOutcomeKind: kind,
          feedSource: 'nodeseek'
        })
      );

      expect(view.getByTestId(`feed-outcome-${kind}-nodeseek-postTime`)).toBeTruthy();
    }
  );

  it('waits for a terminal result after list load and reports readiness only once', async () => {
    const onInitialContentReady = jest.fn();
    const view = await render(renderFeed(true, [topic], { feedOutcomeKind: 'data', onInitialContentReady }));

    expect(view.queryByTestId('feed-outcome-data-all-default')).toBeNull();
    expect(onInitialContentReady).not.toHaveBeenCalled();
    await view.rerender(renderFeed(false, [], { onInitialContentReady }));
    expect(onInitialContentReady).toHaveBeenCalledTimes(1);
    await view.rerender(renderFeed(false, [topic, { ...topic, id: 'second' }], { onInitialContentReady }));
    expect(onInitialContentReady).toHaveBeenCalledTimes(1);
  });

  it('shows one stable loading scene before data and enables pull-to-refresh after data arrives', async () => {
    mockFeedCellsReady = false;
    const view = await render(renderFeed(true, []));
    const activeScene = () => within(view.getByTestId('mock-feed-scene-all'));

    expect(activeScene().getByLabelText('加载中')).toBeTruthy();
    expect(activeScene().queryByLabelText('列表，无下拉刷新')).toBeNull();

    await view.rerender(renderFeed(false, [topic]));

    expect(activeScene().getByLabelText('加载中')).toBeVisible();
    mockFeedCellsReady = true;
    await view.rerender(renderFeed(false, [topic]));
    expect(activeScene().queryByLabelText('加载中')).toBeNull();
    expect(activeScene().getByLabelText('列表，支持下拉刷新')).toBeTruthy();
  });

  it.each([
    { wait: 20, reduced: false, fade: false },
    { wait: 500, reduced: false, fade: true },
    { wait: 500, reduced: true, fade: false }
  ])('hands off ready rows after $wait ms with reduced motion $reduced', async ({ wait, reduced, fade }) => {
    mockReducedMotion = reduced;
    const clock = jest.spyOn(performance, 'now').mockReturnValue(1000);
    const timing = jest.spyOn(Animated, 'timing');
    const view = await render(renderFeed(true, []));
    clock.mockReturnValue(1000 + wait);
    await view.rerender(renderFeed(false, [topic]));
    const scene = within(view.getByTestId('mock-feed-scene-all'));
    expect(scene.getByText(topic.title)).toBeVisible();
    expect(scene.queryByLabelText('加载中')).toBeNull();
    expect(timing.mock.calls.some(([, config]) => config.toValue === 0 && config.useNativeDriver)).toBe(fade);
    if (reduced) expect(mockRepeatAnimation).not.toHaveBeenCalled();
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

  it('keeps the create action above the actual bottom bar as its safe area changes', async () => {
    const screen = (height: number) => (
      <BottomTabBarHeightContext.Provider value={height}>
        {renderFeed(false, [topic])}
      </BottomTabBarHeightContext.Provider>
    );
    const view = await render(screen(97));
    for (const height of [97, 110, 73]) {
      await view.rerender(screen(height));
      const action = StyleSheet.flatten(view.getByTestId('feed-create-topic-action').props.style);
      expect(action.bottom).toBeGreaterThanOrEqual(height + 16);
    }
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

  it('keeps the settled pager and list mounted when route focus changes', async () => {
    const skeletonBlocks = jest.spyOn(loadingPlaceholder, 'SkeletonBlock');
    const feed = renderFeed(false, [topic]);
    const view = await render(feed);
    await waitFor(() => expect(view.getByText(topic.title)).toBeTruthy());
    expect(skeletonBlocks).toHaveBeenCalled();
    skeletonBlocks.mockClear();
    const pagerRenders = mockFeedPagerRenders;
    const listMounts = mockFlashListMountCount;

    await view.rerender(React.cloneElement(feed, { active: false }));
    expect(view.queryByLabelText('发帖')).toBeNull();
    const blurSkeletonBlocks = skeletonBlocks.mock.calls.length;
    skeletonBlocks.mockClear();

    await view.rerender(React.cloneElement(feed, { active: true }));
    expect(view.getByText(topic.title)).toBeTruthy();
    expect(view.getByLabelText('发帖')).toBeTruthy();
    expect(mockFlashListMountCount).toBe(listMounts);
    expect(mockFeedPagerRenders).toBe(pagerRenders);
    expect({ blur: blurSkeletonBlocks, focus: skeletonBlocks.mock.calls.length }).toEqual({ blur: 0, focus: 0 });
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

  it.each([
    { direction: 'upward', initialOffsets: [0], offsets: [500, 470], hidden: false },
    { direction: 'downward', initialOffsets: [0, 500], offsets: [470, 500], hidden: true }
  ])(
    'follows the final $direction scroll when direction changes before a render commits',
    async ({ initialOffsets, offsets, hidden }) => {
      const view = await render(renderFeed(false, [topic]));
      for (const offset of initialOffsets) {
        await fireEvent.scroll(view.getByTestId('feed-outcome-data-all-default'), scrollEvent(offset));
      }

      await act(() => {
        const onScroll = view.getByTestId('feed-outcome-data-all-default').props.onScroll;
        for (const offset of offsets) onScroll(scrollEvent(offset));
      });

      expect(Boolean(view.queryByLabelText('发帖'))).toBe(!hidden);
      expect(view.getByTestId('feed-create-topic-action', { includeHiddenElements: true }).props.pointerEvents).toBe(
        hidden ? 'none' : 'box-none'
      );
    }
  );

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

  it('keeps creation visibility stable when list measurements change without a reading gesture', async () => {
    const view = await render(renderFeed(false, [topic]));
    const scroll = async (y: number, height = 3000, viewport = 1000) =>
      fireEvent.scroll(view.getByTestId('feed-outcome-data-all-default'), scrollEvent(y, height, viewport));

    await scroll(0);
    await scroll(500);
    expect(view.queryByLabelText('发帖')).toBeNull();
    await scroll(480, 2980);
    expect(view.queryByLabelText('发帖')).toBeNull();
    await scroll(450, 2980);
    expect(view.getByLabelText('发帖')).toBeTruthy();
    await scroll(500, 3030);
    expect(view.getByLabelText('发帖')).toBeTruthy();
    await scroll(540, 3030);
    expect(view.queryByLabelText('发帖')).toBeNull();
    await scroll(500, 3030, 1040);
    expect(view.queryByLabelText('发帖')).toBeNull();
    await scroll(0, 600, 1040);
    expect(view.getByLabelText('发帖')).toBeTruthy();
  });

  it('resets the stable list before and after changing the Feed filter', async () => {
    const frames = captureAnimationFrames();
    const onFilterChange = jest.fn<(filter: SourceFeedFilter) => void>();
    mockFlashListMountCount = 0;
    const view = await render(<FeedSortHarness onFilterChange={onFilterChange} />);

    expect(view.getByTestId('mock-feed-first-visible')).toBeTruthy();
    await fireEvent.scroll(view.getByTestId('feed-outcome-data-nodeseek-postTime'), scrollEvent(1200));
    expect(view.queryByTestId('mock-feed-first-visible')).toBeNull();
    const mountsBeforeFilterChange = mockFlashListMountCount;
    mockFlashListScrollToOffset.mockClear();

    await fireEvent.press(view.getByLabelText('列表筛选'));
    await fireEvent.press(view.getByText('新评论'));

    expect(onFilterChange).toHaveBeenCalledWith('replyTime');
    expect(mockFlashListScrollToOffset).toHaveBeenCalledTimes(1);
    expect(mockFlashListScrollToOffset).toHaveBeenCalledWith({ offset: 0, animated: false });
    expect(mockFlashListScrollToOffset.mock.invocationCallOrder[0]).toBeLessThan(
      onFilterChange.mock.invocationCallOrder[0]
    );
    expect(view.getByTestId('mock-feed-first-visible')).toBeTruthy();
    expect(mockFlashListMountCount).toBe(mountsBeforeFilterChange);

    await frames.flushAll();

    expect(mockFlashListScrollToOffset).toHaveBeenCalledTimes(2);
  });

  it('resets stable lists for reading and category selections', async () => {
    const frames = captureAnimationFrames();
    mockFlashListMountCount = 0;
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
      expect(mockFlashListMountCount).toBe(mountsBeforeSelection);
      expect(view.getByTestId('mock-feed-first-visible')).toBeTruthy();
      await frames.flushAll();
      expect(mockFlashListScrollToOffset).toHaveBeenCalledTimes(2);
    };

    await scrollAway('feed-outcome-data-all-default');
    await expectStableReset(() => fireEvent.press(view.getByText('未读')));

    await fireEvent.press(view.getByTestId('feed-source-v2ex'));
    await frames.drain();
    await scrollAway('feed-outcome-data-v2ex-all');
    await expectStableReset(() => fireEvent.press(view.getByLabelText('问与答')));
  });

  it('requests each next page once and unlocks only after the page advances', async () => {
    const request = Promise.withResolvers<void>();
    const nextRequest = Promise.withResolvers<void>();
    const onLoadMore = jest
      .fn<() => Promise<void>>()
      .mockReturnValueOnce(request.promise)
      .mockReturnValueOnce(nextRequest.promise);
    const view = await render(
      renderFeed(false, [topic], {
        feedHasMore: true,
        onLoadMore
      })
    );

    await pressTexts(view, '加载第 2 页', '加载第 2 页');
    expect(onLoadMore).toHaveBeenCalledTimes(1);

    await view.rerender(
      renderFeed(false, [topic], {
        feedHasMore: true,
        loadingMore: true,
        onLoadMore
      })
    );
    expect(view.getByLabelText('加载更多中').props.accessibilityState.disabled).toBe(true);
    await fireEvent.press(view.getByLabelText('加载更多中'));
    expect(onLoadMore).toHaveBeenCalledTimes(1);

    await view.rerender(
      renderFeed(false, [topic], {
        feedHasMore: true,
        feedPage: 2,
        onLoadMore
      })
    );
    await fireEvent.press(view.getByText('加载第 3 页'));
    expect(onLoadMore).toHaveBeenCalledTimes(2);
    await act(async () => request.resolve());
    await fireEvent.press(view.getByText('加载第 3 页'));
    expect(onLoadMore).toHaveBeenCalledTimes(2);
    await act(async () => nextRequest.resolve());
  });

  it.each(['failure', 'cancellation', 'success'] as const)(
    'resumes feed pagination after %s before observer state commits without skipping its cursor',
    async (outcome) => {
      appQueryClient.clear();
      const fetcher = jest.fn(async () => Response.json({ topic_list: { topics: [] } }));
      const gateway = createTestFeedGateway(fetcher, {
        authenticated: true,
        userAgent: 'test',
        includeLinuxDoUserAgent: false
      });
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
    const view = await render(
      renderFeed(false, [topic], {
        feedHasMore: true,
        onLoadMore
      })
    );
    await view.rerender(
      renderFeed(false, [topic], {
        feedHasMore: true,
        loadMoreFailureSignal: 1,
        onLoadMore
      })
    );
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
    const view = await render(renderFeed(false, [topic], { feedHasMore: true, onLoadMore }));
    await fireEvent.press(view.getByText('加载第 2 页'));
    await view.rerender(renderFeed(false, [topic], { feedSource: 'linuxdo', feedHasMore: true, onLoadMore }));
    await fireEvent.press(view.getByText('加载第 2 页'));
    expect(onLoadMore).toHaveBeenCalledTimes(2);
    await act(async () => oldRequest.resolve('failed'));
    await fireEvent.press(view.getByText('加载第 2 页'));
    expect(onLoadMore).toHaveBeenCalledTimes(2);
    await act(async () => currentRequest.reject(new Error('replacement canceled')));
    await fireEvent.press(view.getByText('加载第 2 页'));
    expect(onLoadMore).toHaveBeenCalledTimes(3);
  });

  it('distinguishes an empty feed from a filter with no matching topics', async () => {
    const view = await render(renderFeed(false, []));

    expect(view.getByText('暂无主题')).toBeTruthy();

    await view.rerender(renderFeed(false, [], { readingFilter: 'unread' }));
    expect(view.queryByText('暂无主题')).toBeNull();
    expect(view.getByText('当前筛选没有匹配主题')).toBeTruthy();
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
    const makeRow = (id: number, extra: Record<string, unknown> = {}) => ({
      id,
      slug: `topic-${id}`,
      title: `主题 ${id}`,
      created_at: new Date(Date.UTC(2026, 9, 10, 12, 0, 0) - id * 60_000).toISOString(),
      posts_count: 1,
      ...extra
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
