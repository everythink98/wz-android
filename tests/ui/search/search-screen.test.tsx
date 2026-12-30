import { inactiveReadingDependencies } from '../../helpers/reading';
import { candidatePlans } from '../../helpers/readPlans';
import { lastTopicPage, verificationRequiredPage } from '../../helpers/topicPage';
import {
  confirmedSessionSnapshot,
  createLoggedInSession,
  projectTestAccountSessions,
  testAccountUser,
  createSiteSessionStates
} from '../../helpers/accountSessions';
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import type { FlashListProps, FlashListRef } from '@shopify/flash-list';
import { growFirstRow, layoutRows, useScrollController } from '../shared/nativeScrollAnchor';
import { pressLabels, pressTexts, act, fireEvent, render as renderNative, waitFor, within } from '../render';
import { actAndWait, actResolveAndWait } from '../../helpers/actAndWait';
import React, { Suspense, useState } from 'react';
import {
  createNavigationContainerRef,
  NavigationContainer,
  NavigationContext,
  StackActions
} from '@react-navigation/native';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { AppState, Keyboard, Platform, StyleSheet, Text } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { recordUserInteraction, userPresent } from '@/platform/activity/userPresence';
import { createEmptyReaderData, type ReaderSettings } from '@/domain/reader/readerData';
import { DEFAULT_SEARCH_FILTERS, type SearchFilterState, type SourceSearchFilter } from '@/domain/forum/searchFilters';
import type { SearchGroup, SearchListItem } from '@/features/search/listItems';
import { SearchScreen } from '@/features/search/SearchScreen';
import { SearchFilterSheet, type SearchFilterPlacement } from '@/features/search/SearchFilterSheet';
import { createTopicListItemStateIndex } from '@/domain/forum/topicListItemState';
import type { Category, FeedSource, SearchTopic, Source, Topic } from '@/domain/forum/models';
import { initialForumSessionEpochs } from '@/platform/query/sessionEpochs';
import { QueryTestWrapper } from '../QueryTestWrapper';
import { isSessionSource } from '@/domain/forum/sourceCatalog';
import { projectContentSourcePreferences } from '@/domain/reader/contentSourcePreferences';
import { resolveForumReadPlan, type ForumReadOperation } from '@/domain/forum/readPlan';
import { SearchRoute } from '@/features/search/SearchRoute';
import { SearchRouteRuntimeProvider, type SearchRouteRuntimeValue } from '@/features/search/SearchRouteRuntime';
import { appQueryClient, forumQueryKeys } from '@/platform/query/serverState';
import { defaultScheduler, notifyManager } from '@tanstack/react-query';
import { createReadGateway, type ReadGateway } from '@/sources/readGateway';
import { ReaderStyleProvider } from '@/ui/theme/ReaderStyleProvider';
import { resolveReaderStyleSettings, createTheme, readerRadii } from '@/ui/theme/tokens';
import { expectLabels, expectNoTexts, expectTexts } from '../checks';
import { createTestTopic } from '../../helpers/topicFixtures';

const mockSearchScrollToOffset = jest.fn<(options: { offset: number; animated: boolean }) => void>();
const mockSearchNavigationDispatch = jest.fn();
const mockSearchNavigation = {
  dispatch: mockSearchNavigationDispatch,
  isFocused: () => mockSearchFocused,
  addListener: () => () => {}
};
const mockSearchInputCommit = jest.fn();
let mockSearchFocused = true;
let lastSearchListData: readonly unknown[] = [];
type SearchListMethods = Pick<
  FlashListRef<SearchListItem>,
  'recordInteraction' | 'recomputeViewableItems' | 'scrollToOffset'
>;
let mockSearchRecycler: { props?: FlashListProps<SearchListItem>; methods?: SearchListMethods } | undefined;
afterEach(() => {
  jest.useRealTimers();
  mockSearchRecycler = undefined;
});

async function flushFakeTimers() {
  await actAndWait(() => jest.advanceTimersByTimeAsync(0));
}

async function withPickerFakeTimers<T>(run: () => Promise<T>) {
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
  try {
    return await run();
  } finally {
    jest.useRealTimers();
  }
}
let lastSearchListSeparatorComponent:
  ((props: { leadingItem: unknown; trailingItem: unknown }) => React.ReactNode) | null = null;

jest.mock('@react-navigation/native', () => ({
  ...(jest.requireActual('@react-navigation/native') as Record<string, unknown>),
  useScrollToTop: () => undefined
}));

function SearchTestWrapper({ children }: { children: React.ReactNode }) {
  return (
    <NavigationContext.Provider value={mockSearchNavigation as never}>
      <QueryTestWrapper>{children}</QueryTestWrapper>
    </NavigationContext.Provider>
  );
}

async function render(element: React.ReactElement) {
  const view = await renderNative(element, { wrapper: SearchTestWrapper });
  const screen = view.queryByTestId('search-screen', { includeHiddenElements: true });
  if (screen) await fireEvent(screen, 'layout', { nativeEvent: { layout: { height: 800, width: 400, x: 0, y: 0 } } });
  return view;
}

jest.mock('@shopify/flash-list', () =>
  require('../flashListMock').createFlashListMock({
    containerProps: (props: Record<string, any>) => ({
      accessibilityLabel: props.accessibilityLabel,
      accessibilityLiveRegion: props.accessibilityLiveRegion,
      accessibilityState: props.accessibilityState,
      onScrollBeginDrag: props.onScrollBeginDrag,
      onViewableItemsChanged: props.onViewableItemsChanged,
      testID: props.testID ?? 'search-list'
    }),
    getHandle: () => ({
      recordInteraction: () => mockSearchRecycler?.methods?.recordInteraction(),
      recomputeViewableItems: () => mockSearchRecycler?.methods?.recomputeViewableItems(),
      scrollToOffset: (options: { offset: number; animated: boolean }) => {
        mockSearchRecycler?.methods?.scrollToOffset(options);
        mockSearchScrollToOffset(options);
      }
    }),
    itemSeparator: true,
    onRender: (props: Record<string, any>) => {
      const data = props.data ?? [];
      lastSearchListData = data;
      lastSearchListSeparatorComponent = props.ItemSeparatorComponent || null;
      if (mockSearchRecycler) {
        mockSearchRecycler.props = {
          data,
          drawDistance: props.drawDistance,
          getItemType: props.getItemType,
          keyExtractor: props.keyExtractor,
          maintainVisibleContentPosition: props.maintainVisibleContentPosition,
          onViewableItemsChanged: props.onViewableItemsChanged,
          renderItem: props.renderItem,
          viewabilityConfig: props.viewabilityConfig
        };
      }
    },
    renderTarget: 'Cell'
  })
);

jest.mock('lucide-react-native', () => {
  const icons = require('../../helpers/lucideMock').createNullLucideIcons();
  function MockSearchIcon({ size }: { size: number }) {
    const { useLayoutEffect } = require('react') as typeof React;
    useLayoutEffect(() => {
      // The leading icon records committed work inside the production search input.
      if (size === 18) mockSearchInputCommit();
    });
    return null;
  }
  return new Proxy(icons, {
    get: (target, prop) => (prop === 'Search' ? MockSearchIcon : target[prop])
  });
});

jest.mock('@react-native-community/datetimepicker', () => {
  const ReactModule = require('react') as typeof React;
  const { Pressable: NativePressable, Text: NativeText } = require('react-native') as typeof import('react-native');
  return function MockDateTimePicker({
    onValueChange
  }: {
    onValueChange: (event: { nativeEvent: { timestamp: number; utcOffset: number } }, date: Date) => void;
  }) {
    const selectedDate = new Date(2026, 6, 1);
    return ReactModule.createElement(
      NativePressable,
      {
        accessibilityRole: 'button',
        accessibilityLabel: '确认日期 2026-07-01',
        onPress: () => onValueChange({ nativeEvent: { timestamp: selectedDate.getTime(), utcOffset: 0 } }, selectedDate)
      },
      ReactModule.createElement(NativeText, null, '确认日期')
    );
  };
});

const readerData = createEmptyReaderData();
const defaultSearchSources = projectContentSourcePreferences(readerData.settings.contentSources).enabledSources;
const topicStateIndex = createTopicListItemStateIndex(readerData);
const categories: Category[] = [
  { source: 'linuxdo', id: '2', name: '技术', slug: 'tech', topicCount: 120 },
  {
    source: 'linuxdo',
    id: '4',
    name: '开发调优',
    slug: 'dev',
    parentId: '2',
    parentSlug: 'tech',
    topicCount: 88,
    readRestricted: true
  },
  { source: 'nodeseek', id: 'daily', name: '日常' },
  { source: 'yaohuo', id: '177', name: '妖火茶馆' }
];
type FilterInputs = Omit<React.ComponentProps<typeof SearchFilterSheet>, keyof SearchFilterPlacement>;
const filterDefaults: FilterInputs = {
  active: true,
  categories,
  requestsEnabled: true,
  readPlans: candidatePlans('authenticated:0'),
  searchFilters: DEFAULT_SEARCH_FILTERS,
  onLoadV2exNodes: async () => [],
  onSearchDiscourseTags: async () => [],
  onSearchDiscourseUsers: async () => []
};

function createSearchRouteRuntime({
  linuxDoVerificationVisible = false,
  readGateway = {},
  enabledSources,
  sessionViewModels = projectTestAccountSessions(createSiteSessionStates())
}: {
  linuxDoVerificationVisible?: boolean;
  readGateway?: Partial<ReadGateway>;
  enabledSources: readonly Source[];
  sessionViewModels?: SearchRouteRuntimeValue['account']['sessionViewModels'];
}): SearchRouteRuntimeValue {
  const getReadPlan =
    readGateway.getReadPlan ??
    ((source: Source, operation: ForumReadOperation) =>
      routeReadPlan(source, operation, enabledSources, sessionViewModels, linuxDoVerificationVisible));
  return {
    enabledSources: [...enabledSources],
    account: {
      linuxDoVerificationVisible,
      readGateway: {
        ...readGateway,
        getReadPlan
      } as ReadGateway,
      reconcileAccountStatus: jest.fn(async () => ({ status: 'stale' as const })),
      requestReadVerification: jest.fn(async () => true),
      sessionViewModels,
      showYaohuoLogin: jest.fn()
    },
    catalogCategories: categories,
    notify: jest.fn(),
    topicStateIndex: createTopicListItemStateIndex(createEmptyReaderData())
  };
}

function searchRoute(runtime: SearchRouteRuntimeValue) {
  return (
    <SearchRouteRuntimeProvider value={runtime}>
      <SearchRoute />
    </SearchRouteRuntimeProvider>
  );
}

function linuxDoSessions(overrides?: Parameters<typeof createLoggedInSession>[1]) {
  return projectTestAccountSessions(
    createSiteSessionStates({
      linuxdo: createLoggedInSession('linuxdo', overrides)
    })
  );
}

function routeReadPlan(
  source: Source,
  operation: ForumReadOperation,
  enabledSources: readonly Source[],
  sessionViewModels: SearchRouteRuntimeValue['account']['sessionViewModels'],
  linuxDoVerificationVisible = false
) {
  return resolveForumReadPlan(
    source,
    operation,
    enabledSources.includes(source),
    isSessionSource(source)
      ? {
          source,
          authenticated: sessionViewModels[source].isLoggedIn,
          sessionTransitionPending: source === 'linuxdo' && linuxDoVerificationVisible,
          identityKey: `${source}:route-test`,
          identityTrust: sessionViewModels[source].identityTrust,
          sessionEpoch: initialForumSessionEpochs[source],
          sourceEnabled: enabledSources.includes(source)
        }
      : undefined
  );
}

const firstTopic: Topic = createTestTopic('v2ex', 'search-1', {
  title: '第一页主题',
  url: 'https://www.v2ex.com/t/1',
  createdAt: '2026-07-14T00:00:00.000Z',
  replyCount: 1
});

const secondTopic: Topic = {
  ...firstTopic,
  id: 'search-2',
  title: '第二页主题',
  url: 'https://www.v2ex.com/t/2'
};

const linuxTopic: Topic = {
  ...firstTopic,
  source: 'linuxdo',
  id: 'linux-search-1',
  title: 'linux.do 主题',
  url: 'https://linux.do/t/topic/linux-search-1'
};

function firstSearchPage(source: Source, label: string, items: SearchGroup['items']): SearchGroup {
  return { source, label, items, hasMore: true, nextPage: 2 };
}
function v2exFirstPage(items: Topic[]) {
  return firstSearchPage('v2ex', 'V2EX', items);
}

function visibleLoadMore(group: SearchGroup, page: number, index: number) {
  return {
    index,
    isViewable: true,
    key: `${group.source}:groupLoadMore:${page}`,
    item: { type: 'groupLoadMore' as const, group, page }
  };
}

type SearchView = Awaited<ReturnType<typeof render>>;
function showLoadMore(view: SearchView, sentinel: ReturnType<typeof visibleLoadMore>) {
  return fireEvent(view.getByTestId('search-complete'), 'viewableItemsChanged', {
    viewableItems: [sentinel],
    changed: [sentinel]
  });
}
async function dragToLoadMore(view: SearchView, sentinel: ReturnType<typeof visibleLoadMore>) {
  const list = view.getByTestId('search-complete');
  await fireEvent(list, 'scrollBeginDrag');
  await fireEvent(list, 'viewableItemsChanged', { viewableItems: [sentinel], changed: [sentinel] });
}
async function submitSearch(view: SearchView, term: string) {
  await fireEvent.changeText(view.getByLabelText('搜索关键词'), term);
  await fireEvent.press(view.getByLabelText('提交搜索'));
}

function nodeSeekRuntime(searchTopics: ReadGateway['searchTopics']) {
  return createSearchRouteRuntime({
    enabledSources: ['nodeseek'],
    sessionViewModels: projectTestAccountSessions(
      createSiteSessionStates({
        nodeseek: createLoggedInSession('nodeseek', { cookieSummary: ['session-present'] })
      })
    ),
    readGateway: { searchTopics, searchTagOptions: jest.fn(async () => []), searchUserOptions: jest.fn(async () => []) }
  });
}
function nodeSeekFirstPage(topic: Topic): SearchGroup {
  return firstSearchPage('nodeseek', 'NodeSeek', [topic]);
}
async function searchNodeSeek(view: SearchView, query: string) {
  await fireEvent.press(view.getByTestId('search-source-nodeseek'));
  await submitSearch(view, query);
  await waitFor(() => expect(view.getByTestId('search-load-more-nodeseek-page-2')).toBeTruthy());
}

type SearchJourneyParams = {
  Search: undefined;
  Topic: { topic: Topic };
  User: { author: string };
};
const JourneyStack = createNativeStackNavigator<SearchJourneyParams>();

async function renderSearchJourney(source: 'v2ex' | 'linuxdo') {
  const first = source === 'v2ex' ? firstTopic : linuxTopic;
  const second = { ...secondTopic, source, url: source === 'v2ex' ? secondTopic.url : 'https://linux.do/t/topic/2' };
  const sessionViewModels = linuxDoSessions();
  const searchTopics = jest.fn<ReadGateway['searchTopics']>(async ({ page }) =>
    page === 2 ? lastTopicPage([second]) : { items: [first], errors: {}, hasMore: true, nextPage: 2 }
  );
  const readGateway = {
    searchTopics,
    getCategories: async () => ({ items: categories, errors: {} }),
    searchTagOptions: async () => [{ name: '人工智能', topicCount: 12 }],
    searchUserOptions: async () => [{ id: '7', username: 'alice', displayName: '山月' }]
  };
  const runtime = createSearchRouteRuntime({ readGateway, enabledSources: [source], sessionViewModels });
  const navigation = createNavigationContainerRef<SearchJourneyParams>();
  const view = await render(
    <SearchRouteRuntimeProvider value={runtime}>
      <NavigationContainer ref={navigation}>
        <JourneyStack.Navigator initialRouteName="Search">
          <JourneyStack.Screen name="Search" component={SearchRoute} />
          <JourneyStack.Screen name="Topic">{({ route }) => <Text>{route.params.topic.id}</Text>}</JourneyStack.Screen>
          <JourneyStack.Screen name="User">{({ route }) => <Text>{route.params.author}</Text>}</JourneyStack.Screen>
        </JourneyStack.Navigator>
      </NavigationContainer>
    </SearchRouteRuntimeProvider>
  );
  await fireEvent.press(view.getByTestId('search-source-' + source));
  return { view, navigation, searchTopics };
}

function SearchFilterHarness({ initialSource = 'v2ex' }: { initialSource?: FeedSource }) {
  const [searchSource, setSearchSource] = useState<FeedSource>(initialSource);
  const [searchFilters, setSearchFilters] = useState<SearchFilterState>(() => ({
    v2ex: { ...DEFAULT_SEARCH_FILTERS.v2ex },
    linuxdo: { ...DEFAULT_SEARCH_FILTERS.linuxdo },
    nodeseek: { ...DEFAULT_SEARCH_FILTERS.nodeseek },
    yaohuo: { ...DEFAULT_SEARCH_FILTERS.yaohuo }
  }));

  return searchScreen({
    query: '',
    submittedQuery: '',
    readScope: searchSource,
    searchSource,
    filter: {
      searchFilters,
      onSearchDiscourseTags: async () => [
        { name: '人工智能', topicCount: 12 },
        { name: '快问快答', topicCount: 3 }
      ],
      onSearchDiscourseUsers: async () => [{ id: '7', username: 'alice', displayName: '山月' }]
    },
    onSearchFilterApply: (source: Source, filter: SourceSearchFilter) => {
      setSearchFilters((current) => ({ ...current, [source]: filter }) as SearchFilterState);
    },
    onSearchSourceChange: setSearchSource
  });
}

function RecentSearchHarness({
  onRemoveRecentSearch,
  onSearch
}: {
  onRemoveRecentSearch: (query: string) => void;
  onSearch: (queryOverride?: string) => void;
}) {
  const [query, setQuery] = useState('');

  return searchScreen({
    renderFilters: () => null,
    query,
    readScope: 'recent-searches',
    recentSearches: ['codex', 'node seek', 'react native'],
    submittedQuery: '',
    onRemoveRecentSearch,
    onQueryChange: setQuery,
    onSearch
  });
}

type SearchFixtureProps = Partial<React.ComponentProps<typeof SearchScreen>> & { filter?: Partial<FilterInputs> };

function createSearchScreenProps({ filter, ...overrides }: SearchFixtureProps = {}) {
  const props: React.ComponentProps<typeof SearchScreen> = {
    busy: false,
    renderFilters: (placement) => <SearchFilterSheet {...filterDefaults} {...filter} {...placement} />,
    query: 'codex',
    readScope: `${overrides.searchSource ?? 'all'}:${overrides.submittedQuery ?? 'codex'}`,
    recentSearches: [],
    topicStateIndex,
    searchGroups: [],
    expectedSearchSources: defaultSearchSources,
    linuxDoAiState: { status: 'idle', enabled: false, count: 0 },
    linuxDoAiVisible: false,
    searchSource: 'all',
    submittedQuery: 'codex',
    onOpenTopic: jest.fn(),
    onManageContentSources: jest.fn(),
    onLoadMoreSearchSource: jest.fn<React.ComponentProps<typeof SearchScreen>['onLoadMoreSearchSource']>(),
    onRemoveRecentSearch: jest.fn(),
    onQueryChange: jest.fn(),
    onRetrySearchSource: jest.fn(),
    onRetryLinuxDoAiSearch: jest.fn(),
    onSearch: jest.fn(),
    onSearchFilterApply: jest.fn(),
    onToggleLinuxDoAiSearch: jest.fn(),
    onSearchSourceChange: jest.fn(),
    ...overrides
  };
  return props;
}

function searchScreen(overrides: SearchFixtureProps = {}) {
  return <SearchScreen {...createSearchScreenProps(overrides)} />;
}
async function renderSearchScreen(overrides: SearchFixtureProps = {}) {
  const props = createSearchScreenProps(overrides);
  const view = await render(<SearchScreen {...props} />);
  const update = (change: Partial<React.ComponentProps<typeof SearchScreen>>) =>
    view.rerender(<SearchScreen {...props} {...change} />);
  return { view, props, update };
}

async function confirmTags(view: SearchView, ...tags: string[]) {
  for (const tag of tags) {
    const label = `标签 ${tag}`;
    await waitFor(() => expect(view.getByLabelText(label)).toBeTruthy());
    await fireEvent.press(view.getByLabelText(label));
  }
  await fireEvent.press(view.getByRole('button', { name: '确认标签' }));
}

async function selectAuthor(view: SearchView, query: string, name: string) {
  await pressLabels(view, '展开更多筛选', '选择作者');
  await fireEvent.changeText(view.getByLabelText('搜索作者'), query);
  const label = `用户 ${name}`;
  await waitFor(() => expect(view.getByLabelText(label)).toBeTruthy());
  await fireEvent.press(view.getByLabelText(label));
  await flushFakeTimers();
}

describe('Search state', () => {
  it('checks the restored Yaohuo account on demand without forwarding the submitted keyword', async () => {
    const searchTopics = jest.fn<ReadGateway['searchTopics']>(async () => lastTopicPage([]));
    const runtime = createSearchRouteRuntime({ enabledSources: ['yaohuo'], readGateway: { searchTopics } });
    const { account } = runtime;
    account.sessionViewModels.yaohuo.restoredAccountPending = true;
    account.sessionViewModels.yaohuo.identityTrust = 'unknown';
    const view = await render(searchRoute(runtime));
    expect(account.reconcileAccountStatus).not.toHaveBeenCalled();
    await submitSearch(view, 'old');
    expect(account.reconcileAccountStatus).toHaveBeenCalledTimes(1);
    expect(account.reconcileAccountStatus).toHaveBeenCalledWith('yaohuo', 'initial');
    const confirmed = projectTestAccountSessions(createSiteSessionStates({ yaohuo: createLoggedInSession('yaohuo') }));
    const restored = createSearchRouteRuntime({
      enabledSources: ['yaohuo'],
      readGateway: { searchTopics },
      sessionViewModels: confirmed
    });
    await view.rerender(searchRoute(restored));
    expect(searchTopics).not.toHaveBeenCalled();
    expect(account.showYaohuoLogin).not.toHaveBeenCalled();
    expect(restored.account.reconcileAccountStatus).not.toHaveBeenCalled();
    expect(view.getByLabelText('搜索关键词').props.value).toBe('old');
  });

  it('keeps a completed search private to the original sources when another site becomes available', async () => {
    const searchTopics = jest.fn<ReadGateway['searchTopics']>(async () => lastTopicPage([firstTopic]));
    const route = (enabledSources: Source[]) =>
      searchRoute(createSearchRouteRuntime({ enabledSources, readGateway: { searchTopics } }));
    const view = await render(route(['v2ex']));
    await submitSearch(view, 'search words');
    await view.findByTestId('search-all-sources-settled');
    await view.rerender(route(['v2ex', 'linuxdo']));
    expect(view.getByTestId('search-source-linuxdo')).toBeTruthy();
    expect(searchTopics.mock.calls.map(([input]) => input.source)).toEqual(['v2ex']);
    expect(view.getByLabelText('搜索结果，已完成，有可打开结果').props.accessibilityState.busy).toBe(false);
  });

  it('restores failed history edits when Search returns from a frozen stack', async () => {
    const storageKey = 'reader-search-history';
    const previous = await AsyncStorage.getItem(storageKey);
    await AsyncStorage.setItem(storageKey, JSON.stringify(['saved query']));
    const pendingWrite = Promise.withResolvers<void>();
    const write = jest.spyOn(AsyncStorage, 'setItem').mockImplementationOnce(() => pendingWrite.promise);
    const runtime = createSearchRouteRuntime({ enabledSources: ['v2ex'] });
    const frozen = new Promise<never>(() => {});
    function FreezeSearch({ hidden }: { hidden: boolean }) {
      // React Native Screens retains the mounted route behind a Suspense fallback.
      if (hidden) throw frozen;
      return <SearchRoute />;
    }
    const route = (hidden: boolean) => (
      <SearchRouteRuntimeProvider value={runtime}>
        <Suspense fallback={<Text>覆盖搜索的页面</Text>}>
          <FreezeSearch hidden={hidden} />
        </Suspense>
      </SearchRouteRuntimeProvider>
    );
    const searchLabel = '搜索最近记录 saved query';
    const view = await render(route(false));
    try {
      await view.findByLabelText(searchLabel);
      const idleData = lastSearchListData;
      const idleCommits = mockSearchInputCommit.mock.calls.length;
      mockSearchFocused = false;
      await view.rerender(route(false));
      mockSearchFocused = true;
      await view.rerender(route(false));
      expect(lastSearchListData).toBe(idleData);
      expect(mockSearchInputCommit.mock.calls.length).toBe(idleCommits);

      await fireEvent.press(await view.findByLabelText('删除最近搜索 saved query'));
      await waitFor(() => expect(write).toHaveBeenCalledWith(storageKey, '[]'));
      expect(view.queryByLabelText(searchLabel)).toBeNull();
      mockSearchFocused = false;
      await view.rerender(route(false));
      await view.rerender(route(true));
      expect(view.getByText('覆盖搜索的页面')).toBeTruthy();
      await act(async () => pendingWrite.reject(new Error('temporary local write failure')));
      expect(runtime.notify).not.toHaveBeenCalled();

      mockSearchFocused = true;
      await view.rerender(route(false));
      expect(view.getByLabelText(searchLabel)).toBeTruthy();
      expect(runtime.notify).toHaveBeenCalledTimes(1);
      expect(runtime.notify).toHaveBeenCalledWith(expect.stringContaining('最近搜索保存失败'));
      expect(write).toHaveBeenCalledTimes(1);
    } finally {
      mockSearchFocused = true;
      pendingWrite.resolve();
      write.mockRestore();
      await view.unmount();
      if (previous === null) await AsyncStorage.removeItem(storageKey);
      else await AsyncStorage.setItem(storageKey, previous);
    }
  });

  it.each([
    { pageKind: 'origin page', verify: false },
    { pageKind: 'numeric page', verify: true },
    { pageKind: 'origin page', verify: true },
    { pageKind: 'buffered page', verify: true }
  ] as const)('continues the LinuxDo preview for $pageKind (verification: $verify)', async ({ pageKind, verify }) => {
    const enabledSources = ['linuxdo', 'v2ex'] as const;
    const sessionViewModels = linuxDoSessions();
    const tail = { ...linuxTopic, id: '104', title: '下一原站页的主题' };
    const continuation =
      pageKind === 'numeric page'
        ? undefined
        : pageKind === 'buffered page'
          ? { page: 2, offset: 15, bufferedPage: { rawItems: [tail], hasMore: false } }
          : { page: 3, offset: 0 };
    let needsVerification = verify;
    const searchTopics = jest.fn<ReadGateway['searchTopics']>(async ({ source, page }) => {
      if (source === 'v2ex') return { items: [], errors: {}, hasMore: false };
      if (page === 2 && needsVerification) {
        needsVerification = false;
        return verificationRequiredPage('linuxdo', 'linux.do 需要验证');
      }
      if (page === 2) return lastTopicPage([linuxTopic, tail]);
      return { items: [linuxTopic, linuxTopic], errors: {}, hasMore: true, nextPage: 2, continuation };
    });
    const runtime = createSearchRouteRuntime({ enabledSources, sessionViewModels, readGateway: { searchTopics } });
    const view = await render(searchRoute(runtime));
    await submitSearch(view, 'android');
    await fireEvent.press(await view.findByLabelText('查看 linux.do 全部搜索结果'));
    expect(view.getAllByText(linuxTopic.title)).toHaveLength(2);
    expect(await view.findByTestId('search-load-more-linuxdo-page-2')).toBeTruthy();
    const sentinel = visibleLoadMore(firstSearchPage('linuxdo', 'linux.do', [linuxTopic, linuxTopic]), 2, 2);
    await fireEvent(view.getByTestId('search-complete'), 'scrollBeginDrag');
    await showLoadMore(view, sentinel);
    const verification = jest.mocked(runtime.account.requestReadVerification);
    if (verify) {
      await waitFor(() => expect(verification).toHaveBeenCalledTimes(1));
      const [site, message, recovery] = verification.mock.calls[0];
      expect([site, message]).toEqual(['linuxdo', 'linux.do 需要验证']);
      await actAndWait(() => expect(recovery.resume()).resolves.toBe('completed'));
    }
    expect(await view.findByText(tail.title)).toBeTruthy();
    expect(view.getAllByText(linuxTopic.title)).toHaveLength(2);
    const requests = searchTopics.mock.calls.map(([input]) => input).filter((input) => input.source === 'linuxdo');
    expect(requests.map(({ page, continuation }) => [page, continuation])).toEqual([
      [1, undefined],
      [2, continuation],
      ...(verify ? [[2, continuation]] : [])
    ]);
    expect(verification).toHaveBeenCalledTimes(verify ? 1 : 0);
  });

  describe('linux.do ordinary and related search results', () => {
    const relatedTitle = '相关主题';
    const notice = '没有完全匹配的结果，以下是相关结果。';
    const empty = { posts: [], grouped_search_result: { post_ids: [], error: null } };
    const response = (titles: string[], hasMore = false, firstId = 1) => {
      const topics = titles.map((title, i) => ({
        id: firstId + i,
        title,
        created_at: '2026-08-15T00:00:00Z',
        posts_count: 1
      }));
      const posts = topics.map(({ id }) => ({ id: id + 100, topic_id: id, post_number: 1, username: 'reader' }));
      return Response.json({
        topics,
        posts,
        grouped_search_result: { post_ids: posts.map(({ id }) => id), more_full_page_results: hasMore }
      });
    };
    async function search(query: string, ordinary: (page: string) => Response, related = true) {
      appQueryClient.clear();
      const enabledSources = ['linuxdo'] as const;
      const sessionViewModels = linuxDoSessions();
      const ordinaryPages: string[] = [];
      const fetcher = async (input: string) => {
        const url = new URL(input);
        if (url.origin !== 'https://linux.do') throw new Error('意外的搜索来源');
        if (url.pathname === '/session/csrf.json') return Response.json({ csrf: 'local-fixture' });
        if (url.pathname === '/discourse-ai/embeddings/semantic-search')
          return related ? response([relatedTitle], false, 101) : Response.json(empty);
        if (url.pathname !== '/search') throw new Error(`意外的搜索路径 ${url.pathname}`);
        const page = url.searchParams.get('page') || '';
        ordinaryPages.push(page);
        return ordinary(page);
      };
      const readGateway = createReadGateway({
        ...inactiveReadingDependencies(),
        beforeRequest: async () => undefined,
        fetcher,
        anonymousFetcher: fetcher,
        getVisibleContentSources: () => enabledSources,
        linuxDoUserAgent: () => 'fixture',
        nodeSeekUserAgent: () => 'fixture',
        readSessionRuntimeSnapshot: (source) => ({
          source,
          authenticated: sessionViewModels[source].isLoggedIn,
          identityKey: `${source}:tester`,
          identityTrust: sessionViewModels[source].identityTrust,
          sourceEnabled: true,
          sessionTransitionPending: false,
          sessionEpoch: 0
        })
      });
      const runtime = createSearchRouteRuntime({ readGateway, enabledSources, sessionViewModels });
      const view = await render(searchRoute(runtime));
      await fireEvent.press(view.getByTestId('search-source-linuxdo'));
      await fireEvent.press(view.getByLabelText('打开搜索筛选，当前默认'));
      await pressTexts(view, '相关', '确认筛选');
      await submitSearch(view, query);
      await view.findByText(related ? '1 条 AI 结果' : '未找到 AI 结果');
      const toggle = view.getByLabelText('AI 搜索');
      return { view, toggle, ordinaryPages };
    }
    async function ordinaryResult(...args: Parameters<typeof search>) {
      const result = await search(...args);
      const { view, toggle } = result;
      expect(toggle.props.accessibilityState.checked).toBe(false);
      expect(view.queryByText(relatedTitle)).toBeNull();
      expect(view.queryByText(notice)).toBeNull();
      return result;
    }
    it('keeps ordinary failures visible with related results enabled', async () => {
      const { view, toggle } = await ordinaryResult('failed ordinary search', () =>
        Response.json({ ...empty, grouped_search_result: { post_ids: [], error: '原站搜索失败' } })
      );
      expect(await view.findByText('原站搜索失败')).toBeTruthy();
      await fireEvent(toggle, 'valueChange', true);
      expect(view.getByText('原站搜索失败')).toBeTruthy();
      expect(view.queryByText(relatedTitle)).toBeNull();
      expect(view.queryByText('找不到结果')).toBeNull();
    });
    it('continues the filtered ordinary page with related results visible', async () => {
      const { view, toggle, ordinaryPages } = await ordinaryResult('filtered window -hidden', (page) =>
        page === '1'
          ? response(
              Array.from({ length: 50 }, (_, i) => `hidden ${i}`),
              true
            )
          : response([linuxTopic.title])
      );
      expect(await view.findByText('linux.do 没有匹配结果')).toBeTruthy();
      const continueSearch = () => view.getByRole('button', { name: '继续搜索 linux.do' });
      expect(continueSearch()).toBeTruthy();
      await fireEvent(toggle, 'valueChange', true);
      expect(view.getByText(relatedTitle)).toBeTruthy();
      expect(view.queryByTestId('search-load-more-linuxdo-page-2')).toBeNull();
      await fireEvent.press(continueSearch());
      expect(await view.findByText(linuxTopic.title)).toBeTruthy();
      expect(ordinaryPages).toEqual(['1', '2']);
      expect(view.queryByText('找不到结果')).toBeNull();
    });
  });

  it('waits for the requested search page to commit before another drag can advance its Query cursor', async () => {
    const first: Topic = { ...firstTopic, source: 'nodeseek' };
    const second: Topic = { ...secondTopic, source: 'nodeseek' };
    const third: Topic = { ...second, id: 'search-3', title: '第三页主题' };
    const searchTopics = jest
      .fn<ReadGateway['searchTopics']>()
      .mockResolvedValueOnce({ items: [first], errors: {}, hasMore: true, nextPage: 2 })
      .mockResolvedValueOnce({ items: [second], errors: {}, hasMore: true, nextPage: 3 })
      .mockResolvedValue(lastTopicPage([third]));
    const runtime = nodeSeekRuntime(searchTopics);
    const view = await render(searchRoute(runtime));
    const notifications: (() => void)[] = [];
    try {
      await searchNodeSeek(view, 'codex');
      const group = nodeSeekFirstPage(first);
      const sentinel = visibleLoadMore(group, 2, 1);
      const list = view.getByTestId('search-complete');
      notifyManager.setScheduler((callback) => notifications.push(callback));
      await act(async () => {
        list.props.onScrollBeginDrag();
        list.props.onViewableItemsChanged({ viewableItems: [sentinel], changed: [sentinel] });
        // Query can settle before its scheduled observer notifications commit the new list props.
        for (let index = 0; index < 40; index += 1) await Promise.resolve();
        list.props.onScrollBeginDrag();
        list.props.onViewableItemsChanged({ viewableItems: [sentinel], changed: [sentinel] });
        for (let index = 0; index < 40; index += 1) await Promise.resolve();
      });
      expect(searchTopics.mock.calls.map(([request]) => request.page)).toEqual([1, 2]);
      notifyManager.setScheduler(defaultScheduler);
      await act(async () => notifications.splice(0).forEach((notify) => notify()));
      await waitFor(() => expect(view.getByTestId('search-load-more-nodeseek-page-3')).toBeTruthy());
      expectTexts(view, '第一页主题', '第二页主题');
      const nextSentinel = visibleLoadMore({ ...group, items: [first, second], nextPage: 3 }, 3, 3);
      await fireEvent(view.getByTestId('search-complete'), 'scrollBeginDrag');
      await showLoadMore(view, nextSentinel);
      await waitFor(() => expect(view.getByText('第三页主题')).toBeTruthy());
      expect(searchTopics.mock.calls.map(([request]) => request.page)).toEqual([1, 2, 3]);
    } finally {
      notifyManager.setScheduler(defaultScheduler);
      await act(async () => {
        notifications.splice(0).forEach((notify) => notify());
        await appQueryClient.cancelQueries();
      });
    }
  });

  it('keeps pagination feedback with the search account that actually loaded the page', async () => {
    const enabledSources = ['nodeseek'] as const;
    const first: Topic = { ...firstTopic, source: 'nodeseek', title: '旧账号第一页' };
    const second: Topic = { ...secondTopic, source: 'nodeseek', title: '旧账号第二页' };
    const replacementFirst: Topic = { ...first, id: 'replacement-1', title: '新账号第一页' };
    const replacementSecond: Topic = { ...second, id: 'replacement-2', title: '新账号第二页' };
    const twoPages = (start: Topic, end: Topic) =>
      jest
        .fn<ReadGateway['searchTopics']>()
        .mockResolvedValueOnce({ items: [start], errors: {}, hasMore: true, nextPage: 2 })
        .mockResolvedValue(lastTopicPage([end]));
    const searchTopicsA = twoPages(first, second);
    const searchTopicsB = twoPages(replacementFirst, replacementSecond);
    const routeRuntime = (id: string, epoch: number, searchTopics: ReadGateway['searchTopics']) => {
      const sessionViewModels = projectTestAccountSessions(
        createSiteSessionStates({
          nodeseek: createLoggedInSession('nodeseek', {
            cookieSummary: ['session-present'],
            currentUser: { ...testAccountUser('nodeseek'), id }
          })
        })
      );
      const readGateway = {
        getReadPlan: (source: Source, operation: ForumReadOperation) =>
          resolveForumReadPlan(
            source,
            operation,
            source === 'nodeseek',
            source === 'nodeseek' ? confirmedSessionSnapshot(source, `nodeseek:${id}`, epoch) : undefined
          ),
        searchTopics,
        searchTagOptions: jest.fn(async () => []),
        searchUserOptions: jest.fn(async () => [])
      };
      return createSearchRouteRuntime({ readGateway, enabledSources, sessionViewModels });
    };

    const accountA = routeRuntime('123', 0, searchTopicsA);
    const accountB = routeRuntime('456', 1, searchTopicsB);
    const view = await render(searchRoute(accountA));
    const pageStatus = 'search-page-loaded-nodeseek-page-2';
    const loadMore = async (topic: Topic) => {
      const sentinel = visibleLoadMore(nodeSeekFirstPage(topic), 2, 1);
      await fireEvent(view.getByTestId('search-complete'), 'scrollBeginDrag');
      await showLoadMore(view, sentinel);
    };
    try {
      await searchNodeSeek(view, 'same');
      await loadMore(first);
      await waitFor(() => expect(view.getByTestId(pageStatus)).toBeTruthy());
      expect(view.getByText('已载入 2 条')).toBeTruthy();
      expect(searchTopicsA.mock.calls.map(([request]) => request.page)).toEqual([1, 2]);

      await view.rerender(searchRoute(accountA));
      expect(view.getByTestId(pageStatus)).toBeTruthy();
      mockSearchFocused = false;
      await view.rerender(searchRoute(accountB));
      mockSearchFocused = true;
      await view.rerender(searchRoute(accountB));
      await waitFor(() => expect(view.getByText(replacementFirst.title)).toBeTruthy());
      expect(view.queryByText(second.title)).toBeNull();
      expect(view.getByTestId('search-load-more-nodeseek-page-2')).toBeTruthy();
      expect(searchTopicsB.mock.calls.map(([request]) => request.page)).toEqual([1]);
      expect(view.queryByTestId(pageStatus)).toBeNull();

      await loadMore(replacementFirst);
      await waitFor(() => expect(view.getByText(replacementSecond.title)).toBeTruthy());
      expect(view.getByTestId(pageStatus)).toBeTruthy();
      expect(view.getByText('已载入 2 条')).toBeTruthy();
      expect(searchTopicsB.mock.calls.map(([request]) => request.page)).toEqual([1, 2]);
    } finally {
      mockSearchFocused = true;
    }
  });

  it.each(['network failure', 'focus cancellation'] as const)(
    'resumes NodeSeek pagination after %s without losing loaded results',
    async (interruption) => {
      const first: Topic = { ...firstTopic, source: 'nodeseek', url: 'https://www.nodeseek.com/post-1-1' };
      const second: Topic = { ...secondTopic, source: 'nodeseek', url: 'https://www.nodeseek.com/post-2-1' };
      const pendingPage = Promise.withResolvers<Awaited<ReturnType<ReadGateway['searchTopics']>>>();
      const searchTopics = jest
        .fn<ReadGateway['searchTopics']>()
        .mockResolvedValueOnce({ items: [first], errors: {}, hasMore: true, nextPage: 2 })
        .mockImplementationOnce(async ({ signal }) => {
          const abort = () => pendingPage.reject(new Error('request canceled'));
          signal?.addEventListener('abort', abort, { once: true });
          try {
            return await pendingPage.promise;
          } finally {
            signal?.removeEventListener('abort', abort);
          }
        })
        .mockResolvedValue(lastTopicPage([second]));
      const runtime = nodeSeekRuntime(searchTopics);
      const route = () => searchRoute(runtime);
      const view = await render(route());
      try {
        await searchNodeSeek(view, 'codex');
        const sentinel = visibleLoadMore(nodeSeekFirstPage(first), 2, 1);
        const drag = () => dragToLoadMore(view, sentinel);
        await drag();
        await waitFor(() => expect(view.getByText('正在加载更多 NodeSeek')).toBeTruthy());
        expect(searchTopics.mock.calls.map(([request]) => request.page)).toEqual([1, 2]);
        if (interruption === 'network failure') {
          await act(async () => pendingPage.reject(new Error('第二页临时网络失败')));
          await waitFor(() => expect(view.getByText('重试加载 NodeSeek')).toBeTruthy());
          await fireEvent.press(view.getByText('重试加载 NodeSeek'));
        } else {
          mockSearchFocused = false;
          await view.rerender(route());
          await waitFor(() => expect(view.getByText('继续下滑加载更多 NodeSeek')).toBeTruthy());
          expect(searchTopics.mock.calls[1][0].signal?.aborted).toBe(true);
          mockSearchFocused = true;
          await view.rerender(route());
          expect(view.queryByText('重试加载 NodeSeek')).toBeNull();
          expect(view.queryByTestId('search-page-loaded-nodeseek-page-2')).toBeNull();
          await drag();
        }
        expect(searchTopics.mock.calls.map(([request]) => request.page)).toEqual([1, 2, 2]);
        await waitFor(() => expect(view.getByText('第二页主题')).toBeTruthy());
        expect(view.getByText('第一页主题')).toBeTruthy();
        if (interruption === 'focus cancellation') {
          expect(view.getByTestId('search-page-loaded-nodeseek-page-2')).toBeTruthy();
        }
      } finally {
        await actAndWait(() => appQueryClient.cancelQueries());
        await view.unmount();
        mockSearchFocused = true;
      }
    }
  );

  it('counts native input and clearing as activity but not controlled value updates', async () => {
    const previous = AppState.currentState;
    AppState.currentState = 'active';
    let now = 100_000;
    const clock = jest.spyOn(performance, 'now').mockImplementation(() => now);
    recordUserInteraction();
    try {
      const { view, props, update } = await renderSearchScreen();
      now += 60_000;
      await update({ query: '程序赋值' });
      expect(userPresent()).toBe(false);
      await fireEvent(view.getByTestId('search-query'), 'change', { nativeEvent: { text: '真实输入' } });
      expect(userPresent()).toBe(true);
      now += 60_000;
      await fireEvent.press(view.getByLabelText('清空搜索关键词'));
      expect(props.onQueryChange).toHaveBeenLastCalledWith('');
      expect(props.onSearch).not.toHaveBeenCalled();
      expect(userPresent()).toBe(true);
      await update({ query: '' });
      expect(view.queryByRole('button', { name: '清空搜索关键词' })).toBeNull();
    } finally {
      clock.mockRestore();
      AppState.currentState = previous;
    }
  });

  it('orders tabs and results without sending an earlier search to a re-enabled site', async () => {
    const sent: Source[] = [];
    const searchTopics: ReadGateway['searchTopics'] = async ({ source }) => {
      sent.push(source);
      return lastTopicPage([createTestTopic(source, '101', { title: source + ' 主题' })]);
    };
    const sessionViewModels = projectTestAccountSessions(
      createSiteSessionStates({ nodeseek: createLoggedInSession('nodeseek') })
    );
    const route = (enabledSources: Source[]) =>
      searchRoute(createSearchRouteRuntime({ enabledSources, sessionViewModels, readGateway: { searchTopics } }));
    const view = await render(route(['nodeseek', 'v2ex']));
    const tabs = () =>
      view
        .getAllByRole('button')
        .filter((tab) => tab.props.testID?.startsWith('search-source-'))
        .map((tab) => tab.props.testID);
    const headers = () => view.getAllByLabelText(/^查看 .* 全部搜索结果$/).map((node) => node.props.accessibilityLabel);
    const nodeSeek = '查看 NodeSeek 全部搜索结果';
    const v2ex = '查看 V2EX 全部搜索结果';
    await submitSearch(view, 'search words');
    await view.findByTestId('search-all-sources-settled');
    expect(tabs()).toEqual(['search-source-all', 'search-source-nodeseek', 'search-source-v2ex']);
    expect(headers()).toEqual([nodeSeek, v2ex]);
    expect([...sent].sort()).toEqual(['nodeseek', 'v2ex']);

    await view.rerender(route(['v2ex', 'nodeseek']));
    expect(tabs()).toEqual(['search-source-all', 'search-source-v2ex', 'search-source-nodeseek']);
    expect(headers()).toEqual([v2ex, nodeSeek]);
    await view.rerender(route(['v2ex']));
    await view.rerender(route(['v2ex', 'nodeseek']));
    expect(headers()).toEqual([v2ex]);
    await fireEvent.press(view.getByTestId('search-source-nodeseek'));
    expect(view.getByTestId('search-source-nodeseek').props.accessibilityState.selected).toBe(true);
    expectNoTexts(view, 'nodeseek 主题', 'v2ex 主题');
    await fireEvent.press(view.getByTestId('search-source-all'));
    expect(headers()).toEqual([v2ex]);
    expect(sent).toHaveLength(2);

    await fireEvent.press(view.getByLabelText('提交搜索'));
    await view.findByTestId('search-all-sources-settled');
    expect(sent.slice(2).sort()).toEqual(['nodeseek', 'v2ex']);
    expect(headers()).toEqual([v2ex, nodeSeek]);
    await fireEvent.press(view.getByTestId('search-source-v2ex'));
    await view.rerender(route(['nodeseek', 'v2ex']));
    expect(view.getByTestId('search-source-v2ex').props.accessibilityState.selected).toBe(true);
    await view.rerender(route([]));
    expect(tabs()).toEqual(['search-source-all']);
    expectNoTexts(view, 'nodeseek 主题', 'v2ex 主题');
    expect(view.getByText('尚未启用内容源')).toBeTruthy();
    expect(view.getByLabelText('搜索关键词').props.value).toBe('search words');
    expect(view.getByLabelText('搜索结果').props.accessibilityState.busy).toBe(false);
    await fireEvent.press(view.getByLabelText('前往更多管理'));
    expect(mockSearchNavigationDispatch).toHaveBeenLastCalledWith(
      StackActions.popTo('MainTabs', { screen: 'more', params: { intent: 'manage-content-sources' } })
    );
  });

  it('submits a recent search immediately and removes only the selected entry', async () => {
    for (const platformName of ['ios', 'android'] as const) {
      const platform = jest.replaceProperty(Platform, 'OS', platformName);
      try {
        const onRemoveRecentSearch = jest.fn<(query: string) => void>();
        const onSearch = jest.fn<(queryOverride?: string) => void>();
        const lightSettings: ReaderSettings = { ...createEmptyReaderData().settings, theme: 'light' };
        const darkSettings: ReaderSettings = { ...lightSettings, theme: 'dark' };
        const themedHistory = (settings: ReaderSettings) => (
          <ReaderStyleProvider value={{ settings: resolveReaderStyleSettings(settings), theme: createTheme(settings) }}>
            <RecentSearchHarness onRemoveRecentSearch={onRemoveRecentSearch} onSearch={onSearch} />
          </ReaderStyleProvider>
        );
        const view = await render(themedHistory(lightSettings));

        for (const settings of [lightSettings, darkSettings]) {
          if (settings === darkSettings) await view.rerender(themedHistory(settings));
          for (const [label, iconName] of [
            ['搜索最近记录 codex', 'history'],
            ['删除最近搜索 react native', 'close']
          ] as const) {
            const button = view.getByLabelText(label);
            const icon = button.children
              .filter((node) => typeof node !== 'string')
              .find((node) => node.type === 'WzSearchHistoryIcon');
            const frame = button.parent?.children
              .filter((node) => typeof node !== 'string')
              .find((node) => node.type === 'WzSearchHistoryFrame');
            if (platformName === 'android') {
              expect(icon?.props).toMatchObject({
                accessible: false,
                icon: iconName,
                color: createTheme(settings).muted
              });
              expect(frame?.props).toMatchObject({
                accessible: false,
                surfaceColor: createTheme(settings).surface,
                lineColor: createTheme(settings).line,
                cornerRadius: readerRadii.surface,
                lineWidth: StyleSheet.hairlineWidth,
                roundTop: iconName === 'history',
                roundBottom: iconName === 'close'
              });
            } else {
              expect(icon).toBeUndefined();
              expect(frame).toBeUndefined();
            }
          }
          expect(view.queryAllByRole('image')).toHaveLength(0);
        }

        expect(view.getAllByLabelText(/^搜索最近记录 /).map((entry) => entry.props.accessibilityLabel)).toEqual([
          '搜索最近记录 codex',
          '搜索最近记录 node seek',
          '搜索最近记录 react native'
        ]);
        expect(
          view
            .getByLabelText('搜索最近记录 node seek')
            .parent?.children.some((node) => typeof node !== 'string' && node.type === 'WzSearchHistoryFrame')
        ).toBe(false);
        const recentSearchButton = view.getByLabelText('搜索最近记录 codex');
        expect(StyleSheet.flatten(recentSearchButton.props.style).minHeight).toBeGreaterThanOrEqual(48);
        await fireEvent.press(recentSearchButton);
        expect(onSearch).toHaveBeenCalledTimes(1);
        expect(onSearch).toHaveBeenCalledWith('codex');

        const deleteButton = view.getByLabelText('删除最近搜索 react native');
        expect(StyleSheet.flatten(deleteButton.props.style).minHeight).toBeGreaterThanOrEqual(48);
        expect(
          lastSearchListSeparatorComponent?.({
            leadingItem: lastSearchListData[1],
            trailingItem: lastSearchListData[2]
          })
        ).toBeNull();
        expect(
          lastSearchListSeparatorComponent?.({
            leadingItem: lastSearchListData[0],
            trailingItem: lastSearchListData[1]
          })
        ).toBeTruthy();
        await fireEvent.press(deleteButton);
        expect(onRemoveRecentSearch).toHaveBeenCalledTimes(1);
        expect(onRemoveRecentSearch).toHaveBeenCalledWith('react native');
        expect(view.getByLabelText('搜索关键词').props.value).toBe('');
        expect(onSearch).toHaveBeenCalledTimes(1);
        await view.unmount();
      } finally {
        platform.restore();
      }
    }
  });

  it('keeps successful source results available while retrying only the failed source', async () => {
    const searchGroups: SearchGroup[] = [
      {
        source: 'v2ex',
        label: 'V2EX',
        items: [firstTopic]
      },
      {
        source: 'linuxdo',
        label: 'linux.do',
        items: [],
        error: 'linux.do 暂时不可用'
      },
      {
        source: 'nodeseek',
        label: 'NodeSeek',
        items: [],
        errorKind: 'invalid-query',
        error: '搜索词太短，请至少输入两个字符。'
      }
    ];
    const { view, props } = await renderSearchScreen({ searchGroups });

    expect(view.getByText('搜索词太短，请至少输入两个字符。')).toBeTruthy();
    expect(view.queryByRole('button', { name: '重试 NodeSeek' })).toBeNull();
    expectTexts(view, '第一页主题', 'linux.do 暂时不可用');
    await fireEvent.press(view.getByText('重试 linux.do'));
    expect(props.onRetrySearchSource).toHaveBeenCalledTimes(1);
    expect(props.onRetrySearchSource).toHaveBeenCalledWith('linuxdo');
  });

  it('keeps loading and pending sources out of terminal search states', async () => {
    const { view } = await renderSearchScreen({
      searchGroups: [
        { source: 'v2ex', label: 'V2EX', items: [firstTopic] },
        {
          source: 'linuxdo',
          label: 'linux.do',
          items: [{ ...firstTopic, source: 'linuxdo', id: 'linux-1' }],
          error: '第 2 页请求失败',
          retryPage: 2,
          hasMore: true,
          nextPage: 2
        },
        { source: 'nodeseek', label: 'NodeSeek', items: [], loading: true },
        { source: 'yaohuo', label: '妖火', items: [], settled: false }
      ]
    });

    expect(view.getAllByText('第一页主题')).toHaveLength(2);
    expectTexts(view, '第 2 页请求失败', 'NodeSeek 搜索中', '等待账号状态');
    expectNoTexts(view, 'NodeSeek 没有匹配结果', '妖火 没有匹配结果');
    expect(view.queryByTestId('search-all-sources-settled')).toBeNull();
    expect(view.getByLabelText('搜索结果，等待来源结算').props.accessibilityState.busy).toBe(true);

    await view.rerender(
      searchScreen({
        busy: true,
        searchGroups: [{ source: 'v2ex', label: 'V2EX', items: [], loading: true }]
      })
    );

    expect(view.getByText('V2EX 搜索中')).toBeTruthy();
    expect(view.queryByText('第一页主题')).toBeNull();

    await view.rerender(
      searchScreen({
        searchSource: 'v2ex',
        busy: true,
        searchGroups: [{ ...v2exFirstPage([firstTopic]), loadingMore: true }]
      })
    );

    expect(view.getByText('正在加载更多 V2EX')).toBeTruthy();
  });

  it('renders external search as an action and hides anonymous source filters', async () => {
    const onOpenExternalSearch = jest.fn<(url: string) => void>();
    const url = 'https://www.google.com/search?q=site%3Alinux.do+codex';
    const externalProps: SearchFixtureProps = {
      externalSearchSources: ['linuxdo'],
      onOpenExternalSearch,
      expectedSearchSources: ['linuxdo'],
      searchGroups: [
        {
          source: 'linuxdo',
          label: 'linux.do',
          items: [],
          externalSearchUrl: url,
          settled: true
        }
      ]
    };
    const { view } = await renderSearchScreen({ ...externalProps, searchSource: 'linuxdo' });

    expect(view.getByTestId('search-complete')).toBeTruthy();
    expect(view.getByLabelText('搜索结果，已完成，有可打开入口')).toBeTruthy();
    expect(view.queryByLabelText(/打开搜索筛选/)).toBeNull();
    expect(view.queryByText('linux.do 没有匹配结果')).toBeNull();
    expect(view.getByText('再次去 Google 搜索')).toBeTruthy();

    await fireEvent.press(view.getByTestId('search-external-linuxdo'));
    expect(onOpenExternalSearch).toHaveBeenCalledWith(url);

    await view.rerender(<SearchScreen {...createSearchScreenProps(externalProps)} />);
    const externalRow = within(view.getByTestId('search-external-linuxdo').parent!);
    expect(externalRow.getByText('linux.do')).toHaveStyle({ fontSize: 16, fontWeight: '600' });
    expect(view.getByText('去 Google 搜索')).toBeTruthy();
    expect(view.queryByLabelText('查看 linux.do 全部搜索结果')).toBeNull();
  });

  it('shows fixed all-source previews and opens the selected source list', async () => {
    const thirdTopic: Topic = {
      ...firstTopic,
      id: 'search-3',
      title: '第三条主题',
      url: 'https://www.v2ex.com/t/3'
    };
    const searchGroups: SearchGroup[] = [
      v2exFirstPage([firstTopic, secondTopic, thirdTopic]),
      {
        source: 'linuxdo',
        label: 'linux.do',
        items: [{ ...firstTopic, source: 'linuxdo', id: 'linux-1', title: 'linux.do 主题' }]
      },
      {
        source: 'nodeseek',
        label: 'NodeSeek',
        items: [{ ...firstTopic, source: 'nodeseek', id: 'node-1', title: 'NodeSeek 主题' }]
      },
      {
        source: 'yaohuo',
        label: '妖火',
        items: [{ ...firstTopic, source: 'yaohuo', id: 'yaohuo-1', title: '妖火主题' }]
      }
    ];
    const { view, props } = await renderSearchScreen({ searchGroups });

    expect(view.getAllByLabelText(/^查看 .* 全部搜索结果$/).map((node) => node.props.accessibilityLabel)).toEqual([
      '查看 V2EX 全部搜索结果',
      '查看 linux.do 全部搜索结果',
      '查看 NodeSeek 全部搜索结果',
      '查看 妖火 全部搜索结果'
    ]);
    expectTexts(view, '第一页主题', '第二页主题');
    expect(view.queryByText('第三条主题')).toBeNull();
    expect(view.queryByTestId('search-load-more-v2ex-page-2')).toBeNull();
    expect(view.getByTestId('search-overview-source-v2ex')).toBeTruthy();
    expect(view.queryByLabelText('收起V2EX搜索结果')).toBeNull();
    expectTexts(view, 'linux.do 主题', 'NodeSeek 主题', '妖火主题');

    await fireEvent.press(view.getByLabelText('查看 V2EX 全部搜索结果'));
    expect(props.onSearchSourceChange).toHaveBeenCalledWith('v2ex');
  });

  it.each(['all', 'linuxdo'] as const)(
    'shows the matched reply author in %s results and opens the same topic',
    async (searchSource) => {
      const authorAvatar = 'https://linux.do/user_avatar/linux.do/reply-author/96/1.png';
      const result: SearchTopic = {
        ...firstTopic,
        source: 'linuxdo',
        id: '510',
        url: 'https://linux.do/t/ai-discussion/510',
        title: '回复命中的主题',
        author: '楼主',
        authorId: 'op',
        matchedReplyAuthor: { author: '回帖佬', authorAvatar }
      };
      const { view, props } = await renderSearchScreen({
        searchSource,
        expectedSearchSources: ['linuxdo'],
        searchGroups: [{ source: 'linuxdo', label: 'linux.do', items: [result], settled: true }]
      });

      expect(view.getByText('回帖佬 · 回复者')).toBeTruthy();
      expect(JSON.stringify(view.toJSON())).toContain(authorAvatar);
      await fireEvent.press(view.getByLabelText(/^回复命中的主题，.*回帖佬 · 回复者/));
      expect(props.onOpenTopic).toHaveBeenCalledWith(
        expect.objectContaining({ id: '510', author: '楼主', authorId: 'op' })
      );
    }
  );

  it.each(['all', 'yaohuo'] as const)(
    'offers login without resubmitting a blocked Yaohuo search in %s',
    async (searchSource) => {
      const message = '登录妖火后查看';
      const { view, props } = await renderSearchScreen({
        searchSource,
        expectedSearchSources: ['yaohuo'],
        searchGroups: [
          {
            source: 'yaohuo',
            label: '妖火',
            items: [],
            error: message,
            errorKind: 'login-expired',
            authNotice: { kind: 'login-expired', message, tone: 'danger' }
          }
        ]
      });
      expect(view.getAllByText(message)).toHaveLength(1);
      expect(view.queryByText('重试 妖火')).toBeNull();
      expect(props.onRetrySearchSource).not.toHaveBeenCalled();
      await pressLabels(view, '登录妖火');
      expect(props.onRetrySearchSource).toHaveBeenCalledWith('yaohuo');
      expect(props.onSearch).not.toHaveBeenCalled();
    }
  );

  it('shows a login-required outcome as guidance instead of a retryable source error', async () => {
    const message = 'linux.do 登录已失效，请重新登录。';
    const { view } = await renderSearchScreen({
      searchGroups: [
        {
          source: 'linuxdo',
          label: 'linux.do',
          items: [],
          error: message,
          errorKind: 'login-expired',
          authNotice: {
            kind: 'login-expired',
            message,
            tone: 'danger'
          }
        }
      ]
    });

    expect(view.getByText(message)).toBeTruthy();
    expect(view.queryByText('重试 linux.do')).toBeNull();
  });

  it('disables duplicate submission while a submitted search is still running', async () => {
    const onSearch = jest.fn<(queryOverride?: string) => void>();
    const { view } = await renderSearchScreen({ busy: true, onSearch });

    expect(view.getByRole('status', { name: '搜索中', busy: true })).toBeTruthy();
    expect(view.queryByText('搜索中')).toBeNull();
    expect(view.getByTestId('search-list').props.accessibilityLiveRegion).toBe('polite');
    expect(view.getByTestId('search-list').props.accessibilityState.busy).toBe(true);
    expect(view.getByLabelText('提交搜索').props.accessibilityState.disabled).toBe(true);
    await fireEvent.press(view.getByLabelText('提交搜索'));

    const history = await renderSearchScreen({ busy: true, onSearch, query: '', recentSearches: ['codex'] });
    expect(history.view.getByLabelText('搜索最近记录 codex').props.accessibilityState.disabled).toBe(true);
    await fireEvent.press(history.view.getByLabelText('搜索最近记录 codex'));
    expect(onSearch).not.toHaveBeenCalled();
  });

  it('leaves an all-disabled search draft editable and blocks button and keyboard submission', async () => {
    const { view, props } = await renderSearchScreen({ expectedSearchSources: [], query: 'draft', submittedQuery: '' });
    const input = view.getByLabelText('搜索关键词');
    expect(input.props.value).toBe('draft');
    expect(view.getByLabelText('提交搜索').props.accessibilityState.disabled).toBe(true);
    await fireEvent.press(view.getByLabelText('提交搜索'));
    await fireEvent(input, 'submitEditing');
    expect(props.onSearch).not.toHaveBeenCalled();
    await fireEvent.changeText(input, 'edited');
    expect(props.onQueryChange).toHaveBeenCalledWith('edited');
  });

  it('dismisses the keyboard and scrolls to the top before submitting', async () => {
    const dismissKeyboard = jest.spyOn(Keyboard, 'dismiss').mockImplementation(() => undefined);
    const onSearch = jest.fn<() => void>();
    try {
      const { view } = await renderSearchScreen({ onSearch });
      dismissKeyboard.mockClear();
      mockSearchScrollToOffset.mockClear();
      onSearch.mockClear();
      await fireEvent.press(view.getByLabelText('提交搜索'));

      expect(dismissKeyboard).toHaveBeenCalledTimes(1);
      expect(mockSearchScrollToOffset.mock.calls).toEqual([[{ offset: 0, animated: false }]]);
      expect(onSearch.mock.calls).toEqual([[]]);
      const submission = onSearch.mock.invocationCallOrder[0];
      expect(dismissKeyboard.mock.invocationCallOrder[0]).toBeLessThan(submission);
      expect(mockSearchScrollToOffset.mock.invocationCallOrder[0]).toBeLessThan(submission);
    } finally {
      dismissKeyboard.mockRestore();
    }
  });

  it('continues an empty source page only on request and stops at the terminal page', async () => {
    const { view, props, update } = await renderSearchScreen({
      searchSource: 'nodeseek',
      searchGroups: [firstSearchPage('nodeseek', 'NodeSeek', [])]
    });

    expect(view.getByText('NodeSeek 没有匹配结果')).toBeTruthy();
    expect(view.queryByText('继续下滑加载更多 NodeSeek')).toBeNull();
    expect(props.onLoadMoreSearchSource).not.toHaveBeenCalled();
    await fireEvent.press(view.getByRole('button', { name: '继续搜索 NodeSeek' }));
    expect(props.onLoadMoreSearchSource).toHaveBeenCalledTimes(1);
    expect(props.onLoadMoreSearchSource).toHaveBeenLastCalledWith('nodeseek', 2);

    await update({ busy: true, searchGroups: [{ ...props.searchGroups[0], loadingMore: true }] });
    expect(view.getByRole('button', { name: '继续搜索 NodeSeek' }).props.accessibilityState.disabled).toBe(true);
    await fireEvent.press(view.getByRole('button', { name: '继续搜索 NodeSeek' }));
    expect(props.onLoadMoreSearchSource).toHaveBeenCalledTimes(1);

    await update({ searchGroups: [{ ...props.searchGroups[0], hasMore: false, nextPage: null }] });
    expect(view.getByText('NodeSeek 没有匹配结果')).toBeTruthy();
    expect(view.queryByRole('button', { name: '继续搜索 NodeSeek' })).toBeNull();
  });

  it.each(['resume', 'submit'] as const)('restores visible search results and pagination on %s', async (action) => {
    const onLoadMoreSearchSource = jest.fn<(source: Source, page: number) => void>();
    const props = createSearchScreenProps({
      searchSource: 'yaohuo',
      searchGroups: [
        firstSearchPage(
          'yaohuo',
          '妖火',
          Array.from({ length: 15 }, (_, index): SearchTopic => ({
            ...firstTopic,
            source: 'yaohuo',
            id: String(index + 1),
            title: `搜索结果 ${index + 1}`
          }))
        )
      ],
      onLoadMoreSearchSource
    });
    // The submit button and controller must share a render root for fireEvent.
    let measuredList: React.ReactNode = null;
    const screen = (active: boolean) => (
      <>
        <SearchScreen {...props} active={active} />
        {measuredList}
      </>
    );
    mockSearchRecycler = {};
    const view = await render(screen(true));
    const listProps = mockSearchRecycler.props;
    if (!listProps) throw new Error('Expected the search list.');
    // Leave the first result outside the search list's full draw buffer at row 10.
    const manager = layoutRows(listProps, { width: 360, height: 390 }, 180, 160);
    expect(manager.shouldMaintainVisibleContentPosition()).toBe(false);
    expect(manager.getIsFirstLayoutComplete()).toBe(true);
    manager.isFirstPaintOnUiComplete = true;
    let nativeOffset = manager.getLayout(10).y + manager.firstItemOffset;
    const nativeScrollTo = jest.fn<(options: { x?: number; y: number; animated?: boolean }) => void>();
    const driver = React.createRef<ReturnType<typeof useScrollController<SearchListItem>>>();
    function MeasureList() {
      const controller = useScrollController(manager, { scrollTo: nativeScrollTo });
      React.useImperativeHandle(driver, () => controller, [controller]);
      return null;
    }
    measuredList = <MeasureList />;
    await view.rerender(screen(true));
    const controller = driver.current;
    if (!controller) throw new Error('Expected the search list controller.');
    mockSearchRecycler.methods = controller.handlerMethods;
    let timestamp = 0;
    const scroll = (offset: number, timestamp: number) => {
      nativeOffset = offset;
      if (!controller.acceptScrollOffset(offset, timestamp, manager.getMaxScrollOffset())) return;
      manager.updateScrollOffset(offset);
      controller.computeFirstVisibleIndexForOffsetCorrection();
      manager.recordInteraction();
      manager.computeItemViewability();
    };
    const drag = async (to: number) => {
      await act(() => {
        controller.beginScrollInteraction('drag', ++timestamp, nativeOffset);
        view.getByTestId('search-complete').props.onScrollBeginDrag();
        scroll(to, ++timestamp);
      });
    };
    nativeScrollTo.mockImplementation(({ y }) => scroll(y, ++timestamp));
    try {
      await act(() => scroll(nativeOffset, ++timestamp));
      expect(manager.getEngagedIndices().includes(0)).toBe(false);
      await view.rerender(screen(false));
      await act(() => {
        growFirstRow(manager, 60);
        controller.applyOffsetCorrection();
      });
      await view.rerender(screen(true));
      if (action === 'submit') {
        await fireEvent.press(view.getByLabelText('提交搜索'));
        expect(props.onSearch).toHaveBeenCalledTimes(1);
        expect(nativeScrollTo).toHaveBeenCalledWith({ x: 0, y: 0, animated: false });
      } else {
        await drag(0);
      }
      const firstResultVisible = manager.computeVisibleIndices().toArray().includes(0);
      const firstResultEngaged = manager.getEngagedIndices().includes(0);
      await drag(manager.getMaxScrollOffset());
      await waitFor(() => expect(onLoadMoreSearchSource).toHaveBeenCalledTimes(1));

      expect({ firstResultVisible, firstResultEngaged, pages: onLoadMoreSearchSource.mock.calls }).toEqual({
        firstResultVisible: true,
        firstResultEngaged: true,
        pages: [['yaohuo', 2]]
      });
    } finally {
      await view.unmount();
      manager.dispose();
    }
  });

  async function mountSearchSentinel(overrides: SearchFixtureProps = {}) {
    const group = v2exFirstPage([firstTopic]);
    const { view, props, update } = await renderSearchScreen({
      searchGroups: [group],
      searchSource: 'v2ex',
      ...overrides
    });
    const sentinel = visibleLoadMore(group, 2, 2);
    const list = () => view.getByTestId(props.busy ? 'search-list' : 'search-complete');
    return {
      view,
      list,
      visibility: { viewableItems: [sentinel], changed: [sentinel] },
      onLoadMoreSearchSource: props.onLoadMoreSearchSource,
      update
    };
  }
  it('requires the current search list to report its sentinel after a new gesture', async () => {
    const { list, update, visibility, onLoadMoreSearchSource } = await mountSearchSentinel();
    const previousVisibility = list().props.onViewableItemsChanged;
    await update({ readScope: 'other-search' });
    await update({});
    const currentList = list();
    await fireEvent(currentList, 'scrollBeginDrag');
    await act(() => previousVisibility(visibility));
    expect(onLoadMoreSearchSource).not.toHaveBeenCalled();
    await fireEvent(currentList, 'viewableItemsChanged', visibility);
    expect(onLoadMoreSearchSource).toHaveBeenCalledWith('v2ex', 2);
  });
  it.each([
    { reason: 'busy', props: { busy: true } },
    {
      reason: 'finished',
      props: { searchGroups: [{ ...v2exFirstPage([firstTopic]), hasMore: false, nextPage: null }] }
    }
  ])('ignores pagination gestures while $reason', async ({ reason, props }) => {
    const { list, view, visibility, onLoadMoreSearchSource } = await mountSearchSentinel(props);
    await fireEvent(list(), 'scrollBeginDrag');
    await fireEvent(list(), 'viewableItemsChanged', visibility);
    expect(onLoadMoreSearchSource).not.toHaveBeenCalled();
    if (reason === 'finished') expect(view.queryByTestId('search-load-more-v2ex-page-2')).toBeNull();
  });

  it('keeps query, filter and loaded page across Topic and User navigation', async () => {
    const { view, navigation, searchTopics } = await renderSearchJourney('v2ex');

    expect(view.getByLabelText('打开搜索筛选，当前默认').props.accessibilityState.selected).toBe(false);
    await fireEvent.press(view.getByLabelText('打开搜索筛选，当前默认'));
    let close = view.getByTestId('search-filter-close');
    while (StyleSheet.flatten(close.props.style)?.width === undefined) close = close.parent!;
    expect(StyleSheet.flatten(close.props.style)).toMatchObject({
      width: 48,
      height: 48
    });
    expect(view.getByRole('radio', { name: '最新', checked: true })).toBeVisible();
    await pressTexts(view, '相关', '确认筛选');
    expect(view.getByLabelText('打开搜索筛选，当前相关').props.accessibilityState.selected).toBe(true);

    await submitSearch(view, 'codex');
    expect(await view.findByTestId('search-complete')).toBeTruthy();
    expect(view.getByText('继续下滑加载更多 V2EX')).toBeTruthy();

    const v2exGroup: SearchGroup = v2exFirstPage([firstTopic]);
    await fireEvent(view.getByTestId('search-complete'), 'scrollBeginDrag');
    const v2exSentinel = visibleLoadMore(v2exGroup, 2, 2);
    await showLoadMore(view, v2exSentinel);
    expect(await view.findByText('第二页主题')).toBeTruthy();

    await fireEvent.press(view.getByText('第一页主题'));
    expect(navigation.getCurrentRoute()).toMatchObject({ name: 'Topic', params: { topic: firstTopic } });
    await act(async () => navigation.dispatch(StackActions.push('User', { author: firstTopic.author })));
    expect(navigation.getCurrentRoute()).toMatchObject({ name: 'User', params: { author: firstTopic.author } });
    await act(async () => navigation.goBack());
    expect(navigation.getCurrentRoute()?.name).toBe('Topic');
    await act(async () => navigation.goBack());
    expect(navigation.getCurrentRoute()?.name).toBe('Search');
    const request = {
      source: 'v2ex',
      query: 'codex',
      sort: 'relevance',
      filter: { source: 'v2ex', sort: 'relevance' }
    };
    expect(searchTopics.mock.calls.map(([options]) => options)).toMatchObject([
      { ...request, page: 1 },
      { ...request, page: 2 }
    ]);
    expect(view.getByLabelText('搜索关键词').props.value).toBe('codex');
    expect(view.getByLabelText('打开搜索筛选，当前相关')).toBeTruthy();
    expect(view.getByText('第一页主题')).toBeVisible();
    expect(view.getByText('第二页主题')).toBeVisible();
    expect(view.queryByTestId('search-load-more-v2ex-page-2')).toBeNull();
  });

  it('distinguishes linux.do authors with the same display name and submits the chosen username', async () =>
    withPickerFakeTimers(async () => {
      const { view, props } = await renderSearchScreen({
        searchSource: 'linuxdo',
        filter: {
          onSearchDiscourseUsers: async () => [
            { id: '21', username: 'reader_one', displayName: '同名读者' },
            { id: '22', username: 'reader_two', displayName: '同名读者' }
          ]
        }
      });
      await fireEvent.press(view.getByTestId('search-filter-trigger'));
      await pressLabels(view, '展开更多筛选', '选择作者');
      await fireEvent.changeText(view.getByLabelText('搜索作者'), 'reader');
      const candidate = await view.findByTestId('search-filter-author-option-22');
      expect(within(candidate).getByText('@reader_two')).toBeTruthy();
      await fireEvent.press(candidate);
      await flushFakeTimers();
      expect(view.getByLabelText('选择作者').props.accessibilityValue.text).toBe('同名读者');
      await fireEvent.press(view.getByText('确认筛选'));
      expect(props.onSearchFilterApply).toHaveBeenCalledWith(
        'linuxdo',
        expect.objectContaining({ username: 'reader_two' })
      );
    }));

  it('applies linux.do, NodeSeek and Yaohuo filters without leaking state between sites', async () =>
    withPickerFakeTimers(async () => {
      const view = await render(<SearchFilterHarness initialSource="linuxdo" />);

      await fireEvent.press(view.getByLabelText('打开搜索筛选，当前默认'));
      await fireEvent.press(view.getByText('标题'));
      await pressLabels(view, '选择分类', '分类 技术 / 开发调优', '选择标签');
      await confirmTags(view, '人工智能');
      await selectAuthor(view, 'alice', '山月');
      await fireEvent.press(view.getByLabelText('选择时间范围'));
      await pressTexts(view, '7天', '确认筛选');
      expect(view.getByLabelText('打开搜索筛选，当前标题 · 开发调优 · 人工智能 · 山月 · 7天')).toBeTruthy();

      await fireEvent.press(view.getByTestId('search-source-nodeseek'));
      expect(view.getByLabelText('打开搜索筛选，当前默认')).toBeTruthy();
      await pressLabels(view, '打开搜索筛选，当前默认', '选择分类');
      await pressTexts(view, '日常', '新评论', '确认筛选');
      expect(view.getByLabelText('打开搜索筛选，当前日常 · 新评论')).toBeTruthy();

      await fireEvent.press(view.getByTestId('search-source-yaohuo'));
      await pressLabels(view, '打开搜索筛选，当前默认', '选择版块');
      await pressTexts(view, '妖火茶馆', '确认筛选');
      expect(view.getByLabelText('打开搜索筛选，当前妖火茶馆')).toBeTruthy();

      await fireEvent.press(view.getByTestId('search-source-linuxdo'));
      expect(view.getByLabelText('打开搜索筛选，当前标题 · 开发调优 · 人工智能 · 山月 · 7天')).toBeTruthy();
    }));

  it('cancels an unfinished V2EX directory read on leaving the node picker and starts a new read on return', async () => {
    appQueryClient.removeQueries({ queryKey: forumQueryKeys.v2exNodeDirectory });
    const stale = Promise.withResolvers<Category[]>();
    const onLoadV2exNodes = jest
      .fn<FilterInputs['onLoadV2exNodes']>()
      .mockImplementationOnce(() => stale.promise)
      .mockResolvedValue([{ source: 'v2ex', id: 'fresh', name: '本次节点' }]);
    const { view } = await renderSearchScreen({ searchSource: 'v2ex', filter: { onLoadV2exNodes } });
    try {
      await fireEvent.press(view.getByTestId('search-filter-trigger'));
      await fireEvent.press(view.getByLabelText('选择节点'));
      await waitFor(() => expect(onLoadV2exNodes).toHaveBeenCalledTimes(1));
      const [firstSignal] = onLoadV2exNodes.mock.calls[0];
      await fireEvent.press(view.getByLabelText('返回筛选'));
      expect(firstSignal.aborted).toBe(true);
      await fireEvent.press(view.getByLabelText('选择节点'));
      await view.findByRole('radio', { name: '节点 本次节点' });
      await act(async () => stale.resolve([{ source: 'v2ex', id: 'old', name: '旧节点' }]));
      expect(view.queryByRole('radio', { name: '节点 旧节点' })).toBeNull();
      expect(onLoadV2exNodes).toHaveBeenCalledTimes(2);
    } finally {
      await act(async () => stale.resolve([]));
    }
  });

  it('loads the V2EX directory on demand, recovers from failure and applies the slug of a matching node', async () => {
    appQueryClient.removeQueries({ queryKey: forumQueryKeys.v2exNodeDirectory });
    const onLoadV2exNodes = jest
      .fn<FilterInputs['onLoadV2exNodes']>()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue([{ source: 'v2ex', id: 'rare_slug', name: '冷门节点' }]);
    const { view, props } = await renderSearchScreen({
      searchSource: 'v2ex',
      filter: {
        searchFilters: { ...DEFAULT_SEARCH_FILTERS, v2ex: { ...DEFAULT_SEARCH_FILTERS.v2ex, node: 'older-node' } },
        onLoadV2exNodes
      }
    });
    await fireEvent.press(view.getByTestId('search-filter-trigger'));
    expect(onLoadV2exNodes).not.toHaveBeenCalled();
    await fireEvent.press(view.getByLabelText('选择节点'));
    expect(view.getByRole('radio', { name: '节点 问与答' })).toBeTruthy();
    expect(view.getByRole('radio', { name: '节点 older-node', checked: true })).toBeTruthy();
    await fireEvent.press(await view.findByLabelText('节点目录加载失败，重试'));
    await fireEvent.changeText(view.getByLabelText('搜索节点'), '冷门');
    await view.findByRole('radio', { name: '节点 冷门节点' });
    await fireEvent.changeText(view.getByLabelText('搜索节点'), 'does-not-exist');
    expect(view.getByText('没有匹配节点')).toBeTruthy();
    await fireEvent.changeText(view.getByLabelText('搜索节点'), 'RARE_SLUG');
    await fireEvent.press(view.getByRole('radio', { name: '节点 冷门节点' }));
    expect(view.getByLabelText('选择节点').props.accessibilityValue.text).toBe('冷门节点');
    await fireEvent.press(view.getByLabelText('选择节点'));
    expect(view.getByRole('radio', { name: '节点 冷门节点', checked: true })).toBeTruthy();
    expect(view.getByLabelText('搜索节点').props.value).toBe('');
    expect(onLoadV2exNodes).toHaveBeenCalledTimes(2);
    await fireEvent.press(view.getByTestId('search-filter-back'));
    await fireEvent.press(view.getByText('确认筛选'));
    expect(props.onSearchFilterApply).toHaveBeenCalledWith('v2ex', expect.objectContaining({ node: 'rare_slug' }));
  });

  it('ignores a stale linux.do tag response after the search term changes', async () =>
    withPickerFakeTimers(async () => {
      const oldResponse = Promise.withResolvers<{ name: string }[]>();
      const freshResponse = Promise.withResolvers<{ name: string }[]>();
      const onSearchDiscourseTags = jest.fn(({ query: term }: { query: string }) =>
        term === 'old' ? oldResponse.promise : freshResponse.promise
      );
      const { view } = await renderSearchScreen({ searchSource: 'linuxdo', filter: { onSearchDiscourseTags } });

      await pressLabels(view, '打开搜索筛选，当前默认', '选择标签');
      await fireEvent.changeText(view.getByLabelText('搜索标签'), 'old');
      await waitFor(() =>
        expect(onSearchDiscourseTags).toHaveBeenCalledWith(expect.objectContaining({ query: 'old' }))
      );
      await fireEvent.changeText(view.getByLabelText('搜索标签'), 'fresh');
      await waitFor(() =>
        expect(onSearchDiscourseTags).toHaveBeenCalledWith(expect.objectContaining({ query: 'fresh' }))
      );

      await actResolveAndWait(freshResponse, () => freshResponse.promise, [{ name: '新候选' }]);
      await waitFor(() => expect(view.getByLabelText('标签 新候选')).toBeTruthy());
      await actResolveAndWait(oldResponse, () => oldResponse.promise, [{ name: '旧候选' }]);

      expect(view.queryByLabelText('标签 旧候选')).toBeNull();
      expect(view.getByLabelText('标签 新候选')).toBeTruthy();
    }));

  it.each(['close', 'blur', 'verification'] as const)(
    'releases the tag picker on %s and stops other candidates only for site verification',
    async (action) =>
      withPickerFakeTimers(async () => {
        const current = Promise.withResolvers<{ name: string }[]>();
        const other = Promise.withResolvers<{ name: string }[]>();
        const searchTagOptions = jest.fn<ReadGateway['searchTagOptions']>(() => current.promise);
        const runtime = createSearchRouteRuntime({
          enabledSources: ['linuxdo'],
          readGateway: { searchTagOptions },
          sessionViewModels: linuxDoSessions()
        });
        const view = await render(searchRoute(runtime));
        const plan = runtime.account.readGateway.getReadPlan('linuxdo', 'search-tags');
        const candidates = [{ name: '独立候选' }];
        let otherSignal: AbortSignal | undefined;
        const otherRequest = appQueryClient.fetchQuery({
          queryKey: forumQueryKeys.searchTags(plan, 'other'),
          queryFn: ({ signal }) => {
            otherSignal = signal;
            return other.promise;
          }
        });
        const outcome = Promise.allSettled([otherRequest]);
        try {
          await fireEvent.press(view.getByTestId('search-source-linuxdo'));
          await pressLabels(view, '打开搜索筛选，当前默认', '选择标签');
          await waitFor(() => expect(searchTagOptions).toHaveBeenCalledTimes(1));
          const { signal, query } = searchTagOptions.mock.calls[0][0];
          expect(query).toBe('');
          expect(signal?.aborted).toBe(false);
          expect(otherSignal?.aborted).toBe(false);
          if (action === 'close') await fireEvent.press(view.getByLabelText('返回筛选'));
          else if (action === 'blur') {
            mockSearchFocused = false;
            await view.rerender(searchRoute(runtime));
          } else {
            await view.rerender(
              searchRoute({ ...runtime, account: { ...runtime.account, linuxDoVerificationVisible: true } })
            );
          }
          await waitFor(() => expect(signal?.aborted).toBe(true));
          if (action !== 'verification') expect(view.queryByLabelText('搜索标签')).toBeNull();
          expect(otherSignal?.aborted).toBe(action === 'verification');
          expect(searchTagOptions).toHaveBeenCalledTimes(1);
        } finally {
          mockSearchFocused = true;
          current.resolve([]);
          await actResolveAndWait(other, () => outcome, candidates);
        }
        if (action === 'verification') expect((await outcome)[0].status).toBe('rejected');
        else expect(await outcome).toEqual([{ status: 'fulfilled', value: candidates }]);
      })
  );

  it('removes visible tag and author candidates as soon as their query changes', async () =>
    withPickerFakeTimers(async () => {
      const onSearchDiscourseTags = jest.fn(async ({ query: term }: { query: string }) =>
        term === 'old' ? [{ name: '旧标签' }] : [{ name: '新标签' }]
      );
      const onSearchDiscourseUsers = jest.fn(async ({ term }: { term: string }) =>
        term === 'old' ? [{ id: 'old', username: 'old-user' }] : [{ id: 'new', username: 'new-user' }]
      );
      const { view } = await renderSearchScreen({
        searchSource: 'linuxdo',
        filter: { onSearchDiscourseTags, onSearchDiscourseUsers }
      });

      await pressLabels(view, '打开搜索筛选，当前默认', '选择标签');
      await fireEvent.changeText(view.getByLabelText('搜索标签'), 'old');
      await waitFor(() => expect(view.getByLabelText('标签 旧标签')).toBeTruthy());
      await fireEvent.changeText(view.getByLabelText('搜索标签'), 'fresh');
      expect(view.queryByLabelText('标签 旧标签')).toBeNull();
      await waitFor(() => expect(view.getByLabelText('标签 新标签')).toBeTruthy());
      await fireEvent.press(view.getByLabelText('返回筛选'));

      await pressLabels(view, '展开更多筛选', '选择作者');
      await fireEvent.changeText(view.getByLabelText('搜索作者'), 'old');
      await waitFor(() => expect(view.getByLabelText('用户 old-user')).toBeTruthy());
      await fireEvent.changeText(view.getByLabelText('搜索作者'), 'fresh');
      expect(view.queryByLabelText('用户 old-user')).toBeNull();
      await waitFor(() => expect(view.getByLabelText('用户 new-user')).toBeTruthy());
    }));

  it('hides tag candidates from the previous category while the new request is pending', async () =>
    withPickerFakeTimers(async () => {
      const categoryResponse = Promise.withResolvers<{ name: string }[]>();
      const onSearchDiscourseTags = jest.fn(({ categoryId, query: term }: { categoryId?: string; query: string }) => {
        if (term !== '') {
          return Promise.resolve([]);
        }
        return categoryId === '4' ? categoryResponse.promise : Promise.resolve([{ name: '旧分类候选' }]);
      });
      const { view } = await renderSearchScreen({ searchSource: 'linuxdo', filter: { onSearchDiscourseTags } });

      await pressLabels(view, '打开搜索筛选，当前默认', '选择标签');
      await waitFor(() => expect(view.getByLabelText('标签 旧分类候选')).toBeTruthy());
      await pressLabels(view, '返回筛选', '选择分类', '分类 技术 / 开发调优', '选择标签');
      await waitFor(() =>
        expect(onSearchDiscourseTags).toHaveBeenCalledWith(
          expect.objectContaining({
            categoryId: '4',
            query: ''
          })
        )
      );

      expect(view.queryByLabelText('标签 旧分类候选')).toBeNull();
      await actResolveAndWait(categoryResponse, () => categoryResponse.promise, [{ name: '新分类候选' }]);
      await waitFor(() => expect(view.getByLabelText('标签 新分类候选')).toBeTruthy());
    }));

  it('keeps selected linux.do candidates through pagination and Topic return', async () =>
    withPickerFakeTimers(async () => {
      const { view, navigation, searchTopics } = await renderSearchJourney('linuxdo');

      await pressLabels(view, '打开搜索筛选，当前默认', '选择标签');
      await confirmTags(view, '人工智能');
      await selectAuthor(view, 'alice', '山月');
      await fireEvent.press(view.getByText('确认筛选'));
      await submitSearch(view, 'codex');
      expect(await view.findByText('linux.do 主题')).toBeVisible();
      const linuxDoGroup = firstSearchPage('linuxdo', 'linux.do', [linuxTopic]);
      await fireEvent(view.getByTestId('search-complete'), 'scrollBeginDrag');
      const linuxDoSentinel = visibleLoadMore(linuxDoGroup, 2, 2);
      await showLoadMore(view, linuxDoSentinel);
      expect(await view.findByText('第二页主题')).toBeTruthy();

      await fireEvent.press(view.getByText('linux.do 主题'));
      expect(navigation.getCurrentRoute()).toMatchObject({ name: 'Topic', params: { topic: linuxTopic } });
      await act(async () => navigation.goBack());
      expect(navigation.getCurrentRoute()?.name).toBe('Search');
      const request = {
        source: 'linuxdo',
        query: 'codex',
        filter: { source: 'linuxdo', tags: ['人工智能'], username: 'alice' }
      };
      expect(searchTopics.mock.calls.map(([options]) => options)).toMatchObject([
        { ...request, page: 1 },
        { ...request, page: 2 }
      ]);
      expect(view.getByText('linux.do 主题')).toBeVisible();
      expect(view.getByText('第二页主题')).toBeVisible();
      expect(view.getByLabelText('打开搜索筛选，当前人工智能 · 山月')).toBeTruthy();
      await fireEvent.press(view.getByLabelText('打开搜索筛选，当前人工智能 · 山月'));
      expectLabels(view, '移除标签 人工智能', '移除作者 山月');
      await fireEvent.press(view.getByLabelText('移除标签 人工智能'));
      expect(view.queryByLabelText('移除标签 人工智能')).toBeNull();
      expect(view.getByLabelText('移除作者 山月')).toBeTruthy();
      await fireEvent.press(view.getByTestId('search-filter-close'));
      expect(view.getByLabelText('打开搜索筛选，当前人工智能 · 山月')).toBeTruthy();
    }));

  it('applies every linux.do advanced filter exposed by the original site', async () =>
    withPickerFakeTimers(async () => {
      const { view, props } = await renderSearchScreen({
        searchSource: 'linuxdo',
        query: '',
        submittedQuery: '',
        filter: {
          onSearchDiscourseTags: jest.fn(async () => [
            { name: '人工智能', topicCount: 12 },
            { name: '快问快答', topicCount: 3 }
          ])
        }
      });

      await pressLabels(view, '打开搜索筛选，当前默认', '选择标签');
      await confirmTags(view, '人工智能', '快问快答');
      await pressLabels(view, '匹配全部标签', '展开更多筛选', '选择回访范围', '我读过', '我赞过');
      await fireEvent.press(view.getByRole('button', { name: '确认回访范围' }));
      await fireEvent.press(view.getByLabelText('选择话题状态'));
      await fireEvent.press(view.getByText('已解决'));
      await fireEvent.press(view.getByLabelText('设置精确日期'));
      await fireEvent.press(view.getByText('之前'));
      await pressLabels(view, '选择精确日期', '确认日期 2026-07-01');
      await fireEvent.press(view.getByRole('button', { name: '完成' }));
      await fireEvent.press(view.getByLabelText('设置帖子数范围'));
      await fireEvent.changeText(view.getByLabelText('帖子数最小值'), '2');
      await fireEvent.changeText(view.getByLabelText('帖子数最大值'), '20');
      await fireEvent.press(view.getByRole('button', { name: '确认范围' }));
      await fireEvent.press(view.getByLabelText('设置浏览量范围'));
      await fireEvent.changeText(view.getByLabelText('浏览量最小值'), '100');
      await fireEvent.changeText(view.getByLabelText('浏览量最大值'), '1000');
      await fireEvent.press(view.getByRole('button', { name: '确认范围' }));
      await fireEvent.press(view.getByLabelText('有专家回应'));
      await fireEvent.press(view.getByText('确认筛选'));

      expect(props.onSearchFilterApply).toHaveBeenCalledWith(
        'linuxdo',
        expect.objectContaining({
          tags: ['人工智能', '快问快答'],
          tagMatch: 'all',
          visited: ['seen', 'likes'],
          status: 'solved',
          dateRelation: 'before',
          date: '2026-07-01',
          timeRange: 'all',
          minPosts: 2,
          maxPosts: 20,
          minViews: 100,
          maxViews: 1000,
          expertResponse: true
        })
      );
    }));

  it.each([
    { name: '帖子数', page: 'posts', min: 'minPosts', max: 'maxPosts' },
    { name: '浏览量', page: 'views', min: 'minViews', max: 'maxViews' }
  ] as const)(
    'returns to the invalid $name range and keeps other draft values when correcting it',
    async ({ name, page, min, max }) => {
      const { view, props } = await renderSearchScreen({ searchSource: 'linuxdo' });
      const minField = `${name}最小值`;
      const maxField = `${name}最大值`;
      const message = `${name}最小值不能大于最大值`;

      await fireEvent.press(view.getByLabelText('打开搜索筛选，当前默认'));
      await fireEvent.press(view.getByText('标题'));
      await fireEvent.press(view.getByLabelText('展开更多筛选'));
      await fireEvent.press(view.getByLabelText(`设置${name}范围`));
      await fireEvent.changeText(view.getByLabelText(minField), '-1');
      expect(view.getByLabelText(minField).props.value).toBe('');
      await fireEvent.changeText(view.getByLabelText(minField), '20');
      await fireEvent.changeText(view.getByLabelText(maxField), '2');
      await fireEvent.press(view.getByRole('button', { name: '确认范围' }));
      await fireEvent.press(view.getByText('确认筛选'));

      expect(view.getByRole('header', { name: `${name}范围` })).toBeTruthy();
      expect(within(view.getByTestId(`search-filter-body-${page}`)).getByRole('alert')).toHaveTextContent(message);
      expect(view.getByLabelText(maxField).props.accessibilityHint).toBe(message);
      expect(props.onSearchFilterApply).not.toHaveBeenCalled();
      expect(view.getByLabelText(minField).props.value).toBe('20');
      expect(view.getByLabelText(maxField).props.value).toBe('2');

      await fireEvent.changeText(view.getByLabelText(maxField), '30');
      expect(view.queryByRole('alert')).toBeNull();
      await fireEvent.press(view.getByRole('button', { name: '确认范围' }));
      await fireEvent.press(view.getByText('确认筛选'));
      expect(props.onSearchFilterApply).toHaveBeenCalledTimes(1);
      expect(props.onSearchFilterApply).toHaveBeenCalledWith(
        'linuxdo',
        expect.objectContaining({ scope: 'title', [min]: 20, [max]: 30 })
      );
    }
  );

  it.each(['cancel', 'confirm', 'switch', 'reopen'] as const)(
    'ignores a late range input after %s (SEARCH-03)',
    async (outcome) => {
      const { view, props } = await renderSearchScreen({ searchSource: 'linuxdo' });
      const press = (label: string) => fireEvent.press(view.getByLabelText(label));
      const button = (name: string) => fireEvent.press(view.getByRole('button', { name }));
      await press('打开搜索筛选，当前默认');
      await fireEvent.press(view.getByText('标题'));
      await press('展开更多筛选');
      await press('设置帖子数范围');
      const input = view.getByLabelText('帖子数最小值');
      const late = input.props.onChangeText;
      await fireEvent.changeText(input, '10');
      await button(outcome === 'confirm' ? '确认范围' : '取消');
      if (outcome === 'switch' || outcome === 'reopen') {
        const name = outcome === 'switch' ? '浏览量' : '帖子数';
        await press(`设置${name}范围`);
        await fireEvent.changeText(view.getByLabelText(name + '最小值'), '14');
      }
      await act(() => late('99'));
      if (outcome === 'switch' || outcome === 'reopen') await button('确认范围');
      await fireEvent.press(view.getByText('确认筛选'));
      const defaults = DEFAULT_SEARCH_FILTERS.linuxdo;
      expect(props.onSearchFilterApply).toHaveBeenCalledWith(
        'linuxdo',
        expect.objectContaining({
          minPosts: outcome === 'confirm' ? 10 : outcome === 'reopen' ? 14 : defaults.minPosts,
          minViews: outcome === 'switch' ? 14 : defaults.minViews
        })
      );
    }
  );

  it('opens the calendar field for an invalid existing date and applies the corrected date', async () => {
    const { view, props } = await renderSearchScreen({
      searchSource: 'linuxdo',
      filter: {
        searchFilters: {
          ...DEFAULT_SEARCH_FILTERS,
          linuxdo: { ...DEFAULT_SEARCH_FILTERS.linuxdo, date: 'invalid-date', minViews: 200 }
        }
      }
    });

    await fireEvent.press(view.getByTestId('search-filter-trigger'));
    await fireEvent.press(view.getByText('确认筛选'));

    expect(view.getByRole('header', { name: '精确日期' })).toBeTruthy();
    expect(within(view.getByTestId('search-filter-body-date')).getByRole('alert')).toHaveTextContent('请选择有效日期');
    expect(props.onSearchFilterApply).not.toHaveBeenCalled();

    await pressLabels(view, '选择精确日期', '确认日期 2026-07-01');
    expect(view.queryByRole('alert')).toBeNull();
    await fireEvent.press(view.getByRole('button', { name: '完成' }));
    await fireEvent.press(view.getByText('确认筛选'));
    expect(props.onSearchFilterApply).toHaveBeenCalledTimes(1);
    expect(props.onSearchFilterApply).toHaveBeenCalledWith(
      'linuxdo',
      expect.objectContaining({ date: '2026-07-01', minViews: 200 })
    );
  });

  it('shows cached AI results as an optional marked extension of linux.do results', async () => {
    const aiTopic: Topic = {
      ...linuxTopic,
      id: 'linux-search-ai',
      title: 'AI 独有主题',
      url: 'https://linux.do/t/topic/linux-search-ai',
      isAiGenerated: true
    };
    const { view, props, update } = await renderSearchScreen({
      searchSource: 'linuxdo',
      searchGroups: [{ source: 'linuxdo', label: 'linux.do', items: [linuxTopic] }],
      linuxDoAiVisible: true,
      linuxDoAiState: { status: 'ready', enabled: false, count: 1 }
    });

    expectTexts(view, '1 条 AI 结果', linuxTopic.title);
    expectNoTexts(view, aiTopic.title, '✦ AI');
    expect(view.getByLabelText('AI 搜索').props.accessibilityState).toEqual({ checked: false, disabled: false });
    await fireEvent(view.getByLabelText('AI 搜索'), 'valueChange', true);
    expect(props.onToggleLinuxDoAiSearch).toHaveBeenCalledTimes(1);
    await update({
      searchGroups: [{ source: 'linuxdo', label: 'linux.do', items: [linuxTopic, aiTopic] }],
      linuxDoAiState: { status: 'ready', enabled: true, count: 1 }
    });
    expect(view.getByLabelText('AI 搜索').props.accessibilityState.checked).toBe(true);
    expectTexts(view, linuxTopic.title, aiTopic.title, '✦ AI');
  });

  it('keeps the AI switch disabled while loading', async () => {
    const { view: loadingView } = await renderSearchScreen({
      searchSource: 'linuxdo',
      linuxDoAiVisible: true,
      linuxDoAiState: { status: 'loading', enabled: false, count: 0 }
    });
    expect(loadingView.getByText('加载中')).toBeTruthy();
    expect(loadingView.getByLabelText('AI 搜索').props.accessibilityState.disabled).toBe(true);
  });

  it('offers retry for an AI network failure', async () => {
    const { view: errorView, props } = await renderSearchScreen({
      searchSource: 'linuxdo',
      linuxDoAiVisible: true,
      linuxDoAiState: { status: 'error', enabled: false, count: 0, message: 'AI 搜索失败，可重试' }
    });
    expect(errorView.getByText('AI 搜索失败，可重试')).toBeTruthy();
    expect(errorView.queryByLabelText('AI 搜索')).toBeNull();
    await fireEvent.press(errorView.getByRole('button', { name: '重试 AI 搜索' }));
    expect(props.onRetryLinuxDoAiSearch).toHaveBeenCalledTimes(1);
  });

  it('applies every V2EX filter field exposed by the compact sheet', async () => {
    const view = await render(<SearchFilterHarness />);

    await fireEvent.press(view.getByLabelText('打开搜索筛选，当前默认'));
    await fireEvent.press(view.getByText('相关'));
    await fireEvent.press(view.getByLabelText('选择时间范围'));
    await fireEvent.press(view.getByText('30天'));
    await pressLabels(view, '选择节点', '节点 问与答', '展开 V2EX 更多筛选');
    await fireEvent.changeText(view.getByLabelText('作者'), 'alice');
    await fireEvent.press(view.getByRole('radio', { name: '全部' }));
    await fireEvent.press(view.getByText('确认筛选'));

    expect(view.getByLabelText('打开搜索筛选，当前相关 · 问与答 · alice · 全部关键词 · 30天')).toBeTruthy();
  });

  it('discards a closed filter draft and applies reset only after confirmation', async () => {
    const view = await render(<SearchFilterHarness initialSource="linuxdo" />);

    await fireEvent.press(view.getByLabelText('打开搜索筛选，当前默认'));
    await fireEvent.press(view.getByText('标题'));
    await fireEvent.press(view.getAllByLabelText('关闭筛选')[1]);
    expect(view.getByLabelText('打开搜索筛选，当前默认')).toBeTruthy();

    await fireEvent.press(view.getByLabelText('打开搜索筛选，当前默认'));
    await pressTexts(view, '标题', '确认筛选');
    expect(view.getByLabelText('打开搜索筛选，当前标题')).toBeTruthy();

    await fireEvent.press(view.getByLabelText('打开搜索筛选，当前标题'));
    await pressTexts(view, '重置', '确认筛选');
    expect(view.getByLabelText('打开搜索筛选，当前默认')).toBeTruthy();
  });

  it('[SEARCH-04] retries the failed first page even when all prior hits were filtered', async () => {
    appQueryClient.clear();
    const enabledSources = ['v2ex'] as const;
    const offsets: (string | null)[] = [];
    const hit = (id: number, title: string) => ({
      _source: { id, title, member: 'tester', created: '2026-12-24T10:00:00Z' }
    });
    const fetcher = async (url: string) => {
      offsets.push(new URL(url).searchParams.get('from'));
      if (offsets.length === 1)
        return Response.json({ hits: Array.from({ length: 30 }, (_, i) => hit(i + 1, 'android excluded')), total: 31 });
      if (offsets.length === 2) throw new Error('offline');
      return Response.json({ hits: [hit(1, 'android updated')], total: 1 });
    };
    const readGateway = createReadGateway({
      ...inactiveReadingDependencies(),
      beforeRequest: async () => undefined,
      fetcher,
      anonymousFetcher: fetcher,
      getVisibleContentSources: () => enabledSources,
      nodeSeekUserAgent: () => 'fixture',
      readSessionRuntimeSnapshot: (source) => confirmedSessionSnapshot(source, `${source}:tester`, 0)
    });
    const view = await render(searchRoute(createSearchRouteRuntime({ enabledSources, readGateway })));
    await fireEvent.press(view.getByTestId('search-source-v2ex'));
    await submitSearch(view, 'android -excluded');
    await view.findByText('继续搜索 V2EX');
    await fireEvent.press(view.getByLabelText('提交搜索'));
    await fireEvent.press(await view.findByText(/重试.*V2EX/));
    await view.findByText('android updated');
    expect(offsets).toEqual(['0', '0', '0']);
  });
});
